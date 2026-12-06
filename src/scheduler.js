// The whole spaced-repetition rule. Pure functions: no clock, no database, no model.
//
// level = how many scheduled reviews in a row were Correct (0 to 4).
//
//   new card            -> due the day after the note was captured, level 0
//   Correct             -> next interval from 3, 7, 14, 30 days (stays at 30), level + 1
//   Partial             -> due tomorrow, level unchanged
//   Needs practice      -> due tomorrow, level back to 0
//   "I don't know"      -> same as Needs practice
//
// Practice sessions never call nextSchedule, so they never move a due date.

import { addDays } from './time.js';

export const INTERVALS = [3, 7, 14, 30];
export const MAX_LEVEL = INTERVALS.length;
export const GRADES = ['correct', 'partial', 'needs_practice'];

/** Schedule of a brand-new card. capturedDay is the learner-local day the note was saved. */
export function initialSchedule(capturedDay) {
  return { level: 0, intervalDays: 1, dueDay: addDays(capturedDay, 1) };
}

/**
 * Schedule after one finalized scheduled review.
 * reviewDay is the learner-local day on which the answer was submitted.
 */
export function nextSchedule(current, grade, reviewDay) {
  const level = clampLevel(current.level);
  if (grade === 'correct') {
    const intervalDays = INTERVALS[Math.min(level, INTERVALS.length - 1)];
    return { level: Math.min(level + 1, MAX_LEVEL), intervalDays, dueDay: addDays(reviewDay, intervalDays) };
  }
  if (grade === 'partial') {
    return { level, intervalDays: 1, dueDay: addDays(reviewDay, 1) };
  }
  if (grade === 'needs_practice') {
    return { level: 0, intervalDays: 1, dueDay: addDays(reviewDay, 1) };
  }
  throw new Error(`Unknown grade "${grade}"`);
}

/** The interval a Correct answer would earn at this level. Used to explain the schedule. */
export function intervalAfterCorrect(level) {
  return INTERVALS[Math.min(clampLevel(level), INTERVALS.length - 1)];
}

function clampLevel(level) {
  const n = Number.isInteger(level) ? level : 0;
  return Math.max(0, Math.min(MAX_LEVEL, n));
}
