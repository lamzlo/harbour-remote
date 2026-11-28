import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { applyDesktopHost } from '../src/desktop-host.mjs';

const ROUTE = '/api/harbour-desktop';
const KEY = 'harbour-remote/desktop-device';
const ORIGIN = 'https://one.fixture.ts.net:10443';
const OTHER = 'https://two.fixture.ts.net';
const INVITE = 'hdi1_' + 'i'.repeat(43);
const TOKEN = 'hbd1_' + 't'.repeat(43);
const NEXT_TOKEN = 'hbd1_' + 'n'.repeat(43);
const SESSION = '/v1/workspaces/ws%3Aone/sessions/session%40one';
const COMMAND = 'fixture-command-key';
const device = { id: 'd_abcdefghijklmnop', label: 'Windows', scope: 'control', workspaces: ['ws:one'], expiresAt: Date.now() + 600_000 };
const expectedStatus = (origin = ORIGIN) => ({ paired: true, origin, expiresAt: device.expiresAt, device });
const link = (origin = ORIGIN) => `${origin}/harbour/#desktop=${INVITE}`;
const grant = (origin = ORIGIN, token = TOKEN) => ({ kind: 'grant', payload: { origin, token, device } });
const pair = (origin = ORIGIN) => ({ action: 'pair', link: link(origin) });
const read = (path = '/v1/workspaces') => ({ action: 'request', method: 'GET', path });
const write = (path = `${SESSION}/messages`, body = { text: 'Human message' }) => ({ action: 'request', method: 'POST', path, key: COMMAND, body });
const status = { action: 'status' };
const disconnect = { action: 'disconnect' };

function fixture(t, { record, fetcher, ...opts } = {}) {
  let installed, cleanup;
  const calls = [];
  const state = { record: structuredClone(record) };
  const ctx = {
    effect(register) { cleanup = register(); },
    connection: { fetch: { register(route) {
      assert.ok(!installed);
      installed = route;
      return async () => { installed = undefined; };
    } } },
    credentials: {
      async readRecord(key) { assert.equal(key, KEY); return structuredClone(state.record); },
      async modifyRecord(key, mutate) {
        assert.equal(key, KEY);
        if (state.failWrite) throw new Error('sensitive storage diagnostic');
        state.record = await mutate(structuredClone(state.record)) ?? state.record;
        return state.record;
      },
      async deleteRecord(key) {
        assert.equal(key, KEY);
        if (state.failDelete) throw new Error('sensitive storage diagnostic');
        state.record = undefined;
      },
    },
  };
  applyDesktopHost(ctx, { ...opts, async fetcher(url, init) {
    calls.push([url, init]);
    assert.equal(init.redirect, 'error');
    assert.equal(init.credentials, 'omit');
    assert.equal(init.referrerPolicy, 'no-referrer');
    assert.equal(init.headers.get('X-Harbour-Desktop'), '1');
    for (const name of ['Cookie', 'Origin', 'Sec-Fetch-Site', 'Host', 'X-Extra']) assert.equal(init.headers.has(name), false);
    assert.ok(fetcher, 'The bridge must not contact upstream for this action.');
    return fetcher(url, init);
  } });
  const close = async () => {
    if (!cleanup) return;
    const dispose = cleanup;
    cleanup = undefined;
    await dispose();
  };
  t.after(close);
  return {
    calls, close, state, get installed() { return installed; },
    local(value, { path = ROUTE, headers, signal, body = JSON.stringify(value) } = {}) {
      return installed.fetch(new Request(`dsh-app://app${path}`, {
        method: 'POST', body, headers: { 'X-Harbour-Desktop': '1', 'Content-Type': 'application/json', ...headers },
        duplex: 'half', signal,
      }));
    },
  };
}

async function error(response, status, code) {
  assert.equal(response.status, status);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.equal((await response.json()).error.code, code);
}

