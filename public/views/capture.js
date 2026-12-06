// Capture: one quick timestamped note, or many pasted lines for one video.
// The link and timestamp are read with the same code the server uses (/shared/youtube.js),
// so the preview shows exactly what will be saved.

import { api } from '../lib/api.js';
import { clear, h } from '../lib/dom.js';
import { cueChip, draftStore, errorText, field, modKey, msg, newRequestId, onSubmitShortcut, plural, shortcutHint, kbd, toast } from '../lib/ui.js';
import { buildWatchUrl, formatTimestamp, parseYouTubeUrl, resolveCapture } from '/shared/youtube.js';

const noteDraft = draftStore('capture');
const importDraft = draftStore('import');

function segmented(options, current, onPick) {
  const wrap = h('div', { class: 'segmented', role: 'group', 'aria-label': 'Capture mode' });
  for (const [value, label] of options) {
    wrap.append(
      h('button', {
        type: 'button',
        'aria-pressed': value === current ? 'true' : 'false',
        text: label,
        onclick: () => onPick(value),
      }),
    );
  }
  return wrap;
}

export async function renderCapture(ctx) {
  const context = await api('GET', '/api/capture/context');
  if (!ctx.alive()) return;
  const root = clear(ctx.root);
  let mode = sessionStorage.getItem('vrc.capture.mode') || 'one';
  const holder = h('div');
  const tabs = h('div');

  function show() {
    clear(tabs).append(
      segmented(
        [
          ['one', 'One note'],
          ['many', 'Paste many lines'],
        ],
        mode,
        (m) => {
          mode = m;
          sessionStorage.setItem('vrc.capture.mode', m);
          show();
        },
      ),
    );
    clear(holder).append(mode === 'one' ? oneNoteForm(ctx, context) : importForm(ctx, context));
  }

  root.append(h('p', { class: 'eyebrow', text: 'Capture' }), h('h1', { text: 'Save a technique' }), tabs, holder);
  root.append(
    h('datalist', { id: 'topic-list' }, (context.topics || []).map((t) => h('option', { value: t }))),
  );
  show();
}

// ---- One note -----------------------------------------------------------------------------

