import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempDisposable } from 'node:fs/promises';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { syncBuiltinESMExports } from 'node:module';
import { demoAdapter } from '../src/demo.mjs';
import { Devices, initState } from '../src/devices.mjs';
import { Problem } from '../src/errors.mjs';
import { startHarbour } from '../src/server.mjs';
import { Store } from '../src/store.mjs';

const sessions = '/v1/workspaces/demo/sessions';
const welcome = `${sessions}/welcome`;
const operations = '/v1/operations';
const accepted = { state: 'done', result: { accepted: true } };
const pending = { state: 'pending' };
const deviceLabel = 'Fixture device';
let sequence = 0;
const newKey = () => `harbour_fixture_${++sequence}`;

// Only an OS-assigned IPv4 loopback port and a fresh registry are reachable
// through these helpers, including when testing non-local Host/Origin headers.
async function fixture(t, adapter = demoAdapter(), heartbeatMs = 1000) {
  const tmp = await mkdtempDisposable(join(tmpdir(), 'harbour-http-test-'));
  let host, devices;
  const clients = new Set();
  t.after(async () => {
    for (const req of clients) req.destroy();
    try { await host?.close(); }
    finally { devices?.close(); await tmp.remove(); }
  });
  initState(tmp.path);
  devices = new Devices(tmp.path);
  const issue = (scope = 'control', workspaces = ['demo']) =>
    devices.issue({ label: deviceLabel, scope, workspaces, days: 1 });
  const owner = issue();
  async function start() {
    host = await startHarbour({ adapter, stateDir: tmp.path, port: 0, heartbeatMs });
  }
  await start();
  function open(path, { method = 'GET', grant = owner, key, headers = {} } = {}) {
    const req = http.request({ hostname: '127.0.0.1', port: host.port, agent: false, path, method,
      signal: t.signal, headers: {
        ...(grant && { Authorization: `Bearer ${grant.token}` }),
        ...(key !== undefined && { 'Idempotency-Key': key }), ...headers,
      } });
    clients.add(req);
    req.once('close', () => clients.delete(req));
    const response = once(req, 'response').then(([res]) => res);
    // A test can intentionally destroy a request before awaiting its result.
    response.catch(() => {});
    return { req, response };
  }
  async function request(path, { body, raw, ...options } = {}) {
    const headers = { ...(body !== undefined && { 'Content-Type': 'application/json' }), ...options.headers };
    const { req, response } = open(path, { ...options, headers });
    req.end(body === undefined ? raw : JSON.stringify(body));
    return jsonResponse(await response);
  }
  function post(path, body, key = newKey(), grant = owner) {
    return request(path, { method: 'POST', body, key, grant });
  }
  async function watch(path, grant = owner) {
    const { req, response } = open(path, { grant });
    req.end();
    const res = await response;
    assert.equal(res.statusCode, 200, 'SSE handshake');
    assert.match(res.headers['content-type'], /^text\/event-stream\b/);
    return { frames: events(res), close: () => res.destroy() };
  }
  return { owner, devices, issue, open, request, post, watch, start, close: () => host.close(),
    get port() { return host.port; }, stateDir: tmp.path };
}

async function jsonResponse(res) {
  const chunks = [];
  for await (const chunk of res) chunks.push(chunk);
  assert.match(res.headers['content-type'], /^application\/json\b/);
  return { status: res.statusCode, headers: res.headers, data: JSON.parse(Buffer.concat(chunks).toString()) };
}
function ok(reply, expected = 200) {
  assert.equal(reply.status, expected, JSON.stringify(reply.data));
  return reply.data;
}
function problem(reply, status, code) {
  assert.equal(reply.status, status, JSON.stringify(reply.data));
  assert.equal(reply.data.error.code, code);
  assert.equal(typeof reply.data.error.message, 'string');
  return reply;
}
// Independent wire reader: a frame can straddle chunks, or several can arrive together.
async function* events(res) {
  res.setEncoding('utf8');
  let buffer = '';
  for await (const text of res) {
    buffer += text;
    for (let end; (end = /\r?\n\r?\n/.exec(buffer));) {
      const lines = buffer.slice(0, end.index).split(/\r?\n/);
      buffer = buffer.slice(end.index + end[0].length);
      const field = name => lines.find(line => line.startsWith(`${name}:`))?.slice(name.length + 1).trimStart();
      if (field('data') !== undefined) yield { event: field('event'), id: field('id'), data: JSON.parse(field('data')) };
    }
  }
  assert.equal(buffer, '', 'partial final SSE frame');
}
async function page(watch) {
  const { value, done } = await watch.frames.next();
  assert.equal(done, false, 'stream ended before the expected page');
  assert.equal(value.event, 'page');
  assert.equal(value.id, String(value.data.next));
  return value.data;
}
// A barrier inside a real handler pins the exact await window under test.
function gate() {
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  return { entered: entered.promise, release: release.resolve,
    async hold() { entered.resolve(); await release.promise; } };
}
const contract = (name, run) => test(name, { timeout: 12_000 }, run);

