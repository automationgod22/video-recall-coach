// Settings and status: what is connected, reminders, backup and export, shortcuts.
// Settings themselves live in the .env file; this page shows them and what they mean.

import { api } from '../lib/api.js';
import { clear, h } from '../lib/dom.js';
import { dayLabel, errorText, kbd, msg, toast } from '../lib/ui.js';

export async function renderSettings(ctx) {
  const meta = await ctx.reloadMeta();
  const reminders = await api('GET', '/api/reminders');
  if (!ctx.alive()) return;
  const root = clear(ctx.root);
  const facts = (rows) => h('dl', { class: 'facts' }, rows.filter(Boolean).map(([k, v]) => [h('dt', { text: k }), h('dd', {}, v)]));

  // ---- Model ----
  const llm = meta.llm;
  let modelText;
  if (llm.mode === 'demo') modelText = 'Demo adapter: a fixed stand-in for testing. It is not a real model and says nothing about model quality.';
  else if (llm.mode === 'off') modelText = 'Switched off (VRC_LLM_MODE=off). Notes are saved; write questions yourself or turn the model on.';
  else if (llm.configured) modelText = `${llm.label.replace(/^model:/, '')} through LiteLLM at ${llm.base_url}.`;
  else modelText = llm.problem;

  // ---- Reminders ----
  const n = meta.notifications;
  let reminderText;
  if (!n.enabled) reminderText = 'Off. Set VRC_NOTIFICATIONS_ENABLED=true in .env when the n8n reminder workflow is set up.';
  else if (n.public_base_url_problem) reminderText = `On, but nothing will be sent: ${n.public_base_url_problem} Set VRC_PUBLIC_BASE_URL to an address your phone can open.`;
  else reminderText = `On. Reminder links point to ${n.public_base_url}.`;

  const preview = h('div', { 'aria-live': 'polite' });
  const previewButton = h('button', {
    class: 'btn small',
    type: 'button',
    text: 'Preview today’s reminder',
    onclick: async () => {
      try {
        const res = await api('POST', '/api/reminders/claim', { dry_run: true });
        clear(preview);
        if (res.text) {
          preview.append(
            msg('info', h('p', { text: res.would_send ? 'This is what n8n would send today (nothing was sent):' : `Nothing more is sent today (${res.reason.replace(/_/g, ' ')}). The message was:` }), h('p', { class: 'your-answer', text: res.text })),
          );
        } else {
          preview.append(msg('info', `Nothing would be sent today: ${res.detail || res.reason}`));
        }
      } catch (err) {
        toast(errorText(err), 'error');
      }
    },
  });

  const reminderRows = reminders.reminders.length
    ? h(
        'ul',
        { class: 'history' },
        reminders.reminders.map((r) =>
          h('li', {}, `${dayLabel(r.local_day, meta.today)}: ${r.status === 'sent' ? 'sent' : 'handed to n8n, delivery not confirmed'} (${r.due_count} due)`),
        ),
      )
    : h('p', { class: 'muted', text: 'No reminder has been handed out yet.' });

  // ---- Backup ----
  const backupResult = h('div', { 'aria-live': 'polite' });
  const backupButton = h('button', {
    class: 'btn',
    type: 'button',
    text: 'Make a backup now',
    onclick: async (e) => {
      const button = e.currentTarget;
      button.disabled = true;
      try {
        const res = await api('POST', '/api/backup', {});
        clear(backupResult).append(msg('ok', h('p', { text: 'Backup written:' }), h('p', { class: 'mono', text: res.database }), h('p', { class: 'mono', text: res.export })));
        toast('Backup written.');
      } catch (err) {
        toast(errorText(err), 'error');
      } finally {
        button.disabled = false;
      }
    },
  });

  root.append(
    h('p', { class: 'eyebrow', text: 'Settings and status' }),
    h('h1', { text: 'How this copy is set up' }),
    meta.demo ? msg('warn', 'Demo mode: separate database and simulated clock. Start the app without --demo for your real notes.') : '',
    h(
      'section',
      { class: 'panel' },
      h('h2', { text: 'Questions and grading' }),
      facts([
        ['Model', modelText],
        ['Grading', llm.grading ? 'The model checks answers when it is available; otherwise you grade yourself.' : 'You grade every answer yourself (VRC_MODEL_GRADING=false).'],
        llm.mode === 'litellm' ? ['Test it', h('span', {}, 'Run ', h('code', { text: 'npm run llm-check' }), ' in the app folder.')] : null,
      ]),
    ),
    h(
      'section',
      { class: 'panel' },
      h('h2', { text: 'Daily reminder' }),
      facts([
        ['Status', reminderText],
        ['How', 'The n8n workflow “Video Recall Coach - Daily reminder” asks this app once a day and sends at most one Telegram message per day.'],
      ]),
      h('div', { class: 'actions' }, previewButton),
      preview,
      h('p', { class: 'section-title', text: 'Recent reminders' }),
      reminderRows,
    ),
    h(
      'section',
      { class: 'panel' },
      h('h2', { text: 'Backup and export' }),
      facts([
        ['Database', h('span', { class: 'mono', text: meta.storage.database })],
        ['Backups go to', h('span', { class: 'mono', text: meta.storage.backups })],
      ]),
      h('div', { class: 'actions' }, backupButton, h('a', { class: 'btn', href: '/api/export', download: '', text: 'Download export (JSON)' })),
      backupResult,
      h('p', { class: 'hint', text: 'The export holds every note, question, answer, schedule and source link in one JSON file (format: docs/export-format.md).' }),
    ),
    h(
      'section',
      { class: 'panel' },
      h('h2', { text: 'This app' }),
      facts([
        ['Timezone', `${meta.timezone} (due days follow this calendar)`],
        ['Questions per review', String(meta.session_size)],
        ['Access', meta.auth_required ? 'Access token required (VRC_AUTH_TOKEN).' : 'This computer only. See README, “Phone access”, to open it from your phone.'],
        ['Telegram chat check', meta.telegram_chat_check ? 'Only chats in VRC_TELEGRAM_ALLOWED_CHAT_IDS can save notes.' : 'Done in n8n (the workflow’s allowed chat).'],
        ['Version', meta.version],
      ]),
      meta.auth_required
        ? h('div', { class: 'actions' }, h('button', {
            class: 'btn',
            type: 'button',
            text: 'Sign out on this device',
            onclick: async () => {
              await api('POST', '/api/logout', {}).catch(() => {});
              location.href = '/login';
            },
          }))
        : null,
    ),
    // Shortcuts only matter with a keyboard; touch screens hide this panel (.kbd-hint).
    h(
      'section',
      { class: 'panel flat kbd-hint' },
      h('h2', { text: 'Keyboard shortcuts' }),
      h(
        'dl',
        { class: 'facts' },
        [
          [[kbd('T')], 'Today'],
          [[kbd('C')], 'Capture'],
          [[kbd('L')], 'Library'],
          [[kbd('/')], 'Search the Library'],
          [[kbd('Ctrl'), ' + ', kbd('Enter')], 'Save a note, check lines, check an answer'],
          [[kbd('N')], 'Next question after the feedback'],
        ].map(([k, v]) => [h('dt', {}, k), h('dd', { text: v })]),
      ),
      h('p', { class: 'hint', text: 'Plain Enter in an answer box starts a new line; it never submits.' }),
    ),
  );
}
