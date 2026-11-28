import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, linkSync, mkdtempSync, readFileSync, realpathSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { Store, RETENTION_MS } from '../src/store.mjs';
import { Devices, initState } from '../src/devices.mjs';
import { openDatabase } from '../src/state.mjs';
import { Settlements } from '../src/settlements.mjs';

function temporary(t) {
  const root = realpathSync(tmpdir());
  const dir = mkdtempSync(join(root, 'harbour-store-test-'));
  t.after(() => {
    assert.equal(realpathSync(dir), dir);
    assert.equal(dirname(dir), root);
    assert.match(basename(dir), /^harbour-store-test-/);
    rmSync(dir, { recursive: true });
  });
  return dir;
}

const request = { device: 'device-a', key: 'sample-operation-key', digest: 'sample-fingerprint' };

test('claims are durable before dispatch, terminal states are final, conflict is namespaced by device', t => {
  const dir = temporary(t);
  let store = new Store(dir);
  assert.deepEqual(store.claim(request), { fresh: true, receipt: { state: 'pending' } });
  assert.equal(store.claim(request).fresh, false);
  assert.throws(() => store.claim({ ...request, digest: 'different' }), { code: 'key_conflict' });
  assert.equal(store.claim({ ...request, device: 'device-b' }).fresh, true);
  store.finish('device-b', request.key, { accepted: true });
  store.unknown('device-b', request.key);
  store.close();
  store = new Store(dir);
  try {
    assert.deepEqual(store.claim(request), { fresh: false, receipt: { state: 'unknown' } });
    assert.deepEqual(store.get('device-b', request.key), { state: 'done', result: { accepted: true } });
  } finally { store.close(); }
});

test('an in-process double-open cannot drop the lease for an independent SQLite process', t => {
  const dir = temporary(t);
  const storeURL = new URL('../src/store.mjs', import.meta.url).href;
  function testLease() {
    return spawnSync(process.execPath, ['--input-type=module', '-e',
      `import { Store } from ${JSON.stringify(storeURL)}; try { new Store(process.argv[1]).close(); } catch (e) { if (!e.message.includes('active Host')) throw e; process.exitCode=42; }`, dir],
      { timeout: 10_000 });
  }
  const owner = new Store(dir);
  try {
    assert.throws(() => new Store(dir), /active Host/);
    const other = testLease();
    assert.equal(other.status, 42, String(other.stderr));
  } finally { owner.close(); }
  assert.equal(testLease().status, 0);
});

test('recovery survives a long offline interval and live credentials cannot outlast their receipt', t => {
  const dir = temporary(t);
  let store = new Store(dir);
  const now = Date.now();
  const expiresAt = now + RETENTION_MS * 4;
  store.claim({ ...request, expiresAt });
  store.finish(request.device, request.key, { accepted: true });
  const unacked = { ...request, key: 'before-ack-crash' };
  store.claim(unacked);
  store.close();
  let clock = now + RETENTION_MS * 3;
  t.mock.method(Date, 'now', () => clock);
  store = new Store(dir);
  try {
    assert.equal(store.claim(request).receipt.state, 'done');
    assert.equal(store.claim(unacked).receipt.state, 'unknown');
    store.claim({ ...request, key: 'preflight-error' });
    store.reject(request.device, 'preflight-error', 'not_found');
    assert.deepEqual(store.recent(request.device, 1)[0].result, { code: 'not_found' });
    clock = expiresAt + RETENTION_MS;
    // Without a fresh slot the sweep must never turn an expired receipt into a dispatch.
    assert.throws(() => store.claim({ ...request, allowFresh: false }), { code: 'busy' });
  } finally { store.close(); }
});

test('grant validates scope, persists no raw token, expires and revokes devices independently', t => {
  const dir = temporary(t);
  initState(dir); initState(dir);
  const db = new Devices(dir);
  const seen = new Devices(dir);
  try {
    assert.throws(() => db.issue({ label: 'a', workspaces: [] }));
    assert.throws(() => db.issue({ label: 'a', workspaces: ['*', 'one'] }));
    assert.throws(() => db.issue({ label: 'a', workspaces: ['one'], scope: 'owner' }));
    const a = db.issue({ label: 'observer', workspaces: ['one'], days: 1 });
    const b = db.issue({ label: 'owner', scope: 'control', workspaces: ['*'], days: 2 });
    assert.deepEqual(seen.authenticate(a.token), { id: a.id, expiresAt: a.expiresAt, scope: 'read', label: 'observer', workspaces: ['one'] });
    assert.equal(db.list().length, 2);
    assert.equal(db.revoke(b.id), true);
    assert.equal(seen.authenticate(b.token), null);
    for (const filename of readdirSync(dir)) {
      const f = join(dir, filename);
      assert.equal(statSync(f).mode & 0o077, 0, filename);
      assert.equal(readFileSync(f).includes(Buffer.from(a.token)), false, filename);
    }
    t.mock.method(Date, 'now', () => a.expiresAt);
    assert.equal(seen.authenticate(a.token), null);
    assert.equal(db.list().length, 0);
  } finally { seen.close(); db.close(); }
});

