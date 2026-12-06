// Test helpers: start the real app on a free port with a fixed clock, a temporary
// folder and (by default) the deterministic demo adapter instead of a model.

import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { startApp, ROOT_DIR } from '../src/start.js';
import { FixedClock } from '../src/clock.js';
import { createDemoAdapter } from '../src/llm/demo-adapter.js';

export const TMP_ROOT = path.join(ROOT_DIR, 'tests', '.tmp');

export const FIXTURE = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, 'fixtures', 'demo-notes.json'), 'utf8'));

export function makeTempDir(label) {
  fs.mkdirSync(TMP_ROOT, { recursive: true });
  return fs.mkdtempSync(path.join(TMP_ROOT, `${label}-`));
}

export function removeDir(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    // Windows may hold a file for a moment; the folder is ignored by Git anyway.
  }
}

/** JSON request with fetch. Unsafe methods always send a JSON body. */
export async function call(base, method, urlPath, body, { headers = {} } = {}) {
  const init = { method, headers: { ...headers } };
  if (method !== 'GET' && method !== 'HEAD') {
    init.headers['content-type'] = init.headers['content-type'] || 'application/json';
    init.body = typeof body === 'string' ? body : JSON.stringify(body === undefined ? {} : body);
  }
  const res = await fetch(base + urlPath, init);
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = null;
  }
  return { status: res.status, body: json, text, headers: res.headers };
}

/** Low-level request, for headers fetch does not let us set (Host, Origin). */
export function raw(port, { method = 'GET', path: urlPath = '/', headers = {}, body = null } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path: urlPath, headers }, (res) => {
      let data = '';
      res.setEncoding('utf8');
      res.on('data', (c) => (data += c));
      res.on('end', () => {
        let json = null;
        try {
          json = JSON.parse(data);
        } catch {
          json = null;
        }
        resolve({ status: res.statusCode, headers: res.headers, text: data, body: json });
      });
    });
    req.on('error', reject);
    if (body !== null) req.write(typeof body === 'string' ? body : JSON.stringify(body));
    req.end();
  });
}

/**
 * Starts the app. Options:
 *   now     ISO time for the fixed clock (default 2026-12-05T09:00:00Z = 14:30 in Asia/Kolkata)
 *   env     extra settings, as in .env
 *   llm     a model adapter; default the demo adapter; null = build it from env (LiteLLM client)
 *   dir     reuse a folder (to test a restart)
 *   app     fields to override on the app object (answerWaitMs, generateWaitMs, retryDelayMs)
 */
export async function boot({ now = '2026-12-05T09:00:00Z', env = {}, llm, dir, clock, app: appOverrides = {}, demo = false } = {}) {
  const workDir = dir || makeTempDir('app');
  const theClock = clock || new FixedClock(now);
  const handle = await startApp({
    env: {
      VRC_DATA_DIR: path.join(workDir, 'data'),
      VRC_LOG_DIR: path.join(workDir, 'logs'),
      VRC_BACKUP_DIR: path.join(workDir, 'backups'),
      VRC_FETCH_TITLES: 'false',
      ...env,
    },
    demo,
    port: 0,
    clock: theClock,
    llm: llm === undefined ? createDemoAdapter() : llm,
    quiet: true,
    startWorker: false,
  });
  Object.assign(handle.app, appOverrides);
  const base = `http://127.0.0.1:${handle.port}`;
  return {
    ...handle,
    clock: theClock,
    dir: workDir,
    base,
    call: (method, urlPath, body, options) => call(base, method, urlPath, body, options),
    raw: (options) => raw(handle.port, options),
    /** Runs every due card-generation job now. */
    drain: () => handle.app.worker.drain(),
    logText: () => {
      const file = path.join(workDir, 'logs', 'vrc.log');
      return fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
    },
  };
}

/** The demo fixture lines as one paste. */
export function fixturePaste() {
  return FIXTURE.lines.join('\n');
}

export async function importFixture(t) {
  const res = await t.call('POST', '/api/import', { url: FIXTURE.video_url, text: fixturePaste(), topic: FIXTURE.topic, title: FIXTURE.title });
  if (res.status !== 200) throw new Error(`import failed: ${res.text}`);
  await t.drain();
  return res.body;
}

/** Answers the current question of a session and returns the response body. */
export async function answerCurrent(t, session, answer, extra = {}) {
  const itemId = session.current_item_id;
  if (!itemId) throw new Error('no current question');
  const body = answer === null ? { dont_know: true, ...extra } : { answer_text: answer, ...extra };
  const res = await t.call('POST', `/api/sessions/${session.id}/items/${itemId}/answer`, body);
  if (res.status !== 200) throw new Error(`answer failed: ${res.status} ${res.text}`);
  return res.body;
}

/** A promise you can resolve from outside: used to hold a model call while the test acts. */
export function gate() {
  let open;
  const promise = new Promise((resolve) => (open = resolve));
  return { promise, open };
}

/** Wraps a model adapter so each call waits for a gate the test opens. */
export function gatedAdapter(inner = createDemoAdapter()) {
  const state = { gates: [], calls: 0 };
  const adapter = {
    ...inner,
    kind: inner.kind,
    label: inner.label,
    isConfigured: inner.isConfigured,
    notConfiguredReason: inner.notConfiguredReason,
    async chatJson(args) {
      state.calls++;
      const g = gate();
      state.gates.push(g);
      await g.promise;
      return inner.chatJson.call(inner, args);
    },
  };
  return { adapter, state, openAll: () => state.gates.forEach((g) => g.open()) };
}

export async function waitUntil(fn, { timeout = 5000, step = 20 } = {}) {
  const start = Date.now();
  for (;;) {
    if (await fn()) return;
    if (Date.now() - start > timeout) throw new Error('waitUntil timed out');
    await new Promise((r) => setTimeout(r, step));
  }
}
