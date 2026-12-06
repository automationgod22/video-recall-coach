// Static checks of the two importable n8n workflows: they parse, every connection points at
// a real node, they import switched off, use the documented credential names, hold no
// secrets, and keep the at-most-once shape of the reminder. `npm run n8n-check` runs them
// for real in a throwaway n8n container.

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { ROOT_DIR } from '../src/start.js';

const DIR = path.join(ROOT_DIR, 'n8n');
const load = (file) => {
  const text = fs.readFileSync(path.join(DIR, file), 'utf8');
  return { text, wf: JSON.parse(text) };
};
const CAPTURE = load('telegram-capture.workflow.json');
const REMINDER = load('daily-reminder.workflow.json');
const node = (wf, name) => {
  const found = wf.nodes.find((n) => n.name === name);
  assert.ok(found, `node "${name}" exists`);
  return found;
};
const next = (wf, name, output = 0) => (wf.connections[name]?.main?.[output] || []).map((c) => c.node);

describe('n8n workflow files', () => {
  for (const { text, wf } of [CAPTURE, REMINDER]) {
    it(`${wf.name}: valid graph, imported switched off, India time`, () => {
      assert.equal(wf.active, false);
      assert.equal(wf.settings.timezone, 'Asia/Kolkata');
      const names = new Set(wf.nodes.map((n) => n.name));
      assert.equal(names.size, wf.nodes.length, 'node names are unique');
      assert.equal(new Set(wf.nodes.map((n) => n.id)).size, wf.nodes.length, 'node ids are unique');
      for (const [from, outputs] of Object.entries(wf.connections)) {
        assert.ok(names.has(from), `connection source "${from}" exists`);
        for (const output of outputs.main) for (const c of output) assert.ok(names.has(c.node), `connection target "${c.node}" exists`);
      }
      assert.match(text, /REPLACE_WITH_YOUR_CHAT_ID/, 'the chat id is a visible placeholder');
    });

    it(`${wf.name}: credentials by documented name, no secrets in the file`, () => {
      const used = wf.nodes.flatMap((n) => Object.entries(n.credentials || {}).map(([type, ref]) => `${type}:${ref.name}`));
      for (const ref of used) assert.ok(['telegramApi:Video Recall Coach Bot', 'httpHeaderAuth:Video Recall Coach API'].includes(ref), ref);
      assert.doesNotMatch(text, /\d{6,}:[A-Za-z0-9_-]{30,}/, 'no Telegram bot token');
      assert.doesNotMatch(text, /Bearer\s+[A-Za-z0-9._-]{8,}/, 'no access token');
      assert.doesNotMatch(text, /sk-[A-Za-z0-9]{8,}/, 'no API key');
      const working = JSON.stringify(wf.nodes.filter((n) => n.type !== 'n8n-nodes-base.stickyNote'));
      assert.doesNotMatch(working, /localhost|127\.0\.0\.1/, 'n8n in Docker reaches the app through host.docker.internal');
      assert.match(working, /http:\/\/host\.docker\.internal:8791/);
      for (const n of wf.nodes.filter((x) => x.type === 'n8n-nodes-base.httpRequest')) {
        assert.equal(n.parameters.authentication, 'genericCredentialType');
        assert.equal(n.parameters.genericAuthType, 'httpHeaderAuth');
        assert.ok(!n.parameters.sendHeaders, 'no hand-written headers');
      }
    });

    it(`${wf.name}: Telegram messages are never retried`, () => {
      const senders = wf.nodes.filter((n) => n.type === 'n8n-nodes-base.telegram');
      assert.ok(senders.length > 0);
      for (const n of senders) {
        assert.notEqual(n.retryOnFail, true, `${n.name} has no retry`);
        assert.equal(n.parameters.additionalFields.appendAttribution, false, 'no "sent with n8n" footer');
        assert.equal(n.parameters.additionalFields.parse_mode, 'HTML');
      }
    });
  }

  it('capture: Telegram message -> allowed chat check -> app -> reply, with a reply when the app is down', () => {
    const { wf } = CAPTURE;
    assert.deepEqual(node(wf, 'Telegram message').parameters.updates, ['message']);
    assert.deepEqual(next(wf, 'Telegram message'), ['Settings']);
    assert.deepEqual(next(wf, 'Settings'), ['Allowed chat?']);
    assert.deepEqual(next(wf, 'Allowed chat?', 0), ['Save note in app']);
    assert.deepEqual(next(wf, 'Allowed chat?', 1), ['Ignore other chats']);
    const save = node(wf, 'Save note in app');
    assert.match(save.parameters.url, /\/api\/capture\/telegram$/);
    assert.match(save.parameters.jsonBody, /update_id/, 'the update id travels with the text, so retries never duplicate');
    assert.equal(save.onError, 'continueErrorOutput');
    assert.deepEqual(next(wf, 'Save note in app', 0), ['Reply in Telegram']);
    assert.deepEqual(next(wf, 'Save note in app', 1), ['Reply: not saved']);
    assert.match(node(wf, 'Reply in Telegram').parameters.text, /reply_html/);
  });

  it('reminder: schedule -> claim -> send only if allowed -> confirm', () => {
    const { wf } = REMINDER;
    const triggers = wf.nodes.filter((n) => /trigger/i.test(n.type));
    assert.equal(triggers.length, 1, 'one reminder mechanism: one schedule');
    assert.equal(triggers[0].type, 'n8n-nodes-base.scheduleTrigger');
    assert.deepEqual(triggers[0].parameters.rule.interval, [{ field: 'days', daysInterval: 1, triggerAtHour: 8, triggerAtMinute: 0 }]);
    assert.deepEqual(next(wf, triggers[0].name), ['Settings']);
    assert.deepEqual(next(wf, 'Settings'), ['Claim reminder']);
    const claim = node(wf, 'Claim reminder');
    assert.match(claim.parameters.url, /\/api\/reminders\/claim$/);
    assert.match(claim.parameters.jsonBody, /\$execution\.id/, 'the n8n run id makes a retried claim return the same answer');
    assert.deepEqual(next(wf, 'Claim reminder'), ['Send today?']);
    assert.deepEqual(next(wf, 'Send today?', 0), ['Send reminder']);
    assert.deepEqual(next(wf, 'Send today?', 1), ['Nothing to send']);
    assert.match(node(wf, 'Send reminder').parameters.text, /\$json\.html/, 'the text comes from the app, with the phone link');
    assert.deepEqual(next(wf, 'Send reminder'), ['Confirm sent']);
    const confirm = node(wf, 'Confirm sent');
    assert.match(confirm.parameters.url, /\/api\/reminders\/confirm$/);
    assert.match(confirm.parameters.jsonBody, /claim_id/);
    assert.match(confirm.parameters.jsonBody, /message_id/);
  });
});
