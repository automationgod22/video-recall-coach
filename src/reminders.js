// Daily reminder hand-off for n8n.
//
// The app never talks to Telegram. n8n asks "may I send today's reminder?" (claim),
// sends it, then reports back (confirm). The app allows at most ONE claim per
// learner per local day, so a restarted workflow or a repeated trigger cannot
// produce a second message. Delivery is therefore at-most-once: if Telegram accepted
// the message but n8n never got the acknowledgement, the claim simply stays
// "claimed" and nothing is sent again that day.

import { all, get, run, tx } from './db.js';
import { localDay } from './time.js';
import { escapeHtml } from './textnorm.js';
import { badRequest, notFound } from './errors.js';
import { dueCards } from './review.js';

const LEARNER = 'default';

export function reminderMessage(app, dueCount) {
  const { config } = app;
  const count = Math.min(config.sessionSize, dueCount);
  const line = count === 1 ? '1 question is ready to review.' : `${count} questions are ready to review.`;
  const extra = dueCount > count ? ` (${dueCount} due in total)` : '';
  const todayUrl = `${config.publicBaseUrl}/#/today`;
  return {
    today_url: todayUrl,
    text: `Video Recall Coach: ${line}${extra}\nOpen Today: ${todayUrl}`,
    html: `<b>Video Recall Coach</b>\n${escapeHtml(line + extra)}\n<a href="${escapeHtml(todayUrl).replace(/"/g, '&quot;')}">Open Today</a>`,
  };
}

/**
 * Decides whether a reminder may be sent now.
 * requestId identifies the caller's run (n8n execution id): the same run asking twice
 * gets the same "send" answer, a different run on the same day gets "already claimed".
 */
export function claimReminder(app, { requestId, dryRun = false } = {}) {
  const { db, clock, config } = app;
  const day = localDay(clock.now(), config.timezone);
  const dueCount = dueCards(app, day).length;
  const base = { local_day: day, timezone: config.timezone, due_count: dueCount };

  if (!config.notificationsEnabled) {
    return { send: false, reason: 'notifications_disabled', detail: 'Reminders are off. Set VRC_NOTIFICATIONS_ENABLED=true in .env to allow them.', ...base };
  }
  if (config.publicBaseUrlProblem) {
    return {
      send: false,
      reason: 'public_base_url_not_usable',
      detail: `${config.publicBaseUrlProblem} A reminder needs a link your phone can open, so nothing is sent.`,
      ...base,
    };
  }
  if (dueCount === 0) return { send: false, reason: 'nothing_due', detail: 'No cards are due today.', ...base };

  const message = reminderMessage(app, dueCount);
  const existingNow = get(db, 'SELECT * FROM reminder_claims WHERE learner = ? AND local_day = ?', LEARNER, day);
  if (dryRun) {
    return {
      send: false,
      dry_run: true,
      would_send: !existingNow,
      reason: existingNow ? (existingNow.status === 'sent' ? 'already_sent_today' : 'already_claimed_today') : 'dry_run',
      ...message,
      ...base,
    };
  }
  const id = requestId === undefined || requestId === null ? '' : String(requestId).trim().slice(0, 200);
  if (!id) throw badRequest('missing_request_id', 'request_id is required (use the n8n execution id).', { field: 'request_id' });

  return tx(db, () => {
    const existing = get(db, 'SELECT * FROM reminder_claims WHERE learner = ? AND local_day = ?', LEARNER, day);
    if (existing) {
      if (existing.status === 'claimed' && existing.request_id === id) {
        return { send: true, repeated: true, claim_id: existing.id, today_url: message.today_url, text: existing.message_text, html: existing.message_html, ...base };
      }
      return {
        send: false,
        reason: existing.status === 'sent' ? 'already_sent_today' : 'already_claimed_today',
        detail: existing.status === 'sent' ? 'Today\'s reminder was already sent.' : 'Another run already took today\'s reminder. It is never handed out twice.',
        claim_id: existing.id,
        ...base,
      };
    }
    const result = run(
      db,
      "INSERT INTO reminder_claims (learner, local_day, request_id, due_count, message_text, message_html, status, claimed_at) VALUES (?, ?, ?, ?, ?, ?, 'claimed', ?)",
      LEARNER,
      day,
      id,
      dueCount,
      message.text,
      message.html,
      clock.now().toISOString(),
    );
    const claimId = Number(result.lastInsertRowid);
    app.log.info('reminder.claimed', { claim: claimId, day, due: dueCount });
    return { send: true, repeated: false, claim_id: claimId, ...message, ...base };
  });
}

/** n8n reports that the message was sent. Calling it again changes nothing. */
export function confirmReminder(app, { claimId, deliveryRef } = {}) {
  const { db, clock } = app;
  const id = Number(claimId);
  if (!Number.isInteger(id)) throw badRequest('missing_claim_id', 'claim_id is required.', { field: 'claim_id' });
  return tx(db, () => {
    const claim = get(db, 'SELECT * FROM reminder_claims WHERE id = ?', id);
    if (!claim) throw notFound('Reminder claim');
    if (claim.status === 'sent') return { ok: true, changed: false, claim_id: id, local_day: claim.local_day };
    run(
      db,
      "UPDATE reminder_claims SET status = 'sent', confirmed_at = ?, delivery_ref = ? WHERE id = ?",
      clock.now().toISOString(),
      deliveryRef === undefined || deliveryRef === null ? null : String(deliveryRef).slice(0, 200),
      id,
    );
    app.log.info('reminder.confirmed', { claim: id, day: claim.local_day });
    return { ok: true, changed: true, claim_id: id, local_day: claim.local_day };
  });
}

export function listReminders(app, limit = 30) {
  return all(
    app.db,
    'SELECT id, local_day, due_count, status, claimed_at, confirmed_at, delivery_ref FROM reminder_claims ORDER BY id DESC LIMIT ?',
    Math.max(1, Math.min(200, Number(limit) || 30)),
  );
}
