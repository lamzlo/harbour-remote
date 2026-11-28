import { createHash, randomBytes } from 'node:crypto';
import { isProvisioned, openDatabase, privateDir, schema } from './state.mjs';

const DAY = 86_400_000;
const hash = (token) => createHash('sha256').update(token).digest('hex');
export const RESOURCE_ID = /^[A-Za-z0-9_][A-Za-z0-9._:@-]{0,191}$/;
export const DEVICE_TOKEN = /^hb1_[A-Za-z0-9_-]{43}$/;
export const BROWSER_TOKEN = /^hbw1_[A-Za-z0-9_-]{43}$/;
export const DESKTOP_TOKEN = /^hbd1_[A-Za-z0-9_-]{43}$/;
export const INVITE_TOKEN = /^hbi1_[A-Za-z0-9_-]{43}$/;
export const DESKTOP_INVITE = /^hdi1_[A-Za-z0-9_-]{43}$/;
const INVITE_TTL = 60 * 60 * 1000;
const PAIRED_DEVICE_DAYS = 7;
const invitationTable = `CREATE TABLE IF NOT EXISTS invites (
  fingerprint TEXT PRIMARY KEY, label TEXT NOT NULL,
  scope TEXT NOT NULL, workspaces TEXT NOT NULL, expires INTEGER NOT NULL,
  redeemed_device TEXT
) STRICT;`;

function validateAccess({ label, scope, workspaces }) {
  if (typeof label !== 'string' || !label.trim() || label.length > 80 || /[\p{Cc}\p{Cf}]/u.test(label)) throw new Error('Use a device label of 1–80 printable characters.');
  if (scope !== 'control' && scope !== 'read') throw new Error('Scope must be read or control.');
  if (!Array.isArray(workspaces) || !workspaces.length || workspaces.length > 128 ||
    !workspaces.every(id => typeof id === 'string' && (RESOURCE_ID.test(id) || (id === '*' && workspaces.length === 1)))) {
    throw new Error('Specify workspace IDs, or explicitly grant all workspaces.');
  }
}

export function initState(dir) {
  privateDir(dir, { create: true });
  const db = openDatabase(dir, 'devices.sqlite');
  try {
    db.exec('PRAGMA journal_mode = WAL');
    schema(db, `CREATE TABLE devices (
      id TEXT PRIMARY KEY, fingerprint TEXT NOT NULL UNIQUE, label TEXT NOT NULL,
      scope TEXT NOT NULL, workspaces TEXT NOT NULL, expires INTEGER NOT NULL
    ) STRICT;`);
  } finally { db.close(); }
}

function metadata(row) {
  if (!row) return null;
  return { id: row.id, label: row.label, scope: row.scope, workspaces: JSON.parse(row.workspaces), expiresAt: row.expires };
}

