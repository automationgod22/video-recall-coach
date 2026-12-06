// Builds dist/VideoRecallCoach.exe: one Windows program that needs nothing installed.
// It is the Node.js running this script with the app's files packed inside
// (a Node.js "single executable application"). Run on Windows: npm run build:exe

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { ROOT_DIR } from '../src/start.js';

if (process.platform !== 'win32') {
  console.error('Build the EXE on Windows.');
  process.exit(1);
}

const INCLUDE = ['src', 'public', 'migrations', 'fixtures', 'docs', 'n8n', '.env.example', 'README.md', 'package.json'];
const OWNED_DIRS = ['src', 'public', 'migrations', 'fixtures', 'docs', 'n8n'];
const build = path.join(ROOT_DIR, 'build');
const dist = path.join(ROOT_DIR, 'dist');
fs.rmSync(build, { recursive: true, force: true });
fs.mkdirSync(build, { recursive: true });
fs.mkdirSync(dist, { recursive: true });

const files = {};
function add(rel) {
  const full = path.join(ROOT_DIR, rel);
  if (fs.statSync(full).isDirectory()) {
    for (const name of fs.readdirSync(full).sort()) add(path.join(rel, name));
  } else {
    files[rel.split(path.sep).join('/')] = fs.readFileSync(full).toString('base64');
  }
}
INCLUDE.forEach(add);

const pkg = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, 'package.json'), 'utf8'));
const version = crypto.createHash('sha256').update(JSON.stringify(files)).digest('hex').slice(0, 16);
fs.writeFileSync(path.join(build, 'app.json'), JSON.stringify({ appVersion: pkg.version, version, ownedDirs: OWNED_DIRS, files }));
fs.copyFileSync(path.join(ROOT_DIR, 'packaging', 'sea-main.cjs'), path.join(build, 'sea-main.cjs'));
fs.writeFileSync(
  path.join(build, 'sea-config.json'),
  JSON.stringify({ main: 'sea-main.cjs', output: 'sea-prep.blob', disableExperimentalSEAWarning: true, useCodeCache: false, assets: { 'app.json': 'app.json' } }),
);

console.log(`Packing ${Object.keys(files).length} files (content version ${version})`);
execFileSync(process.execPath, ['--experimental-sea-config', 'sea-config.json'], { cwd: build, stdio: 'inherit' });

const exe = path.join(dist, 'VideoRecallCoach.exe');
fs.rmSync(exe, { force: true });
fs.copyFileSync(process.execPath, exe);
execFileSync(
  'npx',
  ['postject@1.0.0-alpha.6', `"${exe}"`, 'NODE_SEA_BLOB', `"${path.join(build, 'sea-prep.blob')}"`, '--sentinel-fuse', 'NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2'],
  { stdio: 'inherit', shell: true },
);
console.log(`Built ${exe} (${Math.round(fs.statSync(exe).size / 1048576)} MB, Node ${process.version})`);
