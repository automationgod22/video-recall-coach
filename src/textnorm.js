// Text comparison helpers. Stored text is never changed by these; they only build
// comparison keys so that "Seed  FIXED" and "seed fixed" count as the same wording.

import crypto from 'node:crypto';

export function sha256(text) {
  return crypto.createHash('sha256').update(String(text), 'utf8').digest('hex');
}

/** Key used to spot a repeated note: case, spacing and Unicode form do not matter. */
export function dedupeText(text) {
  return String(text).normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim();
}

/** Like dedupeText, and also treats curly quotes and long dashes as plain ones. */
export function looseText(text) {
  return String(text)
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[‘’‚‛′]/g, "'")
    .replace(/[“”„″]/g, '"')
    .replace(/[‐-―−]/g, '-')
    .replace(/\s+/g, ' ')
    .trim();
}

const EDGE_PUNCTUATION = /^[\s"'`.,;:!?()[\]\-…]+|[\s"'`.,;:!?()[\]\-…]+$/g;

/** True when needle (minus outer quotes and punctuation) appears in haystack. */
export function containsLoose(haystack, needle) {
  const n = looseText(needle).replace(EDGE_PUNCTUATION, '');
  if (!n) return false;
  return looseText(haystack).includes(n);
}

/** Letters and digits only, lower-case. "Comfy UI" and "ComfyUI" give the same key. */
export function alnumKey(text) {
  return String(text)
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, '');
}

/** Cleans text typed by the learner without changing the wording. */
export function cleanText(value, maxLength) {
  const s = String(value === null || value === undefined ? '' : value)
    .normalize('NFC')
    .replace(/\r\n?/g, '\n')
    .replace(/\u0000/g, '')
    .trim();
  if (maxLength && s.length > maxLength) return s.slice(0, maxLength);
  return s;
}

export function escapeHtml(text) {
  return String(text).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/** Constant-time string comparison (compares SHA-256 digests, so length does not leak). */
export function safeEqual(a, b) {
  const da = crypto.createHash('sha256').update(String(a), 'utf8').digest();
  const db = crypto.createHash('sha256').update(String(b), 'utf8').digest();
  return crypto.timingSafeEqual(da, db);
}
