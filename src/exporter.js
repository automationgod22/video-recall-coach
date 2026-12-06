// Portable export and backups. The export is one JSON document with everything the
// learner created; its format is described in docs/export-format.md. A backup is a
// consistent copy of the SQLite file plus that JSON export, side by side.

import fs from 'node:fs';
import path from 'node:path';
import { all, backupTo } from './db.js';
import { buildWatchUrl, formatTimestamp } from './shared/youtube.js';
import { localDay, localTime } from './time.js';

export const EXPORT_FORMAT = 'video-recall-coach-export';
export const EXPORT_VERSION = 1;

function json(text, fallback) {
  try {
    return JSON.parse(text);
  } catch {
    return fallback;
  }
}

export function buildExport(app) {
  const { db, clock, config } = app;
  const videos = all(db, 'SELECT video_id, title, title_source, created_at FROM videos ORDER BY created_at, video_id').map((v) => ({
    ...v,
    url: buildWatchUrl(v.video_id, null),
  }));
  const notes = all(db, 'SELECT * FROM notes ORDER BY id').map((n) => ({
    id: n.id,
    video_id: n.video_id,
    original_url: n.original_url,
    timestamp_seconds: n.timestamp_seconds,
    timestamp_label: formatTimestamp(n.timestamp_seconds),
    open_at_timestamp_url: n.video_id ? buildWatchUrl(n.video_id, n.timestamp_seconds) : null,
    text: n.text,
    topic: n.topic,
    is_draft: !n.is_complete,
    needs_detail: Boolean(n.needs_detail),
    detail_suggestion: n.detail_suggestion,
    capture_source: n.capture_source,
    created_at: n.created_at,
    created_local_day: n.created_local_day,
    updated_at: n.updated_at,
  }));
  const cards = all(db, 'SELECT * FROM cards ORDER BY id').map((c) => ({
    id: c.id,
    note_id: c.note_id,
    question: c.question,
    question_type: c.question_type,
    reference_answer: c.reference_answer,
    essential_points: json(c.essential_points, []),
    optional_points: json(c.optional_points, []),
    explanation: c.explanation,
    topic: c.topic,
    skill: c.skill,
    status: c.status,
    origin: c.origin,
    human_edited: Boolean(c.human_edited),
    needs_review: Boolean(c.needs_review),
    schedule: {
      level: c.level,
      interval_days: c.interval_days,
      due_day: c.due_day,
      last_grade: c.last_grade,
      last_graded_by: c.last_graded_by,
      last_reviewed_at: c.last_reviewed_at,
      last_review_day: c.last_review_day,
    },
    created_at: c.created_at,
    updated_at: c.updated_at,
  }));
  const sessions = all(db, 'SELECT * FROM review_sessions ORDER BY id').map((s) => ({
    id: s.id,
    kind: s.kind,
    status: s.status,
    local_day: s.local_day,
    created_at: s.created_at,
    completed_at: s.completed_at,
    card_ids: all(db, 'SELECT card_id FROM session_items WHERE session_id = ? ORDER BY position', s.id).map((r) => r.card_id),
  }));
  const attempts = all(db, 'SELECT * FROM attempts ORDER BY id').map((a) => ({
    id: a.id,
    session_id: a.session_id,
    card_id: a.card_id,
    note_id: a.note_id,
    kind: a.kind,
    answer_text: a.answer_text,
    dont_know: Boolean(a.dont_know),
    submitted_at: a.submitted_at,
    review_day: a.review_day,
    question: a.question_snapshot,
    rubric: json(a.rubric_snapshot, null),
    final_grade: a.final_grade,
    graded_by: a.graded_by,
    point_results: json(a.point_results, []),
    got_right: a.got_right,
    finalized_at: a.finalized_at,
    model: { name: a.model_name, verdict: a.model_verdict, responded_at: a.model_responded_at },
    schedule_change: a.schedule_applied
      ? { from_due_day: a.prev_due_day, to_due_day: a.new_due_day, from_level: a.prev_level, to_level: a.new_level, interval_days: a.new_interval_days }
      : null,
    voided_at: a.voided_at,
  }));
  return {
    format: EXPORT_FORMAT,
    version: EXPORT_VERSION,
    exported_at: clock.now().toISOString(),
    timezone: config.timezone,
    counts: { videos: videos.length, notes: notes.length, cards: cards.length, sessions: sessions.length, attempts: attempts.length },
    videos,
    notes,
    cards,
    sessions,
    attempts,
  };
}

/**
 * Writes backups/vrc-YYYYMMDD-HHMMSS.db (a full SQLite copy, safe while the app runs)
 * and a .json export next to it. File names use the computer's real time (never the
 * demo clock), shown in the learner's timezone.
 */
export function writeBackup(app) {
  const { db, config } = app;
  fs.mkdirSync(config.backupDir, { recursive: true });
  const now = new Date();
  const seconds = String(now.getUTCSeconds()).padStart(2, '0');
  const stamp = `${localDay(now, config.timezone).replace(/-/g, '')}-${localTime(now, config.timezone).replace(':', '')}${seconds}`;
  const suffix = config.demo ? '-demo' : '';
  let base = path.join(config.backupDir, `vrc-${stamp}${suffix}`);
  for (let n = 2; fs.existsSync(`${base}.db`) || fs.existsSync(`${base}.json`); n++) {
    base = path.join(config.backupDir, `vrc-${stamp}${suffix}-${n}`);
  }
  const databaseFile = `${base}.db`;
  const exportFile = `${base}.json`;
  backupTo(db, databaseFile);
  fs.writeFileSync(exportFile, `${JSON.stringify(buildExport(app), null, 2)}\n`);
  if (app.log) app.log.info('backup.written', { database: databaseFile, export: exportFile });
  return { database: databaseFile, export: exportFile };
}
