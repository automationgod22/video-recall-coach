// Pure functions: links and timestamps, the schedule, local days, card and grade checks,
// the demo adapter's answer rules, settings.

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { buildWatchUrl, formatTimestamp, parseImportLines, parseTelegramMessage, parseTimestamp, parseYouTubeUrl, resolveCapture } from '../src/shared/youtube.js';
import { INTERVALS, initialSchedule, intervalAfterCorrect, nextSchedule } from '../src/scheduler.js';
import { addDays, localDay } from '../src/time.js';
import { pickDiverse } from '../src/review.js';
import { decideVerdict, groundingErrors, validateCardOutput, validateGradeOutput } from '../src/llm/validate.js';
import { createDemoAdapter } from '../src/llm/demo-adapter.js';
import { extractJson } from '../src/llm/client.js';
import { assessNoteDetail } from '../src/llm/note-detail.js';
import { ConfigError, loadConfig } from '../src/config.js';
import { parseEnvFile } from '../src/env.js';
import { createRedactor } from '../src/log.js';
import { FIXTURE } from './helpers.js';

describe('timestamps', () => {
  it('reads seconds, MM:SS, HH:MM:SS and unit forms', () => {
    assert.equal(parseTimestamp('460').seconds, 460);
    assert.equal(parseTimestamp('07:40').seconds, 460);
    assert.equal(parseTimestamp('7:40').seconds, 460);
    assert.equal(parseTimestamp('1:07:40').seconds, 4060);
    assert.equal(parseTimestamp('7m40s').seconds, 460);
    assert.equal(parseTimestamp(460).seconds, 460);
  });
  it('treats 00:00 as a real timestamp and empty as missing', () => {
    assert.deepEqual(parseTimestamp('00:00'), { ok: true, seconds: 0 });
    assert.deepEqual(parseTimestamp('0'), { ok: true, seconds: 0 });
    assert.deepEqual(parseTimestamp(''), { ok: true, seconds: null });
    assert.deepEqual(parseTimestamp(null), { ok: true, seconds: null });
  });
  it('rejects nonsense with a hint', () => {
    for (const bad of ['7:4', '07:61', 'abc', '-5', '1:2:3:4']) {
      const r = parseTimestamp(bad);
      assert.equal(r.ok, false, bad);
      assert.match(r.error, /07:40/);
    }
  });
  it('formats and builds links', () => {
    assert.equal(formatTimestamp(460), '07:40');
    assert.equal(formatTimestamp(0), '00:00');
    assert.equal(formatTimestamp(4060), '1:07:40');
    assert.equal(formatTimestamp(null), '');
    assert.equal(buildWatchUrl('VRCdemo0001', 460), 'https://www.youtube.com/watch?v=VRCdemo0001&t=460s');
    assert.equal(buildWatchUrl('VRCdemo0001', 0), 'https://www.youtube.com/watch?v=VRCdemo0001&t=0s');
    assert.equal(buildWatchUrl('VRCdemo0001', null), 'https://www.youtube.com/watch?v=VRCdemo0001');
  });
});

