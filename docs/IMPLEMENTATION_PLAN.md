# ZAVIO Mini — Implementation Plan

Each milestone is independently testable and ends with: files changed, tests run, results,
known issues, next milestone. Status is updated here as milestones land.

| # | Milestone | Depends on | Status |
|---|---|---|---|
| 0 | Repository assessment, architecture, plan, security & deployment docs | — | ✅ Done |
| 1 | Core service: config, SQLite + migrations, logging, audit, health, ExecutionGate, backup, CI | 0 | ✅ Done |
| 2 | Telegram + Discord control: allowlists, rate limits, `/start /help /status /health /pause /resume /kill /restart /recover` | 1 | ✅ Built & tested offline — live test needs your tokens |
| 3 | PA & reminders: persistent scheduler, NL + recurring reminders, quiet hours, `/remind /reminders /today`, snooze/complete/cancel | 2 | ✅ Done (lead-time alerts move to M4 deadlines) |
| 4 | ⏳ Next — Projects & tasks: projects, milestones, tasks, subtasks, dependencies, progress formula, `/projects /tasks /task next`, daily/weekly reports | 3 | Planned |
| 5 | AI core & memory: Gemini adapter, context loading, structured tool calls, memory categories, usage budget | 4 | Planned — needs Gemini key |
| 6 | Automation & approvals: workflow definitions/runs, approval queue bound to payload hash, `/automation /approvals /approve /reject`, starter workflows | 5 | Planned |
| 7 | Business & development: ZAV leads/follow-ups/manual ledger, read-only repo inspection, allowlisted test/build, health checks | 6 | Planned |
| 8 | VPS production: install scripts, systemd, logrotate, encrypted backups + restore test, crash/reboot tests, Windows guide | 1 (scripts), 7 (go-live) | Partially started in M1 |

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
code. AI (Milestone 5) is an optional enhancer only. Enforced by `tests/ai-independence.test.ts`.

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

## Progress formula (Milestone 4, documented in advance)

Project progress = Σ(weight of completed tasks) / Σ(weight of non-cancelled tasks), where weight =
task estimate in hours if set, otherwise 1. Subtasks roll into their parent. Cancelled tasks are
excluded. Projects never share task lists.
