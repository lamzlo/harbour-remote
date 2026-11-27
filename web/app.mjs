// Native browser module. Protocol helpers have no DOM dependencies and are tested with node:test.
const MESSAGE_LIMIT = 8192;
const LIST_SIZE = 32;
const HISTORY_LIMIT = 160;
const FRAME_LIMIT = 12 * 1024 * 1024;
const KEY = /^[A-Za-z0-9_-]{16,128}$/;
const isKey = key => typeof key === 'string' && KEY.test(key) && !key.startsWith('hb1_');
const MAX_FILE = 4 * 1024 * 1024;
const STATES = new Set(['done', 'pending', 'unknown', 'rejected']);
const ACTIONS = new Map([['create', 'Создание сессии'], ['send', 'Отправка сообщения'], ['interrupt', 'Прерывание'], ['lookup', 'Команда']]);
const LABELS = new Map([['submitted', 'Отправляется'], ['pending', 'В обработке'], ['unknown', 'Исход неизвестен'], ['done', 'Принята'], ['rejected', 'Отклонена до отправки']]);
const STATUS = new Map([['idle', 'Ожидает'], ['running', 'В работе'], ['needs_input', 'Требуется ответ в Harness']]);
const KINDS = new Map([['user', 'Пользователь'], ['assistant', 'Ассистент']]);
const utf8 = new TextEncoder();
const validCursor = value => Number.isSafeInteger(value) && value >= 0;
const issue = () => new ClientError(0, 'protocol_error');

export class ClientError extends Error {
  constructor(status, code) {
    super('Harbour request could not be completed');
    this.status = status;
    this.code = code;
  }
}

const PROBLEMS = new Map([
  ['protocol_error', 'Ответ сервера не соответствует протоколу.'],
  ['read_only', 'Устройство имеет право только на просмотр.'],
  ['not_found', 'Ресурс недоступен. Обновите список.'],
  ['too_large', 'Сообщение превышает 8192 байта в UTF-8.'],
  ['origin_denied', 'Откройте клиент по адресу Harbour Host, который указал администратор.'],
  ['invalid_request', 'Сервер отклонил параметры запроса.'],
  ['receipt_capacity', 'Журнал команд заполнен.'],
  ['key_conflict', 'Ключ уже связан с другой командой.'],
  ['busy', 'Сервер занят. Попробуйте позже.'],
  ['read_timeout', 'Истекло время ожидания сервера.'],
  ['stream_limit', 'Достигнут лимит подключений к потоку.'],
  ['demo_limit', 'Достигнут лимит демонстрационной сессии.'],
]);

function explain(error) {
  if (error?.status === 401) return 'Вход отклонён. Проверьте токен и срок его действия.';
  if (PROBLEMS.has(error?.code)) return PROBLEMS.get(error.code);
  if (error?.status) return `Сервер вернул ошибку HTTP ${error.status}.`;
  if (error?.name === 'TimeoutError') return 'Время ожидания ответа истекло.';
  return 'Не удалось получить ответ. Проверьте соединение.';
}

export function sessionsPath(workspace, session) {
  function segment(value) {
    if (typeof value !== 'string' || !value || value === '.' || value === '..') throw issue();
    return encodeURIComponent(value);
  }
  const base = `/v1/workspaces/${segment(workspace)}/sessions`;
  return session === undefined ? base : `${base}/${segment(session)}`;
}

export function createApi(token, { signal: lifetime, fetcher = globalThis.fetch, onUnauthorized, browser = false } = {}) {
  let secret = token;
  const closed = new AbortController();
  const root = lifetime ? AbortSignal.any([closed.signal, lifetime]) : closed.signal;
  async function request(path, { signal, key, body, stream = false, binary = false } = {}) {
    if (!/^\/v1\//.test(path) || path.includes('\\')) throw issue();
    root.throwIfAborted();
    if (secret && (path.includes(secret) || path.includes(encodeURIComponent(secret)))) throw issue();
    const signals = [root];
    if (signal) signals.push(signal);
    if (!stream) signals.push(AbortSignal.timeout(25_000));
    const combined = AbortSignal.any(signals);
    const accept = stream ? 'text/event-stream' : binary ? 'application/octet-stream' : 'application/json';
    const headers = new Headers({ Accept: accept });
    if (browser) headers.set('X-Harbour-Browser', '1');
    else headers.set('Authorization', `Bearer ${secret}`);
    const init = { method: 'GET', headers, credentials: browser ? 'same-origin' : 'omit', cache: 'no-store', redirect: 'error', mode: 'same-origin', referrerPolicy: 'no-referrer', signal: combined };
    if (body !== undefined) {
      // Fetch suppresses Origin on non-CORS POSTs under no-referrer.
      // Browser-session mutations require the origin and send no referring path.
      init.referrerPolicy = 'strict-origin';
      if (!isKey(key)) throw issue();
      init.method = 'POST';
      headers.set('Content-Type', 'application/json');
      headers.set('Idempotency-Key', key);
      init.body = JSON.stringify(body);
    }
    const response = await fetcher(path, init);
    combined.throwIfAborted();
    if (!response.ok) {
      if (response.status === 401) {
        onUnauthorized?.();
        throw new ClientError(401, 'unauthorized');
      }
      const problem = await response.json().catch(() => null);
      // Error bodies can originate in an adapter or proxy. Only use known codes for UI copy.
      throw new ClientError(response.status, typeof problem?.error?.code === 'string' ? problem.error.code : 'http_error');
    }
    if (stream) {
      if (!/^text\/event-stream(?:\s*;|$)/i.test(response.headers.get('content-type') ?? '') || !response.body) throw issue();
      return response.body;
    }
    if (binary) {
      if (!/^application\/octet-stream(?:\s*;|$)/i.test(response.headers.get('content-type') ?? '') || !response.body) throw issue();
      return response;
    }
    let payload;
    try { payload = await response.json(); } catch { throw issue(); }
    combined.throwIfAborted();
    return payload;
  }
  return { request, close() { secret = ''; closed.abort(); } };
}

// CR, LF and CRLF (even split between chunks) are all valid SSE line endings.
// Commit only complete, blank-line-terminated frames. A partial frame at EOF is replayed.
export class EventDecoder {
  line = '';
  afterCR = false;
  type = '';
  id = '';
  data = [];
  size = 0;
  push(chunk, emit) {
    const eos = /[\r\n]/g;
    let start = 0;
    if (this.afterCR && chunk.length) {
      if (chunk[0] === '\n') start = 1;
      this.afterCR = false;
    }
    eos.lastIndex = start;
    for (let match; (match = eos.exec(chunk));) {
      const line = this.line + chunk.slice(start, match.index);
      this.line = '';
      this.consume(line, emit);
      start = match.index + 1;
      if (match[0] === '\r') {
        if (chunk[start] === '\n') { start++; eos.lastIndex = start; }
        else if (start === chunk.length) this.afterCR = true;
      }
    }
    this.line += chunk.slice(start);
    if (this.line.length + this.size > FRAME_LIMIT) throw issue();
  }
  consume(line, emit) {
    if (line === '') {
      if (this.data.length) emit({ type: this.type || 'message', id: this.id, data: this.data.join('\n') });
      this.type = this.id = '';
      this.data = [];
      this.size = 0;
      return;
    }
    this.size += line.length + 1;
    if (this.size > FRAME_LIMIT) throw issue();
    if (line[0] === ':') return;
    const sep = line.indexOf(':');
    const field = sep < 0 ? line : line.slice(0, sep);
    let value = sep < 0 ? '' : line.slice(sep + 1);
    if (value[0] === ' ') value = value.slice(1);
    if (field === 'data') this.data.push(value);
    if (field === 'event') this.type = value;
    if (field === 'id' && !value.includes('\0')) this.id = value;
  }
}

export class HistoryWindow {
  constructor(limit = HISTORY_LIMIT) { this.limit = limit; this.cursor = 0; this.items = []; this.hidden = 0; this.more = false; this.status = ''; }
  apply(page, id) {
    if (!page || !Array.isArray(page.items) || !validCursor(page.next) || page.next < this.cursor ||
        typeof page.more !== 'boolean' || typeof page.status !== 'string' || (page.more && page.next === this.cursor) ||
        (id !== undefined && id !== String(page.next))) throw issue();
    let previous = this.cursor;
    for (const row of page.items) {
      if (!row || !validCursor(row.seq) || row.seq <= previous || row.seq > page.next || typeof row.kind !== 'string' || typeof row.text !== 'string') throw issue();
      previous = row.seq;
    }
    // A non-visible native event can advance next, even when items is empty.
    const merged = this.items.concat(page.items);
    this.hidden += Math.max(0, merged.length - this.limit);
    this.items = merged.slice(-this.limit);
    this.cursor = page.next;
    this.more = page.more;
    this.status = page.status;
  }
}

export class Drafts {
  entries = new Map();
  key(w, s) { return JSON.stringify([w, s]); }
  get(w, s) { return this.entries.get(this.key(w, s)); }
  set(w, s, text) {
    const key = this.key(w, s);
    if (text) this.entries.set(key, { text });
    else this.entries.delete(key);
  }
  // Object identity protects even a new draft edited back to the same text.
  acknowledge(w, s, original) {
    if (original && this.get(w, s) === original) this.entries.delete(this.key(w, s));
  }
}

export const backoff = failures => Math.min(20_000, 1_000 * 2 ** Math.min(5, failures));
export const validMessage = text => !!text.trim() && utf8.encode(text).length <= MESSAGE_LIMIT;
export function readReceipt(value) {
  if (!value || !STATES.has(value.state)) throw issue();
  const sessionId = value.result?.sessionId;
  if (sessionId !== undefined && (typeof sessionId !== 'string' || !sessionId || sessionId === '.' || sessionId === '..')) throw issue();
  return { state: value.state, sessionId, code: typeof value.result?.code === 'string' ? value.result.code : undefined };
}

// A command is frozen before the first fetch. A deliberate retry can reuse this
// envelope, but recovery from any uncertain reply is a separate GET by key.
export function makeCommand(action, w, s, draft, randomUUID = () => crypto.randomUUID()) {
  const path = action === 'create' ? sessionsPath(w) : sessionsPath(w, s) + (action === 'send' ? '/messages' : '/interrupt');
  const body = Object.freeze(action === 'send' ? { text: draft.text } : {});
  return Object.freeze({ key: randomUUID(), action, w, s, path, body, draft });
}
export const dispatch = (api, command) => api.request(command.path, { body: command.body, key: command.key });
export const lookup = (api, key) => {
  if (!isKey(key)) throw issue();
  return api.request(`/v1/operations/${encodeURIComponent(key)}`);
};

function delay(ms, signal) {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const stop = () => { clearTimeout(timer); signal.removeEventListener('abort', stop); reject(signal.reason); };
    const timer = setTimeout(() => { signal.removeEventListener('abort', stop); resolve(); }, ms);
    signal.addEventListener('abort', stop, { once: true });
  });
}