function liveEventStream() {
  let controller;
  let canceled = false;
  return {
    response: new Response(new ReadableStream({
      start(value) { controller = value; },
      cancel() { canceled = true; },
    }), { headers: { 'Content-Type': 'text/event-stream; charset=utf-8', 'Set-Cookie': 'must=stay-upstream' } }),
    push: text => controller.enqueue(Buffer.from(text)),
    get canceled() { return canceled; },
  };
}

test('owns the Connection exact POST route and requires a marker and JSON', async t => {
  const bridge = fixture(t);
  const { path, methods, requestBody } = bridge.installed;
  assert.deepEqual({ path, methods, requestBody }, { path: ROUTE, methods: ['POST'], requestBody: 'streaming' });
  for (const path of [`${ROUTE}/`, `${ROUTE}?test=1`, `${ROUTE}?`, `${ROUTE}#`]) {
    await error(await bridge.local(status, { path }), 403, 'forbidden');
  }
  await error(await bridge.local(status, { headers: { 'X-Harbour-Desktop': '1, 1' } }), 403, 'forbidden');
  await error(await bridge.local(status, { headers: { 'X-Harbour-Desktop': '0' } }), 403, 'forbidden');
  await error(await bridge.local(status, { headers: { 'Content-Type': 'text/plain' } }), 415, 'content_type');
  await error(await bridge.local(status, { body: '{' }), 400, 'invalid_request');
  await error(await bridge.local([]), 400, 'invalid_request');
  await error(await bridge.local({ ...status, origin: ORIGIN }), 400, 'invalid_request');
  assert.deepEqual(await (await bridge.local(status)).json(), { paired: false });
  await error(await bridge.local(read()), 401, 'not_paired');
  assert.equal(bridge.calls.length, 0);
  await bridge.close();
  assert.equal(bridge.installed, undefined);
});

test('rejects malformed, browser, and normalized-away parts of invitation URLs before any network activity', async t => {
  const bridge = fixture(t, { record: grant() });
  const fragments = `/harbour/#desktop=${INVITE}`;
  for (const bad of [
    null, '', `${ORIGIN.replace('https:', 'http:')}${fragments}`, `${link()}&again=1`, `${link()}#second`,
    `${ORIGIN}/harbour/#invite=hbi1_${'i'.repeat(43)}`, `${ORIGIN}/harbour/#desktop=hbi1_${'i'.repeat(43)}`,
    `${ORIGIN}/harbour/#desktop=${INVITE.slice(1)}`, `${ORIGIN}/harbour#desktop=${INVITE}`,
    `${ORIGIN}/harbour/?#desktop=${INVITE}`, `${ORIGIN}/harbour/?x=1#desktop=${INVITE}`,
    `${ORIGIN}/ignored/../harbour/#desktop=${INVITE}`, `${ORIGIN}/%68arbour/#desktop=${INVITE}`,
    `https://user:pass@one.fixture.ts.net${fragments}`, `https://@one.fixture.ts.net${fragments}`,
    `https://one.fixture.ts.net\\${fragments}`, `https://one.fixture.ts.net:65536${fragments}`,
    `https://one%2efixture.ts.net${fragments}`, ` ${link()}`, `${link()}\n`,
  ]) await error(await bridge.local({ action: 'pair', link: bad }), 400, 'invalid_invite');
  assert.equal(bridge.calls.length, 0);
  assert.deepEqual(bridge.state.record, grant());
});

test('pairs over HTTPS using a Host proof and only exposes validated device metadata', async t => {
  const bridge = fixture(t, { fetcher(url, init) {
    assert.equal(url, `${ORIGIN}/harbour/v1/desktop-invite`);
    assert.equal(init.method, 'POST');
    assert.equal(init.headers.has('Authorization'), false);
    assert.equal(init.headers.get('Content-Type'), 'application/json');
    const { invite, proof, ...extra } = JSON.parse(init.body);
    assert.equal(invite, INVITE);
    assert.match(proof, /^[A-Za-z0-9_-]{43}$/);
    assert.deepEqual(extra, {});
    return Response.json({ token: TOKEN, proof, device: { ...device, accidental: TOKEN } }, { headers: { 'Set-Cookie': 'bad=token' } });
  } });
  const paired = await bridge.local(pair(), { headers: { Cookie: 'owner=fixture', 'X-Extra': 'do not forward' } });
  assert.equal(paired.status, 200);
  assert.equal(paired.headers.has('Set-Cookie'), false);
  assert.deepEqual(await paired.json(), expectedStatus());
  assert.deepEqual(bridge.state.record, grant());
  assert.deepEqual(await (await bridge.local(status)).json(), expectedStatus());
  bridge.state.record.payload.device.expiresAt = 1;
  assert.deepEqual(await (await bridge.local(status)).json(), { paired: false });
  await error(await bridge.local(read()), 401, 'not_paired');
  assert.equal(bridge.calls.length, 1);
});

