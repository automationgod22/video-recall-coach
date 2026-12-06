# Export format

**Settings → Download export (JSON)** (or `GET /api/export`, or every backup) writes one UTF-8 JSON document with everything you created. It is meant to be read by people and other tools, and to outlive this app. Built by `buildExport` in [`src/exporter.js`](../src/exporter.js).

To restore the app itself, use the `.db` file of a backup (see "Backup and recovery" in the README). The app does not read this JSON back in.

## Top level

| Field | Meaning |
|---|---|
| `format` | Always `"video-recall-coach-export"`. |
| `version` | Format version, currently `1`. A later version only adds fields. |
| `exported_at` | When the export was made (ISO 8601, UTC). |
| `timezone` | The timezone that defines the calendar days below, e.g. `"Asia/Kolkata"`. |
| `counts` | Number of `videos`, `notes`, `cards`, `sessions`, `attempts`. |
| `videos`, `notes`, `cards`, `sessions`, `attempts` | The lists below, oldest first. |

Conventions: instants (`..._at`) are ISO 8601 in UTC. Days (`..._day`) are `YYYY-MM-DD` in `timezone`. Timestamps inside a video are whole seconds (`timestamp_seconds`) plus a label (`"07:40"`). `null` means "not set", which is different from `0` (a real 00:00).

## videos

| Field | Meaning |
|---|---|
| `video_id` | YouTube video id. |
| `url` | `https://www.youtube.com/watch?v=<id>` |
| `title` | Tutorial title, if known. |
| `title_source` | `learner` (you typed it) or `fetched` (looked up through YouTube's public oEmbed address; no account, cookies or API key). |
| `created_at` | First time a note used this video. |

## notes

Your own words, exactly as saved.

| Field | Meaning |
|---|---|
| `id` | Note id. |
| `video_id`, `original_url` | The video, and the link exactly as you pasted it. |
| `timestamp_seconds`, `timestamp_label` | The moment in the video. `null` = missing (the note is a draft). |
| `open_at_timestamp_url` | Link that opens the video at that moment. |
| `text` | The note. |
| `topic` | Optional topic. |
| `is_draft` | `true` while the link, timestamp or text is missing. Drafts never get a question. |
| `needs_detail`, `detail_suggestion` | The note was too vague for a question, and what to add. |
| `capture_source` | `web`, `import` or `telegram`. |
| `created_at`, `created_local_day`, `updated_at` | When it was saved and last changed. |

## cards

One question per note.

| Field | Meaning |
|---|---|
| `id`, `note_id` | Card id and the note it was written from. |
| `question`, `question_type` | The question, and its kind (`decision`, `diagnose`, `predict`, `order`, `next_step`). |
| `reference_answer` | A short correct answer. |
| `essential_points` | List of `{ "point", "source_quote" }`. Each point must be in a correct answer; `source_quote` is copied word for word from the note. |
| `optional_points` | Nice to have, never required. |
| `explanation` | Why it matters, grounded in the note. |
| `topic`, `skill` | Labels. |
| `status` | `active` or `suspended`. |
| `origin` | Who wrote it: `model:<name>`, `learner`, or `demo-adapter`. |
| `human_edited` | `true` once you edited it. Background retries never overwrite such a card. |
| `needs_review` | `true` when the note changed after the card was written. |
| `schedule` | `level`, `interval_days`, `due_day`, `last_grade`, `last_graded_by`, `last_reviewed_at`, `last_review_day`. See [scheduling.md](scheduling.md). |
| `created_at`, `updated_at` | |

## sessions

| Field | Meaning |
|---|---|
| `id`, `kind` | `scheduled` (moves due dates) or `practice` (never does). |
| `status` | `active`, `completed` or `abandoned`. |
| `local_day`, `created_at`, `completed_at` | |
| `card_ids` | The questions, in the order they were asked. |

## attempts

One per answered question.

| Field | Meaning |
|---|---|
| `id`, `session_id`, `card_id`, `note_id`, `kind` | |
| `answer_text`, `dont_know` | What you wrote, or that you chose "I don't know". |
| `submitted_at`, `review_day` | When you answered; `review_day` is the local day used for scheduling. |
| `question`, `rubric` | The question and answer key exactly as they were when you answered (later edits do not rewrite history). |
| `final_grade` | `correct`, `partial`, `needs_practice`, or `null` while waiting for a grade. |
| `graded_by` | `model` or `learner`. |
| `point_results` | Per essential point: covered, missing or contradicted. |
| `got_right` | The sentence shown under "What you got right". |
| `finalized_at` | When the grade became final. |
| `model` | `{ "name", "verdict", "responded_at" }`. A verdict that arrived after you graded yourself is kept here but was never applied. |
| `schedule_change` | For scheduled reviews: `{ from_due_day, to_due_day, from_level, to_level, interval_days }`. `null` for practice. |
| `voided_at` | Set only when a session was ended early before this answer got a grade. A voided attempt never changed the schedule. |

## Example (shortened)

```json
{
  "format": "video-recall-coach-export",
  "version": 1,
  "exported_at": "2026-12-06T03:40:00.000Z",
  "timezone": "Asia/Kolkata",
  "counts": { "videos": 1, "notes": 1, "cards": 1, "sessions": 1, "attempts": 1 },
  "notes": [
    {
      "id": 2,
      "video_id": "VRCdemo0001",
      "timestamp_seconds": 460,
      "timestamp_label": "07:40",
      "open_at_timestamp_url": "https://www.youtube.com/watch?v=VRCdemo0001&t=460s",
      "text": "When comparing two prompts, keep the seed and other generation settings fixed. Change only the prompt, otherwise I cannot tell what affected the image.",
      "is_draft": false,
      "capture_source": "import"
    }
  ],
  "attempts": [
    {
      "answer_text": "Same seed aur baaki generation settings same rakhunga. Sirf prompt change karunga.",
      "review_day": "2026-12-06",
      "final_grade": "correct",
      "graded_by": "model",
      "schedule_change": { "from_due_day": "2026-12-06", "to_due_day": "2026-12-09", "from_level": 0, "to_level": 1, "interval_days": 3 }
    }
  ]
}
```

The example uses the demonstration fixture: `VRCdemo0001` is a placeholder id, not a real video.
