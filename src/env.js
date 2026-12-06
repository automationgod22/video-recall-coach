// Minimal .env reader: KEY=VALUE lines, '#' comments, optional single or double quotes.
// Values that are already set in the real environment win over the file.

import fs from 'node:fs';

export function parseEnvFile(text) {
  const out = {};
  for (const rawLine of String(text).split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim().replace(/^export\s+/, '');
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
    let value = line.slice(eq + 1).trim();
    const quoted = /^(['"])(.*)\1$/.exec(value);
    if (quoted) {
      value = quoted[2];
    } else {
      const hash = value.search(/\s#/);
      if (hash >= 0) value = value.slice(0, hash).trim();
    }
    out[key] = value;
  }
  return out;
}

/** Returns a new env object: file values first, real environment values on top. */
export function loadEnv(filePath, baseEnv = process.env) {
  let fromFile = {};
  let found = false;
  try {
    fromFile = parseEnvFile(fs.readFileSync(filePath, 'utf8'));
    found = true;
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
  }
  const merged = { ...fromFile };
  for (const [key, value] of Object.entries(baseEnv)) {
    if (value !== undefined && value !== '') merged[key] = value;
  }
  return { env: merged, found };
}
