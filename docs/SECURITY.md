# ZAVIO Mini — Security Model

## Threats considered

1. A stranger finds the bot and sends it commands.
2. The AI model is manipulated (prompt injection via a web page, file, or forwarded message).
3. Secrets leak through logs, chat replies, or git.
4. The VPS is attacked over the network.
5. The agent itself runs away (loops, repeated side effects) and must be stopped remotely.

## Controls

| Threat | Control |
|---|---|
| Strangers | Allowlist of numeric Telegram user IDs and Discord user/guild/channel IDs. Usernames and display names are never trusted. Rejection happens before parsing, AI or tools, and is audited. Discord replies only to DMs, slash commands and explicit mentions. |
| Prompt injection | Control commands are parsed without AI. The model can only propose tool calls; the app enforces schema, scope, risk level and approval. Retrieved content is passed as data. No general shell tool exists — only allowlisted commands in configured workspaces. |
| Consequential actions | Risk levels 0–3. Level 2 needs a time-limited approval bound to a SHA-256 hash of the exact action payload; any change invalidates it. Level 3 (trading, payments, arbitrary shell, disabling security) is not implemented. |
| Secret leakage | Secrets only in `.env` (mode 600, owned by service user) or the environment. `.env`, `*.db`, `logs/`, `backups/` are git-ignored. pino redacts known secret paths, and a pattern scrubber removes Telegram/Discord/Google/GitHub token shapes and every configured secret value from any log line or outgoing message. Chat errors show a short error code, never a stack trace. |
| Network | No inbound ports needed: Telegram uses long polling, Discord uses an outbound websocket. Health server binds to 127.0.0.1. Only SSH (key-only, ideally restricted to your IP) is open on the VPS. |
| Runaway agent | Persistent `/kill` flag, AbortController on every guarded job, crash → safe `paused` mode, systemd never clears the flag. Concurrency limit and daily AI budget. |
| Tampering with history | `audit_events` is append-only (SQLite triggers abort UPDATE/DELETE). |
| Backups | Online SQLite backups, encrypted before leaving the VPS (age), retention-limited. |

## Operator rules

- Never paste tokens into chat with the bot or into GitHub issues.
- Rotate a token immediately if it is ever committed; deleting the commit is not enough.
- Use a fine-grained, read-only GitHub token for repository monitoring; give write access only
  per repository and only when Milestone 7 code-change workflows are enabled.
- Gemini: prefer a paid-tier API key for business/client data (free-tier terms allow Google to use
  inputs to improve products — check current terms before sending client data).