test('failed pairing preserves existing credentials and retries use the same private proof', async t => {
  const proofs = [];
  const bridge = fixture(t, { record: grant(), fetcher(url, init) {
    if (url === `${ORIGIN}/harbour/v1/desktop-logout`) {
      assert.equal(init.headers.get('Authorization'), `Bearer ${TOKEN}`);
      return Response.json({ revoked: true });
    }
    assert.equal(url, `${OTHER}/harbour/v1/desktop-invite`);
    proofs.push(JSON.parse(init.body).proof);
    if (proofs.length === 1) throw new Error(`private URL ${url}`);
    if (proofs.length === 2) return new Response(null, { status: 307, headers: { Location: 'https://redirect.fixture/' } });
    if (proofs.length === 3) return Response.json({ token: NEXT_TOKEN, device: { ...device, expiresAt: 'invalid' } });
    if (proofs.length === 4) return Response.json({ error: { code: 'invite_unavailable' } }, { status: 410 });
    return Response.json({ token: NEXT_TOKEN, device });
  } });
  for (const [http, code] of [[502, 'upstream_unavailable'], [502, 'upstream_unavailable'], [502, 'upstream_unavailable'], [410, 'invite_unavailable']]) {
    await error(await bridge.local(pair(OTHER)), http, code);
    assert.deepEqual(bridge.state.record, grant());
  }
  bridge.state.failWrite = true;
  await error(await bridge.local(pair(OTHER)), 503, 'credential_unavailable');
  assert.deepEqual(bridge.state.record, grant());
  bridge.state.failWrite = false;
  assert.deepEqual(await (await bridge.local(pair(OTHER))).json(), expectedStatus(OTHER));
  assert.deepEqual(bridge.state.record, grant(OTHER, NEXT_TOKEN));
  assert.equal(new Set(proofs).size, 1);
  assert.equal(bridge.calls.length, 7);
});

