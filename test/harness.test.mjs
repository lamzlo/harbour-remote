import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, mkdir, readdir, realpath, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createHarnessAdapter } from '../src/harness.mjs';
import { apply, Config } from '../src/plugin.mjs';

const noSignal = new AbortController().signal;
const W = 'workspace-1';
const S = 'session-1';
const text = value => ({ type: 'text', text: value });
const user = (value, source = 'user') => ({ type: 'user/message', surfaceOp: 'append',
  data: { role: 'user', source: { kind: source }, content: [text(value)] } });
const assistant = content => ({ type: 'assistant/message', surfaceOp: 'append',
  data: { stream: ['unexposed raw stream'], message: { role: 'assistant', source: { kind: 'model' }, content } } });
const hidden = () => ({ type: 'tool/result', data: { secret: 'unexposed tool result' } });
const absent = error => error.status === 404 && error.code === 'not_found';

async function temp(t) {
  const base = await realpath(tmpdir());
  const dir = await mkdtemp(join(base, 'harbour-harness-'));
  t.after(async () => {
    if (await realpath(dir) !== dir || dirname(resolve(dir)) !== base || !dir.startsWith(join(base, 'harbour-harness-'))) throw new Error('Unexpected temporary directory');
    await rm(dir, { recursive: true, force: true });
  });
  return dir;
}

function fixture(records = [], attached = true) {
  const events = records.map((event, seq) => ({ ...event, seq }));
  const session = { id: S, header: { id: S, cwd: '/private/path' }, get seq() { return events.length; } };
  const workspace = { id: W, title: 'Native workspace', path: '/not/public', sessionIds: [S], status: async () => 'ok' };
  const bus = new EventEmitter();
  const calls = [];
  const ctx = {
    workspaceRegistry: { get: id => id === W ? workspace : undefined, list: () => [workspace], archivedSessionIds: [] },
    sessionController: {
      create: async options => { calls.push(['create', options]); return { sessionId: S, secret: 'unexposed' }; },
      prompt: async (options, signal) => { calls.push(['prompt', options, signal]); return { accepted: true, extra: 'unexposed' }; },
      cancel: options => { calls.push(['cancel', options]); return { accepted: true, extra: 'unexposed' }; },
    },
    sessions: { get: id => attached && id === S ? session : undefined, flush: async () => { calls.push(['flush']); return true; } },
    agents: { get: id => attached && id === S ? { status: 'running' } : undefined },
    get: _name => undefined,
    sessionProjections: { snapshot: (_session, keys) => { assert.deepEqual(keys, ['title']); return { values: { title: 'Demo' } }; } },
    sessionQuery: { listSessions: async signal => { signal.throwIfAborted(); return [{ header: session.header }]; }, observeSession: async (_id, options) => {
      calls.push(['observe', options.projectionMode]);
      return { source: 'live', header: session.header, cursor: events.length - 1, events,
        [Symbol.dispose]() { calls.push(['release']); } };
    } },
    sessionPersistence: {
      stat: async id => id === S ? { header: session.header } : undefined,
      open: async (id, access) => {
        calls.push(['open', id, access]);
        return { id, header: session.header, read: async (start, count) => { calls.push(['read', start, count]); return { events: events.slice(start, start + count) }; },
          close: async () => { calls.push(['close']); } };
      },
    },
    typertGateway: { getPendingRemoteEvents: () => [] },
    on: (key, fn) => { bus.on(key, fn); return () => bus.off(key, fn); },
  };
  return { ctx, bus, workspace, session, events, calls, adapter: createHarnessAdapter(ctx) };
}

test('public projection uses only human and model text and bounded UTF-8 output', async () => {
  const human = user('A real question');
  human.data.content.push({ type: 'file', attachment: { name: '/secret/path' } });
  const f = fixture([human, user('unexposed skill contents', 'skill'), hidden(), {
    ...user('unexposed rewritten context'), surfaceOp: { op: 'replace', startSeq: 0, endSeq: 0 },
  }, assistant([{ type: 'reasoning', text: 'unexposed reasoning' }, text('A visible '), text('answer'),
    { type: 'tool-call', name: 'terminal', arguments: '{"token":"unexposed"}' }]),
  assistant([{ type: 'reasoning', text: 'unexposed' }]), user('😀'.repeat(9000)),
  user('See https://example.com/a and /home/secret/file with Bearer PASTE and hb1_EXAMPLE_1.'),
  ]);
  assert.deepEqual(await f.adapter.listWorkspaces(), [{ id: W, name: 'Native workspace' }]);
  assert.deepEqual(await f.adapter.listSessions(W), [{ id: S, name: 'Demo', status: 'running' }]);
  const first = await f.adapter.read(W, S, { after: 0, limit: 2 });
  assert.deepEqual(first, { items: [{ seq: 1, kind: 'user', text: 'A real question' }, { seq: 5, kind: 'assistant', text: 'A visible answer' }], next: 5, more: true, status: 'running' });
  const rest = await f.adapter.read(W, S, { after: first.next, limit: 10 });
  assert.ok(rest.items[0].text.endsWith('…'));
  assert.ok(Buffer.byteLength(rest.items[0].text) <= 4096);
  assert.doesNotMatch(rest.items[0].text, /\uFFFD/u);
  assert.match(rest.items[1].text, /https:\/\/example\.com\/a/u);
  assert.doesNotMatch(JSON.stringify([first, rest]), /unexposed|\/home\/secret|hb1_|PASTE/u);
  assert.equal(rest.next, 8); assert.equal(rest.more, false);
  assert.equal(f.calls.filter(([kind]) => kind === 'flush').length, 1);
  assert.equal(f.calls.filter(([kind]) => kind === 'release').length, 2);
});