export function safeFileName(raw) {
  let name = Array.from(String(raw).normalize('NFC').replace(/[\\/<>:"|?*\p{Cc}\p{Cf}]/gu, '_').replace(/^[.\s]+|[.\s]+$/g, '')).slice(0, 120).join('');
  if (!name || /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(name)) name = `Файл${name ? `_${name}` : ''}`;
  return name;
}

export async function verifiedFile(response, file, signal) {
  if (!validCursor(file.bytes) || file.bytes > MAX_FILE || !/^[a-f0-9]{64}$/i.test(file.sha256)) throw issue();
  const length = response.headers.get('content-length');
  if (length !== null && Number(length) !== file.bytes) { await response.body.cancel(); throw issue(); }
  const bytes = new Uint8Array(file.bytes);
  const reader = response.body.getReader();
  let offset = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      signal.throwIfAborted();
      if (done) break;
      if (value.byteLength > bytes.length - offset) throw issue();
      bytes.set(value, offset); offset += value.byteLength;
    }
    if (offset !== bytes.length) throw issue();
    const digest = await crypto.subtle.digest('SHA-256', bytes);
    signal.throwIfAborted();
    const hex = Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join('');
    if (hex !== file.sha256.toLowerCase()) throw new ClientError(0, 'file_integrity');
    return new Blob([bytes], { type: 'application/octet-stream' });
  } finally { void reader.cancel().catch(() => {}); reader.releaseLock(); }
}

function namedItems(data, sessions = false) {
  if (!Array.isArray(data?.items)) throw issue();
  const ids = new Set(), counts = new Map();
  for (const item of data.items) {
    if (typeof item?.id !== 'string' || !item.id || item.id === '.' || item.id === '..' || ids.has(item.id) ||
        typeof item.name !== 'string' || (sessions && typeof item.status !== 'string')) throw issue();
    ids.add(item.id);
    const name = item.name || item.id;
    counts.set(name, (counts.get(name) ?? 0) + 1);
  }
  return data.items.map(item => {
    const name = item.name || item.id;
    return { ...item, label: counts.get(name) > 1 ? `${name} · ${item.id}` : name };
  });
}

function node(tag, text, className) {
  const el = document.createElement(tag);
  if (className) el.className = className;
  if (text !== undefined) el.textContent = text;
  return el;
}

function recordNode(row) {
  const item = node('li');
  const article = node('article', undefined, row.kind === 'user' ? 'record user' : 'record');
  const head = node('header');
  head.append(node('b', KINDS.get(row.kind) ?? row.kind), node('span', `№ ${row.seq}`, 'seq'));
  article.append(head);
  const cut = 4000;
  let boundary = cut;
  if (row.text.charCodeAt(boundary - 1) >= 0xd800 && row.text.charCodeAt(boundary - 1) <= 0xdbff) boundary--;
  article.append(node('p', row.text.slice(0, boundary)));
  if (row.text.length > cut) {
    const details = node('details');
    details.append(node('summary', 'Продолжение записи'), node('p', row.text.slice(boundary)));
    article.append(details);
  }
  item.append(article);
  return item;
}

function paginate(items, requested) {
  const page = Math.max(0, Math.min(requested, Math.ceil(items.length / LIST_SIZE) - 1));
  const first = page * LIST_SIZE;
  const slice = items.slice(first, first + LIST_SIZE);
  return { page, slice, range: items.length ? `${first + 1}–${first + slice.length} из ${items.length}` : '0', last: first + slice.length >= items.length };
}

// DOM application
const INVITE_TOKEN = /^hbi1_[A-Za-z0-9_-]{43}$/;
const PENDING_INVITE = 'harbour.pending-invite.v1';

function readPendingInvite() {
  try {
    const row = JSON.parse(globalThis.sessionStorage.getItem(PENDING_INVITE));
    if (row && INVITE_TOKEN.test(row.invite) && /^[A-Za-z0-9_-]{43}$/.test(row.proof) && row.until > Date.now()) return row;
    globalThis.sessionStorage.removeItem(PENDING_INVITE);
  } catch { /* The sign-in still works when tab storage is unavailable. */ }
  return null;
}

function savePendingInvite(row) {
  try {
    if (row) globalThis.sessionStorage.setItem(PENDING_INVITE, JSON.stringify(row));
    else globalThis.sessionStorage.removeItem(PENDING_INVITE);
  } catch { /* Keep the proof in the current tab until the response arrives. */ }
}

async function browserAction(base, action, body, signal) {
  const response = await fetch(`${base}/v1/${action}`, {
    method: 'POST', credentials: 'same-origin', mode: 'same-origin', cache: 'no-store',
    redirect: 'error', referrerPolicy: 'strict-origin',
    headers: { 'Content-Type': 'application/json', 'X-Harbour-Browser': '1' },
    body: JSON.stringify(body), signal: AbortSignal.any([signal, AbortSignal.timeout(12_000)]),
  });
  const result = await response.json().catch(() => null);
  if (!response.ok || result?.ok !== true) throw new ClientError(response.status, 'browser_connection');
}

export function mount({ base = '', pairing = '', browser = false, invite = '' } = {}) {
  const $ = id => document.getElementById(id);
  const on = (id, event, fn) => $(id).addEventListener(event, fn);
  const show = (id, visible) => { $(id).hidden = !visible; };
  const set = (id, text) => { if ($(id).textContent !== text) $(id).textContent = text; };
  const phone = () => globalThis.matchMedia('(max-width: 47rem)').matches;
  let auth, device, workspaceId, workspaces = [], sessions = [], thread;
  let pendingInvite = browser ? readPendingInvite() : null;
  let workspacePage = 0, sessionPage = 0, navigation = 0;
  let listRead, workspaceRead, listMessage = '', journalRead = 0, journalMessage = '';
  let drafts = new Drafts();
  const commands = new Map();
  const current = connection => auth === connection && !connection.life.signal.aborted;
  const selected = t => t === thread && !t.controller.signal.aborted;

  function loginNotice(text = '', tone = 'ok') {
    set('login-status', text);
    $('login-status').dataset.tone = tone;
    show('login-status', !!text);
  }

  function logout(message = '', focus = true) {
    const previous = auth;
    auth = undefined;
    device = undefined;
    previous?.life.abort();
    previous?.api.close();
    listRead?.abort();
    workspaceRead?.abort();
    listRead = workspaceRead = undefined;
    clearFiles();
    for (const url of downloadUrls.keys()) releaseUrl(url);
    clearThread();
    $('device').removeAttribute('title');
    set('retention-note', ''); set('live-state', ''); set('account-status', '');
    workspaceId = undefined;
    workspaces = []; sessions = [];
    workspacePage = sessionPage = 0;
    drafts = new Drafts();
    commands.clear();
    journalRead++;
    listMessage = journalMessage = '';
    if ($('operations-dialog').open) $('operations-dialog').close();
    for (const id of ['workspace', 'sessions', 'operations', 'command-notice', 'list-status', 'device', 'scope', 'operations-status']) $(id).replaceChildren();
    for (const id of ['filter-sessions', 'draft', 'receipt-key', 'token']) $(id).value = '';
    $('token').type = 'password';
    $('show-token').setAttribute('aria-pressed', 'false');
    $('show-token').setAttribute('aria-label', 'Показать токен');
    set('show-token', 'Показать');
    $('token').disabled = $('connect').disabled = $('show-token').disabled = false;
    show('cancel-login', false);
    show('retry-connection', false);
    show('account', false); show('workbench', false); show('login', true);
    loginNotice(message, message ? 'warning' : 'ok');
    if (focus) $('token').focus();
  }

  function login(event) {
    event.preventDefault();
    if (auth) return;
    const field = $('token');
    const value = field.value.trim();
    field.value = '';
    if (!value || !/^[\x21-\x7e]+$/.test(value)) { loginNotice('Проверьте формат токена.', 'error'); field.focus(); return; }
    void openConnection({ token: value });
  }

  async function openConnection({ token = '', remembered = false, invitation = null }) {
    if (auth) return;
    const field = $('token');
    const connection = { life: new AbortController(), remembered };
    connection.api = createApi(token, { browser: remembered, signal: connection.life.signal,
      fetcher: (path, init) => globalThis.fetch(base + path, init), onUnauthorized: () => {
        if (current(connection) && device) logout('Доступ устройства истёк или отозван. Откройте новую ссылку.');
      },
    });
    auth = connection;
    field.disabled = $('connect').disabled = $('show-token').disabled = true;
    show('cancel-login', true);
    show('retry-connection', false);
    loginNotice(invitation ? 'Подключаем этот браузер…' : 'Проверяем доступ устройства…');
    try {
      if (invitation) await browserAction(base, 'invite', { invite: invitation.invite, proof: invitation.proof }, connection.life.signal);
      const me = await connection.api.request('/v1/me');
      if (!current(connection)) return;
      if (me?.protocol !== 1 || !['read', 'control'].includes(me.device?.scope) || typeof me.device.label !== 'string' || typeof me.device.id !== 'string') throw issue();
      if (invitation && pendingInvite === invitation) {
        pendingInvite = null;
        savePendingInvite(null);
      }
      device = me.device;
      set('device', device.label || 'Устройство');
      $('device').title = device.label;
      set('scope', device.scope === 'read' ? 'Просмотр' : 'Управление');
      set('operations-open', 'Команды');
      show('create-session', device.scope === 'control');
      show('login', false); show('workbench', true); show('account', true);
      $('sessions-heading').focus();
      await loadWorkspaces();
    } catch (error) {
      if (!current(connection)) return;
      if (invitation && error.status === 410) {
        pendingInvite = null;
        savePendingInvite(null);
        logout('Ссылка уже использована или её срок истёк. Если вы подключали этот браузер раньше, нажмите «Повторить подключение».');
        show('retry-connection', true);
      } else if (remembered && error.status === 401 && !invitation) {
        logout('Откройте одноразовую ссылку подключения или введите токен устройства.', false);
      } else {
        const text = invitation && error.status === 401 ? 'Чтобы запомнить вход, разрешите этому сайту сохранять cookie.' : explain(error);
        logout(text);
        if (remembered) show('retry-connection', true);
      }
    }
  }

  function connectBrowser(value = '') {
    if (!browser) return;
    if (value) {
      if (auth) logout('', false);
      if (pendingInvite?.invite !== value) {
        const bytes = crypto.getRandomValues(new Uint8Array(32));
        const proof = btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
        pendingInvite = { invite: value, proof, until: Date.now() + 60 * 60 * 1000 };
        savePendingInvite(pendingInvite);
      }
    }
    void openConnection({ remembered: true, invitation: pendingInvite });
  }

  async function signOut() {
    const connection = auth;
    if (!connection?.remembered) { logout(); return; }
    $('logout').disabled = true;
    set('account-status', '');
    try {
      await browserAction(base, 'logout', {}, connection.life.signal);
      if (current(connection)) logout('Вы вышли из Harbour.');
    } catch {
      if (current(connection)) set('account-status', 'Не удалось выйти. Проверьте соединение и попробуйте снова.');
    } finally { $('logout').disabled = false; }
  }

  function paintWorkspaceOptions() {
    const { page, slice, range, last } = paginate(workspaces, workspacePage);
    workspacePage = page;
    const options = slice.map(w => new Option(w.label, w.id));
    $('workspace').replaceChildren(...(options.length ? options : [new Option('Нет доступных пространств', '')]));
    $('workspace').disabled = options.length === 0;
    if (workspaceId) $('workspace').value = workspaceId;
    set('workspace-range', range);
    show('workspace-pages', workspaces.length > LIST_SIZE);
    $('workspace-prev').disabled = page === 0;
    $('workspace-next').disabled = last;
  }

  async function loadWorkspaces() {
    if (!auth || !device) return;
    const connection = auth;
    workspaceRead?.abort();
    const read = workspaceRead = new AbortController();
    listMessage = 'Загружаем рабочие пространства…';
    paintList();
    try {
      const items = namedItems(await connection.api.request('/v1/workspaces', { signal: read.signal }));
      if (!current(connection) || read.signal.aborted) return;
      workspaces = items;
      changeWorkspace(items[0]?.id);
    } catch (error) {
      if (!current(connection) || read.signal.aborted) return;
      listMessage = `${explain(error)} Нажмите «Обновить».`;
      paintWorkspaceOptions(); paintList();
    } finally { if (workspaceRead === read) workspaceRead = undefined; }
  }

  function changeWorkspace(id) {
    listRead?.abort();
    clearFiles();
    clearThread();
    workspaceId = id;
    sessions = [];
    sessionPage = 0;
    $('filter-sessions').value = '';
    listMessage = '';
    paintWorkspaceOptions();
    paintList();
    updateControls();
    if (id) void loadSessions({ first: true });
  }

  function clearThread() {
    navigation++;
    thread?.controller.abort();
    thread = undefined;
    $('workbench').dataset.pane = 'list';
    $('records').replaceChildren();
    $('draft').value = '';
    $('history-scroll').scrollTop = 0;
    set('record-update', '');
    set('thread-heading', 'Переписка'); set('thread-state', '');
    set('thread-workspace', ''); show('thread-workspace', false);
    set('empty-title', 'Выберите сессию'); set('empty-hint', 'Откройте сессию в списке, чтобы увидеть переписку.');
    for (const id of ['livebar', 'thread-state', 'composer-area', 'scroll-latest', 'next-history', 'catch-up', 'retention', 'retry-history', 'command-notice']) show(id, false);
    show('thread-empty', true);
  }

  async function loadSessions({ first = false, target, atNavigation = navigation } = {}) {
    if (!auth || !workspaceId) return;
    const connection = auth, w = workspaceId;
    listRead?.abort();
    const read = listRead = new AbortController();
    listMessage = sessions.length ? 'Обновляем список…' : 'Загружаем сессии…';
    paintList();
    try {
      const rows = namedItems(await connection.api.request(sessionsPath(w), { signal: read.signal }), true);
      if (!current(connection) || read.signal.aborted || w !== workspaceId) return;
      sessions = rows;
      listMessage = '';
      if (thread && !sessions.some(row => row.id === thread.s)) {
        clearThread(); listMessage = 'Выбранная сессия больше недоступна.';
      }
      paintList();
      if (navigation === atNavigation && target && rows.some(row => row.id === target)) openThread(target, true);
      else if (first && rows.length && !thread && !phone()) openThread(rows[0].id);
    } catch (error) {
      if (!current(connection) || read.signal.aborted) return;
      listMessage = `${explain(error)} Нажмите «Обновить».`;
      paintList();
    } finally { if (listRead === read) listRead = undefined; }
  }

  function paintList() {
    const query = $('filter-sessions').value.trim().toLocaleLowerCase('ru');
    const rows = query ? sessions.filter(row => `${row.name} ${row.id}`.toLocaleLowerCase('ru').includes(query)) : sessions;
    const { page, slice, range, last } = paginate(rows, sessionPage);
    sessionPage = page;
    const list = $('sessions');
    const focused = list.contains(document.activeElement) ? document.activeElement.dataset.session : null;
    const elements = slice.map(row => {
      const item = node('li');
      const button = node('button', undefined, 'session-row');
      button.type = 'button'; button.dataset.session = row.id;
      button.title = row.name || row.id;
      if (thread?.s === row.id) button.setAttribute('aria-current', 'true');
      const meta = node('span', STATUS.get(row.status) ?? row.status, 'session-meta');
      meta.dataset.mode = row.status;
      button.append(node('span', row.name || row.id, 'session-name'), meta);
      item.append(button); return item;
    });
    list.replaceChildren(...elements);
    if (focused) elements.find(el => el.firstChild.dataset.session === focused)?.firstChild.focus({ preventScroll: true });
    let summary = rows.length ? `Сессий в списке: ${rows.length}` : 'Сессий пока нет.';
    if (!rows.length && query) summary = 'Совпадений нет. Измените запрос.';
    if (!workspaceId) summary = 'Нет доступных рабочих пространств.';
    set('list-status', listMessage || summary);
    show('sessions-pages', rows.length > LIST_SIZE);
    set('sessions-range', range);
    $('sessions-prev').disabled = page === 0; $('sessions-next').disabled = last;
    $('filter-sessions').disabled = !workspaceId;
  }

  function openThread(s, focus = false, fromStart = false, resetCount = 0) {
    if (!auth || !workspaceId) return;
    const row = sessions.find(item => item.id === s);
    if (!row) return;
    const hasPosition = thread?.s === s && thread.hasPosition;
    clearThread();
    const t = thread = { w: workspaceId, s, path: sessionsPath(workspaceId, s), api: auth.api, controller: new AbortController(),
      window: new HistoryWindow(), status: row.status, start: 0, resetCount, hasPosition, positionRead: fromStart, newest: !fromStart, lastPhase: 'history', loading: false };
    $('workbench').dataset.pane = 'thread';
    set('thread-heading', row.name || row.id);
    set('thread-workspace', workspaces.find(w => w.id === t.w)?.name || t.w);
    show('thread-workspace', true);
    set('empty-title', 'Загружаем переписку…'); set('empty-hint', '');
    show('livebar', true); show('composer-area', true);
    $('draft').value = drafts.get(t.w, t.s)?.text ?? '';
    paintStatus(t, t.status); paintList(); updateControls();
    const waiting = sortedCommands().find(op => op.envelope?.w === t.w && op.envelope.s === s && unresolved(op));
    if (waiting) report(waiting, waiting.sending ? 'Отправляем команду…' : describeReceipt(waiting), 'warning', true);
    if (focus) $('thread-heading').focus();
    void readHistory(t, { tail: !fromStart });
  }

  function paintStatus(t, status) {
    t.status = status;
    set('thread-state', STATUS.get(status) ?? status);
    $('thread-state').dataset.mode = status;
    show('thread-state', !!status);
    const row = sessions.find(item => item.id === t.s);
    if (row && row.status !== status) { row.status = status; paintList(); }
    updateControls();
  }

  function live(text, tone = 'neutral', retry = false) {
    set('live-state', text);
    $('live-state').dataset.tone = tone;
    show('retry-history', retry);
  }

  function historyReset(t) {
    if (!selected(t)) return;
    if (t.resetCount < 1) {
      openThread(t.s, false, true, t.resetCount + 1);
      return;
    }
    t.lastPhase = 'reset';
    live('История снова изменилась. Перечитайте её с начала.', 'warning', true);
  }

  // Remove aged rows incrementally. A status-only frame must keep selection,
  // open details, focus and the reader’s scroll position intact.
  function paintRecords(t, oldCursor, tail, forceEnd = false) {
    const win = t.window, list = $('records'), scroller = $('history-scroll');
    const nearEnd = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 75;
    const anchor = !nearEnd && !forceEnd ? [...list.children].find(el => el.getBoundingClientRect().bottom > scroller.getBoundingClientRect().top) : null;
    const beforeTop = anchor?.getBoundingClientRect().top;
    while (list.firstChild && (!win.items.length || Number(list.firstChild.dataset.seq) < win.items[0].seq)) list.firstChild.remove();
    const fragment = document.createDocumentFragment();
    for (const row of win.items) {
      if (row.seq <= oldCursor) continue;
      const el = recordNode(row); el.dataset.seq = String(row.seq); fragment.append(el);
    }
    list.append(fragment);
    const prefix = [];
    if (t.resetCount) prefix.push('Сервер изменил историю. Чтение начато заново.');
    if (t.start) prefix.push(`Открыто с последних ${t.initialSpan} событий.`);
    if (win.hidden) prefix.push(`Ранние записи скрыты: ${win.hidden}.`);
    set('retention-note', prefix.join(' '));
    show('retention', !!prefix.length); show('from-start', !!(t.start || win.hidden));
    show('thread-empty', !win.items.length && !win.more);
    set('empty-title', t.start || win.cursor ? 'Здесь пока нет сообщений' : 'В сессии пока нет сообщений');
    set('empty-hint', t.start ? 'В открытой части истории есть только служебные события. Ранние записи доступны по кнопке «Читать с начала».' : 'Новые сообщения появятся в переписке автоматически.');
    const last = win.items.at(-1);
    if (tail && last?.seq > oldCursor) set('record-update', `Новая запись № ${last.seq}. ${KINDS.get(last.kind) ?? last.kind}.`);
    if (anchor?.isConnected && !forceEnd) scroller.scrollTop += anchor.getBoundingClientRect().top - beforeTop;
    if (forceEnd || (nearEnd && tail)) scroller.scrollTop = scroller.scrollHeight;
    show('scroll-latest', !win.more && scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight >= 75);
    paintStatus(t, win.status);
  }

  async function readHistory(t, { tail = false, catchUp = false } = {}) {
    if (!selected(t) || t.loading) return;
    t.loading = true; t.lastPhase = 'history';
    const signal = t.controller.signal;
    show('next-history', false); show('catch-up', false);
    live('Загружаем историю…');
    try {
      if (tail && !t.positionRead) {
        try {
          const position = await t.api.request(`${t.path}/position`, { signal });
          if (!validCursor(position?.next)) throw issue();
          const after = Math.max(0, position.next - 96);
          t.window.cursor = t.start = after;
          t.initialSpan = position.next - after; t.hasPosition = true;
        } catch (error) {
          if (!selected(t)) return;
          if (error?.status !== 404 && error?.status !== 501) throw error;
          t.newest = false;
        }
        t.positionRead = true;
      }
      let pages = 0;
      do {
        const before = t.window.cursor;
        const page = await t.api.request(`${t.path}/history?after=${before}&limit=60`, { signal });
        if (!selected(t)) return;
        t.window.apply(page);
        paintRecords(t, before, false, t.newest || catchUp);
        pages++;
        // Normal opening needs at most two 60-event pages behind /position.
        // A volatile log or older Host cannot trap the operator in unbounded reads.
      } while (t.window.more && ((t.newest && pages < 3) || (catchUp && pages < 12)));
      t.newest = false;
      if (t.window.more) {
        live('Есть следующая страница. Поток подключится в конце истории.');
        show('next-history', true); show('catch-up', true);
      } else {
        t.lastPhase = 'stream';
        void follow(t);
      }
    } catch (error) {
      if (!selected(t)) return;
      if (error?.code === 'cursor_reset') { historyReset(t); return; }
      live(explain(error), 'warning', true);
      if (!t.window.items.length) { set('empty-title', 'История не загружена'); set('empty-hint', 'Проверьте соединение и нажмите «Повторить».'); }
    } finally { t.loading = false; }
  }

  async function follow(t) {
    const signal = t.controller.signal;
    let failures = 0;
    while (selected(t)) {
      const attempt = new AbortController();
      const combined = AbortSignal.any([signal, attempt.signal]);
      let reader, watchdog, opened = 0;
      // Heartbeats count as traffic. A sleeping proxy is retried instead of
      // showing “connected” forever. Closing the view aborts the same fetch.
      const pulse = () => { clearTimeout(watchdog); watchdog = setTimeout(() => attempt.abort(), 45_000); };
      try {
        live('Подключаем поток…'); pulse();
        const stream = await t.api.request(`${t.path}/events?after=${t.window.cursor}`, { signal: combined, stream: true });
        if (!selected(t)) return;
        reader = stream.getReader();
        const text = new TextDecoder('utf-8', { fatal: true });
        const events = new EventDecoder();
        const handle = frame => {
          if (frame.type === 'reset') throw new ClientError(409, 'cursor_reset');
          if (frame.type === 'error') throw new ClientError(0, 'stream_closed');
          if (frame.type !== 'page') return;
          const before = t.window.cursor;
          let page; try { page = JSON.parse(frame.data); } catch { throw issue(); }
          t.window.apply(page, frame.id);
          if (before !== t.window.cursor) failures = 0;
          paintRecords(t, before, true);
          live(page.more ? 'Догружаем новые записи…' : 'Поток подключён', 'ok');
        };
        opened = Date.now();
        live('Поток подключён', 'ok');
        for (;;) {
          const { value, done } = await reader.read();
          if (!selected(t)) return;
          if (done) { events.push(text.decode(), handle); throw new ClientError(0, 'stream_closed'); }
          pulse();
          events.push(text.decode(value, { stream: true }), handle);
        }
      } catch (error) {
        if (!selected(t)) return;
        if (error?.code === 'cursor_reset') { historyReset(t); return; }
        if ([400, 403, 404].includes(error?.status) || error?.code === 'protocol_error') {
          live(`${explain(error)} Поток остановлен.`, 'warning', true);
          return;
        }
      } finally {
        clearTimeout(watchdog); attempt.abort();
        if (reader) { void reader.cancel().catch(() => {}); reader.releaseLock(); }
      }
      if (opened && Date.now() - opened > 30_000) failures = 0;
      const ms = backoff(failures++);
      live(`Связь прервана. Повтор через ${ms / 1000} с.`, 'warning');
      try { await delay(ms, signal); } catch { return; }
    }
  }

  const unresolved = op => ['submitted', 'unknown', 'pending'].includes(op.state) && !op.dismissed;
  const matches = (op, action, draft) => op.envelope && op.action === action && op.envelope.w === workspaceId &&
    (action === 'create' || op.envelope.s === thread?.s) && (action !== 'send' || op.envelope.body.text === draft);
  function outstanding(action, draft) {
    return [...commands.values()].find(op => unresolved(op) && matches(op, action, draft));
  }

  function updateControls() {
    const control = device?.scope === 'control';
    $('create-session').disabled = !control || !workspaceId || !!outstanding('create');
    $('files-open').disabled = !workspaceId;
    show('composer', !!thread && control);
    show('read-only', !!thread && !control);
    if (!thread) return;
    const text = $('draft').value, bytes = utf8.encode(text).length;
    const blocked = outstanding('send', text);
    $('send').disabled = !control || !text.trim() || bytes > MESSAGE_LIMIT || !!blocked;
    $('interrupt').disabled = !control || !!outstanding('interrupt');
    set('draft-hint', bytes > MESSAGE_LIMIT ? `${bytes} из ${MESSAGE_LIMIT} байт UTF-8` : 'Ctrl или ⌘ + Enter');
    $('draft-hint').dataset.tone = bytes > MESSAGE_LIMIT ? 'error' : '';
    $('draft').setAttribute('aria-invalid', String(bytes > MESSAGE_LIMIT));
  }

  function notice(text, tone, inspect = false) {
    if (!thread) return;
    const box = $('command-notice');
    box.replaceChildren(document.createTextNode(text));
    box.dataset.tone = tone;
    if (inspect) {
      const button = node('button', 'Открыть команды', 'text-button');
      button.type = 'button'; button.addEventListener('click', openJournal);
      box.append(button);
    }
    show('command-notice', true);
  }

  function localContext(op) {
    const c = op.envelope;
    return c && c.w === workspaceId && (!c.s || c.s === thread?.s);
  }

  function report(op, text, tone, inspect) {
    if (localContext(op) && (op.action !== 'create' || !phone() || $('workbench').dataset.pane === 'thread')) notice(text, tone, inspect);
    if (op.action === 'create' && op.envelope?.w === workspaceId) {
      listMessage = `${text}${inspect ? ' Откройте «Команды».' : ''}`;
      paintList();
    }
  }

  function applyReceipt(op, receipt) {
    // Older reads can finish after a newer receipt. A stale list or a delayed
    // 202 must never change a terminal receipt back to pending.
    const r = readReceipt(receipt);
    op.lookupNote = '';
    if (op.confirmed && (op.state === 'done' || op.state === 'rejected' || op.state === 'unknown')) return;
    op.state = r.state;
    op.confirmed = true;
    op.sessionId = r.sessionId;
    op.detail = r.code ? explain(new ClientError(0, r.code)) : '';
    if (op.envelope) report(op, describeReceipt(op), op.state === 'done' ? 'ok' : 'warning', op.state !== 'done');
    if (op.state === 'done' && op.envelope) {
      const c = op.envelope;
      if (op.action === 'send') {
        const original = drafts.get(c.w, c.s);
        drafts.acknowledge(c.w, c.s, c.draft);
        if (thread?.w === c.w && thread?.s === c.s && original === c.draft) $('draft').value = '';
      }
      if (op.action === 'create' && workspaceId === c.w) {
        void loadSessions({ target: r.sessionId, atNavigation: op.navigation });
      }
    }
  }

  function repaintCommands() {
    const waiting = [...commands.values()].filter(unresolved).length;
    set('operations-open', waiting ? `Команды (${waiting})` : 'Команды');
    updateControls();
    if ($('operations-dialog').open) paintJournal();
  }

  function describeReceipt(op) {
    if (op.state === 'done') {
      return op.action === 'create' ? 'Сессия создана.' : op.action === 'interrupt' ? 'Запрос на прерывание принят.' : 'Команда принята сервером.';
    }
    if (op.state === 'pending') return 'Команда в обработке. Проверьте квитанцию.';
    if (op.state === 'rejected') return `Команда отклонена до отправки.${op.detail ? ` ${op.detail}` : ''}`;
    return 'Исход команды неизвестен. Проверьте квитанцию и историю сессии.';
  }

  async function transmit(op) {
    const connection = auth;
    op.state = 'submitted'; op.confirmed = false; op.sending = true;
    report(op, 'Отправляем команду…', 'ok', false);
    repaintCommands();
    try {
      const receipt = await dispatch(connection.api, op.envelope);
      if (!current(connection)) return;
      applyReceipt(op, receipt);
    } catch (error) {
      if (!current(connection)) return;
      // These structured refusals occur before dispatch. A network failure,
      // malformed success or generic 5xx leaves the outcome uncertain.
      const refusals = ['invalid_request', 'invalid_key', 'read_only', 'not_found', 'too_large', 'demo_limit', 'receipt_capacity', 'busy', 'origin_denied', 'content_type'];
      if (!op.confirmed) {
        op.state = error instanceof ClientError && error.status > 0 && refusals.includes(error.code) ? 'rejected' : 'unknown';
        op.detail = explain(error);
      }
    } finally {
      op.sending = false;
      if (current(connection)) {
        report(op, describeReceipt(op), op.state === 'done' ? 'ok' : 'warning', op.state !== 'done');
        repaintCommands();
      }
    }
  }

  function reserveCommandSlot() {
    if (commands.size < 64) return true;
    for (const entry of sortedCommands().reverse()) {
      if (!entry.envelope || (!unresolved(entry) && !entry.sending)) { commands.delete(entry.key); return true; }
    }
    return false;
  }

  function submitAction(action) {
    if (!auth || device?.scope !== 'control' || !workspaceId || (action !== 'create' && !thread)) return;
    const text = $('draft').value;
    if (action === 'send' && !validMessage(text)) return;
    if (outstanding(action, text)) { openJournal(); return; }
    if (!reserveCommandSlot()) { journalMessage = 'Сначала проверьте неподтверждённые команды в журнале.'; openJournal(false); return; }
    if (action === 'interrupt') {
      const workspaceName = workspaces.find(w => w.id === thread.w)?.name || thread.w;
      const sessionName = sessions.find(s => s.id === thread.s)?.name || thread.s;
      if (!globalThis.confirm(`Прервать выполнение в сессии «${sessionName}» пространства «${workspaceName}»?`)) return;
    }
    if (action === 'send' && drafts.get(workspaceId, thread.s)?.text !== text) drafts.set(workspaceId, thread.s, text);
    let envelope;
    try { envelope = makeCommand(action, workspaceId, action === 'create' ? undefined : thread.s, action === 'send' ? drafts.get(workspaceId, thread.s) : undefined); }
    catch { journalMessage = 'Браузер не смог создать ключ команды. Откройте клиент в защищённом контексте.'; openJournal(false); return; }
    const op = { key: envelope.key, action, envelope, navigation, createdAt: Date.now(), state: 'submitted' };
    commands.set(op.key, op);
    void transmit(op);
  }

  function sortedCommands() { return [...commands.values()].sort((a, b) => b.createdAt - a.createdAt); }
  const dates = new Intl.DateTimeFormat('ru', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
  function paintJournal() {
    const list = $('operations');
    const focused = list.contains(document.activeElement) ? [document.activeElement.dataset.op, document.activeElement.dataset.key] : [];
    const rendered = [];
    for (const op of sortedCommands()) {
      const li = node('li'), head = node('div', undefined, 'op-head');
      head.append(node('strong', ACTIONS.get(op.action)), node('span', LABELS.get(op.state), 'chip'));
      li.append(head);
      if (op.createdAt) li.append(node('p', dates.format(op.createdAt), 'op-detail'));
      li.append(node('code', op.key, 'op-key'));
      if (op.sessionId) li.append(node('p', `Сессия ${op.sessionId}`, 'op-detail'));
      if (op.detail) li.append(node('p', op.detail, 'op-detail'));
      if (op.lookupNote) li.append(node('p', op.lookupNote, 'op-detail'));
      const button = (text, name, disabled) => {
        const b = node('button', text, 'button small'); b.type = 'button'; b.dataset.op = name; b.dataset.key = op.key;
        if (disabled) b.setAttribute('aria-disabled', 'true');
        li.append(b); return b;
      };
      button(op.checking ? 'Проверяем…' : 'Проверить квитанцию', 'lookup', op.checking);
      // After a negative exact lookup the operator can explicitly retry the
      // identical saved envelope. A refresh never repeats a POST.
      if (op.missing && op.envelope && !op.sending && unresolved(op) && device?.scope === 'control') button('Повторить с тем же ключом', 'retry', op.checking);
      if (op.envelope && ['pending', 'unknown'].includes(op.state) && !op.dismissed && !op.sending) button('Разрешить новую команду', 'dismiss');
      rendered.push(li);
    }
    list.replaceChildren(...rendered);
    if (focused.length) [...list.querySelectorAll('button')].find(b => b.dataset.op === focused[0] && b.dataset.key === focused[1])?.focus({ preventScroll: true });
    set('operations-status', journalMessage || (rendered.length ? `Квитанций в списке: ${rendered.length}` : 'У устройства пока нет команд.'));
  }

  async function refreshJournal() {
    if (!auth) return;
    const connection = auth, version = ++journalRead;
    journalMessage = 'Загружаем последние команды…'; paintJournal();
    try {
      const data = await connection.api.request('/v1/operations?limit=20');
      if (!current(connection) || version !== journalRead) return;
      if (!Array.isArray(data?.items)) throw issue();
      for (const row of data.items.slice(0, 20)) {
        if (!isKey(row?.key) || !ACTIONS.has(row.action) || !Number.isSafeInteger(row.createdAt) || Math.abs(row.createdAt) > 8.64e15) throw issue();
        const op = commands.get(row.key) ?? { key: row.key, action: row.action, createdAt: row.createdAt };
        applyReceipt(op, row); op.missing = false;
        if (commands.has(row.key) || reserveCommandSlot()) commands.set(row.key, op);
      }
      journalMessage = 'Загружены последние команды устройства.';
    } catch (error) {
      if (!current(connection) || version !== journalRead) return;
      journalMessage = `Список с сервера недоступен. ${explain(error)}`;
    }
    repaintCommands();
  }

  function openJournal(refresh = true) {
    if (!auth || !device) return;
    if (!$('operations-dialog').open) $('operations-dialog').showModal();
    paintJournal();
    if (refresh !== false) void refreshJournal();
  }

  async function checkReceipt(key) {
    if (!auth || !isKey(key)) { journalMessage = 'Проверьте формат ключа команды.'; paintJournal(); return; }
    const connection = auth;
    const op = commands.get(key) ?? { key, state: 'unknown', action: 'lookup', createdAt: Date.now() };
    if (!commands.has(key)) {
      if (!reserveCommandSlot()) { journalMessage = 'Проверьте незавершённые команды в списке.'; paintJournal(); return; }
      commands.set(key, op);
    }
    if (op.checking) return;
    op.checking = true; journalMessage = 'Проверяем квитанцию…'; paintJournal();
    try {
      const value = await lookup(connection.api, key);
      if (!current(connection)) return;
      applyReceipt(op, value);
      if (op.state !== 'rejected') op.detail = '';
      op.missing = false;
      journalMessage = describeReceipt(op);
    } catch (error) {
      if (!current(connection)) return;
      op.missing = error?.status === 404;
      const missing = op.confirmed && op.state === 'done' ? 'Сервер ранее подтвердил команду. Квитанция больше не найдена.' : 'Квитанция не найдена. Проверьте историю перед новым действием.';
      op.lookupNote = op.missing ? missing : explain(error);
      journalMessage = op.lookupNote;
    } finally { op.checking = false; if (current(connection)) repaintCommands(); }
  }

  function journalAction(event) {
    const button = event.target.closest('button[data-op]');
    if (!button || button.getAttribute?.('aria-disabled') === 'true') return;
    const op = commands.get(button.dataset.key);
    if (!op) return;
    if (button.dataset.op === 'lookup') { void checkReceipt(op.key); return; }
    if (!op.envelope || op.sending || device?.scope !== 'control') return;
    if (button.dataset.op === 'retry' && op.missing && unresolved(op)) {
      if (!globalThis.confirm('Квитанция отсутствует. Если она уже удалена с сервера, действие может повториться. Повторить запрос с исходным ключом?')) return;
      op.missing = false; void transmit(op);
    } else if (button.dataset.op === 'dismiss' && unresolved(op)) {
      if (!globalThis.confirm('Предыдущая команда могла выполниться. Разрешить отдельную команду с новым ключом?')) return;
      op.dismissed = true;
      journalMessage = 'Можно отправить отдельную команду. Исходная квитанция сохранена в списке.';
      repaintCommands();
    }
  }

  let filesView;
  const downloadUrls = new Map();
  function releaseUrl(url) {
    clearTimeout(downloadUrls.get(url)); downloadUrls.delete(url); URL.revokeObjectURL(url);
  }
  function clearFiles() {
    filesView?.controller.abort(); filesView = undefined;
    $('files').replaceChildren();
    set('files-status', ''); set('files-workspace', ''); show('files-pages', false);
    if ($('files-dialog').open) $('files-dialog').close();
  }
  function paintFiles(view) {
    const { slice, page, last, range } = paginate(view.items, view.page);
    view.page = page;
    const list = $('files');
    const focused = list.contains(document.activeElement) && document.activeElement.dataset.fileId;
    list.replaceChildren(...slice.map(file => {
      const li = node('li'), head = node('div', undefined, 'op-head');
      head.append(node('strong', safeFileName(file.name)));
      const unit = new Intl.NumberFormat('ru');
      const expiry = new Date(file.expiresAt).toLocaleString('ru', { dateStyle: 'medium', timeStyle: 'short' });
      li.append(head, node('p', `${unit.format(file.bytes)} Б · Доступен до ${expiry}`, 'op-detail'));
      const b = node('button', view.active === file.id ? 'Скачиваем…' : 'Скачать', 'button small');
      b.type = 'button'; b.dataset.fileId = file.id; b.disabled = file.expiresAt <= Date.now();
      if (view.active) b.setAttribute('aria-disabled', 'true');
      li.append(b); return li;
    }));
    if (focused) [...list.querySelectorAll('button')].find(b => b.dataset.fileId === focused)?.focus({ preventScroll: true });
    set('files-range', range); show('files-pages', view.items.length > LIST_SIZE);
    $('files-prev').disabled = !page; $('files-next').disabled = last;
    $('files-refresh').disabled = !!view.active;
  }
  async function loadFiles() {
    if (!auth || !workspaceId) return;
    const connection = auth;
    filesView?.controller.abort();
    const view = filesView = { w: workspaceId, controller: new AbortController(), page: 0, items: [] };
    const signal = view.controller.signal;
    if (!$('files-dialog').open) $('files-dialog').showModal();
    set('files-workspace', workspaces.find(w => w.id === view.w)?.name || view.w);
    set('files-status', 'Загружаем список файлов…'); paintFiles(view);
    try {
      const data = await connection.api.request(`/v1/workspaces/${encodeURIComponent(view.w)}/artifacts`, { signal });
      if (filesView !== view || !current(connection)) return;
      if (!Array.isArray(data?.items)) throw issue();
      const rows = data.items.map(f => {
        if (typeof f?.id !== 'string' || !f.id || f.id === '.' || f.id === '..' || typeof f.name !== 'string' ||
            !validCursor(f.bytes) || f.bytes > MAX_FILE || !/^[a-f0-9]{64}$/i.test(f.sha256) || !validCursor(f.expiresAt) || f.expiresAt > 8.64e15) throw issue();
        return f;
      });
      view.items = rows; paintFiles(view);
      set('files-status', rows.length ? `Опубликовано файлов: ${rows.length}` : 'У пространства пока нет опубликованных файлов.');
    } catch (error) { if (filesView === view && current(connection)) set('files-status', explain(error)); }
  }
  async function downloadFile(id) {
    const connection = auth, view = filesView;
    if (!connection || !view || view.active) return;
    const file = view.items.find(f => f.id === id);
    if (!file) return;
    view.active = id; paintFiles(view);
    set('files-status', 'Скачиваем файл и проверяем контрольную сумму…');
    try {
      const signal = view.controller.signal;
      const response = await connection.api.request(`/v1/workspaces/${encodeURIComponent(view.w)}/artifacts/${encodeURIComponent(id)}`, { signal, binary: true });
      const blob = await verifiedFile(response, file, signal);
      if (filesView !== view || !current(connection)) return;
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a'); link.href = url; link.download = safeFileName(file.name); link.hidden = true;
      document.body.append(link);
      try { link.click(); } finally { link.remove(); downloadUrls.set(url, setTimeout(() => releaseUrl(url), 5_000)); }
      set('files-status', 'Контрольная сумма совпала. Файл передан браузеру для сохранения.');
    } catch (error) {
      if (filesView === view && current(connection)) set('files-status', error?.code === 'file_integrity' ? 'Контрольная сумма не совпала. Обновите список файлов.' : explain(error));
    } finally { view.active = undefined; if (filesView === view) paintFiles(view); }
  }

  on('login-form', 'submit', login);
  on('cancel-login', 'click', () => logout('Подключение отменено.'));
  on('show-token', 'click', () => {
    const reveal = $('token').type === 'password';
    $('token').type = reveal ? 'text' : 'password';
    $('show-token').setAttribute('aria-pressed', String(reveal));
    $('show-token').setAttribute('aria-label', reveal ? 'Скрыть токен' : 'Показать токен');
    set('show-token', reveal ? 'Скрыть' : 'Показать');
  });
  on('logout', 'click', () => void signOut());
  on('retry-connection', 'click', () => connectBrowser());
  globalThis.addEventListener('pagehide', () => logout('', false));
  if (browser) {
    globalThis.addEventListener('hashchange', () => {
      const nextInvite = takeInvite(location, history);
      if (nextInvite) connectBrowser(nextInvite);
    });
    globalThis.addEventListener('pageshow', event => { if (event.persisted) connectBrowser(); });
  }
  on('workspace', 'change', () => changeWorkspace($('workspace').value));
  function turnWorkspacePage(direction) {
    const { page, slice } = paginate(workspaces, workspacePage + direction);
    if (slice.length) { workspacePage = page; changeWorkspace(slice[0].id); }
  }
  on('workspace-prev', 'click', () => turnWorkspacePage(-1));
  on('workspace-next', 'click', () => turnWorkspacePage(1));
  on('refresh-sessions', 'click', () => workspaceId ? void loadSessions() : void loadWorkspaces());
  on('filter-sessions', 'input', () => { sessionPage = 0; paintList(); });
  on('sessions-prev', 'click', () => { sessionPage--; paintList(); });
  on('sessions-next', 'click', () => { sessionPage++; paintList(); });
  on('sessions', 'click', event => {
    const b = event.target.closest('button[data-session]');
    if (!b) return;
    if (thread?.s !== b.dataset.session) openThread(b.dataset.session, true);
    else { $('workbench').dataset.pane = 'thread'; $('thread-heading').focus(); }
  });
  on('mobile-back', 'click', () => { $('workbench').dataset.pane = 'list'; navigation++; $('sessions-heading').focus(); });
  on('history-scroll', 'scroll', () => {
    const el = $('history-scroll');
    show('scroll-latest', !!thread && !thread.window.more && el.scrollHeight - el.scrollTop - el.clientHeight >= 75);
  });
  on('scroll-latest', 'click', () => { $('history-scroll').scrollTop = $('history-scroll').scrollHeight; });
  on('from-start', 'click', () => { if (thread) openThread(thread.s, false, true); });
  on('next-history', 'click', () => { if (thread) void readHistory(thread); });
  on('catch-up', 'click', () => {
    if (!thread) return;
    if (thread.hasPosition) openThread(thread.s);
    else void readHistory(thread, { catchUp: true });
  });
  on('retry-history', 'click', () => {
    if (!thread) return;
    if (thread.lastPhase === 'stream') { show('retry-history', false); void follow(thread); }
    else if (thread.lastPhase === 'reset') openThread(thread.s, false, true);
    else void readHistory(thread, { tail: !thread.positionRead });
  });
  on('draft', 'input', () => {
    if (!thread || device?.scope !== 'control') return;
    drafts.set(thread.w, thread.s, $('draft').value); updateControls();
  });
  on('composer', 'submit', event => { event.preventDefault(); submitAction('send'); });
  on('draft', 'keydown', event => {
    if (event.key === 'Enter' && !event.isComposing && (event.ctrlKey || event.metaKey)) {
      event.preventDefault(); if (!$('send').disabled && !event.repeat) $('composer').requestSubmit();
    }
  });
  on('interrupt', 'click', () => submitAction('interrupt'));
  on('create-session', 'click', () => submitAction('create'));
  on('operations-open', 'click', () => openJournal());
  on('operations-close', 'click', () => $('operations-dialog').close());
  on('operations-refresh', 'click', refreshJournal);
  on('operations', 'click', journalAction);
  on('receipt-form', 'submit', event => {
    event.preventDefault(); const key = $('receipt-key').value.trim(); $('receipt-key').value = ''; void checkReceipt(key);
  });
  on('files-open', 'click', loadFiles);
  on('files-close', 'click', clearFiles);
  on('files-dialog', 'cancel', event => { event.preventDefault(); clearFiles(); });
  on('files-refresh', 'click', loadFiles);
  on('files-prev', 'click', () => { if (filesView) { filesView.page--; paintFiles(filesView); } });
  on('files-next', 'click', () => { if (filesView) { filesView.page++; paintFiles(filesView); } });
  on('files', 'click', event => { const b = event.target.closest('button[data-file-id]'); if (b) void downloadFile(b.dataset.fileId); });
  if (pairing) {
    $('token').value = pairing;
    login({ preventDefault() {} });
  } else if (browser) connectBrowser(invite);
}

export function takePairing(location, history) {
  const fragment = location.hash;
  if (!fragment.startsWith('#pair=')) return '';
  history.replaceState(null, '', location.pathname + location.search);
  const token = fragment.slice(6);
  return /^hb1_[A-Za-z0-9_-]{43}$/.test(token) ? token : '';
}

export function takeInvite(location, history) {
  const fragment = location.hash;
  if (!fragment.startsWith('#invite=')) return '';
  history.replaceState(null, '', location.pathname + location.search);
  const value = fragment.slice(8);
  return INVITE_TOKEN.test(value) ? value : '';
}

if (typeof document !== 'undefined') {
  const base = location.pathname === '/harbour/' ? '/harbour' : '';
  const browser = !!base && location.protocol === 'https:';
  const invite = browser ? takeInvite(location, history) : '';
  mount({ base, browser, invite, pairing: base ? takePairing(location, history) : '' });
}
