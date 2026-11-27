import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdir, realpath } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { createServer } from 'node:net';
import { basename, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { Devices } from '../../src/devices.mjs';
import { applyDesktopHost } from '../../src/desktop-host.mjs';
import * as harbour from '../../src/plugin.mjs';

const root = await realpath(process.env.HARBOUR_FIXTURE_ROOT);
const dshHome = process.env.DSH_HOME;
assert.ok(basename(root).startsWith('harbour-native-e2e-'));
assert.equal(dshHome, join(root, 'dsh'));
assert.equal(process.cwd(), join(root, 'project'));
await mkdir(dshHome);
const stateDir = join(root, 'harbour');
const requireDSH = createRequire(join(process.env.DSH_INSTALL_DIR, 'package.json'));
assert.equal(requireDSH('./package.json').version, '0.2.2-rc.5');
// Reject accidental remote fetches in this isolated worker, including redirects.
const nativeFetch = globalThis.fetch;
const allowedOrigins = new Set();
globalThis.fetch = (resource, init) => {
  const url = new URL(resource instanceof Request ? resource.url : resource);
  assert.ok(allowedOrigins.has(url.origin), 'Only a Harbour loopback listener owned by this test can receive fetches.');
  return nativeFetch(resource, { ...init, redirect: 'error' });
};
const installed = name => import(pathToFileURL(requireDSH.resolve('@deepseek-ai/' + name)).href);
const { Context } = await installed('cordis');
const { LlmAdapter } = await installed('dsh-llm');
const provider = 'fixture-provider';
const prompt = 'Show the integration response.';
const reply = 'Deterministic native integration response.';
const interruptPrompt = 'Hold the integration response.';
const openedSlowCall = Promise.withResolvers();
const modelCalls = [];

// The only artificial service boundary is the model's transport. DSH itself builds
// the request, drives the turn, persists its events and propagates cancellation.
class OfflineModel extends LlmAdapter {
  async *stream(options) {
    const lastUser = options.messages.findLast(message => message.role === 'user' && message.source?.kind === 'user');
    const text = lastUser?.content.filter(part => part.type === 'text').map(part => part.text).join('');
    modelCalls.push(text);
    if (text === interruptPrompt) {
      openedSlowCall.resolve();
      // A working native cancel interrupts this wait. The deadline fails the fixture.
      await delay(8_000, undefined, { signal: options.signal });
      throw new Error('Native cancellation did not reach the model transport in time.');
    }
    assert.equal(text, prompt);
    yield { type: 'block-start', index: 0, blockType: 'text' };
    yield { type: 'text-delta', index: 0, text: reply };
    yield { type: 'block-end', index: 0, block: { type: 'text', text: reply } };
    yield { type: 'usage', usage: { inputTokens: 4, outputTokens: 3 } };
    yield { type: 'finish', reason: { kind: 'stop' } };
  }
}

async function mountHost() {
  const ctx = new Context();
  try {
    const modules = [
      ['dsh-llm'], ['dsh-session'], ['dsh-session-projection'], ['dsh-agent'],
      ['dsh-system-prompt', { includeHarnessIdentity: false, includeRuntimeContext: false, personaPrefix: 'Test agent.' }],
      ['dsh-tools'], ['dsh-tool-executor-native'], ['dsh-agent-loop', { agents: [] }],
      ['dsh-agent-default-model', { provider, model: 'offline-model' }],
      ['dsh-session-persistence-jsonl', { root: join(dshHome, 'sessions'), compression: 'none' }],
      ['dsh-session-query-sqlite', { path: ':memory:', openAt: 'never' }],
      ['dsh-storage'], ['dsh-storage-json', { root: join(dshHome, 'kv') }],
      ['dsh-storage-domain', { backend: 'json' }], ['dsh-workspace'],
      ['dsh-fs-local'], ['dsh-attachment-local', { dshHome }], ['dsh-commands'],
      ['dsh-typert-registry'], ['dsh-api-remote-access'], ['dsh-api-gateway'],
      ['dsh-credentials-local', { dshHome, watch: false }],
      ['dsh-host-webserver', { host: '127.0.0.1', port: 0 }], ['dsh-client-connection'],
      ['dsh-client-file-upload'], ['dsh-api-session-controller'],
    ];
    for (const [name, config = {}] of modules) {
      const module = await installed(name);
      const plugin = module.default ?? module;
      const missing = (plugin.inject ?? []).filter(key => !ctx.get(key));
      assert.deepEqual(missing, [], 'Missing dependencies of ' + name);
      await ctx.plugin(plugin, config);
    }
    await ctx.plugin({ name: 'fixture-offline-model', inject: ['llm'], apply(pluginCtx) {
      pluginCtx.llm.registerAdapter([provider], new OfflineModel());
    } });
    assert.deepEqual(ctx.llm.listProviders().map(row => row.id), [provider]);
    for (const key of harbour.inject) assert.ok(ctx.get(key), 'Missing native service: ' + key);
    // The extension's config requires a nonzero port. Reserve an ephemeral port for
    // discovery, release it, then exercise the actual configured plugin entry point.
    const probe = createServer();
    probe.listen(0, '127.0.0.1');
    await once(probe, 'listening');
    const port = probe.address().port;
    await new Promise((resolve, reject) => probe.close(error => error ? reject(error) : resolve()));
    const web = ctx.webServer.getOrigin();
    const edge = new URL(web);
    edge.protocol = 'https:';
    ctx.provide('webApp', { getAdvertisedUrl: () => edge.href });
    await ctx.plugin(harbour, { stateDir, port });
    const base = `http://127.0.0.1:${port}`;
    allowedOrigins.add(base);
    allowedOrigins.add(web);
    return { ctx, base, web, edge: edge.origin };
  } catch (error) {
    await ctx.fiber.dispose();
    throw error;
  }
}

function ownerCookie(ctx, origin) {
  const url = new URL(ctx.connection.authenticatedUrl(origin + '/'));
  let cookie;
  assert.equal(ctx.connection.authorizeIndex({ method: 'GET', url: url.pathname + url.search, headers: { host: url.host } }, {
    writeHead(_status, headers) { cookie = String(headers['Set-Cookie'] ?? headers['set-cookie']).split(';')[0]; },
    end() {},
  }), false);
  assert.ok(cookie?.includes('='));
  return cookie;
}

async function mountDesktop(web, edge) {
  const ctx = new Context();
  try {
    const desktopHome = join(root, 'desktop');
    await mkdir(desktopHome);
    const mods = [
      ['dsh-credentials-local', { dshHome: desktopHome, watch: false }],
      ['dsh-host-webserver', { host: '127.0.0.1', port: 0 }],
      ['dsh-client-connection', {}],
    ];
    for (const [name, config] of mods) {
      const module = await installed(name);
      await ctx.plugin(module.default ?? module, config);
    }
    await ctx.plugin({ name: 'fixture-desktop', inject: ['connection', 'credentials'], apply(pluginCtx) {
      applyDesktopHost(pluginCtx, { fetcher(url, init) {
        const target = new URL(url);
        assert.equal(target.origin, edge);
        assert.ok(target.pathname.startsWith('/harbour/v1/'));
        assert.equal(init.headers.get('X-Harbour-Desktop'), '1');
        assert.equal(init.headers.get('Cookie'), null);
        assert.equal(init.redirect, 'error');
        return fetch(web + target.pathname + target.search, init);
      } });
    } });
    const origin = ctx.webServer.getOrigin();
    allowedOrigins.add(origin);
    const cookie = ownerCookie(ctx, origin);
    function call(body, { signal, authenticated = true } = {}) {
      return fetch(origin + '/api/harbour-desktop', {
        method: 'POST', body: JSON.stringify(body),
        headers: { 'Content-Type': 'application/json', 'X-Harbour-Desktop': '1', ...(authenticated && { Cookie: cookie }) },
        signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(12_000)]) : AbortSignal.timeout(6_000),
      });
    }
    return { ctx, call };
  } catch (error) {
    await ctx.fiber.dispose();
    throw error;
  }
}