test('cold sparse pages advance the prefix and close read-only handles', async () => {
  const f = fixture([...Array.from({ length: 512 }, hidden), user('end')], false);
  const first = await f.adapter.read(W, S, { after: 0, limit: 1 });
  assert.deepEqual(first, { items: [], next: 512, more: true, status: 'idle' });
  const second = await f.adapter.read(W, S, { after: first.next, limit: 1 });
  assert.deepEqual(second.items, [{ seq: 513, kind: 'user', text: 'end' }]);
  assert.equal(second.more, false);
  assert.equal((await f.adapter.read(W, S, { after: 513 })).next, 513);
  await assert.rejects(f.adapter.read(W, S, { after: 514 }), { status: 409, code: 'cursor_reset' });
  assert.ok(f.calls.filter(([key]) => key === 'read').every(([, , count]) => count <= 514));
  assert.equal(f.calls.filter(([key]) => key === 'open').length, 4);
  assert.equal(f.calls.filter(([key]) => key === 'close').length, 4);
});

test('position and a live empty tail do not fetch a large sparse history', async () => {
  const f = fixture();
  Object.defineProperty(f.session, 'seq', { value: 9_000_000 });
  f.ctx.sessionQuery.observeSession = () => assert.fail('opened a full observation');
  assert.deepEqual(await f.adapter.position(W, S), { next: 9_000_000 });
  assert.deepEqual(await f.adapter.read(W, S, { after: 9_000_000 }), { items: [], next: 9_000_000, more: false, status: 'running' });
  assert.deepEqual(f.calls, []);
  const cold = fixture([], false);
  await assert.rejects(cold.adapter.position(W, S), { status: 501, code: 'position_unavailable' });
  cold.ctx.sessionPersistence.stat = async () => ({ header: cold.session.header, eventCount: 100 });
  assert.deepEqual(await cold.adapter.position(W, S), { next: 100 });
  assert.deepEqual(cold.calls, []);
});

test('workspace grants avoid global enumeration and workspace paths cannot address sessions', async () => {
  const f = fixture();
  f.ctx.workspaceRegistry.list = () => assert.fail('enumerated ungranted workspaces');
  assert.deepEqual(await f.adapter.listWorkspaces(noSignal, [W, W, 'unknown']), [{ id: W, name: 'Native workspace' }]);
  assert.deepEqual(await f.adapter.listWorkspaces(noSignal, []), []);
  await assert.rejects(f.adapter.listWorkspaces(noSignal, ['*', W]), { status: 400 });
  for (const [workspaceId, sessionId] of [['/private/path', S], [W, '../s'], [W, 'other'], ['missing', S]]) {
    await assert.rejects(f.adapter.read(workspaceId, sessionId), absent);
    await assert.rejects(f.adapter.send(workspaceId, sessionId, 'hello'), { status: 404, beforeDispatch: true });
  }
  assert.equal(f.calls.length, 0);
});

test('archived, delegated and parent-linked sessions are outside the root boundary', async () => {
  const f = fixture([user('hello')]);
  for (const type of ['archive', 'origin', 'parent', 'depth']) {
    if (type === 'archive') f.ctx.workspaceRegistry.archivedSessionIds = [S];
    if (type === 'origin') f.session.header.origin = 'subagent';
    if (type === 'parent') f.session.header.parentSession = 'parent';
    if (type === 'depth') f.session.header.delegationDepth = 2;
    assert.deepEqual(await f.adapter.listSessions(W), []);
    for (const read of [() => f.adapter.position(W, S), () => f.adapter.follow(W, S, () => {}), () => f.adapter.read(W, S)]) await assert.rejects(read(), absent);
    await assert.rejects(f.adapter.interrupt(W, S), { status: 404, beforeDispatch: true });
    f.ctx.workspaceRegistry.archivedSessionIds = [];
    delete f.session.header.origin; delete f.session.header.parentSession; delete f.session.header.delegationDepth;
  }
  assert.equal(f.calls.length, 0);
});

