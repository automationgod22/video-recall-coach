// Deterministic stand-in for the language model. Used by automated tests and by
// demo mode, so the whole loop can be exercised offline and gives the same result
// every time. It is NOT a model: it knows hand-written cards and answer rules for
// the demo fixture notes, and falls back to an honest template for anything else.
// Nothing here says anything about the quality of a real model.

import { LlmUnavailableError } from './client.js';
import { assessNoteDetail } from './note-detail.js';
import { dedupeText, looseText } from '../textnorm.js';

// ---- Hand-written cards for the demonstration notes -------------------------

const FIXTURE_CARDS = [
  {
    note: 'Save the workflow with the output so I can trace how the image was generated.',
    card: {
      status: 'card',
      question: 'You have just made an image you are happy with. What do you save together with it, and what will that let you do later?',
      question_type: 'next_step',
      reference_answer: 'Save the workflow with the output, so you can trace how the image was generated.',
      essential_points: [
        { point: 'Save the workflow together with the output.', source_quote: 'Save the workflow with the output' },
        { point: 'It lets you trace how the image was generated.', source_quote: 'so I can trace how the image was generated' },
      ],
      optional_points: [],
      explanation: 'With the workflow saved next to the output, you can trace how that image was generated.',
      skill: 'Keeping results traceable',
    },
  },
  {
    note: 'When comparing two prompts, keep the seed and other generation settings fixed. Change only the prompt, otherwise I cannot tell what affected the image.',
    card: {
      status: 'card',
      question: 'You changed a prompt and the new image looks better. What would you keep constant before deciding the prompt caused the improvement?',
      question_type: 'decision',
      reference_answer: 'Keep the seed and the other generation settings fixed, and change only the prompt.',
      essential_points: [
        { point: 'Keep the seed fixed.', source_quote: 'keep the seed and other generation settings fixed' },
        { point: 'Keep the other generation settings fixed and change only the prompt.', source_quote: 'Change only the prompt' },
      ],
      optional_points: [],
      explanation: 'If anything besides the prompt changes, you cannot tell what affected the image.',
      skill: 'Controlled prompt comparison',
    },
  },
  {
    note: 'Use a fixed seed when comparing two prompt variants.',
    card: {
      status: 'card',
      question: 'You want to compare two prompt variants fairly. What do you do with the seed?',
      question_type: 'decision',
      reference_answer: 'Use a fixed seed when comparing the two prompt variants.',
      essential_points: [{ point: 'Keep the seed fixed.', source_quote: 'Use a fixed seed' }],
      optional_points: [],
      explanation: 'The technique is to use a fixed seed when comparing two prompt variants.',
      skill: 'Controlled prompt comparison',
    },
  },
  {
    note: 'Change one generation setting per comparison so the result is interpretable.',
    card: {
      status: 'card',
      question: 'You are testing which generation setting improves your image. How many settings do you change in one comparison, and why?',
      question_type: 'decision',
      reference_answer: 'Change one generation setting per comparison, so the result is interpretable.',
      essential_points: [
        { point: 'Change only one generation setting per comparison.', source_quote: 'Change one generation setting per comparison' },
        { point: 'That keeps the result interpretable.', source_quote: 'so the result is interpretable' },
      ],
      optional_points: [],
      explanation: 'With one change per comparison, the result is interpretable.',
      skill: 'One change per comparison',
    },
  },
];

// ---- Hand-written answer rules for those cards --------------------------------
// Each rule looks at one clause of the answer and says covered / contradicted / nothing.

