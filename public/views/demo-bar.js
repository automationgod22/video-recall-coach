// The yellow bar shown only in demo mode: a simulated clock and a simulated model outage,
// so the full loop can be tried in minutes without touching the real schedule.

import { api } from '../lib/api.js';
import { clear, h } from '../lib/dom.js';
import { dayLabel, errorText, toast } from '../lib/ui.js';

function offsetText(ms) {
  if (!ms) return 'real time';
  const hours = Math.round(ms / 3_600_000);
  const days = Math.floor(hours / 24);
  const rest = hours % 24;
  const parts = [];
  if (days) parts.push(`${days} day${days === 1 ? '' : 's'}`);
  if (rest) parts.push(`${rest} h`);
  return `real time +${parts.join(' ')}`;
}

export function renderDemoBar(meta, { onChange }) {
  const bar = document.getElementById('demo-bar');
  if (!bar) return;
  if (!meta || !meta.demo) {
    bar.hidden = true;
    return;
  }
  bar.hidden = false;
  clear(bar);

  async function post(path, body, done) {
    try {
      await api('POST', path, body);
      if (done) toast(done);
      await onChange();
    } catch (err) {
      toast(errorText(err), 'error');
    }
  }

  const clockGroup = h(
    'span',
    { class: 'demo-group' },
    h('span', { class: 'mono', text: `Clock: ${dayLabel(meta.today, meta.today)} ${meta.local_time}` }),
    h('span', { class: 'muted', text: `(${offsetText(meta.clock && meta.clock.offset_ms)})` }),
    h('button', { class: 'btn small', type: 'button', text: '+1 hour', onclick: () => post('/api/dev/clock', { action: 'advance', hours: 1 }, 'Clock moved 1 hour ahead.') }),
    h('button', { class: 'btn small', type: 'button', text: '+1 day', onclick: () => post('/api/dev/clock', { action: 'advance', hours: 24 }, 'Clock moved 1 day ahead.') }),
    meta.clock && meta.clock.offset_ms
      ? h('button', { class: 'btn small', type: 'button', text: 'Reset clock', onclick: () => post('/api/dev/clock', { action: 'reset' }, 'Clock back to real time.') })
      : null,
  );

  const modelGroup =
    meta.llm.mode === 'demo'
      ? h(
          'span',
          { class: 'demo-group' },
          h('span', { text: meta.llm.offline ? 'Model: offline (simulated)' : 'Model: demo adapter' }),
          h('button', {
            class: 'btn small',
            type: 'button',
            text: meta.llm.offline ? 'End outage' : 'Simulate outage',
            onclick: () => post('/api/dev/llm', { offline: !meta.llm.offline }, meta.llm.offline ? 'Model back online.' : 'Model offline: answers go to self-grading.'),
          }),
        )
      : h('span', { class: 'demo-group', text: `Model: ${meta.llm.label}` });

  bar.append(
    h(
      'div',
      { class: 'demo-inner' },
      h('strong', { text: 'Demo mode' }),
      h('span', { class: 'demo-note', text: 'Test data, not your real notes.' }),
      clockGroup,
      modelGroup,
    ),
  );
}