test('a cold read loses its grant during close and a live read loses its grant during flush', async () => {
  const cold = fixture([user('private')], false);
  const open = cold.ctx.sessionPersistence.open;
  cold.ctx.sessionPersistence.open = async (...args) => ({ ...await open(...args), close: async () => { cold.workspace.sessionIds = []; } });
  await assert.rejects(cold.adapter.read(W, S), absent);
  const live = fixture([user('private')]);
  live.ctx.sessions.flush = async () => { live.ctx.workspaceRegistry.archivedSessionIds = [S]; return true; };
  await assert.rejects(live.adapter.read(W, S), absent);
  assert.equal(live.calls.filter(([key]) => key === 'release').length, 1);
});

test('follow only invalidates, coalesces synchronous changes and unsubscribes exactly once', async () => {
  const f = fixture(); const received = [];
  const stop = await f.adapter.follow(W, S, (...args) => received.push(args));
  f.bus.emit('session/event', { id: 'sibling' }, { text: 'not for this session' });
  f.bus.emit('api-session/status', 'other', true);
  await Promise.resolve(); assert.deepEqual(received, []);
  f.bus.emit('session/event', f.session, hidden()); f.bus.emit('api-session/status', S, true);
  await Promise.resolve(); assert.deepEqual(received, [[]]);
  f.bus.emit('domain/changed', { domain: 'workspace' }); await Promise.resolve();
  assert.deepEqual(received, [[], []]);
  f.bus.emit('session/event', f.session, user('not copied')); stop(); stop();
  await Promise.resolve(); assert.deepEqual(received, [[], []]); assert.deepEqual(f.bus.eventNames(), []);
});

test('pending-input state includes no approval or question details', async () => {
  const f = fixture();
  f.ctx.typertGateway.getPendingRemoteEvents = () => [{ event: 'approval/request', agentId: S, details: 'unexposed' }];
  assert.equal((await f.adapter.read(W, S)).status, 'needs_input');
  assert.equal((await f.adapter.listSessions(W))[0].status, 'needs_input');
  f.ctx.typertGateway.getPendingRemoteEvents = () => [{ event: 'user-questions/request', agentId: 'another' }];
  assert.equal((await f.adapter.read(W, S)).status, 'running');
});

test('prompt and interruption use native controller admission and expose only acknowledgments', async () => {
  const f = fixture();
  assert.deepEqual(await f.adapter.create(W), { sessionId: S });
  assert.deepEqual(await f.adapter.send(W, S, '  hello  '), { accepted: true });
  assert.deepEqual(await f.adapter.interrupt(W, S), { accepted: true });
  const [, prompt, signal] = f.calls[1];
  assert.ok(signal instanceof AbortSignal);
  assert.match(prompt.requestId, /^[a-f0-9-]{36}$/u);
  assert.deepEqual(f.calls[0], ['create', { workspaceId: W }]);
  assert.deepEqual(prompt, { sessionId: S, requestId: prompt.requestId, mode: 'queue', content: [text('  hello  ')] });
  assert.deepEqual(f.calls[2], ['cancel', { sessionId: S }]);
  await assert.rejects(f.adapter.send(W, S, ' \n '), { status: 400, beforeDispatch: true });
  f.ctx.sessionController.prompt = async () => { throw new Error('uncertain result /secret/path'); };
  await assert.rejects(f.adapter.send(W, S, 'hello'), err => err.status === 503 && !err.beforeDispatch && !err.message.includes('secret'));
});

test('missing workspace directory and cold interruption reject before native dispatch', async () => {
  const f = fixture([], false);
  f.workspace.status = async () => 'missing-dir';
  await assert.rejects(f.adapter.create(W), { status: 404, beforeDispatch: true });
  await assert.rejects(f.adapter.interrupt(W, S), { status: 409, code: 'not_active', beforeDispatch: true });
  assert.deepEqual(f.calls, []);
  f.session.header.origin = 'subagent';
  await assert.rejects(f.adapter.read(W, S), absent);
  assert.deepEqual(f.calls, [], 'A denied cold body was opened');
});