contract('authenticate, list, create, send, watch, paginate, reconnect and interrupt', async t => {
  const f = await fixture(t);
  const unauth = problem(await f.request('/v1/me', { grant: null }), 401, 'unauthorized');
  assert.match(unauth.headers['www-authenticate'], /^Bearer\b/);
  const me = await f.request('/v1/me');
  assert.deepEqual(ok(me), { protocol: 1, device: { id: f.owner.id, label: deviceLabel, scope: 'control',
    workspaces: ['demo'], expiresAt: f.owner.expiresAt } });
  assert.equal(me.headers['cache-control'], 'no-store');
  assert.deepEqual(ok(await f.request('/v1/workspaces')).items.map(w => w.id), ['demo']);
  const { result, state } = ok(await f.post(sessions, {}));
  assert.equal(state, 'done');
  assert.equal(typeof result.sessionId, 'string');
  assert.ok(ok(await f.request(sessions)).items.some(s => s.id === result.sessionId && s.status === 'idle'));
  const session = `${sessions}/${encodeURIComponent(result.sessionId)}`;
  const live = await f.watch(`${session}/events?after=0`);
  assert.deepEqual(await page(live), { items: [], next: 0, more: false, status: 'idle' });
  const text = 'Первая строка\nВторая строка ⚓';
  assert.deepEqual(ok(await f.post(`${session}/messages`, { text })), accepted);
  const visible = await page(live);
  assert.deepEqual(visible.items[0], { seq: 1, kind: 'user', text });
  assert.equal(visible.items[1].kind, 'assistant');
  assert.equal(visible.next, 2);
  live.close();
  const first = ok(await f.request(`${session}/history?after=0&limit=1`));
  assert.deepEqual(first, { items: [visible.items[0]], next: 1, more: true, status: 'idle' });
  const tail = ok(await f.request(`${session}/history?after=${first.next}&limit=1`));
  assert.deepEqual(tail, { items: [visible.items[1]], next: visible.next, more: false, status: 'idle' });
  assert.deepEqual(ok(await f.request(`${session}/position`)), { next: visible.next });
  assert.deepEqual(ok(await f.post(`${session}/messages`, { text: 'Во время обрыва' })), accepted);
  const resumed = await f.watch(`${session}/events?after=${visible.next}`);
  const missed = await page(resumed);
  assert.deepEqual(missed.items.map(({ seq, kind }) => [seq, kind]), [[3, 'user'], [4, 'assistant']]);
  assert.equal(missed.items[0].text, 'Во время обрыва');
  assert.deepEqual(missed, ok(await f.request(`${session}/history?after=${visible.next}`)));
  assert.deepEqual(ok(await f.post(`${session}/interrupt`, {})), accepted);
  resumed.close();
});

contract('read role, workspace grants and operation namespaces are independent', async t => {
  const adapter = demoAdapter();
  adapter.listWorkspaces = () => [ { id: 'demo', name: 'Visible', privateField: 17 }, { id: 'other', name: 'Private' } ];
  const f = await fixture(t, adapter);
  const read = f.issue('read');
  assert.deepEqual(ok(await f.request('/v1/workspaces', { grant: read })), { items: [{ id: 'demo', name: 'Visible' }] });
  assert.equal(ok(await f.request('/v1/workspaces', { grant: f.issue('read', ['*']) })).items.length, 2);
  assert.equal(ok(await f.request(`${welcome}/history`, { grant: read })).items.length, 1);
  for (const [path, body] of [[sessions, {}], [`${welcome}/messages`, { text: 'read-only fixture' }], [`${welcome}/interrupt`, {}]]) {
    problem(await f.post(path, body, newKey(), read), 403, 'read_only');
  }
  // The adapter can serve demo. A different grant cannot see even known IDs there.
  const other = f.issue('control', ['other']);
  for (const path of [sessions, `${welcome}/history`, `${welcome}/events`, `${welcome}/position`]) {
    problem(await f.request(path, { grant: other }), 404, 'not_found');
  }
  problem(await f.post(sessions, {}, newKey(), other), 404, 'not_found');
  const key = newKey();
  const peer = f.issue();
  assert.deepEqual(ok(await f.post(`${welcome}/interrupt`, {}, key)), accepted);
  problem(await f.request(`${operations}/${key}`, { grant: peer }), 404, 'not_found');
  assert.deepEqual(ok(await f.request(operations, { grant: peer })), { items: [] });
  const created = ok(await f.post(sessions, {}, key, peer));
  assert.equal(created.state, 'done');
  assert.ok(created.result.sessionId);
  assert.deepEqual(ok(await f.request(`${operations}/${key}`)), accepted);
  assert.deepEqual(ok(await f.request(`${operations}/${key}`, { grant: peer })), created);
});

