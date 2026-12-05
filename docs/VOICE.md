# ZAVIO Mini — Voice control

## Stage 1 (built): voice notes on phone and PC

Hold the mic in **Telegram** (phone app or Telegram Desktop) or send a **Discord voice message**
in a DM to the bot. ZAVIO:

1. checks you are the owner (numeric ID allowlist) **before downloading anything**;
2. converts the audio with `ffmpeg` and transcribes it with **whisper.cpp on your own server**;
   Malayalam or mixed speech is translated to English (`VOICE_TRANSLATE_TO_ENGLISH=true`);
3. runs the text through the same rule-based router as typing, and shows what it heard:
   `🎙 “add task bluemantle, fix login due friday 5 pm”`;
4. optionally answers with a spoken voice note made by **Piper** (also local).

No cloud API, no AI deciding anything: voice can never do more than typing can.

### Things you can say

| Say | Does |
|---|---|
| "What's on today" · "Status" · "What's next" | `/today`, `/status`, `/task next` |
| "Add task Bluemantle, fix login due Friday 5 PM" | task in Bluemantle (project before a comma, or after "to"/"for") |
| "Add task life gym session" | first word that is an exact project short name → that project |
| "Remind me tomorrow at 10 AM to call the client" | reminder |
| "Done task number four" · "Mark task 4 as done" · "Start task 12" | task status (spoken numbers 1–20 understood) |
| "Hey ZAVIO, …" · "Okay, …" | lead-ins are dropped, the rest is the command |
| "Weekly report" · "Show my tasks" · "Projects" | reports and lists |
| "Stop everything" | shows the KILL confirm button (never kills directly from voice) |

### Safety

- Strangers are rejected before the file is downloaded; files over 5 MB / 2 min are refused.
- A transcript can never start with `/`, so "slash kill now" cannot skip the confirm tap.
- If speech-to-text or text-to-speech fails, you get a plain message; typing always works.
- Voice runs as a child process inside the service's memory limit (`MemoryMax=1536M`) with
  `OOMPolicy=continue`, so a failed transcription cannot stop ZAVIO.

### Install on the VPS

```bash
sudo bash /opt/zavio-mini/scripts/install-voice-linux.sh
curl -s http://127.0.0.1:8787/status | jq .checks.voice
```

| Model (`WHISPER_MODEL_NAME`) | Disk | RAM | Notes |
|---|---|---|---|
| `small-q5_1` (default) | ~190 MB | ~0.6 GB | Good English, fair Malayalam. Fine on Oracle Ampere (4 cores). |
| `medium-q5_0` | ~540 MB | ~1 GB | Better Malayalam; about 2× slower. Not for the 1 GB micro VM. |

On the 1 GB `E2.1.Micro` shape use `small-q5_1` and expect a few seconds per note.

## Stage 2 (planned): "Hey ZAVIO" live assistant

A small installable web app (PWA) for phone and PC, connected to the same server:

- push-to-talk and wake word ("Hey ZAVIO") in the browser, live back-and-forth speech;
- reached over **Tailscale** (private network) — still no public port on the VPS;
- streams audio to the same local whisper.cpp / Piper; same router, same allowlist and confirmations;
- per-device pairing token, revocable from chat (`/devices`).

Free-flowing conversation ("move the gym to tomorrow and tell me what's urgent") needs the
optional AI layer (Milestone 9). Without it, voice understands the same phrases as typing.
