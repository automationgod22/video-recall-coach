// The acceptance checks from the brief, run in order against the real app over HTTP.
//
// Model: a fake LiteLLM proxy (tests/fake-litellm.js) that answers with the deterministic
// demo adapter. This exercises the real LiteLLM client, prompts and validation. It does
// NOT say anything about the quality of a real model.
// Clock: fixed and moved by the test. Timezone: Asia/Kolkata (UTC+5:30).
// Reminders: a stub sender that only records messages. Nothing is sent to Telegram.

import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { FIXTURE, answerCurrent, boot, fixturePaste, removeDir } from './helpers.js';
import { startFakeLiteLlm } from './fake-litellm.js';
import { parseYouTubeUrl } from '../src/shared/youtube.js';
import { containsLoose } from '../src/textnorm.js';

const PUBLIC_URL = 'https://vrc-test.example-tailnet.ts.net';

describe('acceptance: capture to review loop', () => {
  let fake;
  let t;
  let env;
  const notes = {}; // by timestamp label: { id, cardId }
  const stub = []; // messages the stub "Telegram" received

  before(async () => {
    fake = await startFakeLiteLlm();
    env = { ...fake.env, VRC_NOTIFICATIONS_ENABLED: 'true', VRC_PUBLIC_BASE_URL: PUBLIC_URL };
    t = await boot({ now: '2026-12-05T09:00:00Z', llm: null, env });
  });

  after(async () => {
    await t.close();
    await fake.close();
    removeDir(t.dir);
  });

  /** What the n8n reminder workflow does: claim, send, confirm. The sender is a stub. */
  async function runReminderWorkflow(executionId, { loseAck = false } = {}) {
    const claim = await t.call('POST', '/api/reminders/claim', { request_id: executionId });
    assert.equal(claim.status, 200);
    if (claim.body.send) {
      stub.push({ day: claim.body.local_day, text: claim.body.text, html: claim.body.html });
      if (!loseAck) {
        const confirm = await t.call('POST', '/api/reminders/confirm', { claim_id: claim.body.claim_id, delivery_ref: `stub-${stub.length}` });
        assert.equal(confirm.status, 200);
      }
    }
    return claim.body;
  }

  async function cardOf(label) {
    const res = await t.call('GET', `/api/notes/${notes[label].id}`);
    return res.body.card;
  }

  it('1. importing the three demo notes twice leaves exactly three notes', async () => {
    const preview = await t.call('POST', '/api/import', { url: FIXTURE.video_url, text: fixturePaste(), topic: FIXTURE.topic, title: FIXTURE.title, dry_run: true });
    assert.equal(preview.status, 200);
    assert.deepEqual(preview.body.counts, { ready: 3, saved: 0, already_saved: 0, needs_correction: 0 });

    const first = await t.call('POST', '/api/import', { url: FIXTURE.video_url, text: fixturePaste(), topic: FIXTURE.topic, title: FIXTURE.title });
    assert.equal(first.body.counts.saved, 3);
    const again = await t.call('POST', '/api/import', { url: FIXTURE.video_url, text: fixturePaste(), topic: FIXTURE.topic, title: FIXTURE.title });
    assert.equal(again.body.counts.saved, 0);
    assert.equal(again.body.counts.already_saved, 3);

    const list = await t.call('GET', '/api/notes');
    assert.equal(list.body.total, 3);
    for (const line of FIXTURE.lines) {
      const [label, text] = line.split(' — ');
      const note = list.body.notes.find((n) => n.timestamp_label === label);
      assert.ok(note, `note at ${label}`);
      assert.equal(note.text, text, 'the wording is kept exactly');
      notes[label] = { id: note.id };
    }
  });

  it('2. each note gets one card that points to its own note and timestamp', async () => {
    await t.drain();
    const expected = { '03:12': 192, '07:40': 460, '12:08': 728 };
    const cardIds = new Set();
    for (const [label, seconds] of Object.entries(expected)) {
      const res = await t.call('GET', `/api/notes/${notes[label].id}`);
      const { note, card } = res.body;
      assert.equal(note.state, 'card');
      assert.equal(note.timestamp_seconds, seconds);
      assert.equal(note.watch_url, `https://www.youtube.com/watch?v=VRCdemo0001&t=${seconds}s`);
      assert.ok(card.question.length > 20);
      for (const p of card.essential_points) assert.ok(containsLoose(note.text, p.source_quote), `"${p.source_quote}" is quoted from note ${label}`);
      assert.equal(card.due_day, '2026-12-06', 'a new card is due the next local day');
      assert.match(card.origin, /^model:/);
      notes[label].cardId = card.id;
      cardIds.add(card.id);
    }
    assert.equal(cardIds.size, 3);
    const exported = await t.call('GET', '/api/export');
    assert.equal(exported.body.cards.length, 3);
    assert.equal(fake.state.requests.length, 3, 'one model call per note');

    // The 07:40 card is the good, practical kind of question.
    const seedCard = await cardOf('07:40');
    assert.equal(seedCard.question, 'You changed a prompt and the new image looks better. What would you keep constant before deciding the prompt caused the improvement?');
    assert.doesNotMatch(seedCard.question, /timestamp/i);
  });

  it('2b. nothing is due on the capture day, so no reminder goes out', async () => {
    const before = stub.length;
    const res = await runReminderWorkflow('exec-day0');
    assert.equal(res.send, false);
    assert.equal(res.reason, 'nothing_due');
    assert.equal(stub.length, before);
    const today = await t.call('GET', '/api/today');
    assert.equal(today.body.primary_action.type, 'none');
    assert.deepEqual(today.body.next_review, { day: '2026-12-06', count: 3 });
    assert.equal(today.body.practice.available, true);
  });

  let session;
  const attemptByLabel = {};

  it('3. the next morning, Today offers three questions', async () => {
    t.clock.set('2026-12-06T03:30:00Z'); // 09:00 in Asia/Kolkata
    const today = await t.call('GET', '/api/today');
    assert.equal(today.body.local_day, '2026-12-06');
    assert.equal(today.body.primary_action.type, 'review');
    assert.equal(today.body.primary_action.label, 'Review 3 questions');
  });

  it('4-5. Hinglish correct, partial, and a wrong answer with the tempting keyword', async () => {
    const start = await t.call('POST', '/api/sessions', { kind: 'scheduled' });
    assert.equal(start.body.resumed, false);
    session = start.body.session;
    assert.equal(session.items.length, 3);
    // Before an answer: only the current question is visible, and no answer or note at all.
    assert.equal(session.items.filter((i) => i.card.question).length, 1);
    const hidden = JSON.stringify(session);
    for (const line of FIXTURE.lines) assert.ok(!hidden.includes(line.split(' — ')[1]), 'note text stays hidden before answering');
    assert.ok(!hidden.includes('so you can trace'), 'reference answer stays hidden');

    // Asking for a session again (another tab, a refresh) resumes the same one.
    const resumed = await t.call('POST', '/api/sessions', { kind: 'scheduled' });
    assert.equal(resumed.body.resumed, true);
    assert.equal(resumed.body.session.id, session.id);

    const plan = [
      { label: '03:12', match: 'What do you save', answer: FIXTURE.sample_answers['03:12'].answer, grade: 'partial' },
      { label: '07:40', match: 'What would you keep constant', answer: FIXTURE.sample_answers['07:40'].answer, grade: 'correct' },
      { label: '12:08', match: 'How many settings', answer: FIXTURE.sample_answers['12:08'].answer, grade: 'needs_practice' },
    ];
    let first = true;
    while (session.current_item_id) {
      const item = session.items.find((i) => i.id === session.current_item_id);
      const step = plan.find((p) => item.card.question.includes(p.match));
      assert.ok(step, `known question: ${item.card.question}`);
      let body;
      if (first) {
        // A double click: two identical submissions at the same moment.
        const payload = { answer_text: step.answer, submission_id: 'double-click-1' };
        const [a, b] = await Promise.all([
          t.call('POST', `/api/sessions/${session.id}/items/${item.id}/answer`, payload),
          t.call('POST', `/api/sessions/${session.id}/items/${item.id}/answer`, payload),
        ]);
        assert.equal(a.status, 200);
        assert.equal(b.status, 200);
        assert.equal(a.body.attempt_id, b.body.attempt_id, 'one attempt for a double click');
        assert.deepEqual([a.body.duplicate, b.body.duplicate].sort(), [false, true]);
        await t.app.grader.idle();
        body = { session: (await t.call('GET', `/api/sessions/${session.id}`)).body };
        first = false;
      } else {
        body = await answerCurrent(t, session, step.answer);
      }
      session = body.session;
      const answered = session.items.find((i) => i.id === item.id);
      assert.equal(answered.state, 'finalized');
      assert.equal(answered.attempt.final_grade, step.grade, `${step.label}: ${step.answer}`);
      assert.equal(answered.attempt.graded_by, 'model');
      assert.equal(answered.attempt.note.id, notes[step.label].id, 'feedback points to the right note');
      attemptByLabel[step.label] = answered.attempt;
    }
    assert.equal(session.status, 'completed');

    // 03:12 partial: says what was missed, and links to its own clip.
    const partial = attemptByLabel['03:12'];
    assert.deepEqual(partial.missed_points.map((p) => p.point), ['It lets you trace how the image was generated.']);
    assert.equal(partial.note.watch_url, 'https://www.youtube.com/watch?v=VRCdemo0001&t=192s');

    // 12:08 wrong: the keyword "generation setting" does not earn credit.
    const wrong = attemptByLabel['12:08'];
    assert.equal(wrong.points[0].status, 'contradicted');
    assert.ok(wrong.missed_points.some((p) => p.point === 'Change only one generation setting per comparison.'));
    assert.equal(wrong.note.id, notes['12:08'].id);
    assert.equal(wrong.note.watch_url, 'https://www.youtube.com/watch?v=VRCdemo0001&t=728s');
    assert.equal(wrong.note.watch_label, 'Watch from 12:08');

    // Summary: what was remembered, what needs practice, the clips, one exercise.
    const s = session.summary;
    assert.deepEqual(s.remembered.map((r) => r.note_id), [notes['07:40'].id]);
    assert.deepEqual(s.needs_practice.map((r) => r.note_id).sort(), [notes['03:12'].id, notes['12:08'].id].sort());
    assert.equal(s.clips.length, 2);
    assert.ok(s.exercise && s.exercise.note_text, 'one optional exercise from a reviewed note');

    // Next review dates.
    assert.equal((await cardOf('03:12')).due_day, '2026-12-07');
    assert.equal((await cardOf('07:40')).due_day, '2026-12-09');
    assert.equal((await cardOf('12:08')).due_day, '2026-12-07');
    assert.equal((await cardOf('07:40')).level, 1);
    assert.equal((await cardOf('12:08')).level, 0);
  });

  it('5b. a confident "change the seed every time" fails the fixed-seed card (practice, schedule unchanged)', async () => {
    const start = await t.call('POST', '/api/sessions', { kind: 'practice', card_id: notes['07:40'].cardId });
    const body = await answerCurrent(t, start.body.session, FIXTURE.sample_answers['07:40 confident but wrong'].answer);
    const attempt = body.session.items[0].attempt;
    assert.equal(attempt.final_grade, 'needs_practice');
    assert.equal(attempt.points[0].status, 'contradicted');
    assert.equal(attempt.schedule.applied, false, 'practice never moves the schedule');
    const card = await cardOf('07:40');
    assert.equal(card.due_day, '2026-12-09');
    assert.equal(card.level, 1);
  });

  it('6. "Watch from 07:40" resolves to the video ID and 460 seconds', () => {
    const url = attemptByLabel['07:40'].note.watch_url;
    assert.equal(url, 'https://www.youtube.com/watch?v=VRCdemo0001&t=460s');
    const parsed = parseYouTubeUrl(url);
    assert.equal(parsed.videoId, 'VRCdemo0001');
    assert.equal(parsed.urlTimestamp, 460);
    assert.equal(attemptByLabel['07:40'].note.watch_label, 'Watch from 07:40');
    // Not checked here: real playback. The fixture's video ID is a placeholder.
  });

  it('7. refresh, resume and resubmit: one attempt and one schedule change per question', async () => {
    const refreshed = await t.call('GET', `/api/sessions/${session.id}`);
    assert.deepEqual(
      refreshed.body.items.map((i) => [i.id, i.attempt.id, i.attempt.final_grade, i.card.question]),
      session.items.map((i) => [i.id, i.attempt.id, i.attempt.final_grade, i.card.question]),
    );
    for (const item of session.items) {
      const again = await t.call('POST', `/api/sessions/${session.id}/items/${item.id}/answer`, { answer_text: 'something different now' });
      assert.equal(again.status, 200);
      assert.equal(again.body.duplicate, true);
      assert.equal(again.body.attempt_id, item.attempt.id);
    }
    const exported = (await t.call('GET', '/api/export')).body;
    const scheduled = exported.attempts.filter((a) => a.session_id === session.id);
    assert.equal(scheduled.length, 3);
    for (const a of scheduled) {
      assert.ok(a.schedule_change, 'the schedule change is stored with the attempt');
      assert.equal(a.schedule_change.from_due_day, '2026-12-06');
    }
    const perCard = new Map();
    for (const a of exported.attempts.filter((x) => x.schedule_change)) perCard.set(a.card_id, (perCard.get(a.card_id) || 0) + 1);
    assert.deepEqual([...perCard.values()], [1, 1, 1], 'exactly one schedule change per question');
    assert.equal((await cardOf('07:40')).due_day, '2026-12-09', 'resubmitting changed nothing');
    const noNew = await t.call('POST', '/api/sessions', { kind: 'scheduled' });
    assert.equal(noNew.status, 409, 'nothing is due any more today');
  });

  it('8. next review dates near midnight in Asia/Kolkata', async () => {
    t.clock.set('2026-12-07T18:29:00Z'); // 23:59 on 7 December in Asia/Kolkata
    const today = await t.call('GET', '/api/today');
    assert.equal(today.body.local_day, '2026-12-07');
    assert.equal(today.body.primary_action.label, 'Review 2 questions');
    let s = (await t.call('POST', '/api/sessions', { kind: 'scheduled' })).body.session;

    const first = s.items.find((i) => i.id === s.current_item_id);
    assert.match(first.card.question, /What do you save/);
    s = (await answerCurrent(t, s, 'Save the workflow with the output, so I can trace how the image was generated.')).session;
    const a1 = s.items.find((i) => i.id === first.id).attempt;
    assert.equal(a1.final_grade, 'correct');
    assert.equal(a1.review_day, '2026-12-07');
    assert.equal(a1.schedule.next_due_day, '2026-12-10', '7 Dec + 3 days');

    t.clock.set('2026-12-07T18:31:00Z'); // 00:01 on 8 December in Asia/Kolkata
    const second = s.items.find((i) => i.id === s.current_item_id);
    s = (await answerCurrent(t, s, 'Change only one setting per comparison, so I can tell which change made the difference.')).session;
    const a2 = s.items.find((i) => i.id === second.id).attempt;
    assert.equal(a2.final_grade, 'correct');
    assert.equal(a2.review_day, '2026-12-08', 'two minutes later it is already the next local day');
    assert.equal(a2.schedule.next_due_day, '2026-12-11', '8 Dec + 3 days');
    assert.ok(a2.submitted_at.endsWith('Z'), 'times are stored in UTC');
  });

  let outageNoteId;

  it('9. model offline: the note is saved, the answer is self-graded, then generation retries without duplicates', async () => {
    fake.state.down = true;
    t.clock.set('2026-12-09T04:00:00Z'); // 09:30 on 9 December
    const saved = await t.call('POST', '/api/notes', {
      url: 'https://youtu.be/VRCdemo0002?t=95',
      text: 'Pin the test data on the trigger node so each run uses the same input.',
      topic: 'n8n',
      client_request_id: 'outage-note-1',
    });
    assert.equal(saved.status, 200);
    assert.equal(saved.body.created, true);
    assert.equal(saved.body.note.is_complete, true);
    assert.equal(saved.body.note.timestamp_seconds, 95);
    assert.equal(saved.body.capture.timestamp_source, 'link');
    outageNoteId = saved.body.note.id;
    await t.drain();
    const waiting = await t.call('GET', '/api/today');
    assert.equal(waiting.body.attention.pending_generation, 1);
    assert.match(waiting.body.attention.generation_problem, /Cannot reach LiteLLM/);

    // The due review still works: the learner grades it.
    let s = (await t.call('POST', '/api/sessions', { kind: 'scheduled' })).body.session;
    assert.equal(s.items.length, 1);
    s = (await answerCurrent(t, s, 'Same seed aur baaki settings same rakhunga, sirf prompt change karunga.')).session;
    const item = s.items[0];
    assert.equal(item.state, 'awaiting_grade');
    assert.equal(item.attempt.grading_status, 'unavailable');
    const graded = await t.call('POST', `/api/attempts/${item.attempt.id}/self-grade`, { grade: 'correct', covered_points: [0, 1] });
    assert.equal(graded.body.changed, true);
    const a = graded.body.session.items[0].attempt;
    assert.equal(a.final_grade, 'correct');
    assert.equal(a.graded_by, 'learner');
    assert.equal(a.schedule.next_due_day, '2026-12-16', 'level 1 -> 7 days');
    const twice = await t.call('POST', `/api/attempts/${item.attempt.id}/self-grade`, { grade: 'partial' });
    assert.equal(twice.body.changed, false, 'a second grade changes nothing');

    // The model is back: retry, then retry again. One card, one note.
    fake.state.down = false;
    const retry = await t.call('POST', '/api/jobs/retry', {});
    assert.equal(retry.body.retried, 1);
    const detail = await t.call('GET', `/api/notes/${outageNoteId}`);
    assert.equal(detail.body.note.state, 'card');
    assert.equal(detail.body.card.due_day, '2026-12-10');
    const retryAgain = await t.call('POST', '/api/jobs/retry', {});
    assert.equal(retryAgain.body.retried, 0);
    const resend = await t.call('POST', '/api/notes', { url: 'https://youtu.be/VRCdemo0002?t=95', text: 'Pin the test data on the trigger node so each run uses the same input.', client_request_id: 'outage-note-1' });
    assert.equal(resend.body.created, false);
    const exported = (await t.call('GET', '/api/export')).body;
    assert.equal(exported.notes.length, 4);
    assert.equal(exported.cards.length, 4);
    assert.equal(new Set(exported.cards.map((c) => c.note_id)).size, 4);
  });

  it('10. reminders: one message per day, none on a day with nothing due, none twice after a lost acknowledgement', async () => {
    // 10 December: two cards due.
    t.clock.set('2026-12-10T03:30:00Z');
    const r1 = await runReminderWorkflow('exec-101');
    assert.equal(r1.send, true);
    assert.match(r1.text, /2 questions are ready to review\./);
    assert.ok(r1.text.includes(`${PUBLIC_URL}/#/today`));
    assert.doesNotMatch(r1.text + r1.html, /localhost|127\.0\.0\.1/);
    const r2 = await runReminderWorkflow('exec-102'); // a second trigger the same day
    assert.equal(r2.send, false);
    assert.equal(r2.reason, 'already_sent_today');
    assert.equal(stub.filter((m) => m.day === '2026-12-10').length, 1);

    // Review both so the queue empties (the template card is unsure, so the learner grades it).
    let s = (await t.call('POST', '/api/sessions', { kind: 'scheduled' })).body.session;
    while (s.current_item_id) {
      const item = s.items.find((i) => i.id === s.current_item_id);
      const answer = /What do you save/.test(item.card.question)
        ? 'Save the workflow with the output, so I can trace how the image was generated.'
        : 'Pin the test data on the trigger node so each run uses the same input.';
      s = (await answerCurrent(t, s, answer)).session;
      const after = s.items.find((i) => i.id === item.id);
      if (after.state !== 'finalized') s = (await t.call('POST', `/api/attempts/${after.attempt.id}/self-grade`, { grade: 'correct', covered_points: [0] })).body.session;
    }

    // 11 December: the acknowledgement is lost after Telegram accepted the message.
    t.clock.set('2026-12-11T03:30:00Z');
    const r3 = await runReminderWorkflow('exec-103', { loseAck: true });
    assert.equal(r3.send, true);
    const r4 = await runReminderWorkflow('exec-104');
    assert.equal(r4.send, false);
    assert.equal(r4.reason, 'already_claimed_today', 'never handed out twice, even without the acknowledgement');
    const history = (await t.call('GET', '/api/reminders')).body.reminders;
    assert.deepEqual(
      history.map((r) => [r.local_day, r.status]),
      [
        ['2026-12-11', 'claimed'],
        ['2026-12-10', 'sent'],
      ],
    );
    s = (await t.call('POST', '/api/sessions', { kind: 'scheduled' })).body.session;
    s = (await answerCurrent(t, s, 'Change only one setting per comparison, so I can tell which change made the difference.')).session;
    assert.equal(s.items[0].attempt.final_grade, 'correct');

    // 12 December: nothing due, so nothing is sent.
    t.clock.set('2026-12-12T03:30:00Z');
    const r5 = await runReminderWorkflow('exec-105');
    assert.equal(r5.send, false);
    assert.equal(r5.reason, 'nothing_due');
    assert.equal(stub.length, 2, 'two messages in total, on two different days');
  });

  it('11. after a restart every note, card, answer and schedule is still there', async () => {
    const beforeExport = (await t.call('GET', '/api/export')).body;
    const dir = t.dir;
    await t.close();
    t = await boot({ dir, now: '2026-12-12T03:30:00Z', llm: null, env });
    const afterExport = (await t.call('GET', '/api/export')).body;
    for (const key of ['videos', 'notes', 'cards', 'sessions', 'attempts']) {
      assert.deepEqual(afterExport[key], beforeExport[key], `${key} survive a restart`);
    }
    const reminders = (await t.call('GET', '/api/reminders')).body.reminders;
    assert.equal(reminders.length, 2);
    const today = await t.call('GET', '/api/today');
    assert.equal(today.body.primary_action.type, 'none');
    assert.equal(today.body.next_review.day, '2026-12-13');
  });

  it('never writes the LiteLLM key into the log', () => {
    const log = t.logText();
    assert.ok(log.length > 0);
    assert.ok(!log.includes(fake.key));
  });
});
