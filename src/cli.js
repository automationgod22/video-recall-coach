// The command line, as a function so both src/server.js and the Windows EXE can run it.
// Options: --demo, --fresh (demo only), --live (demo only), --open, --port N

import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { ROOT_DIR, startApp } from './start.js';
import { loadEnv } from './env.js';
import { ConfigError, describeConfig, loadConfig } from './config.js';

export async function runCli(args = process.argv.slice(2)) {
  const has = (name) => args.includes(name);
  function option(name) {
    const i = args.findIndex((a) => a === name || a.startsWith(`${name}=`));
    if (i < 0) return null;
    return args[i].includes('=') ? args[i].split('=')[1] : args[i + 1];
  }

  const demo = has('--demo');
  const live = has('--live');
  const portArg = option('--port');
  const port = portArg === null ? null : Number(portArg);
  if (port !== null && (!Number.isInteger(port) || port < 1 || port > 65535)) {
    console.error('--port needs a number from 1 to 65535.');
    process.exit(1);
  }

  function openBrowser(url) {
    try {
      if (process.platform === 'win32') {
        spawn('cmd.exe', ['/d', '/s', '/c', `start "" "${url}"`], { detached: true, stdio: 'ignore', windowsVerbatimArguments: true }).unref();
      } else if (process.platform === 'darwin') {
        spawn('open', [url], { detached: true, stdio: 'ignore' }).unref();
      } else {
        spawn('xdg-open', [url], { detached: true, stdio: 'ignore' }).unref();
      }
    } catch {
      // Opening the browser is a convenience only.
    }
  }

  function probe(probePort) {
    return new Promise((resolve) => {
      const req = http.get({ host: '127.0.0.1', port: probePort, path: '/api/health', timeout: 1500 }, (res) => {
        let body = '';
        res.on('data', (chunk) => (body += chunk));
        res.on('end', () => {
          try {
            resolve(JSON.parse(body));
          } catch {
            resolve(null);
          }
        });
      });
      req.on('error', () => resolve(null));
      req.on('timeout', () => {
        req.destroy();
        resolve(null);
      });
    });
  }

  const envFile = path.join(ROOT_DIR, '.env');
  const { env, found } = loadEnv(envFile, process.env);

  let config;
  try {
    config = loadConfig(env, { rootDir: ROOT_DIR, demo, live, portOverride: port });
  } catch (err) {
    if (err instanceof ConfigError) {
      console.error(`Configuration problem: ${err.message}`);
      console.error(`Fix it in ${envFile} and start again.`);
      process.exit(1);
    }
    throw err;
  }

  if (has('--fresh')) {
    if (!demo) {
      console.error('--fresh only works together with --demo. It never touches your real notes.');
      process.exit(1);
    }
    let removed = 0;
    try {
      for (const suffix of ['', '-wal', '-shm']) {
        const file = `${config.dbPath}${suffix}`;
        if (fs.existsSync(file)) {
          fs.rmSync(file);
          removed++;
        }
      }
    } catch (err) {
      if (err && (err.code === 'EBUSY' || err.code === 'EPERM')) {
        console.error('The demo database is open in another window. Stop the demo app there (Ctrl+C), then start the fresh demo again.');
        process.exit(1);
      }
      throw err;
    }
    if (removed) console.log(`Demo database cleared: ${config.dbPath}`);
  }

  let handle;
  try {
    handle = await startApp({ rootDir: ROOT_DIR, env, demo, live, port });
  } catch (err) {
    if (err && err.code === 'EADDRINUSE') {
      const health = await probe(config.port);
      const url = `http://127.0.0.1:${config.port}/`;
      if (health && health.app === 'video-recall-coach') {
        const kind = health.demo ? 'demo mode' : 'the real app';
        console.log(`Video Recall Coach (${kind}) is already running at ${url}`);
        if ((health.demo ? true : false) !== demo) {
          console.log(`Note: that copy is ${kind}. Stop it first (Ctrl+C in its window) if you wanted the other mode.`);
        }
        if (has('--open')) openBrowser(url);
        process.exit(0);
      }
      console.error(`Port ${config.port} is already used by another program. Set ${demo ? 'VRC_DEMO_PORT' : 'VRC_PORT'} in .env to a free port.`);
      process.exit(1);
    }
    if (err instanceof ConfigError) {
      console.error(`Configuration problem: ${err.message}`);
      process.exit(1);
    }
    console.error(`Could not start: ${err && err.message ? err.message : err}`);
    process.exit(1);
  }

  const { app, url } = handle;
  const summary = describeConfig(config);
  const lines = [
    '',
    demo ? 'Video Recall Coach is running in DEMO MODE (separate database, simulated clock).' : 'Video Recall Coach is running.',
    `  Open:       ${url}`,
    `  Database:   ${summary.db}`,
    `  Timezone:   ${summary.timezone}`,
  ];
  if (!found) lines.push(`  Settings:   no .env file yet, using safe defaults (copy .env.example to .env to change them)`);
  if (app.llm.kind === 'demo') lines.push('  Model:      demo adapter (deterministic stand-in, not a real model)');
  else if (app.llm.kind === 'off') lines.push('  Model:      switched off (VRC_LLM_MODE=off). Notes are saved; cards wait.');
  else if (!app.llm.isConfigured()) lines.push(`  Model:      not set up yet. ${app.llm.notConfiguredReason()} Notes are still saved; cards wait.`);
  else lines.push(`  Model:      ${summary.llm_model} via ${summary.llm_base_url} (key ${summary.llm_key})`);
  lines.push(`  Access:     ${summary.auth}${config.host !== '127.0.0.1' ? `, listening on ${config.host}` : ''}`);
  lines.push(`  Reminders:  ${summary.notifications}${config.notificationsEnabled && config.publicBaseUrlProblem ? ` (but ${config.publicBaseUrlProblem})` : ''}`);
  lines.push('  Stop:       press Ctrl+C in this window.', '');
  console.log(lines.join('\n'));

  if (has('--open')) openBrowser(url);

  let stopping = false;
  async function shutdown(signal) {
    if (stopping) return;
    stopping = true;
    console.log(`\nStopping (${signal})...`);
    try {
      await handle.close();
    } finally {
      process.exit(0);
    }
  }
  process.on('SIGINT', () => shutdown('Ctrl+C'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGBREAK', () => shutdown('window closed'));
}
