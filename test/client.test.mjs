import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { setImmediate } from 'node:timers/promises';
import { createHash } from 'node:crypto';
import {
  backoff, createApi, dispatch, Drafts, EventDecoder, HistoryWindow, lookup, makeCommand,
  mount, readReceipt, safeFileName, sessionsPath, takeInvite, takePairing, validMessage, verifiedFile,
} from '../web/app.mjs';

const js = await readFile(new URL('../web/app.mjs', import.meta.url), 'utf8');
const html = await readFile(new URL('../web/index.html', import.meta.url), 'utf8');
const css = await readFile(new URL('../web/app.css', import.meta.url), 'utf8');

test('pairing removes the secret fragment before using the token', () => {
  const token = 'hb1_' + 'a'.repeat(43);
  const changes = [];
  const history = { replaceState(_state, _title, url) { changes.push(url); } };
  const location = { pathname: '/harbour/', search: '', hash: '#pair=' + token };
  assert.equal(takePairing(location, history), token);
  assert.equal(takePairing({ ...location, hash: '#pair=invalid' }, history), '');
  assert.equal(takePairing({ ...location, hash: '#main' }, history), '');
  const invite = 'hbi1_' + 'a'.repeat(43);
  assert.equal(takeInvite({ ...location, hash: '#invite=' + invite }, history), invite);
  assert.equal(takeInvite({ ...location, hash: '#invite=' + token }, history), '');
  assert.equal(takeInvite(location, history), '');
  assert.deepEqual(changes, Array(4).fill('/harbour/'));
});
const key = 'f1e0194f-0399-4d8a-893c-16f15eee3e6f';
const row = (seq, text = String(seq)) => ({ seq, kind: 'assistant', text });
const page = (items = [], next = 0, more = false, status = 'idle') => ({ items, next, more, status });

test('SSE decoder accepts UTF-8 split across chunks, CR/LF, comments, multiline data and partial EOF', () => {
  const input = ': heartbeat\r\n\r\nevent: page\r\nid: 5\r\ndata: {"text":\r\ndata: "Привет 🌊"}\r\n\r\nevent: reset\ndata: {}\n\nevent: error\rdata: {}\r\revent: page\nid: 6\ndata: unfinished';
  const bytes = new TextEncoder().encode(input);
  for (const stride of [1, 2, 3, 11, 26, bytes.length]) {
    const events = new EventDecoder(), decoder = new TextDecoder('utf-8', { fatal: true }), out = [];
    for (let start = 0; start < bytes.length; start += stride) {
      events.push(decoder.decode(bytes.subarray(start, start + stride), { stream: true }), e => out.push(e));
    }
    events.push(decoder.decode(), e => out.push(e));
    assert.deepEqual(out, [
      { type: 'page', id: '5', data: '{"text":\n"Привет 🌊"}' },
      { type: 'reset', id: '', data: '{}' }, { type: 'error', id: '', data: '{}' },
    ]);
  }
});

test('cursor is committed only after a valid complete page, including sparse and status-only pages', () => {
  const w = new HistoryWindow(3);
  w.apply(page([row(1), row(5)], 8, true));
  w.apply(page([], 12, true), '12');
  w.apply(page([row(15), row(20)], 20), '20');
  w.apply(page([], 20, false, 'needs_input'), '20');
  assert.deepEqual(w.items.map(r => r.seq), [5, 15, 20]);
  assert.equal(w.hidden, 1); assert.equal(w.status, 'needs_input');
  for (const [bad, id] of [[page([], 19), '19'], [page([row(21), row(20)], 21), '21'], [page([], 20, true), '20'], [page([], 21), '22']]) {
    assert.throws(() => w.apply(bad, id)); assert.equal(w.cursor, 20);
  }
  assert.deepEqual([0, 1, 3, 9, 100].map(backoff), [1000, 2000, 8000, 20000, 20000]);
});

