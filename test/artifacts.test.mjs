import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, open, readFile, realpath, rename, rm, symlink, unlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { Artifacts } from '../src/artifacts.mjs';
import { initState } from '../src/devices.mjs';
import { demoAdapter } from '../src/demo.mjs';
import { startHarbour } from '../src/server.mjs';

const exec = promisify(execFile);
const cli = fileURLToPath(new URL('../bin/harbour.mjs', import.meta.url));
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const idPattern = /^a_[A-Za-z0-9_-]{24}$/;
const HOUR = 3_600_000;
const MiB = 1024 * 1024;
const missing = { code: 'not_found', status: 404 };
const capacity = { code: 'snapshot_capacity', status: 409 };

async function temp(t) {
  const base = await realpath(tmpdir());
  const root = await mkdtemp(join(base, 'harbour-artifacts-'));
  t.after(async () => {
    const actual = await realpath(root);
    assert.equal(actual, root);
    assert.equal(dirname(actual), base);
    assert.ok(basename(actual).startsWith('harbour-artifacts-'));
    await rm(actual, { recursive: true, force: true });
  });
  return { root, state: join(root, 'state'), dbPath: join(root, 'state', 'artifacts.sqlite') };
}

async function catalog(t) {
  const dirs = await temp(t);
  initState(dirs.state);
  return { ...dirs, store: new Artifacts(dirs.state) };
}

// Only allow the verified source entry of a test-owned temp directory to be moved or removed.
async function sourceEntry(root, name) {
  const path = resolve(root, name);
  assert.equal(dirname(path), root);
  assert.equal(await realpath(path), path);
  return path;
}

test('empty catalog performs no allocation and local publication validates inputs', async t => {
  const { state, root, dbPath } = await temp(t);
  await mkdir(state, { mode: 0o700 });
  assert.throws(() => new Artifacts(state), /[Ii]nitialize/);
  initState(state);
  const store = new Artifacts(state);
  const source = join(root, 'source');
  const alias = join(root, 'alias');
  await writeFile(source, 'data');
  await symlink(source, alias);
  try {
    assert.deepEqual(store.list('w1'), []);
    assert.throws(() => store.get('w1', 'a_' + 'A'.repeat(24)), missing);
    assert.equal(store.remove('w1', 'a_' + 'A'.repeat(24)), false);
    for (const ttlHours of [0, 169, 1.5, '24', NaN]) {
      await assert.rejects(store.publish({ workspaceId: 'w1', path: source, ttlHours }), { code: 'invalid_request' });
    }
    await assert.rejects(store.publish({ workspaceId: '', path: source }), { code: 'invalid_request' });
    await assert.rejects(store.publish({ workspaceId: 'w1', path: root }), { code: 'regular_file_required' });
    await assert.rejects(store.publish({ workspaceId: 'w1', path: alias }));
    assert.equal(existsSync(dbPath), false, 'Reads and rejected source validations must leave the snapshot DB absent.');
    await writeFile(source, Buffer.alloc(0));
    const now = Date.now();
    t.mock.method(Date, 'now', () => now);
    const empty = await store.publish({ workspaceId: 'w1', path: source });
    assert.deepEqual(empty, { id: empty.id, name: 'source', bytes: 0, sha256: hash(Buffer.alloc(0)), expiresAt: now + 24 * HOUR });
    assert.match(empty.id, idPattern);
    assert.equal(store.get('w1', empty.id).data.length, 0);
  } finally { store.close(); store.close(); }
});

test('changing a source while copying rejects the snapshot before catalog creation', async t => {
  const { root, dbPath, store } = await catalog(t);
  const source = join(root, 'changing.bin');
  await writeFile(source, Buffer.from([1, 2, 3, 4]));
  const probe = await open(source, 'r');
  const prototype = Object.getPrototypeOf(probe);
  await probe.close();
  const originalRead = prototype.read;
  // Control the instant of a legitimate concurrent edit. File I/O and both fstat calls are real.
  const hook = t.mock.method(prototype, 'read', async function (...args) {
    const result = await originalRead.apply(this, args);
    await writeFile(source, Buffer.from([4, 3, 2, 1]));
    const changed = new Date(1_000_000);
    await utimes(source, changed, changed);
    return result;
  });
  try {
    await assert.rejects(store.publish({ workspaceId: 'w', path: source }), { status: 409, code: 'source_changed' });
    assert.equal(existsSync(dbPath), false);
  } finally { hook.mock.restore(); store.close(); }
});

