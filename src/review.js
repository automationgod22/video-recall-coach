// Review sessions, answers, grading and the schedule change that follows a grade.
//
// The two guarantees this file exists for:
//   1. One answer per question. A double-click, a refresh or a retried request
//      returns the attempt that already exists.
//   2. One schedule change per attempt. The final grade and the card's new due day
//      are written in the same transaction, guarded by "final_grade IS NULL".
//      A late model reply can therefore never overwrite a grade the learner chose.

import { all, get, run, tx } from './db.js';
import { localDay } from './time.js';
import { GRADES, intervalAfterCorrect, nextSchedule } from './scheduler.js';
import { buildWatchUrl, formatTimestamp } from './shared/youtube.js';
import { cleanText } from './textnorm.js';
import { badRequest, conflict, notFound } from './errors.js';
import { parseCard } from './cards.js';
import { gradingMessages, rejectionMessage } from './llm/prompts.js';
import { decideVerdict, validateGradeOutput } from './llm/validate.js';
import { LlmOutputError, LlmUnavailableError } from './llm/client.js';

export const MAX_ANSWER_LENGTH = 4000;

const today = (app) => localDay(app.clock.now(), app.config.timezone);

const QUEUE_SELECT = `
  SELECT c.id, c.note_id, c.question, c.topic, c.skill, c.due_day, c.level, c.last_reviewed_at,
         n.video_id, n.topic AS note_topic, v.title AS video_title
  FROM cards c
  JOIN notes n ON n.id = c.note_id
  LEFT JOIN videos v ON v.video_id = n.video_id`;

/** Cards that are due on `day`: most overdue first, ties broken by card id. */
export function dueCards(app, day) {
  return all(app.db, `${QUEUE_SELECT} WHERE c.status = 'active' AND c.due_day <= ? ORDER BY c.due_day ASC, c.id ASC`, day);
}

/**
 * Takes the first `size` cards, but lets one tutorial fill at most size-1 slots while
 * another tutorial still has a card waiting. With fewer options it simply takes what there is.
 */
export function pickDiverse(rows, size) {
  const cap = Math.max(1, size - 1);
  const picked = [];
  const held = [];
  const perVideo = new Map();
  for (const row of rows) {
    if (picked.length >= size) break;
    const count = perVideo.get(row.video_id) || 0;
    if (count >= cap) {
      held.push(row);
      continue;
    }
    picked.push(row);
    perVideo.set(row.video_id, count + 1);
  }
  for (const row of held) {
    if (picked.length >= size) break;
    picked.push(row);
  }
  return picked;
}

/** Cards for optional practice: never cards that are due (those belong to the real review). */
function practiceCards(app, day) {
  return all(
    app.db,
    `${QUEUE_SELECT}
     WHERE c.status = 'active' AND c.due_day > ?
     ORDER BY (SELECT COUNT(*) FROM attempts a WHERE a.card_id = c.id AND a.review_day = ? AND a.final_grade IS NOT NULL) ASC,
              (c.last_reviewed_at IS NOT NULL) ASC,
              CASE (SELECT a.final_grade FROM attempts a WHERE a.card_id = c.id AND a.final_grade IS NOT NULL ORDER BY a.id DESC LIMIT 1)
                WHEN 'needs_practice' THEN 0 WHEN 'partial' THEN 1 ELSE 2 END ASC,
              c.due_day ASC, c.id ASC`,
    day,
    day,
  );
}

function activeSession(db) {
  return get(db, "SELECT * FROM review_sessions WHERE status = 'active'");
}

function sessionProgress(db, sessionId) {
  const total = get(db, 'SELECT COUNT(*) AS c FROM session_items WHERE session_id = ?', sessionId).c;
  const done = get(db, 'SELECT COUNT(*) AS c FROM attempts WHERE session_id = ? AND final_grade IS NOT NULL', sessionId).c;
  return { total, done };
}

