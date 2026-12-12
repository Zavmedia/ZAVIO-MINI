# ZAVIO Mini — Claude Code handoff

Lightweight 24/7 personal AI operations assistant for Vishnu (ZAV Info Tech, Palakkad, IST).
Runs on an Oracle Cloud Ubuntu VPS as a systemd service; controlled from the phone via
Telegram and Discord. Product spec: `ZAVIO_MINI_REQUIREMENTS.md` (in the claude.ai Project;
ask the owner for a copy if you need the full text). Architecture and decisions: `docs/`.

## Working style the owner wants

- Casual, direct, short replies. Complete, ready-to-use work, not frameworks.
- **Ponytail mode**: smallest complete change; reuse what exists; no speculative options;
  new non-trivial logic gets a test; end each reply with what was skipped and any risk.
- Work in milestones; at the end of each: files changed, tests run, results, known issues, next.
- Never claim a feature works until a test (or a live check) shows it.

## Hard rules

1. **No AI on critical paths.** Control commands, kill switch, scheduler, reminders, tasks,
   reports, automations, approvals and notifications are plain code. Only `src/ai/` may
   import an AI SDK — `tests/ai-independence.test.ts` enforces it. AI (Gemini) is an optional
   fallback, built last (M9). The owner said explicitly: do not use the API keys yet.
2. Emergency stop state lives in SQLite (`service_state`) and must survive restarts/crashes.
   `/kill` and `/recover` never go through AI. Crash → boot paused.
3. Authorise by numeric platform user ID only. Reject before parsing anything. The web app is the
   one other identity: a device paired via `/pair` (one-time code from an authorised chat), key stored hashed.
4. Level-2 actions (client messages, deploys, deletions, credentials, money) need approval
   bound to the exact payload (M5). No trading or payments, ever. No general shell tool.
5. Never commit `.env`, tokens, `*.db`, logs or backups. The owner's bot tokens were pasted
   in a chat and must be **rotated** before go-live.

## Commands

```bash
npm ci               # Windows without Visual Studio: npm ci --ignore-scripts
npm run dev          # loads .env automatically
npm test             # vitest, ~180 tests, must stay green
npm run typecheck
npm run build && npm start
```

## Code map

| Path | What |
|---|---|
| `src/app.ts` | Composition root: wires everything, start/stop, restart via exit 75 |
| `src/core/config/` | zod env schema; fails closed (token without allowlist = refuse to start) |
| `src/core/emergency-stop/execution-gate.ts` | running / paused / killed, categories, runGuarded, cross-process sync |
| `src/core/audit/` | append-only audit (SQLite triggers block UPDATE/DELETE) |
| `src/core/logger.ts` | pino + secret scrubber |
| `src/persistence/` | SQLite (better-sqlite3) + Kysely; migrations registered statically in `migrator.ts` |
| `src/scheduler/worker.ts` | DB-backed job queue: leases (renewed), idempotency keys, backoff, timeouts, gate-aware claiming |
| `src/notify/notifier.ts` | owner notifications, Telegram ⇄ Discord fallback |
| `src/bot/router.ts` | platform-neutral command router; `nl.ts` rule-based intents; confirmations for kill/recover |
| `src/reminders/` | chrono-node parser, recurrence engine, ReminderService (job kind `reminder.fire`) |
| `src/tasks/` | TaskService (projects, tasks, deps, progress, due alerts `task.due`), ReportService (`report.send`), parser, chat commands |
| `src/voice/` | Local speech engine: ffmpeg + whisper.cpp (in), Piper (out); transcript cleanup. Router `handleVoice` authorises before download |
| `src/web/` + `web/` | Web / phone app (PWA): `server.ts` API + static files (read once at start), `devices.ts` pairing (`/pair`, `/devices`). No framework; strict CSP. See `docs/WEB_APP.md` |
| `src/stats/` | Stats: `sources.ts` read-only connectors (YouTube OAuth, Play GCS reports, App Store API, custom JSON), `service.ts` daily collect (`stats.collect`, category automation), history in `stat_samples`, report sections, `/stats`, milestone/spike alerts. See `docs/STATS.md` |
| `src/integrations/telegram|discord/` | grammY (private chats only) and discord.js (slash, DMs, mentions) adapters |
| `tests/helpers.ts` | `testApp()` = full app with FakeClock + fake channels; `say()`, `tap()`, `advance()` |

