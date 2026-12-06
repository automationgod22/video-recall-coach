// Link and timestamp parsing. This one file is used by the server AND the browser
// (served at /shared/youtube.js), so the capture preview always matches what is saved.
// Keep it free of imports, Node APIs and DOM APIs.

export const MAX_TIMESTAMP_SECONDS = 99 * 3600 + 59 * 60 + 59;

const VIDEO_ID = /^[A-Za-z0-9_-]{11}$/;
const YOUTUBE_HOSTS = new Set(['youtube.com', 'youtube-nocookie.com', 'youtu.be']);
const TIMESTAMP_HELP = 'Use seconds (460), MM:SS (07:40) or HH:MM:SS (1:07:40).';

/**
 * Reads a timestamp typed by a person.
 * Returns { ok: true, seconds } where seconds is an integer, or null when nothing was typed.
 * 0 is a real timestamp (the very start of the video) and is never treated as "missing".
 */
export function parseTimestamp(input) {
  if (input === null || input === undefined) return { ok: true, seconds: null };
  if (typeof input === 'number') {
    if (Number.isInteger(input) && input >= 0 && input <= MAX_TIMESTAMP_SECONDS) return { ok: true, seconds: input };
    return { ok: false, error: TIMESTAMP_HELP };
  }
  const s = String(input).trim();
  if (s === '') return { ok: true, seconds: null };

  let seconds = null;
  let m;
  if ((m = /^(\d{1,6})$/.exec(s))) {
    seconds = Number(m[1]);
  } else if ((m = /^(\d{1,4}):([0-5]\d)$/.exec(s))) {
    seconds = Number(m[1]) * 60 + Number(m[2]);
  } else if ((m = /^(\d{1,2}):([0-5]\d):([0-5]\d)$/.exec(s))) {
    seconds = Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]);
  } else {
    seconds = parseUnitTime(s);
  }
  if (seconds === null) return { ok: false, error: TIMESTAMP_HELP };
  if (seconds > MAX_TIMESTAMP_SECONDS) return { ok: false, error: 'Timestamps longer than 99:59:59 are not supported.' };
  return { ok: true, seconds };
}

/** "7m40s", "1h2m3s", "45s", "2m" -> seconds, otherwise null. */
function parseUnitTime(s) {
  const m = /^(?:(\d{1,2})h)?\s*(?:(\d{1,4})m)?\s*(?:(\d{1,6})s)?$/i.exec(s);
  if (!m || (m[1] === undefined && m[2] === undefined && m[3] === undefined)) return null;
  return Number(m[1] || 0) * 3600 + Number(m[2] || 0) * 60 + Number(m[3] || 0);
}

/** 460 -> "07:40", 4060 -> "1:07:40", 0 -> "00:00", null -> "". */
export function formatTimestamp(seconds) {
  if (seconds === null || seconds === undefined) return '';
  const total = Math.max(0, Math.floor(Number(seconds)));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const pad = (n) => String(n).padStart(2, '0');
  return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${pad(m)}:${pad(s)}`;
}

/** The link that opens a video at an exact second. A null timestamp gives the plain video link. */
export function buildWatchUrl(videoId, seconds) {
  const base = `https://www.youtube.com/watch?v=${videoId}`;
  if (seconds === null || seconds === undefined) return base;
  return `${base}&t=${Math.max(0, Math.floor(Number(seconds)))}s`;
}

function parseUrlTime(raw) {
  const s = String(raw).trim().toLowerCase();
  let m;
  if ((m = /^(\d{1,6})(?:\.\d+)?s?$/.exec(s))) return Number(m[1]);
  return parseUnitTime(s);
}

/**
 * Reads a YouTube link: watch pages, youtu.be short links, Shorts, live and embed links.
 * Returns { ok: true, videoId, urlTimestamp, canonicalUrl, kind, originalUrl }
 * or { ok: false, code, error, originalUrl }.
 */