function oneNoteForm(ctx, context) {
  const saved = noteDraft.load() || {};
  let requestId = saved.request_id || newRequestId();
  let autoTimestamp = Boolean(saved.auto_ts);

  const url = h('input', { type: 'url', inputmode: 'url', autocomplete: 'off', spellcheck: 'false', placeholder: 'https://youtu.be/…  (Share → Copy link, or “Copy video URL at current time”)', value: saved.url || '' });
  const ts = h('input', { type: 'text', class: 'mono', inputmode: 'text', autocomplete: 'off', placeholder: 'mm:ss', value: saved.timestamp || '' });
  const text = h('textarea', { rows: 4, placeholder: 'What to do, on what, and why. English, Hindi or Hinglish.', value: saved.text || '' });
  const topic = h('input', { type: 'text', list: 'topic-list', autocomplete: 'off', placeholder: 'ComfyUI, n8n, audio, editing…', value: saved.topic || '' });
  const title = h('input', { type: 'text', autocomplete: 'off', placeholder: 'Only if you want to name the tutorial', value: saved.title || '' });
  const preview = h('div', { class: 'capture-preview', 'aria-live': 'polite' });
  const lastChip = h('div');
  const result = h('div', { 'aria-live': 'polite' });
  const saveButton = h('button', { class: 'btn primary big', type: 'submit', text: 'Save note' });

  function persist() {
    noteDraft.save({ url: url.value, timestamp: ts.value, text: text.value, topic: topic.value, title: title.value, request_id: requestId, auto_ts: autoTimestamp });
  }

  function update() {
    const r = resolveCapture({ url: url.value, timestampText: ts.value });
    clear(preview);
    if (r.urlError) preview.append(msg('warn', `${r.urlError} Paste a youtube.com/watch, youtu.be or Shorts link. You can still save the note as a draft.`));
    if (r.urlWarning) preview.append(msg('warn', r.urlWarning));
    if (r.timestampError) preview.append(msg('bad', r.timestampError));
    if (r.conflict) {
      preview.append(
        msg('warn', `You typed ${formatTimestamp(r.conflict.typed)} and the link says ${formatTimestamp(r.conflict.link)}. ${formatTimestamp(r.conflict.typed)} will be saved.`),
      );
    }
    if (r.video && r.timestampSeconds !== null && !r.timestampError) {
      preview.append(
        h(
          'div',
          { class: 'preview-line' },
          h('span', { class: 'muted', text: 'Will save' }),
          h('span', { class: 'mono', text: formatTimestamp(r.timestampSeconds) }),
          h('span', { class: 'muted', text: `of video ${r.video.videoId} ·` }),
          cueChip(buildWatchUrl(r.video.videoId, r.timestampSeconds), formatTimestamp(r.timestampSeconds), { compact: true }),
        ),
      );
    } else if (r.video && !r.timestampError) {
      preview.append(msg('info', 'No timestamp yet. Type one such as 07:40, or paste a link copied “at current time”. Without one, the note is saved as a draft.'));
    }
    clear(lastChip);
    const last = context.last_video;
    if (last && !url.value.trim()) {
      lastChip.append(
        h(
          'div',
          { class: 'actions' },
          h('button', {
            class: 'btn small',
            type: 'button',
            text: `Same tutorial: ${last.title || last.video_id} · ${plural(last.note_count, 'note')}`,
            onclick: () => {
              url.value = last.url;
              if (!topic.value && last.topic) topic.value = last.topic;
              update();
              persist();
              ts.focus();
            },
          }),
        ),
      );
    }
  }

  url.addEventListener('input', () => {
    const parsed = parseYouTubeUrl(url.value);
    if (parsed.ok && parsed.urlTimestamp !== null && (!ts.value.trim() || autoTimestamp)) {
      ts.value = formatTimestamp(parsed.urlTimestamp);
      autoTimestamp = true;
    } else if (autoTimestamp && !(parsed.ok && parsed.urlTimestamp !== null)) {
      ts.value = '';
      autoTimestamp = false;
    }
    update();
    persist();
  });
  ts.addEventListener('input', () => {
    autoTimestamp = false;
    update();
    persist();
  });
  for (const el of [text, topic, title]) el.addEventListener('input', persist);

  async function save() {
    if (!text.value.trim() && !url.value.trim()) {
      toast('Write a note or paste a link first.', 'error');
      text.focus();
      return;
    }
    const check = resolveCapture({ url: url.value, timestampText: ts.value });
    if (check.timestampError) {
      toast(check.timestampError, 'error');
      ts.focus();
      return;
    }
    saveButton.disabled = true;
    saveButton.textContent = 'Saving…';
    try {
      const res = await api('POST', '/api/notes', {
        url: url.value,
        timestamp: ts.value,
        text: text.value,
        topic: topic.value,
        title: title.value,
        client_request_id: requestId,
      });
      showResult(res);
      requestId = newRequestId();
      const keepUrl = res.note.video_id ? buildWatchUrl(res.note.video_id, null) : '';
      if (res.note.video_id) {
        context.last_video = {
          video_id: res.note.video_id,
          title: res.note.video_title || (context.last_video && context.last_video.video_id === res.note.video_id ? context.last_video.title : null),
          url: keepUrl,
          note_count: (context.last_video && context.last_video.video_id === res.note.video_id ? context.last_video.note_count : 0) + (res.created ? 1 : 0),
          topic: topic.value || null,
        };
      }
      url.value = keepUrl;
      ts.value = '';
      text.value = '';
      title.value = '';
      autoTimestamp = false;
      noteDraft.clear();
      persist();
      update();
      url.focus();
      url.select();
    } catch (err) {
      if (err.extra && err.extra.field === 'timestamp') ts.focus();
      toast(errorText(err), 'error');
    } finally {
      saveButton.disabled = false;
      saveButton.textContent = 'Save note';
    }
  }

  function showResult(res) {
    const note = res.note;
    clear(result);
    const open = h('a', { href: `#/note/${note.id}`, text: 'Open the note' });
    const quote = h('p', { class: 'note-quote', text: note.text || '(no text)' });
    if (!res.created && res.duplicate === 'content') {
      result.append(msg('info', h('p', { text: `Already saved: this exact note exists at ${note.timestamp_label}. Nothing was added.` }), open));
      toast('Already saved. Nothing was added.');
      return;
    }
    if (!note.is_complete) {
      result.append(msg('warn', h('p', { text: `Saved as a draft. Still missing: ${note.missing.join(', ')}.` }), quote, h('a', { href: `#/note/${note.id}`, text: 'Complete it' })));
      toast('Saved as a draft.');
      return;
    }
    const lines = [h('p', { text: `Note saved at ${note.timestamp_label}. Card generation pending.` })];
    if (res.capture && res.capture.conflict) {
      lines.push(h('p', { text: `Saved ${formatTimestamp(res.capture.conflict.typed)}, the time you typed (the link said ${formatTimestamp(res.capture.conflict.link)}).` }));
    }
    const llm = ctx.meta && ctx.meta.llm;
    if (llm && !llm.configured) lines.push(h('p', { text: `The card waits until the model is set up: ${llm.problem}` }));
    else lines.push(h('p', { class: 'hint', text: 'Its first review is tomorrow. You can practice it today from Today → Practice now.' }));
    result.append(msg('ok', ...lines, quote, h('div', { class: 'actions' }, cueChip(note.watch_url, note.timestamp_label, { compact: true }), open)));
    toast('Note saved. Card generation pending.');
  }

  const form = h(
    'form',
    {
      class: 'panel',
      novalidate: true,
      onsubmit: (e) => {
        e.preventDefault();
        save();
      },
    },
    field('cap-url', 'YouTube link', url),
    lastChip,
    h(
      'div',
      { class: 'row-ts' },
      field('cap-ts', 'Timestamp', ts, { hint: '460, 07:40 or 1:07:40' }),
      field('cap-text', 'Note', text),
    ),
    preview,
    h('div', { class: 'row-2' }, field('cap-topic', 'Topic', topic, { optional: true }), field('cap-title', 'Tutorial title', title, { optional: true })),
    h('div', { class: 'actions' }, saveButton),
    shortcutHint(kbd(modKey()), ' + ', kbd('Enter'), ' saves from any field.'),
  );
  for (const el of [url, ts, text, topic, title]) onSubmitShortcut(el, save);
  update();
  setTimeout(() => {
    if (ctx.alive()) (url.value ? text : url).focus();
  }, 0);
  return h('div', {}, result, form);
}

