// Deterministic checks on model output. Nothing a model returns is stored or used
// before it passes here. The checks are deliberately strict: a rejected card costs
// one retry, an invented step costs the learner's trust.

import { alnumKey, cleanText, containsLoose, looseText } from '../textnorm.js';
import { GRADES } from '../scheduler.js';

export const QUESTION_TYPES = ['decision', 'diagnose', 'predict', 'order', 'next_step'];

const NUMBER_WORDS = {
  zero: '0', one: '1', two: '2', three: '3', four: '4', five: '5', six: '6', seven: '7', eight: '8', nine: '9', ten: '10',
  eleven: '11', twelve: '12', ek: '1', teen: '3', chaar: '4', char: '4', paanch: '5', panch: '5', das: '10',
};

// Capitalised words a model may use for emphasis or as everyday abbreviations.
// They are not treated as technical names that must come from the note.
const COMMON_CAPS = new Set(
  'AI UI OK ID URL API JSON PC GPU CPU RAM FPS HD NOT ONLY AND OR BEFORE AFTER ALL ONE SAME NEVER ALWAYS MUST DO NO YES THE IF THEN WHY WHAT HOW WHEN'.split(' '),
);

function stringField(raw, key, min, max, errors, { required = true } = {}) {
  const value = raw[key];
  if (value === undefined || value === null || value === '') {
    if (required) errors.push(`"${key}" is missing.`);
    return '';
  }
  if (typeof value !== 'string') {
    errors.push(`"${key}" must be a string.`);
    return '';
  }
  const text = cleanText(value);
  if (text.length < min) errors.push(`"${key}" is too short.`);
  if (text.length > max) errors.push(`"${key}" is too long (max ${max} characters).`);
  return text;
}

function numbersIn(text) {
  return (String(text).match(/\d+(?:[.,]\d+)?/g) || []).map((n) => n.replace(',', '.'));
}

/**
 * Removes "1) ... 2) ... 3) ..." style list markers so step numbering is not mistaken
 * for invented values. Only a clean run 1, 2, 3... counts; a lone "20." stays and is checked.
 */
