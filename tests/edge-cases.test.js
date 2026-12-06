// The situations the brief calls out besides the main loop: vague notes, hand edits
// racing a background job, a late model grade racing a self-grade, note edits, 00:00,
// drafts, no model at all, bulk paste corrections and non-English notes.

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { FIXTURE, answerCurrent, boot, gatedAdapter, importFixture, removeDir, waitUntil } from './helpers.js';
import { createDemoAdapter } from '../src/llm/demo-adapter.js';
import { enqueueGeneration } from '../src/jobs.js';

const SEED_NOTE = FIXTURE.lines[1].split(' — ')[1];

async function withApp(options, fn) {
  const t = await boot(options);
  try {
    await fn(t);
  } finally {
    await t.close();
    removeDir(t.dir);
  }
}

describe('edge cases', () => {
  it('"great trick here" goes to Needs detail with a concrete suggestion, then gets a card once detailed', async () => {
    const llm = createDemoAdapter();
    await withApp({ llm }, async (t) => {
      const saved = await t.call('POST', '/api/notes', { url: 'https://youtu.be/VRCdemo0001?t=300', text: 'great trick here' });
      assert.equal(saved.body.note.is_complete, true);
      await t.drain();
      const detail = (await t.call('GET', `/api/notes/${saved.body.note.id}`)).body;
      assert.equal(detail.note.state, 'needs_detail');
      assert.match(detail.note.detail_suggestion, /what you do .*what you do it to/i);
      assert.equal(detail.card, null);
      assert.equal(llm.calls.length, 0, 'no model call is spent on a vague note');
      assert.equal((await t.call('GET', '/api/today')).body.attention.needs_detail, 1);
      assert.equal((await t.call('GET', '/api/notes?filter=needs_detail')).body.total, 1);

      const edited = await t.call('PATCH', `/api/notes/${saved.body.note.id}`, { text: 'Use a fixed seed when comparing two prompt variants.' });
      assert.equal(edited.body.update.queued, true);
      await t.drain();
      const after = (await t.call('GET', `/api/notes/${saved.body.note.id}`)).body;
      assert.equal(after.note.state, 'card');
      assert.equal(after.card.question, 'You want to compare two prompt variants fairly. What do you do with the seed?');
    });
  });

  it('a hand-edited card survives a regenerate that was already running, and background jobs never overwrite a card', async () => {
    const gated = gatedAdapter();
    await withApp({ llm: gated.adapter, app: { generateWaitMs: 0 } }, async (t) => {
      const saved = await t.call('POST', '/api/notes', { url: 'https://youtu.be/VRCdemo0001?t=460', text: SEED_NOTE });
      const noteId = saved.body.note.id;
      let draining = t.drain();
      await waitUntil(() => gated.state.gates.length === 1);
      gated.openAll();
      await draining;
      const card = (await t.call('GET', `/api/notes/${noteId}`)).body.card;
      assert.ok(card);

      // The learner asks for a new question; the model is slow.
      const regen = await t.call('POST', `/api/notes/${noteId}/generate`, {});
      assert.equal(regen.status, 200);
      await waitUntil(() => gated.state.gates.length === 2);
      // Meanwhile the learner edits the question by hand.
      const edit = await t.call('PATCH', `/api/cards/${card.id}`, {
        question: 'Before trusting a better-looking image, what do you hold steady?',
        reference_answer: 'The seed and every other setting; only the prompt changes.',
        essential_points: ['Keep the seed fixed.', 'Change only the prompt.'],
      });
      assert.equal(edit.status, 200);
      assert.equal(edit.body.card.human_edited, true);
      gated.openAll();
      await t.drain();
      const after = (await t.call('GET', `/api/notes/${noteId}`)).body;
      assert.equal(after.card.question, 'Before trusting a better-looking image, what do you hold steady?', 'the hand edit is kept');
      assert.match(after.note.job.result_note, /edited by hand/);

      // A background (not learner-requested) job for a note that has a card changes nothing.
      enqueueGeneration(t.app, noteId);
      draining = t.drain();
      await draining;
      const again = (await t.call('GET', `/api/notes/${noteId}`)).body;
      assert.equal(again.card.question, 'Before trusting a better-looking image, what do you hold steady?');
      assert.match(again.note.job.result_note, /never overwrite/);
      assert.equal(gated.state.calls, 2, 'the background job did not even ask the model');
    });
  });

  it('a model grade that arrives late never overwrites the grade the learner chose', async () => {
    const gated = gatedAdapter();
    await withApp({ llm: gated.adapter, app: { answerWaitMs: 0 } }, async (t) => {
      const saved = await t.call('POST', '/api/notes', { url: 'https://youtu.be/VRCdemo0001?t=460', text: SEED_NOTE });
      const draining = t.drain();
      await waitUntil(() => gated.state.gates.length === 1);
      gated.openAll();
      await draining;
      t.clock.set('2026-12-06T03:30:00Z');
      const session = (await t.call('POST', '/api/sessions', { kind: 'scheduled' })).body.session;
      const answered = await answerCurrent(t, session, FIXTURE.sample_answers['07:40'].answer);
      const item = answered.session.items[0];
      assert.equal(item.state, 'grading', 'the model is still thinking');

      const chosen = await t.call('POST', `/api/attempts/${item.attempt.id}/self-grade`, { grade: 'partial', covered_points: [0] });
      assert.equal(chosen.body.changed, true);
      gated.openAll(); // the model now answers "correct"
      await t.app.grader.idle();

      const view = (await t.call('GET', `/api/sessions/${session.id}`)).body;
      assert.equal(view.items[0].attempt.final_grade, 'partial');
      assert.equal(view.items[0].attempt.graded_by, 'learner');
      const exported = (await t.call('GET', '/api/export')).body;
      const attempt = exported.attempts.find((a) => a.id === item.attempt.id);
      assert.equal(attempt.model.verdict, 'correct', 'the late reply is kept for the record only');
      assert.deepEqual(attempt.schedule_change, { from_due_day: '2026-12-06', to_due_day: '2026-12-07', from_level: 0, to_level: 0, interval_days: 1 });
      const card = (await t.call('GET', `/api/notes/${saved.body.note.id}`)).body.card;
      assert.equal(card.due_day, '2026-12-07');
      assert.equal(card.last_graded_by, 'learner');
    });
  });

  it('a minor note edit flags the card for a check and keeps the schedule and history', async () => {
    await withApp({}, async (t) => {
      await importFixture(t);
      const list = (await t.call('GET', '/api/notes')).body.notes;
      const seed = list.find((n) => n.timestamp_label === '07:40');

      // Practice is available right after capture and never changes the schedule.
      const practice = (await t.call('POST', '/api/sessions', { kind: 'practice' })).body.session;
      assert.equal(practice.kind, 'practice');
      let p = practice;
      while (p.current_item_id) p = (await answerCurrent(t, p, null)).session;
      assert.equal((await t.call('GET', `/api/notes/${seed.id}`)).body.card.due_day, '2026-12-06');

      t.clock.set('2026-12-06T03:30:00Z');
      let s = (await t.call('POST', '/api/sessions', { kind: 'scheduled' })).body.session;
      while (s.current_item_id) {
        const item = s.items.find((i) => i.id === s.current_item_id);
        const answer = item.card.question.includes('keep constant') ? FIXTURE.sample_answers['07:40'].answer : null;
        s = (await answerCurrent(t, s, answer)).session;
      }
      const before = (await t.call('GET', `/api/notes/${seed.id}`)).body;
      assert.equal(before.card.level, 1);
      assert.deepEqual(before.history.map((h) => [h.kind, h.final_grade]), [
        ['scheduled', 'correct'],
        ['practice', 'needs_practice'],
      ]);
      assert.equal((await t.call('GET', '/api/notes?filter=needs_practice')).body.total, 2);

      const edited = await t.call('PATCH', `/api/notes/${seed.id}`, { text: `${SEED_NOTE} Always.` });
      assert.equal(edited.body.update.card_flagged, true);
      assert.equal(edited.body.card.needs_review, true);
      assert.equal(edited.body.card.level, 1, 'level kept');
      assert.equal(edited.body.card.due_day, before.card.due_day, 'due day kept');
      assert.equal(edited.body.history.length, 2, 'review history kept');
      assert.equal((await t.call('GET', '/api/today')).body.attention.cards_to_check, 1);

      const accepted = await t.call('POST', `/api/cards/${before.card.id}/accept`, {});
      assert.equal(accepted.body.card.needs_review, false);
      assert.equal(accepted.body.history.length, 2);
    });
  });

  it('00:00 is a real timestamp; a missing timestamp makes a draft that is never sent to the model', async () => {
    const llm = createDemoAdapter();
    await withApp({ llm }, async (t) => {
      const zero = await t.call('POST', '/api/notes', { url: 'https://youtu.be/VRCdemo0001', timestamp: '00:00', text: 'Open the Manager before installing custom nodes.' });
      assert.equal(zero.body.note.is_complete, true);
      assert.equal(zero.body.note.timestamp_seconds, 0);
      assert.equal(zero.body.note.watch_url, 'https://www.youtube.com/watch?v=VRCdemo0001&t=0s');
      const draft = await t.call('POST', '/api/notes', { url: 'https://youtu.be/VRCdemo0001', text: 'Install the custom nodes from the Manager.' });
      assert.equal(draft.body.note.is_complete, false);
      assert.deepEqual(draft.body.note.missing, ['a timestamp']);
      assert.equal(draft.body.note.state, 'draft');
      assert.equal(draft.body.note.job, null);
      const noLink = await t.call('POST', '/api/notes', { text: 'Bypass a node with Ctrl+B.' });
      assert.equal(noLink.status, 200);
      assert.deepEqual(noLink.body.note.missing, ['a YouTube link', 'a timestamp']);
      await t.drain();
      assert.equal(llm.calls.length, 1, 'only the complete note went to the model');
      assert.equal((await t.call('GET', '/api/today')).body.attention.drafts, 2);

      const completed = await t.call('PATCH', `/api/notes/${draft.body.note.id}`, { timestamp: '05:00' });
      assert.equal(completed.body.note.is_complete, true);
      assert.equal(completed.body.update.queued, true);
    });
  });

  it('with the model switched off, notes still save; the learner writes the question and grades', async () => {
    await withApp({ llm: null, env: { VRC_LLM_MODE: 'off' } }, async (t) => {
      const saved = await t.call('POST', '/api/notes', { url: 'https://youtu.be/VRCdemo0001?t=460', text: SEED_NOTE });
      assert.equal(saved.status, 200);
      await t.drain();
      const today = (await t.call('GET', '/api/today')).body;
      assert.equal(today.llm.configured, false);
      assert.equal(today.attention.pending_generation, 1);
      const written = await t.call('POST', `/api/notes/${saved.body.note.id}/card`, {
        question: 'Two prompts, one better image: what stays the same before you credit the prompt?',
        reference_answer: 'The seed and the other generation settings.',
        essential_points: ['Keep the seed fixed.', 'Keep the other settings fixed.'],
      });
      assert.equal(written.status, 200);
      assert.equal(written.body.card.origin, 'learner');
      assert.equal(written.body.card.due_day, '2026-12-06');
      t.clock.set('2026-12-06T03:30:00Z');
      const s = (await t.call('POST', '/api/sessions', { kind: 'scheduled' })).body.session;
      const res = await answerCurrent(t, s, 'Same seed and same settings.');
      const attempt = res.session.items[0].attempt;
      assert.equal(attempt.grading_status, 'unavailable');
      assert.match(attempt.grading_note, /switched off/);
      const graded = await t.call('POST', `/api/attempts/${attempt.id}/self-grade`, { grade: 'correct', covered_points: [0, 1] });
      assert.equal(graded.body.session.items[0].attempt.schedule.next_due_day, '2026-12-09');
    });
  });

  it('bulk paste: bad lines are marked and left out, good lines keep their exact wording, repeats add nothing', async () => {
    await withApp({}, async (t) => {
      const text = [
        '03:00 — ComfyUI में KSampler का seed fixed रखो, तभी prompt की तुलना सही होगी',
        '04:10 - Load Checkpoint ke baad VAE alag se load karo agar colors washed out aayein',
        'great part here',
        '7:7 broken time',
        '',
        '05:30 | Pin data on the Webhook node while building, so each test run uses the same input',
      ].join('\n');
      const url = 'https://www.youtube.com/watch?v=VRCdemo0003&t=10s';
      const preview = (await t.call('POST', '/api/import', { url, text, dry_run: true })).body;
      assert.deepEqual(preview.counts, { ready: 3, saved: 0, already_saved: 0, needs_correction: 2 });
      assert.deepEqual(preview.lines.filter((l) => l.status === 'needs_correction').map((l) => l.line), [3, 4]);
      assert.equal((await t.call('GET', '/api/notes')).body.total, 0, 'a preview saves nothing');

      const done = (await t.call('POST', '/api/import', { url, text })).body;
      assert.equal(done.counts.saved, 3);
      const notes = (await t.call('GET', '/api/notes')).body.notes;
      assert.ok(notes.some((n) => n.text === 'ComfyUI में KSampler का seed fixed रखो, तभी prompt की तुलना सही होगी'));
      assert.ok(notes.some((n) => n.text === 'Load Checkpoint ke baad VAE alag se load karo agar colors washed out aayein'));
      assert.ok(notes.every((n) => n.original_url === url), 'the original link is kept');

      // Fix the bad lines and paste everything again: only the fixed lines are new.
      const fixed = text.replace('7:7 broken time', '07:07 Rename nodes so the workflow reads like steps').replace('great part here', '');
      const again = (await t.call('POST', '/api/import', { url, text: fixed })).body;
      assert.equal(again.counts.saved, 1);
      assert.equal(again.counts.already_saved, 3);
      assert.equal((await t.call('GET', '/api/notes')).body.total, 4);

      await t.drain();
      const search = (await t.call('GET', `/api/notes?q=${encodeURIComponent('KSampler')}`)).body;
      assert.equal(search.total, 1);
      const byWebhook = (await t.call('GET', '/api/notes?q=webhook')).body;
      assert.equal(byWebhook.total, 1, 'search ignores case');
    });
  });

  it('a note in the unfinished review cannot be deleted from under it', async () => {
    await withApp({}, async (t) => {
      await importFixture(t);
      t.clock.set('2026-12-06T03:30:00Z');
      const s = (await t.call('POST', '/api/sessions', { kind: 'scheduled' })).body.session;
      const noteId = (await t.call('GET', '/api/notes')).body.notes[0].id;
      const refused = await t.call('DELETE', `/api/notes/${noteId}`);
      assert.equal(refused.status, 409);
      await t.call('POST', `/api/sessions/${s.id}/abandon`, {});
      const deleted = await t.call('DELETE', `/api/notes/${noteId}`);
      assert.equal(deleted.status, 200);
      assert.equal((await t.call('GET', '/api/notes')).body.total, 2);
    });
  });
});