/** Everything the Today screen needs. */
export function getToday(app) {
  const { db, config, llm } = app;
  const day = today(app);
  const due = dueCards(app, day);
  const size = config.sessionSize;
  const reviewCount = Math.min(size, due.length);
  const active = activeSession(db);

  let primary;
  if (active) {
    const progress = sessionProgress(db, active.id);
    primary = {
      type: 'resume',
      session_id: active.id,
      kind: active.kind,
      label: active.kind === 'practice' ? 'Resume practice' : 'Resume review',
      detail: `Question ${Math.min(progress.done + 1, progress.total)} of ${progress.total}`,
    };
  } else if (reviewCount > 0) {
    primary = { type: 'review', count: reviewCount, label: `Review ${reviewCount} question${reviewCount === 1 ? '' : 's'}` };
  } else {
    primary = { type: 'none', label: 'Nothing due today' };
  }

  const next = get(db, "SELECT due_day, COUNT(*) AS c FROM cards WHERE status = 'active' AND due_day > ? GROUP BY due_day ORDER BY due_day LIMIT 1", day);
  const practiceCount = get(db, "SELECT COUNT(*) AS c FROM cards WHERE status = 'active' AND due_day > ?", day).c;
  const waiting = "n.is_complete = 1 AND n.needs_detail = 0 AND NOT EXISTS (SELECT 1 FROM cards c WHERE c.note_id = n.id)";
  const failed = get(db, `SELECT COUNT(*) AS c FROM notes n WHERE ${waiting} AND (SELECT status FROM jobs WHERE note_id = n.id ORDER BY id DESC LIMIT 1) = 'failed'`).c;
  const waitingTotal = get(db, `SELECT COUNT(*) AS c FROM notes n WHERE ${waiting}`).c;
  const lastJobProblem = get(
    db,
    `SELECT j.last_error FROM jobs j WHERE j.last_error IS NOT NULL AND j.status IN ('queued', 'failed')
       AND NOT EXISTS (SELECT 1 FROM cards c WHERE c.note_id = j.note_id) ORDER BY j.id DESC LIMIT 1`,
  );

  return {
    local_day: day,
    timezone: config.timezone,
    session_size: size,
    due_count: due.length,
    primary_action: primary,
    more_due_after: Math.max(0, due.length - reviewCount),
    next_review: next ? { day: next.due_day, count: next.c } : null,
    practice: { available: !active && practiceCount > 0, count: practiceCount },
    due_preview: due.slice(0, 12).map((c) => ({
      card_id: c.id,
      note_id: c.note_id,
      topic: c.note_topic || c.topic || null,
      video_title: c.video_title || null,
      due_day: c.due_day,
    })),
    attention: {
      pending_generation: waitingTotal - failed,
      failed_generation: failed,
      generation_problem: lastJobProblem ? lastJobProblem.last_error : null,
      needs_detail: get(db, 'SELECT COUNT(*) AS c FROM notes n WHERE n.needs_detail = 1 AND n.is_complete = 1 AND NOT EXISTS (SELECT 1 FROM cards c WHERE c.note_id = n.id)').c,
      drafts: get(db, 'SELECT COUNT(*) AS c FROM notes WHERE is_complete = 0').c,
      cards_to_check: get(db, 'SELECT COUNT(*) AS c FROM cards WHERE needs_review = 1').c,
    },
    totals: {
      notes: get(db, 'SELECT COUNT(*) AS c FROM notes').c,
      cards: get(db, 'SELECT COUNT(*) AS c FROM cards').c,
    },
    llm: { mode: llm.kind, configured: llm.isConfigured(), problem: llm.isConfigured() ? null : llm.notConfiguredReason() },
  };
}

/**
 * Starts a session, or returns the unfinished one. An unfinished session is never
 * replaced by a new set of questions.
 */
