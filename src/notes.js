// Notes: capture, bulk import, edit, search. Saving a note never depends on the
// language model or on the network.

import { all, get, getMeta, run, setMeta, tx } from './db.js';
import { buildWatchUrl, formatTimestamp, parseImportLines, parseTimestamp, parseYouTubeUrl, resolveCapture } from './shared/youtube.js';
import { cleanText, dedupeText, sha256 } from './textnorm.js';
import { localDay } from './time.js';
import { HttpError, badRequest, conflict, notFound } from './errors.js';
import { enqueueGeneration } from './jobs.js';
import { parseCard } from './cards.js';
import { intervalAfterCorrect } from './scheduler.js';

export const MAX_NOTE_LENGTH = 4000;

export function noteDedupeKey(videoId, timestampSeconds, text) {
  return sha256(`${videoId}\n${timestampSeconds}\n${dedupeText(text)}`);
}

function noteText(value) {
  const text = cleanText(value);
  if (text.length > MAX_NOTE_LENGTH) throw badRequest('note_too_long', `A note can be at most ${MAX_NOTE_LENGTH} characters.`, { field: 'text' });
  return text;
}

function upsertVideo(db, videoId, title, nowIso) {
  run(db, 'INSERT INTO videos (video_id, created_at) VALUES (?, ?) ON CONFLICT (video_id) DO NOTHING', videoId, nowIso);
  const cleanTitle = cleanText(title, 300);
  if (cleanTitle) run(db, "UPDATE videos SET title = ?, title_source = 'learner' WHERE video_id = ?", cleanTitle, videoId);
}

function missingParts(row) {
  const missing = [];
  if (!row.video_id) missing.push(row.original_url ? 'a YouTube link (the saved link is not a YouTube video)' : 'a YouTube link');
  if (row.timestamp_seconds === null || row.timestamp_seconds === undefined) missing.push('a timestamp');
  if (!String(row.text || '').trim()) missing.push('note text');
  return missing;
}

function noteState(row) {
  if (!row.is_complete) return 'draft';
  if (row.card_id) return 'card';
  if (row.needs_detail) return 'needs_detail';
  if (row.job_status === 'failed') return 'failed';
  return 'pending';
}

const LIST_SELECT = `
  SELECT n.*, v.title AS video_title, v.title_source AS video_title_source,
         c.id AS card_id, c.question AS card_question, c.status AS card_status, c.due_day AS card_due_day,
         c.level AS card_level, c.interval_days AS card_interval_days, c.last_grade AS card_last_grade,
         c.last_graded_by AS card_last_graded_by, c.last_review_day AS card_last_review_day,
         c.needs_review AS card_needs_review, c.needs_review_reason AS card_needs_review_reason,
         c.human_edited AS card_human_edited, c.topic AS card_topic, c.skill AS card_skill, c.origin AS card_origin,
         j.id AS job_id, j.status AS job_status, j.last_error AS job_last_error, j.attempts AS job_attempts,
         j.max_attempts AS job_max_attempts, j.next_run_at AS job_next_run_at, j.result_note AS job_result_note
  FROM notes n
  LEFT JOIN videos v ON v.video_id = n.video_id
  LEFT JOIN cards c ON c.note_id = n.id
  LEFT JOIN jobs j ON j.id = (SELECT MAX(id) FROM jobs WHERE note_id = n.id)`;

