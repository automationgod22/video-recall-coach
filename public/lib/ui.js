// Shared pieces of the interface: cue chips, badges, toasts, drafts kept in this browser.

import { h, svgIcon } from './dom.js';
import { GRADE_LABELS, dayLabel, dueLabel, plural, relativeDay } from '/shared/format.js';

export { GRADE_LABELS, dayLabel, dueLabel, plural, relativeDay };

export const PLAY_PATH = 'M2.5 1.2v9.6L10.6 6z';

export const isMac = /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent);

/** Only http(s) links become clickable; anything else is shown as text. */
export function safeHref(url) {
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? parsed.href : null;
  } catch {
    return null;
  }
}

/** The "Watch from 07:40" button. Opens YouTube at that second in a new tab. */
export function cueChip(watchUrl, label, { compact = false, word = 'Watch from' } = {}) {
  const href = watchUrl ? safeHref(watchUrl) : null;
  if (!href) return h('span', { class: 'cue-missing', text: 'no link' });
  const timeText = label || 'start';
  return h(
    'a',
    {
      class: compact ? 'cue compact' : 'cue',
      href,
      target: '_blank',
      rel: 'noopener noreferrer',
      title: label ? `Open the video at ${label}` : 'Open the video',
      'aria-label': label ? `${word} ${label} (opens YouTube in a new tab)` : 'Open the video (opens YouTube in a new tab)',
    },
    svgIcon(PLAY_PATH),
    compact ? null : h('span', { text: label ? word : 'Open video' }),
    label ? h('span', { class: 'tc', text: timeText }) : null,
  );
}

export function kbd(text) {
  return h('kbd', { text });
}

export function shortcutHint(...parts) {
  return h('p', { class: 'hint kbd-hint' }, ...parts);
}

export function modKey() {
  return isMac ? '⌘' : 'Ctrl';
}

export function spinner() {
  return h('span', { class: 'spinner', 'aria-hidden': 'true' });
}

export function errorText(err) {
  if (!err) return 'Something went wrong.';
  return err.message || String(err);
}

let toastTimer = null;
export function toast(message, kind = 'info') {
  const holder = document.getElementById('toast');
  if (!holder) return;
  while (holder.firstChild) holder.removeChild(holder.firstChild);
  const el = h('div', { class: `toast ${kind === 'error' ? 'error' : ''}`, text: message });
  holder.append(el);
  requestAnimationFrame(() => el.classList.add('show'));
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    el.classList.remove('show');
    setTimeout(() => el.remove(), 250);
  }, kind === 'error' ? 6500 : 3800);
}

export function gradeBadge(grade) {
  if (!grade) return null;
  const cls = grade === 'correct' ? 'ok' : grade === 'partial' ? 'warn' : 'bad';
  return h('span', { class: `badge ${cls}`, text: GRADE_LABELS[grade] || grade });
}

export function gradeDots(grades) {
  if (!grades || !grades.length) return null;
  return h(
    'span',
    { class: 'grades', title: `Last answers, newest first: ${grades.map((g) => GRADE_LABELS[g]).join(', ')}` },
    grades.map((g) => h('i', { class: g })),
  );
}

/** One badge that says where a note stands. */
export function noteBadge(note, today) {
  switch (note.state) {
    case 'draft':
      return h('span', { class: 'badge warn', text: 'Draft' });
    case 'needs_detail':
      return h('span', { class: 'badge warn', text: 'Needs detail' });
    case 'failed':
      return h('span', { class: 'badge bad', text: 'Card failed' });
    case 'pending':
      return h('span', { class: 'badge', text: 'Card pending' });
    default:
      break;
  }
  const card = note.card;
  if (!card) return null;
  if (card.status === 'suspended') return h('span', { class: 'badge', text: 'Suspended' });
  if (card.needs_review) return h('span', { class: 'badge warn', text: 'Note changed' });
  if (card.is_due) return h('span', { class: 'badge due', text: card.due_day < today ? 'Overdue' : 'Due today' });
  return h('span', { class: 'badge', text: `Next ${relativeDay(card.due_day, today)}` });
}

/** Unsent typing is kept in this browser until it is saved, so a slip of the thumb loses nothing. */
export function draftStore(key) {
  const full = `vrc.draft.${key}`;
  return {
    load() {
      try {
        return JSON.parse(localStorage.getItem(full) || 'null');
      } catch {
        return null;
      }
    },
    save(value) {
      try {
        localStorage.setItem(full, JSON.stringify(value));
      } catch {
        // Storage full or blocked: drafts are a convenience only.
      }
    },
    clear() {
      try {
        localStorage.removeItem(full);
      } catch {
        // Ignore.
      }
    },
  };
}

/** A random id for idempotent requests. Works on plain http too (no crypto.randomUUID needed). */
export function newRequestId() {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

export function field(id, labelText, control, { optional = false, hint = null } = {}) {
  control.id = id;
  return h(
    'div',
    { class: 'field' },
    h('label', { for: id }, labelText, optional ? h('span', { class: 'optional', text: ' (optional)' }) : null),
    control,
    hint ? h('p', { class: 'hint', text: hint }) : null,
  );
}

export function msg(kind, ...children) {
  return h('div', { class: `msg ${kind}` }, ...children);
}

/** Ctrl/Cmd+Enter inside an element runs fn. Plain Enter is left alone. */
export function onSubmitShortcut(el, fn) {
  el.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
      e.preventDefault();
      fn();
    }
  });
}

/** True when a key press happened while typing in a field. */
export function typingIn(target) {
  return Boolean(target && (target.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName)));
}
