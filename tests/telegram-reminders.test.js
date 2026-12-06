// The two endpoints n8n calls: Telegram capture and the daily reminder hand-off.
// Nothing here talks to Telegram; these are the app's answers that n8n relays.

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { boot, importFixture, removeDir } from './helpers.js';

async function withApp(options, fn) {
  const t = await boot(options);
  try {
    await fn(t);
  } finally {
    await t.close();
    removeDir(t.dir);
  }
}

const PUBLIC = { VRC_PUBLIC_BASE_URL: 'https://pc.example-tailnet.ts.net' };

describe('Telegram capture', () => {
  it('one message with link, time and note is saved once, even when the update is delivered twice', async () => {
    await withApp({ env: PUBLIC }, async (t) => {
      const update = { update_id: 900001, chat_id: 42, text: 'https://youtu.be/VRCdemo0001?t=460 keep the seed fixed when comparing prompts' };
      const first = await t.call('POST', '/api/capture/telegram', update);
      assert.equal(first.status, 200);
      assert.equal(first.body.status, 'saved');
      assert.equal(first.body.duplicate_update, false);
      assert.match(first.body.reply_text, /^Saved at 07:40\./);
      const second = await t.call('POST', '/api/capture/telegram', update);
      assert.equal(second.body.duplicate_update, true);
      assert.equal(second.body.note_id, first.body.note_id);
      assert.equal(second.body.reply_text, first.body.reply_text);
      assert.equal((await t.call('GET', '/api/notes')).body.total, 1);
      const note = (await t.call('GET', `/api/notes/${first.body.note_id}`)).body.note;
      assert.equal(note.capture_source, 'telegram');
      assert.equal(note.text, 'keep the seed fixed when comparing prompts');
    });
  });

  it('an incomplete message is kept as a draft with precise corrections', async () => {
    await withApp({ env: PUBLIC }, async (t) => {
      const res = await t.call('POST', '/api/capture/telegram', { update_id: 900002, chat_id: 42, text: 'https://youtu.be/VRCdemo0001 lower the denoise for small fixes' });
      assert.equal(res.body.status, 'draft');
      assert.match(res.body.reply_text, /No timestamp found\. Type one such as 07:40/);
      assert.match(res.body.reply_text, /Complete it here: https:\/\/pc\.example-tailnet\.ts\.net\/#\/note\/\d+/);
      const noLink = await t.call('POST', '/api/capture/telegram', { update_id: 900003, chat_id: 42, text: '07:40 keep the seed fixed' });
      assert.match(noLink.body.reply_text, /No YouTube link found/);
    });
  });

  it('a draft reply never contains a localhost link', async () => {
    await withApp({ env: { VRC_PUBLIC_BASE_URL: 'http://127.0.0.1:8791' } }, async (t) => {
      const res = await t.call('POST', '/api/capture/telegram', { update_id: 900004, chat_id: 42, text: 'lower the denoise for small fixes' });
      assert.equal(res.body.status, 'draft');
      assert.doesNotMatch(res.body.reply_text + res.body.reply_html, /127\.0\.0\.1|localhost/);
      assert.match(res.body.reply_text, /Library, filter Drafts/);
    });
  });

  it('says which timestamp was saved when the typed one and the link disagree', async () => {
    await withApp({ env: PUBLIC }, async (t) => {
      const res = await t.call('POST', '/api/capture/telegram', { update_id: 900005, chat_id: 42, text: '07:40 seed same rakho https://youtu.be/VRCdemo0001?t=100' });
      assert.match(res.body.reply_text, /You typed 07:40 and the link says 01:40\. Saved 07:40\./);
    });
  });

  it('only allowed chats can save when VRC_TELEGRAM_ALLOWED_CHAT_IDS is set', async () => {
    await withApp({ env: { ...PUBLIC, VRC_TELEGRAM_ALLOWED_CHAT_IDS: '42' } }, async (t) => {
      const other = await t.call('POST', '/api/capture/telegram', { update_id: 900006, chat_id: 77, text: 'https://youtu.be/VRCdemo0001?t=460 seed' });
      assert.equal(other.status, 403);
      assert.equal((await t.call('GET', '/api/notes')).body.total, 0);
      const mine = await t.call('POST', '/api/capture/telegram', { update_id: 900007, chat_id: 42, text: 'https://youtu.be/VRCdemo0001?t=460 keep the seed fixed' });
      assert.equal(mine.status, 200);
    });
  });

  it('help, empty text and a missing update id', async () => {
    await withApp({ env: PUBLIC }, async (t) => {
      const help = await t.call('POST', '/api/capture/telegram', { update_id: 900008, chat_id: 42, text: '/start' });
      assert.equal(help.body.status, 'help');
      assert.match(help.body.reply_text, /YouTube link, a timestamp and your note/);
      const empty = await t.call('POST', '/api/capture/telegram', { update_id: 900009, chat_id: 42, text: '' });
      assert.equal(empty.body.status, 'rejected');
      const missing = await t.call('POST', '/api/capture/telegram', { chat_id: 42, text: 'x' });
      assert.equal(missing.status, 400);
    });
  });

  it('note text in the reply is escaped for Telegram HTML', async () => {
    await withApp({ env: PUBLIC }, async (t) => {
      const res = await t.call('POST', '/api/capture/telegram', { update_id: 900010, chat_id: 42, text: 'https://youtu.be/VRCdemo0001?t=60 use <b>bold</b> & keep it' });
      assert.ok(res.body.reply_html.includes('&lt;b&gt;bold&lt;/b&gt; &amp; keep it'));
    });
  });
});

describe('daily reminder hand-off', () => {
  it('is off until notifications are switched on', async () => {
    await withApp({ env: PUBLIC }, async (t) => {
      await importFixture(t);
      t.clock.set('2026-12-06T03:30:00Z');
      const res = await t.call('POST', '/api/reminders/claim', { request_id: 'exec-1' });
      assert.equal(res.body.send, false);
      assert.equal(res.body.reason, 'notifications_disabled');
    });
  });

  it('refuses to send a link the phone cannot open', async () => {
    await withApp({ env: { VRC_NOTIFICATIONS_ENABLED: 'true', VRC_PUBLIC_BASE_URL: 'http://localhost:8791' } }, async (t) => {
      await importFixture(t);
      t.clock.set('2026-12-06T03:30:00Z');
      const res = await t.call('POST', '/api/reminders/claim', { request_id: 'exec-1' });
      assert.equal(res.body.send, false);
      assert.equal(res.body.reason, 'public_base_url_not_usable');
      const unset = await withApp({ env: { VRC_NOTIFICATIONS_ENABLED: 'true' } }, async (u) => {
        await importFixture(u);
        u.clock.set('2026-12-06T03:30:00Z');
        const r = await u.call('POST', '/api/reminders/claim', { request_id: 'exec-1' });
        assert.equal(r.body.reason, 'public_base_url_not_usable');
      });
      assert.equal(unset, undefined);
    });
  });

  it('the same run asking twice gets the same message; another run gets nothing; preview sends nothing', async () => {
    await withApp({ env: { ...PUBLIC, VRC_NOTIFICATIONS_ENABLED: 'true' } }, async (t) => {
      await importFixture(t);
      t.clock.set('2026-12-06T03:30:00Z');
      const preview = await t.call('POST', '/api/reminders/claim', { dry_run: true });
      assert.equal(preview.body.send, false);
      assert.equal(preview.body.would_send, true);
      assert.equal((await t.call('GET', '/api/reminders')).body.reminders.length, 0, 'a preview claims nothing');

      const a = await t.call('POST', '/api/reminders/claim', { request_id: 'exec-7' });
      assert.equal(a.body.send, true);
      assert.equal(a.body.text, 'Video Recall Coach: 3 questions are ready to review.\nOpen Today: https://pc.example-tailnet.ts.net/#/today');
      const retry = await t.call('POST', '/api/reminders/claim', { request_id: 'exec-7' });
      assert.equal(retry.body.send, true, 'the same n8n execution retrying its request');
      assert.equal(retry.body.repeated, true);
      assert.equal(retry.body.claim_id, a.body.claim_id);
      const other = await t.call('POST', '/api/reminders/claim', { request_id: 'exec-8' });
      assert.equal(other.body.send, false);
      assert.equal(other.body.reason, 'already_claimed_today');

      const confirm = await t.call('POST', '/api/reminders/confirm', { claim_id: a.body.claim_id, delivery_ref: '123' });
      assert.equal(confirm.body.changed, true);
      const confirmAgain = await t.call('POST', '/api/reminders/confirm', { claim_id: a.body.claim_id });
      assert.equal(confirmAgain.body.changed, false);
      const afterSend = await t.call('POST', '/api/reminders/claim', { request_id: 'exec-7' });
      assert.equal(afterSend.body.send, false, 'once confirmed, even the same run gets nothing');
      assert.equal(afterSend.body.reason, 'already_sent_today');
      const missing = await t.call('POST', '/api/reminders/claim', {});
      assert.equal(missing.status, 400);
    });
  });

  it('the next local day is a new day, decided in Asia/Kolkata', async () => {
    await withApp({ env: { ...PUBLIC, VRC_NOTIFICATIONS_ENABLED: 'true' } }, async (t) => {
      await importFixture(t);
      t.clock.set('2026-12-06T18:29:00Z'); // 23:59 on 6 December
      assert.equal((await t.call('POST', '/api/reminders/claim', { request_id: 'a' })).body.send, true);
      t.clock.set('2026-12-06T18:31:00Z'); // 00:01 on 7 December
      const next = await t.call('POST', '/api/reminders/claim', { request_id: 'b' });
      assert.equal(next.body.send, true);
      assert.equal(next.body.local_day, '2026-12-07');
    });
  });
});
