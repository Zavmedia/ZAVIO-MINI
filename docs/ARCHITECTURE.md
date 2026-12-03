# ZAVIO Mini — Architecture

Source of truth for requirements: `ZAVIO_MINI_REQUIREMENTS.md` (kept in the claude.ai Project).
This document records the technical decisions taken to implement it.

## 1. Repository assessment (Phase 0, 2026-12-03)

| Item | Finding |
|---|---|
| GitHub repo `Zavmedia/ZAVIO-MINI` | Exists, **empty** (no commits, no branches). |
| Local folder `C:\Users\ASUS\Desktop\ZAVIO MINI` | Empty, not a git checkout. |
| Reusable ZAVIO code | None found in either location. Nothing to preserve or migrate. |
| Runtime | Built and tested on Node.js 22 LTS; Node 24 LTS recommended for the VPS. |

Because the repository is empty, the project is built from scratch. No existing work is overwritten.

## 2. Shape of the system

A **modular monolith**: one Node.js/TypeScript codebase, one SQLite database, deployed as a
systemd service. No microservices, no message broker, no web dashboard in the MVP.

```
            Telegram (long polling)          Discord (gateway websocket)
                     │  outbound only              │  outbound only
                     ▼                             ▼
   ┌──────────────────────────────── CONTROL PLANE ─────────────────────────────┐
   │ Platform adapters → Identity allowlist → Rate limiter → Command router      │
   │   /status /health /pause /resume /kill /restart /recover  (no AI involved)  │
   │ Health server (127.0.0.1 only)     ExecutionGate (persistent in SQLite)     │
   └───────────────────────────────────────┬────────────────────────────────────┘
                                           │ gate.assertCanExecute(category)
   ┌──────────────────────────────── EXECUTION PLANE ───────────────────────────┐
   │ AI core (Gemini adapter) → Tool router → Tool registry (risk levels, scopes)│
   │ Approval engine     Scheduler/worker (DB-backed jobs)     Automations       │
   │ PA / Reminders      Projects / Tasks      Business      Development tools   │
   └───────────────────────────────────────┬────────────────────────────────────┘
                                           ▼
                        SQLite (WAL) via Kysely  ·  audit_events (append-only)
```

### Control plane vs execution plane

- Control commands are parsed **deterministically** before any AI call. `/kill` never passes
  through the model, so a confused or manipulated model cannot block or fake it.
- The `ExecutionGate` holds one of three modes: `running`, `paused`, `killed`. The mode lives in
  the `service_state` table, so it survives crashes, restarts and reboots.
- Every execution-plane entry point calls `gate.assertCanExecute(category)` and runs long work via
  `gate.runGuarded()`, which registers an `AbortController`. `kill()` aborts all of them.
- A `GateWatcher` re-reads the persisted mode every second. This means the worker can later be
  split into its own process (`zavio-worker.service`) without changing the kill semantics: the
  control process writes the flag, the worker sees it within ~1 s and aborts.

| Category | running | paused | killed |
|---|---|---|---|
| `control` (status, recover…) | ✅ | ✅ | ✅ |
| `reminder_delivery` | ✅ | ✅ (configurable) | ❌ |
| `ai` | ✅ | ❌ | ❌ |
| `automation` / `scheduler` / `tool` | ✅ | ❌ | ❌ |

Transitions: `running ⇄ paused` via `/pause` `/resume`. Any → `killed` via `/kill`.
`killed → paused` only via an authorised `/recover`, then `/resume` to run again (two deliberate
steps). `/restart` restarts the process but never changes the mode. After an **unclean**
shutdown (crash), the service starts in `paused` unless it was `killed` (stays killed).

## 3. Technology choices

| Concern | Choice | Why |
|---|---|---|
| Runtime | Node.js 22/24 LTS, TypeScript strict, ESM | Requested; strict typing. |
| Database | SQLite (`better-sqlite3`, WAL mode) | Zero-ops, single file, fast, survives reboots. |
| Query/migrations | Kysely + versioned TS migrations | Typed queries; Kysely also speaks PostgreSQL, so migrating later is a dialect swap, not a rewrite. |
| Telegram | grammY | Maintained, TypeScript-first, inline keyboards for approvals. |
| Discord | discord.js v14 | De-facto standard, slash commands. |
| AI | `@google/genai` behind an `AiProvider` interface | Model is a config value; provider swappable. |
| Validation | zod | Every env var, command and tool input. |
| Logging | pino + redaction | Structured JSON; secrets scrubbed by path and by pattern. |
| HTTP | Fastify, bound to 127.0.0.1 | Health/status only; never exposed publicly. |
| Time | Luxon + rrule | Timezone-correct scheduling, RFC 5545 recurrence. |
| Tests | Vitest | Fast, TS-native. |
| Process manager | systemd (Linux), NSSM/WinSW (Windows) | Restart on crash, start on boot. |

## 4. Module layout

```
src/
  main.ts                      entry point
  app.ts                       composition root + lifecycle
  core/
    config/                    zod-validated environment
    logger.ts                  pino + secret redaction
    audit/                     append-only audit trail
    emergency-stop/            ExecutionGate, GateWatcher
    errors.ts
  persistence/
    db.ts                      SQLite + Kysely
    schema.ts                  table types
    migrations/                versioned migrations
    migrator.ts
    backup.ts                  online SQLite backup
  observability/health.ts      health checks registry
  api/server.ts                127.0.0.1 health server
  (later phases)
  integrations/telegram|discord|gemini|search
  bot/                         platform-neutral command router
  ai/ reminders/ projects/ tasks/ automations/ approvals/ business/ development/ research/
scripts/                       install, backup, restore, deploy
deploy/                        systemd units, logrotate, Windows service config
tests/
```

## 5. Data model

Tables are added per phase through migrations. Phase 1 creates the core tables:
`users`, `authorized_identities`, `audit_events`, `service_state`, `scheduled_jobs`.
Later phases add `reminders`, `reminder_deliveries`, `projects`, `milestones`, `tasks`,
`task_dependencies`, `notes`, `memory_items`, `automation_definitions`, `automation_runs`,
`automation_steps`, `approval_requests`, `integration_settings`, `business_leads`,
`business_followups`, `business_transactions`.

All timestamps are stored as UTC ISO-8601 strings; the user's timezone (default `Asia/Kolkata`)
is kept for display and recurrence. `audit_events` is protected by SQLite triggers that abort any
`UPDATE` or `DELETE`.

## 6. Scheduling

`scheduled_jobs` is the single persistent queue. A worker polls due jobs, **leases** each one
(`locked_until`) and records an `idempotency_key`, so a crash mid-delivery cannot cause a
duplicate send. Failed attempts back off exponentially with a cap; nothing is silently dropped.
On boot the worker simply resumes polling — there are no in-memory-only timers.

## 7. AI and tools (Phase 5+)

The model only **proposes** structured tool calls. The application validates identity, schema,
workspace scope, risk level and approval before executing. Risk levels 0–3 follow the
requirements; level 3 (trading, arbitrary shell, actions outside workspaces) is not implemented.
Retrieved content (web, files, messages) is always passed to the model as data, never as
instructions.