export function parseYouTubeUrl(input) {
  const originalUrl = String(input === null || input === undefined ? '' : input).trim();
  if (!originalUrl) return { ok: false, code: 'empty', error: 'No link given.', originalUrl };

  let candidate = originalUrl;
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(candidate)) candidate = `https://${candidate.replace(/^\/\//, '')}`;
  let url;
  try {
    url = new URL(candidate);
  } catch {
    return { ok: false, code: 'not_a_link', error: 'This is not a link.', originalUrl };
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    return { ok: false, code: 'not_youtube', error: 'This is not a YouTube link.', originalUrl };
  }
  const host = url.hostname.toLowerCase().replace(/^(www|m|music)\./, '');
  if (!YOUTUBE_HOSTS.has(host)) {
    return { ok: false, code: 'not_youtube', error: 'This is not a YouTube link.', originalUrl };
  }

  const segments = url.pathname.split('/').filter(Boolean);
  let videoId = null;
  let kind = 'watch';
  if (host === 'youtu.be') {
    videoId = segments[0] || null;
    kind = 'short_link';
  } else if (segments.length === 0 || segments[0] === 'watch') {
    videoId = url.searchParams.get('v');
  } else if (['shorts', 'live', 'embed', 'v', 'e'].includes(segments[0])) {
    videoId = segments[1] || null;
    kind = segments[0] === 'shorts' ? 'shorts' : segments[0] === 'live' ? 'live' : 'embed';
  } else {
    return { ok: false, code: 'no_video', error: 'This YouTube link does not point to one video.', originalUrl };
  }
  if (!videoId || !VIDEO_ID.test(videoId)) {
    return { ok: false, code: 'bad_video_id', error: 'The video ID in this link is missing or cut off.', originalUrl };
  }

  let rawTime = url.searchParams.get('t');
  if (rawTime === null) rawTime = url.searchParams.get('start');
  if (rawTime === null) rawTime = url.searchParams.get('time_continue');
  if (rawTime === null && url.hash) {
    const hm = /(?:^#|&)t=([^&]+)/.exec(url.hash);
    if (hm) {
      try {
        rawTime = decodeURIComponent(hm[1]);
      } catch {
        rawTime = hm[1];
      }
    }
  }
  let urlTimestamp = null;
  let timestampWarning = null;
  if (rawTime !== null && rawTime !== '') {
    const t = parseUrlTime(rawTime);
    if (t === null || t > MAX_TIMESTAMP_SECONDS) timestampWarning = `The time in the link ("${rawTime}") could not be read.`;
    else urlTimestamp = t;
  }

  return { ok: true, videoId, kind, urlTimestamp, timestampWarning, canonicalUrl: buildWatchUrl(videoId, null), originalUrl };
}

/**
 * Decides what a capture will save from a link and a typed timestamp.
 * A typed timestamp always wins over the time inside the link; when they differ,
 * `conflict` says which values were seen and that the typed one is saved.
 */
export function resolveCapture({ url, timestampText }) {
  const out = {
    urlGiven: false,
    video: null,
    urlError: null,
    urlWarning: null,
    urlTimestamp: null,
    timestampSeconds: null,
    timestampSource: null, // 'typed' | 'link' | null
    timestampError: null,
    conflict: null,
  };
  const link = String(url === null || url === undefined ? '' : url).trim();
  if (link) {
    out.urlGiven = true;
    const parsed = parseYouTubeUrl(link);
    if (parsed.ok) {
      out.video = parsed;
      out.urlTimestamp = parsed.urlTimestamp;
      out.urlWarning = parsed.timestampWarning;
    } else {
      out.urlError = parsed.error;
    }
  }
  const typed = parseTimestamp(timestampText);
  if (!typed.ok) {
    out.timestampError = typed.error;
    return out;
  }
  if (typed.seconds !== null) {
    out.timestampSeconds = typed.seconds;
    out.timestampSource = 'typed';
    if (out.urlTimestamp !== null && out.urlTimestamp !== typed.seconds) {
      out.conflict = { typed: typed.seconds, link: out.urlTimestamp, saved: 'typed' };
    }
  } else if (out.urlTimestamp !== null) {
    out.timestampSeconds = out.urlTimestamp;
    out.timestampSource = 'link';
  }
  return out;
}

const LINE_COLON_TIME = /^\s*(?:[-*•]\s*)?[[(]?\s*((?:\d{1,2}:)?\d{1,4}:\d{1,2})\s*[\])]?\s*(?:[-–—:|]+\s*)?(.*)$/;
const LINE_UNIT_TIME = /^\s*(?:[-*•]\s*)?[[(]?\s*((?:\d{1,2}h)?(?:\d{1,4}m)?\d{1,6}s|\d{1,2}h\d{1,4}m|\d{1,4}m)\s*[\])]?\s*(?:[-–—:|]+\s*)?(.*)$/i;
const LINE_SECONDS = /^\s*(\d{1,6})\s*[-–—|]+\s*(.*)$/;

/**
 * Splits pasted lines like "03:12 — Save the workflow with the output" into notes.
 * Blank lines are skipped. Every other line comes back with ok true/false; the text
 * after the timestamp is kept exactly as written (only the outer spaces are trimmed).
 */