contract('same origin and loopback Host policy apply before dispatch', async t => {
  const f = await fixture(t);
  const host = `127.0.0.1:${f.port}`;
  ok(await f.request('/v1/me', { headers: { Host: host, Origin: `http://${host}`, 'Sec-Fetch-Site': 'same-origin' } }));
  for (const headers of [{ Host: 'client.invalid' }, { Origin: 'https://client.invalid' },
    { Origin: `http://localhost:${f.port}` }, { 'Sec-Fetch-Site': 'cross-site' }]) {
    problem(await f.request(sessions, { method: 'POST', body: {}, key: newKey(), headers }), 403, 'origin_denied');
  }
  assert.deepEqual(ok(await f.request(operations)), { items: [] });
});

contract('only documented endpoints and methods are available', async t => {
  const f = await fixture(t);
  for (const resource of ['terminal', 'files', 'approvals', 'questions', 'model', 'presets', 'backend']) {
    problem(await f.post(`${welcome}/${resource}`, {}), 404, 'not_found');
  }
  problem(await f.post('/v1/devices', {}), 404, 'not_found');
  for (const [path, method, allow] of [[`${welcome}/history`, 'POST', 'GET'], [`${welcome}/messages`, 'GET', 'POST'],
    [sessions, 'DELETE', 'GET, POST'], [operations, 'POST', 'GET']]) {
    const reply = problem(await f.request(path, { method }), 405, 'method_not_allowed');
    assert.equal(reply.headers.allow, allow);
  }
  assert.deepEqual(ok(await f.request(operations)), { items: [] });
});

contract('validate cursor, limits, media type, object shape, key and UTF-8 byte ceilings', async t => {
  const f = await fixture(t);
  for (const query of ['limit=0', 'limit=101', 'after=-1', 'after=9007199254740992', 'after=1&after=2', 'limit=2&extra=1']) {
    problem(await f.request(`${welcome}/history?${query}`), 400, 'invalid_request');
  }
  problem(await f.request(`${operations}?limit=101`), 400, 'invalid_request');
  problem(await f.request(`${welcome}/history?after=2`), 409, 'cursor_reset');
  const path = `${welcome}/messages`;
  for (const key of [undefined, 'short', 'k'.repeat(129)]) {
    problem(await f.request(path, { method: 'POST', body: { text: 'fixture' }, key }), 400, 'invalid_key');
  }
  problem(await f.request(path, { method: 'POST', key: newKey(), raw: 'hello' }), 415, 'content_type');
  const json = { method: 'POST', key: newKey(), headers: { 'Content-Type': 'application/json' } };
  for (const raw of ['{', 'null', '[]', '{"text":" "}', '{"text":42}', '{"text":"ok","extra":1}',
    Buffer.concat([Buffer.from('{"text":"'), Buffer.from([0xff]), Buffer.from('"}')])]) {
    problem(await f.request(path, { ...json, raw }), 400, 'invalid_request');
  }
  problem(await f.post(sessions, { text: 'unexpected' }), 400, 'invalid_request');
  const maxText = '🟢'.repeat(2048); // Exactly 8192 UTF-8 bytes.
  problem(await f.post(path, { text: maxText + 'x' }), 413, 'too_large');
  const over = ' '.repeat(65_536) + '{}';
  problem(await f.request(path, { ...json, raw: over }), 413, 'too_large');
  const { req, response } = f.open(path, json);
  req.write(over.slice(0, 32_768)); // No Content-Length: exercise the streaming boundary too.
  req.end(over.slice(32_768));
  problem(await jsonResponse(await response), 413, 'too_large');
  assert.deepEqual(ok(await f.request(operations)), { items: [] });
  assert.deepEqual(ok(await f.post(path, { text: maxText }, 'k'.repeat(16))), accepted);
  assert.deepEqual(ok(await f.post(`${welcome}/interrupt`, {}, 'k'.repeat(128))), accepted);
});

