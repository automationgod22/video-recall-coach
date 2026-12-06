// Runs the two n8n workflow files for real, inside a throwaway n8n container, and checks
// what they do. Nothing here touches your own n8n, your notes or Telegram:
//   - the app runs inside this script with a temporary folder, a test token, a test clock
//     and the demo adapter (no model is called),
//   - "Telegram" is a fake Bot API server on this computer: the test credential's Base URL
//     points at it, so no message can reach a real chat,
//   - n8n runs in a NEW container made from your local n8n image. It is removed at the end.
//
// Usage:  npm run n8n-check
//         node scripts/n8n-check.js [--image n8nio/n8n:latest] [--keep]
//   --image  the local n8n image to use (default n8nio/n8n:latest; it is never pulled)
//   --keep   leave the container running afterwards, to look at it in a browser

import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { ROOT_DIR, startApp } from '../src/start.js';
import { FixedClock } from '../src/clock.js';
import { createDemoAdapter } from '../src/llm/demo-adapter.js';

const args = process.argv.slice(2);
const option = (name, fallback) => {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
};
const IMAGE = option('--image', 'n8nio/n8n:latest');
const KEEP = args.includes('--keep');

const CONTAINER = `vrc-n8n-check-${crypto.randomBytes(3).toString('hex')}`;
const APP_TOKEN = crypto.randomBytes(24).toString('hex');
const BOT_TOKEN = '123456789:CHECK-not-a-real-bot-token';
const CHAT = '4242';
const PUBLIC_URL = 'https://vrc-check.example-tailnet.ts.net';
const CAPTURE_ID = 'VrcCheckCapture1';
const REMINDER_ID = 'VrcCheckReminder';