describe('YouTube links', () => {
  const id = 'dQw4w9WgXcQ';
  const cases = [
    [`https://www.youtube.com/watch?v=${id}`, 'watch', null],
    [`https://www.youtube.com/watch?v=${id}&t=460s`, 'watch', 460],
    [`https://www.youtube.com/watch?v=${id}&t=460`, 'watch', 460],
    [`https://www.youtube.com/watch?t=7m40s&v=${id}`, 'watch', 460],
    [`https://youtu.be/${id}?t=460`, 'short_link', 460],
    [`https://youtu.be/${id}?si=abc123&t=95`, 'short_link', 95],
    [`https://youtube.com/shorts/${id}`, 'shorts', null],
    [`https://m.youtube.com/watch?v=${id}&start=12`, 'watch', 12],
    [`youtube.com/watch?v=${id}#t=1m5s`, 'watch', 65],
    [`https://www.youtube.com/live/${id}?t=30`, 'live', 30],
  ];
  for (const [url, kind, seconds] of cases) {
    it(`reads ${url}`, () => {
      const r = parseYouTubeUrl(url);
      assert.equal(r.ok, true);
      assert.equal(r.videoId, id);
      assert.equal(r.kind, kind);
      assert.equal(r.urlTimestamp, seconds);
      assert.equal(r.originalUrl, url, 'the original link is kept as pasted');
    });
  }
  it('rejects other sites and cut-off ids', () => {
    assert.equal(parseYouTubeUrl('https://vimeo.com/123').code, 'not_youtube');
    assert.equal(parseYouTubeUrl('https://www.youtube.com/watch?v=short').code, 'bad_video_id');
    assert.equal(parseYouTubeUrl('https://www.youtube.com/@channel').code, 'no_video');
    assert.equal(parseYouTubeUrl('').code, 'empty');
  });
  it('a typed timestamp wins over the link and the conflict is reported', () => {
    const r = resolveCapture({ url: `https://youtu.be/${id}?t=100`, timestampText: '02:00' });
    assert.equal(r.timestampSeconds, 120);
    assert.equal(r.timestampSource, 'typed');
    assert.deepEqual(r.conflict, { typed: 120, link: 100, saved: 'typed' });
    const fromLink = resolveCapture({ url: `https://youtu.be/${id}?t=100`, timestampText: '' });
    assert.equal(fromLink.timestampSeconds, 100);
    assert.equal(fromLink.timestampSource, 'link');
    assert.equal(fromLink.conflict, null);
  });
});

describe('pasted lines', () => {
  it('keeps the wording, marks bad lines, skips blank ones', () => {
    const lines = parseImportLines(['03:12 — Save the workflow with the output', '', 'no time here', '7:4 broken time', '12:08 - Change one setting', '[1:02:03] Long video note', '00:00 Intro tip', '07:40'].join('\n'));
    assert.deepEqual(
      lines.map((l) => [l.line, l.ok, l.timestampSeconds, l.text]),
      [
        [1, true, 192, 'Save the workflow with the output'],
        [3, false, null, ''],
        [4, false, null, ''],
        [5, true, 728, 'Change one setting'],
        [6, true, 3723, 'Long video note'],
        [7, true, 0, 'Intro tip'],
        [8, false, 460, ''],
      ],
    );
    assert.match(lines[1].error, /No timestamp/);
    assert.match(lines[6].error, /Add the note text/);
  });
});

describe('Telegram messages', () => {
  it('link with time, then the note', () => {
    const r = parseTelegramMessage('https://youtu.be/VRCdemo0001?t=460 keep the seed fixed when comparing prompts');
    assert.equal(r.video.videoId, 'VRCdemo0001');
    assert.equal(r.timestampSeconds, 460);
    assert.equal(r.timestampSource, 'link');
    assert.equal(r.noteText, 'keep the seed fixed when comparing prompts');
  });
  it('typed time at the start wins over the link time, and says so', () => {
    const r = parseTelegramMessage('07:40 seed same rakho https://youtu.be/VRCdemo0001?t=100');
    assert.equal(r.timestampSeconds, 460);
    assert.deepEqual(r.conflict, { typed: 460, link: 100, saved: 'typed' });
    assert.equal(r.noteText, 'seed same rakho');
  });
  it('a time inside the sentence stays part of the note', () => {
    const r = parseTelegramMessage('https://youtu.be/VRCdemo0001 wait 5s between retries, set at 07:40 mark the node');
    assert.equal(r.timestampSeconds, 460);
    assert.equal(r.noteText, 'wait 5s between retries, set at 07:40 mark the node');
  });
  it('no link', () => {
    const r = parseTelegramMessage('07:40 keep the seed fixed');
    assert.equal(r.video, null);
    assert.equal(r.timestampSeconds, 460);
  });
});

