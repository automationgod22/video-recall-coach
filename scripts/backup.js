// Writes a backup: a full copy of the database plus a JSON export, into backups/.
// Safe while the app is running (SQLite makes a consistent copy).
//
// Usage:  npm run backup             your real notes (data/recall.db)
//         npm run backup -- --demo   the demo database (data/demo.db)

import fs from 'node:fs';
import path from 'node:path';
import { ROOT_DIR } from '../src/start.js';
import { loadEnv } from '../src/env.js';
import { ConfigError, loadConfig } from '../src/config.js';
import { openDatabase } from '../src/db.js';
import { SystemClock } from '../src/clock.js';
import { writeBackup } from '../src/exporter.js';

const demo = process.argv.includes('--demo');
const { env } = loadEnv(path.join(ROOT_DIR, '.env'), process.env);
let config;
try {
  config = loadConfig(env, { rootDir: ROOT_DIR, demo });
} catch (err) {
  if (err instanceof ConfigError) {
    console.error(`Configuration problem: ${err.message}`);
    process.exit(1);
  }
  throw err;
}

if (!fs.existsSync(config.dbPath)) {
  console.error(`There is no database yet at ${config.dbPath}, so there is nothing to back up.`);
  process.exit(1);
}

const db = openDatabase(config.dbPath);
try {
  const result = writeBackup({ db, config, clock: new SystemClock(), log: null });
  const counts = JSON.parse(fs.readFileSync(result.export, 'utf8')).counts;
  console.log(`Backup written${demo ? ' (demo database)' : ''}:`);
  console.log(`  Database copy: ${result.database}`);
  console.log(`  JSON export:   ${result.export}`);
  console.log(`  Contains ${counts.notes} notes, ${counts.cards} cards, ${counts.attempts} answers.`);
  console.log('To restore, see "Backup and recovery" in README.md.');
} finally {
  db.close();
}
