-- Video Recall Coach: initial schema.
-- One SQLite file is the only store. All event timestamps are UTC ISO-8601 strings.
-- "Days" (due_day, review_day, local_day) are learner-local calendar days, 'YYYY-MM-DD'.

CREATE TABLE meta (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

-- One row per YouTube video that has at least one note.
CREATE TABLE videos (
  video_id     TEXT PRIMARY KEY,
  title        TEXT,
  title_source TEXT CHECK (title_source IN ('learner', 'fetched')),
  created_at   TEXT NOT NULL
);

-- A note is the learner's own wording. It is complete when it has a video,
-- a timestamp (0 is a real timestamp, NULL means missing) and text.
-- Only complete notes get a card. Everything else is a draft.
CREATE TABLE notes (
  id                 INTEGER PRIMARY KEY AUTOINCREMENT,
  video_id           TEXT REFERENCES videos (video_id),
  original_url       TEXT,
  timestamp_seconds  INTEGER CHECK (timestamp_seconds IS NULL OR timestamp_seconds >= 0),
  text               TEXT NOT NULL DEFAULT '',
  topic              TEXT,
  capture_source     TEXT NOT NULL CHECK (capture_source IN ('web', 'import', 'telegram')),
  client_request_id  TEXT UNIQUE,
  telegram_update_id INTEGER UNIQUE,
  dedupe_key         TEXT UNIQUE,
  is_complete        INTEGER GENERATED ALWAYS AS (
                       video_id IS NOT NULL
                       AND timestamp_seconds IS NOT NULL
                       AND length(trim(text)) > 0
                     ) VIRTUAL,
  needs_detail       INTEGER NOT NULL DEFAULT 0,
  detail_suggestion  TEXT,
  created_at         TEXT NOT NULL,
  created_local_day  TEXT NOT NULL,
  updated_at         TEXT NOT NULL
);
CREATE INDEX notes_video ON notes (video_id);

-- One card per note. The card also carries its own review schedule.
CREATE TABLE cards (
  id                  INTEGER PRIMARY KEY AUTOINCREMENT,
  note_id             INTEGER NOT NULL UNIQUE REFERENCES notes (id) ON DELETE CASCADE,
  question            TEXT NOT NULL,
  question_type       TEXT,
  reference_answer    TEXT NOT NULL,
  essential_points    TEXT NOT NULL,              -- JSON: [{"point": "...", "source_quote": "..."}]
  optional_points     TEXT NOT NULL DEFAULT '[]', -- JSON: ["..."]
  explanation         TEXT NOT NULL DEFAULT '',
  topic               TEXT,
  skill               TEXT,
  status              TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'suspended')),
  origin              TEXT NOT NULL,              -- 'model:<name>', 'demo-adapter' or 'learner'
  human_edited        INTEGER NOT NULL DEFAULT 0,
  edit_version        INTEGER NOT NULL DEFAULT 0, -- +1 on every human edit
  needs_review        INTEGER NOT NULL DEFAULT 0, -- 1 when the note changed after the card was written
  needs_review_reason TEXT,
  source_note_hash    TEXT NOT NULL,
  level               INTEGER NOT NULL DEFAULT 0 CHECK (level BETWEEN 0 AND 4),
  interval_days       INTEGER NOT NULL DEFAULT 1,
  due_day             TEXT NOT NULL,
  last_grade          TEXT CHECK (last_grade IN ('correct', 'partial', 'needs_practice')),
  last_graded_by      TEXT CHECK (last_graded_by IN ('model', 'learner')),
  last_reviewed_at    TEXT,
  last_review_day     TEXT,
  created_at          TEXT NOT NULL,
  updated_at          TEXT NOT NULL
);
CREATE INDEX cards_due ON cards (status, due_day);

-- Background card generation. At most one open job per note.
CREATE TABLE jobs (
  id                INTEGER PRIMARY KEY AUTOINCREMENT,
  kind              TEXT NOT NULL CHECK (kind IN ('generate_card')),
  note_id           INTEGER NOT NULL REFERENCES notes (id) ON DELETE CASCADE,
  status            TEXT NOT NULL CHECK (status IN ('queued', 'running', 'succeeded', 'failed', 'needs_detail', 'skipped')),
  force             INTEGER NOT NULL DEFAULT 0,   -- 1 when the learner asked to regenerate
  base_edit_version INTEGER,                      -- card edit_version when a forced job was queued
  attempts          INTEGER NOT NULL DEFAULT 0,
  max_attempts      INTEGER NOT NULL DEFAULT 5,
  next_run_at       TEXT NOT NULL,
  last_error        TEXT,
  result_note       TEXT,
  created_at        TEXT NOT NULL,
  updated_at        TEXT NOT NULL
);
CREATE UNIQUE INDEX jobs_one_open_per_note ON jobs (note_id) WHERE status IN ('queued', 'running');
CREATE INDEX jobs_queue ON jobs (status, next_run_at);

