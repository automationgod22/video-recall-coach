// Cards: one per note. A card holds the question, the rubric and its own schedule.

import { get, run, tx } from './db.js';
import { sha256 } from './textnorm.js';
import { initialSchedule } from './scheduler.js';
import { HttpError, notFound, conflict } from './errors.js';
import { validateHumanCard } from './llm/validate.js';

function safeJson(text, fallback) {
  try {
    const value = JSON.parse(text);
    return value === null || value === undefined ? fallback : value;
  } catch {
    return fallback;
  }
}

/** Fingerprint of the note content a card was written from. */
export function noteContentHash(note) {
  return sha256(`${note.video_id}\n${note.timestamp_seconds}\n${note.text}`);
}

export function parseCard(row) {
  if (!row) return null;
  return { ...row, essential_points: safeJson(row.essential_points, []), optional_points: safeJson(row.optional_points, []) };
}

export function getCard(db, id) {
  return parseCard(get(db, 'SELECT * FROM cards WHERE id = ?', id));
}

export function getCardByNote(db, noteId) {
  return parseCard(get(db, 'SELECT * FROM cards WHERE note_id = ?', noteId));
}

/**
 * Inserts a card for the note, or replaces the wording of the existing card.
 * Replacing never touches level, due_day or review history. Call inside a transaction.
 */
export function storeCardContent(app, note, content, origin, { humanEdited = false } = {}) {
  const { db, clock } = app;
  const nowIso = clock.now().toISOString();
  const existing = get(db, 'SELECT id FROM cards WHERE note_id = ?', note.id);
  const fields = [
    content.question,
    content.question_type || null,
    content.reference_answer,
    JSON.stringify(content.essential_points),
    JSON.stringify(content.optional_points || []),
    content.explanation || '',
    content.topic || null,
    content.skill || null,
  ];
  if (!existing) {
    const schedule = initialSchedule(note.created_local_day);
    const result = run(
      db,
      `INSERT INTO cards (question, question_type, reference_answer, essential_points, optional_points, explanation, topic, skill,
                          note_id, status, origin, human_edited, edit_version, needs_review, source_note_hash,
                          level, interval_days, due_day, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?, 0, ?, ?, ?, ?, ?, ?)`,
      ...fields,
      note.id,
      origin,
      humanEdited ? 1 : 0,
      humanEdited ? 1 : 0,
      noteContentHash(note),
      schedule.level,
      schedule.intervalDays,
      schedule.dueDay,
      nowIso,
      nowIso,
    );
    return { cardId: Number(result.lastInsertRowid), created: true };
  }
  run(
    db,
    `UPDATE cards SET question = ?, question_type = ?, reference_answer = ?, essential_points = ?, optional_points = ?,
                      explanation = ?, topic = ?, skill = ?, origin = ?, human_edited = ?, edit_version = edit_version + ?,
                      needs_review = 0, needs_review_reason = NULL, source_note_hash = ?, updated_at = ?
     WHERE id = ?`,
    ...fields,
    origin,
    humanEdited ? 1 : 0,
    humanEdited ? 1 : 0,
    noteContentHash(note),
    nowIso,
    existing.id,
  );
  return { cardId: existing.id, created: false };
}

/** The learner edits a card. The edit is marked so background jobs never overwrite it. */
export function updateCardByHuman(app, cardId, input) {
  const { db, clock } = app;
  return tx(db, () => {
    const card = getCard(db, cardId);
    if (!card) throw notFound('Card');
    const checked = validateHumanCard(input, card);
    if (!checked.ok) throw new HttpError(400, 'invalid_card', checked.errors[0].message, { fields: checked.errors });
    const c = checked.card;
    run(
      db,
      `UPDATE cards SET question = ?, reference_answer = ?, essential_points = ?, optional_points = ?, explanation = ?,
                        topic = ?, skill = ?, human_edited = 1, edit_version = edit_version + 1,
                        needs_review = 0, needs_review_reason = NULL, updated_at = ?
       WHERE id = ?`,
      c.question,
      c.reference_answer,
      JSON.stringify(c.essential_points),
      JSON.stringify(c.optional_points),
      c.explanation,
      c.topic || card.topic || null,
      c.skill || null,
      clock.now().toISOString(),
      cardId,
    );
    return cardId;
  });
}

/** The learner writes the card for a note that has none (works with no language model at all). */
export function createCardByHuman(app, noteId, input) {
  const { db, clock } = app;
  return tx(db, () => {
    const note = get(db, 'SELECT * FROM notes WHERE id = ?', noteId);
    if (!note) throw notFound('Note');
    if (!note.is_complete) throw new HttpError(400, 'note_is_draft', 'Add a link, a timestamp and text to the note before writing its card.');
    if (get(db, 'SELECT id FROM cards WHERE note_id = ?', noteId)) throw conflict('card_exists', 'This note already has a card. Edit that card instead.');
    const checked = validateHumanCard(input, null);
    if (!checked.ok) throw new HttpError(400, 'invalid_card', checked.errors[0].message, { fields: checked.errors });
    const { cardId } = storeCardContent(app, note, checked.card, 'learner', { humanEdited: true });
    const nowIso = clock.now().toISOString();
    run(db, "UPDATE jobs SET status = 'skipped', result_note = 'The learner wrote the card.', updated_at = ? WHERE note_id = ? AND status = 'queued'", nowIso, noteId);
    run(db, 'UPDATE notes SET needs_detail = 0, detail_suggestion = NULL, updated_at = ? WHERE id = ?', nowIso, noteId);
    return cardId;
  });
}

export function setCardStatus(app, cardId, status) {
  const { db, clock } = app;
  const result = run(db, 'UPDATE cards SET status = ?, updated_at = ? WHERE id = ?', status, clock.now().toISOString(), cardId);
  if (result.changes !== 1) throw notFound('Card');
}

/** "The card still fits my changed note": clears the review flag, keeps everything else. */
export function acceptCard(app, cardId) {
  const { db, clock } = app;
  return tx(db, () => {
    const card = get(db, 'SELECT c.id, c.note_id FROM cards c WHERE c.id = ?', cardId);
    if (!card) throw notFound('Card');
    const note = get(db, 'SELECT * FROM notes WHERE id = ?', card.note_id);
    run(
      db,
      'UPDATE cards SET needs_review = 0, needs_review_reason = NULL, source_note_hash = ?, updated_at = ? WHERE id = ?',
      noteContentHash(note),
      clock.now().toISOString(),
      cardId,
    );
  });
}