test('Google sign-in grants only a revocable Desktop credential for one workspace', t => {
  const dir = temporary(t);
  initState(dir);
  const db = new Devices(dir);
  try {
    assert.throws(() => db.issueGoogleDevice('short', { label: 'Google', workspace: 'one' }));
    const proof = 'a'.repeat(43);
    assert.throws(() => db.issueGoogleDevice(proof, { label: 'Google', workspace: '*' }));
    const { token, device } = db.issueGoogleDevice(proof, { label: 'Google', workspace: 'one' });
    assert.equal(device.scope, 'read');
    assert.deepEqual(device.workspaces, ['one']);
    assert.equal(db.authenticate(token), null);
    assert.equal(db.authenticate(token, { browser: true }), null);
    assert.deepEqual(db.authenticate(token, { desktop: true }), device);
    assert.equal(db.revoke(device.id), true);
    assert.equal(db.authenticate(token, { desktop: true }), null);
  } finally { db.close(); }
});

test('state rejects shared permissions, symlink files and hard-linked files', t => {
  const dir = temporary(t);
  chmodSync(dir, 0o755);
  assert.throws(() => initState(dir), /private state/);
  chmodSync(dir, 0o700);
  const existing = join(dir, 'existing');
  writeFileSync(existing, 'fixture', { mode: 0o600 });
  symlinkSync(existing, join(dir, 'symlink.sqlite'));
  linkSync(existing, join(dir, 'hardlink.sqlite'));
  assert.throws(() => openDatabase(dir, 'symlink.sqlite'), /private, owned regular/);
  assert.throws(() => openDatabase(dir, 'hardlink.sqlite'), /private, owned regular/);
  assert.equal(readFileSync(existing, 'utf8'), 'fixture');
});

test('a failed settlement repairs only the receipt, even after multiple storage errors', () => {
  let writes = 0;
  let dispatches = 0;
  let stored = { state: 'pending' };
  const journal = { finish(device, key, result) {
    if (++writes <= 2) throw new Error('disk unavailable');
    stored = { state: 'done', result };
  } };
  const settlements = new Settlements(journal);
  function submit() {
    dispatches++;
    return settlements.save({ ...request, state: 'done', result: { accepted: true } });
  }
  assert.equal(submit(), false);
  assert.equal(settlements.repair(), false);
  assert.deepEqual(stored, { state: 'pending' });
  assert.equal(settlements.repair(true), false);
  assert.equal(settlements.repair(true), true);
  assert.deepEqual(stored, { state: 'done', result: { accepted: true } });
  assert.equal(dispatches, 1);
});

test('only durable terminal values enter the bounded cache; eviction preserves replay safety', t => {
  const store = new Store(temporary(t), { readCacheSize: 1 });
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  try {
    store.claim(request);
    assert.deepEqual(store.get(request.device, request.key), { state: 'pending' });
    assert.equal(store.readCache.size, 0);
    store.finish(request.device, request.key, { accepted: true });
    const first = store.get(request.device, request.key);
    assert.throws(() => { first.result.accepted = false; }, TypeError);
    assert.equal(store.get(request.device, request.key), first);
    const other = { ...request, device: 'another' };
    store.claim(other); store.unknown(other.device, other.key);
    assert.deepEqual(store.get(other.device, other.key), { state: 'unknown' });
    assert.equal(store.readCache.size, 1);
    assert.equal(store.claim(request).fresh, false);
    assert.deepEqual(store.get(request.device, request.key), first);
    now += RETENTION_MS + 1;
    store.sweep(now);
    assert.equal(store.get(request.device, request.key), null);
    assert.equal(store.readCache.size, 0);
  } finally { store.close(); }
});

test('per-device saturation retains every unexpired receipt and leaves other devices usable', t => {
  const store = new Store(temporary(t));
  try {
    // Batch fixture creation in one transaction; no synthetic storage speed claims here.
    store.db.exec('BEGIN IMMEDIATE');
    for (let i = 0; i < 4096; i++) store.claim({ ...request, key: `key-${i}` });
    store.db.exec('COMMIT');
    assert.throws(() => store.claim(request), { code: 'receipt_capacity' });
    assert.equal(store.claim({ ...request, key: 'key-0', allowFresh: false }).fresh, false);
    assert.equal(store.claim({ ...request, device: 'another' }).fresh, true);
  } finally { store.close(); }
});