function stripListMarkers(text) {
  const source = String(text);
  const marker = /(^|[\s;:(])\(?(\d{1,2})[.)](?=\s)/g;
  const found = [];
  let m;
  while ((m = marker.exec(source)) !== null) {
    found.push({ start: m.index + m[1].length, end: m.index + m[0].length, n: Number(m[2]) });
  }
  if (found.length < 2 || !found.every((f, i) => f.n === i + 1)) return source;
  let out = '';
  let pos = 0;
  for (const f of found) {
    out += `${source.slice(pos, f.start)} `;
    pos = f.end;
  }
  return out + source.slice(pos);
}

function identifierTokens(text) {
  const tokens = String(text).match(/[A-Za-z0-9_][A-Za-z0-9_.\-/]*[A-Za-z0-9_]|[A-Za-z0-9_]/g) || [];
  return tokens.filter((t) => {
    if (COMMON_CAPS.has(t)) return false;
    if (/_/.test(t)) return true; // snake_case
    if (/[a-z][A-Z]/.test(t)) return true; // camelCase, ComfyUI
    if (/[A-Z]{2,}[a-z]/.test(t)) return true; // KSampler
    if (/^[A-Z][A-Z0-9]{1,}$/.test(t)) return true; // CFG, SDXL, VAE
    if (/[A-Za-z]\d|\d[A-Za-z]/.test(t)) return true; // sd15, 1080p
    if (/[A-Za-z]\.[A-Za-z]{2,5}$/.test(t) && !/^[A-Z]?[a-z]+\.[A-Z][a-z]+$/.test(t)) return true; // file.ext
    return false;
  });
}

/**
 * Checks that card text adds nothing technical that is not in the note:
 * no new numbers, no timestamps, no links, no new identifier-like names.
 */
export function groundingErrors(cardParts, sourceText) {
  const errors = [];
  const parts = Array.isArray(cardParts) ? cardParts : [cardParts];
  const cardText = parts.map(stripListMarkers).join('\n');
  if (/https?:\/\/|\bwww\./i.test(cardText)) errors.push('The card must not contain links.');

  const sourceLoose = looseText(sourceText);
  const cardTimes = cardText.match(/\b\d{1,2}:\d{2}(?::\d{2})?\b/g) || [];
  const newTimes = [...new Set(cardTimes.filter((t) => !sourceLoose.includes(t)))];
  if (newTimes.length) errors.push(`Do not mention timestamps (${newTimes.join(', ')}).`);

  const sourceNumbers = new Set(numbersIn(sourceText));
  for (const word of sourceLoose.match(/[a-z]+/g) || []) if (NUMBER_WORDS[word]) sourceNumbers.add(NUMBER_WORDS[word]);
  const withoutTimes = cardText.replace(/\b\d{1,2}:\d{2}(?::\d{2})?\b/g, ' ');
  const newNumbers = [...new Set(numbersIn(withoutTimes).filter((n) => !sourceNumbers.has(n)))];
  if (newNumbers.length) errors.push(`These numbers are not in the note: ${newNumbers.join(', ')}. Use only values the note states.`);

  const sourceKey = alnumKey(sourceText);
  const newNames = [...new Set(identifierTokens(cardText).filter((t) => !/^\d+([.,]\d+)?$/.test(t) && !sourceKey.includes(alnumKey(t))))];
  if (newNames.length) errors.push(`These names are not in the note: ${newNames.join(', ')}. Remove them or use the note's own words.`);
  return errors;
}

/**
 * Validates the reply to the card-writing task.
 * Returns { ok: true, kind: 'card', card } | { ok: true, kind: 'needs_detail', suggestion } | { ok: false, errors }.
 */
export function validateCardOutput(raw, { noteText, contextText = '' }) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { ok: false, errors: ['The reply must be one JSON object.'] };

  if (raw.status === 'needs_detail') {
    const suggestion = typeof raw.suggestion === 'string' ? cleanText(raw.suggestion, 500) : '';
    if (suggestion.length < 15) return { ok: false, errors: ['"needs_detail" needs a concrete "suggestion" that says what to add.'] };
    return { ok: true, kind: 'needs_detail', suggestion };
  }
  if (raw.status !== 'card') return { ok: false, errors: ['"status" must be "card" or "needs_detail".'] };

  const errors = [];
  const question = stringField(raw, 'question', 15, 500, errors);
  const referenceAnswer = stringField(raw, 'reference_answer', 3, 700, errors);
  const explanation = stringField(raw, 'explanation', 3, 700, errors);
  const topic = stringField(raw, 'topic', 0, 60, errors, { required: false });
  const skill = stringField(raw, 'skill', 0, 120, errors, { required: false });
  const questionType = QUESTION_TYPES.includes(raw.question_type) ? raw.question_type : null;

  const essential = [];
  if (!Array.isArray(raw.essential_points) || raw.essential_points.length < 1 || raw.essential_points.length > 4) {
    errors.push('"essential_points" must be a list of 1 to 3 items.');
  } else {
    raw.essential_points.forEach((item, i) => {
      if (!item || typeof item !== 'object' || typeof item.point !== 'string' || typeof item.source_quote !== 'string') {
        errors.push(`essential_points[${i}] must be {"point": "...", "source_quote": "..."}.`);
        return;
      }
      const point = cleanText(item.point);
      const quote = cleanText(item.source_quote);
      if (point.length < 3 || point.length > 240) errors.push(`essential_points[${i}].point must be 3 to 240 characters.`);
      if (!quote || !containsLoose(noteText, quote)) {
        errors.push(`essential_points[${i}].source_quote must be words copied exactly from note_text.`);
      } else if (looseText(quote).split(' ').length < 2 && looseText(noteText).split(' ').length > 3) {
        errors.push(`essential_points[${i}].source_quote is a single word. Quote the phrase that supports the point.`);
      }
      essential.push({ point, source_quote: quote });
    });
  }

  const optional = [];
  if (raw.optional_points !== undefined && raw.optional_points !== null) {
    if (!Array.isArray(raw.optional_points) || raw.optional_points.length > 4) {
      errors.push('"optional_points" must be a list of at most 3 short strings.');
    } else {
      for (const item of raw.optional_points) {
        const text = cleanText(typeof item === 'string' ? item : item && typeof item.point === 'string' ? item.point : '');
        if (!text || text.length > 240) errors.push('Every optional point must be a string of at most 240 characters.');
        else optional.push(text);
      }
    }
  }

  if (/\btimestamps?\b|\bwhich minute\b|\bat what (time|minute|point in the video)\b|\b(in|from|according to) (the|your|this) (video|tutorial|note)\b/i.test(question)) {
    errors.push('The question must be about doing the technique, not about the video, the note or a timestamp.');
  }
  for (const item of essential) {
    if (looseText(item.source_quote).split(' ').length >= 5 && containsLoose(question, item.source_quote)) {
      errors.push('The question contains the answer. Ask about the situation without quoting the note.');
      break;
    }
  }

  const cardParts = [question, referenceAnswer, explanation, ...essential.map((e) => e.point), ...optional];
  errors.push(...groundingErrors(cardParts, `${noteText}\n${contextText}`));

  if (errors.length) return { ok: false, errors };
  return {
    ok: true,
    kind: 'card',
    card: { question, question_type: questionType, reference_answer: referenceAnswer, essential_points: essential, optional_points: optional, explanation, topic, skill },
  };
}