test('snapshot lifetime, workspace ownership, persistent bytes and integrity check', async t => {
  const { root, state, dbPath, store } = await catalog(t);
  const source = join(root, 'report.bin');
  const before = Buffer.from([0, 255, 123, 34, 10]);
  await writeFile(source, before);
  const start = Date.now(); let clock = start;
  t.mock.method(Date, 'now', () => clock);
  let meta;
  try { meta = await store.publish({ workspaceId: 'first', path: source, ttlHours: 1 }); }
  finally { store.close(); }
  const reader = new Artifacts(state);
  try {
    assert.equal(meta.expiresAt, start + HOUR);
    assert.equal(meta.sha256, hash(before));
    assert.deepEqual(reader.get('first', meta.id).data, before);
    assert.deepEqual(reader.list('second'), []);
    assert.throws(() => reader.get('second', meta.id), missing);
    assert.equal(reader.remove('second', meta.id), false);
    clock = meta.expiresAt - 1;
    assert.deepEqual(reader.list('first'), [meta]);
    clock = meta.expiresAt;
    assert.deepEqual(reader.list('first'), []);
    assert.throws(() => reader.get('first', meta.id), missing);
    const fresh = await reader.publish({ workspaceId: 'second', path: source, ttlHours: 168 });
    assert.equal(fresh.expiresAt, clock + 168 * HOUR);
    // Simulate a same-length storage failure in the test-only SQLite file.
    const db = new DatabaseSync(dbPath);
    try { db.prepare('UPDATE artifacts SET data=? WHERE id=?').run(Buffer.alloc(before.length), fresh.id); }
    finally { db.close(); }
    assert.throws(() => reader.get('second', fresh.id), { status: 503, code: 'integrity_error' });
    assert.equal(reader.remove('second', fresh.id), true);
    assert.equal(reader.remove('second', fresh.id), false);
  } finally { reader.close(); }
});

test('byte quotas span workspaces and count repeated copies of the same content', async t => {
  const { root, store } = await catalog(t);
  const source = join(root, 'large.bin');
  let clock = Date.now();
  t.mock.method(Date, 'now', () => clock);
  try {
    await writeFile(source, Buffer.alloc(4 * MiB + 1));
    await assert.rejects(store.publish({ workspaceId: 'w1', path: source }), { status: 413, code: 'too_large' });
    await writeFile(source, Buffer.alloc(4 * MiB, 19));
    const metas = [];
    for (let i = 0; i < 8; ++i) metas.push(await store.publish({ workspaceId: i % 2 ? 'w1' : 'w2', path: source, ttlHours: 1 }));
    assert.equal(new Set(metas.map(meta => meta.sha256)).size, 1);
    assert.equal(new Set(metas.map(meta => meta.id)).size, 8);
    assert.equal(metas.reduce((sum, meta) => sum + meta.bytes, 0), 32 * MiB);
    await writeFile(source, Buffer.from([17]));
    await assert.rejects(store.publish({ workspaceId: 'w3', path: source }), capacity);
    assert.deepEqual(store.list('w3'), []);
    clock += HOUR;
    const fresh = await store.publish({ workspaceId: 'w3', path: source });
    assert.equal(store.get('w3', fresh.id).data[0], 17);
    assert.deepEqual(store.list('w1'), []);
  } finally { store.close(); }
});

test('count quota covers empty snapshots, and unpublishing immediately releases a slot', async t => {
  const { root, store } = await catalog(t);
  const source = join(root, 'empty.bin');
  await writeFile(source, '');
  try {
    for (let i = 0; i < 64; i++) await store.publish({ workspaceId: i < 32 ? 'w1' : 'w2', path: source });
    assert.equal(store.list('w1').length + store.list('w2').length, 64);
    await assert.rejects(store.publish({ workspaceId: 'third', path: source }), capacity);
    assert.equal(store.remove('w2', store.list('w2')[0].id), true);
    assert.equal((await store.publish({ workspaceId: 'third', path: source })).bytes, 0);
  } finally { store.close(); }
});