describe('schedule', () => {
  it('a new card is due the next local day', () => {
    assert.deepEqual(initialSchedule('2026-12-05'), { level: 0, intervalDays: 1, dueDay: '2026-12-06' });
  });
  it('correct answers walk 3, 7, 14, 30 and stay at 30', () => {
    let state = { level: 0 };
    let day = '2026-12-06';
    const seen = [];
    for (let i = 0; i < 6; i++) {
      const next = nextSchedule(state, 'correct', day);
      seen.push(next.intervalDays);
      state = next;
      day = next.dueDay;
    }
    assert.deepEqual(seen, [3, 7, 14, 30, 30, 30]);
    assert.deepEqual(INTERVALS, [3, 7, 14, 30]);
  });
  it('partial keeps the level and comes back tomorrow', () => {
    assert.deepEqual(nextSchedule({ level: 2 }, 'partial', '2026-12-10'), { level: 2, intervalDays: 1, dueDay: '2026-12-11' });
  });
  it('needs practice resets the level and comes back tomorrow', () => {
    assert.deepEqual(nextSchedule({ level: 3 }, 'needs_practice', '2026-12-31'), { level: 0, intervalDays: 1, dueDay: '2027-01-01' });
  });
  it('explains what a correct answer would earn', () => {
    assert.equal(intervalAfterCorrect(0), 3);
    assert.equal(intervalAfterCorrect(4), 30);
  });
});

describe('local days in Asia/Kolkata', () => {
  it('switches at local midnight, not UTC midnight', () => {
    assert.equal(localDay(new Date('2026-12-07T18:29:59Z'), 'Asia/Kolkata'), '2026-12-07');
    assert.equal(localDay(new Date('2026-12-07T18:30:00Z'), 'Asia/Kolkata'), '2026-12-08');
    assert.equal(localDay(new Date('2026-12-07T23:59:00Z'), 'UTC'), '2026-12-07');
  });
  it('adds days across months and years', () => {
    assert.equal(addDays('2026-12-30', 3), '2027-01-02');
    assert.equal(addDays('2028-02-28', 1), '2028-02-29');
  });
});

describe('picking questions', () => {
  const row = (id, video) => ({ id, video_id: video });
  it('avoids three questions from one tutorial when another tutorial is waiting', () => {
    const picked = pickDiverse([row(1, 'A'), row(2, 'A'), row(3, 'A'), row(4, 'B')], 3);
    assert.deepEqual(picked.map((r) => r.id), [1, 2, 4]);
  });
  it('takes what there is when only one tutorial is due', () => {
    assert.deepEqual(pickDiverse([row(1, 'A'), row(2, 'A'), row(3, 'A')], 3).map((r) => r.id), [1, 2, 3]);
  });
  it('honestly returns fewer than three', () => {
    assert.deepEqual(pickDiverse([row(1, 'A')], 3).map((r) => r.id), [1]);
  });
});