const results = [];
function check(label, ok, detail = '') {
  results.push({ label, ok: Boolean(ok) });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${!ok && detail ? `\n      ${detail}` : ''}`);
}

// Asynchronous on purpose: the app under test runs in this same process, and a blocking
// call would freeze it while n8n is waiting for its answer.
function docker(dockerArgs, { timeout = 300_000 } = {}) {
  return new Promise((resolve) => {
    const child = spawn('docker', dockerArgs, { windowsHide: true });
    let out = '';
    let err = '';
    child.stdout.setEncoding('utf8').on('data', (d) => (out += d));
    child.stderr.setEncoding('utf8').on('data', (d) => (err += d));
    const timer = setTimeout(() => child.kill(), timeout);
    child.on('error', (error) => {
      clearTimeout(timer);
      resolve({ code: null, out, err, error });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, out, err });
    });
  });
}

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitFor(fn, { timeout = 60_000, step = 250, label = 'condition' } = {}) {
  const start = Date.now();
  for (;;) {
    const value = await fn();
    if (value) return value;
    if (Date.now() - start > timeout) throw new Error(`Timed out waiting for ${label}.`);
    await sleep(step);
  }
}

/** A stand-in for api.telegram.org: records what n8n sends and answers like Telegram. */
function startFakeTelegram() {
  const state = { webhook: null, messages: [], loseAckNext: false };
  const server = http.createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const reply = (status, data) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(data));
    };
    const url = new URL(req.url, 'http://fake');
    const m = /^\/bot([^/]+)\/(\w+)$/.exec(decodeURIComponent(url.pathname));
    if (!m || m[1] !== BOT_TOKEN) return reply(401, { ok: false, error_code: 401, description: 'Unauthorized' });
    let params = Object.fromEntries(url.searchParams);
    if (body) {
      try {
        params = { ...params, ...JSON.parse(body) };
      } catch {
        params = { ...params, ...Object.fromEntries(new URLSearchParams(body)) };
      }
    }
    switch (m[2]) {
      case 'getMe':
        return reply(200, { ok: true, result: { id: 1, is_bot: true, first_name: 'VRC check', username: 'vrc_check_bot' } });
      case 'getWebhookInfo':
        return reply(200, { ok: true, result: { url: state.webhook ? state.webhook.url : '', pending_update_count: 0 } });
      case 'setWebhook':
        state.webhook = params;
        return reply(200, { ok: true, result: true, description: 'Webhook was set' });
      case 'deleteWebhook':
        state.webhook = null;
        return reply(200, { ok: true, result: true });
      case 'sendMessage': {
        const message = {
          message_id: 900 + state.messages.length + 1,
          chat_id: String(params.chat_id),
          text: String(params.text || ''),
          parse_mode: params.parse_mode,
          reply_to_message_id: params.reply_to_message_id !== undefined ? Number(params.reply_to_message_id) : undefined,
        };
        state.messages.push(message);
        if (state.loseAckNext) {
          // Telegram accepted the message, but the answer never reaches n8n.
          state.loseAckNext = false;
          req.socket.destroy();
          return undefined;
        }
        return reply(200, {
          ok: true,
          result: { message_id: message.message_id, date: Math.floor(Date.now() / 1000), chat: { id: Number(params.chat_id), type: 'private' }, text: message.text },
        });
      }
      default:
        return reply(200, { ok: true, result: true });
    }
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({ state, port: server.address().port, close: () => new Promise((r) => server.close(() => r())) }));
  });
}

/** The repository's workflow, with the test addresses and chat id filled in. */
function testCopy(file, { id, appUrl, chatField }) {
  const wf = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, 'n8n', file), 'utf8'));
  wf.id = id;
  const settings = wf.nodes.find((n) => n.name === 'Settings');
  for (const a of settings.parameters.assignments.assignments) {
    if (a.name === 'app_url') a.value = appUrl;
    if (a.name === chatField) a.value = CHAT;
  }
  return wf;
}

async function main() {
  console.log('Video Recall Coach: n8n workflow check (throwaway container, fake Telegram, temporary data)\n');

  const version = await docker(['version', '--format', '{{.Server.Version}}'], { timeout: 30_000 });
  if (version.code !== 0) {
    console.error('Docker is not running (or not installed). Start Docker Desktop and run the check again.');
    process.exit(2);
  }
  if ((await docker(['image', 'inspect', IMAGE], { timeout: 30_000 })).code !== 0) {
    console.error(`The image ${IMAGE} is not on this computer. This check never downloads it; pull it yourself first: docker pull ${IMAGE}`);
    process.exit(2);
  }
  const n8nVersion = (await docker(['run', '--rm', IMAGE, '--version'], { timeout: 120_000 })).out.trim().split(/\r?\n/).pop();
  console.log(`n8n image: ${IMAGE} (version ${n8nVersion || 'unknown'})`);

  const tmpRoot = path.join(ROOT_DIR, 'tests', '.tmp');
  fs.mkdirSync(tmpRoot, { recursive: true });
  const workDir = fs.mkdtempSync(path.join(tmpRoot, 'n8n-check-'));
  const mountDir = path.join(workDir, 'n8n-files');
  fs.mkdirSync(mountDir);

  const clock = new FixedClock('2026-12-05T09:00:00Z'); // 14:30 in Asia/Kolkata
  let handle = await startApp({
    env: {
      VRC_DATA_DIR: path.join(workDir, 'data'),
      VRC_LOG_DIR: path.join(workDir, 'logs'),
      VRC_BACKUP_DIR: path.join(workDir, 'backups'),
      VRC_FETCH_TITLES: 'false',
      VRC_AUTH_TOKEN: APP_TOKEN,
      VRC_NOTIFICATIONS_ENABLED: 'true',
      VRC_PUBLIC_BASE_URL: PUBLIC_URL,
      VRC_TELEGRAM_ALLOWED_CHAT_IDS: CHAT,
    },
    port: 0,
    clock,
    llm: createDemoAdapter(),
    quiet: true,
    startWorker: false,
  });
  const appPort = handle.port;
  const api = async (method, urlPath, body) => {
    const res = await fetch(`http://127.0.0.1:${appPort}${urlPath}`, {
      method,
      headers: { authorization: `Bearer ${APP_TOKEN}`, ...(body ? { 'content-type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    return res.json();
  };

  const fixture = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, 'fixtures', 'demo-notes.json'), 'utf8'));
  await api('POST', '/api/import', { url: fixture.video_url, text: fixture.lines.join('\n'), topic: fixture.topic, title: fixture.title });
  await handle.app.worker.drain();
  console.log(`App: test copy on 127.0.0.1:${appPort} with 3 demonstration cards, first due 2026-12-06\n`);

  const tg = await startFakeTelegram();
  const n8nPort = await freePort();
  const appUrl = `http://host.docker.internal:${appPort}`;

  fs.writeFileSync(path.join(mountDir, 'capture.json'), JSON.stringify(testCopy('telegram-capture.workflow.json', { id: CAPTURE_ID, appUrl, chatField: 'allowed_chat_id' })));
  const reminder = testCopy('daily-reminder.workflow.json', { id: REMINDER_ID, appUrl, chatField: 'chat_id' });
  // `n8n execute` starts a workflow from a Manual Trigger, so the test copy gets one next to
  // the schedule. Everything after "Settings" is exactly the file in the repository.
  reminder.nodes.push({ parameters: {}, id: 'b0b0b0b0-0000-4000-8000-00000000c0de', name: 'Run now (check only)', type: 'n8n-nodes-base.manualTrigger', typeVersion: 1, position: [0, 200] });
  reminder.connections['Run now (check only)'] = { main: [[{ node: 'Settings', type: 'main', index: 0 }]] };
  fs.writeFileSync(path.join(mountDir, 'reminder.json'), JSON.stringify(reminder));
  // Credentials get their own ids. The workflows refer to them by name, as they will in your n8n.
  fs.writeFileSync(
    path.join(mountDir, 'credentials.json'),
    JSON.stringify([
      { id: 'VrcCheckBotCred1', name: 'Video Recall Coach Bot', type: 'telegramApi', data: { accessToken: BOT_TOKEN, baseUrl: `http://host.docker.internal:${tg.port}` } },
      { id: 'VrcCheckApiCred1', name: 'Video Recall Coach API', type: 'httpHeaderAuth', data: { name: 'Authorization', value: `Bearer ${APP_TOKEN}` } },
    ]),
  );

  let failedEarly = null;
  try {
    const started = await docker([
      'run', '-d', '--name', CONTAINER,
      '-p', `127.0.0.1:${n8nPort}:5678`,
      '-e', `N8N_ENCRYPTION_KEY=${crypto.randomBytes(24).toString('hex')}`,
      '-e', 'GENERIC_TIMEZONE=Asia/Kolkata',
      '-e', 'TZ=Asia/Kolkata',
      '-e', `WEBHOOK_URL=http://127.0.0.1:${n8nPort}/`,
      '-e', 'N8N_DIAGNOSTICS_ENABLED=false',
      '-e', 'N8N_PERSONALIZATION_ENABLED=false',
      '-e', 'N8N_VERSION_NOTIFICATIONS_ENABLED=false',
      '--mount', `type=bind,source=${mountDir},target=/check,readonly`,
      '--entrypoint', 'sh',
      IMAGE,
      '-c',
      `n8n import:credentials --input=/check/credentials.json && n8n import:workflow --input=/check/capture.json && n8n import:workflow --input=/check/reminder.json && n8n publish:workflow --id=${CAPTURE_ID} && exec n8n start`,
    ]);
    if (started.code !== 0) throw new Error(`Could not start the n8n container: ${started.err.trim()}`);
    console.log(`n8n: throwaway container ${CONTAINER} on 127.0.0.1:${n8nPort} (importing and starting, this takes a minute)`);

    await waitFor(
      async () => {
        if (tg.state.webhook) return true;
        const running = (await docker(['inspect', '-f', '{{.State.Running}}', CONTAINER], { timeout: 30_000 })).out.trim();
        if (running !== 'true') throw new Error('The n8n container stopped during start-up.');
        return false;
      },
      { timeout: 300_000, step: 2000, label: 'n8n to register the Telegram webhook' },
    );

    // 1. Import and activation
    const exported = await docker(['exec', CONTAINER, 'n8n', 'export:workflow', `--id=${CAPTURE_ID}`, '--output=/tmp/capture-export.json'], { timeout: 180_000 });
    const exportedJson = exported.code === 0 ? (await docker(['exec', CONTAINER, 'cat', '/tmp/capture-export.json'])).out : '';
    let linked = false;
    try {
      const wf = [].concat(JSON.parse(exportedJson))[0];
      linked = wf.nodes.find((n) => n.name === 'Telegram message').credentials.telegramApi.id === 'VrcCheckBotCred1' && wf.nodes.find((n) => n.name === 'Save note in app').credentials.httpHeaderAuth.id === 'VrcCheckApiCred1';
    } catch {
      linked = false;
    }
    check('Import: n8n linked both credentials by their names', linked);
    const hook = tg.state.webhook;
    check('Publish: the Telegram trigger registered its webhook, for messages only, with a secret', hook && /\/webhook\//.test(hook.url) && JSON.stringify(hook.allowed_updates) === '["message"]' && hook.secret_token);
    const webhookUrl = hook.url;

    const sendUpdate = async (update) => {
      const res = await fetch(webhookUrl, { method: 'POST', headers: { 'content-type': 'application/json', 'x-telegram-bot-api-secret-token': hook.secret_token }, body: JSON.stringify(update) });
      return res.status;
    };
    const tgMessage = (updateId, chatId, messageId, text) => ({
      update_id: updateId,
      message: { message_id: messageId, from: { id: Number(chatId), is_bot: false, first_name: 'Check' }, chat: { id: Number(chatId), type: 'private' }, date: Math.floor(Date.now() / 1000), text },
    });
    const notesTotal = async () => (await api('GET', '/api/notes')).total;
    const nextMessage = (count) => waitFor(() => tg.state.messages.length > count && tg.state.messages[count], { timeout: 90_000, label: 'a Telegram reply' });

    // 2. Telegram capture
    const before = await notesTotal();
    let count = tg.state.messages.length;
    const status = await sendUpdate(tgMessage(7001, CHAT, 11, 'https://youtu.be/VRCdemo0003?t=95 keep the seed fixed when comparing prompts'));
    const saved = await nextMessage(count);
    count = tg.state.messages.length;
    const notes = (await api('GET', '/api/notes?q=comparing')).notes || [];
    const telegramNote = notes.find((n) => n.capture_source === 'telegram');
    check(
      'Capture: one Telegram message became one complete note at 01:35',
      status === 200 && (await notesTotal()) === before + 1 && telegramNote && telegramNote.timestamp_seconds === 95 && telegramNote.text === 'keep the seed fixed when comparing prompts',
      `status ${status}, notes ${before} -> ${await notesTotal()}`,
    );
    check(
      'Capture: the bot replied in the same chat, to that message, in HTML, saying what was saved',
      saved.chat_id === CHAT && saved.reply_to_message_id === 11 && saved.parse_mode === 'HTML' && saved.text.startsWith('<b>Saved at 01:35.</b>') && !/localhost|127\.0\.0\.1/.test(saved.text),
      JSON.stringify(saved),
    );

    await sendUpdate(tgMessage(7001, CHAT, 11, 'https://youtu.be/VRCdemo0003?t=95 keep the seed fixed when comparing prompts'));
    const again = await nextMessage(count);
    count = tg.state.messages.length;
    check('Capture: the same update delivered twice is saved once (the bot repeats the same reply)', (await notesTotal()) === before + 1 && again.text === saved.text);

    await sendUpdate(tgMessage(7002, '999', 12, 'https://youtu.be/VRCdemo0003?t=200 a stranger writes to the bot'));
    await sendUpdate(tgMessage(7003, CHAT, 13, 'https://youtu.be/VRCdemo0004 lower the denoise for small fixes'));
    const draft = await nextMessage(count);
    await sleep(3000);
    count = tg.state.messages.length;
    check('Capture: a message from another chat is ignored (no note, no reply)', !tg.state.messages.some((m) => m.chat_id === '999') && (await notesTotal()) === before + 2);
    check(
      'Capture: a message without a timestamp is kept as a draft with a precise correction and a phone link',
      draft.reply_to_message_id === 13 && /No timestamp found/.test(draft.text) && draft.text.includes(`href="${PUBLIC_URL}/#/note/`),
      draft.text,
    );

    // 3. Daily reminder (run with `n8n execute`, one run = one n8n execution id)
    const runReminder = async () => {
      const r = await docker(['exec', '-e', 'N8N_RUNNERS_BROKER_PORT=5691', CONTAINER, 'n8n', 'execute', `--id=${REMINDER_ID}`, '--rawOutput'], { timeout: 240_000 });
      // A failed execution prints its error as JSON; keep the useful part for the report.
      const text = `${r.out}\n${r.err}`;
      const messages = [...text.matchAll(/"message":\s*"([^"]{1,300})"/g)].map((m) => m[1]);
      r.summary = `exit ${r.code}${messages.length ? `: ${[...new Set(messages)].slice(0, 3).join(' | ')}` : ''}`;
      if (process.env.VRC_CHECK_VERBOSE) console.log(text.slice(-3000));
      return r;
    };
    const claims = async () => (await api('GET', '/api/reminders')).reminders;

    let run = await runReminder(); // 5 December, 14:30: nothing is due yet
    check('Reminder: on a day with nothing due, nothing is sent', tg.state.messages.length === count && (await claims()).length === 0, run.summary);

    clock.set('2026-12-06T02:30:00Z'); // 6 December, 08:00 in Asia/Kolkata
    run = await runReminder();
    const reminderMsg = tg.state.messages[count];
    const afterFirst = await claims();
    check(
      'Reminder: on a due day one message goes out, with the phone link to Today',
      tg.state.messages.length === count + 1 &&
        reminderMsg.chat_id === CHAT &&
        reminderMsg.parse_mode === 'HTML' &&
        reminderMsg.text.includes('3 questions are ready to review.') &&
        reminderMsg.text.includes(`href="${PUBLIC_URL}/#/today"`) &&
        !/localhost|127\.0\.0\.1/.test(reminderMsg.text),
      run.summary,
    );
    check('Reminder: n8n confirmed delivery with the Telegram message id', afterFirst.length === 1 && afterFirst[0].status === 'sent' && afterFirst[0].delivery_ref === String(reminderMsg && reminderMsg.message_id), JSON.stringify(afterFirst));
    count = tg.state.messages.length;

    await runReminder(); // the same day, a second run (a restart or a repeated trigger)
    check('Reminder: a second run on the same day sends nothing', tg.state.messages.length === count && (await claims()).length === 1);

    clock.set('2026-12-07T02:30:00Z'); // 7 December: Telegram accepts, the acknowledgement is lost
    tg.state.loseAckNext = true;
    run = await runReminder();
    const lost = await claims();
    check('Reminder: when the acknowledgement is lost, the message went out once and the day stays claimed', tg.state.messages.length === count + 1 && lost[0].local_day === '2026-12-07' && lost[0].status === 'claimed', JSON.stringify(lost[0]));
    count = tg.state.messages.length;
    await runReminder();
    check('Reminder: the run after a lost acknowledgement sends nothing (at most one message a day)', tg.state.messages.length === count);

    // 4. The app is not running
    await handle.close();
    handle = null;
    await sendUpdate(tgMessage(7004, CHAT, 14, 'https://youtu.be/VRCdemo0003?t=300 use the refiner only at the end'));
    const down = await nextMessage(count);
    check('Capture: when the app is not running, the bot says the note was not saved', down.reply_to_message_id === 14 && down.text.startsWith('Not saved: Video Recall Coach did not answer.'), down.text);
  } catch (err) {
    failedEarly = err;
  } finally {
    if (failedEarly) {
      console.error(`\nThe check stopped: ${failedEarly.message}`);
      const logs = await docker(['logs', '--tail', '60', CONTAINER], { timeout: 30_000 });
      if (logs.out || logs.err) console.error(`Last n8n log lines:\n${(logs.out + logs.err).trim()}`);
    }
    if (KEEP) console.log(`\nContainer left running: ${CONTAINER} at http://127.0.0.1:${n8nPort}/ (remove it with: docker rm -f ${CONTAINER})`);
    else await docker(['rm', '-f', CONTAINER], { timeout: 60_000 });
    await tg.close();
    if (handle) await handle.close();
    fs.rmSync(workDir, { recursive: true, force: true });
  }

  const failed = results.filter((r) => !r.ok).length + (failedEarly ? 1 : 0);
  console.log(`\n${results.length - results.filter((r) => !r.ok).length} passed, ${failed} failed.`);
  console.log('Telegram was a fake server on this computer: no real message was sent. Live delivery still needs your own bot (see n8n/README.md).');
  process.exit(failed ? 1 : 0);
}

main().catch(async (err) => {
  console.error(err && err.stack ? err.stack : err);
  await docker(['rm', '-f', CONTAINER], { timeout: 60_000 });
  process.exit(1);
});
