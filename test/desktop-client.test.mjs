import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import {
  applyDesktop, applyHistoryPage, createDesktopApi, createEventDecoder, followDesktopHistory,
  desktopGoogleOrigin, readDesktopGoogleStart, latestDesktopReceipts, lookupDesktopReceipt, validDesktopInvite, verifyDesktopConnection,
} from '../src/desktop-client.js';

const key = 'f1e0194f-0399-4d8a-893c-16f15eee3e6f';
const invite = `https://oracle.example:8443/harbour/#desktop=hdi1_${'z'.repeat(43)}`;
const session = '/v1/workspaces/oracle/sessions/example';
const page = (next = 0, items = [], more = false, status = 'idle') => ({ next, items, more, status });
const row = (seq, text = `${seq}`) => ({ seq, kind: 'assistant', text });
const frame = value => `event: page\nid: ${value.next}\ndata: ${JSON.stringify(value)}\n\n`;
const sse = (body) => new Response(body, { headers: { 'Content-Type': 'text/event-stream; charset=utf-8' } });

// Test registration through the supplied surface without mounting or emulating a UI.
test('registers matching Harness sidebar and main slots with English and Russian copy', () => {
  const entries = [];
  let dictionaries;
  const ctx = {
    effect(register) { assert.equal(typeof register(), 'function'); },
    locale: {
      register(name, entries) { assert.equal(name, 'harbour-desktop'); dictionaries = entries; return () => {}; },
      bind(name) { assert.equal(name, 'harbour-desktop'); return key => dictionaries.en[key]; },
    },
    slots: {
      inject(name, register) { register(); assert.equal(entries.at(-1).options.name, name); },
      register(options, component) { entries.push({ options, component }); },
    },
  };
  applyDesktop({}, ctx);
  assert.ok(entries.every(entry => typeof entry.component === 'function'));
  const [main, navigation] = entries.map(entry => entry.options);
  assert.equal(main.name, 'main');
  assert.equal(navigation.name, 'sidebar.panellist');
  assert.equal(main.key, navigation.id);
  assert.equal(navigation.label(), 'Harbour');
  assert.equal(dictionaries.ru.connect, 'Подключить сервер');
  assert.equal(dictionaries.ru.settings, 'Настройки подключения');
  assert.deepEqual(Object.keys(dictionaries.en).sort(), Object.keys(dictionaries.ru).sort());
});

test('requires a private, complete HTTPS Desktop invite', () => {
  assert.ok(validDesktopInvite(invite));
  assert.ok(validDesktopInvite(invite.replace('oracle.example', '[2001:db8::1]')));
  for (const invalid of [
    invite.replace('https:', 'http:'), invite.replace('oracle.example', 'user@oracle.example'),
    invite.replace('oracle.example', 'oracle%2eexample'), invite.replace('8443', '65536'),
    invite.replace('#desktop=hdi1_', '#invite=hbi1_'), invite.replace('/#', '?redirect=x#'),
    invite.replace('oracle.example:8443', 'oracle.example:'), `${invite}#extra`, `${invite}\n`,
    invite.slice(0, -1), null, {},
  ]) assert.equal(validDesktopInvite(invalid), false);
});

test('all management, native JSON and SSE use the exact local POST bridge', async () => {
  const calls = [];
  const api = createDesktopApi(async (url, init) => {
    const payload = JSON.parse(init.body);
    calls.push({ url, init, payload });
    if (payload.path?.includes('/events?')) return sse(': heartbeat\n\n');
    if (payload.action === 'disconnect') return Response.json({ paired: false, revoked: false });
    if (payload.action === 'status') return Response.json({ paired: false });
    if (payload.action === 'pair') return Response.json({ paired: true });
    return Response.json(payload.method === 'POST' ? { state: 'pending' } : { items: [] }, { status: payload.method === 'POST' ? 202 : 200 });
  });
  assert.deepEqual(await api.bridge({ action: 'status' }), { paired: false });
  assert.deepEqual(await api.bridge({ action: 'pair', link: invite }), { paired: true });
  assert.deepEqual(await api.request('/v1/workspaces'), { items: [] });
  assert.deepEqual(await api.request(`${session}/messages`, { key, body: { text: 'Привет' } }), { state: 'pending' });
  const body = await api.request(`${session}/events?after=8`, { stream: true });
  assert.equal(await new Response(body).text(), ': heartbeat\n\n');
  assert.deepEqual(await api.bridge({ action: 'disconnect' }), { paired: false, revoked: false });
  assert.deepEqual(calls.map(call => call.payload), [
    { action: 'status' }, { action: 'pair', link: invite }, { action: 'request', method: 'GET', path: '/v1/workspaces' },
    { action: 'request', method: 'POST', path: `${session}/messages`, key, body: { text: 'Привет' } },
    { action: 'request', method: 'GET', path: `${session}/events?after=8` }, { action: 'disconnect' },
  ]);
  for (const { url, init } of calls) {
    assert.equal(url, '/api/harbour-desktop');
    assert.equal(init.method, 'POST');
    assert.equal(init.mode, 'same-origin');
    assert.equal(init.credentials, 'same-origin');
    assert.equal(init.redirect, 'error');
    assert.equal(init.cache, 'no-store');
    assert.equal(init.headers['Content-Type'], 'application/json');
    assert.equal(init.headers['X-Harbour-Desktop'], '1');
    assert.equal(init.headers.Authorization, undefined);
  }
  assert.equal(calls[4].init.headers.Accept, 'text/event-stream');
  assert.throws(() => api.request('https://oracle.example/v1/workspaces'), { code: 'invalid_response' });
  assert.throws(() => api.request(`${session}/messages`, { body: { text: 'no key' } }), { code: 'invalid_response' });
  assert.equal(calls.length, 6);
});