test('session drafts survive navigation, failed writes and later edits including edits back to the same text', () => {
  const d = new Drafts();
  d.set('w', 'a', 'исходное'); const first = d.get('w', 'a');
  d.set('w', 'b', 'другое'); d.set('other', 'a', 'отдельное');
  d.set('w', 'a', 'новая версия'); d.set('w', 'a', 'исходное');
  d.acknowledge('w', 'a', first);
  assert.equal(d.get('w', 'a').text, 'исходное');
  d.acknowledge('w', 'a', d.get('w', 'a'));
  assert.equal(d.get('w', 'a'), undefined);
  assert.equal(d.get('w', 'b').text, 'другое'); assert.equal(d.get('other', 'a').text, 'отдельное');
  assert.equal(validMessage('🌊'.repeat(2048)), true);
  assert.equal(validMessage('я'.repeat(4097)), false); assert.equal(validMessage(' \n  '), false);
});

test('every request carries bearer, omits cookies, redirects and referrer; retry reuses immutable key and body', async () => {
  const calls = [];
  const api = createApi('test-fixture-device', { fetcher: async (path, init) => {
    calls.push({ path, init });
    if (calls.length === 1) throw new TypeError('lost response');
    if (path.includes('/events?')) return new Response(': heartbeat\n\n', { headers: { 'Content-Type': 'text/event-stream' } });
    return Response.json(path.endsWith('/me') ? {} : { state: 'done' });
  } });
  const command = makeCommand('send', 'space:one', 'session two', { text: 'исходный текст' }, () => key);
  await assert.rejects(dispatch(api, command));
  assert.equal(calls.length, 1);
  assert.equal(readReceipt(await lookup(api, key)).state, 'done');
  await dispatch(api, command); // Explicit second attempt only.
  await api.request('/v1/me');
  const stream = await api.request('/v1/workspaces/one/sessions/two/events?after=9', { stream: true }); await stream.cancel();
  assert.deepEqual(calls.map(c => c.init.method), ['POST', 'GET', 'POST', 'GET', 'GET']);
  const writes = calls.filter(c => c.init.method === 'POST');
  assert.equal(writes[0].path, '/v1/workspaces/space%3Aone/sessions/session%20two/messages');
  for (const { path, init } of calls) {
    assert.equal(init.headers.get('Authorization'), 'Bearer test-fixture-device');
    assert.equal(init.credentials, 'omit'); assert.equal(init.redirect, 'error'); assert.equal(init.cache, 'no-store');
    assert.equal(init.mode, 'same-origin');
    assert.equal(init.referrerPolicy, init.method === 'POST' ? 'strict-origin' : 'no-referrer');
    assert.ok(!path.includes('test-fixture-device'));
  }
  for (const { init } of writes) { assert.equal(init.headers.get('Idempotency-Key'), key); assert.deepEqual(JSON.parse(init.body), { text: 'исходный текст' }); }
  assert.equal(calls[1].path, `/v1/operations/${key}`);
  assert.throws(() => lookup(api, 'hb1_' + 'a'.repeat(43)));
  await assert.rejects(api.request('/v1/operations/test-fixture-device'));
  api.close(); await assert.rejects(api.request('/v1/me')); assert.equal(calls.length, 5);
});

test('malformed receipts, invalid cursor path and HTTP failure do not masquerade as success', async () => {
  assert.equal(readReceipt({ state: 'rejected', result: { code: 'not_found' } }).code, 'not_found');
  assert.throws(() => readReceipt({ state: 'OK' })); assert.throws(() => sessionsPath('..', 's'));
  const api = createApi('example-token', { fetcher: async () => Response.json({ error: { code: 'not_found', message: 'private upstream detail' } }, { status: 404 }) });
  await assert.rejects(lookup(api, key), e => e.status === 404 && e.code === 'not_found' && !e.message.includes('upstream'));
  api.close();
});

test('files use a local basename and bounded, verified bytes before constructing the download', async () => {
  assert.ok(!/[\\/<>|?\u202e]/.test(safeFileName('../../отчет\\<имя>\u202e?.txt')));
  assert.equal(safeFileName('..'), 'Файл'); assert.equal(safeFileName('aux.txt'), 'Файл_aux.txt');
  const data = new TextEncoder().encode('Отчёт');
  const file = { bytes: data.length, sha256: createHash('sha256').update(data).digest('hex') };
  const signal = new AbortController().signal;
  const blob = await verifiedFile(new Response(data), file, signal);
  assert.equal(await blob.text(), 'Отчёт');
  await assert.rejects(verifiedFile(new Response(data), { ...file, bytes: 1 }, signal));
  await assert.rejects(verifiedFile(new Response(data), { ...file, sha256: '0'.repeat(64) }, signal), { code: 'file_integrity' });
  await assert.rejects(verifiedFile(new Response(data), { ...file, bytes: 4194305 }, signal));
});