test('only forwards allowlisted Harbour routes, methods, query fields, bodies and keys', async t => {
  const bridge = fixture(t, { record: grant(), fetcher(url, init) {
    assert.ok(url.startsWith(`${ORIGIN}/harbour/v1/`));
    assert.equal(init.headers.get('Authorization'), `Bearer ${TOKEN}`);
    if (init.method === 'POST') {
      assert.deepEqual(JSON.parse(init.body), url.endsWith('/messages') ? { text: 'Human message' } : {});
      assert.equal(init.headers.get('Idempotency-Key'), COMMAND);
      assert.equal(init.headers.get('Content-Type'), 'application/json');
      return Response.json({ state: 'pending' }, { status: 202, headers: { 'X-Extra': 'drop', 'Set-Cookie': 'drop=also' } });
    }
    assert.equal(init.body, undefined);
    assert.equal(init.headers.has('Idempotency-Key'), false);
    return Response.json({ items: [] });
  } });
  for (const path of ['/v1/me', '/v1/workspaces', '/v1/workspaces/ws:one/sessions', `${SESSION}/position`,
    `${SESSION}/history?limit=60&after=12`, '/v1/operations?limit=20', `/v1/operations/${COMMAND}`]) {
    assert.deepEqual(await (await bridge.local(read(path))).json(), { items: [] });
  }
  assert.equal(bridge.calls[2][0], `${ORIGIN}/harbour/v1/workspaces/ws%3Aone/sessions`);
  const result = await bridge.local(write(), { headers: { Authorization: 'Bearer browser input', 'Idempotency-Key': 'wrong-key', Cookie: 'owner=fixture' } });
  assert.equal(result.status, 202);
  assert.equal(result.headers.has('Set-Cookie'), false);
  assert.equal(result.headers.has('X-Extra'), false);
  assert.deepEqual(await result.json(), { state: 'pending' });
  for (const path of ['/v1/workspaces/ws%3Aone/sessions', `${SESSION}/interrupt`]) {
    assert.equal((await bridge.local(write(path, {}))).status, 202);
    assert.equal(bridge.calls.at(-1)[0], `${ORIGIN}/harbour${path}`);
  }
  const count = bridge.calls.length;
  for (const path of [
    'https://other.fixture/v1/workspaces', '//other.fixture/v1/workspaces', '/harbour/v1/workspaces', '/v1/workspaces#fragment',
    '/v1/workspaces/', '/v1/workspaces?', '/v1/workspaces?url=https://other.fixture', '/v1/workspaces/../workspaces',
    '/v1/workspaces/%2e%2e/sessions', '/v1/workspaces/ws%2fsneaky/sessions', '/v1/workspaces/ws%5c/sessions',
    '/v1/workspaces/w%252f/sessions', '/v1/workspaces/one\\two/sessions', '/v1/workspaces/ws/artifacts',
    '/v1/desktop-invite', '/v1/desktop-logout', '/v1/operations/short', `${SESSION}/events?limit=10`,
    `${SESSION}/history?after=1&after=2`, `${SESSION}/history?after=9007199254740992`, `${SESSION}/history?after=-1`,
    `${SESSION}/history?limit=101`, `${SESSION}/history?limit=01`, `${SESSION}/history?after=1&%6cimit=2`,
    `${SESSION}/history?after=1#`, `${SESSION}/messages`, `${SESSION}/events/`,
  ]) await error(await bridge.local(read(path)), 400, 'invalid_request');
  for (const data of [
    { ...read(), method: 'HEAD' }, { ...read(), method: 'get' }, { ...read(), body: {} }, { ...read(), key: COMMAND },
    { ...read(), headers: { Origin: 'ignored' } }, write('/v1/me'), write(`${SESSION}/messages`, { text: ' ', extra: true }),
    write(`${SESSION}/interrupt`, { mode: 'force' }), write(`${SESSION}/messages`, { text: { command: 'test' } }),
  ]) await error(await bridge.local(data), 400, 'invalid_request');
  await error(await bridge.local({ ...write(), key: 'wrong\r\n' }), 400, 'invalid_key');
  await error(await bridge.local(write(`${SESSION}/messages`, { text: 'é'.repeat(4097) })), 413, 'too_large');
  assert.equal(bridge.calls.length, count);
});

test('handles JSON errors and blocks unexpected response types, redirects and credential reflection', async t => {
  const replies = [
    Response.json({ error: { code: 'unauthorized' } }, { status: 401 }),
    new Response('web page', { headers: { 'Content-Type': 'text/html' } }),
    new Response(null, { status: 302, headers: { Location: 'https://do-not-fetch.fixture/' } }),
    Response.json({ token: TOKEN }),
    new Response('{}', { headers: { 'Content-Type': 'application/json', 'Content-Length': '999999999' } }),
    new Response('[]', { headers: { 'Content-Type': 'application/json' } }),
  ];
  const bridge = fixture(t, { record: grant(), fetcher() { return replies.shift(); } });
  await error(await bridge.local(read()), 401, 'unauthorized');
  while (replies.length) await error(await bridge.local(read()), 502, 'upstream_unavailable');
  assert.equal(bridge.calls.length, 6);
  assert.deepEqual(bridge.state.record, grant());
});

