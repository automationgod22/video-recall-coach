// Entry point of the Windows EXE (a Node.js single executable application).
// The EXE carries the app's files inside it. On start it unpacks them to
// %LOCALAPPDATA%\VideoRecallCoach (only when they changed), then runs the same
// command line as `node src/server.js`. Your notes, .env, backups and logs live in
// that folder too and are never overwritten by an update.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createRequire } = require('node:module');
const { spawnSync } = require('node:child_process');
const sea = require('node:sea');

// Keep the window open after an error, so the message can be read.
process.on('exit', (code) => {
  if (code !== 0) {
    console.log('');
    spawnSync('cmd.exe', ['/d', '/c', 'pause'], { stdio: 'inherit' });
  }
});

const bundle = JSON.parse(sea.getAsset('app.json', 'utf8'));
const home = process.env.VRC_HOME || path.join(process.env.LOCALAPPDATA || os.homedir(), 'VideoRecallCoach');
fs.mkdirSync(home, { recursive: true });

const marker = path.join(home, '.app-version');
let installed = '';
try {
  installed = fs.readFileSync(marker, 'utf8').trim();
} catch {
  installed = '';
}
if (installed !== bundle.version) {
  // Program folders are replaced as a whole; data\, backups\, logs\ and .env are never touched.
  for (const dir of bundle.ownedDirs) fs.rmSync(path.join(home, dir), { recursive: true, force: true });
  for (const [rel, base64] of Object.entries(bundle.files)) {
    const target = path.join(home, rel);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, Buffer.from(base64, 'base64'));
  }
  fs.writeFileSync(marker, bundle.version);
}

console.log(`Video Recall Coach ${bundle.appVersion}`);
console.log(`App folder (settings in .env, notes in data\\): ${home}`);
process.chdir(home);

const args = process.argv.slice(2);
const noOpen = args.includes('--no-open');
const cliArgs = args.filter((a) => a !== '--no-open');
if (!noOpen && !cliArgs.includes('--open')) cliArgs.push('--open');

const appRequire = createRequire(path.join(home, 'package.json'));
const { runCli } = appRequire('./src/cli.js');
runCli(cliArgs).catch((err) => {
  console.error(`Could not start: ${err && err.message ? err.message : err}`);
  process.exit(1);
});