export function parseImportLines(text) {
  const lines = String(text === null || text === undefined ? '' : text).split(/\r?\n/);
  const out = [];
  lines.forEach((raw, index) => {
    if (raw.trim() === '') return;
    const entry = { line: index + 1, raw, ok: false, timestampSeconds: null, text: '', error: null };
    const m = LINE_COLON_TIME.exec(raw) || LINE_UNIT_TIME.exec(raw) || LINE_SECONDS.exec(raw);
    if (!m) {
      entry.error = 'No timestamp at the start of this line. Start it with a time such as 07:40.';
      out.push(entry);
      return;
    }
    const t = parseTimestamp(m[1]);
    if (!t.ok || t.seconds === null) {
      entry.error = `"${m[1]}" is not a valid time. ${TIMESTAMP_HELP}`;
      out.push(entry);
      return;
    }
    entry.timestampSeconds = t.seconds;
    entry.text = m[2].trim();
    if (!entry.text) {
      entry.error = 'Add the note text after the timestamp.';
      out.push(entry);
      return;
    }
    entry.ok = true;
    out.push(entry);
  });
  return out;
}

const URL_TOKEN = /(?:https?:\/\/|(?:(?:www|m|music)\.)?(?:youtube\.com|youtube-nocookie\.com|youtu\.be)\/)[^\s<>"']+/gi;
const FREE_COLON_TIME = /(^|[^\w:.])((?:\d{1,2}:)?\d{1,3}:[0-5]\d)(?![\w:])/;
// In free text only the unambiguous unit forms count ("7m40s", "1h02m"). A bare "5s"
// is far more likely to be part of the note ("wait 5s between retries") than a timestamp.
const FREE_UNIT_TIME = /(^|[^\w:.])((?:\d{1,2}h)?\d{1,3}m\d{1,2}s|\d{1,2}h\d{1,2}m)(?![\w:])/i;

/**
 * Reads one ordinary chat message that holds a link, a timestamp and a note, in any order.
 * Example: "https://youtu.be/VIDEOID?t=460 keep the seed fixed when comparing prompts".
 * The note keeps the learner's wording: a timestamp is only removed from the text when it
 * stands at the very start or the very end.
 */
export function parseTelegramMessage(message) {
  const full = String(message === null || message === undefined ? '' : message).trim();
  const out = {
    url: null,
    video: null,
    urlError: null,
    timestampSeconds: null,
    timestampSource: null,
    conflict: null,
    noteText: '',
  };

  let rest = full;
  let firstLink = null;
  let youtube = null;
  URL_TOKEN.lastIndex = 0;
  let match;
  while ((match = URL_TOKEN.exec(full)) !== null) {
    const token = match[0].replace(/[.,;:!?)\]}]+$/, '');
    const parsed = parseYouTubeUrl(token);
    if (!firstLink) firstLink = { token, parsed };
    if (parsed.ok) {
      youtube = { token, parsed };
      break;
    }
  }
  const chosen = youtube || firstLink;
  if (chosen) {
    out.url = chosen.token;
    if (chosen.parsed.ok) out.video = chosen.parsed;
    else out.urlError = chosen.parsed.error;
    rest = rest.replace(chosen.token, ' ');
  }
  rest = rest.replace(/[ \t]+/g, ' ').replace(/ ?\n ?/g, '\n').trim();

  let typed = null;
  const tm = FREE_COLON_TIME.exec(rest) || FREE_UNIT_TIME.exec(rest);
  if (tm) {
    const parsed = parseTimestamp(tm[2]);
    if (parsed.ok && parsed.seconds !== null) {
      typed = parsed.seconds;
      const start = tm.index + tm[1].length;
      const end = start + tm[2].length;
      const before = rest.slice(0, start);
      const after = rest.slice(end);
      if (/^[\s[(]*$/.test(before)) {
        rest = after.replace(/^[\s\])]*[-–—:|]*\s*/, '');
      } else if (/^[\s\]).]*$/.test(after)) {
        rest = before.replace(/\s*(?:[-–—:|]+|\bat|@)?[\s[(]*$/i, '');
      }
    }
  }

  const urlTimestamp = out.video ? out.video.urlTimestamp : null;
  if (typed !== null) {
    out.timestampSeconds = typed;
    out.timestampSource = 'typed';
    if (urlTimestamp !== null && urlTimestamp !== typed) out.conflict = { typed, link: urlTimestamp, saved: 'typed' };
  } else if (urlTimestamp !== null) {
    out.timestampSeconds = urlTimestamp;
    out.timestampSource = 'link';
  }
  out.noteText = rest.trim();
  return out;
}
