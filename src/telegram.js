// Telegram capture. n8n receives the message, checks the chat, and posts
// { update_id, chat_id, text } here. The app parses it with the same code the web
// form uses, saves the note, and returns the reply n8n should send back.
// A retried update_id gets the stored reply and never creates a second note.

import { get, run, tx } from './db.js';
import { formatTimestamp, parseTelegramMessage } from './shared/youtube.js';
import { escapeHtml } from './textnorm.js';
import { HttpError, badRequest } from './errors.js';
import { createNote, getNoteView } from './notes.js';

const HELP =
  'Send one message with a YouTube link, a timestamp and your note.\n' +
  'Example: https://youtu.be/VIDEOID?t=460 keep the seed fixed when comparing prompts\n' +
  'A link copied "at current time" already contains the timestamp. You can also type it, for example 07:40.';

function excerpt(text, max = 120) {
  const flat = String(text).replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

function noteLink(app, noteId) {
  return app.config.publicBaseUrlProblem ? null : `${app.config.publicBaseUrl}/#/note/${noteId}`;
}

function buildReply(app, parsed, result) {
  const note = getNoteView(app, result.noteId);
  const link = noteLink(app, note.id);
  const lines = [];
  const html = [];
  const add = (text, bold = false) => {
    lines.push(text);
    html.push(bold ? `<b>${escapeHtml(text)}</b>` : escapeHtml(text));
  };

  if (!result.created && result.duplicate === 'content') {
    add(`Already saved at ${note.timestamp_label}. Nothing was added.`, true);
    add(`“${excerpt(note.text)}”`);
    return { status: 'duplicate', lines, html };
  }
  if (note.is_complete) {
    add(`Saved at ${note.timestamp_label}.`, true);
    add(`“${excerpt(note.text)}”`);
    if (parsed.conflict) {
      add(`You typed ${formatTimestamp(parsed.conflict.typed)} and the link says ${formatTimestamp(parsed.conflict.link)}. Saved ${formatTimestamp(parsed.conflict.typed)}.`);
    }
    add(app.llm.isConfigured() ? 'Its card is being written. First review: tomorrow.' : 'Card generation is pending: the language model is not set up yet.');
    return { status: 'saved', lines, html };
  }

  add('Saved as a draft. It will not be reviewed until it is complete.', true);
  if (note.text) add(`“${excerpt(note.text)}”`);
  const fixes = [];
  if (!note.video_id) {
    fixes.push(parsed.url ? 'The link is not a YouTube video link. Send a youtube.com/watch, youtu.be or Shorts link.' : 'No YouTube link found. Include the video link in the message.');
  }
  if (note.timestamp_seconds === null) fixes.push('No timestamp found. Type one such as 07:40, or copy the link "at current time".');
  if (!note.text) fixes.push('No note text found. Add a few words about the technique.');
  for (const fix of fixes) add(fix);
  if (link) {
    lines.push(`Complete it here: ${link}`);
    html.push(`<a href="${escapeHtml(link).replace(/"/g, '&quot;')}">Complete it here</a>`);
  } else {
    add('Complete it in the app: Library, filter Drafts.');
  }
  return { status: 'draft', lines, html };
}

export function captureFromTelegram(app, body) {
  const { db, clock, config } = app;
  const updateId = Number(body && body.update_id);
  if (!Number.isSafeInteger(updateId)) throw badRequest('missing_update_id', 'update_id (the Telegram update id) is required.', { field: 'update_id' });
  const chatId = body && body.chat_id !== undefined && body.chat_id !== null ? String(body.chat_id) : '';
  if (config.telegramAllowedChatIds.length && !config.telegramAllowedChatIds.includes(chatId)) {
    throw new HttpError(403, 'chat_not_allowed', 'This chat is not in VRC_TELEGRAM_ALLOWED_CHAT_IDS.');
  }
  const text = typeof (body && body.text) === 'string' ? body.text : '';

  return tx(db, () => {
    const seen = get(db, 'SELECT * FROM telegram_updates WHERE update_id = ?', updateId);
    if (seen) {
      return { status: seen.status, duplicate_update: true, note_id: seen.note_id, reply_text: seen.reply_text, reply_html: seen.reply_html };
    }

    let status;
    let noteId = null;
    let replyText;
    let replyHtml;
    const trimmed = text.trim();
    if (!trimmed || /^\/(start|help)\b/i.test(trimmed)) {
      status = trimmed ? 'help' : 'rejected';
      replyText = trimmed ? HELP : `That message had no text. ${HELP}`;
      replyHtml = escapeHtml(replyText);
    } else {
      const parsed = parseTelegramMessage(trimmed);
      try {
        const result = createNote(app, {
          url: parsed.url || '',
          timestamp: parsed.timestampSeconds,
          text: parsed.noteText,
          source: 'telegram',
          telegramUpdateId: updateId,
        });
        noteId = result.noteId;
        const reply = buildReply(app, parsed, result);
        status = reply.status;
        replyText = reply.lines.join('\n');
        replyHtml = reply.html.join('\n');
      } catch (err) {
        if (!(err instanceof HttpError) || err.status >= 500) throw err;
        status = 'rejected';
        replyText = `Not saved: ${err.message}`;
        replyHtml = escapeHtml(replyText);
      }
    }
    run(
      db,
      'INSERT INTO telegram_updates (update_id, note_id, status, reply_text, reply_html, processed_at) VALUES (?, ?, ?, ?, ?, ?)',
      updateId,
      noteId,
      status,
      replyText,
      replyHtml,
      clock.now().toISOString(),
    );
    app.log.info('telegram.update', { update: updateId, status, note: noteId });
    return { status, duplicate_update: false, note_id: noteId, reply_text: replyText, reply_html: replyHtml };
  });
}