test('read budgets, cancellation before registration and mid-read teardown', async () => {
  const f = fixture([user('x')]);
  for (const options of [{ after: -1 }, { after: 0.5 }, { limit: 0 }, { limit: 101 }]) {
    await assert.rejects(f.adapter.read(W, S, options), { status: 400 });
  }
  const signal = AbortSignal.abort();
  await Promise.all([f.adapter.read(W, S, { signal }), f.adapter.listWorkspaces(signal), f.adapter.listSessions(W, signal),
    f.adapter.position(W, S, { signal }), f.adapter.follow(W, S, () => {}, signal)]
    .map(promise => assert.rejects(promise, { name: 'AbortError' })));
  const controller = new AbortController(); const cold = fixture([], false);
  cold.ctx.sessionPersistence.open = async id => ({ id, header: cold.session.header,
    read: async () => { controller.abort(); return { events: [] }; }, close: async () => cold.calls.push(['close']) });
  await assert.rejects(cold.adapter.read(W, S, { signal: controller.signal }), { name: 'AbortError' });
  assert.deepEqual(cold.calls, [['close']]);
});

test('Host schema rejects bind address overrides and unprovisioned activation leaves state empty', async t => {
  const root = await temp(t);
  assert.equal(Config['~standard'].validate({}).value.port, 47831);
  for (const bad of [{ host: '0.0.0.0' }, { port: 0 }, { port: 65536 }, { stateDir: 'relative' }]) {
    assert.ok(Config['~standard'].validate(bad).issues?.length);
  }
  const logs = [];
  await apply({ logger: { info: line => logs.push(line) }, effect: run => run() }, { stateDir: root, port: 47831 });
  assert.equal(logs.length, 1); assert.match(logs[0], /harbour init/u); assert.deepEqual(await readdir(root), []);
});

// Separate from the full HTTP smoke: exercises the shipped persistence and event
// providers directly. Run with DSH_INSTALL_DIR pointing at the installed CLI.
test('installed Harness persists and reopens a native root log used by the adapter', {
  skip: !process.env.DSH_INSTALL_DIR && 'Set DSH_INSTALL_DIR to the DSH 0.2.2-rc.5 CLI package root.', timeout: 15_000,
}, async t => {
  const req = createRequire(join(process.env.DSH_INSTALL_DIR, 'package.json'));
  const manifest = req('./package.json');
  assert.equal(manifest.name, '@deepseek-ai/dsh');
  if (manifest.version !== '0.2.2-rc.5') return t.skip('Installed CLI version differs.');
  const installed = name => import(pathToFileURL(req.resolve('@deepseek-ai/' + name)));
  const { Context } = await installed('cordis');
  const ctx = new Context();
  t.after(() => ctx.fiber.dispose());
  const root = await temp(t);
  for (const [name, config] of [
    ['dsh-session'], ['dsh-storage'], ['dsh-storage-json', { root: join(root, 'kv') }], ['dsh-storage-domain', { backend: 'json' }],
    ['dsh-session-persistence-jsonl', { root: join(root, 'logs') }], ['dsh-workspace'],
    ['dsh-session-query-sqlite', { path: ':memory:', openAt: 'never' }],
  ]) {
    const plugin = await installed(name);
    await ctx.plugin(plugin.default ?? plugin, config ?? {});
  }
  const dir = join(root, 'project'); await mkdir(dir);
  const workspace = await ctx.workspaceRegistry.create(dir, 'Isolated project');
  const { createMessage } = await installed('dsh-llm');
  const id = 'isolated-session';
  const header = { id, version: 4, createdAt: 1, cwd: dir, isSeeded: false };
  const writer = await ctx.sessionPersistence.create(header);
  const session = ctx.sessions.create(id, { meta: { cwd: dir, createdAt: 1 } });
  await workspace.attachSession(id);
  const bridge = createHarnessAdapter({ workspaceRegistry: ctx.workspaceRegistry, sessionPersistence: ctx.sessionPersistence,
    sessions: ctx.sessions, sessionQuery: ctx.sessionQuery, agents: { get() {} }, typertGateway: { getPendingRemoteEvents: () => [] },
    on: (...args) => ctx.on(...args) });
  let changed = 0;
  const stop = await bridge.follow(workspace.id, id, () => changed++);
  const msg = createMessage({ role: 'user', source: { kind: 'user' }, content: [text('Temporary log')] });
  session.append('user/message', msg, { surfaceOp: 'append' });
  const page = await bridge.read(workspace.id, id);
  assert.deepEqual(page.items, [{ seq: 1, kind: 'user', text: 'Temporary log' }]);
  assert.ok(changed >= 1); stop();
  await writer.close();
  const cold = createHarnessAdapter({ workspaceRegistry: ctx.workspaceRegistry, sessionPersistence: ctx.sessionPersistence,
    sessions: { get() {} }, agents: { get() {} }, typertGateway: { getPendingRemoteEvents: () => [] } });
  assert.deepEqual((await cold.read(workspace.id, id)).items, page.items);
});