const POINT_STATUSES = ['covered', 'missing', 'contradicted'];

/**
 * Validates the reply to the grading task.
 * Returns { ok: true, points, gotRight, confidence } | { ok: false, errors }.
 * A "covered" or "contradicted" claim must quote words that really are in the answer.
 */
export function validateGradeOutput(raw, { pointCount, answerText }) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { ok: false, errors: ['The reply must be one JSON object.'] };
  const errors = [];
  if (!Array.isArray(raw.points)) return { ok: false, errors: ['"points" must be a list with one entry per essential point.'] };

  const byIndex = new Map();
  for (const item of raw.points) {
    if (!item || typeof item !== 'object' || !Number.isInteger(item.index) || item.index < 0 || item.index >= pointCount) {
      errors.push(`Every entry in "points" needs an "index" from 0 to ${pointCount - 1}.`);
      continue;
    }
    if (byIndex.has(item.index)) {
      errors.push(`Index ${item.index} appears more than once.`);
      continue;
    }
    if (!POINT_STATUSES.includes(item.status)) {
      errors.push(`points[${item.index}].status must be covered, missing or contradicted.`);
      continue;
    }
    const evidence = typeof item.evidence === 'string' ? cleanText(item.evidence, 600) : '';
    if (item.status !== 'missing' && (!evidence || !containsLoose(answerText, evidence))) {
      errors.push(`points[${item.index}].evidence must be words copied exactly from learner_answer.`);
      continue;
    }
    byIndex.set(item.index, { index: item.index, status: item.status, evidence: item.status === 'missing' ? '' : evidence });
  }
  for (let i = 0; i < pointCount; i++) if (!byIndex.has(i) && !errors.length) errors.push(`Index ${i} is missing from "points".`);
  if (errors.length) return { ok: false, errors };

  const points = [...byIndex.values()].sort((a, b) => a.index - b.index);
  const gotRight = typeof raw.got_right === 'string' ? cleanText(raw.got_right, 300) : '';
  const confidence = raw.confidence === 'high' ? 'high' : 'low';
  return { ok: true, points, gotRight, confidence };
}

/**
 * The verdict is computed here, never chosen by the model:
 *   Correct        = every essential point covered and nothing contradicted
 *   Needs practice = nothing covered, or any point contradicted
 *   Partial        = everything in between
 */
export function decideVerdict(points) {
  if (!points.length) return 'needs_practice';
  if (points.some((p) => p.status === 'contradicted')) return 'needs_practice';
  const covered = points.filter((p) => p.status === 'covered').length;
  if (covered === points.length) return 'correct';
  if (covered === 0) return 'needs_practice';
  return 'partial';
}

/** Structural check for a card written or edited by the learner. The learner is the authority on content. */
export function validateHumanCard(input, existing = null) {
  const errors = [];
  const question = cleanText(input.question, 800);
  const referenceAnswer = cleanText(input.reference_answer, 1200);
  const explanation = cleanText(input.explanation || '', 1200);
  const topic = cleanText(input.topic || '', 60);
  const skill = cleanText(input.skill || '', 120);
  if (question.length < 5) errors.push({ field: 'question', message: 'Write the question (at least 5 characters).' });
  if (referenceAnswer.length < 1) errors.push({ field: 'reference_answer', message: 'Write the reference answer.' });

  const previousQuotes = new Map();
  if (existing) for (const p of existing.essential_points || []) previousQuotes.set(looseText(p.point), p.source_quote || '');
  const essentialRaw = Array.isArray(input.essential_points) ? input.essential_points : [];
  const essential = [];
  for (const item of essentialRaw) {
    const point = cleanText(typeof item === 'string' ? item : item && item.point, 240);
    if (!point) continue;
    const quote = typeof item === 'object' && item && typeof item.source_quote === 'string' ? cleanText(item.source_quote, 600) : previousQuotes.get(looseText(point)) || '';
    essential.push({ point, source_quote: quote });
  }
  if (essential.length < 1) errors.push({ field: 'essential_points', message: 'Add at least one essential point.' });
  if (essential.length > 6) errors.push({ field: 'essential_points', message: 'Keep it to 6 essential points or fewer.' });

  const optional = (Array.isArray(input.optional_points) ? input.optional_points : [])
    .map((item) => cleanText(typeof item === 'string' ? item : item && item.point, 240))
    .filter(Boolean)
    .slice(0, 6);

  if (errors.length) return { ok: false, errors };
  return { ok: true, card: { question, reference_answer: referenceAnswer, essential_points: essential, optional_points: optional, explanation, topic, skill } };
}

export { GRADES };