test('deletes the local grant and confirms or reports best-effort remote revocation', async t => {
  let failRevoke = false;
  const bridge = fixture(t, { record: grant(), fetcher(url, init) {
    assert.equal(url, `${ORIGIN}/harbour/v1/desktop-logout`);
    assert.equal(init.method, 'POST');
    assert.equal(init.headers.get('Authorization'), `Bearer ${TOKEN}`);
    assert.equal(init.body, '{}');
    if (failRevoke) throw new Error('offline');
    return Response.json({ revoked: true });
  } });
  bridge.state.failDelete = true;
  await error(await bridge.local(disconnect), 503, 'credential_unavailable');
  assert.deepEqual(bridge.state.record, grant());
  assert.equal(bridge.calls.length, 0);
  bridge.state.failDelete = false;
  assert.deepEqual(await (await bridge.local(disconnect)).json(), { paired: false, revoked: true });
  assert.equal(bridge.state.record, undefined);
  assert.deepEqual(await (await bridge.local(disconnect)).json(), { paired: false, revoked: false });
  assert.equal(bridge.calls.length, 1);
  failRevoke = true;
  bridge.state.record = grant();
  assert.deepEqual(await (await bridge.local(disconnect)).json(), { paired: false, revoked: false });
  assert.equal(bridge.state.record, undefined);
});

test('bounds incoming uploads, slow upstream responses, and concurrent pending requests', async t => {
  let responseBody;
  const bridge = fixture(t, { record: grant(), inputMs: 40, exchangeMs: 40, maxActive: 1,
    fetcher(url, init) {
      responseBody = new ReadableStream({});
      assert.equal(init.signal.aborted, false);
      return new Response(responseBody, { headers: { 'Content-Type': 'application/json' } });
    },
  });
  const blocked = bridge.local(status, { body: new ReadableStream({}) });
  await error(await bridge.local(status), 429, 'busy');
  await error(await blocked, 408, 'request_timeout');
  await error(await bridge.local(status, { body: new ReadableStream({ start(c) { c.enqueue(new Uint8Array(100_000)); c.close(); } }) }), 413, 'too_large');
  await error(await bridge.local(read()), 504, 'upstream_timeout');
  assert.equal(responseBody.locked, false);
  assert.equal(bridge.calls[0][1].signal.aborted, true);
  assert.deepEqual(await (await bridge.local(status)).json(), expectedStatus());
});

test('passes SSE incrementally past the JSON deadline, caps active streams, and releases on abort', async t => {
  const feeds = [];
  const bridge = fixture(t, { record: grant(), maxStreams: 1, exchangeMs: 50, streamMs: 1000, fetcher(url, init) {
    assert.equal(url, `${ORIGIN}/harbour${SESSION}/events?after=12`);
    assert.match(init.headers.get('Accept'), /text\/event-stream/);
    const feed = liveEventStream();
    feeds.push(feed);
    return feed.response;
  } });
  const client = new AbortController();
  const request = read(`${SESSION}/events?after=12`);
  const response = await bridge.local(request, { signal: client.signal });
  assert.equal(response.headers.get('content-type'), 'text/event-stream; charset=utf-8');
  assert.equal(response.headers.has('Set-Cookie'), false);
  const reader = response.body.getReader();
  const sample = 'event: page\nid: 13\ndata: {"next":13}\n\n';
  const pending = reader.read();
  feeds[0].push(sample);
  assert.equal(Buffer.from((await pending).value).toString(), sample);
  await delay(75);
  assert.equal(bridge.calls[0][1].signal.aborted, false);
  await error(await bridge.local(request), 429, 'busy');
  client.abort();
  assert.deepEqual(await reader.read(), { value: undefined, done: true });
  assert.equal(feeds[0].canceled, true);
  const replacement = await bridge.local(request);
  assert.equal(replacement.status, 200);
  await bridge.close();
  assert.equal(await replacement.text(), '');
  assert.equal(feeds[1].canceled, true);
});

