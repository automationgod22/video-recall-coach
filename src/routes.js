// HTTP routes. Each handler checks its ids and hands the work to a service module;
// all rules live in those modules, not here.

import fs from 'node:fs';
import path from 'node:path';
import { Reply } from './http.js';
import { get, setMeta } from './db.js';
import { badRequest, conflict, notFound } from './errors.js';
import { createNote, deleteNote, getCaptureContext, getNoteDetail, getNoteView, importLines, listNotes, updateNote } from './notes.js';
import { enqueueGeneration, retryWaitingNotes } from './jobs.js';
import { acceptCard, createCardByHuman, setCardStatus, updateCardByHuman } from './cards.js';
import { abandonSession, getActiveSessionId, getToday, requestRegrade, selfGrade, sessionView, startSession, submitAnswer } from './review.js';
import { captureFromTelegram } from './telegram.js';
import { claimReminder, confirmReminder, listReminders } from './reminders.js';
import { buildExport, writeBackup } from './exporter.js';
import { localDay, localTime } from './time.js';
import { MS } from './clock.js';

export const VERSION = '0.1.0';

function intParam(value, what) {
  const n = Number(value);
  if (!Number.isSafeInteger(n) || n < 1) throw notFound(what);
  return n;
}

/** Waits for a promise, but never longer than ms. Never throws. */
function waitFor(promise, ms) {
  if (!promise || !(ms > 0)) return Promise.resolve();
  let timer;
  return Promise.race([
    Promise.resolve(promise).catch(() => {}),
    new Promise((resolve) => {
      timer = setTimeout(resolve, ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

function pick(body, keys) {
  const out = {};
  for (const key of keys) if (body[key] !== undefined) out[key] = body[key];
  return out;
}

export function metaView(app) {
  const { config, clock, llm } = app;
  const now = clock.now();
  return {
    app: 'Video Recall Coach',
    version: VERSION,
    demo: config.demo,
    dev_tools: config.devTools,
    timezone: config.timezone,
    today: localDay(now, config.timezone),
    local_time: localTime(now, config.timezone),
    session_size: config.sessionSize,
    auth_required: Boolean(config.authToken),
    llm: {
      mode: llm.kind,
      label: llm.label(),
      configured: llm.isConfigured(),
      problem: llm.isConfigured() ? null : llm.notConfiguredReason(),
      grading: config.llm.grading,
      offline: llm.kind === 'demo' ? Boolean(llm.offline) : null,
      base_url: llm.kind === 'litellm' ? config.llm.baseUrl : null,
    },
    notifications: {
      enabled: config.notificationsEnabled,
      public_base_url: config.publicBaseUrl || null,
      public_base_url_problem: config.publicBaseUrlProblem,
    },
    telegram_chat_check: config.telegramAllowedChatIds.length > 0,
    storage: { database: config.dbPath, backups: config.backupDir },
    clock: config.devTools ? { now: now.toISOString(), offset_ms: typeof clock.offsetMs === 'number' ? clock.offsetMs : null } : null,
  };
}

function demoFixture(app) {
  const file = path.join(app.config.rootDir, 'fixtures', 'demo-notes.json');
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

export function createRoutes(app) {
  const { config } = app;

  const routes = [
    ['GET', '/api/health', () => ({ ok: true, app: 'video-recall-coach', version: VERSION, demo: config.demo })],
    ['GET', '/api/meta', ({ app: a }) => metaView(a)],
    ['GET', '/api/today', ({ app: a }) => getToday(a)],

    // ---- Review sessions ----------------------------------------------------------
    [
      'POST',
      '/api/sessions',
      ({ app: a, body }) => {
        const kind = body.kind || 'scheduled';
        const cardId = body.card_id === undefined || body.card_id === null ? null : intParam(body.card_id, 'Card');
        const result = startSession(a, { kind, cardId });
        return { resumed: result.resumed, session: sessionView(a, result.sessionId) };
      },
    ],
    [
      'GET',
      '/api/sessions/active',
      ({ app: a }) => {
        const id = getActiveSessionId(a);
        return { session: id ? sessionView(a, id) : null };
      },
    ],
    ['GET', '/api/sessions/:id', ({ app: a, params }) => sessionView(a, intParam(params.id, 'Review session'))],
    [
      'POST',
      '/api/sessions/:id/items/:itemId/answer',
      async ({ app: a, params, body }) => {
        const sessionId = intParam(params.id, 'Review session');
        const itemId = intParam(params.itemId, 'Question');
        const result = submitAnswer(a, sessionId, itemId, body);
        if (result.startModel) await waitFor(a.grader.start(result.attemptId), a.answerWaitMs);
        return { attempt_id: result.attemptId, duplicate: result.duplicate, session: sessionView(a, sessionId) };
      },
    ],
    [
      'POST',
      '/api/sessions/:id/abandon',
      ({ app: a, params }) => {
        const sessionId = intParam(params.id, 'Review session');
        const result = abandonSession(a, sessionId);
        return { changed: result.changed, session: sessionView(a, sessionId) };
      },
    ],
    [
      'POST',
      '/api/attempts/:id/self-grade',
      ({ app: a, params, body }) => {
        const result = selfGrade(a, intParam(params.id, 'Attempt'), body);
        return { changed: result.changed, session: sessionView(a, result.sessionId) };
      },
    ],
    [
      'POST',
      '/api/attempts/:id/regrade',
      async ({ app: a, params }) => {
        const attemptId = intParam(params.id, 'Attempt');
        const result = requestRegrade(a, attemptId);
        if (result.started) await waitFor(a.grader.start(attemptId), a.answerWaitMs);
        return { started: result.started, session: sessionView(a, result.sessionId) };
      },
    ],

    // ---- Capture and notes ------------------------------------------------------------
    ['GET', '/api/capture/context', ({ app: a }) => getCaptureContext(a)],
    [
      'POST',
      '/api/notes',
      ({ app: a, body }) => {
        const result = createNote(a, {
          url: body.url,
          timestamp: body.timestamp,
          text: body.text,
          topic: body.topic,
          title: body.title,
          clientRequestId: body.client_request_id,
          source: 'web',
        });
        if (result.created) a.afterCapture([result.videoId]);
        const c = result.capture;
        return {
          created: result.created,
          duplicate: result.duplicate,
          note: getNoteView(a, result.noteId),
          capture: { timestamp_source: c.timestampSource, conflict: c.conflict, url_error: c.urlError, url_warning: c.urlWarning },
        };
      },
    ],
    [
      'GET',
      '/api/notes',
      ({ app: a, query }) =>
        listNotes(a, { q: query.get('q') || '', filter: query.get('filter') || 'all', limit: query.get('limit') || 100, offset: query.get('offset') || 0 }),
    ],
    ['GET', '/api/notes/:id', ({ app: a, params }) => getNoteDetail(a, intParam(params.id, 'Note'))],
    [
      'PATCH',
      '/api/notes/:id',
      ({ app: a, params, body }) => {
        const id = intParam(params.id, 'Note');
        const result = updateNote(a, id, pick(body, ['url', 'timestamp', 'text', 'topic', 'title']));
        if (result.queued || result.videoId) a.afterCapture([result.videoId]);
        return { ...getNoteDetail(a, id), update: { content_changed: result.contentChanged, card_flagged: result.cardFlagged, queued: result.queued } };
      },
    ],
    ['DELETE', '/api/notes/:id', ({ app: a, params }) => deleteNote(a, intParam(params.id, 'Note'))],
    [
      'POST',
      '/api/notes/:id/generate',
      async ({ app: a, params }) => {
        const id = intParam(params.id, 'Note');
        const note = get(a.db, 'SELECT id, is_complete FROM notes WHERE id = ?', id);
        if (!note) throw notFound('Note');
        if (!note.is_complete) throw badRequest('note_is_draft', 'Add a link, a timestamp and text to the note first.');
        const hasCard = Boolean(get(a.db, 'SELECT id FROM cards WHERE note_id = ?', id));
        enqueueGeneration(a, id, { force: hasCard });
        await waitFor(a.worker.drain(), a.generateWaitMs);
        return getNoteDetail(a, id);
      },
    ],
    [
      'POST',
      '/api/notes/:id/card',
      ({ app: a, params, body }) => {
        const id = intParam(params.id, 'Note');
        createCardByHuman(a, id, body);
        return getNoteDetail(a, id);
      },
    ],
    [
      'POST',
      '/api/jobs/retry',
      async ({ app: a }) => {
        const count = retryWaitingNotes(a);
        await waitFor(a.worker.drain(), a.generateWaitMs);
        return { retried: count, today: getToday(a) };
      },
    ],
    [
      'POST',
      '/api/import',
      ({ app: a, body }) => {
        const result = importLines(a, { url: body.url, text: body.text, topic: body.topic, title: body.title, dryRun: Boolean(body.dry_run) });
        if (!result.dry_run && result.counts.saved > 0) a.afterCapture([result.video.video_id]);
        return result;
      },
    ],
    [
      'POST',
      '/api/capture/telegram',
      ({ app: a, body }) => {
        const result = captureFromTelegram(a, body);
        if (result.note_id && !result.duplicate_update) {
          const note = get(a.db, 'SELECT video_id FROM notes WHERE id = ?', result.note_id);
          a.afterCapture(note && note.video_id ? [note.video_id] : []);
        }
        return result;
      },
    ],

    // ---- Cards ---------------------------------------------------------------------------
    [
      'PATCH',
      '/api/cards/:id',
      ({ app: a, params, body }) => {
        const id = intParam(params.id, 'Card');
        updateCardByHuman(a, id, body);
        return getNoteDetail(a, get(a.db, 'SELECT note_id FROM cards WHERE id = ?', id).note_id);
      },
    ],
    ...[
      ['suspend', (a, id) => setCardStatus(a, id, 'suspended')],
      ['resume', (a, id) => setCardStatus(a, id, 'active')],
      ['accept', (a, id) => acceptCard(a, id)],
    ].map(([action, fn]) => [
      'POST',
      `/api/cards/:id/${action}`,
      ({ app: a, params }) => {
        const id = intParam(params.id, 'Card');
        const card = get(a.db, 'SELECT note_id FROM cards WHERE id = ?', id);
        if (!card) throw notFound('Card');
        fn(a, id);
        return getNoteDetail(a, card.note_id);
      },
    ]),

    // ---- Reminders (called by n8n) -----------------------------------------------
    ['POST', '/api/reminders/claim', ({ app: a, body }) => claimReminder(a, { requestId: body.request_id, dryRun: Boolean(body.dry_run) })],
    ['POST', '/api/reminders/confirm', ({ app: a, body }) => confirmReminder(a, { claimId: body.claim_id, deliveryRef: body.delivery_ref })],
    ['GET', '/api/reminders', ({ app: a }) => ({ reminders: listReminders(a) })],

    // ---- Export and backup -------------------------------------------------------
    [
      'GET',
      '/api/export',
      ({ app: a }) =>
        new Reply(200, buildExport(a), {
          'content-disposition': `attachment; filename="video-recall-coach-export-${localDay(a.clock.now(), a.config.timezone)}${a.config.demo ? '-demo' : ''}.json"`,
        }),
    ],
    ['POST', '/api/backup', ({ app: a }) => writeBackup(a)],
  ];

  if (config.devTools) {
    // Demo mode only: a simulated clock and a simulated model outage, so the whole
    // loop can be tried in minutes without touching the real schedule.
    routes.push(
      ['GET', '/api/dev/clock', ({ app: a }) => metaView(a).clock],
      [
        'POST',
        '/api/dev/clock',
        ({ app: a, body }) => {
          const { clock } = a;
          if (body.action === 'reset') {
            if (typeof clock.reset !== 'function') throw conflict('clock_fixed', 'This clock cannot be reset.');
            clock.reset();
          } else if (body.action === 'advance') {
            const hours = Number(body.hours);
            if (!Number.isFinite(hours) || hours <= 0 || hours > 24 * 60) throw badRequest('invalid_hours', 'hours must be a number from 0 to 1440.');
            clock.advance(hours * MS.hour);
          } else {
            throw badRequest('invalid_action', 'action must be "advance" or "reset".');
          }
          if (typeof clock.offsetMs === 'number') setMeta(a.db, 'dev_clock_offset_ms', String(clock.offsetMs));
          a.log.info('dev.clock', { now: clock.now().toISOString() });
          a.worker.kick();
          return metaView(a);
        },
      ],
      [
        'POST',
        '/api/dev/llm',
        ({ app: a, body }) => {
          if (a.llm.kind !== 'demo') throw conflict('not_demo_adapter', 'The outage switch only works with the demo adapter.');
          a.llm.offline = Boolean(body.offline);
          setMeta(a.db, 'dev_llm_offline', a.llm.offline ? '1' : '0');
          a.log.info('dev.llm', { offline: a.llm.offline ? 1 : 0 });
          if (!a.llm.offline) a.worker.kick();
          return metaView(a);
        },
      ],
      ['GET', '/api/dev/fixture', ({ app: a }) => demoFixture(a)],
    );
  }
  return routes;
}
