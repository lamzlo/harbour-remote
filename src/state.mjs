import { closeSync, constants, existsSync, lstatSync, mkdirSync, openSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export function defaultStateDir() {
  return process.env.HARBOUR_HOME || join(process.env.XDG_STATE_HOME || join(homedir(), '.local', 'state'), 'dsh-harbour');
}

export function isProvisioned(dir = defaultStateDir()) {
  return existsSync(join(dir, 'devices.sqlite'));
}

// SQLite reopens the DB by pathname. The containing directory is a same-user trust boundary.
export function privateDir(dir, { create = false } = {}) {
  if (typeof process.getuid !== 'function') throw new Error('Harbour state requires POSIX owner and mode checks.');
  if (!dir || !isAbsolute(dir)) throw new Error('The state directory must be absolute.');
  if (create) mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stat = lstatSync(dir);
  if (!stat.isDirectory() || stat.uid !== process.getuid() || (stat.mode & 0o077)) {
    throw new Error('Use a private state directory owned by this user (0700).');
  }
  return resolve(dir);
}

export function openDatabase(dir, filename, { create = true } = {}) {
  const path = join(privateDir(dir), filename);
  if (create) {
    // Never open/close an existing DB through an unrelated fd. On Unix that
    // could release SQLite's process-owned advisory locks on this inode.
    try { closeSync(openSync(path, constants.O_RDWR | constants.O_NOFOLLOW | constants.O_CREAT | constants.O_EXCL, 0o600)); }
    catch (error) { if (error.code !== 'EEXIST') throw error; }
  }
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.nlink !== 1 || stat.uid !== process.getuid() || (stat.mode & 0o077)) {
    throw new Error('State files must be private, owned regular files.');
  }
  const db = new DatabaseSync(path);
  try {
    db.exec('PRAGMA busy_timeout = 250; PRAGMA trusted_schema = OFF; PRAGMA synchronous = FULL;');
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

export function schema(db, sql) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const version = db.prepare('PRAGMA user_version').get().user_version;
    if (version === 0) db.exec(sql + '\nPRAGMA user_version = 1;');
    else if (version !== 1) throw new Error('Unsupported state schema.');
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}