export function startSession(app, { kind = 'scheduled', cardId = null } = {}) {
  const { db, clock, config } = app;
  if (kind !== 'scheduled' && kind !== 'practice') throw badRequest('invalid_kind', 'kind must be "scheduled" or "practice".');
  return tx(db, () => {
    const active = activeSession(db);
    if (active) return { sessionId: active.id, resumed: true, kind: active.kind };
    const day = today(app);
    let cards;
    if (kind === 'scheduled') {
      cards = pickDiverse(dueCards(app, day), config.sessionSize);
      if (cards.length === 0) throw conflict('nothing_due', 'Nothing is due right now.');
    } else if (cardId !== null) {
      const card = get(db, `${QUEUE_SELECT} WHERE c.id = ? AND c.status = 'active'`, cardId);
      if (!card) throw notFound('An active card with that id');
      cards = [card];
    } else {
      cards = pickDiverse(practiceCards(app, day), config.sessionSize);
      if (cards.length === 0) throw conflict('nothing_to_practice', 'There is nothing to practice yet. Cards that are due belong to the review.');
    }
    const nowIso = clock.now().toISOString();
    const result = run(db, "INSERT INTO review_sessions (kind, status, local_day, created_at) VALUES (?, 'active', ?, ?)", kind, day, nowIso);
    const sessionId = Number(result.lastInsertRowid);
    cards.forEach((card, position) => run(db, 'INSERT INTO session_items (session_id, position, card_id) VALUES (?, ?, ?)', sessionId, position, card.id));
    app.log.info('session.started', { session: sessionId, kind, cards: cards.map((c) => c.id).join(',') });
    return { sessionId, resumed: false, kind };
  });
}

function itemState(attempt) {
  if (!attempt) return 'unanswered';
  if (attempt.final_grade) return 'finalized';
  if (attempt.grading_status === 'pending') return 'grading';
  return 'awaiting_grade';
}

function parseJson(text, fallback) {
  try {
    const value = JSON.parse(text);
    return value === null || value === undefined ? fallback : value;
  } catch {
    return fallback;
  }
}

/** What the learner may see once an answer exists: rubric, source note, and (when final) the grade. */
function revealAttempt(app, attempt, row, day) {
  const rubric = parseJson(attempt.rubric_snapshot, { essential_points: [], optional_points: [], reference_answer: '', explanation: '' });
  const statusByIndex = new Map(parseJson(attempt.point_results, []).map((r) => [r.index, r.status]));
  const final = Boolean(attempt.final_grade);
  const watchUrl = buildWatchUrl(row.video_id, row.timestamp_seconds);
  const label = formatTimestamp(row.timestamp_seconds);
  const points = (rubric.essential_points || []).map((p, index) => ({
    index,
    point: p.point,
    source_quote: p.source_quote || '',
    status: final ? statusByIndex.get(index) || 'missing' : null,
  }));

  let schedule = null;
  if (final) {
    if (attempt.schedule_applied) {
      schedule = {
        applied: true,
        previous_due_day: attempt.prev_due_day,
        next_due_day: attempt.new_due_day,
        interval_days: attempt.new_interval_days,
        level: attempt.new_level,
        next_interval_if_correct: intervalAfterCorrect(attempt.new_level),
      };
    } else {
      schedule = { applied: false, next_due_day: row.due_day, level: row.level };
    }
  }

  return {
    id: attempt.id,
    kind: attempt.kind,
    answer_text: attempt.answer_text,
    dont_know: Boolean(attempt.dont_know),
    submitted_at: attempt.submitted_at,
    review_day: attempt.review_day,
    grading_status: attempt.grading_status,
    grading_note: attempt.model_error || null,
    final_grade: attempt.final_grade,
    graded_by: attempt.graded_by,
    got_right: attempt.got_right || '',
    points,
    missed_points: final ? points.filter((p) => p.status !== 'covered') : [],
    reference_answer: rubric.reference_answer || '',
    optional_points: rubric.optional_points || [],
    explanation: rubric.explanation || '',
    note: {
      id: row.note_id,
      text: row.note_text,
      timestamp_seconds: row.timestamp_seconds,
      timestamp_label: label,
      watch_url: watchUrl,
      watch_label: `Watch from ${label}`,
      video_id: row.video_id,
      video_title: row.video_title || null,
    },
    card_flag: row.needs_review ? row.needs_review_reason || 'The note changed after this card was written.' : null,
    schedule,
    today: day,
  };
}

