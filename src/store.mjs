import { openDatabase, schema } from './state.mjs';
import { Problem, busy } from './errors.mjs';

export const RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_ROWS = 65536;
const MAX_PER_DEVICE = 4096;

function receipt(row) {
  if (!row) return null;
  return row.result === null ? { state: row.state } : { state: row.state, result: JSON.parse(row.result) };
}

// One host dispatches for one local state directory. SQLite releases this separate
// lease on exit (including SIGKILL). Provisioning and revocation use another DB.
export class Store {
  constructor(stateDir, { readCacheSize = 512 } = {}) {
    if (!Number.isSafeInteger(readCacheSize) || readCacheSize < 0 || readCacheSize > 512) throw new Error('Invalid receipt cache size.');
    this.readCacheSize = readCacheSize;
    this.readCache = new Map();
    this.lease = openDatabase(stateDir, 'host-lock.sqlite');
    try {
      this.lease.exec('PRAGMA busy_timeout = 0; BEGIN IMMEDIATE');
    } catch (error) {
      this.lease.close();
      throw new Error('The state directory already has an active Host or is unavailable.', { cause: error });
    }
    try {
      this.db = openDatabase(stateDir, 'receipts.sqlite');
      this.db.exec('PRAGMA journal_mode = WAL');
      schema(this.db, `CREATE TABLE receipts (
        device TEXT NOT NULL, key TEXT NOT NULL, digest TEXT NOT NULL, action TEXT NOT NULL,
        created INTEGER NOT NULL, keep_until INTEGER NOT NULL,
        state TEXT NOT NULL CHECK (state IN ('pending','done','unknown','rejected')),
        result TEXT, PRIMARY KEY (device,key)
      ) STRICT, WITHOUT ROWID;
      CREATE INDEX recent ON receipts(device, created DESC, key);
      CREATE INDEX expiry ON receipts(keep_until);`);
      this.db.prepare("UPDATE receipts SET state='unknown',keep_until=max(keep_until,?) WHERE state='pending'").run(Date.now() + RETENTION_MS);
      this.byKey = this.db.prepare('SELECT digest, state, result FROM receipts WHERE device=? AND key=?');
      this.insert = this.db.prepare("INSERT INTO receipts(device,key,digest,action,created,keep_until,state) VALUES(?,?,?,?,?,?,'pending')");
      this.set = this.db.prepare("UPDATE receipts SET state=?,result=? WHERE device=? AND key=? AND state='pending'");
      this.perDevice = this.db.prepare('SELECT count(*) AS n FROM receipts WHERE device=?');
      this.total = this.db.prepare('SELECT count(*) AS n FROM receipts');
      this.deleteOld = this.db.prepare("DELETE FROM receipts WHERE keep_until <= ? AND state != 'pending'");
      this.nextSweep = 0;
      this.sweep(Date.now());
    } catch (error) { this.db?.close(); this.lease.close(); throw error; }
  }
  sweep(now) {
    if (now < this.nextSweep) return;
    if (this.deleteOld.run(now).changes) this.readCache.clear();
    this.nextSweep = now + 60_000;
  }
  get(device, key) {
    if (!this.readCacheSize) return receipt(this.byKey.get(device, key));
    const id = `${device}\0${key}`;
    const hit = this.readCache.get(id);
    if (hit) return hit;
    const value = receipt(this.byKey.get(device, key));
    // Only committed, immutable terminal outcomes enter the cache. Key conflict
    // checks and every fresh submission always consult durable storage.
    if (value && value.state !== 'pending') {
      if (value.result) Object.freeze(value.result);
      if (this.readCache.size >= this.readCacheSize) this.readCache.delete(this.readCache.keys().next().value);
      this.readCache.set(id, Object.freeze(value));
    }
    return value;
  }
  recent(device, limit) {
    return this.db.prepare('SELECT key,state,result,action,created FROM receipts WHERE device=? ORDER BY created DESC,key LIMIT ?').all(device, limit)
      .map((row) => ({ key: row.key, action: row.action, createdAt: row.created, ...receipt(row) }));
  }
  claim({ device, key, digest, action = 'send', expiresAt = 0, allowFresh = true }) {
    // Synchronous, protected by the single-Host lease. Autocommit with FULL
    // synchronization is the boundary before calling into Harness.
    const now = Date.now();
    this.sweep(now);
    const row = this.byKey.get(device, key);
    if (row) {
      if (row.digest !== digest) throw new Problem(409, 'key_conflict', 'This key belongs to another request.');
      return { fresh: false, receipt: receipt(row) };
    }
    if (!allowFresh) throw busy();
    if (this.perDevice.get(device).n >= MAX_PER_DEVICE || this.total.get().n >= MAX_ROWS) {
      throw new Problem(503, 'receipt_capacity', 'Receipt store is full. Existing receipts are still available.');
    }
    this.insert.run(device, key, digest, action, now, Math.max(now + RETENTION_MS, expiresAt));
    return { fresh: true, receipt: { state: 'pending' } };
  }
  finish(device, key, result) {
    const encoded = JSON.stringify(result ?? {});
    if (Buffer.byteLength(encoded) > 512) throw new Error('Receipt too large.');
    this.set.run('done', encoded, device, key);
  }
  unknown(device, key) { this.set.run('unknown', null, device, key); }
  // A caller may already have received 202. Keep the refusal queryable and
  // bind the key permanently to the original digest throughout the retention window.
  reject(device, key, code) { this.set.run('rejected', JSON.stringify({ code }), device, key); }
  close() {
    this.readCache.clear();
    try { this.db.close(); } finally { this.lease.close(); }
  }
}
