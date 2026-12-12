# ZAVIO Mini

A lightweight, always-on personal AI operations assistant. It runs 24/7 on a VPS and you
control it from your phone through Telegram and Discord. It handles reminders, projects,
tasks, ZAV Info Tech follow-ups and approved work automations, and it has a persistent emergency stop.

> **Status:** Milestones 1–4 done: core service, Telegram + Discord control, reminders, and
> projects/tasks/reports. Plus voice notes and a web/phone app. Automations + approvals (M5), ZAV business (M6), dev tools (M7),
> hardening (M8) and the optional AI layer (M9, last) come next.
> See [`docs/IMPLEMENTATION_PLAN.md`](docs/IMPLEMENTATION_PLAN.md).
>
> **Works without AI.** Commands, the kill switch, reminders, scheduling and notifications all run
> on plain code. If the AI API is down or out of quota, nothing critical stops.

## What works today

- **Telegram + Discord control.** Numeric-ID allowlist, rate limits, and confirm buttons for `/kill` and `/recover`. Telegram works in private chats only; Discord works in DMs, via slash commands, or when you @mention it.
- **Reminders in plain English, no AI.** One-time or recurring:
  - "remind me tomorrow 10am to call the client"
  - "every weekday at 9am standup"
  - "every month on the 1st pay invoices"
- **Reminder reliability:**
  - Persistent job queue with leases, retries, and quiet hours.
  - If Telegram is down, notifications go to Discord instead.
  - Duplicate requests don't create duplicate reminders.
  - Reminders missed while stopped are delivered late with a label, never dropped.

- **Projects, tasks and reports, no AI.**
  - Four starter projects (ZAV Info Tech, Bluemantle, Auto Trading, Life Execution OS), each with its own task list.
  - `/task add bluemantle: fix login due friday 5pm !high ~2h` — project, due date, priority, estimate in one line. No project → inbox.
  - Subtasks (`^12`), milestones (`+milestone`), dependencies (`/task depends 5 on 3`), loop detection.
  - `/task next` picks the next workable task: priority, then due date, then id; skips blocked work, unmet dependencies and parents with open subtasks.
  - Progress = estimate hours of completed leaf tasks ÷ all non-cancelled leaf tasks (1 h if no estimate; milestones excluded).
  - Due alerts 1 h before and at the due time, with Done / Tomorrow / Cancel buttons. `/task reopen <id>` undoes a done/cancel.
  - Morning agenda (8 AM), evening review (8 PM) and weekly report (Sunday 7 PM), built only from real data. A report more than 2 h late is skipped.

- Typed, validated configuration. The service refuses to start with an unsafe config, such as a bot token with no allowlist.
- SQLite database (WAL) with versioned migrations and an automatic backup before migrating.
- Structured JSON logs that scrub secrets by field name and by token shape.
- An append-only audit trail. The database itself rejects edits and deletes.
- A persistent **execution gate** (`running` / `paused` / `killed`):
  - A kill survives restarts, crashes and reboots.
  - After a crash the service comes back in safe (paused) mode.
  - A kill aborts in-flight work.
- Local-only health server: `GET /healthz`, `GET /status`.
- Online backup CLI.

## Quick start (development)

```bash
nvm use            # Node 24 (22+ works)
npm ci            # on Windows without Visual Studio: npm ci --ignore-scripts (better-sqlite3 ships a prebuilt binary)
cp .env.example .env
npm run dev        # starts with tsx watch
curl -s http://127.0.0.1:8787/status
npm test
```

## Web & phone app

ZAVIO serves its own app: Today, Tasks, Reminders, Chat (with push-to-talk) and Pause / Resume / Emergency stop. It works in any browser and installs on a phone like a normal app. It listens on localhost only. Send `/pair` in Telegram to get a one-time code, then open http://localhost:8788. For your phone, use Tailscale (a private network, nothing exposed to the internet): [docs/WEB_APP.md](docs/WEB_APP.md).

## Stats: YouTube, app downloads, your own apps

Every morning ZAVIO fetches your YouTube analytics, Google Play and App Store downloads and ratings, and numbers from your own apps (any JSON link). They appear in the morning agenda, in the weekly report, through `/stats`, and in the app's Stats tab. You also get a message when you pass a milestone or have an unusually big or quiet day. Access is read-only and no AI is involved. Setup: [docs/STATS.md](docs/STATS.md).

## Voice control

Hold the mic in Telegram or send a Discord voice message: "add task bluemantle, fix login due friday 5 pm". Speech is turned into text **on your own server** (whisper.cpp; Malayalam/mixed speech translated to English), handled exactly like typing, and answered with text plus an optional spoken reply (Piper). Setup and phrases: [docs/VOICE.md](docs/VOICE.md).

## Commands

| Script | Purpose |
|---|---|
| `npm run dev` | Run from source with reload |
| `npm run build` / `npm start` | Compile to `dist/` and run |
| `npm test` | Vitest suite |
| `npm run typecheck` | Strict TypeScript check |
| `npm run migrate` | Apply migrations (backs up first) |
| `npm run backup [label]` | Consistent online DB backup, keeps `BACKUP_KEEP` (default 14) |

## Emergency controls

| Command | Effect |
|---|---|
| `/pause` | Stop AI and automation. Reminders keep going (configurable). |
| `/resume` | Back to running. Refused while killed. |
| `/kill` | Emergency stop of everything except the control plane. Asks for a confirm tap. `/kill now` skips the tap. Persists. |
| `/recover` | Clear an emergency stop → paused. Then `/resume`. |
| `/restart` | Restart the process. Never clears a kill. |

## Documentation

- [Architecture](docs/ARCHITECTURE.md)
- [Implementation plan](docs/IMPLEMENTATION_PLAN.md)
- [Security model](docs/SECURITY.md)
- [Deployment (Oracle Cloud / Windows)](docs/DEPLOYMENT.md)

## Security rules for contributors

Never commit `.env`, tokens, `*.db` files, logs or backups (`.gitignore` and CI both enforce
this). The AI never gets a general shell. Consequential actions need owner approval.