const ITEM_SELECT = `
  SELECT si.id AS item_id, si.position, si.card_id,
         c.question, c.topic AS card_topic, c.skill, c.due_day, c.level, c.needs_review, c.needs_review_reason, c.origin,
         n.id AS note_id, n.text AS note_text, n.topic AS note_topic, n.video_id, n.timestamp_seconds,
         v.title AS video_title
  FROM session_items si
  JOIN cards c ON c.id = si.card_id
  JOIN notes n ON n.id = c.note_id
  LEFT JOIN videos v ON v.video_id = n.video_id`;

/** The session as the browser sees it. Answers and source notes stay hidden until an answer is submitted. */
export function sessionView(app, sessionId) {
  const { db } = app;
  const session = get(db, 'SELECT * FROM review_sessions WHERE id = ?', sessionId);
  if (!session) throw notFound('Review session');
  const day = today(app);
  const rows = all(db, `${ITEM_SELECT} WHERE si.session_id = ? ORDER BY si.position`, sessionId);
  const attempts = new Map(all(db, 'SELECT * FROM attempts WHERE session_id = ?', sessionId).map((a) => [a.session_item_id, a]));

  const firstOpen = rows.find((row) => itemState(attempts.get(row.item_id) || null) !== 'finalized');
  const currentId = firstOpen ? firstOpen.item_id : null;
  const items = rows.map((row) => {
    const attempt = attempts.get(row.item_id) || null;
    const state = itemState(attempt);
    return {
      id: row.item_id,
      position: row.position,
      state,
      card: {
        id: row.card_id,
        // Once answered, the wording that was actually answered is shown. Before that,
        // only the current question is sent; later questions stay hidden.
        question: attempt ? attempt.question_snapshot : row.item_id === currentId ? row.question : null,
        topic: row.note_topic || row.card_topic || null,
        video_title: row.video_title || null,
        template: row.origin === 'demo-adapter' && /^Your saved technique begins:/.test(row.question),
      },
      attempt: attempt ? revealAttempt(app, attempt, row, day) : null,
    };
  });

  const view = {
    id: session.id,
    kind: session.kind,
    status: session.status,
    local_day: session.local_day,
    today: day,
    total: items.length,
    done: items.filter((item) => item.state === 'finalized').length,
    current_item_id: session.status === 'active' ? currentId : null,
    items,
    summary: null,
  };
  if (session.status === 'completed') view.summary = buildSummary(view, rows);
  return view;
}

const GRADE_ORDER = { needs_practice: 0, partial: 1, correct: 2 };

/** End-of-session summary. The exercise quotes a reviewed note, so nothing in it is invented. */
function buildSummary(view, rows) {
  const remembered = [];
  const needsPractice = [];
  const clips = new Map();
  for (const item of view.items) {
    const a = item.attempt;
    if (!a || !a.final_grade) continue;
    const entry = { card_id: item.card.id, note_id: a.note.id, question: item.card.question, topic: item.card.topic, grade: a.final_grade, graded_by: a.graded_by };
    if (a.final_grade === 'correct') {
      remembered.push(entry);
    } else {
      needsPractice.push({ ...entry, missed_points: a.missed_points.map((p) => p.point), watch_url: a.note.watch_url, watch_label: a.note.watch_label, video_title: a.note.video_title });
      if (!clips.has(a.note.watch_url)) clips.set(a.note.watch_url, { watch_url: a.note.watch_url, watch_label: a.note.watch_label, video_title: a.note.video_title, note_id: a.note.id });
    }
  }
  const ranked = view.items
    .filter((item) => item.attempt && item.attempt.final_grade)
    .sort((x, y) => GRADE_ORDER[x.attempt.final_grade] - GRADE_ORDER[y.attempt.final_grade] || x.position - y.position);
  let exercise = null;
  if (ranked.length) {
    const pick = ranked[0];
    const row = rows.find((r) => r.item_id === pick.id);
    const where = pick.card.topic ? `your next ${pick.card.topic} project` : 'your next real project';
    exercise = {
      note_id: pick.attempt.note.id,
      text: `In ${where}, do this once without opening the tutorial:`,
      note_text: row ? row.note_text : pick.attempt.note.text,
      check: `Afterwards, compare what you did with the clip at ${pick.attempt.note.timestamp_label}.`,
      watch_url: pick.attempt.note.watch_url,
      watch_label: pick.attempt.note.watch_label,
    };
  }
  return { remembered, needs_practice: needsPractice, clips: [...clips.values()], exercise };
}