contract('a lost response, an in-flight duplicate and a mismatch never schedule a second native send', async t => {
  const barrier = gate();
  let calls = 0;
  const adapter = demoAdapter();
  const send = adapter.send;
  adapter.send = async (...args) => { calls++; await send(...args); await barrier.hold(); };
  const f = await fixture(t, adapter);
  const path = `${welcome}/messages`, key = newKey(), body = { text: 'Exactly one queued fixture message' };
  const { req, response } = f.open(path, { method: 'POST', key, headers: { 'Content-Type': 'application/json' } });
  req.end(JSON.stringify(body));
  try {
    await barrier.entered; // The native effect already happened; its receipt is still pending.
    const lost = assert.rejects(response, { code: 'ECONNRESET' });
    req.destroy();
    await lost;
    const [duplicate, mismatch, otherVerb, byKey] = await Promise.all([
      f.post(path, body, key), f.post(path, { text: 'Changed' }, key), f.post(`${welcome}/interrupt`, {}, key),
      f.request(`${operations}/${key}`),
    ]);
    assert.deepEqual(ok(duplicate, 202), pending);
    assert.deepEqual(ok(byKey), pending);
    problem(mismatch, 409, 'key_conflict');
    problem(otherVerb, 409, 'key_conflict');
    assert.equal(calls, 1);
  } finally { barrier.release(); }
  await t.waitFor(async () => assert.deepEqual(ok(await f.request(`${operations}/${key}`)), accepted));
  assert.deepEqual(ok(await f.post(path, body, key)), accepted);
  assert.equal(calls, 1);
  const rows = ok(await f.request(`${welcome}/history`)).items.filter(row => row.kind === 'user');
  assert.deepEqual(rows.map(row => row.text), [body.text]);
});

contract('unknown and proven pre-dispatch rejections persist, including the recent operations after restart', async t => {
  const adapter = demoAdapter();
  const calls = [];
  adapter.send = async (_w, _s, text) => {
    calls.push(text);
    if (text === 'refuse') throw Object.assign(new Problem(409, 'fixture_refused', 'Fixture reason'), { beforeDispatch: true });
    // A native Problem is still uncertain unless refusal *before dispatch* was proven.
    throw new Problem(503, 'native_unavailable', 'Private native fixture diagnostic');
  };
  const f = await fixture(t, adapter);
  const path = `${welcome}/messages`;
  const commands = [ { key: newKey(), text: 'uncertain', receipt: { state: 'unknown' } },
    { key: newKey(), text: 'refuse', receipt: { state: 'rejected', result: { code: 'fixture_refused' } } } ];
  for (const { key, text, receipt } of commands) assert.deepEqual(ok(await f.post(path, { text }, key)), receipt);
  const original = ok(await f.request(operations));
  assert.equal(original.items.length, commands.length);
  for (const { key, receipt } of commands) {
    const row = original.items.find(row => row.key === key);
    assert.ok(Number.isSafeInteger(row?.createdAt));
    assert.deepEqual(row, { key, action: 'send', createdAt: row.createdAt, ...receipt });
  }
  const before = calls.slice();
  await f.close();
  await f.start();
  assert.deepEqual(ok(await f.request(operations)), original);
  assert.deepEqual(ok(await f.request(`${operations}?limit=1`)).items, original.items.slice(0, 1));
  for (const { key, text, receipt } of commands) {
    assert.deepEqual(ok(await f.request(`${operations}/${key}`)), receipt);
    assert.deepEqual(ok(await f.post(path, { text }, key)), receipt);
    problem(await f.post(path, { text: 'different' }, key), 409, 'key_conflict');
  }
  assert.deepEqual(before, ['uncertain', 'refuse']);
  assert.deepEqual(calls, before);
});