/** The JSON shape of a note used by every screen. */
export function noteView(app, row, today) {
  const { db } = app;
  const view = {
    id: row.id,
    text: row.text,
    topic: row.topic || null,
    display_topic: row.topic || row.card_topic || null,
    video_id: row.video_id,
    video_title: row.video_title || null,
    original_url: row.original_url,
    timestamp_seconds: row.timestamp_seconds,
    timestamp_label: formatTimestamp(row.timestamp_seconds),
    watch_url: row.video_id ? buildWatchUrl(row.video_id, row.timestamp_seconds) : null,
    is_complete: Boolean(row.is_complete),
    missing: row.is_complete ? [] : missingParts(row),
    capture_source: row.capture_source,
    created_at: row.created_at,
    created_local_day: row.created_local_day,
    needs_detail: Boolean(row.needs_detail),
    detail_suggestion: row.detail_suggestion || null,
    state: noteState(row),
    card: null,
    job: null,
  };
  if (row.card_id) {
    const recent = all(db, 'SELECT final_grade FROM attempts WHERE card_id = ? AND final_grade IS NOT NULL ORDER BY id DESC LIMIT 5', row.card_id).map((r) => r.final_grade);
    view.card = {
      id: row.card_id,
      question: row.card_question,
      status: row.card_status,
      skill: row.card_skill || null,
      origin: row.card_origin,
      due_day: row.card_due_day,
      is_due: row.card_status === 'active' && row.card_due_day <= today,
      level: row.card_level,
      interval_days: row.card_interval_days,
      last_grade: row.card_last_grade,
      last_graded_by: row.card_last_graded_by,
      last_review_day: row.card_last_review_day,
      needs_review: Boolean(row.card_needs_review),
      needs_review_reason: row.card_needs_review_reason || null,
      human_edited: Boolean(row.card_human_edited),
      recent_grades: recent,
      recent_misses: recent.filter((g) => g !== 'correct').length,
    };
  }
  if (row.job_id) {
    view.job = {
      id: row.job_id,
      status: row.job_status,
      last_error: row.job_last_error || null,
      attempts: row.job_attempts,
      max_attempts: row.job_max_attempts,
      next_run_at: row.job_next_run_at,
      result_note: row.job_result_note || null,
    };
  }
  return view;
}

export function getNoteView(app, noteId) {
  const row = get(app.db, `${LIST_SELECT} WHERE n.id = ?`, noteId);
  if (!row) return null;
  return noteView(app, row, localDay(app.clock.now(), app.config.timezone));
}

/**
 * Saves one note. Incomplete notes are saved as drafts. A repeated request (same
 * client_request_id) or a repeated note (same video, timestamp and wording)
 * returns the note that already exists instead of creating a second one.
 */
