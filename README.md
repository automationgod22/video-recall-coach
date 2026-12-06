# Video Recall Coach

A small app for remembering what you learn from YouTube tutorials (ComfyUI, n8n, audio, editing, AI tools).

1. **Capture**: while you watch, save a technique with its link and timestamp in about 15 seconds.
2. **Review**: each day, answer up to three short practical questions in your own words (English, Hindi or Hinglish) before you see the solution.
3. **Revisit**: the app says what you remembered, which important step you missed, and gives you a "Watch from 07:40" link to the exact moment.

Everything stays on your computer in one SQLite file. A language model behind your LiteLLM proxy writes the questions and checks the answers. When the model is not available, notes are still saved and you grade yourself.

---

## Quick start (Windows)

You need **Node.js 22.13 or newer**. Nothing else to install: the app has no dependencies.

Open PowerShell in this folder and run:

```powershell
.\start.ps1
```

or double-click **`Start Video Recall Coach.cmd`**. The app opens at **http://127.0.0.1:8791**. Stop it with Ctrl+C in its window.

The first start creates `.env` from `.env.example`. Until a model is set up (see "Language model" below), notes are saved and wait for their questions, and you can write a question yourself on the note's page.

## Try the whole loop in five minutes (demo mode)

Demo mode uses its own database (`data\demo.db`), its own port (8792), a clock you can move forward, and a built-in stand-in for the model. **Your real notes and schedule are never touched.**

```powershell
.\start.ps1 -Demo -Fresh
```

`-Fresh` starts with an empty demo database. A bar at the top says **Demo mode**.

1. **Capture → Paste many lines → Fill in the demo notes → Import.** Three demonstration notes are saved with their questions. (They are made-up test content, not a transcript of a real video; the video id `VRCdemo0001` does not play on YouTube.)
2. **Today** says "Nothing due today" and when the first review is. New questions are due the day after you save the note.
3. Click **+1 day** in the demo bar. Today now offers **Review 3 questions**.
4. Answer in your own words. Try these for the seed question:
   - `Same seed aur baaki generation settings same rakhunga. Sirf prompt change karunga.` gives **Correct**.
   - `Change the seed every time, then compare the prompts.` gives **Needs practice**, although it mentions the seed.
   Enter makes a new line; **Ctrl+Enter** checks the answer; **I don't know** is always there.
5. After each answer you see what you got right, the step you missed, the source note with **Watch from 07:40**, and the next review date. At the end, a summary lists what to practise and one small exercise.
6. **Simulate outage** in the demo bar, then save a note under **Capture → One note**. It says "Card generation pending". Click **End outage**, then **Retry now** on Today: the card appears, nothing is duplicated.
7. **Library**: search for `seed`, open a note, and see why and when it is due.

To start over, run `.\start.ps1 -Demo -Fresh` again. To use a real model in demo mode: `.\start.ps1 -Demo -Live`.

## Daily use

**While watching a tutorial (Capture → One note):** in YouTube, use Share → "Start at" (or right-click the video → "Copy video URL at current time") and paste the link. The timestamp fills itself in. Type the technique in your own words and press **Save note** (or Ctrl+Enter). The app remembers the last tutorial: the **Same tutorial** button fills in its link, so the next note needs only a timestamp and text.

- Links that work: `youtube.com/watch?v=…`, `youtu.be/…`, `youtube.com/shorts/…`, with or without `t=`, `start=` or `#t=`.
- Timestamps: `460`, `07:40`, `1:02:03`, `7m40s`. 00:00 is a real time; an empty field means "missing".
- If the typed time and the link disagree, the app says which one it will save before you save.
- Anything incomplete is kept as a **draft**. Drafts never become questions until you complete them.

**Several notes at once (Capture → Paste many lines):** one line per note, each starting with its time. **Check lines** shows what will be saved and marks bad lines; good lines keep your exact wording. Importing the same lines twice adds nothing.

**Review (Today):** one question at a time. The answer and the clip stay hidden until you check your answer or choose "I don't know". You can stop and continue later, on another device too: the same questions come back, nothing is counted twice.

**Keyboard:** `T` Today, `C` Capture, `L` Library, `/` search, `Ctrl+Enter` save or check, `N` next question. Plain Enter in an answer box only starts a new line.

**Library:** search note text, topic, tutorial title and questions. Filters: Due, Needs detail, Needs practice, Drafts, and more. Each note shows its question, why it is due, and every past answer.

## Language model (LiteLLM)

The app talks to any OpenAI-compatible endpoint. A LiteLLM proxy usually listens on `http://127.0.0.1:4000` and needs a key. In `.env`:

