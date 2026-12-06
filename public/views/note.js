// One note: the source moment, its card, why it is due, and every past answer.
// Edit, suspend, regenerate or write the card by hand from here.

import { api } from '../lib/api.js';
import { clear, h } from '../lib/dom.js';
import {
  GRADE_LABELS,
  cueChip,
  dayLabel,
  draftStore,
  dueLabel,
  errorText,
  field,
  gradeBadge,
  msg,
  plural,
  safeHref,
  spinner,
  toast,
} from '../lib/ui.js';

const SOURCE_LABEL = { web: 'saved in the app', import: 'imported from pasted lines', telegram: 'sent from Telegram' };

function originText(card) {
  let text;
  if (card.origin === 'learner') text = 'Written by you.';
  else if (card.origin === 'demo-adapter') text = 'Written by the demo adapter (a fixed stand-in used for testing, not a real model).';
  else text = `Written by ${card.origin.replace(/^model:/, '')}.`;
  if (card.human_edited && card.origin !== 'learner') text += ' Edited by you.';
  return text;
}

function isTemplate(card) {
  return card.origin === 'demo-adapter' && /^Your saved technique begins:/.test(card.question || '');
}

export async function renderNote(ctx, idText) {
  const id = Number(idText);
  let detail = await api('GET', `/api/notes/${id}`);
  if (!ctx.alive()) return;
  let editingNote = !detail.note.is_complete;
  let cardForm = null; // 'edit' | 'create' | null
  let pollTimer = null;
  let polls = 0;
  ctx.setCleanup(() => clearTimeout(pollTimer));

  const noteDraft = draftStore(`note.${id}`);
  const cardDraft = draftStore(`card.${id}`);

  async function act(run, okText) {
    try {
      const res = await run();
      if (res && res.note) detail = res;
      if (okText) toast(typeof okText === 'function' ? okText(res) : okText);
    } catch (err) {
      toast(errorText(err), 'error');
    }
    if (ctx.alive()) render();
  }

  function schedulePoll() {
    clearTimeout(pollTimer);
    const note = detail.note;
    const llm = ctx.meta && ctx.meta.llm;
    const waiting = note.state === 'pending' && note.job && (note.job.status === 'running' || (note.job.status === 'queued' && !note.job.last_error));
    if (!waiting || !llm || !llm.configured || polls > 40) return;
    pollTimer = setTimeout(async () => {
      polls += 1;
      try {
        const next = await api('GET', `/api/notes/${id}`);
        if (!ctx.alive()) return;
        const changed = next.note.state !== detail.note.state || (next.note.job && detail.note.job && next.note.job.status !== detail.note.job.status) || Boolean(next.card) !== Boolean(detail.card);
        detail = next;
        if (changed) render();
        else schedulePoll();
      } catch {
        // Stop polling quietly; the page still works.
      }
    }, 2500);
  }

  function render() {
    const { note, card, history, today } = detail;
    const root = clear(ctx.root);
    root.append(
      h('p', { class: 'eyebrow' }, h('a', { href: '#/library', text: 'Library' }), ` · Note at ${note.timestamp_label || 'no time yet'}`),
      notePanel(note),
    );
    if (editingNote) root.append(noteEditor(note));
    root.append(...statePanels(note));
    if (card) root.append(cardPanel(card, note, today));
    if (cardForm) root.append(cardEditor(card));
    if (card) root.append(historyPanel(history, today));
    schedulePoll();
  }

  // ---- The note itself ------------------------------------------------------------------------

  function notePanel(note) {
    const meta = [];
    if (note.display_topic) meta.push(h('span', { class: 'badge', text: note.display_topic }));
    if (note.video_title) meta.push(h('span', { text: note.video_title }));
    else if (note.video_id) meta.push(h('span', { class: 'mono', text: note.video_id }));
    meta.push(h('span', { text: `Captured ${dayLabel(note.created_local_day, detail.today)}, ${SOURCE_LABEL[note.capture_source] || note.capture_source}` }));
    const original = note.original_url ? safeHref(note.original_url) : null;
    return h(
      'section',
      { class: 'panel' },
      h('p', { class: 'note-quote', text: note.text || '(no text yet)' }),
      h('div', { class: 'meta-line' }, meta),
      h(
        'div',
        { class: 'actions' },
        note.watch_url ? cueChip(note.watch_url, note.timestamp_label) : null,
        editingNote ? null : h('button', { class: 'btn', type: 'button', text: 'Edit note', onclick: () => ((editingNote = true), render()) }),
        h('button', { class: 'btn quiet danger', type: 'button', text: 'Delete', onclick: () => remove(note) }),
      ),
      original
        ? h('p', { class: 'hint' }, 'Saved link: ', h('a', { href: original, target: '_blank', rel: 'noopener noreferrer', text: note.original_url }))
        : note.original_url
          ? h('p', { class: 'hint', text: `Saved link (not a YouTube video): ${note.original_url}` })
          : null,
    );
  }

  async function remove(note) {
    const extra = detail.card ? ', its question and its review history' : '';
    if (!window.confirm(`Delete this note${extra}? This cannot be undone.`)) return;
    try {
      await api('DELETE', `/api/notes/${note.id}`);
      noteDraft.clear();
      cardDraft.clear();
      toast('Note deleted.');
      location.hash = '#/library';
    } catch (err) {
      toast(errorText(err), 'error');
    }
  }

  function noteEditor(note) {
    const stored = noteDraft.load();
    const start = stored || {
      url: note.original_url || (note.video_id ? `https://www.youtube.com/watch?v=${note.video_id}` : ''),
      timestamp: note.timestamp_label,
      text: note.text,
      topic: note.topic || '',
      title: note.video_title || '',
    };
    const url = h('input', { type: 'url', inputmode: 'url', autocomplete: 'off', spellcheck: 'false', value: start.url });
    const ts = h('input', { type: 'text', class: 'mono', autocomplete: 'off', placeholder: '07:40', value: start.timestamp });
    const text = h('textarea', { rows: 5, value: start.text });
    const topic = h('input', { type: 'text', list: 'topic-list', autocomplete: 'off', value: start.topic });
    const title = h('input', { type: 'text', autocomplete: 'off', value: start.title });
    const save = () => noteDraft.save({ url: url.value, timestamp: ts.value, text: text.value, topic: topic.value, title: title.value });
    for (const el of [url, ts, text, topic, title]) el.addEventListener('input', save);
    const submit = async (e) => {
      e.preventDefault();
      await act(
        () => api('PATCH', `/api/notes/${id}`, { url: url.value, timestamp: ts.value, text: text.value, topic: topic.value, title: title.value }),
        (res) => {
          noteDraft.clear();
          editingNote = !res.note.is_complete;
          if (res.update.card_flagged) return 'Note saved. Its question is marked for checking; your review history is kept.';
          if (res.update.queued) return 'Note saved. Card generation pending.';
          return 'Note saved.';
        },
      );
    };
    return h(
      'form',
      { class: 'panel', onsubmit: submit },
      h('h2', { text: note.is_complete ? 'Edit note' : 'Complete this note' }),
      stored ? msg('info', 'Your unsaved changes were restored.') : null,
      field('edit-url', 'YouTube link', url),
      h('div', { class: 'row-ts' }, field('edit-ts', 'Timestamp', ts, { hint: '460, 07:40 or 1:07:40' }), field('edit-text', 'Note', text)),
      h('div', { class: 'row-2' }, field('edit-topic', 'Topic', topic, { optional: true }), field('edit-title', 'Tutorial title', title, { optional: true })),
      detail.card ? h('p', { class: 'hint', text: 'Changing the wording or the time marks the question for checking. Review history and schedule stay as they are.' }) : null,
      h(
        'div',
        { class: 'actions' },
        h('button', { class: 'btn primary', type: 'submit', text: 'Save note' }),
        note.is_complete
          ? h('button', {
              class: 'btn quiet',
              type: 'button',
              text: 'Cancel',
              onclick: () => {
                noteDraft.clear();
                editingNote = false;
                render();
              },
            })
          : null,
      ),
    );
  }

  // ---- Where the note stands --------------------------------------------------------------

  function retryButton(label = 'Retry now') {
    return h('button', {
      class: 'btn small',
      type: 'button',
      text: label,
      onclick: () => act(() => api('POST', `/api/notes/${id}/generate`, {}), (res) => (res.card ? 'Question written.' : 'Card generation pending.')),
    });
  }

  function writeItButton() {
    return h('button', { class: 'btn small', type: 'button', text: 'Write the question yourself', onclick: () => ((cardForm = 'create'), render()) });
  }

  function statePanels(note) {
    const llm = ctx.meta && ctx.meta.llm;
    const job = note.job;
    switch (note.state) {
      case 'draft':
        return [msg('warn', h('p', { text: `Draft. Still missing: ${note.missing.join(', ')}.` }), h('p', { text: 'Only notes with a YouTube link, a timestamp and text get a question.' }))];
      case 'needs_detail':
        return [
          msg(
            'warn',
            h('p', { text: 'Needs detail: no question can be written from this note yet.' }),
            h('p', { text: note.detail_suggestion || '' }),
            h('div', { class: 'actions' }, h('button', { class: 'btn small', type: 'button', text: 'Edit the note', onclick: () => ((editingNote = true), render()) }), writeItButton()),
          ),
        ];
      case 'failed':
        return [
          msg(
            'bad',
            h('p', { text: `Card generation failed after ${plural(job ? job.attempts : 0, 'attempt')}.` }),
            job && job.last_error ? h('p', { text: job.last_error }) : null,
            h('div', { class: 'actions' }, retryButton(), writeItButton()),
          ),
        ];
      case 'pending': {
        if (llm && !llm.configured) {
          return [msg('warn', h('p', { text: 'Note saved. Card generation pending.' }), h('p', { text: llm.problem }), h('div', { class: 'actions' }, writeItButton()))];
        }
        if (job && job.last_error) {
          return [
            msg(
              'warn',
              h('p', { text: `Note saved. Card generation pending: attempt ${job.attempts} of ${job.max_attempts} did not work.` }),
              h('p', { text: job.last_error }),
              h('p', { class: 'hint', text: 'The app tries again by itself with growing pauses.' }),
              h('div', { class: 'actions' }, retryButton(), writeItButton()),
            ),
          ];
        }
        return [msg('info', h('p', { class: 'checking' }, spinner(), 'Note saved. Writing its question…'), h('div', { class: 'actions' }, writeItButton()))];
      }
      default:
        return [];
    }
  }

  // ---- The card -----------------------------------------------------------------------------------

  function whyDue(card, today) {
    const rows = [];
    if (card.status === 'suspended') {
      rows.push(['Status', 'Suspended. It is not asked until you resume it.']);
    } else if (card.is_due) {
      rows.push(['Next review', card.due_day < today ? `Overdue since ${dayLabel(card.due_day, today)}` : 'Due today']);
    } else {
      rows.push(['Next review', dueLabel(card.due_day, today)]);
    }
    if (card.last_grade) {
      rows.push(['Last answer', `${GRADE_LABELS[card.last_grade]} on ${dayLabel(card.last_review_day, today)}, graded by ${card.last_graded_by === 'model' ? 'the model' : 'you'}`]);
    } else {
      rows.push(['Last answer', 'Not reviewed yet. A new question comes up the day after its note was saved.']);
    }
    rows.push(['Interval', plural(card.interval_days, 'day')]);
    rows.push(['Correct in a row', `${card.level} (intervals grow 3, 7, 14, 30 days)`]);
    rows.push(['If you answer', `Correct: next in ${plural(card.next_interval_if_correct, 'day')}. Partial or Needs practice: back tomorrow.`]);
    return h('dl', { class: 'facts' }, rows.map(([k, v]) => [h('dt', { text: k }), h('dd', { text: v })]));
  }

  function cardPanel(card, note, today) {
    const flags = [];
    if (card.needs_review) {
      flags.push(
        msg(
          'warn',
          h('p', { text: card.needs_review_reason || 'Your note changed after this question was written.' }),
          h(
            'div',
            { class: 'actions' },
            h('button', { class: 'btn small', type: 'button', text: 'Keep the question as it is', onclick: () => act(() => api('POST', `/api/cards/${card.id}/accept`, {}), 'Question kept.') }),
            regenerateButton(card, 'Write a new question'),
            h('button', { class: 'btn small', type: 'button', text: 'Edit the question', onclick: () => ((cardForm = 'edit'), render()) }),
          ),
        ),
      );
    }
    if (isTemplate(card)) flags.push(msg('info', 'This is a template question from the demo adapter. It only repeats your note. Edit it to make it a real practical question.'));
    if (card.status === 'suspended') flags.push(msg('info', 'Suspended: this question is not asked until you resume it.'));

    return h(
      'section',
      { class: 'panel' },
      h('p', { class: 'section-title', text: 'Question' }),
      flags,
      h('p', { class: 'question-text', text: card.question }),
      h('p', { class: 'section-title', text: 'Reference answer' }),
      h('p', { text: card.reference_answer }),
      h('p', { class: 'section-title', text: 'Essential points' }),
      h(
        'ul',
        { class: 'points' },
        card.essential_points.map((p) =>
          h('li', {}, h('div', { class: 'point-text', text: p.point }), p.source_quote ? h('div', { class: 'source', text: `From your note: “${p.source_quote}”` }) : null),
        ),
      ),
      card.optional_points.length ? [h('p', { class: 'section-title', text: 'Also good to know' }), h('ul', {}, card.optional_points.map((p) => h('li', { text: p })))] : null,
      card.explanation ? [h('p', { class: 'section-title', text: 'Why' }), h('p', { text: card.explanation })] : null,
      h('p', { class: 'hint', text: [card.skill ? `Skill: ${card.skill}.` : '', originText(card)].filter(Boolean).join(' ') }),
      h('p', { class: 'section-title', text: 'Schedule' }),
      whyDue(card, today),
      h(
        'div',
        { class: 'actions' },
        card.status === 'active'
          ? h('button', {
              class: 'btn',
              type: 'button',
              text: 'Practice this question',
              onclick: async () => {
                try {
                  const res = await api('POST', '/api/sessions', { kind: 'practice', card_id: card.id });
                  if (res.resumed) toast('You have an unfinished review. Finish it first.');
                  location.hash = `#/review/${res.session.id}`;
                } catch (err) {
                  toast(errorText(err), 'error');
                }
              },
            })
          : null,
        h('button', { class: 'btn', type: 'button', text: 'Edit question', onclick: () => ((cardForm = 'edit'), render()) }),
        regenerateButton(card, 'Regenerate', 'btn'),
        card.status === 'active'
          ? h('button', { class: 'btn quiet', type: 'button', text: 'Suspend', onclick: () => act(() => api('POST', `/api/cards/${card.id}/suspend`, {}), 'Suspended. It will not be asked.') })
          : h('button', { class: 'btn', type: 'button', text: 'Resume', onclick: () => act(() => api('POST', `/api/cards/${card.id}/resume`, {}), 'Resumed.') }),
      ),
      h('p', { class: 'hint', text: 'Practice never changes the schedule.' }),
    );
  }

  function regenerateButton(card, label, cls = 'btn small') {
    return h('button', {
      class: cls,
      type: 'button',
      text: label,
      onclick: () => {
        if (card.human_edited && !window.confirm('Replace your edited question with a new one from the model? Your review history and schedule stay.')) return;
        act(() => api('POST', `/api/notes/${id}/generate`, {}), (res) => (res.note.job && res.note.job.status === 'queued' ? 'Regenerating. This page updates when it is done.' : 'Done.'));
      },
    });
  }

  function cardEditor(card) {
    const mode = cardForm;
    const stored = cardDraft.load();
    const start = stored || {
      question: card && mode === 'edit' ? card.question : '',
      reference_answer: card && mode === 'edit' ? card.reference_answer : '',
      essential: card && mode === 'edit' ? card.essential_points.map((p) => p.point).join('\n') : '',
      optional: card && mode === 'edit' ? card.optional_points.join('\n') : '',
      explanation: card && mode === 'edit' ? card.explanation : '',
      topic: card && mode === 'edit' ? card.topic || '' : detail.note.topic || '',
      skill: card && mode === 'edit' ? card.skill || '' : '',
    };
    const question = h('textarea', { rows: 3, value: start.question, placeholder: 'A real situation where you would need this technique' });
    const reference = h('textarea', { rows: 3, value: start.reference_answer, placeholder: 'A short complete answer' });
    const essential = h('textarea', { rows: 3, value: start.essential, placeholder: 'One point per line' });
    const optional = h('textarea', { rows: 2, value: start.optional, placeholder: 'One point per line' });
    const explanation = h('textarea', { rows: 2, value: start.explanation });
    const topic = h('input', { type: 'text', list: 'topic-list', value: start.topic });
    const skill = h('input', { type: 'text', value: start.skill });
    const save = () =>
      cardDraft.save({ question: question.value, reference_answer: reference.value, essential: essential.value, optional: optional.value, explanation: explanation.value, topic: topic.value, skill: skill.value });
    for (const el of [question, reference, essential, optional, explanation, topic, skill]) el.addEventListener('input', save);
    const lines = (t) => t.split('\n').map((s) => s.trim()).filter(Boolean);
    const submit = async (e) => {
      e.preventDefault();
      const body = {
        question: question.value,
        reference_answer: reference.value,
        essential_points: lines(essential.value),
        optional_points: lines(optional.value),
        explanation: explanation.value,
        topic: topic.value,
        skill: skill.value,
      };
      await act(
        () => (mode === 'edit' ? api('PATCH', `/api/cards/${card.id}`, body) : api('POST', `/api/notes/${id}/card`, body)),
        () => {
          cardDraft.clear();
          cardForm = null;
          return mode === 'edit' ? 'Question saved. Background jobs will not overwrite your edit.' : 'Question saved. It joins your reviews from tomorrow.';
        },
      );
    };
    return h(
      'form',
      { class: 'panel', onsubmit: submit },
      h('h2', { text: mode === 'edit' ? 'Edit the question' : 'Write the question yourself' }),
      stored ? msg('info', 'Your unsaved changes were restored.') : null,
      field('card-q', 'Question', question),
      field('card-ref', 'Reference answer', reference),
      field('card-ess', 'Essential points', essential, { hint: 'What an answer must contain to count as correct. One per line.' }),
      field('card-opt', 'Also good to know', optional, { optional: true }),
      field('card-why', 'Why', explanation, { optional: true }),
      h('div', { class: 'row-2' }, field('card-topic', 'Topic', topic, { optional: true }), field('card-skill', 'Skill', skill, { optional: true })),
      h(
        'div',
        { class: 'actions' },
        h('button', { class: 'btn primary', type: 'submit', text: 'Save question' }),
        h('button', {
          class: 'btn quiet',
          type: 'button',
          text: 'Cancel',
          onclick: () => {
            cardDraft.clear();
            cardForm = null;
            render();
          },
        }),
      ),
    );
  }

  // ---- History ----------------------------------------------------------------------------------

  function historyPanel(history, today) {
    if (!history.length) {
      return h('section', { class: 'panel flat' }, h('p', { class: 'section-title', text: 'Answers' }), h('p', { class: 'muted', text: 'No answers yet.' }));
    }
    const recent = history.slice(0, 5);
    const misses = recent.filter((a) => a.final_grade !== 'correct').length;
    return h(
      'section',
      { class: 'panel flat' },
      h('p', { class: 'section-title', text: 'Answers' }),
      misses >= 2 ? msg('warn', `Missed ${misses} of the last ${recent.length} answers. Rewatch the clip and try it once in a real project.`) : null,
      h(
        'ul',
        { class: 'history' },
        history.map((a) =>
          h(
            'li',
            {},
            h(
              'div',
              { class: 'meta-line' },
              gradeBadge(a.final_grade),
              h('span', { text: dayLabel(a.review_day, today) }),
              h('span', { text: a.kind === 'practice' ? 'practice' : 'review' }),
              h('span', { text: a.graded_by === 'model' ? 'graded by the model' : 'graded by you' }),
              h('span', { text: a.schedule_applied ? `due ${dayLabel(a.prev_due_day, today)} → ${dayLabel(a.new_due_day, today)}` : 'schedule unchanged' }),
            ),
            h('p', { class: 'answer', text: a.dont_know ? '“I don’t know”' : a.answer_text }),
            a.missed_points.length ? h('p', { class: 'hint', text: `Missed: ${a.missed_points.join(' · ')}` }) : null,
          ),
        ),
      ),
    );
  }

  render();
}
