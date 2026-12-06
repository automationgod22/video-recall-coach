// Plain line logging to the console and, when a folder is given, to logs/vrc.log.
// Secrets never go through here on purpose: callers log IDs and messages, not headers.
// As a second line of defence every line is scrubbed for anything that looks like a key.

import fs from 'node:fs';
import path from 'node:path';

const MAX_LOG_BYTES = 2 * 1024 * 1024;

export function createRedactor(secrets = []) {
  const literal = secrets.filter((s) => typeof s === 'string' && s.length >= 6);
  return (text) => {
    let out = String(text);
    for (const secret of literal) out = out.split(secret).join('***');
    return out
      .replace(/\b(Bearer)\s+[A-Za-z0-9._~+/=-]{8,}/gi, '$1 ***')
      .replace(/\bsk-[A-Za-z0-9_-]{8,}/g, 'sk-***')
      .replace(/\b(\d{6,12}):[A-Za-z0-9_-]{30,}\b/g, '$1:***');
  };
}

export function createLogger({ dir = null, secrets = [], quiet = false } = {}) {
  const redact = createRedactor(secrets);
  let file = null;
  if (dir) {
    try {
      fs.mkdirSync(dir, { recursive: true });
      file = path.join(dir, 'vrc.log');
    } catch {
      file = null;
    }
  }

  function write(level, event, fields) {
    const parts = [];
    for (const [key, value] of Object.entries(fields || {})) {
      if (value === undefined || value === null || value === '') continue;
      const text = typeof value === 'string' ? value : JSON.stringify(value);
      parts.push(`${key}=${/\s/.test(text) ? JSON.stringify(text) : text}`);
    }
    const line = redact(`${new Date().toISOString()} ${level.padEnd(5)} ${event}${parts.length ? ` ${parts.join(' ')}` : ''}`);
    if (!quiet) {
      if (level === 'ERROR' || level === 'WARN') console.error(line);
      else console.log(line);
    }
    if (file) {
      try {
        if (fs.existsSync(file) && fs.statSync(file).size > MAX_LOG_BYTES) fs.renameSync(file, `${file}.1`);
        fs.appendFileSync(file, `${line}\n`);
      } catch {
        // Logging must never break the app.
      }
    }
  }

  return {
    redact,
    info: (event, fields) => write('INFO', event, fields),
    warn: (event, fields) => write('WARN', event, fields),
    error: (event, fields) => write('ERROR', event, fields),
  };
}