/**
 * Writes the final grade and, for a scheduled review, the card's new schedule.
 * Must run inside a transaction. Returns false when the attempt already had a grade.
 */
function finalizeAttempt(app, attemptId, { grade, gradedBy, pointResults, gotRight }) {
  const { db, clock } = app;
  const attempt = get(db, 'SELECT * FROM attempts WHERE id = ?', attemptId);
  if (!attempt || attempt.final_grade || attempt.voided_at) return false;
  const card = get(db, 'SELECT * FROM cards WHERE id = ?', attempt.card_id);
  const nowIso = clock.now().toISOString();

  let applied = 0;
  let next = { level: card.level, dueDay: card.due_day, intervalDays: card.interval_days };
  if (attempt.kind === 'scheduled') {
    next = nextSchedule({ level: card.level }, grade, attempt.review_day);
    applied = 1;
  }
  const updated = run(
    db,
    `UPDATE attempts SET final_grade = ?, graded_by = ?, point_results = ?, got_right = ?, finalized_at = ?, schedule_applied = ?,
                         prev_level = ?, prev_due_day = ?, new_level = ?, new_due_day = ?, new_interval_days = ?
     WHERE id = ? AND final_grade IS NULL AND voided_at IS NULL`,
    grade,
    gradedBy,
    JSON.stringify(pointResults),
    gotRight || '',
    nowIso,
    applied,
    card.level,
    card.due_day,
    next.level,
    next.dueDay,
    next.intervalDays,
    attemptId,
  );
  if (Number(updated.changes) !== 1) return false;
  if (applied) {
    run(
      db,
      `UPDATE cards SET level = ?, interval_days = ?, due_day = ?, last_grade = ?, last_graded_by = ?, last_reviewed_at = ?,
                        last_review_day = ?, updated_at = ?
       WHERE id = ?`,
      next.level,
      next.intervalDays,
      next.dueDay,
      grade,
      gradedBy,
      attempt.submitted_at,
      attempt.review_day,
      nowIso,
      card.id,
    );
  }
  const open = get(
    db,
    `SELECT COUNT(*) AS c FROM session_items si LEFT JOIN attempts a ON a.session_item_id = si.id
     WHERE si.session_id = ? AND (a.id IS NULL OR a.final_grade IS NULL)`,
    attempt.session_id,
  ).c;
  if (open === 0) run(db, "UPDATE review_sessions SET status = 'completed', completed_at = ? WHERE id = ? AND status = 'active'", nowIso, attempt.session_id);
  app.log.info('attempt.finalized', {
    attempt: attemptId,
    card: card.id,
    kind: attempt.kind,
    grade,
    graded_by: gradedBy,
    due: applied ? `${card.due_day}->${next.dueDay}` : 'unchanged',
  });
  return true;
}

/**
 * Records the learner's answer to one question. Idempotent per question: a second
 * submit returns the first attempt untouched.
 */