test('CLI publishes a frozen file and the HTTP API preserves bytes, download headers and device scope', { timeout: 15_000 }, async t => {
  const { state, root, dbPath } = await temp(t);
  const call = async (cmd, ...args) => (await exec(process.execPath, [cli, cmd, '--state', state, ...args],
    { cwd: root, env: { PATH: dirname(process.execPath) }, timeout: 5_000, maxBuffer: 20_000 })).stdout.trim();
  await call('init');
  const token = await call('grant', '--label', 'reader', '--workspace', 'demo');
  const other = await call('grant', '--label', 'other', '--workspace', 'separate');
  const adapter = demoAdapter();
  const listWorkspaces = adapter.listWorkspaces.bind(adapter);
  let workspaceActive = true;
  adapter.listWorkspaces = (...args) => workspaceActive ? listWorkspaces(...args) : Promise.resolve([]);
  const server = await startHarbour({ adapter, stateDir: state, port: 0 });
  const url = `http://127.0.0.1:${server.port}/v1/workspaces/demo/artifacts`;
  const get = (target, auth, method = 'GET') => fetch(target, { method, headers: auth ? { Authorization: `Bearer ${auth}` } : {},
    redirect: 'error', signal: AbortSignal.timeout(3_000) });
  try {
    assert.deepEqual(await (await get(url, token)).json(), { items: [] });
    assert.equal(existsSync(dbPath), false);
    const name = 'Отчёт 1.bin';
    const source = join(root, name);
    const original = Buffer.from([0, 255, 34, 10, 65]);
    const replacement = Buffer.from([65, 10, 34, 255, 0]);
    await writeFile(source, original);
    const meta = JSON.parse(await call('publish', '--workspace', 'demo', '--hours', '3', source));
    assert.match(meta.id, idPattern);
    assert.deepEqual(meta, { id: meta.id, name, bytes: original.length, sha256: hash(original), expiresAt: meta.expiresAt });
    const endpoint = url + '/' + meta.id;
    assert.deepEqual(await (await get(url, token)).json(), { items: [meta] });
    assert.equal((await get(endpoint)).status, 401);
    assert.equal((await get(endpoint, other)).status, 404);
    assert.equal((await get(url.replace('/demo/', '/separate/') + '/' + meta.id, other)).status, 404);
    assert.equal((await get(endpoint, token, 'DELETE')).status, 405);
    // Replace the directory entry atomically with a different inode of the same length.
    const next = join(root, 'replacement.bin'); await writeFile(next, replacement);
    await rename(await sourceEntry(root, 'replacement.bin'), await sourceEntry(root, name));
    assert.deepEqual(await readFile(source), replacement);
    const fetched = await get(endpoint, token);
    assert.equal(fetched.status, 200);
    assert.equal(fetched.headers.get('content-type'), 'application/octet-stream');
    assert.equal(fetched.headers.get('content-length'), String(original.length));
    assert.equal(fetched.headers.get('content-disposition'), `attachment; filename="download"; filename*=UTF-8''${encodeURIComponent(name)}`);
    const downloaded = Buffer.from(await fetched.arrayBuffer());
    assert.deepEqual(downloaded, original);
    assert.equal(hash(downloaded), meta.sha256);
    await unlink(await sourceEntry(root, name));
    assert.deepEqual(Buffer.from(await (await get(endpoint, token)).arrayBuffer()), original);
    workspaceActive = false;
    assert.equal((await get(url, token)).status, 404);
    assert.equal((await get(endpoint, token)).status, 404);
    workspaceActive = true;
    await call('unpublish', '--workspace', 'demo', meta.id);
    assert.equal((await get(endpoint, token)).status, 404);
    assert.deepEqual(await (await get(url, token)).json(), { items: [] });
  } finally { await server.close(); }
});