```
VRC_LLM_MODE=litellm
LITELLM_BASE_URL=http://127.0.0.1:4000/v1
LITELLM_MODEL=<a model name your proxy offers>
LITELLM_API_KEY=<a LiteLLM key>
```

Type the key into `.env` yourself; the app never prints or logs it. Then check it:

```powershell
npm run llm-check
```

This lists the models your proxy offers, writes questions for the three demonstration notes, tests that an instruction hidden inside a note is ignored, and grades four sample answers (Hinglish correct, partial, wrong with a tempting keyword, confidently wrong). It works in a temporary copy, so your notes are not touched. It is a smoke test on demonstration notes, not a measure of quality on your own notes.

How the model is used safely:

- Your note is sent as data, separate from the instructions, and the model is told never to follow instructions inside it.
- Every question it writes is checked before it is stored: each essential point must quote your note word for word, and the card may not add links, timestamps, numbers or tool names that are not in your note. A card that fails is sent back with the reason, at most three times, then retried later.
- A vague note ("great trick here") is not turned into a question. It goes to **Needs detail** with a concrete suggestion of what to add.
- Grading: the model reports, point by point, what your answer covered, missed or contradicted, quoting your answer. The app turns that into Correct, Partial or Needs practice. A keyword in a contradicting answer earns nothing. If the model is unsure or unavailable, you grade yourself, and the app records who graded.
- If the model is down, saving still works. Questions are written later: automatic retries after 30 seconds, 2, 10 and 30 minutes, then every 2 hours, or **Retry now** on Today.

Reasoning models: if a model spends its whole budget thinking, raise `LITELLM_MAX_TOKENS` or set `LITELLM_EXTRA_BODY={"reasoning_effort":"low"}`. All settings are explained in `.env.example`.

## Telegram capture and daily reminder (n8n)

Two importable workflows are in [`n8n/`](n8n/), with step-by-step setup in [`n8n/README.md`](n8n/README.md):

- **Telegram capture**: send your bot one message, `https://youtu.be/VIDEOID?t=460 keep the seed fixed`, and it replies "Saved at 07:40." or says exactly what is missing.
- **Daily reminder**: at 08:00 India time, one message if questions are due, with a link to Today. Never more than one a day, even if n8n restarts.

Both stay off until you configure them: reminders need `VRC_NOTIFICATIONS_ENABLED=true` and a phone-reachable `VRC_PUBLIC_BASE_URL`. A reminder never contains a localhost link. You need a **new** bot from @BotFather; do not reuse a bot that another workflow listens to.

## Phone access (private, over Tailscale)

By default the app listens on 127.0.0.1: only this computer can open it. Run the app on **one** computer only; open it from your other computer and your phone. (Two copies would be two separate sets of notes.)

**Option A (recommended): `tailscale serve`.** The app stays on 127.0.0.1 and Tailscale gives it a private HTTPS address inside your tailnet.

1. Make an access token: `.\start.ps1 -NewToken` (it goes into `.env` and is not shown).
2. Run `tailscale serve --bg 8791`. The first time, Tailscale may ask you to enable HTTPS certificates for your tailnet. `tailscale serve status` shows the address, like `https://my-pc.<your-tailnet>.ts.net`.
3. In `.env`:
   ```
   VRC_ALLOWED_HOSTS=my-pc.<your-tailnet>.ts.net
   VRC_PUBLIC_BASE_URL=https://my-pc.<your-tailnet>.ts.net
   ```
4. Restart the app. On the phone (with the Tailscale app connected) open that address and sign in once with the token. The sign-in lasts 30 days on that device. Once a token is set, every browser signs in once, also on this PC.

If typing a long token on the phone is awkward, you may write your own instead: at least 16 characters, for example four random words.