async function json(base, token, path, options = {}) {
  const response = await fetch(base + path, {
    ...options, redirect: 'error', signal: AbortSignal.timeout(6_000),
    headers: { authorization: `Bearer ${token}`, ...options.headers },
  });
  const payload = await response.json();
  return { status: response.status, payload };
}

async function get(base, token, path) {
  const { status, payload } = await json(base, token, path);
  assert.equal(status, 200, `GET ${path} returned ${JSON.stringify(payload)}`);
  return payload;
}

async function post(base, token, path, key, body = {}) {
  const { status, payload } = await json(base, token, path, {
    method: 'POST', headers: { 'content-type': 'application/json', 'idempotency-key': key }, body: JSON.stringify(body),
  });
  assert.ok(status === 200 || status === 202, `POST ${path} returned ${status} ${JSON.stringify(payload)}`);
  let receipt = payload;
  const deadline = Date.now() + 5_000;
  while (receipt.state === 'pending' && Date.now() < deadline) {
    await delay(25);
    receipt = await get(base, token, '/v1/operations/' + key);
  }
  assert.equal(receipt.state, 'done', `Operation ${key} ended ${JSON.stringify(receipt)}`);
  return receipt;
}

async function* ssePages(body) {
  const decoder = new TextDecoder();
  let pending = '';
  for await (const part of body) {
    pending += decoder.decode(part, { stream: true });
    for (let end; (end = pending.indexOf('\n\n')) >= 0; ) {
      const frame = pending.slice(0, end);
      pending = pending.slice(end + 2);
      if (frame.startsWith(':')) continue;
      assert.ok(frame.startsWith('event: page\n'), `Unexpected event ${frame.slice(0, 80)}`);
      const data = frame.split('\n').find(line => line.startsWith('data: '));
      yield JSON.parse(data.slice(6));
    }
  }
}