contract('mutation admission caps native work but keeps receipts readable and allows identical pending retries', async t => {
  const barrier = gate();
  const adapter = demoAdapter();
  let calls = 0;
  adapter.interrupt = () => { calls++; return barrier.hold(); };
  const f = await fixture(t, adapter);
  const path = `${welcome}/interrupt`;
  const grants = Array.from({ length: 5 }, () => f.issue());
  const keys = [], running = [];
  try {
    for (let i = 0; i < 4; i++) {
      for (let j = 0; j < 4; j++) {
        const key = newKey();
        keys.push(key);
        running.push(f.post(path, {}, key, grants[i]));
      }
      await t.waitFor(() => assert.equal(calls, 4 * (i + 1)));
      if (i === 0) problem(await f.post(path, {}, newKey(), grants[i]), 503, 'busy');
    }
    problem(await f.post(path, {}, newKey(), grants[4]), 503, 'busy');
    assert.deepEqual(ok(await f.post(path, {}, keys[0], grants[0]), 202), pending);
    assert.deepEqual(ok(await f.request(`${operations}/${keys[0]}`, { grant: grants[0] })), pending);
    // The original client gets a durable pending receipt even without disconnecting.
    for (const response of await Promise.all(running)) assert.deepEqual(ok(response, 202), pending);
    assert.equal(calls, 16);
  } finally { barrier.release(); await Promise.allSettled(running); }
  await t.waitFor(async () => assert.deepEqual(ok(await f.request(`${operations}/${keys[0]}`, { grant: grants[0] })), accepted));
  assert.deepEqual(ok(await f.post(path, {}, newKey(), grants[4])), accepted);
  assert.equal(calls, 17);
});

contract('a device revoked while uploading a request body cannot claim or dispatch it', async t => {
  const adapter = demoAdapter();
  let calls = 0;
  adapter.create = () => { calls++; return { sessionId: 'fixture-session' }; };
  const f = await fixture(t, adapter);
  const initiallyAuthorized = Promise.withResolvers();
  const authenticate = Devices.prototype.authenticate;
  t.mock.method(Devices.prototype, 'authenticate', function (token) {
    const device = authenticate.call(this, token);
    if (device?.id === f.owner.id) initiallyAuthorized.resolve();
    return device;
  });
  const key = newKey();
  const { req, response } = f.open(sessions, { method: 'POST', key, headers: { 'Content-Type': 'application/json' } });
  req.write('{');
  await initiallyAuthorized.promise;
  assert.ok(f.devices.revoke(f.owner.id));
  req.end('}');
  problem(await jsonResponse(await response), 401, 'unauthorized');
  assert.equal(calls, 0);
  await f.close();
  const store = new Store(f.stateDir);
  try { assert.equal(store.get(f.owner.id, key), null); }
  finally { store.close(); }
});

contract('revocation during an awaited history read withholds the page', async t => {
  const barrier = gate();
  const adapter = demoAdapter();
  const read = adapter.read;
  adapter.read = async (...args) => { const page = await read(...args); await barrier.hold(); return page; };
  const f = await fixture(t, adapter);
  const inFlight = f.request(`${welcome}/history`);
  try { await barrier.entered; assert.ok(f.devices.revoke(f.owner.id)); }
  finally { barrier.release(); }
  const reply = problem(await inFlight, 401, 'unauthorized');
  assert.deepEqual(Object.keys(reply.data), ['error']);
});

contract('revocation after native dispatch withholds the result and preserves the receipt', async t => {
  const barrier = gate();
  const sessionId = 'fixture-created-during-revocation';
  let calls = 0;
  const adapter = demoAdapter();
  adapter.create = async () => { calls++; await barrier.hold(); return { sessionId }; };
  const f = await fixture(t, adapter);
  const key = newKey();
  const original = f.post(sessions, {}, key);
  try { await barrier.entered; assert.ok(f.devices.revoke(f.owner.id)); }
  finally { barrier.release(); }
  const reply = problem(await original, 401, 'unauthorized');
  assert.doesNotMatch(JSON.stringify(reply.data), new RegExp(sessionId));
  await f.close();
  const store = new Store(f.stateDir); // Only the owner of this fresh registry can inspect a revoked grant's receipt.
  try { assert.deepEqual(store.get(f.owner.id, key), { state: 'done', result: { sessionId } }); }
  finally { store.close(); }
  assert.equal(calls, 1);
});

