# How due dates work

The whole rule lives in [`src/scheduler.js`](../src/scheduler.js). It is deterministic: the same answers on the same days always give the same due dates. Every date below was produced by that code.

## The rule

Each card has a **level**: how many scheduled reviews in a row you answered Correct (0 to 4).

| What happens | Next due day | Level |
|---|---|---|
| A note gets its card | the day after the note was saved | 0 |
| **Correct** | review day + 3, 7, 14 or 30 days (by level, then stays at 30) | +1 (at most 4) |
| **Partial** | review day + 1 (tomorrow) | unchanged |
| **Needs practice** | review day + 1 (tomorrow) | back to 0 |
| **I don't know** | same as Needs practice | back to 0 |
| A **practice** session | nothing changes | unchanged |
| Watching the source clip | nothing changes | unchanged |

"Review day" is the calendar day, in your timezone, on which you **submitted** the answer. Intervals count from that day, not from the day the card was due. If you review a card three days late, its next interval starts on the day you actually answered.

It does not matter who graded the answer: a grade from the model and a grade you gave yourself move the schedule in the same way.

## Days, not hours

- Times are stored in UTC.
- Due dates are calendar days (`YYYY-MM-DD`) in `VRC_TIMEZONE`, which defaults to `Asia/Kolkata`.
- A card is due when its due day is today or earlier. It stays due until you review it.

## Worked example

You save a note on **5 December 2026** at 14:30 India time.

| Review day | Your answer | Level before → after | Interval | Next due |
|---|---|---|---|---|
| (saved 5 Dec) | | 0 | 1 day | **6 Dec 2026** |
| 6 Dec 2026 | Correct | 0 → 1 | 3 days | 9 Dec 2026 |
| 9 Dec 2026 | Correct | 1 → 2 | 7 days | 16 Dec 2026 |
| 16 Dec 2026 | Partial | 2 → 2 | 1 day | 17 Dec 2026 |
| 17 Dec 2026 | Correct | 2 → 3 | 14 days | 31 Dec 2026 |
| 31 Dec 2026 | Needs practice | 3 → 0 | 1 day | 1 Jan 2027 |
| 1 Jan 2027 | Correct | 0 → 1 | 3 days | 4 Jan 2027 |
| 4 Jan 2027 | Correct | 1 → 2 | 7 days | 11 Jan 2027 |
| 11 Jan 2027 | Correct | 2 → 3 | 14 days | 25 Jan 2027 |
| 25 Jan 2027 | Correct | 3 → 4 | 30 days | 24 Feb 2027 |
| 24 Feb 2027 | Correct | 4 → 4 | 30 days | 26 Mar 2027 (the cap: 30 days from here on) |

Notice the Partial on 16 December: the card comes back the next day but keeps its level, so the following Correct jumps to 14 days. The Needs practice on 31 December starts the ladder again at 3 days.

## Near midnight

The review day is decided by the local clock at the moment you submit, so two answers a few minutes apart can land on different days:

| Submitted (UTC) | Local time (Asia/Kolkata) | Review day | Correct at level 0 → next due |
|---|---|---|---|
| 2026-12-07 18:29 | 7 Dec, 23:59 | 7 Dec | 10 Dec |
| 2026-12-07 18:31 | 8 Dec, 00:01 | 8 Dec | 11 Dec |

Both moments fall on 7 December in UTC. That is why the app never uses UTC days for scheduling.

## Which cards a review shows

1. Due cards are sorted most overdue first; ties go to the older card (lower card id).
2. A review takes up to 3 cards (`VRC_SESSION_SIZE`). One tutorial may fill at most 2 of the 3 places while a card from another tutorial is waiting, so one video does not crowd out the rest.
3. With fewer due cards the review is shorter, and Today says so: "Review 1 question".
4. Nothing due: Today shows when the next review is scheduled. **Practice now** offers cards that are not due yet; practice never changes a due date.

## What can never happen twice

- One answer per question per session. Refreshing, answering on a second device or pressing the button twice returns the first answer.
- The grade and the schedule change are written in the same database transaction. A grade is applied once; a second grade for the same answer is refused.
- If you grade an answer yourself while the model is still thinking, your grade is final. The model's late verdict is stored for reference only and never changes the schedule.
- Resuming a review shows the same questions; nothing is regenerated or counted again.

## Where you can see it

Open a note in the Library. Its card shows **Next review**, **Last answer** (grade, day, and whether you or the model graded it), **Interval**, **Correct in a row**, and what each answer would do next.
