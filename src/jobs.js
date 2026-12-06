// Background card generation.
//
// A note is saved first, always. A job row then asks for its card. The worker runs
// one job at a time, retries with growing pauses, and gives up after max_attempts
// with a message a person can act on. Rules that protect the learner's work:
//   - a background job never overwrites an existing card;
//   - a "regenerate" the learner asked for may replace the wording, but not if the
//     card was edited by hand while the job was running;
//   - the schedule and review history are never touched here.

import { all, get, run, tx } from './db.js';
import { LlmOutputError, LlmUnavailableError } from './llm/client.js';
import { assessNoteDetail } from './llm/note-detail.js';
import { generationMessages, rejectionMessage } from './llm/prompts.js';
import { validateCardOutput } from './llm/validate.js';
import { getCardByNote, storeCardContent } from './cards.js';

export const BACKOFF_SECONDS = [30, 120, 600, 1800, 7200];
const NOT_CONFIGURED_RECHECK_SECONDS = 300;
const MAX_VALIDATION_ROUNDS = 3;

function isoPlus(clock, seconds) {
  return new Date(clock.now().getTime() + seconds * 1000).toISOString();
}

/**
 * Makes sure there is an open generation job for the note. Returns the job id.
 * With force=true the learner asked to regenerate an existing card.
 */
export function enqueueGeneration(app, noteId, { force = false } = {}) {
  const { db, clock } = app;
  return tx(db, () => {
    const nowIso = clock.now().toISOString();
    const card = get(db, 'SELECT edit_version FROM cards WHERE note_id = ?', noteId);
    const baseEditVersion = card ? card.edit_version : null;
    const open = get(db, "SELECT id, status, force FROM jobs WHERE note_id = ? AND status IN ('queued', 'running')", noteId);
    if (open) {
      if (open.status === 'queued') {
        run(
          db,
          'UPDATE jobs SET force = MAX(force, ?), base_edit_version = ?, next_run_at = ?, attempts = 0, last_error = NULL, updated_at = ? WHERE id = ?',
          force ? 1 : 0,
          baseEditVersion,
          nowIso,
          nowIso,
          open.id,
        );
      }
      return open.id;
    }
    const result = run(
      db,
      `INSERT INTO jobs (kind, note_id, status, force, base_edit_version, attempts, next_run_at, created_at, updated_at)
       VALUES ('generate_card', ?, 'queued', ?, ?, 0, ?, ?, ?)`,
      noteId,
      force ? 1 : 0,
      baseEditVersion,
      nowIso,
      nowIso,
      nowIso,
    );
    const jobId = Number(result.lastInsertRowid);
    app.log.info('job.queued', { job: jobId, note: noteId, force: force ? 1 : 0 });
    return jobId;
  });
}

/**
 * "Retry now" for every complete note that is still waiting for its card (failed, or
 * queued with a later retry time). Notes marked "needs detail" are left alone.
 */
export function retryWaitingNotes(app) {
  const rows = all(
    app.db,
    `SELECT n.id FROM notes n
     WHERE n.is_complete = 1 AND n.needs_detail = 0 AND NOT EXISTS (SELECT 1 FROM cards c WHERE c.note_id = n.id)
     ORDER BY n.id`,
  );
  for (const row of rows) enqueueGeneration(app, row.id);
  return rows.length;
}

/** Asks the model for a card and validates the reply, giving feedback up to MAX_VALIDATION_ROUNDS times. */
export async function generateCardWithModel(app, note, video) {
  const { llm, config, log } = app;
  const input = { note_text: note.text, tutorial_title: (video && video.title) || '', topic: note.topic || '' };
  const messages = generationMessages(input, config.llm.questionLanguage);
  let lastProblem = 'no reply';
  for (let round = 1; round <= MAX_VALIDATION_ROUNDS; round++) {
    let reply;
    try {
      reply = await llm.chatJson({ task: 'generate_card', input, messages, maxTokens: config.llm.maxTokens, timeoutMs: config.llm.timeoutMs });
    } catch (err) {
      if (!(err instanceof LlmOutputError)) throw err;
      lastProblem = err.message;
      log.warn('generate.unusable_reply', { note: note.id, round, problem: err.message });
      messages.push({ role: 'assistant', content: err.raw || '(empty)' }, { role: 'user', content: rejectionMessage(['Reply with one JSON object and nothing else.']) });
      continue;
    }
    const checked = validateCardOutput(reply.json, { noteText: note.text, contextText: `${input.tutorial_title}\n${input.topic}` });
    if (checked.ok) return { ...checked, model: reply.model };
    lastProblem = checked.errors.slice(0, 3).join(' ');
    log.warn('generate.rejected', { note: note.id, round, problem: lastProblem });
    messages.push({ role: 'assistant', content: reply.raw || JSON.stringify(reply.json) }, { role: 'user', content: rejectionMessage(checked.errors) });
  }
  throw new LlmOutputError(`The model's card was rejected ${MAX_VALIDATION_ROUNDS} times. Last problem: ${lastProblem}`);
}

