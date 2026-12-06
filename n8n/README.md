# n8n workflows

Two workflows for the n8n you already run. Both import **switched off** and send nothing until you finish the steps below.

| File | What it does |
|---|---|
| `telegram-capture.workflow.json` | You send the bot one message (YouTube link + timestamp + note). n8n checks it came from your chat, passes it to the app, and sends back the app's answer: saved, saved as a draft with what to fix, or already saved. |
| `daily-reminder.workflow.json` | Every day at 08:00 India time, n8n asks the app whether a reminder may go out. If questions are due, you get one Telegram message with a link to Today. Never more than one message a day. |

The app itself never talks to Telegram. n8n does the talking, the app decides what to say and remembers what was already done.

## Before you start

1. The app runs on this PC (`.\start.ps1`) and has an access token. `.\start.ps1 -NewToken` writes a random one into `.env` without showing it. Restart the app afterwards.
2. A **new** Telegram bot, made with @BotFather only for this. A Telegram bot delivers its messages to one webhook only. If you reuse a bot that another workflow already listens to, one of the two workflows stops receiving messages.
3. n8n must be reachable by Telegram over HTTPS (Telegram only delivers to a public HTTPS address). If your n8n already receives messages for other Telegram bots, it is.

## Step 1: Create two credentials in n8n

In n8n open **Credentials → Add credential** and create these two. Type the names exactly as shown: the workflows look them up by name.

| Credential name | n8n credential type | What to fill in |
|---|---|---|
| `Video Recall Coach Bot` | Telegram API | **Access Token**: the token @BotFather gave you. **Base URL**: leave `https://api.telegram.org`. |
| `Video Recall Coach API` | Header Auth | **Name**: `Authorization`. **Value**: `Bearer ` followed by your `VRC_AUTH_TOKEN` (one space after Bearer). |

Type tokens only into n8n's credential form. Do not put them in a workflow, in a chat, or in a file in this repository. The workflow files contain no keys or tokens.

If the credentials exist **before** you import, n8n links them to the nodes by name. (Checked on n8n 2.35.7.) If you import first, open each node that shows a warning and pick the credential from the list.

## Step 2: Import both workflows

In n8n: **Workflows → Create workflow →** the **…** menu **→ Import from File**, choose `n8n/telegram-capture.workflow.json`, then save. Do the same for `n8n/daily-reminder.workflow.json`.

## Step 3: Fill in the Settings node

Each workflow starts with a node called **Settings**.

| Workflow | Field | Set it to |
|---|---|---|
| Telegram capture | `allowed_chat_id` | Your Telegram chat id (see below). |
| Telegram capture | `app_url` | Leave `http://host.docker.internal:8791` when n8n runs in Docker on the same PC as the app. |
| Daily reminder | `chat_id` | Your Telegram chat id. |
| Daily reminder | `app_url` | Same as above. |

**Finding your chat id:** publish the capture workflow with the placeholder still in it, send `/start` to your new bot, then open the workflow's **Executions** tab, open the newest run and click the **Settings** node. The `chat_id` field shows your number. Copy it into `allowed_chat_id` (and into the reminder's `chat_id`) and publish again. Messages from every other chat are ignored: no note, no reply.

For a second check inside the app, also put the number into `.env`: `VRC_TELEGRAM_ALLOWED_CHAT_IDS=<your chat id>`.

**Why `host.docker.internal` works:** the app listens on 127.0.0.1 only. n8n in Docker Desktop reaches it through `host.docker.internal`, which the app accepts as this computer (checked on this PC). If n8n runs on another machine, see "n8n on another machine" below.

## Step 4: Allow reminders in the app

Reminders stay off until you switch them on. In `.env`:

```
VRC_NOTIFICATIONS_ENABLED=true
VRC_PUBLIC_BASE_URL=https://<this-pc>.<your-tailnet>.ts.net
```

`VRC_PUBLIC_BASE_URL` is the address your phone opens (see "Phone access" in the main README). The app refuses to hand out a reminder when this address is missing or points at `localhost` or `127.0.0.1`, because the link would not open on a phone. Restart the app after changing `.env`. **Settings → Preview today's reminder** in the app shows the exact text without sending anything.

## Step 5: Publish

