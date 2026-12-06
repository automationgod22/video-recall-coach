// Today: opens straight to the one useful action (review, resume, or "nothing due, next on ...").

import { api } from '../lib/api.js';
import { append, clear, h } from '../lib/dom.js';
import { dayLabel, dueLabel, errorText, msg, plural, toast } from '../lib/ui.js';

function topicSummary(preview) {
  const counts = new Map();
  for (const item of preview) {
    const key = item.topic || item.video_title || 'Untitled';
    counts.set(key, (counts.get(key) || 0) + 1);
  }
  return [...counts.entries()].map(([name, n]) => (n > 1 ? `${name} ×${n}` : name)).join(' · ');
}

export async function renderToday(ctx) {
  const data = await api('GET', '/api/today');
  if (!ctx.alive()) return;
  const root = clear(ctx.root);
  const day = data.local_day;

  async function start(kind) {
    try {
      const res = await api('POST', '/api/sessions', { kind });
      if (res.resumed && res.session.kind !== kind) toast('You have an unfinished review. Finish it first.');
      location.hash = `#/review/${res.session.id}`;
    } catch (err) {
      toast(errorText(err), 'error');
      ctx.rerender();
    }
  }

  root.append(h('p', { class: 'eyebrow', text: `Today · ${dayLabel(day, day)} · ${data.timezone}` }));

  const pa = data.primary_action;
  const hero = h('section', { class: 'panel hero' });
  if (pa.type === 'resume') {
    hero.append(
      h('h1', { text: pa.kind === 'practice' ? 'Practice in progress' : 'Review in progress' }),
      h('p', { class: 'lead', text: `${pa.detail}. Your earlier answers are saved.` }),
      h('a', { class: 'btn primary big', href: `#/review/${pa.session_id}`, text: pa.label }),
    );
  } else if (pa.type === 'review') {
    const topics = topicSummary(data.due_preview);
    append(hero, [
      h('h1', { text: "Today's review" }),
      topics ? h('p', { class: 'lead', text: topics }) : null,
      h('button', { class: 'btn primary big', type: 'button', text: pa.label, onclick: () => start('scheduled') }),
      h('p', { class: 'hint', text: 'Answer each question in your own words first. The solution and the clip appear after you answer.' }),
      data.more_due_after ? h('p', { class: 'hint', text: `${plural(data.more_due_after, 'more question')} ${data.more_due_after === 1 ? 'is' : 'are'} due. ${data.more_due_after === 1 ? 'It comes' : 'They come'} up in the next round.` }) : null,
    ]);
  } else {
    hero.append(h('h1', { text: 'Nothing due today' }));
    if (data.next_review) {
      hero.append(h('p', { class: 'lead', text: `Next review: ${dueLabel(data.next_review.day, day)} · ${plural(data.next_review.count, 'question')}.` }));
    } else if (data.totals.notes === 0) {
      hero.append(
        h('p', { class: 'lead', text: 'Save a technique while you watch a tutorial. Its first question arrives tomorrow.' }),
        h('a', { class: 'btn primary big', href: '#/capture', text: 'Save a note' }),
      );
    } else {
      hero.append(h('p', { class: 'lead', text: 'No questions are scheduled yet. Notes that are waiting for a card are listed below.' }));
    }
  }
  root.append(hero);

  if (data.practice.available) {
    root.append(
      h(
        'section',
        { class: 'panel flat' },
        h('h2', { text: 'Practice now' }),
        h('p', { class: 'muted', text: `Extra questions from ${plural(data.practice.count, 'card')} that ${data.practice.count === 1 ? 'is' : 'are'} not due yet, newest first. Practice never changes your schedule.` }),
        h('button', { class: 'btn', type: 'button', text: 'Practice now', onclick: () => start('practice') }),
      ),
    );
  }

  const a = data.attention;
  const notices = [];
  const retry = async (button) => {
    button.disabled = true;
    try {
      const res = await api('POST', '/api/jobs/retry', {});
      toast(res.retried ? `Retrying ${plural(res.retried, 'note')}.` : 'Nothing to retry.');
    } catch (err) {
      toast(errorText(err), 'error');
    }
    ctx.rerender();
  };
  const retryButton = () => {
    const b = h('button', { class: 'btn small', type: 'button', text: 'Retry now' });
    b.addEventListener('click', () => retry(b));
    return b;
  };
  if (!data.llm.configured && (a.pending_generation || a.failed_generation)) {
    notices.push(
      msg(
        'warn',
        h('p', { text: `Note saved. Card generation pending: ${plural(a.pending_generation + a.failed_generation, 'note')} ${a.pending_generation + a.failed_generation === 1 ? 'is' : 'are'} waiting for a card.` }),
        h('p', { text: data.llm.problem }),
        h('a', { href: '#/settings', text: 'See settings' }),
      ),
    );
  } else {
    if (a.failed_generation) {
      notices.push(
        msg(
          'bad',
          h('p', { text: `${plural(a.failed_generation, 'note')} could not get a card.` }),
          a.generation_problem ? h('p', { text: `Last problem: ${a.generation_problem}` }) : null,
          h('div', { class: 'actions' }, retryButton(), h('a', { href: '#/library?filter=pending', text: 'See the notes' })),
        ),
      );
    }
    if (a.pending_generation) {
      notices.push(
        msg(
          'info',
          h('p', { text: `Note saved. Card generation pending for ${plural(a.pending_generation, 'note')}.` }),
          a.generation_problem ? h('p', { text: `Last problem: ${a.generation_problem}` }) : null,
          h('div', { class: 'actions' }, retryButton(), h('a', { href: '#/library?filter=pending', text: 'See the notes' })),
        ),
      );
    }
  }
  if (a.needs_detail) {
    notices.push(msg('warn', h('p', { text: `${plural(a.needs_detail, 'note')} ${a.needs_detail === 1 ? 'needs' : 'need'} more detail before a question can be written.` }), h('a', { href: '#/library?filter=needs_detail', text: 'Add the detail' })));
  }
  if (a.drafts) {
    notices.push(msg('warn', h('p', { text: `${plural(a.drafts, 'draft')} ${a.drafts === 1 ? 'is' : 'are'} missing a link, a timestamp or text.` }), h('a', { href: '#/library?filter=drafts', text: 'Complete the drafts' })));
  }
  if (a.cards_to_check) {
    notices.push(msg('warn', h('p', { text: `${plural(a.cards_to_check, 'card')} to check: the note changed after the card was written.` }), h('a', { href: '#/library?filter=check', text: 'Check them' })));
  }
  if (notices.length) {
    root.append(h('section', { class: 'panel flat' }, h('h2', { text: 'Needs your attention' }), h('div', { class: 'stack' }, notices)));
    for (const n of notices) n.classList.add('spaced');
  }

  // While cards are being written, refresh quietly so new questions appear without a reload.
  if (data.llm.configured && a.pending_generation > 0) {
    let polls = 0;
    const timer = setInterval(async () => {
      polls += 1;
      if (!ctx.alive() || polls > 20) return clearInterval(timer);
      try {
        const next = await api('GET', '/api/today');
        if (next.attention.pending_generation !== a.pending_generation || next.totals.cards !== data.totals.cards) {
          clearInterval(timer);
          if (ctx.alive()) ctx.rerender();
        }
      } catch {
        clearInterval(timer);
      }
    }, 3000);
    ctx.setCleanup(() => clearInterval(timer));
  }
}