export function createWorker(app) {
  const { db, clock, log } = app;
  let draining = null;
  let rerun = false;
  let timer = null;
  let stopped = false;

  function finish(job, status, fields = {}) {
    run(
      db,
      'UPDATE jobs SET status = ?, last_error = ?, result_note = ?, updated_at = ? WHERE id = ?',
      status,
      fields.error || null,
      fields.note || null,
      clock.now().toISOString(),
      job.id,
    );
    log.info(`job.${status}`, { job: job.id, note: job.note_id, attempts: job.attempts, detail: fields.error || fields.note });
  }

  function failOrRetry(job, message) {
    if (job.attempts >= job.max_attempts) {
      finish(job, 'failed', { error: message });
      return;
    }
    const wait = BACKOFF_SECONDS[Math.min(job.attempts - 1, BACKOFF_SECONDS.length - 1)];
    run(db, "UPDATE jobs SET status = 'queued', last_error = ?, next_run_at = ?, updated_at = ? WHERE id = ?", message, isoPlus(clock, wait), clock.now().toISOString(), job.id);
    log.warn('job.retry_scheduled', { job: job.id, note: job.note_id, attempt: job.attempts, of: job.max_attempts, wait_seconds: wait, error: message });
  }

  async function processJob(job) {
    const note = get(db, 'SELECT * FROM notes WHERE id = ?', job.note_id);
    if (!note) return finish(job, 'skipped', { note: 'The note no longer exists.' });
    if (!note.is_complete) return finish(job, 'skipped', { note: 'The note is a draft (it needs a link, a timestamp and text).' });
    const existing = getCardByNote(db, note.id);
    if (existing && !job.force) return finish(job, 'skipped', { note: 'The note already has a card. Background jobs never overwrite a card.' });

    const detail = assessNoteDetail(note.text);
    if (!detail.enough) {
      tx(db, () => {
        if (!existing) run(db, 'UPDATE notes SET needs_detail = 1, detail_suggestion = ?, updated_at = ? WHERE id = ?', detail.suggestion, clock.now().toISOString(), note.id);
        finish(job, 'needs_detail', { note: detail.suggestion });
      });
      return undefined;
    }

    if (!app.llm.isConfigured()) {
      // Not a failed attempt: wait and look again, so nothing is lost while LiteLLM is not set up.
      run(
        db,
        "UPDATE jobs SET status = 'queued', attempts = MAX(attempts - 1, 0), last_error = ?, next_run_at = ?, updated_at = ? WHERE id = ?",
        app.llm.notConfiguredReason(),
        isoPlus(clock, NOT_CONFIGURED_RECHECK_SECONDS),
        clock.now().toISOString(),
        job.id,
      );
      return undefined;
    }

    const video = note.video_id ? get(db, 'SELECT * FROM videos WHERE video_id = ?', note.video_id) : null;
    let result;
    try {
      result = await generateCardWithModel(app, note, video);
    } catch (err) {
      if (err instanceof LlmUnavailableError || err instanceof LlmOutputError) return failOrRetry(job, err.message);
      log.error('job.crashed', { job: job.id, note: job.note_id, error: err && err.stack ? err.stack : String(err) });
      return failOrRetry(job, `Unexpected error: ${err && err.message ? err.message : String(err)}`);
    }

    tx(db, () => {
      const nowIso = clock.now().toISOString();
      const fresh = get(db, 'SELECT * FROM notes WHERE id = ?', job.note_id);
      if (!fresh || !fresh.is_complete) return finish(job, 'skipped', { note: 'The note changed into a draft while the card was being written.' });
      const current = getCardByNote(db, fresh.id);
      if (result.kind === 'needs_detail') {
        if (!current) run(db, 'UPDATE notes SET needs_detail = 1, detail_suggestion = ?, updated_at = ? WHERE id = ?', result.suggestion, nowIso, fresh.id);
        return finish(job, 'needs_detail', { note: result.suggestion });
      }
      if (current && !job.force) return finish(job, 'skipped', { note: 'A card appeared while this job ran. It was kept as it is.' });
      if (current && job.force && current.edit_version !== job.base_edit_version) {
        return finish(job, 'skipped', { note: 'The card was edited by hand while regenerating. Your edit was kept.' });
      }
      if (fresh.text !== note.text || fresh.timestamp_seconds !== note.timestamp_seconds || fresh.video_id !== note.video_id) {
        // The note was edited while the model was writing. Do not store a card for old wording.
        run(db, "UPDATE jobs SET status = 'queued', attempts = 0, next_run_at = ?, last_error = NULL, updated_at = ? WHERE id = ?", nowIso, nowIso, job.id);
        return undefined;
      }
      const origin = app.llm.kind === 'demo' ? 'demo-adapter' : `model:${result.model}`;
      const stored = storeCardContent(app, fresh, result.card, origin);
      run(db, 'UPDATE notes SET needs_detail = 0, detail_suggestion = NULL, updated_at = ? WHERE id = ?', nowIso, fresh.id);
      return finish(job, 'succeeded', { note: stored.created ? `Card ${stored.cardId} created.` : `Card ${stored.cardId} rewritten.` });
    });
    return undefined;
  }

  function claimNext() {
    return tx(db, () => {
      const job = get(db, "SELECT * FROM jobs WHERE status = 'queued' AND next_run_at <= ? ORDER BY next_run_at, id LIMIT 1", clock.now().toISOString());
      if (!job) return null;
      run(db, "UPDATE jobs SET status = 'running', attempts = attempts + 1, updated_at = ? WHERE id = ?", clock.now().toISOString(), job.id);
      return { ...job, status: 'running', attempts: job.attempts + 1 };
    });
  }

  async function drainLoop() {
    let processed = 0;
    for (;;) {
      if (stopped) break;
      const job = claimNext();
      if (!job) break;
      log.info('job.started', { job: job.id, note: job.note_id, attempt: job.attempts });
      try {
        await processJob(job);
      } catch (err) {
        log.error('job.crashed', { job: job.id, note: job.note_id, error: err && err.stack ? err.stack : String(err) });
        try {
          failOrRetry(job, `Unexpected error: ${err && err.message ? err.message : String(err)}`);
        } catch {
          // Leave the job as it is; recoverInterrupted() picks it up on the next start.
        }
      }
      processed++;
    }
    return processed;
  }

  return {
    /** Jobs left in "running" by a crash or restart go back to the queue. */
    recoverInterrupted() {
      const result = run(db, "UPDATE jobs SET status = 'queued', next_run_at = ?, updated_at = ? WHERE status = 'running'", clock.now().toISOString(), clock.now().toISOString());
      if (result.changes) log.info('job.recovered', { count: Number(result.changes) });
    },
    /** Runs every job that is due now. Resolves when the queue has nothing due. */
    drain() {
      if (draining) {
        // A drain is already running: ask it to look at the queue once more before it ends.
        rerun = true;
        return draining;
      }
      draining = (async () => {
        let total = 0;
        do {
          rerun = false;
          total += await drainLoop();
        } while (rerun && !stopped);
        return total;
      })().finally(() => {
        draining = null;
      });
      return draining;
    },
    /** Wakes the worker without waiting for it. */
    kick() {
      if (stopped) return;
      setImmediate(() => {
        this.drain().catch((err) => log.error('worker.failed', { error: String(err && err.message ? err.message : err) }));
      });
    },
    start(intervalMs = 15_000) {
      stopped = false;
      this.recoverInterrupted();
      this.kick();
      timer = setInterval(() => this.kick(), intervalMs);
      if (timer.unref) timer.unref();
    },
    async stop() {
      stopped = true;
      if (timer) clearInterval(timer);
      timer = null;
      if (draining) await draining.catch(() => {});
    },
    openJobCount() {
      return get(db, "SELECT COUNT(*) AS c FROM jobs WHERE status IN ('queued', 'running')").c;
    },
    listOpen() {
      return all(db, "SELECT * FROM jobs WHERE status IN ('queued', 'running') ORDER BY id");
    },
  };
}