-- A review session holds a fixed set of cards. At most one session is active.
CREATE TABLE review_sessions (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  kind         TEXT NOT NULL CHECK (kind IN ('scheduled', 'practice')),
  status       TEXT NOT NULL CHECK (status IN ('active', 'completed', 'abandoned')),
  local_day    TEXT NOT NULL,
  created_at   TEXT NOT NULL,
  completed_at TEXT
);
CREATE UNIQUE INDEX review_sessions_one_active ON review_sessions (status) WHERE status = 'active';

CREATE TABLE session_items (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id INTEGER NOT NULL REFERENCES review_sessions (id) ON DELETE CASCADE,
  position   INTEGER NOT NULL,
  card_id    INTEGER NOT NULL REFERENCES cards (id) ON DELETE CASCADE,
  UNIQUE (session_id, position),
  UNIQUE (session_id, card_id)
);

-- One attempt per session item. The final grade and the scheduling change
-- (prev_* -> new_*) are written in the same transaction as the card update.
CREATE TABLE attempts (
  id                 INTEGER PRIMARY KEY AUTOINCREMENT,
  session_item_id    INTEGER NOT NULL UNIQUE REFERENCES session_items (id) ON DELETE CASCADE,
  session_id         INTEGER NOT NULL REFERENCES review_sessions (id) ON DELETE CASCADE,
  card_id            INTEGER NOT NULL REFERENCES cards (id) ON DELETE CASCADE,
  note_id            INTEGER NOT NULL,
  kind               TEXT NOT NULL CHECK (kind IN ('scheduled', 'practice')),
  submission_id      TEXT UNIQUE,
  answer_text        TEXT NOT NULL DEFAULT '',
  dont_know          INTEGER NOT NULL DEFAULT 0,
  submitted_at       TEXT NOT NULL,
  review_day         TEXT NOT NULL,
  question_snapshot  TEXT NOT NULL,
  rubric_snapshot    TEXT NOT NULL,   -- JSON: {reference_answer, essential_points, optional_points, explanation}
  grading_status     TEXT NOT NULL CHECK (grading_status IN ('pending', 'graded', 'ambiguous', 'unavailable', 'not_needed')),
  model_name         TEXT,
  model_verdict      TEXT,
  model_feedback     TEXT,            -- JSON: what the model returned, kept for the record
  model_error        TEXT,
  model_responded_at TEXT,
  final_grade        TEXT CHECK (final_grade IN ('correct', 'partial', 'needs_practice')),
  graded_by          TEXT CHECK (graded_by IN ('model', 'learner')),
  point_results      TEXT,            -- JSON: [{"index": 0, "status": "covered|missing|contradicted"}]
  got_right          TEXT,
  finalized_at       TEXT,
  schedule_applied   INTEGER NOT NULL DEFAULT 0,
  prev_level         INTEGER,
  prev_due_day       TEXT,
  new_level          INTEGER,
  new_due_day        TEXT,
  new_interval_days  INTEGER,
  voided_at          TEXT             -- set when the session was ended before this attempt got a grade
);
CREATE INDEX attempts_card ON attempts (card_id, id);

-- Reminder idempotency: at most one claim per learner and local day.
CREATE TABLE reminder_claims (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  learner      TEXT NOT NULL DEFAULT 'default',
  local_day    TEXT NOT NULL,
  request_id   TEXT NOT NULL,
  due_count    INTEGER NOT NULL,
  message_text TEXT NOT NULL,
  message_html TEXT NOT NULL,
  status       TEXT NOT NULL CHECK (status IN ('claimed', 'sent')),
  claimed_at   TEXT NOT NULL,
  confirmed_at TEXT,
  delivery_ref TEXT,
  UNIQUE (learner, local_day)
);

-- Every Telegram update the app has answered, so a retry gets the same answer.
CREATE TABLE telegram_updates (
  update_id    INTEGER PRIMARY KEY,
  note_id      INTEGER,
  status       TEXT NOT NULL,
  reply_text   TEXT NOT NULL,
  reply_html   TEXT NOT NULL,
  processed_at TEXT NOT NULL
);