export function createNote(app, input) {
  const { db, clock, config } = app;
  const text = noteText(input.text);
  const link = cleanText(input.url, 2000);
  const capture = resolveCapture({ url: link, timestampText: input.timestamp });
  if (capture.timestampError) throw badRequest('invalid_timestamp', capture.timestampError, { field: 'timestamp' });
  if (!text && !link) throw badRequest('empty_note', 'Write a note or paste a link first.', { field: 'text' });

  const videoId = capture.video ? capture.video.videoId : null;
  const timestampSeconds = capture.timestampSeconds;
  const complete = Boolean(videoId && timestampSeconds !== null && text);
  const dedupeKey = complete ? noteDedupeKey(videoId, timestampSeconds, text) : null;
  const source = input.source || 'web';
  const clientRequestId = input.clientRequestId ? String(input.clientRequestId).slice(0, 100) : null;
  const telegramUpdateId = Number.isInteger(input.telegramUpdateId) ? input.telegramUpdateId : null;

  return tx(db, () => {
    if (clientRequestId) {
      const same = get(db, 'SELECT id FROM notes WHERE client_request_id = ?', clientRequestId);
      if (same) return { noteId: same.id, created: false, duplicate: 'request', capture };
    }
    if (telegramUpdateId !== null) {
      const same = get(db, 'SELECT id FROM notes WHERE telegram_update_id = ?', telegramUpdateId);
      if (same) return { noteId: same.id, created: false, duplicate: 'request', capture };
    }
    if (dedupeKey) {
      const same = get(db, 'SELECT id FROM notes WHERE dedupe_key = ?', dedupeKey);
      if (same) return { noteId: same.id, created: false, duplicate: 'content', capture };
    }
    const now = clock.now();
    const nowIso = now.toISOString();
    if (videoId) upsertVideo(db, videoId, input.title, nowIso);
    const result = run(
      db,
      `INSERT INTO notes (video_id, original_url, timestamp_seconds, text, topic, capture_source, client_request_id,
                          telegram_update_id, dedupe_key, created_at, created_local_day, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      videoId,
      link || null,
      timestampSeconds,
      text,
      cleanText(input.topic, 60) || null,
      source,
      clientRequestId,
      telegramUpdateId,
      dedupeKey,
      nowIso,
      localDay(now, config.timezone),
      nowIso,
    );
    const noteId = Number(result.lastInsertRowid);
    if (videoId) setMeta(db, 'last_video', JSON.stringify({ video_id: videoId, at: nowIso }));
    if (complete) enqueueGeneration(app, noteId);
    app.log.info('note.saved', { note: noteId, source, state: complete ? 'complete' : 'draft' });
    return { noteId, created: true, duplicate: null, capture, videoId };
  });
}

/** Edits a note. A change to the wording, timestamp or video flags its card for review; history stays. */
export function updateNote(app, noteId, patch) {
  const { db, clock } = app;
  return tx(db, () => {
    const note = get(db, 'SELECT * FROM notes WHERE id = ?', noteId);
    if (!note) throw notFound('Note');
    const nowIso = clock.now().toISOString();

    const text = patch.text !== undefined ? noteText(patch.text) : note.text;
    let videoId = note.video_id;
    let originalUrl = note.original_url;
    let urlTimestamp = null;
    if (patch.url !== undefined) {
      const link = cleanText(patch.url, 2000);
      if (!link) {
        videoId = null;
        originalUrl = null;
      } else if (link !== note.original_url) {
        const parsed = parseYouTubeUrl(link);
        if (!parsed.ok) throw badRequest('invalid_url', `${parsed.error} Paste a YouTube watch, youtu.be or Shorts link.`, { field: 'url' });
        videoId = parsed.videoId;
        originalUrl = link;
        urlTimestamp = parsed.urlTimestamp;
      }
    }
    let timestampSeconds = note.timestamp_seconds;
    if (patch.timestamp !== undefined) {
      const parsed = parseTimestamp(patch.timestamp);
      if (!parsed.ok) throw badRequest('invalid_timestamp', parsed.error, { field: 'timestamp' });
      timestampSeconds = parsed.seconds !== null ? parsed.seconds : urlTimestamp;
    } else if (timestampSeconds === null && urlTimestamp !== null) {
      timestampSeconds = urlTimestamp;
    }
    if (!text && !originalUrl) throw badRequest('empty_note', 'A note needs text or a link.', { field: 'text' });

    const complete = Boolean(videoId && timestampSeconds !== null && text);
    const card = get(db, 'SELECT id FROM cards WHERE note_id = ?', noteId);
    if (card && !complete) {
      throw badRequest('card_needs_complete_note', 'This note has a card, so it must keep its link, timestamp and text. Delete the note if you no longer want it.');
    }
    const dedupeKey = complete ? noteDedupeKey(videoId, timestampSeconds, text) : null;
    if (dedupeKey) {
      const same = get(db, 'SELECT id FROM notes WHERE dedupe_key = ? AND id <> ?', dedupeKey, noteId);
      if (same) throw conflict('duplicate_note', 'Another note already has this exact text at this timestamp of the same video.', { note_id: same.id });
    }

    if (videoId) upsertVideo(db, videoId, patch.title, nowIso);
    const topic = patch.topic !== undefined ? cleanText(patch.topic, 60) || null : note.topic;
    const contentChanged = text !== note.text || timestampSeconds !== note.timestamp_seconds || videoId !== note.video_id;
    run(
      db,
      `UPDATE notes SET video_id = ?, original_url = ?, timestamp_seconds = ?, text = ?, topic = ?, dedupe_key = ?,
                        needs_detail = CASE WHEN ? THEN 0 ELSE needs_detail END,
                        detail_suggestion = CASE WHEN ? THEN NULL ELSE detail_suggestion END,
                        updated_at = ?
       WHERE id = ?`,
      videoId,
      originalUrl,
      timestampSeconds,
      text,
      topic,
      dedupeKey,
      contentChanged ? 1 : 0,
      contentChanged ? 1 : 0,
      nowIso,
      noteId,
    );
    if (card && contentChanged) {
      run(db, "UPDATE cards SET needs_review = 1, needs_review_reason = 'Your note changed after this card was written.', updated_at = ? WHERE id = ?", nowIso, card.id);
    }
    let queued = false;
    const hasOpenJob = Boolean(get(db, "SELECT id FROM jobs WHERE note_id = ? AND status IN ('queued', 'running')", noteId));
    // New wording always gets a fresh attempt. Unchanged wording that was already
    // sent back as "needs detail" is not sent to the model again.
    if (complete && !card && (contentChanged || (!note.needs_detail && !hasOpenJob))) {
      enqueueGeneration(app, noteId);
      queued = true;
    }
    app.log.info('note.updated', { note: noteId, content_changed: contentChanged ? 1 : 0, card_flagged: card && contentChanged ? 1 : 0 });
    return { noteId, contentChanged, cardFlagged: Boolean(card && contentChanged), queued, videoId };
  });
}

export function deleteNote(app, noteId) {
  const { db } = app;
  return tx(db, () => {
    const note = get(db, 'SELECT id FROM notes WHERE id = ?', noteId);
    if (!note) throw notFound('Note');
    const inActiveSession = get(
      db,
      `SELECT s.id FROM review_sessions s JOIN session_items si ON si.session_id = s.id JOIN cards c ON c.id = si.card_id
       WHERE s.status = 'active' AND c.note_id = ?`,
      noteId,
    );
    if (inActiveSession) throw conflict('in_active_session', 'This note is part of your unfinished review. Finish or end the review first.');
    const attempts = get(db, 'SELECT COUNT(*) AS c FROM attempts WHERE note_id = ?', noteId).c;
    run(db, 'DELETE FROM notes WHERE id = ?', noteId);
    app.log.info('note.deleted', { note: noteId, attempts });
    return { deleted: true, attempts_deleted: attempts };
  });
}

function escapeLike(term) {
  return term.replace(/[\\%_]/g, (ch) => `\\${ch}`);
}

const FILTERS = {
  all: { where: '1 = 1', params: () => [] },
  due: { where: "c.status = 'active' AND c.due_day <= ?", params: (today) => [today] },
  needs_detail: { where: 'n.needs_detail = 1 AND c.id IS NULL AND n.is_complete = 1', params: () => [] },
  needs_practice: {
    where: "(SELECT a.final_grade FROM attempts a WHERE a.card_id = c.id AND a.final_grade IS NOT NULL ORDER BY a.id DESC LIMIT 1) IN ('partial', 'needs_practice')",
    params: () => [],
  },
  drafts: { where: 'n.is_complete = 0', params: () => [] },
  pending: { where: 'n.is_complete = 1 AND c.id IS NULL AND n.needs_detail = 0', params: () => [] },
  check: { where: 'c.needs_review = 1', params: () => [] },
  suspended: { where: "c.status = 'suspended'", params: () => [] },
};

/** Library listing: search over note text, topic, tutorial title and saved questions, plus filters. */
export function listNotes(app, { q = '', filter = 'all', limit = 100, offset = 0 } = {}) {
  const { db, clock, config } = app;
  const today = localDay(clock.now(), config.timezone);
  const chosen = FILTERS[filter] ? filter : 'all';
  const where = [FILTERS[chosen].where];
  const params = [...FILTERS[chosen].params(today)];
  const terms = cleanText(q, 200).split(/\s+/).filter(Boolean).slice(0, 8);
  for (const term of terms) {
    const like = `%${escapeLike(term)}%`;
    where.push(
      `(n.text LIKE ? ESCAPE '\\' OR IFNULL(n.topic, '') LIKE ? ESCAPE '\\' OR IFNULL(v.title, '') LIKE ? ESCAPE '\\'
        OR IFNULL(c.question, '') LIKE ? ESCAPE '\\' OR IFNULL(c.skill, '') LIKE ? ESCAPE '\\' OR IFNULL(c.topic, '') LIKE ? ESCAPE '\\'
        OR IFNULL(c.reference_answer, '') LIKE ? ESCAPE '\\')`,
    );
    params.push(like, like, like, like, like, like, like);
  }
  const order = chosen === 'due' ? 'c.due_day ASC, c.id ASC' : 'n.id DESC';
  const size = Math.max(1, Math.min(200, Number(limit) || 100));
  const skip = Math.max(0, Number(offset) || 0);
  const rows = all(db, `${LIST_SELECT} WHERE ${where.join(' AND ')} ORDER BY ${order} LIMIT ? OFFSET ?`, ...params, size, skip);
  const total = get(
    db,
    `SELECT COUNT(*) AS c FROM notes n LEFT JOIN videos v ON v.video_id = n.video_id LEFT JOIN cards c ON c.note_id = n.id WHERE ${where.join(' AND ')}`,
    ...params,
  ).c;
  const counts = {};
  for (const [name, f] of Object.entries(FILTERS)) {
    counts[name] = get(db, `SELECT COUNT(*) AS c FROM notes n LEFT JOIN cards c ON c.note_id = n.id WHERE ${f.where}`, ...f.params(today)).c;
  }
  return { today, filter: chosen, q: terms.join(' '), total, counts, notes: rows.map((row) => noteView(app, row, today)) };
}

/** Everything the note page shows: the note, its card, why it is due, and the answer history. */
export function getNoteDetail(app, noteId) {
  const { db, clock, config } = app;
  const today = localDay(clock.now(), config.timezone);
  const row = get(db, `${LIST_SELECT} WHERE n.id = ?`, noteId);
  if (!row) throw notFound('Note');
  const note = noteView(app, row, today);
  let card = null;
  let history = [];
  if (row.card_id) {
    const full = parseCard(get(db, 'SELECT * FROM cards WHERE id = ?', row.card_id));
    card = {
      ...note.card,
      question_type: full.question_type,
      reference_answer: full.reference_answer,
      essential_points: full.essential_points,
      optional_points: full.optional_points,
      explanation: full.explanation,
      topic: full.topic,
      edit_version: full.edit_version,
      created_at: full.created_at,
      next_interval_if_correct: intervalAfterCorrect(full.level),
    };
    history = all(
      db,
      `SELECT id, kind, answer_text, dont_know, submitted_at, review_day, final_grade, graded_by, point_results, rubric_snapshot,
              schedule_applied, prev_due_day, new_due_day, new_interval_days, prev_level, new_level
       FROM attempts WHERE card_id = ? AND final_grade IS NOT NULL ORDER BY id DESC LIMIT 50`,
      row.card_id,
    ).map((a) => {
      let rubric = { essential_points: [] };
      let results = [];
      try {
        rubric = JSON.parse(a.rubric_snapshot);
        results = JSON.parse(a.point_results || '[]');
      } catch {
        // Keep the defaults.
      }
      const missed = results.filter((r) => r.status !== 'covered').map((r) => (rubric.essential_points[r.index] ? rubric.essential_points[r.index].point : null)).filter(Boolean);
      return {
        id: a.id,
        kind: a.kind,
        answer_text: a.answer_text,
        dont_know: Boolean(a.dont_know),
        submitted_at: a.submitted_at,
        review_day: a.review_day,
        final_grade: a.final_grade,
        graded_by: a.graded_by,
        missed_points: missed,
        schedule_applied: Boolean(a.schedule_applied),
        prev_due_day: a.prev_due_day,
        new_due_day: a.new_due_day,
        new_interval_days: a.new_interval_days,
      };
    });
  }
  return { today, note, card, history };
}

/**
 * What the capture form remembers: the tutorial of the most recent note (so several
 * notes can be added without pasting the link again) and the topics used so far.
 */
export function getCaptureContext(app) {
  const { db } = app;
  const topics = all(
    db,
    `SELECT topic FROM (
       SELECT topic, MAX(updated_at) AS last FROM (
         SELECT topic, updated_at FROM notes WHERE topic IS NOT NULL AND topic <> ''
         UNION ALL
         SELECT topic, updated_at FROM cards WHERE topic IS NOT NULL AND topic <> ''
       ) GROUP BY topic
     ) ORDER BY last DESC LIMIT 30`,
  ).map((r) => r.topic);
  const raw = getMeta(db, 'last_video');
  if (!raw) return { last_video: null, topics };
  try {
    const saved = JSON.parse(raw);
    const video = get(db, 'SELECT * FROM videos WHERE video_id = ?', saved.video_id);
    if (!video) return { last_video: null, topics };
    const count = get(db, 'SELECT COUNT(*) AS c FROM notes WHERE video_id = ?', video.video_id).c;
    const topicRow = get(db, 'SELECT topic FROM notes WHERE video_id = ? AND topic IS NOT NULL ORDER BY id DESC LIMIT 1', video.video_id);
    return {
      last_video: {
        video_id: video.video_id,
        title: video.title || null,
        url: buildWatchUrl(video.video_id, null),
        note_count: count,
        topic: topicRow ? topicRow.topic : null,
      },
      topics,
    };
  } catch {
    return { last_video: null, topics };
  }
}

/**
 * Bulk import of timestamped lines for one video. With dryRun nothing is written and
 * the result is the preview. Running the same import again creates nothing new.
 */
export function importLines(app, { url, text, topic, title, dryRun = false }) {
  const { db, clock, config } = app;
  const link = cleanText(url, 2000);
  const parsedUrl = parseYouTubeUrl(link);
  if (!parsedUrl.ok) {
    throw badRequest('invalid_url', link ? `${parsedUrl.error} Paste the YouTube link these lines belong to.` : 'Paste the YouTube link these lines belong to.', { field: 'url' });
  }
  const lines = parseImportLines(text);
  if (lines.length === 0) throw badRequest('no_lines', 'Paste at least one line that starts with a timestamp.', { field: 'text' });
  if (lines.length > 500) throw badRequest('too_many_lines', 'Import at most 500 lines at a time.', { field: 'text' });
  const videoId = parsedUrl.videoId;
  const cleanTopic = cleanText(topic, 60) || null;

  const work = () => {
    const now = clock.now();
    const nowIso = now.toISOString();
    const seen = new Set();
    const results = [];
    let videoReady = false;
    for (const line of lines) {
      const base = { line: line.line, raw: line.raw, timestamp_seconds: line.timestampSeconds, timestamp_label: formatTimestamp(line.timestampSeconds), text: line.text };
      if (!line.ok) {
        results.push({ ...base, status: 'needs_correction', error: line.error });
        continue;
      }
      let lineText;
      try {
        lineText = noteText(line.text);
      } catch (err) {
        results.push({ ...base, status: 'needs_correction', error: err.message });
        continue;
      }
      const key = noteDedupeKey(videoId, line.timestampSeconds, lineText);
      if (seen.has(key)) {
        results.push({ ...base, status: 'already_saved', detail: 'Same as an earlier line in this paste.' });
        continue;
      }
      seen.add(key);
      const existing = get(db, 'SELECT id FROM notes WHERE dedupe_key = ?', key);
      if (existing) {
        results.push({ ...base, status: 'already_saved', note_id: existing.id });
        continue;
      }
      if (dryRun) {
        results.push({ ...base, status: 'ready' });
        continue;
      }
      if (!videoReady) {
        upsertVideo(db, videoId, title, nowIso);
        videoReady = true;
      }
      const result = run(
        db,
        `INSERT INTO notes (video_id, original_url, timestamp_seconds, text, topic, capture_source, dedupe_key, created_at, created_local_day, updated_at)
         VALUES (?, ?, ?, ?, ?, 'import', ?, ?, ?, ?)`,
        videoId,
        link,
        line.timestampSeconds,
        lineText,
        cleanTopic,
        key,
        nowIso,
        localDay(now, config.timezone),
        nowIso,
      );
      const noteId = Number(result.lastInsertRowid);
      enqueueGeneration(app, noteId);
      results.push({ ...base, status: 'saved', note_id: noteId });
    }
    if (!dryRun && results.some((r) => r.status === 'saved')) {
      setMeta(db, 'last_video', JSON.stringify({ video_id: videoId, at: nowIso }));
      app.log.info('import.saved', { video: videoId, saved: results.filter((r) => r.status === 'saved').length });
    }
    if (!dryRun && !videoReady && cleanText(title, 300)) upsertVideoTitleIfKnown(db, videoId, title);
    return results;
  };

  const results = dryRun ? work() : tx(db, work);
  const count = (status) => results.filter((r) => r.status === status).length;
  return {
    dry_run: dryRun,
    video: { video_id: videoId, url: buildWatchUrl(videoId, null) },
    lines: results,
    counts: { ready: count('ready'), saved: count('saved'), already_saved: count('already_saved'), needs_correction: count('needs_correction') },
  };
}

function upsertVideoTitleIfKnown(db, videoId, title) {
  const cleanTitle = cleanText(title, 300);
  if (cleanTitle) run(db, "UPDATE videos SET title = ?, title_source = 'learner' WHERE video_id = ?", cleanTitle, videoId);
}

export { HttpError };
