// SQLite access. Uses the SQLite engine built into Node.js (node:sqlite), so there
// is nothing to install. All calls are synchronous: a transaction never interleaves
// with another request as long as nothing inside it awaits.

import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';

const IN_TX = new WeakSet();

export function openDatabase(dbPath) {
  if (dbPath !== ':memory:') fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA journal_mode = WAL');
  db.exec('PRAGMA synchronous = NORMAL');
  db.exec('PRAGMA foreign_keys = ON');
  db.exec('PRAGMA busy_timeout = 5000');
  return db;
}

/** Applies every migrations/NNN_name.sql that has not been applied yet, in order. */
export function migrate(db, migrationsDir, log) {
  db.exec(`CREATE TABLE IF NOT EXISTS schema_migrations (
    version    INTEGER PRIMARY KEY,
    name       TEXT NOT NULL,
    applied_at TEXT NOT NULL
  )`);
  const applied = new Set(all(db, 'SELECT version FROM schema_migrations').map((r) => r.version));
  const files = fs
    .readdirSync(migrationsDir)
    .filter((f) => /^\d+_.+\.sql$/.test(f))
    .sort();
  const done = [];
  for (const file of files) {
    const version = Number(file.split('_')[0]);
    if (applied.has(version)) continue;
    const sql = fs.readFileSync(path.join(migrationsDir, file), 'utf8');
    tx(db, () => {
      db.exec(sql);
      run(db, 'INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)', version, file, new Date().toISOString());
    });
    done.push(file);
    if (log) log.info('db.migrated', { file });
  }
  return done;
}

/** Runs fn inside one write transaction. A nested call joins the outer transaction. */
export function tx(db, fn) {
  if (IN_TX.has(db)) return fn();
  db.exec('BEGIN IMMEDIATE');
  IN_TX.add(db);
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (err) {
    try {
      db.exec('ROLLBACK');
    } catch {
      // The original error is the useful one.
    }
    throw err;
  } finally {
    IN_TX.delete(db);
  }
}

export function get(db, sql, ...params) {
  const row = db.prepare(sql).get(...params);
  return row === undefined ? null : row;
}

export function all(db, sql, ...params) {
  return db.prepare(sql).all(...params);
}

export function run(db, sql, ...params) {
  return db.prepare(sql).run(...params);
}

export function getMeta(db, key) {
  const row = get(db, 'SELECT value FROM meta WHERE key = ?', key);
  return row ? row.value : null;
}

export function setMeta(db, key, value) {
  run(db, 'INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value', key, String(value));
}

export function deleteMeta(db, key) {
  run(db, 'DELETE FROM meta WHERE key = ?', key);
}

/** Writes a consistent copy of the whole database to targetPath. Safe while the app runs. */
export function backupTo(db, targetPath) {
  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  if (fs.existsSync(targetPath)) throw new Error(`Backup target already exists: ${targetPath}`);
  db.exec(`VACUUM INTO '${targetPath.replace(/'/g, "''")}'`);
  return targetPath;
}