describe('card checks (model output)', () => {
  const note = FIXTURE.lines[1].split(' — ')[1];
  const good = {
    status: 'card',
    question: 'You changed a prompt and the new image looks better. What would you keep constant before deciding the prompt caused the improvement?',
    question_type: 'decision',
    reference_answer: 'Keep the seed and the other generation settings fixed, and change only the prompt.',
    essential_points: [
      { point: 'Keep the seed fixed.', source_quote: 'keep the seed and other generation settings fixed' },
      { point: 'Change only the prompt.', source_quote: 'Change only the prompt' },
    ],
    optional_points: [],
    explanation: 'If anything besides the prompt changes, you cannot tell what affected the image.',
    topic: 'ComfyUI',
    skill: 'Controlled prompt comparison',
  };
  it('accepts a grounded practical card', () => {
    const r = validateCardOutput(good, { noteText: note });
    assert.equal(r.ok, true, JSON.stringify(r.errors));
  });
  it('rejects a question about the video or a timestamp', () => {
    const r = validateCardOutput({ ...good, question: 'What timestamp talks about seeds?' }, { noteText: note });
    assert.equal(r.ok, false);
    assert.ok(r.errors.some((e) => /not about the video/.test(e)));
  });
  it('rejects invented values, names, timestamps and links', () => {
    const invented = { ...good, reference_answer: 'Set CFG to 7 in the KSampler node at 07:40, see https://example.com.' };
    const r = validateCardOutput(invented, { noteText: note });
    assert.equal(r.ok, false);
    const all = r.errors.join(' ');
    assert.match(all, /links/);
    assert.match(all, /timestamps/);
    assert.match(all, /numbers are not in the note: 7/);
    assert.match(all, /names are not in the note: .*CFG/);
  });
  it('requires every essential point to quote the note', () => {
    const r = validateCardOutput({ ...good, essential_points: [{ point: 'Lower the denoise.', source_quote: 'lower the denoise' }] }, { noteText: note });
    assert.equal(r.ok, false);
  });
  it('accepts "needs detail" only with a concrete suggestion', () => {
    assert.equal(validateCardOutput({ status: 'needs_detail', suggestion: 'more' }, { noteText: 'great trick here' }).ok, false);
    assert.equal(validateCardOutput({ status: 'needs_detail', suggestion: 'Write which setting you changed and what it fixed.' }, { noteText: 'great trick here' }).ok, true);
  });
  it('grounding allows the note\'s own names and numbers', () => {
    assert.deepEqual(groundingErrors(['Set denoise to 0.6 in KSampler.'], 'In KSampler set denoise to 0.6 for img2img.'), []);
  });
});

describe('grade checks and the verdict rule', () => {
  it('evidence must be words from the answer', () => {
    const answer = 'Same seed aur baaki settings same rakhunga.';
    assert.equal(validateGradeOutput({ points: [{ index: 0, status: 'covered', evidence: 'Same seed' }], confidence: 'high' }, { pointCount: 1, answerText: answer }).ok, true);
    assert.equal(validateGradeOutput({ points: [{ index: 0, status: 'covered', evidence: 'keep the seed fixed' }], confidence: 'high' }, { pointCount: 1, answerText: answer }).ok, false);
    assert.equal(validateGradeOutput({ points: [], confidence: 'high' }, { pointCount: 1, answerText: answer }).ok, false);
  });
  it('the verdict is computed, never taken from the model', () => {
    assert.equal(decideVerdict([{ status: 'covered' }, { status: 'covered' }]), 'correct');
    assert.equal(decideVerdict([{ status: 'covered' }, { status: 'missing' }]), 'partial');
    assert.equal(decideVerdict([{ status: 'missing' }, { status: 'missing' }]), 'needs_practice');
    assert.equal(decideVerdict([{ status: 'covered' }, { status: 'contradicted' }]), 'needs_practice', 'a keyword next to a contradiction earns nothing');
  });
});

describe('demo adapter answer rules (deterministic stand-in, not a model)', () => {
  const adapter = createDemoAdapter();
  const seedPoints = [{ point: 'Keep the seed fixed.' }, { point: 'Keep the other generation settings fixed and change only the prompt.' }];
  const grade = async (points, answer) => {
    const { json } = await adapter.chatJson({ task: 'grade_answer', input: { essential_points: points, learner_answer: answer } });
    return decideVerdict(json.points);
  };
  it('Hinglish correct answer', async () => {
    assert.equal(await grade(seedPoints, FIXTURE.sample_answers['07:40'].answer), 'correct');
  });
  it('"change the seed every time" fails', async () => {
    assert.equal(await grade(seedPoints, FIXTURE.sample_answers['07:40 confident but wrong'].answer), 'needs_practice');
  });
  it('"seed change nahi karunga" is a correct negation', async () => {
    assert.equal(await grade(seedPoints, 'Seed change nahi karunga, baaki settings bhi same. Sirf prompt badlunga.'), 'correct');
  });
  it('unknown wording is reported as unsure instead of guessed', async () => {
    const { json } = await adapter.chatJson({ task: 'grade_answer', input: { essential_points: [{ point: 'Something unknown.' }], learner_answer: 'anything' } });
    assert.equal(json.confidence, 'low');
  });
});