test('the bridge handles structured errors and carrier admission without displaying server text', async () => {
  const responses = [
    Response.json({ error: { code: 'invite_unavailable', message: invite } }, { status: 410 }),
    new Response('private owner info', { status: 401 }),
    Response.json({ paired: true }),
  ];
  const api = createDesktopApi(async () => responses.shift());
  await assert.rejects(api.bridge({ action: 'pair', link: invite }), error =>
    error.code === 'invite_unavailable' && error.status === 410 && !error.message.includes(invite));
  await assert.rejects(api.bridge({ action: 'status' }), { code: 'http_error', status: 401 });
  await assert.rejects(api.request(`${session}/events?after=0`, { stream: true }), { code: 'invalid_response' });
});

test('verification queries the remote identity using the bridge and ignores extra metadata', async () => {
  const conn = { id: 'd_fixture', origin: 'https://oracle.example', control: true };
  const device = { id: 'd_fixture', label: 'Office PC', scope: 'read', expiresAt: 1796000000000, token: 'fixture-secret' };
  const api = createDesktopApi(async (_, init) => {
    assert.deepEqual(JSON.parse(init.body), { action: 'request', method: 'GET', path: '/v1/me' });
    return Response.json({ protocol: 1, device });
  });
  assert.deepEqual(await verifyDesktopConnection(api, conn), {
    id: device.id, origin: conn.origin, label: device.label, expiresAt: device.expiresAt, paired: true, control: false,
  });
  await assert.rejects(verifyDesktopConnection(api, { ...conn, id: 'another_device' }), { code: 'invalid_response' });
  await assert.rejects(verifyDesktopConnection(createDesktopApi(async () => Response.json({ error: { code: 'unauthorized' } }, { status: 401 })), conn),
    { status: 401, code: 'unauthorized' });
});

test('an uncertain command looks up its original key and latest receipts without another mutation', async () => {
  const requests = [];
  const api = createDesktopApi(async (_, init) => {
    const payload = JSON.parse(init.body);
    requests.push(payload);
    if (payload.method === 'POST') throw new TypeError('lost response');
    if (payload.path === `/v1/operations/${key}`) return Response.json({ state: 'done', result: { accepted: true } });
    if (payload.path === '/v1/operations?limit=20') return Response.json({ items: [{ key, state: 'done', action: 'send' }] });
    assert.fail('unexpected route');
  });
  await assert.rejects(api.request(`${session}/messages`, { key, body: { text: 'First prompt' } }), TypeError);
  assert.equal((await lookupDesktopReceipt(api, key, 'send')).state, 'done');
  assert.equal((await latestDesktopReceipts(api))[0].key, key);
  assert.deepEqual(requests.map(request => [request.method, request.path]), [
    ['POST', `${session}/messages`], ['GET', `/v1/operations/${key}`], ['GET', '/v1/operations?limit=20'],
  ]);
});

test('SSE parses split UTF-8 and mixed line endings, and ignores partial frames', () => {
  const text = ':heartbeat\r\n\r\nevent: page\r\nid: 3\r\ndata: {"text":\r\ndata: "Привет 🌊"}\r\n\r\nevent: reset\rdata: {}\r\revent: page\nid: 7\ndata: incomplete';
  const bytes = new TextEncoder().encode(text);
  for (const stride of [1, 2, 7, 43, bytes.length]) {
    const events = [];
    const decode = createEventDecoder(event => events.push(event));
    const utf = new TextDecoder('utf-8', { fatal: true });
    for (let offset = 0; offset < bytes.length; offset += stride) decode(utf.decode(bytes.subarray(offset, offset + stride), { stream: true }));
    assert.deepEqual(events, [
      { type: 'page', id: '3', data: '{"text":\n"Привет 🌊"}' },
      { type: 'reset', id: '', data: '{}' },
    ]);
  }
});