export class Devices {
  constructor(dir) {
    if (!isProvisioned(dir)) throw new Error('Initialize the local state with harbour init first.');
    this.db = openDatabase(dir, 'devices.sqlite', { create: false });
    try {
      if (this.db.prepare('PRAGMA user_version').get().user_version !== 1) throw new Error('Unsupported device registry.');
      this.byFingerprint = this.db.prepare('SELECT id, label, scope, workspaces, expires FROM devices WHERE fingerprint = ? AND expires > ?');
    } catch (error) { this.close(); throw error; }
  }
  transaction(fn) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }
  addDevice(token, { label, scope, workspaces }, expiresAt, now) {
    const id = 'd_' + randomBytes(12).toString('base64url');
    this.db.prepare('DELETE FROM devices WHERE expires <= ?').run(now);
    if (this.db.prepare('SELECT count(*) AS n FROM devices').get().n >= 256) throw new Error('At most 256 active devices. Revoke an unused grant.');
    this.db.prepare('INSERT INTO devices VALUES (?, ?, ?, ?, ?, ?)').run(id, hash(token), label, scope, workspaces, expiresAt);
    return { id, label, scope, workspaces: JSON.parse(workspaces), expiresAt };
  }
  issue({ label, scope = 'read', workspaces, days = 30 }) {
    validateAccess({ label, scope, workspaces });
    if (!Number.isSafeInteger(days) || days < 1 || days > 365) throw new Error('Validity must be 1–365 days.');
    const token = 'hb1_' + randomBytes(32).toString('base64url');
    const now = Date.now();
    const result = this.transaction(() => this.addDevice(token, {
      label: label.trim(), scope, workspaces: JSON.stringify([...new Set(workspaces)]),
    }, now + days * DAY, now));
    return { id: result.id, token, expiresAt: result.expiresAt };
  }
  issueInvite({ label, scope = 'read', workspace, desktop = false }) {
    if (typeof workspace !== 'string' || !RESOURCE_ID.test(workspace)) throw new Error('Select one workspace.');
    validateAccess({ label, scope, workspaces: [workspace] });
    const invite = (desktop ? 'hdi1_' : 'hbi1_') + randomBytes(32).toString('base64url');
    const now = Date.now();
    const expiresAt = now + INVITE_TTL;
    this.transaction(() => {
      this.db.exec(invitationTable);
      this.db.prepare('DELETE FROM invites WHERE expires <= ?').run(now);
      if (this.db.prepare('SELECT count(*) AS n FROM invites').get().n >= 256) throw new Error('The invitation limit has been reached.');
      this.db.prepare('INSERT INTO invites (fingerprint, label, scope, workspaces, expires) VALUES (?, ?, ?, ?, ?)')
        .run(hash(invite), label.trim(), scope, JSON.stringify([workspace]), expiresAt);
    });
    return { invite, expiresAt };
  }
  redeemInvite(invite, proof, { desktop = false } = {}) {
    const format = desktop ? DESKTOP_INVITE : INVITE_TOKEN;
    if (typeof invite !== 'string' || !format.test(invite) || typeof proof !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(proof)) return null;
    const channel = desktop ? 'desktop' : 'browser';
    const prefix = desktop ? 'hbd1_' : 'hbw1_';
    const token = prefix + createHash('sha256').update(`harbour/${channel}/1:${invite}:${proof}`).digest('base64url');
    if (!this.db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'invites'").get()) return null;
    const fingerprint = hash(invite);
    return this.transaction(() => {
      const now = Date.now();
      const row = this.db.prepare('SELECT * FROM invites WHERE fingerprint = ? AND expires > ?').get(fingerprint, now);
      if (!row) return null;
      const existing = this.authenticate(token, { browser: !desktop, desktop });
      if (row.redeemed_device) return existing?.id === row.redeemed_device ? { device: existing, token } : null;
      if (existing) return null;
      const device = this.addDevice(token, row, now + PAIRED_DEVICE_DAYS * DAY, now);
      this.db.prepare('UPDATE invites SET redeemed_device = ? WHERE fingerprint = ?').run(device.id, fingerprint);
      return { device, token };
    });
  }
  issueGoogleDevice(proof, { label, scope = 'read', workspace }) {
    if (typeof proof !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(proof)) throw new Error('Invalid device proof.');
    if (typeof workspace !== 'string' || !RESOURCE_ID.test(workspace)) throw new Error('Select one workspace.');
    validateAccess({ label, scope, workspaces: [workspace] });
    const token = 'hbd1_' + randomBytes(32).toString('base64url');
    const now = Date.now();
    const device = this.transaction(() => this.addDevice(token, {
      label: label.trim(), scope, workspaces: JSON.stringify([workspace]),
    }, now + PAIRED_DEVICE_DAYS * DAY, now));
    return { token, device };
  }
  authenticate(token, { browser = false, desktop = false } = {}) {
    const pattern = desktop ? DESKTOP_TOKEN : browser ? BROWSER_TOKEN : DEVICE_TOKEN;
    if (typeof token !== 'string' || !pattern.test(token)) return null;
    return metadata(this.byFingerprint.get(hash(token), Date.now()));
  }
  list() {
    return this.db.prepare('SELECT id, label, scope, workspaces, expires FROM devices WHERE expires > ? ORDER BY label, id').all(Date.now()).map(metadata);
  }
  revoke(id) { return this.db.prepare('DELETE FROM devices WHERE id = ?').run(id).changes > 0; }
  close() { this.db.close(); }
}