// ---- Many lines for one video ---------------------------------------------------------------

const STATUS_TEXT = {
  ready: 'Ready',
  saved: 'Saved',
  already_saved: 'Already saved',
  needs_correction: 'Needs correction',
};

function importForm(ctx, context) {
  const saved = importDraft.load() || {};
  const url = h('input', { type: 'url', inputmode: 'url', autocomplete: 'off', spellcheck: 'false', placeholder: 'https://www.youtube.com/watch?v=…', value: saved.url || (context.last_video ? context.last_video.url : '') });
  const topic = h('input', { type: 'text', list: 'topic-list', autocomplete: 'off', value: saved.topic || '' });
  const title = h('input', { type: 'text', autocomplete: 'off', value: saved.title || '' });
  const lines = h('textarea', {
    rows: 8,
    spellcheck: 'false',
    placeholder: '03:12 — Save the workflow with the output\n07:40 — Keep the seed fixed when comparing prompts\n12:08 Change one setting per comparison',
    value: saved.lines || '',
  });
  const label = h('div');
  const output = h('div', { 'aria-live': 'polite' });
  const checkButton = h('button', { class: 'btn', type: 'button', text: 'Check lines' });
  const importButton = h('button', { class: 'btn primary', type: 'button', text: 'Import', disabled: true });
  let checkedText = null;

  const persist = () => importDraft.save({ url: url.value, topic: topic.value, title: title.value, lines: lines.value });
  for (const el of [url, topic, title, lines]) {
    el.addEventListener('input', () => {
      persist();
      if (checkedText !== null && (lines.value !== checkedText.lines || url.value !== checkedText.url)) {
        importButton.disabled = true;
        importButton.textContent = 'Import';
      }
    });
  }

  function table(res) {
    return h(
      'table',
      { class: 'import-table' },
      h(
        'tbody',
        {},
        res.lines.map((line) =>
          h(
            'tr',
            { class: line.status },
            h('td', { class: 'ln', text: String(line.line) }),
            h('td', { class: 'ts', text: line.timestamp_label || '—' }),
            h(
              'td',
              {},
              h('div', { text: line.text || line.raw }),
              line.error ? h('div', { class: 'err', text: line.error }) : null,
              line.detail ? h('div', { class: 'hint', text: line.detail }) : null,
            ),
            h('td', {}, h('span', { class: `badge ${line.status === 'needs_correction' ? 'bad' : line.status === 'ready' || line.status === 'saved' ? 'ok' : ''}`, text: STATUS_TEXT[line.status] })),
          ),
        ),
      ),
    );
  }

  async function run(dryRun) {
    const body = { url: url.value, text: lines.value, topic: topic.value, title: title.value, dry_run: dryRun };
    checkButton.disabled = true;
    importButton.disabled = true;
    try {
      const res = await api('POST', '/api/import', body);
      clear(output);
      const c = res.counts;
      if (dryRun) {
        checkedText = { lines: lines.value, url: url.value };
        output.append(
          msg(
            c.needs_correction ? 'warn' : 'info',
            `${plural(c.ready, 'line')} ready, ${c.already_saved} already saved, ${c.needs_correction} ${c.needs_correction === 1 ? 'needs' : 'need'} correction.` +
              (c.needs_correction ? ' Lines that need correction are skipped; fix them in the box and check again, or import the rest now.' : ''),
          ),
          table(res),
        );
        importButton.disabled = c.ready === 0;
        importButton.textContent = c.ready ? `Import ${plural(c.ready, 'note')}` : 'Import';
      } else {
        output.append(
          msg(c.needs_correction ? 'warn' : 'ok', `${plural(c.saved, 'note')} saved, ${c.already_saved} already saved, ${c.needs_correction} not saved (need correction).`),
          table(res),
          h('div', { class: 'actions' }, h('a', { class: 'btn', href: '#/library', text: 'Open the Library' })),
        );
        toast(c.saved ? `${plural(c.saved, 'note')} saved. Card generation pending.` : 'Nothing new to save.');
        const bad = res.lines.filter((l) => l.status === 'needs_correction').map((l) => l.raw);
        lines.value = bad.join('\n');
        checkedText = null;
        importButton.textContent = 'Import';
        persist();
        if (!bad.length) importDraft.save({ url: url.value, topic: topic.value, title: title.value, lines: '' });
      }
    } catch (err) {
      toast(errorText(err), 'error');
      if (err.extra && err.extra.field === 'url') url.focus();
    } finally {
      checkButton.disabled = false;
    }
  }

  checkButton.addEventListener('click', () => run(true));
  importButton.addEventListener('click', () => run(false));
  onSubmitShortcut(lines, () => run(true));

  const demoButton =
    ctx.meta && ctx.meta.demo
      ? h('button', {
          class: 'btn small',
          type: 'button',
          text: 'Fill in the demo notes',
          onclick: async () => {
            try {
              const fixture = await api('GET', '/api/dev/fixture');
              url.value = fixture.video_url;
              topic.value = fixture.topic;
              title.value = fixture.title;
              lines.value = fixture.lines.join('\n');
              clear(label).append(msg('info', fixture.label));
              persist();
              run(true);
            } catch (err) {
              toast(errorText(err), 'error');
            }
          },
        })
      : null;

  return h(
    'div',
    {},
    h(
      'div',
      { class: 'panel' },
      h('p', { class: 'muted', text: 'Paste one timestamped line per note, all from the same video. Each line is kept in your own words. Importing the same lines again adds nothing.' }),
      demoButton ? h('div', { class: 'actions' }, demoButton) : null,
      label,
      field('imp-url', 'YouTube link for these lines', url),
      field('imp-lines', 'Lines', lines, { hint: 'One note per line, starting with its time: 07:40 — note, [07:40] note, 7m40s note or 460 - note.' }),
      h('div', { class: 'row-2' }, field('imp-topic', 'Topic', topic, { optional: true }), field('imp-title', 'Tutorial title', title, { optional: true })),
      h('div', { class: 'actions' }, checkButton, importButton),
      shortcutHint(kbd(modKey()), ' + ', kbd('Enter'), ' in the lines box checks them.'),
    ),
    output,
  );
}