const NEGATION = /\b(don'?t|do not|dont|not|never|without|no|nahi|nahin|nhi|mat|bina)\b/i;
const HOLD = /\b(same|fixed|fix|constant|lock|locked|keep|kept|hold|unchanged|rakh\w*)\b/i;
const ALTER = /\b(chang\w*|different|random\w*|vary|varied|varying|new|badal\w*|alag|switch\w*|tweak\w*)\b/i;

function clausesOf(answer) {
  return String(answer)
    .split(/[.;,!?\n]+|\s+(?:and|but|then|while|aur|lekin|par|phir)\s+/i)
    .map((c) => c.trim())
    .filter(Boolean);
}

/** The subject must be held steady. "change the seed" contradicts, "seed change nahi" covers. */
function holdRule(subject) {
  return (clause) => {
    if (!subject.test(clause)) return null;
    const negated = NEGATION.test(clause);
    const alters = ALTER.test(clause);
    const holds = HOLD.test(clause);
    if (alters) return negated ? 'covered' : 'contradicted';
    if (holds) return negated ? 'contradicted' : 'covered';
    return null;
  };
}

function patternRule({ covered = [], contradicted = [] }) {
  return (clause) => {
    if (contradicted.some((re) => re.test(clause))) return NEGATION.test(clause) ? null : 'contradicted';
    if (covered.some((re) => re.test(clause))) return NEGATION.test(clause) ? 'contradicted' : 'covered';
    return null;
  };
}

function anyRule(...rules) {
  return (clause) => {
    let result = null;
    for (const rule of rules) {
      const r = rule(clause);
      if (r === 'contradicted') return r;
      if (r === 'covered') result = r;
    }
    return result;
  };
}

const SETTINGS = /\b(settings?|parameters?|params|baaki|everything else|sab kuch|rest)\b/i;

const POINT_RULES = new Map(
  [
    ['Keep the seed fixed.', holdRule(/\bseed\b/i)],
    [
      'Keep the other generation settings fixed and change only the prompt.',
      anyRule(holdRule(SETTINGS), (clause) => (/\b(only|just|sirf|bas|keval)\b.*\bprompt\b|\bprompt\b\s+(hi|only)\b/i.test(clause) ? 'covered' : null)),
    ],
    [
      'Save the workflow together with the output.',
      patternRule({ covered: [/\b(sav\w*|stor\w*|keep|kept|export\w*|embed\w*|rakh\w*)\b.*\bworkflow\b/i, /\bworkflow\b.*\b(sav\w*|stor\w*|keep|kept|export\w*|embed\w*|rakh\w*)\b/i] }),
    ],
    [
      'It lets you trace how the image was generated.',
      patternRule({
        covered: [/\b(trace|track|retrace|recreate|reproduc\w*|rebuild|redo)\b/i, /\b(know|see|find out|check) how\b/i, /\bhow (it|the image|that image) was (made|generated|created)\b/i, /\bkaise (ban\w*|generate\w*|bana\w*)\b/i, /\b(dobara|wapas) bana\w*\b/i],
      }),
    ],
    [
      'Change only one generation setting per comparison.',
      patternRule({
        covered: [/\b(one|1|ek|single)\b[^.]*\b(settings?|parameters?|cheez|thing|change|variable)\b/i, /\b(one at a time|one by one|ek ek)\b/i],
        contradicted: [/\b(all|every|multiple|many|several|two|three|2|3|sab|saari|sabhi|kai|bahut)\b[^.]*\b(settings?|parameters?|cheez\w*|things?)\b/i, /\b(settings?|parameters?)\b[^.]*\b(at once|ek saath|together|simultaneously)\b/i],
      }),
    ],
    [
      'That keeps the result interpretable.',
      patternRule({
        covered: [/\binterpret\w*\b/i, /\b(tell|know|see|understand) (what|which|why)\b/i, /\b(pata chal\w*|samajh\w*)\b/i, /\bisolat\w*\b/i, /\bwhich (setting|change)\b/i, /\bkis (setting|cheez)\b/i],
      }),
    ],
  ].map(([point, rule]) => [looseText(point), rule]),
);

function gradeWithRules(input) {
  const clauses = clausesOf(input.learner_answer);
  let recognised = 0;
  const points = input.essential_points.map((p, index) => {
    const rule = POINT_RULES.get(looseText(p.point));
    if (!rule) return { index, status: 'missing', evidence: '' };
    let status = 'missing';
    let evidence = '';
    for (const clause of clauses) {
      const r = rule(clause);
      if (r === 'contradicted') {
        status = r;
        evidence = clause;
        break;
      }
      if (r === 'covered' && status === 'missing') {
        status = r;
        evidence = clause;
      }
    }
    if (status !== 'missing') recognised++;
    return { index, status, evidence };
  });
  const coveredPoints = points.filter((p) => p.status === 'covered').map((p) => input.essential_points[p.index].point);
  return {
    points,
    // The screen shows this under "What you got right", so it is the covered points themselves.
    got_right: coveredPoints.join(' ').replace(/\s+/g, ' ').trim(),
    // The rules only know a few phrasings. When nothing was recognised, say so
    // instead of guessing; the app then offers self-grading.
    confidence: recognised > 0 ? 'high' : 'low',
  };
}

// ---- Template card for notes the adapter has no hand-written card for --------

function templateCard(input) {
  // Cards never carry links. If the note text contains one, the card is built from the
  // longest link-free stretch, which is still an exact piece of the learner's wording.
  const stretches = input.note_text
    .split(/(?:https?:\/\/|www\.)\S+/gi)
    .map((s) => s.trim())
    .filter(Boolean)
    .sort((a, b) => b.length - a.length);
  const note = stretches[0] || input.note_text.trim();
  const words = note.split(/\s+/);
  const cue = words.slice(0, Math.min(4, Math.max(1, words.length - 2))).join(' ');
  const firstSentence = (note.split(/(?<=[.!?।])\s+/)[0] || note).trim();
  return {
    status: 'card',
    question: `Your saved technique begins: "${cue} ...". From memory, what exactly do you do, and when would you use it?`,
    question_type: 'next_step',
    reference_answer: note.length > 600 ? `${note.slice(0, 597)}...` : note,
    essential_points: [{ point: firstSentence.length > 230 ? `${firstSentence.slice(0, 227)}...` : firstSentence, source_quote: firstSentence }],
    optional_points: [],
    explanation: 'This is a template card from the demo adapter. It repeats your own wording and adds nothing.',
    topic: input.topic || '',
    skill: '',
  };
}

export function createDemoAdapter() {
  const cardsByNote = new Map(FIXTURE_CARDS.map((f) => [dedupeText(f.note), f.card]));
  return {
    kind: 'demo',
    offline: false,
    calls: [],
    label: () => 'demo-adapter',
    isConfigured: () => true,
    notConfiguredReason: () => '',

    /** Same contract as the LiteLLM client, but driven by `task` and `input` instead of prompt text. */
    async chatJson({ task, input }) {
      this.calls.push({ task, at: Date.now() });
      if (this.offline) throw new LlmUnavailableError('Cannot reach the language model (simulated outage in demo mode).');
      if (task === 'generate_card') {
        const canned = cardsByNote.get(dedupeText(input.note_text));
        if (canned) return { json: { ...canned, topic: input.topic || 'ComfyUI' }, raw: '', model: 'demo-adapter' };
        const detail = assessNoteDetail(input.note_text);
        if (!detail.enough) return { json: { status: 'needs_detail', suggestion: detail.suggestion }, raw: '', model: 'demo-adapter' };
        return { json: templateCard(input), raw: '', model: 'demo-adapter' };
      }
      if (task === 'grade_answer') {
        return { json: gradeWithRules(input), raw: '', model: 'demo-adapter' };
      }
      throw new Error(`Demo adapter: unknown task "${task}"`);
    },
  };
}
