// The page shell: hash routing between Today, Capture, Library, a note, a review and
// Settings, plus the global keyboard shortcuts.

import { api } from './lib/api.js';
import { clear, h } from './lib/dom.js';
import { errorText, typingIn } from './lib/ui.js';
import { renderToday } from './views/today.js';
import { renderCapture } from './views/capture.js';
import { renderLibrary } from './views/library.js';
import { renderNote } from './views/note.js';
import { renderReview, renderReviewEntry } from './views/review.js';
import { renderSettings } from './views/settings.js';
import { renderDemoBar } from './views/demo-bar.js';

const view = document.getElementById('view');
const state = { meta: null };
let seq = 0;
let cleanup = null;

const ROUTES = [
  { re: /^#\/today$/, tab: 'today', render: renderToday, title: 'Today' },
  { re: /^#\/capture$/, tab: 'capture', render: renderCapture, title: 'Capture' },
  { re: /^#\/library(?:\?(.*))?$/, tab: 'library', render: renderLibrary, title: 'Library' },
  { re: /^#\/note\/(\d+)$/, tab: 'library', render: renderNote, title: 'Note' },
  { re: /^#\/review\/(\d+)$/, tab: 'today', render: renderReview, title: 'Review' },
  { re: /^#\/review$/, tab: 'today', render: renderReviewEntry, title: 'Review' },
  { re: /^#\/settings$/, tab: 'settings', render: renderSettings, title: 'Settings' },
];

async function loadMeta() {
  try {
    state.meta = await api('GET', '/api/meta');
  } catch {
    // Keep what we had; the screens show their own errors.
  }
  renderDemoBar(state.meta, {
    onChange: async () => {
      await loadMeta();
      route();
    },
  });
  return state.meta;
}

async function route() {
  const hash = location.hash || '#/today';
  let match = null;
  let def = null;
  for (const r of ROUTES) {
    const m = r.re.exec(hash);
    if (m) {
      match = m;
      def = r;
      break;
    }
  }
  if (!def) {
    location.replace('#/today');
    return;
  }
  if (cleanup) {
    try {
      cleanup();
    } catch {
      // A broken cleanup must not block navigation.
    }
    cleanup = null;
  }
  const mySeq = ++seq;
  for (const a of document.querySelectorAll('[data-tab]')) {
    const active = a.dataset.tab === def.tab;
    a.classList.toggle('active', active);
    if (active) a.setAttribute('aria-current', 'page');
    else a.removeAttribute('aria-current');
  }
  document.title = `${def.title} · Video Recall Coach`;
  const ctx = {
    root: view,
    get meta() {
      return state.meta;
    },
    alive: () => mySeq === seq,
    setCleanup(fn) {
      if (mySeq === seq) cleanup = fn;
      else fn();
    },
    reloadMeta: loadMeta,
    rerender: () => route(),
  };
  window.scrollTo(0, 0);
  try {
    await def.render(ctx, ...match.slice(1));
  } catch (err) {
    if (!ctx.alive()) return;
    clear(view).append(
      h('h1', { text: 'This screen could not load' }),
      h('p', { class: 'msg bad', text: errorText(err) }),
      h('div', { class: 'actions' }, h('button', { class: 'btn', type: 'button', onclick: () => route(), text: 'Try again' })),
    );
  }
}

document.addEventListener('keydown', (e) => {
  if (e.defaultPrevented || e.ctrlKey || e.metaKey || e.altKey || typingIn(e.target)) return;
  const key = e.key.toLowerCase();
  const target = { t: '#/today', c: '#/capture', l: '#/library' }[key];
  if (target) {
    e.preventDefault();
    location.hash = target;
  }
});

window.addEventListener('hashchange', route);
await loadMeta();
route();
