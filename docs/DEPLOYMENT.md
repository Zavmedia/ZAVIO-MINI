# ZAVIO Mini — Deployment

Primary target: **Oracle Cloud Infrastructure (OCI) Linux VM**. Secondary: Windows Server VPS.
The service runs entirely on the VPS; your laptop can be off.

## 1. Oracle Cloud requirements

### Instance

| Setting | Recommendation | Notes |
|---|---|---|
| Shape | `VM.Standard.A1.Flex` (Ampere, ARM64), **1 OCPU / 6 GB RAM** | Always Free covers up to 4 OCPU / 24 GB in total. ZAVIO Mini idles at roughly 80–150 MB RAM; 6 GB leaves room for builds and later features. |
| Fallback shape | `VM.Standard.E2.1.Micro` (1 GB RAM) | Works, but add 2 GB swap; `npm ci` on 1 GB is slow. |
| Image | **Canonical Ubuntu 24.04 LTS (aarch64)** | Oracle Linux 9 also works; scripts target Ubuntu/Debian first. |
| Boot volume | Default (≥ 47 GB) | SQLite DB + logs stay well under 1 GB for a long time. |
| Networking | Public subnet, public IPv4 | Needed only for your SSH access. |
| Ingress rules | **TCP 22 only**, ideally source-restricted to your IP | No ports for the bot: Telegram long-polling and the Discord gateway are outbound connections. |
| Region | Your home region (e.g. Mumbai / Hyderabad) | A1 capacity can be temporarily unavailable ("Out of host capacity"); retry later or try another availability domain. |

### Account caveat: idle reclamation

Oracle may stop **Always Free** instances it considers idle over 7 days (low CPU, network and,
for A1, memory utilisation). ZAVIO Mini is deliberately lightweight, so it can look idle.
The supported fix is to **upgrade the tenancy to Pay As You Go** — you keep Always Free
resources at no charge, and idle reclamation does not apply to paid accounts. Set a budget alert
at a small amount (e.g. ₹100) so you are told if anything ever starts billing.
Do not use "fake load" scripts; they violate the spirit of the terms and waste resources.

### Software on the VM (installed by `scripts/install-linux.sh`)

- Node.js 24 LTS (NodeSource), `git`, `build-essential`, `python3` (fallback for native module build)
- `sqlite3` CLI (inspection), `age` (backup encryption), `logrotate`, `chrony` (time sync — reminders depend on a correct clock)
- Dedicated system user `zavio` with no login shell; app in `/opt/zavio-mini`, data in `/var/lib/zavio-mini`, logs in `/var/log/zavio-mini`
- systemd unit `zavio-mini.service` (`deploy/systemd/`)

Ubuntu images on OCI ship with restrictive iptables rules. Because no inbound bot ports are
needed, you do not have to change them.

## 2. Secrets you will need

| Secret / ID | Where to get it | Needed from |
|---|---|---|
| `TELEGRAM_BOT_TOKEN` | Telegram → @BotFather → `/newbot` | Milestone 2 |
| `TELEGRAM_ALLOWED_USER_IDS` | Your numeric user ID (e.g. from @userinfobot) | Milestone 2 |
| `DISCORD_BOT_TOKEN`, `DISCORD_APPLICATION_ID` | discord.com/developers → New Application → Bot | Milestone 2 |
| `DISCORD_ALLOWED_USER_IDS` | Discord → Settings → Advanced → Developer Mode → right-click yourself → Copy User ID | Milestone 2 |
| `DISCORD_ALLOWED_GUILD_IDS`, `DISCORD_CONTROL_CHANNEL_ID` | Your private server and a control channel (Copy ID) | Milestone 2 |
| `GEMINI_API_KEY` | aistudio.google.com → Get API key | Milestone 5 |
| Backup destination | OCI Object Storage bucket + Customer Secret Key (S3-compatible) | Milestone 8 |
| Backup encryption key | `age-keygen` — keep the private key **off** the VPS | Milestone 8 |
| GitHub read-only token (optional) | Fine-grained PAT, read-only, selected repos | Milestone 7 |
| Search provider key (optional) | e.g. Brave Search / Tavily | Milestone 7 |

Discord: the bot needs **no privileged intents** — it acts on slash commands, DMs and messages
that mention it. Invite it with the `bot` and `applications.commands` scopes only.

### First contact with the bots

- **Telegram:** open your bot and send `/start` once. Telegram bots can't message a user who
  hasn't messaged them first, so reminders can't reach you until you do this.
- **Discord:** invite the bot to your private server using the `bot` and `applications.commands`
  scopes. Slash commands appear immediately in the servers listed in `DISCORD_ALLOWED_GUILD_IDS`
  (global registration can take longer). You can also DM the bot, or @mention it in an allowed
  channel. If you set `DISCORD_CONTROL_CHANNEL_ID`, notifications go to that channel; otherwise
  they come by DM.
- If one platform's token is wrong or the platform is down, the other keeps working.
  `/health` shows which one is down.

## 3. Install on Linux (VM)

```bash
# On the VM, as a sudo user
git clone https://github.com/Zavmedia/ZAVIO-MINI.git /tmp/zavio-src
sudo bash /tmp/zavio-src/scripts/install-linux.sh
sudo -u zavio nano /etc/zavio-mini/zavio-mini.env      # fill in secrets
sudo systemctl enable --now zavio-mini
systemctl status zavio-mini
curl -s http://127.0.0.1:8787/status | jq                # on the VM only
journalctl -u zavio-mini -f
```

### Updating

```bash
sudo bash /opt/zavio-mini/scripts/update-linux.sh     # git pull, npm ci, build, migrate, restart
```

Deployment is **pull-based**: the VM pulls from GitHub. GitHub Actions only runs tests, so you do
not have to open SSH to GitHub's runner IP ranges or store an SSH key in GitHub secrets.

## 4. Restart and recovery behaviour

- `Restart=on-failure` with a start-rate limit, `WantedBy=multi-user.target` → starts on boot.
- The execution mode lives in the database. A crash restarts the process in **paused** mode;
  a killed service stays killed after restart or reboot. Use `/recover` then `/resume` from your
  phone.

## 5. Backups

`npm run backup` makes a consistent online copy of the SQLite database (safe while running).
Milestone 8 adds a systemd timer that encrypts it with `age` and uploads to OCI Object Storage
(20 GB Always Free), keeping 14 daily + 8 weekly copies, plus a tested restore procedure.

## 6. Windows Server (secondary)

Install Node 24 LTS, clone to `C:\zavio-mini`, `npm ci && npm run build`, set environment
variables in a file readable only by the service account, and register `node dist/main.js` as a
service with WinSW or NSSM (restart on failure). Full PowerShell scripts arrive in Milestone 8.
