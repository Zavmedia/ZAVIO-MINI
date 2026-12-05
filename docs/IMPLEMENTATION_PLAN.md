# ZAVIO Mini — Implementation Plan

Each milestone is independently testable and ends with: files changed, tests run, results,
known issues, next milestone. Status is updated here as milestones land.

| # | Milestone | Depends on | Status |
|---|---|---|---|
| 0 | Repository assessment, architecture, plan, security & deployment docs | — | ✅ Done |
| 1 | Core service: config, SQLite + migrations, logging, audit, health, ExecutionGate, backup, CI | 0 | ✅ Done |
| 2 | Telegram + Discord control: allowlists, rate limits, `/start /help /status /health /pause /resume /kill /restart /recover` | 1 | ✅ Built & tested offline — live test needs your tokens |
| 3 | PA & reminders: persistent scheduler, NL + recurring reminders, quiet hours, `/remind /reminders /today`, snooze/complete/cancel | 2 | ✅ Done (lead-time alerts move to M4 deadlines) |
| 4 | Projects & tasks: projects, milestones, tasks, subtasks, dependencies, progress formula, `/projects /tasks /task next`, due alerts, morning/evening/weekly reports | 3 | ✅ Done |
| 5 | ⏳ Next — Automation & approvals (no AI): workflow definitions/runs, approval queue bound to payload hash, `/automation /approvals /approve /reject` | 4 | Planned |
| 6 | ZAV business: leads, follow-ups, manual ledger | 5 | Planned |
| 7 | Dev assistant: approved repos, read-only inspection, allowlisted test/build, monitors | 6 | Planned |
| 8 | Hardening: encrypted backups to OCI + restore test, independent watchdog, Windows guide | 1 (scripts) | Partially started in M1 |
| 9 | Optional AI layer & memory: Gemini adapter, structured tool calls, usage budget | 8 | Planned last — needs Gemini key |
| 10 | Live acceptance on the VPS + runbook | all | Planned |
| V1 | Voice notes: Telegram + Discord, local whisper.cpp (English + Malayalam → English), optional Piper spoken replies | 4 | ✅ Done (live check needs VPS) |
| V2 | "Hey ZAVIO" live voice web app (PWA) over Tailscale: wake word, push-to-talk, device pairing. See docs/VOICE.md | V1, 8 | Planned |

Numbering follows `CLAUDE.md` (agreed 2026-12-04): AI moved to the end so nothing depends on it.

Deployment is pulled forward: a VPS can run the service from Milestone 2 onward, so the bot is
reachable from the phone early and later milestones are deployed incrementally.

## Milestone 1 — exit criteria

- [x] `npm run typecheck`, `npm test`, `npm run build` pass in CI.
- [x] Service starts, applies migrations, exposes `GET /healthz` and `GET /status` on 127.0.0.1.
- [x] Execution mode persists across restarts; restart never clears `killed`.
- [x] Unclean shutdown → boots `paused` (or stays `killed`).
- [x] `kill()` aborts in-flight guarded work.
- [x] Audit table rejects UPDATE/DELETE.
- [x] Secrets are redacted from logs.
- [x] Online database backup script.

## Cross-cutting rule: no AI on critical paths

Control, scheduling, reminders, notifications, approvals and automations run on deterministic
code. AI (Milestone 9) is an optional enhancer only. Enforced by `tests/ai-independence.test.ts`.

## Milestone 2 — exit criteria

- [x] Owner can run every control command from Telegram and from Discord (router + adapters; Telegram adapter tested end-to-end offline).
- [x] Non-allowlisted users are rejected before any parsing, AI or tool call, and the attempt is audited.
- [x] `/kill` requires a confirmation tap (single-use, user-bound, 60 s); `/kill now` for emergencies.
- [x] Per-user rate limiting on commands (kill button exempt).
- [x] Bot keeps answering `/status` and `/recover` while killed.
- [x] Telegram ⇄ Discord fallback for notifications; either platform failing never stops the service.
- [ ] Live verification with real bot tokens on the VPS (needs owner's tokens).

## Milestone 3 — exit criteria

- [x] Natural-language one-time + recurring reminders, no AI.
- [x] Reminders survive restart and are not duplicated (tested).
- [x] Snooze / done / cancel via buttons and commands.
- [x] Timezone (Asia/Kolkata default) and quiet hours respected; urgent bypasses quiet hours.
- [x] Delivery retries with backoff; permanent failures flagged in `/reminders` and `/today`.
- [x] Missed reminders (killed/offline) delivered late with a label, never dropped.

## Milestone 4 — exit criteria

- [x] Migration `0003_projects`: projects, tasks (subtasks via `parent_id`, kind task|milestone), dependencies, notes.
- [x] Starter projects seeded once; projects never share task lists.
- [x] `/task add` one-liner parser (project, due, priority, estimate, parent, milestone); no project → inbox.
- [x] Next eligible task: open, not blocked/in review, dependencies completed, no open subtasks; priority → due → id.
- [x] Dependency loops and self-dependencies rejected; parents can't complete with open subtasks.
- [x] Progress = Σ estimate h of completed leaf tasks ÷ Σ non-cancelled leaf tasks (1 h default, milestones excluded).
- [x] Due alerts at due − 60 min and at due, with Done / Tomorrow / Cancel; reschedule/complete cancels stale alerts.
- [x] Morning/evening/weekly reports on the `reminder_delivery` category (deliver while paused, stop on kill); >2 h late → skipped; no duplicates across restarts.
- [x] `/today` includes tasks; rule-based NL intents for tasks.
- [ ] Live check on Telegram/Discord (needs rotated tokens).