const createKey = 'create_native_00000001';
const sendKey = 'send_native_0000000001';
const stopKey = 'stop_native_0000000001';
let host = await mountHost();
try {
  const { ctx, base, web, edge } = host;
  const workspace = await ctx.workspaceRegistry.create(process.cwd(), 'Native integration');
  {
  const launch = new URL(ctx.connection.authenticatedUrl(web + '/'));
  const headers = { host: launch.host };
  let browserCookie;
  assert.equal(ctx.connection.authorizeIndex({ method: 'GET', url: launch.pathname + launch.search, headers }, {
    writeHead(_status, responseHeaders) { browserCookie = String(responseHeaders['Set-Cookie'] ?? responseHeaders['set-cookie']).split(';')[0]; },
    end() {},
  }), false);
  assert.ok(browserCookie?.includes('='));
  const adminPath = web + '/api/harbour-setup';
  const setupHeaders = { cookie: browserCookie, 'x-harbour-setup': '1' };
  let response = await fetch(adminPath);
  assert.equal(response.status, 401);
  response = await fetch(adminPath, { headers: setupHeaders });
  assert.deepEqual(await response.json(), { ready: false });
  const requestSetup = (body, origin = web) => fetch(adminPath, { method: 'POST',
    headers: { ...setupHeaders, origin, 'content-type': 'application/json' }, body: JSON.stringify(body) });
  assert.equal((await requestSetup({ action: 'enable' }, 'https://other.invalid')).status, 403);
  response = await requestSetup({ action: 'enable' });
  assert.equal(response.status, 200);
  assert.equal((await response.json()).workspaces[0].id, workspace.id);
  response = await requestSetup({ action: 'grant', workspace: workspace.id, scope: 'read', label: 'Fixture phone' });
  assert.equal(response.status, 200);
  const pairing = await response.json();
  assert.equal(pairing.devices.find(device => device.id === pairing.id).label, 'Fixture phone');
  const app = await fetch(web + '/harbour/');
  assert.equal(app.status, 200);
  assert.match(await app.text(), /src="\.\/app\.mjs"/);
  assert.equal((await fetch(web + '/harbour/app.mjs')).status, 200);
  assert.equal((await fetch(web + '/harbour/v1/me', { headers: setupHeaders })).status, 401);
  assert.deepEqual((await get(web, pairing.token, '/harbour/v1/workspaces')).items.map(w => w.id), [workspace.id]);
  response = await requestSetup({ action: 'revoke', id: pairing.id });
  assert.equal(response.status, 200);
  assert.equal((await json(web, pairing.token, '/harbour/v1/me')).status, 401);
  const invitationSpec = { action: 'invite', workspace: workspace.id, scope: 'read', label: 'Windows test' };
  assert.equal((await requestSetup(invitationSpec)).status, 403);
  response = await requestSetup(invitationSpec, edge);
  assert.equal(response.status, 200);
  const { invite } = await response.json();
  const cookieHeaders = { 'X-Harbour-Browser': '1', 'Sec-Fetch-Site': 'same-origin' };
  const proof = 'z'.repeat(43);
  const redeem = (value, origin = edge) => fetch(web + '/harbour/v1/invite', { method: 'POST',
    headers: { ...cookieHeaders, origin, 'content-type': 'application/json' },
    body: JSON.stringify({ invite, proof: value }) });
  assert.equal((await redeem(proof, web)).status, 403);
  response = await redeem(proof);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { ok: true });
  const received = response.headers.get('set-cookie');
  assert.match(received, /^__Secure-harbour-/);
  assert.match(received, /Path=\/harbour\/v1\/; Secure; HttpOnly; SameSite=Strict; Max-Age=/);
  const cookie = received.split(';')[0];
  assert.equal((await redeem(proof)).headers.get('set-cookie').split(';')[0], cookie);
  assert.equal((await redeem('x'.repeat(43))).status, 410);
  assert.equal((await fetch(web + '/harbour/v1/me', { headers: { cookie } })).status, 401);
  const browserHeaders = { ...cookieHeaders, cookie };
  assert.equal((await fetch(web + '/harbour/v1/me', { headers: { ...browserHeaders, origin: 'https://other.invalid' } })).status, 403);
  const profile = await (await fetch(web + '/harbour/v1/me', { headers: browserHeaders })).json();
  assert.equal(profile.device.scope, 'read');
  assert.deepEqual(profile.device.workspaces, [workspace.id]);
  assert.equal((await json(base, cookie.split('=')[1], '/v1/me')).status, 401);
  response = await fetch(web + '/harbour/v1/logout', { method: 'POST',
    headers: { ...browserHeaders, origin: edge, 'content-type': 'application/json' }, body: '{}' });
  assert.equal(response.status, 200);
  assert.match(response.headers.get('set-cookie'), /Max-Age=0/);
  assert.equal((await fetch(web + '/harbour/v1/me', { headers: browserHeaders })).status, 401);
  assert.equal((await redeem(proof)).status, 410);
  }
  const devices = new Devices(stateDir);
  let token;
  try { token = devices.issue({ label: 'Integration', scope: 'control', workspaces: [workspace.id] }).token; }
  finally { devices.close(); }
  const sessionsPath = `/v1/workspaces/${workspace.id}/sessions`;
  assert.deepEqual((await get(base, token, '/v1/workspaces')).items.map(row => row.id), [workspace.id]);
  assert.deepEqual((await get(base, token, sessionsPath)).items, []);
  const created = await post(base, token, sessionsPath, createKey);
  assert.deepEqual(await post(base, token, sessionsPath, createKey), created);
  const id = created.result.sessionId;
  assert.ok(workspace.sessionIds.includes(id));
  assert.deepEqual((await get(base, token, sessionsPath)).items.map(s => s.id), [id]);
  const agent = ctx.agents.get(id);
  assert.ok(agent?.session);
  const path = `${sessionsPath}/${id}`;
  const desktop = await mountDesktop(web, edge);
  try {
    const registry = new Devices(stateDir);
    let invitation;
    try { invitation = registry.issueInvite({ label: 'Fixture Desktop', scope: 'control', workspace: workspace.id, desktop: true }); }
    finally { registry.close(); }
    const { call } = desktop;
    const status = { action: 'status' };
    assert.equal((await call(status, { authenticated: false })).status, 401);
    assert.deepEqual(await (await call(status)).json(), { paired: false });
    const result = await call({ action: 'pair', link: `${edge}/harbour/#desktop=${invitation.invite}` });
    assert.equal(result.status, 200);
    const paired = await result.json();
    assert.equal(paired.paired, true);
    assert.equal(paired.device.scope, 'control');
    assert.deepEqual(paired.device.workspaces, [workspace.id]);
    assert.equal(Object.hasOwn(paired, 'token'), false);
    const saved = await desktop.ctx.credentials.readRecord('harbour-remote/desktop-device');
    assert.match(saved.payload.token, /^hbd1_/);
    assert.equal((await json(base, saved.payload.token, '/v1/me')).status, 401);
    assert.equal((await json(web, saved.payload.token, '/harbour/v1/me')).status, 401);
    const read = async path => {
      const response = await call({ action: 'request', method: 'GET', path });
      assert.equal(response.status, 200);
      return response.json();
    };
    assert.deepEqual((await read('/v1/workspaces')).items.map(w => w.id), [workspace.id]);
    assert.equal((await read(sessionsPath)).items[0].id, id);
    assert.deepEqual((await read(path + '/history')).items, []);
    const cancel = new AbortController();
    const stream = await call({ action: 'request', method: 'GET', path: path + '/events?after=0' }, { signal: cancel.signal });
    assert.equal(stream.status, 200);
    const pages = ssePages(stream.body);
    try {
      assert.deepEqual((await pages.next()).value.items, []);
      const command = { action: 'request', method: 'POST', path: sessionsPath, key: 'desktop_fixture_0001', body: {} };
      const receipt = await (await call(command)).json();
      assert.equal(receipt.state, 'done');
      assert.deepEqual(await read('/v1/operations/' + command.key), receipt);
    } finally {
      cancel.abort();
      await pages.return().catch(error => { if (error.name !== 'AbortError') throw error; });
    }
    assert.deepEqual(await (await call({ action: 'disconnect' })).json(), { paired: false, revoked: true });
    assert.equal(await desktop.ctx.credentials.readRecord('harbour-remote/desktop-device'), undefined);
  } finally {
    await desktop.ctx.fiber.dispose();
  }
  assert.deepEqual((await get(base, token, path + '/history')).items, []);
  const streaming = new AbortController();
  const response = await fetch(base + path + '/events', { headers: { authorization: `Bearer ${token}` },
    signal: AbortSignal.any([streaming.signal, AbortSignal.timeout(12_000)]), redirect: 'error' });
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type'), /text\/event-stream/);
  const pages = ssePages(response.body);
  try {
    const opening = await pages.next();
    assert.equal(opening.done, false);
    assert.deepEqual(opening.value.items, []);
    const sent = await post(base, token, path + '/messages', sendKey, { text: prompt });
    assert.equal(sent.result.accepted, true);
    assert.deepEqual(await post(base, token, path + '/messages', sendKey, { text: prompt }), sent);
    await agent.whenIdle();
    const nativeTurn = agent.session.snapshotEvents().findLast(event => event.type === 'turn/end');
    assert.ok(agent.session.snapshotEvents().some(event => event.type === 'assistant/message'),
      `DSH did not settle the offline reply: ${JSON.stringify({ turn: nativeTurn?.data, modelCalls })}`);
    const items = [];
    while (!items.some(row => row.text === reply)) {
      const next = await pages.next();
      assert.equal(next.done, false, 'SSE closed before the native assistant reply.');
      items.push(...next.value.items);
    }
    assert.deepEqual(items.map(({ kind, text }) => [kind, text]), [['user', prompt], ['assistant', reply]]);
  } finally {
    streaming.abort();
    await pages.return().catch(error => { if (error.name !== 'AbortError') throw error; });
  }

  await agent.whenIdle();
  const firstHistory = await get(base, token, path + '/history');
  assert.deepEqual(firstHistory.items.map(row => row.text), [prompt, reply]);
  const tail = await get(base, token, path + '/position');
  assert.equal(tail.next, firstHistory.next);
  assert.deepEqual(modelCalls, [prompt]);
  const events = agent.session.snapshotEvents();
  assert.equal(events.filter(event => event.type === 'agent/inbox/spliced' &&
    event.data.inserted.some(message => message.content.some(part => part.type === 'text' && part.text === prompt))).length, 1);

  await post(base, token, path + '/messages', 'hold_native_0000000001', { text: interruptPrompt });
  await openedSlowCall.promise;
  assert.equal(agent.status, 'running');
  assert.equal((await post(base, token, path + '/interrupt', stopKey)).result.accepted, true);
  await agent.whenIdle();
  const end = agent.session.snapshotEvents().findLast(event => event.type === 'turn/end');
  assert.equal(end.data.reason.kind, 'aborted');
  assert.equal(end.data.reason.reason.kind, 'user');
  assert.deepEqual(modelCalls, [prompt, interruptPrompt]);
  const secondPage = await get(base, token, path + '/history?after=' + tail.next);
  assert.deepEqual(secondPage.items.map(row => [row.kind, row.text]), [['user', interruptPrompt]]);
  assert.equal(secondPage.status, 'idle');
  await host.ctx.fiber.dispose();
  host = undefined;
  const restarted = await mountHost();
  host = restarted;
  assert.equal(restarted.ctx.sessions.get(id), undefined);
  assert.equal(restarted.ctx.agents.get(id), undefined);
  const recovered = await get(restarted.base, token, path + '/history');
  assert.deepEqual(recovered.items.map(row => row.text), [prompt, reply, interruptPrompt]);
  assert.equal((await get(restarted.base, token, `/v1/operations/${stopKey}`)).state, 'done');
  assert.equal(restarted.ctx.agents.get(id), undefined, 'A cold history read must not resume the agent.');
  assert.deepEqual(modelCalls, [prompt, interruptPrompt]);
} finally { if (host) await host.ctx.fiber.dispose(); }