describe('underspecified notes', () => {
  it('"great trick here" needs detail, with a concrete suggestion', () => {
    const r = assessNoteDetail('great trick here');
    assert.equal(r.enough, false);
    assert.ok(r.suggestion.length > 20);
  });
  it('a concrete technique is enough', () => {
    assert.equal(assessNoteDetail(FIXTURE.lines[1].split(' — ')[1]).enough, true);
  });
});

describe('reading model replies', () => {
  it('finds the JSON in fences, after thinking, or wrapped in an array', () => {
    assert.deepEqual(extractJson('```json\n{"a":1}\n```'), { a: 1 });
    assert.deepEqual(extractJson('<think>{"no":true}</think> Sure: {"a":2} done'), { a: 2 });
    assert.deepEqual(extractJson('[{"a":3}]'), { a: 3 });
    assert.throws(() => extractJson('no json here'));
  });
});

describe('settings', () => {
  const load = (env, opts = {}) => loadConfig(env, { rootDir: process.cwd(), ...opts });
  it('safe defaults', () => {
    const c = load({});
    assert.equal(c.host, '127.0.0.1');
    assert.equal(c.port, 8791);
    assert.equal(c.timezone, 'Asia/Kolkata');
    assert.equal(c.notificationsEnabled, false);
    assert.equal(c.sessionSize, 3);
    assert.equal(c.publicBaseUrlProblem, 'VRC_PUBLIC_BASE_URL is not set.');
  });
  it('refuses to listen on the network without an access token', () => {
    assert.throws(() => load({ VRC_HOST: '0.0.0.0' }), ConfigError);
    assert.throws(() => load({ VRC_HOST: '0.0.0.0', VRC_AUTH_TOKEN: 'short' }), ConfigError);
    assert.equal(load({ VRC_HOST: '0.0.0.0', VRC_AUTH_TOKEN: 'a-long-enough-random-token' }).host, '0.0.0.0');
  });
  it('a localhost public address is flagged, so reminders are refused', () => {
    assert.match(load({ VRC_PUBLIC_BASE_URL: 'http://localhost:8791' }).publicBaseUrlProblem, /localhost/);
    assert.equal(load({ VRC_PUBLIC_BASE_URL: 'https://pc.tailnet.ts.net/' }).publicBaseUrl, 'https://pc.tailnet.ts.net');
  });
  it('demo mode uses its own port, database and the demo adapter', () => {
    const c = load({}, { demo: true });
    assert.equal(c.port, 8792);
    assert.match(c.dbPath, /demo\.db$/);
    assert.equal(c.llm.mode, 'demo');
    assert.equal(c.devTools, true);
  });
  it('bad values are explained', () => {
    assert.throws(() => load({ VRC_TIMEZONE: 'Mars/Base' }), /VRC_TIMEZONE/);
    assert.throws(() => load({ LITELLM_EXTRA_BODY: '{bad' }), /LITELLM_EXTRA_BODY/);
    assert.throws(() => load({ VRC_SESSION_SIZE: '50' }), /VRC_SESSION_SIZE/);
  });
  it('reads .env files', () => {
    const env = parseEnvFile('# comment\nA=1\nB="two words"\nC=x # trailing comment\nexport D=4\nBAD LINE\n');
    assert.deepEqual(env, { A: '1', B: 'two words', C: 'x', D: '4' });
  });
  it('the log redactor hides secrets', () => {
    const redact = createRedactor(['my-own-token-value-123']);
    assert.equal(redact('token=my-own-token-value-123 ok'), 'token=*** ok');
    assert.equal(redact('Authorization: Bearer abcdefghijklmnop'), 'Authorization: Bearer ***');
    assert.equal(redact('key sk-abcdefghijkl'), 'key sk-***');
  });
});