**Option B: listen on the network.** Set `VRC_HOST=0.0.0.0` and a token (the app refuses to start without one), then open `http://100.x.y.z:8791` (your PC's Tailscale address, shown by `tailscale ip -4`) and sign in. This also opens the sign-in page to devices on your home Wi-Fi; the token keeps them out. If Windows asks whether Node.js may use networks, allow private networks only.

Never forward the port on your router or publish the app; no public deployment is needed.

## Backup and recovery

- **Settings → Make a backup now**, or `npm run backup` (works while the app runs). Each backup writes two files to `backups\`: `vrc-YYYYMMDD-HHMMSS.db`, a complete copy of the database, and a `.json` export.
- **Settings → Download export (JSON)**: everything you created in one readable file, documented in [`docs/export-format.md`](docs/export-format.md).
- Copy the `backups` folder to another disk or computer now and then. A backup on the same disk does not survive a disk failure.

**To restore a backup:**

1. Stop the app (Ctrl+C in its window).
2. In `data\`, move `recall.db` and, if they exist, `recall.db-wal` and `recall.db-shm` into a new folder, for example `data\before-restore\`. Keep them until you are sure. (The `-wal` and `-shm` files belong to the old database and must not stay next to the restored one.)
3. Copy the backup `.db` file to `data\recall.db`.
4. Start the app.

The app restores from the `.db` file; it does not read the JSON export back in.

**If the app does not start**, its window says why: a setting in `.env` that needs fixing, the port being in use (another copy is already running; the message says so), or Node.js being too old.

## How due dates work

- A new question is due the day after you saved the note.
- **Correct**: next review in 3, then 7, 14 and 30 days (it stays at 30).
- **Partial**: back tomorrow, progress kept.
- **Needs practice** or **I don't know**: back tomorrow, start again at 3 days.
- Practice never moves a due date. Watching the clip does not count as remembering.
- Days follow the calendar in `Asia/Kolkata` (`VRC_TIMEZONE`); an answer at 23:59 and one at 00:01 belong to different days.

Full rule, a worked example and the near-midnight case: [`docs/scheduling.md`](docs/scheduling.md).

## Tests

```powershell
npm test
```

106 automated tests (about 3 seconds, no network). They start the real app with a temporary database and a fixed clock and go through the normal entry points: importing the demonstration notes twice, writing one card per note, moving to the next day, Hinglish/partial/wrong answers, refresh and double submit, near-midnight dates, the model being offline, a hand-edited card surviving a background retry, a vague note, reminders sent twice on one day and on a day with nothing due, a restart with the data intact, and access rules. The model is replaced by a fake OpenAI-compatible server or the deterministic demo adapter, and the reminder sender by a stub. **These tests prove the app's logic, not the quality of a real model, and they send no Telegram message.**

```powershell
npm run n8n-check
```

Runs both n8n workflow files in a throwaway n8n container (made from your local `n8nio/n8n` image and removed afterwards) against a fake Telegram server and a temporary copy of the app. Takes a few minutes; needs Docker Desktop. It does not touch your own n8n or Telegram.

```powershell
npm run llm-check
```

Checks your real model (needs `LITELLM_MODEL` and `LITELLM_API_KEY` in `.env`).

## Files

| Path | What it is |
|---|---|
| `start.ps1`, `Start Video Recall Coach.cmd` | Start the app (`-Demo`, `-Fresh`, `-Live`, `-NoBrowser`, `-Port`, `-NewToken`). |
| `.env.example` | Every setting, explained. Copied to `.env` (never committed). |
| `src/` | The server: `server.js` (command line), `scheduler.js` (due dates), `review.js` (sessions and grading), `notes.js` (capture and library), `cards.js`, `jobs.js` (background card writing), `llm/` (LiteLLM client, prompts, output checks, demo adapter), `telegram.js`, `reminders.js`, `exporter.js`, `http.js` (access rules). |
| `src/shared/youtube.js` | Link and timestamp parsing, shared with the browser. |
| `public/` | The web app (plain JavaScript, no build step). |
| `migrations/` | Database schema. |
| `fixtures/demo-notes.json` | The three demonstration notes and sample answers. |
| `tests/` | Automated tests and test helpers. |
| `n8n/` | The two workflows and their setup guide. |
| `scripts/` | `llm-check.js`, `n8n-check.js`, `backup.js`. |
| `docs/` | `scheduling.md`, `export-format.md`. |
| `data/`, `backups/`, `logs/` | Your database, backups and logs (never committed). |

There is no Docker image for the app: it needs only Node.js, and it reuses the LiteLLM and n8n containers you already run instead of adding copies.

## What is checked, and what still needs you

Checked on the development PC:

- `npm test`: 106 of 106 pass.
- `npm run n8n-check`: 14 of 14 pass on n8n 2.35.7 with a fake Telegram server.
- The web app in a real browser (desktop and phone size): capture, import, review, feedback, summary, library, model outage and retry, resume after reload.
- n8n in Docker reaches the app on 127.0.0.1 through `host.docker.internal`.
- The "Watch from 07:40" link for the demonstration note is `https://www.youtube.com/watch?v=VRCdemo0001&t=460s`, which parses back to video `VRCdemo0001` at 460 seconds.

Not yet checked, because each needs something only you have:

- **Real model quality**: needs `LITELLM_MODEL` and a LiteLLM key in `.env`, then `npm run llm-check`.
- **Real Telegram delivery**: needs a new bot token in n8n and one real message.
- **Playback on YouTube**: the demonstration video id is a placeholder. Open a "Watch from" link of one of your own notes once to confirm.
- **Phone access**: needs `tailscale serve` (or Option B) and a sign-in from your phone.
- **Import into your own n8n**: the files import and run on n8n 2.35.7 in a throwaway container; your instance has not been changed.