Open each workflow and click **Publish**. The capture workflow then registers its webhook with Telegram. The reminder workflow runs every day at 08:00 (Asia/Kolkata). To change the time, open **Every day at 08:00**.

To try the reminder once without waiting for 08:00, click **Execute workflow** in the editor. This uses up today's reminder for real: if questions are due, the message goes out now, and the 08:00 run sends nothing today.

## How duplicates are prevented

### Reminder: at most one message per day

1. **Claim reminder** asks the app: `POST /api/reminders/claim` with `request_id` = the n8n execution id.
2. The app says `send: true` at most once per local day (Asia/Kolkata), and only when questions are due. It stores that claim before answering.
   - The same execution asking again (the HTTP node retrying after a network error) gets the same claim and the same text.
   - Any other execution that day gets `send: false` with `already_claimed_today` or `already_sent_today`. So a restarted n8n, a repeated trigger or a second copy of the workflow cannot send a second message.
3. **Send reminder** sends the app's text. This node never retries.
4. **Confirm sent** tells the app: `POST /api/reminders/confirm` with the claim id and Telegram's message id. Calling it twice changes nothing.

**When Telegram accepts the message but n8n loses the acknowledgement** (for example the connection drops after Telegram received it): the n8n run fails at **Send reminder**, the claim stays `claimed`, and nothing is sent again that day. You got the message once. The app lists that day as "handed to n8n, delivery not confirmed" instead of "sent" under **Settings → Recent reminders**. The same rule means that if Telegram really did fail, that day's reminder is skipped and the next day works normally. Delivery is at most once: you can miss one reminder, you never get two.

Other answers the claim can give (shown in the **Claim reminder** node output):

| `reason` | Meaning |
|---|---|
| `notifications_disabled` | `VRC_NOTIFICATIONS_ENABLED` is not `true`. |
| `public_base_url_not_usable` | `VRC_PUBLIC_BASE_URL` is missing or points at this computer only. |
| `nothing_due` | No questions are due today. |
| `already_claimed_today` / `already_sent_today` | Today's reminder was already handed out. |

### Capture: one note per message

- The app remembers every Telegram `update_id`. If the same update arrives twice, the second time returns the stored reply and creates nothing. That is why **Save note in app** may safely retry three times.
- If you send the same text again as a new message, the app replies "Already saved at 07:40. Nothing was added."
- If the app is not running, the bot replies: "Not saved: Video Recall Coach did not answer…". Your message stays in the chat; send it again later.

## Check it without Telegram

```
npm run n8n-check
```

This starts a **throwaway** n8n container from your local `n8nio/n8n` image (it never downloads one), a fake Telegram server on this PC, and a temporary copy of the app with demonstration data. It imports both workflow files, publishes the capture workflow, sends it fake Telegram messages, runs the reminder on several test days, and removes the container at the end. It does not touch your own n8n, your notes or your Telegram account. It needs Docker Desktop running and takes a few minutes.

Last result on this PC (n8n 2.35.7): 14 passed, 0 failed. This proves the workflow files work in n8n. It does not prove delivery to your phone: that needs your bot token and one real message, which only you can do.

## Troubleshooting

| What you see | What to do |
|---|---|
| `401 auth_required` in an HTTP node | The **Video Recall Coach API** credential must be `Bearer <token>` with exactly the `VRC_AUTH_TOKEN` from `.env`. Restart the app after editing `.env`. |
| `403` "only answers on this computer" | The request did not come from this PC and the app has no token. Set `VRC_AUTH_TOKEN`. |
| "The connection was aborted" or "ECONNREFUSED" | The app is not running, or `app_url` is wrong. |
| `403 chat_not_allowed` | The chat id is not in `VRC_TELEGRAM_ALLOWED_CHAT_IDS`. |
| The bot never answers | Check that the capture workflow is published, and that this bot is not used by another workflow. |
| No reminder arrived | Open the latest run of the reminder workflow and read `reason` in **Claim reminder**. |

## n8n on another machine

If n8n runs on the other computer in your tailnet, the app must accept connections from the network:

```
VRC_HOST=0.0.0.0
VRC_AUTH_TOKEN=<long random token>
```

Then set `app_url` in both Settings nodes to `http://<this PC's Tailscale IP>:8791`. The token is required whenever the app listens beyond this computer. See "Phone access" in the main README.
