# ZAVIO Mini — Web & phone app

One app for **PC (any browser)** and **phone (installs to the home screen like a normal app)**.
ZAVIO itself serves it, so there is nothing extra to host. It shows Today, Tasks, Reminders and a
Chat box (with push-to-talk voice when voice is installed), plus Pause / Resume / Emergency stop.

## Safety model

- The app server binds to **127.0.0.1:8788** only (config refuses anything except localhost or a
  Tailscale `100.64.0.0/10` address). It is never on a public port.
- **Pairing**: send `/pair` to ZAVIO in Telegram or Discord → one-time 6-digit code, valid
  10 minutes, burned after 5 wrong tries, max 10 attempts/minute per address. The app trades it for
  a random 256-bit device key; the server stores only its SHA-256.
- `/devices` lists paired devices; `/devices revoke <id>` locks one out at once. "Unpair this
  device" in the app does the same for itself. A paired device cannot mint new pairing codes.
- Every action goes through the **same command router as chat**: Emergency stop still needs the
  confirm tap, rate limits and the audit log apply (actor `web:device:<id>`).
- Strict Content-Security-Policy (no inline or third-party scripts), no cookies (no CSRF), API
  responses are never cached, the service worker never caches `/api/*`.

## Use it on this PC

Start ZAVIO (`npm start`), send `/pair` in Telegram, open **http://localhost:8788**, type the code.
In Chrome/Edge: menu → *Install ZAVIO* to get it as a desktop app.

## Use it on your phone (private, via Tailscale)

Tailscale is a free private network between your own devices. Nothing is opened to the internet.

1. **Server (VPS or this PC):** install Tailscale and log in:
   ```bash
   curl -fsSL https://tailscale.com/install.sh | sh
   sudo tailscale up
   sudo tailscale serve --bg 8788
   ```
   `tailscale serve` gives the app an HTTPS address like `https://zavio.<your-tailnet>.ts.net`
   (turn on MagicDNS + HTTPS certificates once in the Tailscale admin console → DNS). HTTPS is
   what lets the phone install the app and use the microphone. On Windows, install Tailscale from
   tailscale.com and run `tailscale serve --bg 8788` in an admin terminal.
2. Put that address in the config so `/pair` shows it: `WEB_PUBLIC_URL=https://zavio.<tailnet>.ts.net`
3. **Phone:** install the Tailscale app, log in with the same account.
4. Open the address in Chrome (Android) or Safari (iPhone) → send `/pair` in Telegram → type the code.
5. Android Chrome: menu → **Install app**. iPhone Safari: Share → **Add to Home Screen**.

## Settings (`.env` / `/etc/zavio-mini/zavio-mini.env`)

| Setting | Default | |
|---|---|---|
| `WEB_ENABLED` | `true` | `false` removes the app and `/pair` |
| `WEB_HOST` | `127.0.0.1` | or this machine's Tailscale `100.x.y.z` address |
| `WEB_PORT` | `8788` | |
| `WEB_PUBLIC_URL` | — | address shown with `/pair` codes |

## Files

`web/` (static app: `index.html`, `app.js`, `app.css`, `sw.js`, `manifest.webmanifest`, `icons/`),
`src/web/server.ts` (API + static files, read once at start — restart ZAVIO after editing `web/`),
`src/web/devices.ts` (pairing), `scripts/make-icons.mjs` (regenerates the PNG icons).

Not built yet: push notifications to the app (Telegram/Discord still deliver alerts), wake word.