Conventions: strict TS, ESM `.js` import suffixes, UTC ISO strings in the DB, display in
`APP_TIMEZONE` (Asia/Kolkata). New tables = new migration file + register it in `migrator.ts`
+ add the type to `schema.ts`. New scheduled work = a `JobHandler` registered in `app.ts`.
Chat replies never show stack traces (`errorReply` in the router).

## Status (2026-12-04)

| Milestone | State |
|---|---|
| M0 docs, M1 core, M2 Telegram/Discord control, M3 reminders, M4 projects/tasks/reports | Done, 165 tests; Telegram + Discord live-tested on the owner's PC 2026-12-12 |
| M3.5 Oracle VPS go-live | Needs the owner's VPS + rotated tokens (`scripts/install-linux.sh`, `docs/DEPLOYMENT.md`) |
| **M5 automation engine + approvals (no AI)** | **Next — start here** |
| M6 ZAV business (leads, follow-ups, manual ledger) | Planned |
| M7 dev assistant (approved repos, allowlisted test/build, monitors) | Planned |
| M8 hardening (encrypted backups to OCI, independent watchdog, Windows) | Planned |
| M9 optional Gemini layer + memory | Planned, last |
| V1 voice notes (Telegram/Discord, local whisper.cpp + Piper) | Done, offline-tested; install with `scripts/install-voice-linux.sh` |
| W1 web + phone app (PWA: Today, Tasks, Reminders, Chat, controls, device pairing) | Done, tested in browser (desktop + 375 px phone); reach from phone via Tailscale (`docs/WEB_APP.md`) |
| S1 stats: YouTube analytics, Google Play, App Store, own-app JSON → morning/weekly reports, `/stats`, Stats tab, alerts | Built + tested with fake servers; needs the owner's keys for a live check |
| V2 wake word / live voice in the app | Planned (docs/VOICE.md); push-to-talk already in the app |
| M10 live acceptance + runbook | Planned |

GitHub `Zavmedia/ZAVIO-MINI` was empty when the work started; push the existing commits from here.

## M4 scope (agreed, built)

- Migration `0003_projects`: `projects`, `tasks` (with `parent_id` for subtasks and a
  `kind` of task|milestone), `task_dependencies`, `project_notes` (note|decision|activity).
- Starter projects seeded once on an empty DB, editable: ZAV Info Tech, Bluemantle,
  Auto Trading, Life Execution OS. Never merge their task lists.
- Task states: inbox, planned, ready, in_progress, waiting_for_user, blocked, in_review,
  completed, cancelled. Completed only when the owner marks it (or a check passes, later).
- Next eligible task: open, not blocked, all dependencies completed, no open subtasks;
  order by priority (urgent > high > normal > low), then due date (none last), then id.
- Progress = Σ estimate hours of completed leaf tasks ÷ Σ of non-cancelled leaf tasks
  (1 h when no estimate; milestones excluded).
- Due alerts at due − lead and at due, with Done / Tomorrow / Cancel buttons.
- Scheduled reports (job category `reminder_delivery`, so they pause-deliver but stop on kill):
  morning agenda, evening review, weekly report. Skip a report more than 2 h late.
  Templates over real data only; missing data is labelled, never invented.
- Commands: `/projects`, `/project create|status|archive|note`, `/tasks [project]`,
  `/task add|start|complete|block|unblock|next|reschedule|depends|cancel`, `/inbox`,
  `/report daily|weekly`; `/today` includes tasks. Add matching rule-based NL intents.
- `/task add bluemantle: fix login due friday 5pm !high ~2h` (project prefix optional → inbox).
- Remove the matching "Coming soon" entries from the router.

## Project skills

`.claude/skills/` holds reviewed third-party skills (see `SOURCES.md`). Useful here:
`ponytail`, `ponytail-review` (review a change), `ponytail-audit` (whole repo),
`skill-inspector` (vet new skills). The animation/UI skills don't apply to this repo.
Design skills for the app (vetted 2026-12-12, provenance in `SOURCES.md`): `mobile-native`,
`web-design-guidelines`, `android-design-guidelines`, `mobile-taste` (+ its `_shared/` tells list),
`emil-design-eng`, `fix-layout-shift`, `interrupt-ui`, `break-ui`.
`.claude/launch.json` has `zavio` (runs the built app on 8788 for the preview pane).