contract('revocation closes an already-open idle SSE and releases its native subscription', async t => {
  const disposed = Promise.withResolvers();
  const adapter = demoAdapter();
  const follow = adapter.follow;
  adapter.follow = (...args) => { const off = follow(...args); return () => { off(); disposed.resolve(); }; };
  const f = await fixture(t, adapter, 50);
  const watch = await f.watch(`${welcome}/events`);
  assert.equal((await page(watch)).next, 1);
  assert.ok(f.devices.revoke(f.owner.id));
  const remaining = [];
  for await (const frame of watch.frames) remaining.push(frame);
  assert.deepEqual(remaining.map(frame => [frame.event, frame.data.code]), [['error', 'stream_closed']]);
  await disposed.promise;
  problem(await f.request(`${welcome}/events?after=1`), 401, 'unauthorized');
});

contract('SSE subscription limits reserve four per device and 32 total, then return each closed slot', async t => {
  const adapter = demoAdapter();
  let open = 0;
  const follow = adapter.follow;
  adapter.follow = (...args) => { const off = follow(...args); open++; return () => { off(); open--; }; };
  const f = await fixture(t, adapter);
  const path = `${welcome}/events`, watches = [];
  const grants = Array.from({ length: 9 }, () => f.issue('read'));
  async function watch(grant) {
    const stream = await f.watch(path, grant);
    await page(stream);
    watches.push(stream);
  }
  for (const grant of grants.slice(0, 8)) {
    for (let slot = 0; slot < 4; slot++) await watch(grant);
    if (grant === grants[0]) problem(await f.request(path, { grant }), 429, 'stream_limit');
  }
  assert.equal(open, 32);
  problem(await f.request(path, { grant: grants[8] }), 429, 'stream_limit');
  watches.pop().close();
  await t.waitFor(() => assert.equal(open, 31));
  await watch(grants[8]);
  assert.equal(open, 32);
  for (const stream of watches) stream.close();
  await t.waitFor(() => assert.equal(open, 0));
});

contract('disconnected clients retain their native read slots until the corresponding calls settle', async t => {
  let calls = 0, cancellations = 0;
  const release = Promise.withResolvers();
  const adapter = demoAdapter();
  const catalog = [{ id: 'demo', name: 'Fixture workspace' }];
  adapter.listWorkspaces = async signal => {
    if (++calls <= 32) {
      signal.addEventListener('abort', () => { cancellations++; }, { once: true });
      await release.promise; // Simulate a native read that cannot stop immediately.
    }
    return catalog;
  };
  const f = await fixture(t, adapter);
  const path = '/v1/workspaces';
  const clients = Array.from({ length: 32 }, () => {
    const client = f.open(path);
    client.req.end();
    return client;
  });
  try {
    await t.waitFor(() => assert.equal(calls, 32));
    const disconnected = clients.map(({ response }) => assert.rejects(response, { code: 'ECONNRESET' }));
    for (const { req } of clients) req.destroy();
    await Promise.all(disconnected);
    await t.waitFor(() => assert.equal(cancellations, 32));
    problem(await f.request(path), 503, 'busy');
    assert.equal(calls, 32);
  } finally { release.resolve(); }
  await t.waitFor(async () => assert.deepEqual(ok(await f.request(path)), { items: catalog }));
  assert.equal(calls, 33);
});

contract('HMR returns from close within its 2 s grace but retains the state lease until native settlement', async t => {
  const barrier = gate();
  const adapter = demoAdapter();
  adapter.interrupt = () => barrier.hold();
  const f = await fixture(t, adapter);
  const key = newKey();
  // The first HTTP response can be lost during close; the reservation is durable.
  const original = f.post(`${welcome}/interrupt`, {}, key);
  original.catch(() => {});
  await barrier.entered;
  const leftSocket = assert.rejects(original, { code: 'ECONNRESET' });
  // In this test file tests run sequentially. Synchronize named ESM timer bindings
  // so 2000 ms is an exact virtual deadline even on a heavily loaded runner.
  t.mock.timers.enable({ apis: ['setTimeout'] });
  syncBuiltinESMExports();
  try {
    let closed = false;
    const closing = f.close().then(() => { closed = true; });
    await leftSocket;
    await nextTurn();
    t.mock.timers.tick(2000);
    await nextTurn();
    assert.ok(closed, 'close grace exceeded 2000 ms with an unsettled native call');
    await closing;
    await assert.rejects(f.start(), /active Host/);
  } finally {
    t.mock.timers.reset(); syncBuiltinESMExports();
    barrier.release();
  }
  // Closing generation releases the SQLite lease *after* saving the native result.
  await t.waitFor(() => f.start(), { interval: 10, timeout: 1500 });
  assert.deepEqual(ok(await f.request(`${operations}/${key}`)), accepted);
});
