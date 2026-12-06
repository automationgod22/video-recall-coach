// Builds and starts the whole app: config, database, model client, worker, web server.
// Used by src/server.js (the command line) and by the tests, which pass their own
// clock, model adapter and temporary folders.

import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig } from './config.js';
import { createLogger } from './log.js';
import { getMeta, migrate, openDatabase } from './db.js';
import { OffsetClock, SystemClock } from './clock.js';
import { buildLlm, createApp } from './app.js';
import { createRoutes } from './routes.js';
import { closeServer, createHttpServer, listen } from './http.js';

export const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export async function startApp({
  rootDir = ROOT_DIR,
  env = {},
  demo = false,
  live = false,
  port = null,
  clock = null,
  llm = null,
  quiet = false,
  fetchImpl,
  startWorker = true,
  workerIntervalMs = 15_000,
} = {}) {
  const config = loadConfig(env, { rootDir, demo, live, portOverride: port });
  const log = createLogger({ dir: config.logDir, secrets: [config.authToken, config.llm.apiKey], quiet });
  const db = openDatabase(config.dbPath);
  let app;
  try {
    migrate(db, path.join(rootDir, 'migrations'), log);
    const theClock = clock || (config.demo ? new OffsetClock(Number(getMeta(db, 'dev_clock_offset_ms') || 0)) : new SystemClock());
    const theLlm = llm || buildLlm(config, { redact: log.redact, fetchImpl });
    if (theLlm.kind === 'demo' && config.devTools && getMeta(db, 'dev_llm_offline') === '1') theLlm.offline = true;
    app = createApp({ config, db, clock: theClock, llm: theLlm, log, fetchImpl });
    app.grader.recoverInterrupted();
    if (startWorker) app.worker.start(workerIntervalMs);
    else app.worker.recoverInterrupted();
  } catch (err) {
    db.close();
    throw err;
  }

  const server = createHttpServer(app, createRoutes(app));
  let boundPort;
  try {
    boundPort = await listen(server, config.host, config.port);
  } catch (err) {
    await app.worker.stop();
    db.close();
    throw err;
  }
  const displayHost = config.host === '0.0.0.0' || config.host === '::' ? '127.0.0.1' : config.host.includes(':') ? `[${config.host}]` : config.host;
  const url = `http://${displayHost}:${boundPort}/`;
  log.info('app.started', { url, demo: config.demo ? 1 : 0, llm: app.llm.label(), db: config.dbPath });

  let closed = false;
  return {
    app,
    config,
    server,
    port: boundPort,
    url,
    async close() {
      if (closed) return;
      closed = true;
      await app.worker.stop();
      let timer;
      await Promise.race([app.grader.idle(), new Promise((resolve) => (timer = setTimeout(resolve, 2000)))]);
      clearTimeout(timer);
      await closeServer(server);
      db.close();
      log.info('app.stopped', {});
    },
  };
}
