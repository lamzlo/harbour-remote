import { createHash, randomBytes } from 'node:crypto';
import { constants, existsSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { RESOURCE_ID } from './devices.mjs';
import { openDatabase, privateDir, schema, isProvisioned } from './state.mjs';
import { Problem, invalid, notFound } from './errors.mjs';

const FILE = 4 * 1024 * 1024;
const TOTAL = 32 * 1024 * 1024;
const COUNT = 64;
const ID = /^a_[A-Za-z0-9_-]{24}$/;
const fields = 'id,name,bytes,sha256,expires AS expiresAt';
const hash = data => createHash('sha256').update(data).digest('hex');
const workspace = value => { if (typeof value !== 'string' || !RESOURCE_ID.test(value)) throw invalid(); };

async function snapshot(path) {
  if (typeof path !== 'string' || !path || path.includes('\0')) throw invalid();
  const name = basename(path);
  if (/[\\/\p{Cc}\p{Cf}]/u.test(name) || /^\.{0,2}$/.test(name) || Buffer.byteLength(name) > 255) throw invalid();
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await handle.stat({ bigint: true });
    if (!stat.isFile()) throw new Problem(400, 'regular_file_required', 'Publish a regular file.');
    if (stat.size > BigInt(FILE)) throw new Problem(413, 'too_large', 'Snapshot exceeds 4 MiB.');
    const data = Buffer.alloc(Number(stat.size));
    let offset = 0;
    while (offset < data.length) {
      const { bytesRead } = await handle.read(data, offset, data.length - offset, offset);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    const after = await handle.stat({ bigint: true });
    if (offset !== data.length || stat.size !== after.size || stat.ctimeNs !== after.ctimeNs || stat.mtimeNs !== after.mtimeNs) {
      throw new Problem(409, 'source_changed', 'File changed during publication. Publish a stable source.');
    }
    return { name, data };
  } finally { await handle.close(); }
}

// This is an opt-in publication shelf. No remote operation accepts a file path.
// The separate database is first created by a successful local publication path.
export class Artifacts {
  constructor(stateDir) {
    this.dir = privateDir(stateDir);
    if (!isProvisioned(this.dir)) throw new Error('Initialize the local Host before publishing files.');
    this.closed = false;
  }
  open(create) {
    if (this.closed) throw new Error('Snapshot store is closed.');
    if (this.db) return this.db;
    if (!create && !existsSync(join(this.dir, 'artifacts.sqlite'))) return null;
    const db = openDatabase(this.dir, 'artifacts.sqlite', { create });
    try {
      db.exec('PRAGMA journal_mode = WAL; PRAGMA secure_delete = ON;');
      schema(db, `CREATE TABLE artifacts (
        id TEXT PRIMARY KEY,workspace TEXT NOT NULL,name TEXT NOT NULL,bytes INTEGER NOT NULL CHECK(bytes BETWEEN 0 AND 4194304),
        sha256 TEXT NOT NULL,expires INTEGER NOT NULL, data BLOB NOT NULL CHECK(length(data)=bytes)
      ) STRICT;
      CREATE INDEX artifact_catalog ON artifacts(workspace, expires DESC);`);
    } catch (error) { db.close(); throw error; }
    this.db = db;
    return db;
  }
  async publish({ workspaceId, path, ttlHours = 24 }) {
    workspace(workspaceId);
    if (!Number.isSafeInteger(ttlHours) || ttlHours < 1 || ttlHours > 168) throw invalid();
    const { name, data } = await snapshot(path);
    const meta = { id: 'a_' + randomBytes(18).toString('base64url'), name, bytes: data.length,
      sha256: hash(data), expiresAt: Date.now() + ttlHours * 3600000 };
    const db = this.open(true);
    db.exec('BEGIN IMMEDIATE');
    try {
      db.prepare('DELETE FROM artifacts WHERE expires <= ?').run(Date.now());
      const { n, bytes } = db.prepare('SELECT count(*) AS n,coalesce(sum(bytes),0) AS bytes FROM artifacts').get();
      if (n >= COUNT || bytes + data.length > TOTAL) throw new Problem(409, 'snapshot_capacity', 'Unpublish a snapshot or wait for expiry.');
      db.prepare('INSERT INTO artifacts VALUES (?,?,?,?,?,?,?)').run(meta.id, workspaceId, name, meta.bytes, meta.sha256, meta.expiresAt, data);
      db.exec('COMMIT');
      return meta;
    } catch (error) { db.exec('ROLLBACK'); throw error; }
  }
  list(workspaceId) {
    workspace(workspaceId);
    const db = this.open(false);
    if (!db) return [];
    return db.prepare(`SELECT ${fields} FROM artifacts WHERE workspace=? AND expires>? ORDER BY expires DESC,id LIMIT 64`)
      .all(workspaceId, Date.now()).map(row => ({ ...row }));
  }
  get(workspaceId, id) {
    workspace(workspaceId);
    if (typeof id !== 'string' || !ID.test(id)) throw notFound();
    const db = this.open(false);
    const row = db?.prepare(`SELECT ${fields},data FROM artifacts WHERE workspace=? AND id=? AND expires>? AND length(data) <= 4194304`)
      .get(workspaceId, id, Date.now());
    if (!row) throw notFound();
    const { data, ...meta } = row;
    const buffer = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
    if (buffer.length !== meta.bytes || hash(buffer) !== meta.sha256) throw new Problem(503, 'integrity_error', 'Published snapshot failed integrity verification.');
    return { meta, data: buffer };
  }
  remove(workspaceId, id) {
    workspace(workspaceId);
    if (typeof id !== 'string' || !ID.test(id)) return false;
    const db = this.open(false);
    return !!db?.prepare('DELETE FROM artifacts WHERE workspace=? AND id=?').run(workspaceId, id).changes;
  }
  close() { if (!this.closed) { this.db?.close(); this.closed = true; } }
}
