// A review session: one question at a time. The answer, the source note and the clip stay
// hidden until an answer (or "I don't know") is submitted. Progress lives on the server,
// so the tab can be closed after any question and the session resumed on another device.

import { api } from '../lib/api.js';
import { clear, h } from '../lib/dom.js';
import { GRADE_LABELS, cueChip, draftStore, dueLabel, errorText, kbd, modKey, msg, newRequestId, onSubmitShortcut, plural, shortcutHint, spinner, toast, typingIn } from '../lib/ui.js';

export async function renderReviewEntry(ctx) {
  const res = await api('GET', '/api/sessions/active');
  if (!ctx.alive()) return;
  if (res.session) {
    location.replace(`#/review/${res.session.id}`);
    return;
  }
  clear(ctx.root).append(
    h('p', { class: 'eyebrow', text: 'Review' }),
    h('h1', { text: 'No review in progress' }),
    h('p', { class: 'lead', text: 'Start one from Today.' }),
    h('a', { class: 'btn primary', href: '#/today', text: 'Go to Today' }),
  );
}

export async function renderReview(ctx, idText) {
  const sessionId = Number(idText);
  let session = await api('GET', `/api/sessions/${sessionId}`);
  if (!ctx.alive()) return;
  let viewing = null; // id of the item whose answer is shown; null = the current question
  const selfGradeChosen = new Set();
  let pollTimer = null;
  let polls = 0;
  let nextAction = null;

  const onKey = (e) => {
    if (e.ctrlKey || e.metaKey || e.altKey || typingIn(e.target)) return;
    if (e.key.toLowerCase() === 'n' && nextAction) {
      e.preventDefault();
      nextAction();
    }
  };
  document.addEventListener('keydown', onKey);
  ctx.setCleanup(() => {
    document.removeEventListener('keydown', onKey);
    clearTimeout(pollTimer);
  });

  const itemById = (id) => session.items.find((i) => i.id === id) || null;

  async function refresh() {
    try {
      session = await api('GET', `/api/sessions/${sessionId}`);
    } catch (err) {
      toast(errorText(err), 'error');
    }
    if (ctx.alive()) render();
  }

  function render() {
    clearTimeout(pollTimer);
    nextAction = null;
    const root = clear(ctx.root);
    let item = viewing !== null ? itemById(viewing) : null;
    if (item && item.state === 'unanswered') {
      viewing = null;
      item = null;
    }
    if (!item && session.status === 'active') {
      const current = itemById(session.current_item_id);
      if (current && current.state !== 'unanswered') {
        viewing = current.id;
        item = current;
      } else {
        item = current;
      }
    }
    root.append(header(item));
    if (!item) {
      root.append(session.status === 'completed' ? summaryView() : endedView());
      return;
    }
    if (item.state === 'unanswered') root.append(questionView(item));
    else if (item.state === 'finalized') root.append(feedbackView(item));
    else if (item.state === 'grading' && !selfGradeChosen.has(item.id)) root.append(gradingView(item));
    else root.append(selfGradeView(item));
  }

  // ---- Header and progress ------------------------------------------------------------------

  function header(item) {
    const label = session.kind === 'practice' ? 'Practice · does not change your schedule' : 'Review';
    const position = item ? ` · Question ${item.position + 1} of ${session.total}` : ` · ${plural(session.total, 'question')}`;
    const bar = h('div', { class: 'progress', role: 'list', 'aria-label': 'Progress' });
    for (const it of session.items) {
      let cls = '';
      let text = `Question ${it.position + 1}: not answered yet`;
      if (it.state === 'finalized') {
        cls = it.attempt.final_grade;
        text = `Question ${it.position + 1}: ${GRADE_LABELS[it.attempt.final_grade]}. Show the answer again.`;
      } else if (it.state !== 'unanswered') {
        cls = 'waiting';
        text = `Question ${it.position + 1}: waiting for a grade`;
      } else if (it.id === session.current_item_id) {
        cls = 'current';
        text = `Question ${it.position + 1}: current`;
      }
      bar.append(
        h('button', {
          type: 'button',
          class: cls,
          role: 'listitem',
          'aria-label': text,
          title: text,
          disabled: it.state !== 'finalized',
          onclick: () => {
            viewing = it.id;
            render();
          },
        }),
      );
    }
    const end =
      session.status === 'active'
        ? h('button', {
            class: 'btn quiet small',
            type: 'button',
            text: session.kind === 'practice' ? 'End practice' : 'End review',
            onclick: async () => {
              if (!window.confirm('End this session now? Finished answers are kept. Questions you have not finished stay due.')) return;
              try {
                await api('POST', `/api/sessions/${sessionId}/abandon`, {});
                toast('Session ended.');
                location.hash = '#/today';
              } catch (err) {
                toast(errorText(err), 'error');
              }
            },
          })
        : null;
    return h('div', {}, h('div', { class: 'meta-line' }, h('span', { class: 'eyebrow', text: label + position }), end), bar);
  }

  // ---- 1. The question ---------------------------------------------------------------------------

  function questionView(item) {
    const store = draftStore(`answer.${sessionId}.${item.id}`);
    const saved = store.load() || {};
    const submissionId = saved.submission_id || newRequestId();
    const answer = h('textarea', { id: 'answer', rows: 5, placeholder: 'Answer in your own words: English, Hindi or Hinglish.', value: saved.text || '' });
    answer.addEventListener('input', () => store.save({ text: answer.value, submission_id: submissionId }));
    const checkButton = h('button', { class: 'btn primary big', type: 'button', text: 'Check answer' });
    const dontKnowButton = h('button', { class: 'btn', type: 'button', text: 'I don’t know' });

    async function submit(dontKnow) {
      if (!dontKnow && !answer.value.trim()) {
        toast('Write an answer first, or choose “I don’t know”.', 'error');
        answer.focus();
        return;
      }
      store.save({ text: answer.value, submission_id: submissionId });
      checkButton.disabled = true;
      dontKnowButton.disabled = true;
      checkButton.textContent = dontKnow ? 'Opening the answer…' : 'Checking…';
      try {
        const res = await api('POST', `/api/sessions/${sessionId}/items/${item.id}/answer`, {
          answer_text: dontKnow ? '' : answer.value,
          dont_know: dontKnow,
          submission_id: submissionId,
        });
        store.clear();
        session = res.session;
        viewing = item.id;
        polls = 0;
        render();
      } catch (err) {
        toast(errorText(err), 'error');
        checkButton.disabled = false;
        dontKnowButton.disabled = false;
        checkButton.textContent = 'Check answer';
      }
    }
    checkButton.addEventListener('click', () => submit(false));
    dontKnowButton.addEventListener('click', () => submit(true));
    onSubmitShortcut(answer, () => submit(false));
    setTimeout(() => ctx.alive() && answer.focus(), 0);

    return h(
      'section',
      { class: 'panel' },
      item.card.topic ? h('p', { class: 'section-title', text: item.card.topic }) : null,
      h('h1', { class: 'question-text', text: item.card.question }),
      item.card.template ? msg('info', 'Template question from the demo adapter. Edit it in the Library to make it a real practical question.') : null,
      h('label', { class: 'label', for: 'answer', text: 'Your answer' }),
      answer,
      h('div', { class: 'actions' }, checkButton, dontKnowButton),
      shortcutHint(kbd(modKey()), ' + ', kbd('Enter'), ' checks your answer. Enter alone starts a new line.'),
    );
  }

  // ---- 2a. Waiting for the automatic check -------------------------------------------------------

  function gradingView(item) {
    const a = item.attempt;
    pollTimer = setTimeout(() => {
      polls += 1;
      if (polls > 200) return;
      refresh();
    }, 1500);
    return h(
      'section',
      { class: 'panel' },
      h('h1', { class: 'question-text', text: item.card.question }),
      h('p', { class: 'section-title', text: 'Your answer' }),
      h('p', { class: 'your-answer', text: a.answer_text }),
      h('p', { class: 'checking' }, spinner(), 'Checking your answer against the points from your note…'),
      h('div', { class: 'actions' }, h('button', { class: 'btn quiet', type: 'button', text: 'Grade it myself instead', onclick: () => (selfGradeChosen.add(item.id), render()) })),
    );
  }

  // ---- 2b. Self-grading ---------------------------------------------------------------------------

  function selfGradeView(item) {
    const a = item.attempt;
    let reason;
    if (a.grading_status === 'ambiguous') reason = 'The automatic check was not sure about this answer, so you decide.';
    else if (a.grading_status === 'pending') reason = 'Grade it yourself. A late automatic result will not change your choice.';
    else reason = `Automatic checking is not available right now. ${a.grading_note || ''}`.trim();

    const boxes = a.points.map((p) => {
      const box = h('input', { type: 'checkbox', value: String(p.index) });
      return { p, box, label: h('label', { class: 'check' }, box, h('span', {}, h('span', { class: 'point-text', text: p.point }), p.source_quote ? h('span', { class: 'source', text: ` · from your note: “${p.source_quote}”` }) : null)) };
    });
    const buttons = {};
    const suggestion = h('p', { class: 'hint' });
    function suggest() {
      const ticked = boxes.filter((b) => b.box.checked).length;
      const grade = ticked === boxes.length && boxes.length ? 'correct' : ticked === 0 ? 'needs_practice' : 'partial';
      for (const [g, b] of Object.entries(buttons)) b.classList.toggle('suggested', g === grade);
      suggestion.textContent = `From your ticks: ${GRADE_LABELS[grade]}. You choose the final grade.`;
    }
    async function choose(grade) {
      for (const b of Object.values(buttons)) b.disabled = true;
      try {
        const covered = boxes.filter((b) => b.box.checked).map((b) => b.p.index);
        const res = await api('POST', `/api/attempts/${a.id}/self-grade`, { grade, covered_points: covered });
        session = res.session;
        if (!res.changed) toast('This answer already had a grade. Nothing changed.');
      } catch (err) {
        toast(errorText(err), 'error');
      }
      if (ctx.alive()) render();
    }
    for (const g of ['correct', 'partial', 'needs_practice']) {
      buttons[g] = h('button', { class: `btn ${g}`, type: 'button', text: GRADE_LABELS[g], onclick: () => choose(g) });
    }
    for (const b of boxes) b.box.addEventListener('change', suggest);
    suggest();

    const llm = ctx.meta && ctx.meta.llm;
    const canRetry = llm && llm.configured && llm.grading && a.grading_status !== 'pending' && !a.dont_know;
    const retry = canRetry
      ? h('button', {
          class: 'btn quiet small',
          type: 'button',
          text: 'Ask the automatic check again',
          onclick: async (e) => {
            e.currentTarget.disabled = true;
            try {
              const res = await api('POST', `/api/attempts/${a.id}/regrade`, {});
              session = res.session;
              selfGradeChosen.delete(item.id);
            } catch (err) {
              toast(errorText(err), 'error');
            }
            if (ctx.alive()) render();
          },
        })
      : null;

    return h(
      'section',
      { class: 'panel' },
      h('h1', { class: 'question-text', text: item.card.question }),
      msg('info', reason),
      h('p', { class: 'section-title', text: 'Your answer' }),
      h('p', { class: 'your-answer', text: a.answer_text }),
      h('p', { class: 'section-title', text: 'A complete answer' }),
      h('p', { text: a.reference_answer }),
      h('p', { class: 'section-title', text: 'Tick what your answer covered' }),
      boxes.map((b) => b.label),
      h('div', { class: 'grade-buttons' }, buttons.correct, buttons.partial, buttons.needs_practice),
      suggestion,
      retry,
      sourceBlock(a),
    );
  }

  // ---- 3. Feedback ------------------------------------------------------------------------------------

  function byline(a) {
    if (a.dont_know) return 'You chose “I don’t know”. That counts as Needs practice.';
    if (a.graded_by === 'learner') return 'Graded by you.';
    const demo = ctx.meta && ctx.meta.llm && ctx.meta.llm.mode === 'demo';
    return demo ? 'Checked automatically by the demo adapter against the points from your note.' : 'Checked automatically against the points from your note.';
  }

  function rightSentence(a) {
    if (a.dont_know) return null;
    if (a.got_right) return a.got_right;
    if (a.final_grade === 'correct') return 'You covered every essential point.';
    const covered = a.points.filter((p) => p.status === 'covered').map((p) => p.point);
    if (covered.length) return covered.join(' ');
    return null;
  }

  function scheduleText(a) {
    const s = a.schedule;
    if (!s) return null;
    if (!s.applied) return `Practice only: your schedule did not change. Next review: ${dueLabel(s.next_due_day, a.today)}.`;
    if (a.final_grade === 'correct') return `Next review: ${dueLabel(s.next_due_day, a.today)}. A correct answer then moves it ${plural(s.next_interval_if_correct, 'day')} further.`;
    return `Next review: ${dueLabel(s.next_due_day, a.today)}, so you can try it again soon.`;
  }

  function sourceBlock(a) {
    const note = a.note;
    return h(
      'div',
      {},
      h('p', { class: 'section-title', text: 'Your note' }),
      h('p', { class: 'note-quote', text: note.text }),
      note.video_title ? h('p', { class: 'hint', text: note.video_title }) : null,
      h('div', { class: 'actions' }, cueChip(note.watch_url, note.timestamp_label), h('a', { href: `#/note/${note.id}`, text: 'Open the note' })),
    );
  }

  function feedbackView(item) {
    const a = item.attempt;
    const grade = a.final_grade;
    const right = rightSentence(a);
    const missed = a.missed_points;
    const next = session.items.find((i) => i.state !== 'finalized');
    const isLastShown = !next;
    nextAction = () => {
      viewing = null;
      render();
    };
    const nextButton = h('button', {
      class: 'btn primary big',
      type: 'button',
      text: isLastShown ? (session.status === 'completed' ? 'See summary' : 'Continue') : next.id === session.current_item_id && next.state === 'unanswered' ? 'Next question' : 'Continue',
      onclick: nextAction,
    });

    return h(
      'section',
      { class: 'panel' },
      h('div', { class: `verdict ${grade}` }, h('p', { class: 'verdict-label', text: GRADE_LABELS[grade] }), h('p', { class: 'verdict-by', text: byline(a) })),
      h('p', { class: 'question-text', text: item.card.question }),
      right
        ? [h('p', { class: 'section-title', text: 'What you got right' }), h('p', { text: right })]
        : grade !== 'correct' && !a.dont_know
          ? h('p', { text: 'Nothing in your answer matched the essential points yet.' })
          : null,
      missed.length
        ? [
            h('p', { class: 'section-title', text: 'What you missed' }),
            h(
              'ul',
              { class: 'points' },
              missed.map((p) =>
                h(
                  'li',
                  { class: 'missed' },
                  h(
                    'div',
                    { class: 'point-head' },
                    h('div', {}, h('div', { class: 'point-status', text: p.status === 'contradicted' ? 'Your answer said the opposite' : 'Missed' }), h('div', { class: 'point-text', text: p.point })),
                    cueChip(a.note.watch_url, a.note.timestamp_label),
                  ),
                  p.source_quote ? h('div', { class: 'source', text: `From your note: “${p.source_quote}”` }) : null,
                ),
              ),
            ),
          ]
        : null,
      a.explanation ? [h('p', { class: 'section-title', text: 'Why it matters' }), h('p', { text: a.explanation })] : null,
      h('p', { class: 'section-title', text: 'A complete answer' }),
      h('p', { text: a.reference_answer }),
      h('p', { class: 'section-title', text: 'Your answer' }),
      h('p', { class: 'your-answer', text: a.dont_know ? '“I don’t know”' : a.answer_text }),
      sourceBlock(a),
      a.card_flag ? msg('warn', `Heads-up: ${a.card_flag}`) : null,
      h('p', { class: 'msg info', text: scheduleText(a) }),
      h('div', { class: 'actions' }, nextButton),
      shortcutHint(kbd('N'), ' continues.'),
    );
  }

  // ---- 4. The end ----------------------------------------------------------------------------------

  function summaryView() {
    const s = session.summary || { remembered: [], needs_practice: [], clips: [], exercise: null };
    const practice = session.kind === 'practice';
    const parts = [
      h('h1', { text: practice ? 'Practice done' : 'Review done' }),
      h('p', { class: 'lead', text: `Remembered ${s.remembered.length} · Needs practice ${s.needs_practice.length}` }),
    ];
    if (s.remembered.length) {
      parts.push(
        h('section', { class: 'panel' }, h('p', { class: 'section-title', text: 'Remembered' }), h('ul', { class: 'summary-list' }, s.remembered.map((r) => h('li', { text: r.question })))),
      );
    }
    if (s.needs_practice.length) {
      parts.push(
        h(
          'section',
          { class: 'panel' },
          h('p', { class: 'section-title', text: 'Needs practice' }),
          h(
            'ul',
            { class: 'summary-list' },
            s.needs_practice.map((r) =>
              h(
                'li',
                {},
                h('div', { class: 'meta-line' }, h('span', { class: `badge ${r.grade === 'partial' ? 'warn' : 'bad'}`, text: GRADE_LABELS[r.grade] })),
                h('p', { text: r.question }),
                r.missed_points.length ? h('p', { class: 'hint', text: `Missed: ${r.missed_points.join(' · ')}` }) : null,
              ),
            ),
          ),
        ),
      );
    }
    if (s.clips.length) {
      parts.push(
        h(
          'section',
          { class: 'panel' },
          h('p', { class: 'section-title', text: 'Clips worth revisiting' }),
          s.clips.map((c) => h('div', { class: 'actions' }, cueChip(c.watch_url, c.watch_label.replace(/^Watch from /, '')), c.video_title ? h('span', { class: 'hint', text: c.video_title }) : null)),
        ),
      );
    }
    if (s.exercise) {
      parts.push(
        h(
          'section',
          { class: 'panel' },
          h('p', { class: 'section-title', text: 'Try this (optional)' }),
          h('p', { text: s.exercise.text }),
          h('p', { class: 'note-quote', text: s.exercise.note_text }),
          h('p', { text: s.exercise.check }),
          h('div', { class: 'actions' }, cueChip(s.exercise.watch_url, s.exercise.watch_label.replace(/^Watch from /, ''))),
        ),
      );
    }
    parts.push(
      h('p', { class: 'hint', text: practice ? 'Practice does not change your schedule.' : 'Watching a clip does not count as a review. Each question comes back on its next review day, and only your answer then moves it.' }),
      h('div', { class: 'actions' }, h('a', { class: 'btn primary', href: '#/today', text: 'Back to Today' })),
    );
    return h('div', {}, parts);
  }

  function endedView() {
    return h(
      'div',
      {},
      h('h1', { text: 'This session was ended early' }),
      h('p', { class: 'lead', text: 'Finished answers were kept. Questions without a grade stay due.' }),
      h('div', { class: 'actions' }, h('a', { class: 'btn primary', href: '#/today', text: 'Back to Today' })),
    );
  }

  render();
}