test('enforces independent SSE lifetime and byte limits and closes on a reflected bearer', async t => {
  const feeds = [];
  const bridge = fixture(t, { record: grant(), exchangeMs: 500, streamMs: 70, streamBytes: 64, fetcher() {
    const feed = liveEventStream();
    feeds.push(feed);
    return feed.response;
  } });
  const request = read(`${SESSION}/events`);
  const idle = await bridge.local(request);
  assert.equal(await idle.text(), '');
  assert.equal(feeds[0].canceled, true);
  const oversized = await bridge.local(request);
  feeds[1].push('a'.repeat(65));
  assert.equal(await oversized.text(), '');
  assert.equal(feeds[1].canceled, true);
  const reflected = await bridge.local(request);
  feeds[2].push(TOKEN.slice(0, 20));
  feeds[2].push(TOKEN.slice(20));
  assert.equal(await reflected.text(), '');
  assert.equal(feeds[2].canceled, true);
});

test('Google sign-in uses a Host-only proof, polls by flow ID, and stores the grant', async t => {
  const id = '-'.repeat(43);
  const url = `${ORIGIN}/harbour/google/continue/${id}`;
  const finish = { action: 'google_finish', id };
  let proof, finishes = 0;
  const bridge = fixture(t, { async fetcher(target, init) {
    assert.equal(init.headers.has('Authorization'), false);
    const body = JSON.parse(init.body);
    assert.deepEqual(Object.keys(body), ['proof']);
    if (target === `${ORIGIN}/harbour/google/start`) {
      proof = body.proof;
      assert.match(proof, /^[A-Za-z0-9_-]{43}$/);
      return Response.json({ url, proof });
    }
    assert.equal(target, `${ORIGIN}/harbour/google/finish`);
    assert.equal(body.proof, proof);
    if (++finishes === 1) return Response.json({ status: 'pending', proof }, { status: 202 });
    return Response.json({ token: TOKEN, device });
  } });
  await error(await bridge.local(finish), 410, 'google_expired');
  assert.equal(bridge.calls.length, 0);
  const started = await bridge.local({ action: 'google_start', origin: `${ORIGIN}/` });
  assert.equal(started.status, 200);
  assert.deepEqual(await started.json(), { url, code: createHash('sha256').update(proof).digest('hex').slice(0, 8) });
  const pending = await bridge.local(finish);
  assert.equal(pending.status, 202);
  assert.deepEqual(await pending.json(), { status: 'pending' });
  assert.equal(bridge.state.record, undefined);
  assert.deepEqual(await (await bridge.local(finish)).json(), expectedStatus());
  assert.deepEqual(bridge.state.record, grant());
  await error(await bridge.local(finish), 410, 'google_expired');
});

test('Google sign-in rejects invalid origins, unsafe continuations, and redirected responses', async t => {
  const id = 'x'.repeat(43);
  const path = `/harbour/google/continue/${id}`;
  let upstream;
  const bridge = fixture(t, { fetcher: () => upstream });
  const start = { action: 'google_start', origin: ORIGIN };
  for (const origin of [`${ORIGIN}/foo`, `${ORIGIN}?`, 'http://fixture.test', 'https://person@fixture.test']) {
    await error(await bridge.local({ ...start, origin }), 400, 'invalid_origin');
  }
  assert.equal(bridge.calls.length, 0);
  for (const url of [`${OTHER}${path}`, `${ORIGIN}${path}?`, `${ORIGIN}${path}#`, `${ORIGIN}${path}\n`, `${ORIGIN}/other/${id}`, path]) {
    upstream = Response.json({ url });
    await error(await bridge.local(start), 502, 'upstream_unavailable');
  }
  upstream = Response.redirect(`${OTHER}${path}`);
  await error(await bridge.local(start), 502, 'upstream_unavailable');
  upstream = Response.json({ url: `${ORIGIN}${path}` });
  assert.equal((await bridge.local(start)).status, 200);
  const finish = { action: 'google_finish', id };
  assert.equal((await bridge.local({ ...finish, action: 'google_cancel' })).status, 200);
  await error(await bridge.local(finish), 410, 'google_expired');
  upstream = Response.json({ error: 'not_found' }, { status: 404 });
  await error(await bridge.local(start), 404, 'google_disabled');
});
