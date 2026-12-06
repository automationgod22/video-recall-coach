// Library: find a note fast (search + filters) and jump to the exact moment.
// Laid out like an edit list: the timecode column first, then the note.

import { api } from '../lib/api.js';
import { clear, h } from '../lib/dom.js';
import { cueChip, gradeDots, kbd, noteBadge, plural, shortcutHint, typingIn } from '../lib/ui.js';

const FILTERS = [
  ['all', 'All', true],
  ['due', 'Due', true],
  ['needs_detail', 'Needs detail', true],
  ['needs_practice', 'Needs practice', true],
  ['drafts', 'Drafts', false],
  ['pending', 'Waiting for a card', false],
  ['check', 'Note changed', false],
  ['suspended', 'Suspended', false],
];

const EMPTY = {
  all: 'No notes yet. Save one from Capture while you watch a tutorial.',
  due: 'Nothing is due today.',
  needs_detail: 'No note needs more detail.',
  needs_practice: 'No card is waiting for more practice.',
  drafts: 'No drafts.',
  pending: 'No note is waiting for a card.',
  check: 'No card needs checking.',
  suspended: 'No suspended cards.',
};

export async function renderLibrary(ctx, queryString) {
  const params = new URLSearchParams(queryString || '');
  let filter = FILTERS.some(([k]) => k === params.get('filter')) ? params.get('filter') : 'all';
  let q = params.get('q') || '';
  let offset = 0;
  let notes = [];

  const root = clear(ctx.root);
  const search = h('input', { type: 'search', placeholder: 'Search notes, topics, tutorial titles and questions', value: q, 'aria-label': 'Search the library', autocomplete: 'off' });
  const chips = h('div', { class: 'chips', role: 'group', 'aria-label': 'Filter notes' });
  const status = h('p', { class: 'hint', 'aria-live': 'polite' });
  const list = h('div', { class: 'note-list' });
  const more = h('div', { class: 'actions' });
  root.append(
    h('p', { class: 'eyebrow', text: 'Library' }),
    h('h1', { text: 'Your notes' }),
    search,
    shortcutHint(kbd('/'), ' jumps to search.'),
    chips,
    status,
    list,
    more,
  );

  function syncHash() {
    const p = new URLSearchParams();
    if (filter !== 'all') p.set('filter', filter);
    if (q) p.set('q', q);
    const hash = `#/library${p.toString() ? `?${p}` : ''}`;
    if (location.hash !== hash) history.replaceState(null, '', hash);
  }

  function renderChips(counts) {
    clear(chips);
    for (const [key, label, always] of FILTERS) {
      const count = counts[key] || 0;
      if (!always && !count && key !== filter) continue;
      chips.append(
        h(
          'button',
          {
            class: 'chip',
            type: 'button',
            'aria-pressed': key === filter ? 'true' : 'false',
            onclick: () => {
              filter = key;
              offset = 0;
              syncHash();
              load();
            },
          },
          label,
          h('span', { class: 'count', text: String(count) }),
        ),
      );
    }
  }

  function row(note, today) {
    const meta = [noteBadge(note, today)];
    if (note.display_topic) meta.push(h('span', { text: note.display_topic }));
    if (note.video_title) meta.push(h('span', { text: note.video_title }));
    else if (note.video_id) meta.push(h('span', { class: 'mono', text: note.video_id }));
    if (note.card && note.card.recent_grades.length) {
      meta.push(gradeDots(note.card.recent_grades));
      if (note.card.recent_misses >= 2) meta.push(h('span', { text: `missed ${note.card.recent_misses} of last ${note.card.recent_grades.length}` }));
    }
    return h(
      'article',
      { class: 'note-row' },
      h('div', { class: 'tc-col' }, note.watch_url ? cueChip(note.watch_url, note.timestamp_label, { compact: true }) : h('span', { class: 'cue-missing', text: note.video_id ? 'no time' : 'no link' })),
      h(
        'div',
        {},
        h('a', { class: 'row-text', href: `#/note/${note.id}`, text: note.text || '(no text yet)' }),
        note.card && note.card.question && filter !== 'drafts' ? h('div', { class: 'hint', text: `Q: ${note.card.question}` }) : null,
        h('div', { class: 'row-meta' }, meta),
      ),
    );
  }

  let loadSeq = 0;
  async function load(append = false) {
    const mine = ++loadSeq;
    const p = new URLSearchParams({ filter, limit: '50', offset: String(offset) });
    if (q) p.set('q', q);
    const data = await api('GET', `/api/notes?${p}`);
    if (!ctx.alive() || mine !== loadSeq) return;
    renderChips(data.counts);
    notes = append ? notes.concat(data.notes) : data.notes;
    clear(list);
    if (!notes.length) {
      list.append(h('p', { class: 'empty', text: q ? `No notes match “${q}”.` : EMPTY[filter] }));
    } else {
      for (const note of notes) list.append(row(note, data.today));
    }
    status.textContent = q || filter !== 'all' ? `${plural(data.total, 'note')} found.` : '';
    clear(more);
    if (notes.length < data.total) {
      more.append(
        h('button', {
          class: 'btn',
          type: 'button',
          text: `Show more (${data.total - notes.length} left)`,
          onclick: () => {
            offset = notes.length;
            load(true);
          },
        }),
      );
    }
  }

  let timer = null;
  search.addEventListener('input', () => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      q = search.value.trim();
      offset = 0;
      syncHash();
      load();
    }, 250);
  });

  const onKey = (e) => {
    if (e.key === '/' && !typingIn(e.target) && !e.ctrlKey && !e.metaKey) {
      e.preventDefault();
      search.focus();
    }
  };
  document.addEventListener('keydown', onKey);
  ctx.setCleanup(() => {
    document.removeEventListener('keydown', onKey);
    clearTimeout(timer);
  });

  await load();
}