export function submitAnswer(app, sessionId, itemId, body) {
  const { db, clock, config, llm } = app;
  const outcome = tx(db, () => {
    const session = get(db, 'SELECT * FROM review_sessions WHERE id = ?', sessionId);
    if (!session) throw notFound('Review session');
    const item = get(db, 'SELECT * FROM session_items WHERE id = ? AND session_id = ?', itemId, sessionId);
    if (!item) throw notFound('Question');
    const existing = get(db, 'SELECT id FROM attempts WHERE session_item_id = ?', itemId);
    if (existing) return { attemptId: existing.id, duplicate: true, startModel: false };
    if (session.status !== 'active') throw conflict('session_closed', 'This review session is closed.');

    const dontKnow = Boolean(body && body.dont_know);
    const answer = dontKnow ? '' : cleanText(body && body.answer_text);
    if (!dontKnow && !answer) throw badRequest('empty_answer', 'Write an answer, or choose "I don\'t know".', { field: 'answer_text' });
    if (answer.length > MAX_ANSWER_LENGTH) throw badRequest('answer_too_long', `An answer can be at most ${MAX_ANSWER_LENGTH} characters.`, { field: 'answer_text' });

    const card = parseCard(get(db, 'SELECT * FROM cards WHERE id = ?', item.card_id));
    const now = clock.now();
    const rubric = {
      reference_answer: card.reference_answer,
      essential_points: card.essential_points,
      optional_points: card.optional_points,
      explanation: card.explanation,
    };
    let gradingStatus = 'not_needed';
    let gradingNote = null;
    if (!dontKnow) {
      if (!config.llm.grading) {
        gradingStatus = 'unavailable';
        gradingNote = 'Model grading is switched off (VRC_MODEL_GRADING=false).';
      } else if (!llm.isConfigured()) {
        gradingStatus = 'unavailable';
        gradingNote = llm.notConfiguredReason();
      } else {
        gradingStatus = 'pending';
      }
    }
    const submissionId = body && body.submission_id ? String(body.submission_id).slice(0, 100) : null;
    const result = run(
      db,
      `INSERT INTO attempts (session_item_id, session_id, card_id, note_id, kind, submission_id, answer_text, dont_know, submitted_at,
                             review_day, question_snapshot, rubric_snapshot, grading_status, model_error)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      itemId,
      sessionId,
      card.id,
      card.note_id,
      session.kind,
      submissionId,
      answer,
      dontKnow ? 1 : 0,
      now.toISOString(),
      localDay(now, config.timezone),
      card.question,
      JSON.stringify(rubric),
      gradingStatus,
      gradingNote,
    );
    const attemptId = Number(result.lastInsertRowid);
    app.log.info('attempt.recorded', { attempt: attemptId, session: sessionId, card: card.id, kind: session.kind, dont_know: dontKnow ? 1 : 0 });
    if (dontKnow) {
      finalizeAttempt(app, attemptId, {
        grade: 'needs_practice',
        gradedBy: 'learner',
        pointResults: card.essential_points.map((_, index) => ({ index, status: 'missing' })),
        gotRight: '',
      });
    }
    return { attemptId, duplicate: false, startModel: gradingStatus === 'pending' };
  });
  if (outcome.startModel) app.grader.start(outcome.attemptId);
  return outcome;
}

/** Asks the model which essential points the answer covers. One retry for an unusable reply, one for a hiccup. */
export async function gradeWithModel(app, { question, rubric, answer }) {
  const { llm, config } = app;
  const input = { question, essential_points: rubric.essential_points, reference_answer: rubric.reference_answer, learner_answer: answer };
  const messages = gradingMessages(input);
  let lastProblem = 'no reply';
  let retriedTransport = false;
  for (let round = 1; round <= 2; round++) {
    let reply;
    try {
      reply = await llm.chatJson({ task: 'grade_answer', input, messages, maxTokens: config.llm.maxTokens, timeoutMs: config.llm.gradeTimeoutMs });
    } catch (err) {
      if (err instanceof LlmOutputError && round < 2) {
        lastProblem = err.message;
        messages.push({ role: 'assistant', content: err.raw || '(empty)' }, { role: 'user', content: rejectionMessage(['Reply with one JSON object and nothing else.']) });
        continue;
      }
      if (err instanceof LlmUnavailableError && !retriedTransport && /HTTP (429|5\d\d)/.test(err.message)) {
        retriedTransport = true;
        round--;
        await new Promise((resolve) => setTimeout(resolve, app.retryDelayMs ?? 1500));
        continue;
      }
      throw err;
    }
    const checked = validateGradeOutput(reply.json, { pointCount: rubric.essential_points.length, answerText: answer });
    if (checked.ok) return { ...checked, model: reply.model };
    lastProblem = checked.errors.slice(0, 3).join(' ');
    messages.push({ role: 'assistant', content: reply.raw || JSON.stringify(reply.json) }, { role: 'user', content: rejectionMessage(checked.errors) });
  }
  throw new LlmOutputError(`The model's grading could not be used: ${lastProblem}`);
}

/**
 * Runs model grading for one attempt and stores the result. If the learner has
 * already chosen a grade, the model's reply is kept for the record and changes nothing.
 */
export async function runModelGrading(app, attemptId) {
  const { db, clock, log } = app;
  const attempt = get(db, 'SELECT * FROM attempts WHERE id = ?', attemptId);
  if (!attempt || attempt.final_grade || attempt.voided_at || attempt.grading_status !== 'pending') return;
  const rubric = parseJson(attempt.rubric_snapshot, null);
  let result = null;
  let problem = null;
  try {
    result = await gradeWithModel(app, { question: attempt.question_snapshot, rubric, answer: attempt.answer_text });
  } catch (err) {
    problem = err instanceof LlmUnavailableError || err instanceof LlmOutputError ? err.message : `Unexpected error: ${err && err.message ? err.message : String(err)}`;
    if (!(err instanceof LlmUnavailableError || err instanceof LlmOutputError)) log.error('grading.crashed', { attempt: attemptId, error: err && err.stack ? err.stack : String(err) });
  }

  tx(db, () => {
    const nowIso = clock.now().toISOString();
    const fresh = get(db, 'SELECT final_grade, voided_at FROM attempts WHERE id = ?', attemptId);
    if (!fresh) return;
    const alreadyFinal = Boolean(fresh.final_grade || fresh.voided_at);
    if (!result) {
      run(db, "UPDATE attempts SET model_error = ?, model_responded_at = ?, grading_status = CASE WHEN final_grade IS NULL THEN 'unavailable' ELSE grading_status END WHERE id = ?", problem, nowIso, attemptId);
      log.warn('grading.unavailable', { attempt: attemptId, problem });
      return;
    }
    const verdict = decideVerdict(result.points);
    const sure = result.confidence === 'high';
    run(
      db,
      `UPDATE attempts SET model_name = ?, model_verdict = ?, model_feedback = ?, model_responded_at = ?, model_error = NULL,
                           grading_status = ?
       WHERE id = ?`,
      result.model || app.llm.label(),
      verdict,
      JSON.stringify({ points: result.points, got_right: result.gotRight, confidence: result.confidence }),
      nowIso,
      sure ? 'graded' : 'ambiguous',
      attemptId,
    );
    if (alreadyFinal) {
      log.info('grading.late_reply_ignored', { attempt: attemptId, model_verdict: verdict });
      return;
    }
    if (sure) {
      finalizeAttempt(app, attemptId, {
        grade: verdict,
        gradedBy: 'model',
        pointResults: result.points.map((p) => ({ index: p.index, status: p.status, evidence: p.evidence })),
        gotRight: result.gotRight,
      });
    } else {
      log.info('grading.ambiguous', { attempt: attemptId });
    }
  });
}

export function createGrader(app) {
  const running = new Map();
  return {
    start(attemptId) {
      if (running.has(attemptId)) return running.get(attemptId);
      const promise = runModelGrading(app, attemptId)
        .catch((err) => app.log.error('grading.failed', { attempt: attemptId, error: String(err && err.message ? err.message : err) }))
        .finally(() => running.delete(attemptId));
      running.set(attemptId, promise);
      return promise;
    },
    /** Resolves when no grading call is in flight. Used by tests and by shutdown. */
    idle() {
      return Promise.all([...running.values()]);
    },
    /** Attempts left "pending" by a restart can only be graded by the learner or by asking again. */
    recoverInterrupted() {
      const result = run(
        app.db,
        "UPDATE attempts SET grading_status = 'unavailable', model_error = 'Model grading was interrupted by a restart.' WHERE grading_status = 'pending' AND final_grade IS NULL",
      );
      if (result.changes) app.log.info('grading.recovered', { count: Number(result.changes) });
    },
  };
}

/** The learner compares the answer with the rubric and chooses the grade. */
export function selfGrade(app, attemptId, body) {
  const { db } = app;
  const grade = body && body.grade;
  if (!GRADES.includes(grade)) throw badRequest('invalid_grade', 'grade must be correct, partial or needs_practice.');
  return tx(db, () => {
    const attempt = get(db, 'SELECT * FROM attempts WHERE id = ?', attemptId);
    if (!attempt) throw notFound('Attempt');
    if (attempt.final_grade) return { attemptId, sessionId: attempt.session_id, changed: false };
    const session = get(db, 'SELECT status FROM review_sessions WHERE id = ?', attempt.session_id);
    if (attempt.voided_at || !session || session.status !== 'active') throw conflict('session_closed', 'This review session is closed.');

    const rubric = parseJson(attempt.rubric_snapshot, { essential_points: [] });
    const total = rubric.essential_points.length;
    const ticked = new Set((Array.isArray(body.covered_points) ? body.covered_points : []).filter((i) => Number.isInteger(i) && i >= 0 && i < total));
    const pointResults = rubric.essential_points.map((_, index) => {
      let status = ticked.has(index) ? 'covered' : 'missing';
      if (grade === 'correct') status = 'covered';
      return { index, status };
    });
    const covered = pointResults.filter((p) => p.status === 'covered').map((p) => rubric.essential_points[p.index].point);
    // Shown under "What you got right"; the byline already says the learner graded it.
    const gotRight = covered.join(' ');
    const changed = finalizeAttempt(app, attemptId, { grade, gradedBy: 'learner', pointResults, gotRight });
    return { attemptId, sessionId: attempt.session_id, changed };
  });
}

/** "Try the model again" for an attempt that has no final grade yet. */
export function requestRegrade(app, attemptId) {
  const { db, config, llm } = app;
  const outcome = tx(db, () => {
    const attempt = get(db, 'SELECT * FROM attempts WHERE id = ?', attemptId);
    if (!attempt) throw notFound('Attempt');
    if (attempt.final_grade || attempt.voided_at) return { sessionId: attempt.session_id, started: false };
    if (!config.llm.grading || !llm.isConfigured()) throw conflict('model_unavailable', llm.isConfigured() ? 'Model grading is switched off.' : llm.notConfiguredReason());
    run(db, "UPDATE attempts SET grading_status = 'pending', model_error = NULL WHERE id = ?", attemptId);
    return { sessionId: attempt.session_id, started: true };
  });
  if (outcome.started) app.grader.start(attemptId);
  return outcome;
}

/** Ends a session early. Finished answers stay; an answer without a grade is voided, its card stays due. */
export function abandonSession(app, sessionId) {
  const { db, clock } = app;
  return tx(db, () => {
    const session = get(db, 'SELECT * FROM review_sessions WHERE id = ?', sessionId);
    if (!session) throw notFound('Review session');
    if (session.status !== 'active') return { sessionId, changed: false };
    const nowIso = clock.now().toISOString();
    run(db, 'UPDATE attempts SET voided_at = ? WHERE session_id = ? AND final_grade IS NULL', nowIso, sessionId);
    run(db, "UPDATE review_sessions SET status = 'abandoned', completed_at = ? WHERE id = ?", nowIso, sessionId);
    app.log.info('session.abandoned', { session: sessionId });
    return { sessionId, changed: true };
  });
}

export function getActiveSessionId(app) {
  const session = activeSession(app.db);
  return session ? session.id : null;
}
