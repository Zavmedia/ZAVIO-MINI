# ZAVIO Mini

A lightweight, always-on personal AI operations assistant. It runs 24/7 on a VPS and you
control it from your phone through Telegram and Discord. It handles reminders, projects,
tasks, ZAV Info Tech follow-ups and approved work automations, and it has a persistent emergency stop.

> **Status:** Milestone 1 (core service) is complete. The bots, reminders, projects and AI are
> built in Milestones 2–7. See [`docs/IMPLEMENTATION_PLAN.md`](docs/IMPLEMENTATION_PLAN.md).

## What works today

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
npm ci
cp .env.example .env
npm run dev        # starts with tsx watch
curl -s http://127.0.0.1:8787/status
npm test
```

## Commands

| Script | Purpose |
|---|---|
| `npm run dev` | Run from source with reload |
| `npm run build` / `npm start` | Compile to `dist/` and run |
| `npm test` | Vitest suite |
| `npm run typecheck` | Strict TypeScript check |
| `npm run migrate` | Apply migrations (backs up first) |
| `npm run backup [label]` | Consistent online DB backup, keeps `BACKUP_KEEP` (default 14) |

## Emergency controls (Telegram/Discord from Milestone 2)

| Command | Effect |
|---|---|
| `/pause` | Stop AI and automation. Reminders keep going (configurable). |
| `/resume` | Back to running. Refused while killed. |
| `/kill` | Emergency stop of everything except the control plane. Persists. |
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