test('static client is same-origin, uses no persistent script storage or HTML injection, and references valid controls', () => {
  const ids = [...html.matchAll(/\bid="([^"]+)"/g)].map(m => m[1]);
  assert.equal(new Set(ids).size, ids.length);
  for (const m of js.matchAll(/(?<![.\w])(?:\$|on|set|show)\('([\w-]+)'/g)) assert.ok(ids.includes(m[1]), `Unknown DOM id ${m[1]}`);
  for (const m of html.matchAll(/(?:\bfor|aria-(?:labelledby|describedby))="([^"]+)"/g)) for (const id of m[1].split(' ')) assert.ok(ids.includes(id));
  assert.match(html, /lang="ru"/); assert.match(html, /script-src 'self'; style-src 'self'/);
  assert.doesNotMatch(html, /\son\w+="|\sstyle="|(?:src|href)="(?:https?:)?\/\//i);
  assert.doesNotMatch(js, /\b(?:innerHTML|outerHTML|localStorage|indexedDB|insertAdjacentHTML|EventSource)\b|document\.cookie|console\./);
  assert.doesNotMatch(css, /@import|url\(/i);
});

// A small DOM adapter exercises the mounted browser controller without packages,
// a real token, or a native session. Rendering itself is outside this fixture.
function domFixture() {
  const ids = new Map(), restore = [], globals = new EventTarget();
  const doc = { activeElement: null };
  class Element extends EventTarget {
    constructor(tag) { super(); this.tagName = tag; this.children = []; this.dataset = {}; this.attrs = {}; this.value = ''; this.ownText = ''; this.scrollHeight = 100; this.clientHeight = 100; this.scrollTop = 0; }
    get textContent() { return this.ownText + this.children.map(c => c.textContent).join(''); }
    set textContent(text) { this.replaceChildren(); this.ownText = String(text); }
    replaceChildren(...children) { this.children.forEach(c => { c.parent = null; }); this.children = []; this.ownText = ''; this.append(...children); }
    append(...children) { for (const c of children) { if (c.tagName === 'fragment') this.append(...c.children); else { c.parent = this; this.children.push(c); } } }
    get firstChild() { return this.children[0] ?? null; }
    setAttribute(k, v) { this.attrs[k] = v; }
    removeAttribute(k) { delete this.attrs[k]; }
    remove() { if (this.parent) this.parent.children = this.parent.children.filter(c => c !== this); this.parent = null; }
    focus() { doc.activeElement = this; }
    contains(el) { return this === el || this.children.some(c => c.contains(el)); }
    closest() { return this; }
    querySelectorAll(tag) { return this.children.flatMap(c => [...(tag === c.tagName ? [c] : []), ...c.querySelectorAll(tag)]); }
    showModal() { this.open = true; } close() { this.open = false; }
    getBoundingClientRect() { return { top: 0, bottom: 100 }; }
  }
  for (const m of html.matchAll(/<(\w+)\b([^>]*?)\bid="([^"]+)"([^>]*?)>/g)) {
    const el = new Element(m[1]); el.hidden = /\bhidden\b/.test(m[2] + m[4]); ids.set(m[3], el);
  }
  doc.getElementById = id => { assert.ok(ids.has(id), id); return ids.get(id); };
  doc.createElement = tag => new Element(tag);
  doc.createTextNode = text => { const el = new Element('text'); el.textContent = text; return el; };
  doc.createDocumentFragment = () => new Element('fragment');
  const install = (name, value) => { const old = Object.getOwnPropertyDescriptor(globalThis, name); restore.unshift(() => old ? Object.defineProperty(globalThis, name, old) : delete globalThis[name]); Object.defineProperty(globalThis, name, { configurable: true, writable: true, value }); };
  install('document', doc);
  install('addEventListener', globals.addEventListener.bind(globals));
  install('Option', class extends Element { constructor(text, value) { super('option'); this.textContent = text; this.value = value; } });
  install('confirm', () => true);
  install('matchMedia', () => ({ matches: false }));
  const el = id => doc.getElementById(id);
  const fire = (id, type, target) => { const event = new Event(type, { cancelable: true }); if (target) Object.defineProperty(event, 'target', { value: target }); el(id).dispatchEvent(event); };
  return { install, el, fire, restore: () => restore.forEach(f => f()) };
}

const settled = async () => { for (let i = 0; i < 4; i++) await setImmediate(); };

test('mounted client aborts old streams, preserves drafts on uncertainty, and restores receipts without a second POST', async () => {
  const dom = domFixture(), calls = [], feeds = [];
  let sentKey;
  dom.install('fetch', async (path, init) => {
    calls.push({ path, init });
    if (path === '/v1/me') return Response.json({ protocol: 1, device: { id: 'd', label: 'Устройство', scope: 'control', workspaces: ['w'] } });
    if (path === '/v1/workspaces') return Response.json({ items: [{ id: 'w', name: 'Пример' }] });
    if (path.endsWith('/sessions')) return Response.json({ items: ['A', 'B'].map(id => ({ id, name: id, status: 'idle' })) });
    if (path.endsWith('/position')) return Response.json({ next: 110 });
    if (path.includes('/history?after=14&')) return Response.json(page([row(110, '<style>буквальный текст</style>')], 110));
    if (path.includes('/events?')) {
      return new Response(new ReadableStream({ start(ctrl) { feeds.push({ path, ctrl, signal: init.signal }); init.signal.addEventListener('abort', () => ctrl.error(init.signal.reason), { once: true }); } }), { headers: { 'Content-Type': 'text/event-stream' } });
    }
    if (path.endsWith('/messages')) { sentKey = init.headers.get('Idempotency-Key'); throw new TypeError('response lost'); }
    if (path === '/v1/operations?limit=20') return Response.json({ items: [{ key: sentKey, action: 'send', createdAt: 4096, state: 'pending' }] });
    if (path === `/v1/operations/${sentKey}`) return Response.json({ state: 'done' });
    throw Error('unexpected test request');
  });
  try {
    mount(); dom.el('token').value = 'testing-device-credentials'; dom.fire('login-form', 'submit'); await settled();
    assert.equal(dom.el('token').value, ''); assert.equal(dom.el('thread-heading').textContent, 'A');
    assert.equal(dom.el('thread-workspace').textContent, 'Пример'); assert.equal(dom.el('thread-workspace').hidden, false);
    let confirmation;
    dom.install('confirm', text => { confirmation = text; return false; });
    dom.fire('interrupt', 'click'); assert.match(confirmation, /«A».*«Пример»/);
    assert.equal(dom.el('records').firstChild.textContent, 'Ассистент№ 110<style>буквальный текст</style>');
    assert.ok(feeds[0].path.endsWith('/A/events?after=110')); assert.equal(dom.el('from-start').hidden, false);
    dom.el('draft').value = 'Сохранить черновик'; dom.fire('draft', 'input'); dom.fire('composer', 'submit'); await settled();
    assert.ok(sentKey); assert.equal(dom.el('send').disabled, true);
    // A repeat form event cannot bypass the uncertain-command guard.
    dom.fire('composer', 'submit'); await settled();
    assert.equal(calls.filter(c => c.init.method === 'POST').length, 1);
    dom.fire('operations-close', 'click');
    dom.fire('sessions', 'click', dom.el('sessions').children[1].firstChild); await settled();
    assert.equal(feeds[0].signal.aborted, true); assert.equal(dom.el('thread-heading').textContent, 'B'); assert.equal(dom.el('draft').value, '');
    dom.el('draft').value = 'Чужой черновик'; dom.fire('draft', 'input');
    dom.fire('sessions', 'click', dom.el('sessions').children[0].firstChild); await settled();
    assert.equal(dom.el('draft').value, 'Сохранить черновик'); assert.equal(feeds[1].signal.aborted, true);
    dom.el('draft').value = 'Изменён после отправки'; dom.fire('draft', 'input');
    dom.fire('operations-open', 'click'); await settled();
    dom.el('receipt-key').value = sentKey; dom.fire('receipt-form', 'submit'); await settled();
    assert.equal(dom.el('draft').value, 'Изменён после отправки');
    assert.equal(calls.filter(c => c.init.method === 'POST').length, 1);
    assert.equal(dom.el('operations-dialog').open, true); assert.match(dom.el('operations').textContent, /Принята/);
    dom.fire('logout', 'click'); await settled();
    assert.ok(feeds.every(feed => feed.signal.aborted)); assert.equal(dom.el('draft').value, '');
    assert.equal(dom.el('operations').textContent, ''); assert.equal(dom.el('records').textContent, '');
    assert.equal(dom.el('workbench').hidden, true); assert.equal(dom.el('login').hidden, false);
  } finally { dom.fire('logout', 'click'); await settled(); dom.restore(); }
});

test('read role, fallback pagination and SSE reconnect from the last complete page, followed by an explicit cursor reset', async () => {
  const dom = domFixture(), feeds = [], calls = [], waits = [];
  const encoder = new TextEncoder();
  const cursors = [];
  let reset = false;
  const setTimer = globalThis.setTimeout;
  dom.install('setTimeout', (fn, ms, ...args) => {
    if (ms < 30000) { waits.push(ms); return setTimer(fn, 0, ...args); }
    return setTimer(fn, ms, ...args);
  });
  dom.install('fetch', async (path, init) => {
    calls.push({ path, init });
    if (path === '/v1/me') return Response.json({ protocol: 1, device: { id: 'reader', label: 'Просмотр', scope: 'read', workspaces: ['w'] } });
    if (path === '/v1/workspaces') return Response.json({ items: [{ id: 'w', name: 'W' }] });
    if (path.endsWith('/sessions')) return Response.json({ items: [{ id: 'A', name: 'A', status: 'idle' }] });
    if (path.endsWith('/position')) return Response.json({ error: { code: 'position_unavailable' } }, { status: 501 });
    if (path.includes('/history?')) {
      const cursor = Number(new URL(path, 'http://localhost').searchParams.get('after'));
      cursors.push(cursor);
      if (reset) return Response.json(page([row(1, 'Новый журнал')], 1));
      if (!cursor) return Response.json(page([], 60, true));
      return Response.json(page([row(62, 'Старая запись')], 64));
    }
    if (path.includes('/events?')) return new Response(new ReadableStream({ start(ctrl) { feeds.push({ path, ctrl }); init.signal.addEventListener('abort', () => ctrl.error(init.signal.reason), { once: true }); } }), { headers: { 'Content-Type': 'text/event-stream' } });
    throw Error('unexpected test request');
  });
  try {
    mount(); dom.el('token').value = 'fixture-read-credentials'; dom.fire('login-form', 'submit'); await settled();
    assert.equal(dom.el('create-session').hidden, true); assert.equal(dom.el('composer').hidden, true); assert.equal(dom.el('read-only').hidden, false);
    dom.fire('create-session', 'click'); dom.fire('interrupt', 'click'); dom.el('draft').value = 'read only'; dom.fire('composer', 'submit');
    assert.ok(calls.every(call => call.init.method === 'GET'));
    assert.deepEqual(cursors, [0]); assert.equal(feeds.length, 0); assert.equal(dom.el('next-history').hidden, false);
    dom.fire('next-history', 'click'); await settled();
    assert.deepEqual(cursors, [0, 60]); assert.match(feeds[0].path, /after=64$/);
    feeds[0].ctrl.enqueue(encoder.encode(`: heartbeat\n\nevent: page\nid: 87\ndata: ${JSON.stringify(page([], 87, false, 'needs_input'))}\n\nevent: page\nid: 91\ndata: incomplete`));
    feeds[0].ctrl.close();
    await settled(); await new Promise(resolve => setTimer(resolve, 5)); await settled();
    assert.match(feeds[1].path, /after=87$/); assert.ok(waits.includes(1000)); assert.equal(dom.el('thread-state').textContent, 'Требуется ответ в Harness');
    reset = true;
    feeds[1].ctrl.enqueue(encoder.encode('event: reset\ndata: {"code":"cursor_reset"}\n\n'));
    await settled();
    assert.deepEqual(cursors, [0, 60, 0]); assert.match(feeds[2].path, /after=1$/);
    assert.match(dom.el('records').textContent, /Новый журнал/); assert.doesNotMatch(dom.el('records').textContent, /Старая/);
    assert.match(dom.el('retention-note').textContent, /заново/);
  } finally { dom.fire('logout', 'click'); await settled(); dom.restore(); }
});
