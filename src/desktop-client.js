// Bundled into the Harness Client factory. React and the plugin context are owned by DSH.
const desktopEndpoint = '/api/harbour-desktop';
const resourceId = /^[A-Za-z0-9_][A-Za-z0-9._:@-]{0,191}$/;
const operationKey = /^[A-Za-z0-9_-]{16,128}$/;
const messageLimit = 8192;
const historyLimit = 240;
const historyPageSize = 60;
const receiptStates = new Set(['pending', 'done', 'rejected', 'unknown']);
const actions = new Set(['create', 'send', 'interrupt']);
const validCursor = value => Number.isSafeInteger(value) && value >= 0;
const isResource = value => typeof value === 'string' && resourceId.test(value);
const requestError = (code, status = 0) => Object.assign(new Error('Harbour desktop request failed'), { code, status });
const invalidResponse = () => requestError('invalid_response');

export function validDesktopInvite(link) {
  if (typeof link !== 'string' || link.length > 1024) return false;
  const match = /^https:\/\/([^\s/@?#\\%\p{Cc}\p{Cf}]+)\/harbour\/#desktop=hdi1_[A-Za-z0-9_-]{43}$/u.exec(link);
  return !!match && match[0] === link && match[1].length <= 504 && !match[1].endsWith(':') && URL.canParse(link);
}

export function desktopGoogleOrigin(value) {
  if (typeof value !== 'string' || value.length > 513) return '';
  const match = /^https:\/\/([^/?#@\\%\s\p{Cc}\p{Cf}]+)\/?$/u.exec(value);
  if (!match || match[0] !== value || match[1].endsWith(':') || !URL.canParse(value)) return '';
  return new URL(value).origin;
}

export function readDesktopGoogleStart(origin, value) {
  const prefix = `${origin}/harbour/google/continue/`;
  const id = typeof value?.url === 'string' && value.url.startsWith(prefix) ? value.url.slice(prefix.length) : '';
  if (desktopGoogleOrigin(origin) !== origin || id.length !== 43 || !/^[A-Za-z0-9_-]+$/.test(id) ||
    typeof value?.code !== 'string' || value.code.length !== 8 || !/^[0-9a-f]+$/.test(value.code)) throw invalidResponse();
  return { id, url: `${prefix}${id}`, code: value.code };
}

// This is the renderer's only network entry point. Oracle addresses, keys and
// upstream paths are data for the local bridge, never Fetch destinations.
export function createDesktopApi(fetcher = globalThis.fetch) {
  async function bridge(payload, { signal, stream = false } = {}) {
    signal?.throwIfAborted();
    const timeout = stream ? null : AbortSignal.timeout(payload.action === 'pair' ? 40_000 : 30_000);
    const combined = signal && timeout ? AbortSignal.any([signal, timeout]) : signal || timeout;
    const pending = fetcher(desktopEndpoint, {
      method: 'POST', credentials: 'same-origin', mode: 'same-origin', redirect: 'error', cache: 'no-store',
      referrerPolicy: 'strict-origin', signal: combined,
      headers: { 'X-Harbour-Desktop': '1', 'Content-Type': 'application/json', Accept: stream ? 'text/event-stream' : 'application/json' },
      body: JSON.stringify(payload),
    });
    payload = undefined;
    const response = await pending;
    combined?.throwIfAborted();
    const type = response.headers.get('content-type') || '';
    if (stream && response.ok && /^text\/event-stream(?:\s*;|$)/i.test(type) && response.body) return response.body;
    const json = /^application\/json(?:\s*;|$)/i.test(type);
    let result;
    if (json) {
      try { result = await response.json(); }
      catch { combined?.throwIfAborted(); }
    } else if (response.body) {
      void response.body.cancel().catch(() => {});
    }
    combined?.throwIfAborted();
    const code = result?.error?.code;
    if (!response.ok || result?.error) throw requestError(typeof code === 'string' ? code : 'http_error', response.status);
    if (stream || !result || typeof result !== 'object' || Array.isArray(result)) throw invalidResponse();
    return result;
  }
  return {
    bridge,
    request(path, { signal, stream, key, body } = {}) {
      if (typeof path !== 'string' || !/^\/v1\//.test(path) || /[#\\]/.test(path)) throw invalidResponse();
      const mutation = body !== undefined;
      if (mutation && (typeof key !== 'string' || !operationKey.test(key))) throw invalidResponse();
      return bridge({ action: 'request', method: mutation ? 'POST' : 'GET', path, ...(mutation ? { key, body } : {}) }, { signal, stream });
    },
  };
}

function sessionPath(workspace, session) {
  if (!isResource(workspace) || (session !== undefined && !isResource(session))) throw invalidResponse();
  const base = `/v1/workspaces/${encodeURIComponent(workspace)}/sessions`;
  return session === undefined ? base : `${base}/${encodeURIComponent(session)}`;
}

function readCatalog(value, sessions = false) {
  if (!Array.isArray(value?.items) || value.items.length > 4096) throw invalidResponse();
  const ids = new Set();
  const names = new Map();
  const rows = value.items.map(row => {
    if (!isResource(row?.id) || ids.has(row.id) || typeof row.name !== 'string' || (sessions && typeof row.status !== 'string')) throw invalidResponse();
    ids.add(row.id);
    const name = row.name || row.id;
    names.set(name, (names.get(name) || 0) + 1);
    return { id: row.id, name, status: row.status };
  });
  return rows.map(row => ({ ...row, label: names.get(row.name) === 1 ? row.name : `${row.name} · ${row.id}` }));
}

function safeOrigin(value) {
  if (typeof value !== 'string' || value.length > 2048 || !URL.canParse(value)) return '';
  const url = new URL(value);
  return url.protocol === 'https:' && !url.username && !url.password && url.pathname === '/' && !url.search && !url.hash ? url.origin : '';
}

function readConnection(value) {
  if (value?.paired === false) return { paired: false };
  if (value?.paired !== true) throw invalidResponse();
  const device = value.device;
  const expiresAt = value.expiresAt ?? device?.expiresAt;
  return {
    paired: true,
    origin: safeOrigin(value.origin),
    expiresAt: Number.isFinite(expiresAt) && expiresAt > 0 && expiresAt <= 8.64e15 ? expiresAt : null,
    id: isResource(device?.id) ? device.id : '',
    label: typeof device?.label === 'string' ? device.label.slice(0, 80) : '',
    control: device?.scope === 'control',
  };
}

export async function verifyDesktopConnection(api, connection, signal) {
  const reply = await api.request('/v1/me', { signal });
  if (reply.protocol !== 1 || !isResource(reply.device?.id) || !['read', 'control'].includes(reply.device.scope) ||
      (connection.id && connection.id !== reply.device.id)) throw invalidResponse();
  return readConnection({ paired: true, origin: connection.origin, device: reply.device });
}

export function applyHistoryPage(current, page, eventId) {
  if (!Array.isArray(page?.items) || page.items.length > historyPageSize || !validCursor(page.next) ||
      page.next < current.next || typeof page.more !== 'boolean' || typeof page.status !== 'string' ||
      (page.more && page.next === current.next) || (eventId !== undefined && eventId !== String(page.next))) throw invalidResponse();
  let prior = current.next;
  const added = page.items.map(row => {
    if (!validCursor(row?.seq) || row.seq <= prior || row.seq > page.next ||
        !['user', 'assistant'].includes(row.kind) || typeof row.text !== 'string') throw invalidResponse();
    prior = row.seq;
    return { seq: row.seq, kind: row.kind, text: row.text };
  });
  const items = added.length ? current.items.concat(added).slice(-historyLimit) : current.items;
  return { ...current, items, next: page.next, more: page.more, status: page.status,
    dropped: current.dropped || current.items.length + added.length > historyLimit };
}

// SSE frames commit only at a blank line. If the carrier drops a partial frame,
// reconnecting from the applied `next` replays it, including status-only pages.
export function createEventDecoder(emit) {
  const limit = 4 * 1024 * 1024;
  let line = '', afterCR = false, type = '', id = '', size = 0;
  let data = [];
  function consume() {
    if (!line) {
      if (data.length) emit({ type, id, data: data.join('\n') });
      type = id = '';
      data = [];
      size = 0;
      return;
    }
    size += line.length + 1;
    if (size > limit) throw invalidResponse();
    const split = line.indexOf(':');
    const field = split === -1 ? line : line.slice(0, split);
    let value = split === -1 ? '' : line.slice(split + 1);
    if (value.startsWith(' ')) value = value.slice(1);
    if (field === 'data') data.push(value);
    else if (field === 'event') type = value;
    else if (field === 'id' && !value.includes('\0')) id = value;
    line = '';
  }
  return text => {
    if (!text.length) return;
    let start = afterCR && text[0] === '\n' ? 1 : 0;
    afterCR = false;
    const breaks = /[\r\n]/g;
    breaks.lastIndex = start;
    for (let match; (match = breaks.exec(text));) {
      line += text.slice(start, match.index);
      consume();
      start = match.index + 1;
      if (match[0] === '\r') {
        if (text[start] === '\n') breaks.lastIndex = ++start;
        else if (start === text.length) afterCR = true;
      }
    }
    line += text.slice(start);
    if (line.length + size > limit) throw invalidResponse();
  };
}

function delay(ms, signal) {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const abort = () => { clearTimeout(timer); reject(signal.reason); };
    const timer = setTimeout(() => { signal.removeEventListener('abort', abort); resolve(); }, ms);
    signal.addEventListener('abort', abort, { once: true });
  });
}

export async function followDesktopHistory(api, path, {
  signal, getPage, onPage, onState, pause = delay, watchdogMs = 45_000, maxRetries = 5,
}) {
  let failures = 0;
  while (!signal.aborted) {
    const attempt = new AbortController();
    const attemptSignal = AbortSignal.any([signal, attempt.signal]);
    let reader, watchdog;
    let openedAt = 0;
    const pulse = () => {
      clearTimeout(watchdog);
      watchdog = setTimeout(() => attempt.abort(), watchdogMs);
    };
    try {
      onState('openingStream');
      pulse();
      const stream = await api.request(`${path}/events?after=${getPage().next}`, { signal: attemptSignal, stream: true });
      reader = stream.getReader();
      attemptSignal.throwIfAborted();
      const decoder = new TextDecoder('utf-8', { fatal: true });
      const push = createEventDecoder(frame => {
        if (frame.type === 'reset') throw requestError('cursor_reset', 409);
        if (frame.type === 'error') throw requestError('stream_closed');
        if (frame.type !== 'page') return;
        let page;
        try { page = JSON.parse(frame.data); } catch { throw invalidResponse(); }
        const before = getPage();
        const applied = applyHistoryPage(before, page, frame.id);
        if (applied.next > before.next) failures = 0;
        onPage(applied);
      });
      openedAt = Date.now();
      onState('live');
      while (true) {
        const { value, done } = await reader.read();
        attemptSignal.throwIfAborted();
        if (done) break;
        pulse();
        let text;
        try { text = decoder.decode(value, { stream: true }); } catch { throw invalidResponse(); }
        push(text);
      }
    } catch (error) {
      if (signal.aborted) return;
      if (['cursor_reset', 'invalid_response'].includes(error?.code) || [400, 401, 403, 404].includes(error?.status)) throw error;
    } finally {
      clearTimeout(watchdog);
      attempt.abort();
      if (reader) { void reader.cancel().catch(() => {}); reader.releaseLock(); }
    }
    if (signal.aborted) return;
    if (openedAt && Date.now() - openedAt >= 30_000) failures = 0;
    if (failures >= maxRetries) throw requestError('stream_stopped');
    onState('reconnecting');
    try { await pause(Math.min(12_000, 1000 * 2 ** failures++), signal); }
    catch (error) { if (!signal.aborted) throw error; }
  }
}

function readReceipt(value, action) {
  if (!receiptStates.has(value?.state) || (value.result?.sessionId !== undefined && !isResource(value.result.sessionId)) ||
      (action === 'create' && value.state === 'done' && !isResource(value.result?.sessionId))) throw invalidResponse();
  return { state: value.state, sessionId: value.result?.sessionId, code: typeof value.result?.code === 'string' ? value.result.code : undefined };
}

function readRecent(value) {
  if (!Array.isArray(value?.items) || value.items.length > 20) throw invalidResponse();
  return value.items.map(row => {
    if (typeof row?.key !== 'string' || !operationKey.test(row.key) || !actions.has(row.action)) throw invalidResponse();
    return { key: row.key, action: row.action, ...readReceipt(row, row.action), confirmed: true };
  });
}

// A failed reply may mean Harness accepted the command. Recovery is read-only.
export function lookupDesktopReceipt(api, key, action, signal) {
  if (typeof key !== 'string' || !operationKey.test(key) || !actions.has(action)) throw invalidResponse();
  return api.request(`/v1/operations/${encodeURIComponent(key)}`, { signal }).then(value => readReceipt(value, action));
}

export function latestDesktopReceipts(api, signal) {
  return api.request('/v1/operations?limit=20', { signal }).then(readRecent);
}

const errorLabels = new Map([
  ['not_paired', 'notPaired'], ['forbidden', 'localProof'], ['session_required', 'localProof'],
  ['invalid_invite', 'invalidInvite'], ['invite_unavailable', 'usedInvite'], ['secure_origin_required', 'localProof'],
  ['upstream_unavailable', 'hostUnavailable'], ['upstream_timeout', 'timeout'], ['read_timeout', 'timeout'],
  ['credential_unavailable', 'credentialUnavailable'], ['not_active', 'notActive'],
  ['read_only', 'readOnly'], ['too_large', 'tooLarge'], ['not_found', 'notFound'], ['busy', 'busy'],
  ['receipt_capacity', 'busy'], ['invalid_response', 'invalidResponse'], ['stream_stopped', 'streamStopped'],
]);
const preDispatch = new Set(['invalid_request', 'invalid_key', 'read_only', 'not_found', 'too_large',
  'receipt_capacity', 'busy', 'content_type', 'origin_denied', 'not_paired', 'forbidden']);
function explain(error, purpose = '') {
  const known = errorLabels.get(error?.code);
  if (known) return known;
  if (error?.status === 410 && purpose === 'pair') return 'usedInvite';
  if (error?.status === 401 && purpose === 'request' && error.code === 'unauthorized') return 'notPaired';
  if (error?.status === 401 || error?.status === 403) return 'localProof';
  if (error?.status === 404) return purpose === 'request' ? 'notFound' : 'desktopUnavailable';
  if (error?.status === 429) return 'busy';
  if (error?.name === 'TimeoutError') return 'timeout';
  return purpose === 'pair' ? 'pairFailed' : 'requestFailed';
}

const desktopEn = {
  title: 'Harbour', connect: 'Connect server', settings: 'Connection settings', close: 'Close',
  connectIntro: 'Open your server’s Harness workspaces and sessions from this Desktop app.',
  googleTitle: 'Google sign-in', googleOrigin: 'Harbour HTTPS server origin', googleStart: 'Sign in with Google',
  googleOpen: 'Continue in browser', googleWaiting: 'Waiting for browser confirmation…',
  googleCodeHint: 'Enter this code only on the Harbour server you chose. Never share it or use a code from someone else.',
  googleInvalidOrigin: 'Enter an HTTPS server origin, such as https://harbour.example.',
  googleDisabled: 'Google sign-in is unavailable on this Harbour server.', googleDenied: 'Google sign-in was denied.',
  googleExpired: 'Google sign-in expired. Start again.', googleFailed: 'Google sign-in could not be completed. Start again.',
  pairingTitle: 'Connect a Harbour server', invite: 'One-time Desktop invite', paste: 'Paste',
  inviteHint: 'Copy a Desktop invite from Harbour on your server and paste the whole link here. Keep it private and redeem it only in this panel.',
  replaceHint: 'A new invite replaces this Desktop connection.', clipboardHelp: 'Press Ctrl+V in the invite field to paste the link.',
  checking: 'Checking the local connection…', connecting: 'Connecting…', disconnecting: 'Disconnecting…', retry: 'Retry',
  checkConnection: 'Check connection', connected: 'Connected', connectionNeedsAttention: 'Connection needs attention', saved: 'Saved on this Desktop', host: 'Server',
  device: 'Device', access: 'Access', expiration: 'Expires', read: 'View only', control: 'Manage sessions', unavailable: 'Unavailable',
  reconnect: 'Reconnect with a new invite', disconnect: 'Disconnect', cancel: 'Cancel',
  confirmDisconnect: 'Remove the saved connection from this Desktop? Harbour will try to revoke this device on the server.',
  disconnected: 'Disconnected. A new invite is required to connect again.',
  localOnly: 'Connection removed from this Desktop. Revocation could not be confirmed. Revoke the device in Harbour on the server if needed.',
  invalidInvite: 'Paste the full HTTPS Desktop invite from Harbour. A Desktop invite contains #desktop= after /harbour/.',
  usedInvite: 'This invite is expired, already used, or tied to another device. Create a fresh Desktop invite in Harbour on the server.',
  localProof: 'This app could not prove it has local access. Open Harbour in the official DeepSeek Harness Desktop app and check that the Harbour plugin is enabled.',
  desktopUnavailable: 'The Desktop bridge is unavailable. Check that the Harbour plugin is enabled in your Desktop profile.',
  notPaired: 'The connection is missing, expired, or revoked. Check connection settings or pair with a fresh Desktop invite.',
  hostUnavailable: 'The server did not answer over HTTPS. Check your network, the server address, and its TLS certificate.',
  pairFailed: 'The connection could not be confirmed. Check the local connection before requesting a fresh invite.',
  credentialUnavailable: 'Desktop could not access its credential store. Sign in to your Windows profile and reopen DeepSeek Harness Desktop.',
  notActive: 'There is no active run to stop.',
  busy: 'Harbour is busy. Wait a moment and try again.', timeout: 'The request timed out. Check the connection and try again.',
  requestFailed: 'Could not reach Harbour. Check your connection and try again.', invalidResponse: 'The Harbour server sent an unexpected response.',
  notFound: 'This workspace or session is unavailable. Refresh the session list.', readOnly: 'This connection has view-only access.',
  workspace: 'Workspace', workspacesLoading: 'Loading workspaces…', noWorkspaces: 'No workspaces are available to this connection.',
  sessions: 'Sessions', sessionsLoading: 'Loading sessions…', noSessions: 'No sessions in this workspace.', pickSession: 'Select a session to open its history.',
  sessionsUpdated: 'The new session was created. Refresh the list if it is not visible yet.', refreshSessions: 'Refresh sessions', newSession: 'New session',
  backToSessions: 'Back to sessions', filterSessions: 'Filter sessions', noMatches: 'No matching sessions.', moreSessions: 'Show more sessions',
  idle: 'Idle', running: 'Running', needs_input: 'Needs input on the server', statusUnknown: 'Status unavailable',
  history: 'Session history', loadingHistory: 'Loading history…', openingStream: 'Opening live updates…', live: 'Live updates',
  reconnecting: 'Live updates disconnected. Reconnecting…', streamStopped: 'Live updates are paused. Reconnect to continue.',
  resetHistory: 'The remote history changed. Reloading the recent messages…', reconnectStream: 'Reconnect live updates',
  olderAvailable: 'Showing recent messages.', fromStart: 'Read from start', nextHistory: 'Load next page',
  recentHistory: 'Jump to recent messages', olderHidden: 'Earlier messages have scrolled out of this view.', noMessages: 'No messages in this session yet.',
  jumpBottom: 'Jump to latest', user: 'You', assistant: 'Assistant', readOnlyComposer: 'This connection can view sessions and history.',
  promptLabel: 'Message', prompt: 'Message this session…', send: 'Send', interrupt: 'Stop run',
  confirmStop: 'Request a stop for the current run? Messages may still be queued.', confirmStopButton: 'Request stop',
  tooLarge: 'Messages can contain up to 8,192 bytes in UTF-8.', shortcut: 'Ctrl+Enter to send',
  receipts: 'Command receipts', latestReceipts: 'Latest receipts', refresh: 'Refresh', noReceipts: 'No command receipts yet.',
  submitting: 'Sending command…', checkingReceipt: 'Checking receipt…', checkReceipt: 'Check receipt',
  pending: 'Pending', done: 'Accepted', rejected: 'Rejected', unknown: 'Unknown outcome',
  create: 'Create session', sendAction: 'Send message', interruptAction: 'Stop run',
  createDone: 'Session created.', sendDone: 'Message accepted by Harness. Follow the session for the result.',
  interruptDone: 'Stop requested. Follow the session for its current status.',
  pendingHelp: 'Harness is processing the command. Check its receipt before submitting again.',
  unknownHelp: 'Check the receipt and review session history before sending another command.',
  noReceipt: 'No receipt was found for this key. Check the session and latest receipts before trying again.',
  releaseCommand: 'Allow another command', releaseWarning: 'The previous command might still run. Allow a new command with a different key?',
  releaseConfirm: 'Allow new command', keyUnavailable: 'This Desktop context could not generate a command key.',
  commandLimit: 'Resolve an unconfirmed receipt before sending another command.',
};

const desktopRu = {
  title: 'Harbour', connect: 'Подключить сервер', settings: 'Настройки подключения', close: 'Закрыть',
  connectIntro: 'Открывайте рабочие области и сессии Harness вашего сервера в приложении Desktop.',
  googleTitle: 'Вход через Google', googleOrigin: 'HTTPS-адрес сервера Harbour', googleStart: 'Войти через Google',
  googleOpen: 'Продолжить в браузере', googleWaiting: 'Ожидание подтверждения в браузере…',
  googleCodeHint: 'Введите этот код только на выбранном сервере Harbour. Не сообщайте его другим и не вводите чужой код.',
  googleInvalidOrigin: 'Введите HTTPS-адрес сервера, например https://harbour.example.',
  googleDisabled: 'Вход через Google недоступен на этом сервере Harbour.', googleDenied: 'Вход через Google отклонён.',
  googleExpired: 'Время входа через Google истекло. Начните заново.', googleFailed: 'Не удалось войти через Google. Начните заново.',
  pairingTitle: 'Подключение к серверу Harbour', invite: 'Одноразовая ссылка для Desktop', paste: 'Вставить',
  inviteHint: 'Скопируйте ссылку для Desktop в Harbour на сервере и вставьте её целиком. Храните ссылку в тайне и используйте только в этой панели.',
  replaceHint: 'Новая ссылка заменит сохранённое подключение.', clipboardHelp: 'Нажмите Ctrl+V в поле ссылки.',
  checking: 'Проверяем локальное подключение…', connecting: 'Подключаемся…', disconnecting: 'Отключаемся…', retry: 'Повторить',
  checkConnection: 'Проверить подключение', connected: 'Подключено', connectionNeedsAttention: 'Проверьте подключение', saved: 'Сохранено в Desktop', host: 'Сервер',
  device: 'Устройство', access: 'Доступ', expiration: 'Действует до', read: 'Только просмотр', control: 'Управление сессиями', unavailable: 'Нет данных',
  reconnect: 'Подключиться по новой ссылке', disconnect: 'Отключить', cancel: 'Отмена',
  confirmDisconnect: 'Удалить сохранённое подключение? Harbour попытается отозвать доступ этого устройства на сервере.',
  disconnected: 'Подключение удалено. Для повторного подключения нужна новая ссылка.',
  localOnly: 'Подключение удалено из Desktop. Сервер не подтвердил отзыв доступа. При необходимости отзовите устройство в Harbour на сервере.',
  invalidInvite: 'Вставьте полную HTTPS-ссылку для Desktop из Harbour. После /harbour/ в ней должно быть #desktop=.',
  usedInvite: 'Срок ссылки истёк, либо она уже использована или привязана к другому устройству. Создайте новую ссылку для Desktop в Harbour на сервере.',
  localProof: 'Не удалось подтвердить локальный доступ. Откройте Harbour в официальном DeepSeek Harness Desktop и убедитесь, что плагин Harbour включён.',
  desktopUnavailable: 'Интерфейс Harbour Desktop недоступен. Проверьте, включён ли плагин Harbour в профиле Desktop.',
  notPaired: 'Подключение отсутствует, истекло или отозвано. Проверьте настройки подключения либо воспользуйтесь новой ссылкой для Desktop.',
  hostUnavailable: 'Сервер не ответил по HTTPS. Проверьте сеть, адрес сервера и его сертификат TLS.',
  pairFailed: 'Не удалось подтвердить подключение. Проверьте локальное подключение, прежде чем запрашивать новую ссылку.',
  credentialUnavailable: 'Desktop не смог открыть хранилище учётных данных. Войдите в свой профиль Windows и перезапустите DeepSeek Harness Desktop.',
  notActive: 'Сейчас нет активного выполнения, которое можно остановить.',
  busy: 'Harbour занят. Подождите немного и повторите попытку.', timeout: 'Время ожидания истекло. Проверьте подключение и попробуйте снова.',
  requestFailed: 'Не удалось связаться с Harbour. Проверьте подключение и повторите попытку.', invalidResponse: 'Сервер Harbour прислал неожиданный ответ.',
  notFound: 'Рабочая область или сессия недоступна. Обновите список сессий.', readOnly: 'Доступен только просмотр.',
  workspace: 'Рабочая область', workspacesLoading: 'Загружаем рабочие области…', noWorkspaces: 'Этому подключению не доступны рабочие области.',
  sessions: 'Сессии', sessionsLoading: 'Загружаем сессии…', noSessions: 'В этой рабочей области пока нет сессий.', pickSession: 'Выберите сессию, чтобы открыть её историю.',
  sessionsUpdated: 'Сессия создана. Если её ещё не видно, обновите список.', refreshSessions: 'Обновить сессии', newSession: 'Новая сессия',
  backToSessions: 'К списку сессий', filterSessions: 'Поиск сессий', noMatches: 'Подходящих сессий нет.', moreSessions: 'Показать ещё сессии',
  idle: 'Ожидает', running: 'В работе', needs_input: 'Ожидает ответа на сервере', statusUnknown: 'Статус недоступен',
  history: 'История сессии', loadingHistory: 'Загружаем историю…', openingStream: 'Подключаем обновления…', live: 'Обновления подключены',
  reconnecting: 'Поток прервался. Переподключаемся…', streamStopped: 'Обновления приостановлены. Подключите их снова.',
  resetHistory: 'История на сервере изменилась. Загружаем последние сообщения…', reconnectStream: 'Подключить обновления',
  olderAvailable: 'Показаны последние сообщения.', fromStart: 'Читать с начала', nextHistory: 'Загрузить следующую страницу',
  recentHistory: 'К последним сообщениям', olderHidden: 'Ранние сообщения больше не отображаются в этой панели.', noMessages: 'В этой сессии пока нет сообщений.',
  jumpBottom: 'К последнему сообщению', user: 'Вы', assistant: 'Ассистент', readOnlyComposer: 'С этим подключением можно просматривать сессии и историю.',
  promptLabel: 'Сообщение', prompt: 'Напишите сообщение…', send: 'Отправить', interrupt: 'Остановить выполнение',
  confirmStop: 'Запросить остановку текущего выполнения? Сообщения могут остаться в очереди.', confirmStopButton: 'Запросить остановку',
  tooLarge: 'Сообщение может содержать до 8 192 байт в UTF-8.', shortcut: 'Ctrl+Enter для отправки',
  receipts: 'Квитанции команд', latestReceipts: 'Последние квитанции', refresh: 'Обновить', noReceipts: 'Квитанций пока нет.',
  submitting: 'Отправляем команду…', checkingReceipt: 'Проверяем квитанцию…', checkReceipt: 'Проверить квитанцию',
  pending: 'В обработке', done: 'Принята', rejected: 'Отклонена', unknown: 'Исход неизвестен',
  create: 'Создание сессии', sendAction: 'Отправка сообщения', interruptAction: 'Остановка выполнения',
  createDone: 'Сессия создана.', sendDone: 'Harness принял сообщение. Результат появится в истории сессии.',
  interruptDone: 'Остановка запрошена. Текущее состояние отображается в сессии.',
  pendingHelp: 'Команда обрабатывается. Проверьте квитанцию перед повторной отправкой.',
  unknownHelp: 'Перед новой отправкой проверьте квитанцию и историю сессии.',
  noReceipt: 'Квитанция с этим ключом не найдена. Перед новой попыткой проверьте сессию и последние квитанции.',
  releaseCommand: 'Разрешить новую команду', releaseWarning: 'Прежняя команда ещё может выполниться. Разрешить новую команду с другим ключом?',
  releaseConfirm: 'Разрешить новую команду', keyUnavailable: 'Приложение Desktop не смогло создать ключ команды.',
  commandLimit: 'Проверьте неподтверждённую квитанцию перед отправкой новой команды.',
};

const desktopStyles = `
.harbour-desktop {height:100%; min-height:0; overflow:auto; box-sizing:border-box; color:var(--dsw-alias-label-primary); background:var(--dsw-alias-bg-base); container-type:inline-size; font-size:14px; line-height:1.5}
.harbour-desktop * {box-sizing:border-box}
.harbour-desktop-inner {max-width:1080px;margin-inline:auto;min-height:100%;padding:24px clamp(16px,4cqi,48px) 28px;display:flex;flex-direction:column;gap:20px}
[data-platform='darwin'] .harbour-desktop-inner {padding-top:calc(24px + var(--dsh-frame-top-clearance,0px))}
.harbour-desktop h1,.harbour-desktop h2,.harbour-desktop h3,.harbour-desktop p,.harbour-desktop dl,.harbour-desktop dd {margin:0}
.harbour-desktop h1 {font-size:20px;line-height:28px;font-weight:600}
.harbour-desktop h2 {font-size:16px;line-height:24px;font-weight:600;overflow-wrap:anywhere}
.harbour-desktop h3 {font-size:14px;line-height:20px;font-weight:600}
.harbour-desktop-flex {display:flex;align-items:center;flex-wrap:wrap;gap:8px;min-width:0}
.harbour-desktop-between {justify-content:space-between}
.harbour-desktop-stack {display:grid;gap:10px;min-width:0}
.harbour-desktop-muted {color:var(--dsw-alias-label-secondary);font-size:13px;overflow-wrap:anywhere}
.harbour-desktop .harbour-desktop-alert {color:var(--dsw-alias-state-error-primary);overflow-wrap:anywhere}
.harbour-desktop-chip {display:inline-flex;gap:6px;align-items:center;font-size:12px;padding:2px 8px;border-radius:16px;background:var(--dsw-alias-card-fill);color:var(--dsw-alias-label-secondary)}
.harbour-desktop-dot {inline-size:7px;block-size:7px;border-radius:50%;background:var(--dsw-alias-state-success-primary)}
.harbour-desktop-dot[data-warning='true'] {background:var(--dsw-alias-state-warn-primary)}
.harbour-desktop button,.harbour-desktop input,.harbour-desktop select,.harbour-desktop textarea {font:inherit;color:inherit;border:1px solid var(--dsw-alias-border-l3);border-radius:8px;background:var(--dsw-alias-bg-base);min-height:34px}
.harbour-desktop button {padding:5px 11px;cursor:pointer;font-size:13px;font-weight:500}
.harbour-desktop button:disabled {opacity:.52;cursor:default}
.harbour-desktop button:not(:disabled):hover {background:var(--dsw-alias-interactive-bg-hover)}
.harbour-desktop button.harbour-desktop-primary {background:var(--dsw-alias-button-primary-fill);color:var(--dsw-alias-label-primary-inverted);border-color:transparent}
.harbour-desktop button.harbour-desktop-primary:not(:disabled):hover {background:var(--dsw-alias-button-primary-hover)}
.harbour-desktop button.harbour-desktop-danger {color:var(--dsw-alias-state-error-primary)}
.harbour-desktop button.harbour-desktop-danger:not(:disabled):hover {background:var(--dsw-alias-interactive-bg-hover-danger)}
.harbour-desktop :focus-visible {outline:2px solid var(--dsw-alias-state-business-primary);outline-offset:2px}
.harbour-desktop input,.harbour-desktop textarea,.harbour-desktop select {min-width:0;width:100%;padding:6px 9px}
.harbour-desktop textarea {display:block;resize:vertical;min-height:72px;max-height:32vh}
.harbour-desktop input::placeholder,.harbour-desktop textarea::placeholder {color:var(--dsw-alias-label-secondary)}
.harbour-desktop select option {background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary)}
.harbour-desktop-card {border:1px solid var(--dsw-alias-border-l3);border-radius:12px;padding:14px;min-width:0}
.harbour-desktop-connect {width:min(100%,560px);padding:18px}
.harbour-desktop-field {display:grid;gap:5px;min-width:0}
.harbour-desktop-invite {display:grid;grid-template-columns:minmax(0,1fr) auto;gap:8px}
.harbour-desktop-details {display:grid;grid-template-columns:auto minmax(0,1fr);gap:4px 12px;overflow-wrap:anywhere}
.harbour-desktop-details dt {color:var(--dsw-alias-label-secondary)}
.harbour-desktop-grid {display:grid;grid-template-columns:minmax(160px,255px) minmax(0,1fr);gap:14px;align-items:start}
.harbour-desktop-list {display:grid;gap:3px;max-height:50vh;overflow:auto;margin:0;padding:3px;list-style:none}
.harbour-desktop-list button {width:100%;display:grid;gap:2px;text-align:start;border-color:transparent;background:transparent;font-weight:400}
.harbour-desktop-list button[aria-current='true'] {background:var(--dsw-alias-interactive-bg-active);border-color:var(--dsw-alias-border-l2)}
.harbour-desktop-session-name {overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.harbour-desktop-thread {padding:0;overflow:hidden;display:flex;flex-direction:column;min-height:min(60vh,420px)}
.harbour-desktop-thread-head,.harbour-desktop-composer {padding:12px 14px;min-width:0;display:grid;gap:8px}
.harbour-desktop-thread-head {border-bottom:1px solid var(--dsw-alias-border-l2)}
.harbour-desktop-composer {border-top:1px solid var(--dsw-alias-border-l2)}
.harbour-desktop-history {padding:12px 14px;max-height:max(220px,45vh);min-height:120px;overflow:auto;flex:1;scroll-padding-block:10px;outline-offset:-3px}
.harbour-desktop-history ol,.harbour-desktop-receipts ul {display:grid;gap:12px;margin:0;padding:0;list-style:none}
.harbour-desktop-history li {max-width:100%;overflow-wrap:anywhere}
.harbour-desktop-history li[data-author='user'] {padding:9px 12px;border-radius:10px;background:var(--dsw-alias-card-fill)}
.harbour-desktop-history li>p {white-space:pre-wrap;user-select:text}
.harbour-desktop-history .harbour-desktop-flex {margin-block:7px}
.harbour-desktop-receipts {max-height:48vh;overflow:auto}
.harbour-desktop-receipts ul {margin-top:10px}
.harbour-desktop-receipts li {display:grid;gap:4px;border-top:1px solid var(--dsw-alias-border-l2);padding-block-start:8px;overflow-wrap:anywhere}
.harbour-desktop-narrow-only {display:none}
@container (max-width:600px) {
  .harbour-desktop-grid {grid-template-columns:minmax(0,1fr)}
  .harbour-desktop-grid[data-thread='true'] .harbour-desktop-sessions,.harbour-desktop-grid[data-thread='false'] .harbour-desktop-empty-thread {display:none}
  .harbour-desktop .harbour-desktop-narrow-only {display:inline-flex;justify-self:start}
}
`;

export function applyDesktop(React, ctx) {
  const id = 'harbour-remote';
  const ns = 'harbour-desktop';
  ctx.effect(() => ctx.locale.register(ns, { en: desktopEn, ru: desktopRu }), 'Harbour Desktop locale');
  const t = ctx.locale.bind(ns);
  const subscribe = listener => ctx.locale.subscribe(listener);
  const getLocale = () => ctx.locale.getSnapshot();
  const h = React.createElement;
  const { useState, useRef, useEffect, useLayoutEffect, useId, useSyncExternalStore } = React;
  const api = createDesktopApi();
  const c = name => `harbour-desktop-${name}`;
  const button = (label, props = {}, tone = '') => h('button', { type: 'button', ...props,
    className: [tone && c(tone), props.className].filter(Boolean).join(' ') || undefined }, t(label));
  const note = (label, options = {}) => label ? h('p', { className: c(options.error ? 'alert' : 'muted'),
    role: options.error ? 'alert' : options.status ? 'status' : undefined, id: options.id }, t(label)) : null;
  const statusLabel = status => ['idle', 'running', 'needs_input'].includes(status) ? status : 'statusUnknown';
  const focus = target => target.current?.focus({ preventScroll: true });
  const makeKey = () => globalThis.crypto.randomUUID();

  function Icon({ size = 16 } = {}) {
    return h('svg', { width: size, height: size, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.7,
      strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true },
    h('path', { d: 'M12 7v14m-5-9h10m-14 4a9 5 0 0 0 18 0M3 16v-3m18 3v-3' }), h('circle', { cx: 12, cy: 4, r: 3 }));
  }

  function PairForm({ pending, onPair, onCancel, onCheck, replacing, id, input }) {
    const mounted = useRef(false);
    const clipboard = useRef(0);
    const [problem, setProblem] = useState('');
    useEffect(() => {
      mounted.current = true;
      focus(input);
      return () => { mounted.current = false; clipboard.current++; };
    }, []);
    async function paste() {
      const version = ++clipboard.current;
      try {
        const value = (await navigator.clipboard.readText()).trim();
        if (!mounted.current || clipboard.current !== version || !input.current || input.current.disabled) return;
        input.current.value = value.length <= 1024 ? value : '';
        setProblem(value.length > 1024 ? 'invalidInvite' : value ? '' : 'clipboardHelp');
      } catch {
        if (mounted.current && clipboard.current === version) setProblem('clipboardHelp');
      }
      if (mounted.current && clipboard.current === version) focus(input);
    }
    function submit(event) {
      event.preventDefault();
      if (pending || !input.current) return;
      const link = input.current.value.trim();
      clipboard.current++;
      // Keep an invite out of React state and clear the input on every attempt.
      input.current.value = '';
      if (!validDesktopInvite(link)) { setProblem('invalidInvite'); focus(input); return; }
      setProblem('');
      void onPair(link);
    }
    return h('form', { className: c('stack'), onSubmit: submit, autoComplete: 'off' },
      h('h2', null, t('pairingTitle')),
      note(replacing ? 'replaceHint' : ''), note('inviteHint', { id: `${id}-hint` }),
      h('div', { className: c('field') }, h('label', { htmlFor: id }, t('invite')),
        h('div', { className: c('invite') },
          h('input', { ref: input, id, type: 'password', maxLength: 1024, required: true, disabled: !!pending,
            autoComplete: 'off', autoCapitalize: 'none', spellCheck: false, placeholder: 'https://host/harbour/#desktop=…',
            'aria-describedby': `${id}-hint${problem ? ` ${id}-problem` : ''}`, 'aria-invalid': problem === 'invalidInvite' || undefined,
            onChange: () => { clipboard.current++; setProblem(''); } }),
          typeof globalThis.navigator?.clipboard?.readText === 'function' ? button('paste', { onClick: () => void paste(), disabled: !!pending }) : null)),
      note(problem, { id: `${id}-problem`, error: problem === 'invalidInvite', status: true }),
      h('div', { className: c('flex') },
        button(pending === 'pair' ? 'connecting' : 'connect', { type: 'submit', disabled: !!pending }, 'primary'),
        button('cancel', { onClick: onCancel, disabled: !!pending }),
        onCheck && button('checkConnection', { onClick: onCheck, disabled: !!pending })));
  }

  function Panel() {
    const locale = useSyncExternalStore(subscribe, getLocale).active;
    const [connection, setConnection] = useState(null);
    const [pending, setPending] = useState('status');
    const [notice, setNotice] = useState(null);
    const [connectionIssue, setConnectionIssue] = useState(false);
    const [connectionVerified, setConnectionVerified] = useState(false);
    const [settings, setSettings] = useState(false);
    const [pairing, setPairing] = useState(false);
    const [disconnecting, setDisconnecting] = useState(false);
    const [revision, setRevision] = useState(0);
    const active = useRef(null);
    const [googleFlow, setGoogleFlow] = useState(null);
    const [googleOrigin, setGoogleOrigin] = useState('');
    const settingsButton = useRef(null);
    const connectButton = useRef(null);
    const disconnectButton = useRef(null);
    const reconnectButton = useRef(null);
    const settingHeading = useRef(null);
    const restoreFocus = useRef('');
    const inviteField = useRef(null);
    const inviteId = useId();
    const settingsId = useId();
    const paired = connection?.paired === true;

    async function update(action, link) {
      if (active.current) return;
      const controller = new AbortController();
      active.current = controller;
      setPending(action);
      setNotice(null);
      const signingIn = action === 'google_finish';
      const connecting = action === 'pair' || signingIn;
      try {
        if (action === 'google_start') {
          const origin = desktopGoogleOrigin(googleOrigin.trim());
          if (!origin) throw requestError('invalid_origin');
          const result = await api.bridge({ action, origin }, { signal: controller.signal });
          if (active.current === controller) setGoogleFlow(readDesktopGoogleStart(origin, result));
          return;
        }
        // Drop our reference to the invite as soon as the request is serialized.
        const options = { signal: controller.signal };
        let result;
        if (signingIn) {
          do {
            await delay(1500, controller.signal);
            result = await api.bridge({ action, id: googleFlow.id }, options);
          } while (result.status === 'pending');
        } else {
          const response = api.bridge(action === 'pair' ? { action, link } : { action: action === 'verify' ? 'status' : action }, options);
          link = undefined;
          result = await response;
        }
        if (active.current !== controller) return;
        let next = readConnection(result);
        if (action === 'verify' && next.paired) next = await verifyDesktopConnection(api, next, controller.signal);
        if (active.current !== controller) return;
        if (connecting && !next.paired) throw invalidResponse();
        if (action === 'disconnect' && (next.paired || typeof result.revoked !== 'boolean')) throw invalidResponse();
        setConnection(next);
        const newDevice = next.paired && next.id !== connection?.id;
        if (connecting || action === 'verify' || newDevice || !next.paired) {
          setConnectionIssue(false);
          setConnectionVerified(next.paired && (connecting || action === 'verify'));
        }
        if (connecting || newDevice || (action === 'verify' && connectionIssue)) setRevision(value => value + 1);
        if (action === 'disconnect') setNotice({ label: result.revoked ? 'disconnected' : 'localOnly' });
        if (connecting || action === 'disconnect' || (connection?.paired && !next.paired) || (action === 'verify' && next.paired && pairing)) {
          setSettings(false);
          setPairing(false);
          setDisconnecting(false);
          restoreFocus.current = next.paired ? 'settings' : 'connect';
        }
      } catch (error) {
        if (active.current !== controller || controller.signal.aborted) return;
        if (action.startsWith('google_')) {
          const label = { invalid_origin: 'googleInvalidOrigin', google_disabled: 'googleDisabled',
            google_denied: 'googleDenied', google_expired: 'googleExpired' }[error?.code] || 'googleFailed';
          setNotice({ label, error: true });
        } else setNotice({ label: explain(error, action === 'verify' ? 'request' : action), error: true });
        if (action === 'verify' && paired) setConnectionIssue(true);
        if (action === 'disconnect') setDisconnecting(false);
        if (action === 'pair') restoreFocus.current = 'invite';
      } finally {
        if (active.current === controller) {
          active.current = null;
          setPending('');
          if (signingIn) setGoogleFlow(null);
        }
      }
    }
    useEffect(() => {
      void update('status');
      return () => { const controller = active.current; active.current = null; controller?.abort(); };
    }, []);
    useEffect(() => {
      if (pending || !restoreFocus.current) return;
      const target = restoreFocus.current;
      restoreFocus.current = '';
      if (target === 'invite') focus(inviteField);
      else focus({ settings: settingsButton, reconnect: reconnectButton, connect: connectButton }[target]);
    });
    useEffect(() => { if (settings && !connectionIssue) focus(settingHeading); }, [settings]);
    useEffect(() => {
      if (disconnecting) focus(disconnectButton);
    }, [disconnecting]);

    function showSettings() {
      setSettings(true);
      setPairing(false);
      setDisconnecting(false);
      setNotice(null);
    }
    function hideSettings() {
      cancelGoogle();
      setSettings(false);
      setPairing(false);
      setDisconnecting(false);
      focus(settingsButton);
    }
    function showPairing() {
      if (connection?.origin) setGoogleOrigin(connection.origin);
      setNotice(null);
      setPairing(true);
      setDisconnecting(false);
    }
    function cancelGoogle() {
      if (pending === 'google_finish') {
        const controller = active.current;
        active.current = null;
        controller?.abort();
        setPending('');
      }
      if (googleFlow) void api.bridge({ action: 'google_cancel', id: googleFlow.id }).catch(() => {});
      setGoogleFlow(null);
    }
    function closePairing() {
      cancelGoogle();
      restoreFocus.current = paired ? 'reconnect' : 'connect';
      setPairing(false);
      setNotice(null);
    }
    function connectionLost(label) {
      setConnectionIssue(true);
      setConnectionVerified(false);
      setNotice({ label, error: true });
      setSettings(true);
    }
    function date(value) {
      if (value === null) return t('unavailable');
      return new Date(value).toLocaleString(locale, { dateStyle: 'medium', timeStyle: 'short' });
    }
    const pairingForm = pairing ? h(React.Fragment, null,
      googleFlow ? h('div', { className: c('stack') },
        h('h2', null, t('googleTitle')),
        note('googleCodeHint'), h('code', null, googleFlow.code),
        pending === 'google_finish' ? note('googleWaiting', { status: true }) :
          h('a', { href: googleFlow.url, target: '_blank', rel: 'noopener noreferrer', referrerPolicy: 'no-referrer',
            onClick: () => void update('google_finish') }, t('googleOpen')),
        button('cancel', { onClick: closePairing })) : h(React.Fragment, null,
        h(PairForm, { pending, onPair: link => update('pair', link), onCancel: closePairing, id: inviteId, input: inviteField,
          onCheck: notice?.error ? () => void update('verify') : null, replacing: paired }),
        h('form', { className: c('stack'), onSubmit: event => { event.preventDefault(); void update('google_start'); } },
          h('label', { className: c('field') }, t('googleOrigin'),
            h('input', { type: 'url', required: true, value: googleOrigin, maxLength: 513, disabled: !!pending,
              autoComplete: 'off', spellCheck: false, placeholder: 'https://harbour.example',
              onChange: event => setGoogleOrigin(event.target.value) })),
          h('div', null, button(pending === 'google_start' ? 'connecting' : 'googleStart', { type: 'submit', disabled: !!pending }))))) : null;

    const information = paired && settings ? h('section', { className: `${c('card')} ${c('stack')}`, id: settingsId, 'aria-labelledby': `${settingsId}-title`,
      onKeyDown: event => {
        if (event.key !== 'Escape' || pending) return;
        event.stopPropagation();
        if (disconnecting) setDisconnecting(false);
        else if (pairing) closePairing();
        else hideSettings();
      } },
      h('div', { className: `${c('flex')} ${c('between')}` }, h('h2', { id: `${settingsId}-title`, ref: settingHeading, tabIndex: -1 }, t('settings')),
        button('close', { onClick: hideSettings, disabled: !!pending })),
      h('dl', { className: c('details') },
        h('dt', null, t('host')), h('dd', null, connection.origin || t('unavailable')),
        h('dt', null, t('device')), h('dd', null, h('bdi', null, connection.label || t('unavailable'))),
        h('dt', null, t('access')), h('dd', null, t(connection.control ? 'control' : 'read')),
        h('dt', null, t('expiration')), h('dd', null, date(connection.expiresAt))),
      note('saved'),
      pairing ? h(PairForm, { pending, onPair: link => update('pair', link), onCancel: closePairing, id: inviteId, input: inviteField,
        onCheck: notice?.error ? () => void update('verify') : null, replacing: true }) :
        h('div', { className: c('flex') }, button('reconnect', { ref: reconnectButton, disabled: !!pending || disconnecting, onClick: showPairing }),
          button(pending === 'verify' ? 'checking' : 'checkConnection', { disabled: !!pending || disconnecting, onClick: () => void update('verify') }),
          button(pending === 'disconnect' ? 'disconnecting' : 'disconnect', { disabled: !!pending || disconnecting, onClick: () => setDisconnecting(true) }, 'danger')),
      disconnecting ? h('div', { className: c('stack') }, note('confirmDisconnect'),
        h('div', { className: c('flex') }, button('cancel', { ref: disconnectButton, disabled: !!pending, onClick: () => setDisconnecting(false) }),
          button(pending === 'disconnect' ? 'disconnecting' : 'disconnect', { disabled: !!pending, onClick: () => void update('disconnect') }, 'danger'))) : null) : null;

    return h('section', { className: 'harbour-desktop', 'aria-label': t('title') }, h('style', null, desktopStyles),
      h('div', { className: c('inner') },
        h('header', { className: `${c('flex')} ${c('between')}` }, h('div', { className: c('flex') }, h(Icon, { size: 20 }), h('h1', null, t('title'))),
          paired ? h('div', { className: c('flex') },
            h('span', { className: c('chip') }, (connectionIssue || connectionVerified) &&
              h('span', { className: c('dot'), 'aria-hidden': true, 'data-warning': connectionIssue }),
              t(connectionIssue ? 'connectionNeedsAttention' : connectionVerified ? 'connected' : 'saved')),
            button('settings', { ref: settingsButton, 'aria-expanded': settings, 'aria-controls': settings ? settingsId : undefined,
              onClick: settings ? hideSettings : showSettings, disabled: !!pending })) : null),
        notice && note(notice.label, { error: notice.error, status: true }),
        connection === null ? h('div', { className: c('stack') },
          pending ? note('checking', { status: true }) : h('div', null, button('checkConnection', { onClick: () => void update('verify') }))) : null,
        connection?.paired === false ? h('div', { className: `${c('card')} ${c('connect')} ${c('stack')}` },
          pairing ? h(PairForm, { pending, onPair: link => update('pair', link), onCancel: closePairing, id: inviteId, input: inviteField,
            onCheck: notice?.error ? () => void update('verify') : null }) :
            h(React.Fragment, null, note('connectIntro'), h('div', { className: c('flex') },
              button('connect', { ref: connectButton, onClick: showPairing, disabled: !!pending }, 'primary'),
              notice?.error ? button('checkConnection', { onClick: () => void update('verify'), disabled: !!pending }) : null))) : null,
        information,
        paired ? h(Workspace, { key: revision, control: connection.control, connectionIssue,
          suspended: pending === 'pair' || pending === 'disconnect', onLost: connectionLost,
          onVerified: () => setConnectionVerified(true) }) : null));
  }

  function Workspace({ control, connectionIssue, suspended, onLost, onVerified }) {
    const [workspaces, setWorkspaces] = useState(null);
    const [workspace, setWorkspace] = useState('');
    const [sessions, setSessions] = useState({ workspace: '', items: null, loading: false, error: '' });
    const [session, setSession] = useState('');
    const [filter, setFilter] = useState('');
    const [catalogRetry, setCatalogRetry] = useState(0);
    const [sessionRetry, setSessionRetry] = useState(0);
    const [liveStatus, setLiveStatus] = useState('');
    const [lookupOpen, setLookupOpen] = useState(false);
    const [looking, setLooking] = useState(false);
    const [receiptError, setReceiptError] = useState('');
    const [operations, setOperations] = useState([]);
    const [notice, setNotice] = useState(null);
    const [confirm, setConfirm] = useState(null);
    const [draft, setDraft] = useState(null);
    const life = useRef(null);
    const operationsRef = useRef(new Map());
    const lookupActive = useRef(false);
    const selection = useRef({ workspace: '', session: '', version: 0 });
    const target = useRef(null);
    const title = useRef(null);
    const filterInput = useRef(null);
    const confirmCancel = useRef(null);
    const placeFocus = useRef('');
    const workspaceId = useId();
    const receiptsId = useId();
    const promptId = useId();
    const selected = sessions.workspace === workspace ? sessions.items?.find(row => row.id === session) : null;
    const activeState = liveStatus || selected?.status;
    const hasActiveRun = activeState === 'running' || activeState === 'needs_input';
    const prompt = draft?.text || '';
    const canControl = control && !suspended && !connectionIssue;
    const unresolved = op => !op.released && ['submitting', 'pending', 'unknown'].includes(op.state);
    const relevant = (op, action) => op.local && op.action === action && op.workspace === workspace && (action === 'create' || op.session === session);
    const blocked = action => operations.some(op => relevant(op, action) && unresolved(op));
    const tooLarge = new TextEncoder().encode(prompt).length > messageLimit;
    const sendEnabled = canControl && selected && !blocked('send') && !!prompt.trim() && !tooLarge;
    const commandAction = { create: 'create', send: 'sendAction', interrupt: 'interruptAction' };
    const terminal = state => state === 'done' || state === 'unknown' || state === 'rejected';

    useEffect(() => {
      const controller = new AbortController();
      life.current = controller;
      return () => { life.current = null; controller.abort(); };
    }, []);

    function select(w, s, scrollFocus = '') {
      selection.current = { workspace: w, session: s, version: selection.current.version + 1 };
      target.current = null;
      placeFocus.current = scrollFocus;
      setWorkspace(w);
      setSession(s);
      setLiveStatus('');
      setDraft(null);
      setNotice(null);
      setConfirm(null);
    }
    function lost(error) {
      if (error?.status === 401) onLost(explain(error, 'request'));
    }
    useEffect(() => {
      if (suspended) return;
      const controller = new AbortController();
      setWorkspaces({ loading: true });
      void api.request('/v1/workspaces', { signal: controller.signal }).then(value => {
        if (controller.signal.aborted) return;
        const items = readCatalog(value);
        onVerified();
        const current = selection.current.workspace;
        if (!items.some(row => row.id === current)) select(items[0]?.id || '', '');
        setWorkspaces({ items });
      }).catch(error => {
        if (controller.signal.aborted) return;
        lost(error);
        setWorkspaces({ error: explain(error, 'request') });
      });
      return () => controller.abort();
    }, [catalogRetry, suspended]);

    useEffect(() => {
      if (!workspace || suspended) return;
      const controller = new AbortController();
      setSessions(previous => ({ workspace, items: previous.workspace === workspace ? previous.items : null, loading: true, error: '' }));
      void api.request(sessionPath(workspace), { signal: controller.signal }).then(value => {
        if (controller.signal.aborted || selection.current.workspace !== workspace) return;
        const items = readCatalog(value, true);
        const requested = target.current;
        if (requested?.workspace === workspace && requested.version === selection.current.version) {
          if (items.some(row => row.id === requested.session)) {
            select(workspace, requested.session, 'session');
            setNotice({ label: 'createDone' });
          } else setNotice({ label: 'sessionsUpdated' });
        }
        if (selection.current.session && !items.some(row => row.id === selection.current.session)) select(workspace, '');
        setSessions({ workspace, items, loading: false, error: '' });
      }).catch(error => {
        if (controller.signal.aborted || selection.current.workspace !== workspace) return;
        lost(error);
        setSessions(previous => ({ ...previous, loading: false, error: explain(error, 'request') }));
      });
      return () => controller.abort();
    }, [workspace, sessionRetry, suspended]);
    useEffect(() => {
      if (placeFocus.current === 'session' && selected) focus(title);
      else if (placeFocus.current === 'list') focus(filterInput);
      placeFocus.current = '';
    }, [selected, session]);
    useEffect(() => { if (confirm) confirmCancel.current?.focus(); }, [confirm]);

    function publish(op) {
      operationsRef.current.delete(op.key);
      operationsRef.current.set(op.key, op);
      // Hold unsettled local keys in memory while this panel is open. The
      // server's receipt list is durable and loaded again on return.
      while (operationsRef.current.size > 64) {
        const removable = [...operationsRef.current.values()].find(item => !item.local || !unresolved(item));
        if (!removable) break;
        operationsRef.current.delete(removable.key);
      }
      setOperations([...operationsRef.current.values()].reverse());
    }
    function receipt(key, result) {
      const old = operationsRef.current.get(key);
      if (!old || (old.confirmed && terminal(old.state))) return old;
      const next = { ...old, ...result, checking: false, confirmed: true, problem: '' };
      if (next.state === 'done' && next.local) {
        if (next.action === 'send' && selection.current.version === next.version) {
          const submittedDraft = next.draft;
          setDraft(current => current === submittedDraft ? null : current);
        }
        if (next.action === 'create' && selection.current.workspace === next.workspace) {
          if (selection.current.version === next.version) target.current = { workspace: next.workspace, session: next.sessionId, version: next.version };
          setSessionRetry(value => value + 1);
        }
      }
      if (terminal(next.state)) delete next.draft;
      publish(next);
      return next;
    }
    async function latest(signal = life.current?.signal) {
      if (!signal || signal.aborted || lookupActive.current) return;
      lookupActive.current = true;
      setLooking(true);
      setReceiptError('');
      try {
        const list = await latestDesktopReceipts(api, signal);
        if (signal.aborted) return;
        for (const row of list.reverse()) {
          if (operationsRef.current.has(row.key)) receipt(row.key, row);
          else publish(row);
        }
      } catch (error) {
        if (signal.aborted) return;
        lost(error);
        setReceiptError(explain(error, 'request'));
      } finally {
        lookupActive.current = false;
        if (!signal.aborted) setLooking(false);
      }
    }
    async function lookup(key, recover = false) {
      const signal = life.current?.signal;
      const op = operationsRef.current.get(key);
      if (!signal || signal.aborted || !op || op.checking || op.state === 'submitting') return;
      publish({ ...op, checking: true, problem: '' });
      try {
        const value = await lookupDesktopReceipt(api, key, op.action, signal);
        if (!signal.aborted) receipt(key, value);
      } catch (error) {
        if (signal.aborted) return;
        lost(error);
        const saved = operationsRef.current.get(key);
        if (saved && (!saved.confirmed || !terminal(saved.state))) {
          publish({ ...saved, checking: false, problem: error?.status === 404 ? 'noReceipt' : explain(error, 'request') });
        }
      } finally {
        const saved = operationsRef.current.get(key);
        if (saved?.checking && !signal.aborted) publish({ ...saved, checking: false });
        if (recover && !signal.aborted) void latest(signal);
      }
    }
    async function command(action) {
      const signal = life.current?.signal;
      const current = selection.current;
      if (!signal || signal.aborted || !canControl || !current.workspace || (action !== 'create' && (!selected || current.session !== session))) return;
      if ((action === 'send' && !sendEnabled) || (action === 'interrupt' && !hasActiveRun)) return;
      if ([...operationsRef.current.values()].some(op => relevant(op, action) && unresolved(op))) return;
      if ([...operationsRef.current.values()].filter(op => op.local && unresolved(op)).length >= 44) {
        setNotice({ label: 'commandLimit', error: true });
        setLookupOpen(true);
        return;
      }
      let key;
      try { key = makeKey(); } catch { setNotice({ label: 'keyUnavailable', error: true }); return; }
      const base = sessionPath(current.workspace, action === 'create' ? undefined : current.session);
      const path = action === 'create' ? base : `${base}/${action === 'send' ? 'messages' : 'interrupt'}`;
      const body = action === 'send' ? { text: prompt } : {};
      const op = { key, action, local: true, workspace: current.workspace, session: current.session, version: current.version, state: 'submitting', draft: action === 'send' ? draft : null };
      setNotice(null);
      publish(op);
      try {
        const value = await api.request(path, { signal, key, body });
        if (signal.aborted) return;
        const applied = receipt(key, readReceipt(value, action));
        if (applied?.state === 'pending') void lookup(key);
        else if (applied?.state === 'unknown') void latest(signal);
      } catch (error) {
        if (signal.aborted) return;
        lost(error);
        const saved = operationsRef.current.get(key);
        if (!saved?.confirmed) {
          const refused = error?.status >= 400 && preDispatch.has(error.code);
          publish({ ...saved, draft: refused ? null : saved.draft, state: refused ? 'rejected' : 'unknown', problem: refused ? explain(error, 'request') : '' });
          if (!refused) void lookup(key, true);
        }
      }
    }
    function launchConfirm(action, key) {
      setConfirm({ action, key, version: selection.current.version, source: document.activeElement });
    }
    function endConfirm(accepted) {
      const choice = confirm;
      setConfirm(null);
      if (!choice) return;
      if (choice.source?.isConnected) choice.source.focus({ preventScroll: true });
      if (!accepted) return;
      if (choice.action === 'interrupt' && choice.version === selection.current.version) void command('interrupt');
      if (choice.action === 'release') {
        const op = operationsRef.current.get(choice.key);
        if (op && op.state === 'unknown' && !op.checking) publish({ ...op, draft: null, released: true });
      }
    }

    const rows = sessions.workspace === workspace ? sessions.items || [] : [];
    const [listLimit, setListLimit] = useState(80);
    const query = filter.trim().toLowerCase();
    const matches = query ? rows.filter(row => row.label.toLowerCase().includes(query)) : rows;
    const sessionRows = matches.slice(0, listLimit);
    const mostRecent = operations.find(op => op.local && op.workspace === workspace && (op.action === 'create' || op.session === session));
    const receiptHelp = op => op.state === 'pending' ? 'pendingHelp' : op.state === 'unknown' ? 'unknownHelp' :
      op.state === 'done' ? { create: 'createDone', send: 'sendDone', interrupt: 'interruptDone' }[op.action] : '';
    function displayReceipt(op, journal = false) {
      return h('div', { className: c('stack') },
        journal ? h('div', { className: c('flex') }, h('strong', null, t(commandAction[op.action])), h('span', { className: c('chip') }, t(op.state === 'submitting' ? 'submitting' : op.state))) : null,
        note(op.state === 'submitting' && !journal ? 'submitting' : receiptHelp(op), { status: !journal }),
        note(op.problem || (op.state === 'rejected' ? errorLabels.get(op.code) || 'rejected' : ''), { error: op.state === 'rejected' || !!op.problem }),
        op.checking ? note('checkingReceipt', { status: true }) : null,
        op.state !== 'submitting' && !(op.confirmed && terminal(op.state)) ? h('div', { className: c('flex') },
          button('checkReceipt', { onClick: () => void lookup(op.key, true), disabled: op.checking || suspended })) : null,
        journal && op.local && !op.released && op.state === 'unknown' && canControl ? h('div', null,
          button('releaseCommand', { onClick: () => launchConfirm('release', op.key), disabled: op.checking || !!confirm })) : null);
    }

    return h(React.Fragment, null,
      h('div', { className: `${c('flex')} ${c('between')}` },
        h('div', null, h('label', { className: c('field') }, t('workspace'),
          h('select', { id: workspaceId, value: workspace, disabled: suspended || !workspaces?.items?.length,
            onChange: event => { setFilter(''); setListLimit(80); select(event.target.value, ''); } },
          !workspaces?.items?.length && h('option', { value: '' }, t('unavailable')),
          workspaces?.items?.map(row => h('option', { value: row.id, key: row.id }, row.label))))),
        h('div', { className: c('flex') },
          button('receipts', { 'aria-expanded': lookupOpen, 'aria-controls': lookupOpen ? receiptsId : undefined,
            disabled: suspended, onClick: () => { setLookupOpen(!lookupOpen); if (!lookupOpen) void latest(); } }))),
      workspaces?.loading || !workspaces ? note('workspacesLoading', { status: true }) : null,
      workspaces?.error ? h('div', { className: c('flex') }, note(workspaces.error, { error: true }),
        button('retry', { onClick: () => setCatalogRetry(value => value + 1), disabled: suspended })) : null,
      workspaces?.items?.length === 0 ? note('noWorkspaces', { status: true }) : null,
      notice ? note(notice.label, { error: notice.error, status: true }) : null,
      confirm ? h('section', { className: `${c('card')} ${c('stack')}`, 'aria-label': t(confirm.action === 'interrupt' ? 'interrupt' : 'releaseCommand'),
        onKeyDown: event => { if (event.key === 'Escape') { event.stopPropagation(); endConfirm(false); } } },
        note(confirm.action === 'interrupt' ? 'confirmStop' : 'releaseWarning'),
        h('div', { className: c('flex') }, button('cancel', { ref: confirmCancel, onClick: () => endConfirm(false) }),
          button(confirm.action === 'interrupt' ? 'confirmStopButton' : 'releaseConfirm', { disabled: suspended, onClick: () => endConfirm(true) }, 'danger'))) : null,
      lookupOpen ? h('section', { className: `${c('card')} ${c('receipts')}`, id: receiptsId, 'aria-label': t('receipts') },
        h('div', { className: `${c('flex')} ${c('between')}` }, h('h2', null, t('latestReceipts')),
          button(looking ? 'checkingReceipt' : 'refresh', { disabled: looking || suspended, onClick: () => void latest() })),
        note(receiptError, { error: true }),
        operations.length ? h('ul', null, operations.map(op => h('li', { key: op.key }, displayReceipt(op, true)))) : !looking && note('noReceipts')) : null,
      workspace ? h('div', { className: c('grid'), 'data-thread': !!selected },
        h('section', { className: `${c('card')} ${c('stack')} ${c('sessions')}`, 'aria-label': t('sessions') },
          h('h2', null, t('sessions')),
          h('div', { className: c('flex') }, control && button('newSession', { disabled: !canControl || blocked('create'), onClick: () => void command('create') }, 'primary'),
            button('refreshSessions', { disabled: sessions.loading || suspended, onClick: () => setSessionRetry(value => value + 1) })),
          h('input', { ref: filterInput, type: 'search', 'aria-label': t('filterSessions'), placeholder: t('filterSessions'), value: filter,
            onChange: event => { setFilter(event.target.value); setListLimit(80); } }),
          sessions.loading || sessions.workspace !== workspace ? note('sessionsLoading', { status: true }) : null,
          sessions.error ? note(sessions.error, { error: true }) : null,
          !sessions.loading && sessions.workspace === workspace && sessions.items?.length === 0 ? note('noSessions') : null,
          rows.length > 0 && !sessionRows.length ? note('noMatches') : null,
          sessionRows.length ? h('ul', { className: c('list') }, sessionRows.map(row => h('li', { key: row.id }, h('button', {
            type: 'button', disabled: suspended, 'aria-current': row.id === session || undefined,
            onClick: () => { if (row.id === session) focus(title); else select(workspace, row.id, 'session'); },
          }, h('span', { className: c('session-name'), title: row.label }, h('bdi', null, row.label)),
          h('span', { className: c('muted') }, t(statusLabel(row.id === session ? activeState : row.status))))))) : null,
          matches.length > listLimit ? h('div', null, button('moreSessions', { onClick: () => setListLimit(value => value + 80) })) : null,
          !selected && mostRecent?.action === 'create' ? displayReceipt(mostRecent) : null),
        selected ? h('section', { className: `${c('card')} ${c('thread')}`, 'aria-labelledby': `${promptId}-title` },
          h('header', { className: c('thread-head') },
            button('backToSessions', { className: c('narrow-only'), onClick: () => select(workspace, '', 'list') }),
            h('div', { className: `${c('flex')} ${c('between')}` }, h('h2', { ref: title, id: `${promptId}-title`, tabIndex: -1 }, h('bdi', null, selected.label)),
              h('span', { className: c('chip') }, t(statusLabel(activeState))))),
          h(History, { key: sessionPath(workspace, session), path: sessionPath(workspace, session), suspended, onStatus: setLiveStatus, onLost: lost }),
          h('div', { className: c('composer') }, mostRecent ? displayReceipt(mostRecent) : null,
            control ? h('form', { className: c('stack'), onSubmit: event => { event.preventDefault(); if (sendEnabled) void command('send'); } },
              h('label', { className: c('field') }, t('promptLabel'), h('textarea', { id: promptId, value: prompt, maxLength: messageLimit,
                disabled: suspended, placeholder: t('prompt'), spellCheck: true, 'aria-invalid': tooLarge || undefined,
                'aria-describedby': `${promptId}-hint`, onChange: event => setDraft({ text: event.target.value }),
                onKeyDown: event => {
                  if (event.key === 'Enter' && (event.ctrlKey || event.metaKey) && !event.nativeEvent.isComposing) {
                    event.preventDefault();
                    if (sendEnabled) void command('send');
                  }
                } })),
              h('div', { className: `${c('flex')} ${c('between')}` }, note(tooLarge ? 'tooLarge' : 'shortcut', { id: `${promptId}-hint` }),
                h('div', { className: c('flex') }, button('interrupt', { disabled: !canControl || !hasActiveRun || blocked('interrupt') || !!confirm,
                  onClick: () => launchConfirm('interrupt') }, 'danger'), button('send', { type: 'submit', disabled: !sendEnabled }, 'primary')))) : note('readOnlyComposer'))) :
          h('div', { className: `${c('card')} ${c('empty-thread')}` }, note('pickSession'))) : null);
  }

  function History({ path, suspended, onStatus, onLost }) {
    const empty = () => ({ next: 0, start: 0, items: [], more: false, dropped: false, status: '' });
    const pageRef = useRef(null);
    if (pageRef.current === null) pageRef.current = empty();
    const [view, setView] = useState(pageRef.current);
    const [state, setState] = useState('loadingHistory');
    const [error, setError] = useState('');
    const [job, setJob] = useState({ mode: 'recent' });
    const [nearEnd, setNearEnd] = useState(true);
    const atEnd = useRef(true);
    const scroller = useRef(null);
    const setLatest = () => { if (scroller.current) scroller.current.scrollTop = scroller.current.scrollHeight; };

    useLayoutEffect(() => { if (atEnd.current) setLatest(); }, [view.items]);
    useEffect(() => {
      if (suspended) return;
      const controller = new AbortController();
      const { signal } = controller;
      function apply(page) {
        if (signal.aborted) return;
        pageRef.current = page;
        setView(page);
        if (page.status) onStatus(page.status);
      }
      async function run() {
        let mode = job.mode;
        let resets = 0;
        setError('');
        while (!signal.aborted) {
          try {
            if (mode !== 'follow') {
              setState(resets ? 'resetHistory' : 'loadingHistory');
              if (mode === 'recent' || mode === 'start') {
                const initial = empty();
                atEnd.current = mode === 'recent';
                setNearEnd(atEnd.current);
                if (mode === 'recent') {
                  try {
                    const position = await api.request(`${path}/position`, { signal });
                    if (!validCursor(position?.next)) throw invalidResponse();
                    initial.next = initial.start = Math.max(0, position.next - 120);
                  } catch (error) {
                    if (error?.status !== 501 && error?.status !== 404) throw error;
                    atEnd.current = false;
                  }
                }
                apply(initial);
                if (scroller.current && !atEnd.current) scroller.current.scrollTop = 0;
              }
              let pages = mode === 'recent' ? 3 : 1;
              do {
                const previous = pageRef.current;
                const page = await api.request(`${path}/history?after=${previous.next}&limit=${historyPageSize}`, { signal });
                apply(applyHistoryPage(previous, page));
              } while (!signal.aborted && pageRef.current.more && --pages);
              if (pageRef.current.more) { setState(''); return; }
            }
            mode = 'follow';
            await followDesktopHistory(api, path, { signal, getPage: () => pageRef.current, onPage: apply, onState: setState });
            return;
          } catch (issue) {
            if (signal.aborted) return;
            if (issue?.code === 'cursor_reset' && resets++ === 0) { mode = 'recent'; continue; }
            onLost(issue);
            setError(explain(issue, 'request'));
            setState(mode === 'follow' ? 'streamIssue' : '');
            return;
          }
        }
      }
      void run();
      return () => controller.abort();
    }, [path, job, suspended]);

    function navigate(mode) { setJob({ mode }); }
    function scroll(event) {
      const element = event.currentTarget;
      atEnd.current = element.scrollHeight - element.clientHeight - element.scrollTop < 60;
      setNearEnd(atEnd.current);
    }
    return h(React.Fragment, null,
      h('div', { className: c('thread-head') },
        note(state === 'streamIssue' ? '' : state, { status: true }), note(error, { error: true }),
        error ? h('div', { className: c('flex') }, button(error === 'streamStopped' ? 'reconnectStream' : 'retry',
          { disabled: suspended, onClick: () => navigate(error === 'streamStopped' || state === 'streamIssue' ? 'follow' : 'recent') })) : null),
      h('div', { className: c('history'), ref: scroller, tabIndex: 0, role: 'region', 'aria-label': t('history'), onScroll: scroll },
        view.start > 0 && h('div', { className: c('flex') }, note('olderAvailable'), button('fromStart', { onClick: () => navigate('start'), disabled: suspended })),
        view.dropped ? note('olderHidden') : null,
        view.items.length ? h('ol', null, view.items.map(row => h('li', { key: row.seq, 'data-author': row.kind },
          h('h3', null, t(row.kind)), h('p', { dir: 'auto' }, row.text)))) :
          !view.more && !error && state === 'live' && note('noMessages'),
        view.more && !state ? h('div', { className: c('flex') }, button('nextHistory', { onClick: () => navigate('next'), disabled: suspended }),
          button('recentHistory', { onClick: () => navigate('recent'), disabled: suspended })) : null),
      !nearEnd && !!view.items.length ? h('div', { className: c('thread-head') }, h('div', null, button('jumpBottom', {
        onClick: () => { atEnd.current = true; setNearEnd(true); setLatest(); },
      }))) : null);
  }

  ctx.slots.inject('main', () => ctx.slots.register({ name: 'main', key: id }, Panel));
  ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({ name: 'sidebar.panellist', id, order: 8, label: () => t('title') }, Icon));
}