test('history honors sparse next values and status-only updates, and rejects stale or mismatched pages', () => {
  const first = applyHistoryPage(page(), page(10, [row(3)], true), '10');
  const sparse = applyHistoryPage(first, page(17, [], true), '17');
  assert.equal(sparse.next, 17);
  assert.strictEqual(sparse.items, first.items);
  const status = applyHistoryPage(sparse, page(17, [], false, 'running'), '17');
  assert.equal(status.status, 'running');
  assert.throws(() => applyHistoryPage(status, page(16), '16'), { code: 'invalid_response' });
  assert.throws(() => applyHistoryPage(status, page(18, [row(17)]), '18'), { code: 'invalid_response' });
  assert.throws(() => applyHistoryPage(status, page(18), '19'), { code: 'invalid_response' });
  assert.throws(() => applyHistoryPage(status, page(17, [], true), '17'), { code: 'invalid_response' });
  let bounded = page();
  for (let i = 0; i < 5; i++) {
    const items = Array.from({ length: 60 }, (_, j) => row(i * 60 + j + 1));
    bounded = applyHistoryPage(bounded, page((i + 1) * 60, items));
  }
  assert.equal(bounded.items.length, 240);
  assert.equal(bounded.items[0].seq, 61);
  assert.equal(bounded.dropped, true);
});

test('stream resumes from the most recent complete sparse page with bounded backoff', async () => {
  const calls = [], pauses = [], states = [];
  let current = page(11);
  const api = createDesktopApi(async (_, init) => {
    const request = JSON.parse(init.body);
    calls.push(request.path);
    if (calls.length === 1) return sse(frame(page(15, [row(14)])) + frame(page(19)) + 'event: page\nid: 20\ndata: incomplete');
    return sse(': heartbeat\n\n');
  });
  const signal = new AbortController().signal;
  await assert.rejects(followDesktopHistory(api, session, {
    signal, getPage: () => current, onPage: next => { current = next; }, onState: state => states.push(state),
    pause: async ms => { pauses.push(ms); }, maxRetries: 2,
  }), { code: 'stream_stopped' });
  assert.deepEqual(calls, [`${session}/events?after=11`, `${session}/events?after=19`, `${session}/events?after=19`]);
  assert.deepEqual(pauses, [1000, 2000]);
  assert.ok(states.includes('reconnecting'));
  assert.deepEqual(current.items, [row(14)]);
});

test('a cursor reset exits immediately for a new position and authorization is not retried', async () => {
  let count = 0;
  const follow = response => followDesktopHistory(createDesktopApi(async () => { count++; return response; }), session, {
    signal: new AbortController().signal, getPage: () => page(7), onPage: () => assert.fail('unexpected page'), onState() {},
    pause: () => assert.fail('unexpected retry'),
  });
  await assert.rejects(follow(sse('event: reset\ndata: {}\n\n')), { code: 'cursor_reset' });
  await assert.rejects(follow(Response.json({ error: { code: 'not_paired' } }, { status: 401 })), { code: 'not_paired' });
  assert.equal(count, 2);
});

test('renderer source uses a masked field and has no persistent storage or HTML injection surfaces', async () => {
  const src = await readFile(new URL('../src/desktop-client.js', import.meta.url), 'utf8');
  assert.match(src, /type: 'password'/);
  assert.doesNotMatch(src, /\b(?:window\.__ModuleLoader__|localStorage|sessionStorage|indexedDB|dangerouslySetInnerHTML|innerHTML|iframe|console)\b/);
});

test('Google sign-in only renders an exact HTTPS continuation for the selected server', () => {
  const origin = 'https://oracle.example:8443';
  const id = 'q'.repeat(43);
  const url = `${origin}/harbour/google/continue/${id}`;
  const code = '01ef23ab';
  assert.equal(desktopGoogleOrigin(`${origin}/`), origin);
  for (const value of [`${origin}?`, `${origin}/ignored/..`, ` ${origin}`, `${origin}\n`, 'https://u@oracle.example']) {
    assert.equal(desktopGoogleOrigin(value), '');
  }
  assert.deepEqual(readDesktopGoogleStart(origin, { url, code, proof: 'ignored' }), { url, code, id });
  for (const value of [url.replace('oracle', 'other'), `${url}?`, `${url}#`, `${url}\n`, url.replace(id, '%71' + id.slice(1))]) {
    assert.throws(() => readDesktopGoogleStart(origin, { url: value, code }), { code: 'invalid_response' });
  }
  assert.throws(() => readDesktopGoogleStart(origin, { url, code: '12345678\n' }), { code: 'invalid_response' });
});
