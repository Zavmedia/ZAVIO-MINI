# ZAVIO Mini — Stats (YouTube, app downloads, your own apps)

ZAVIO fetches your numbers every morning at **07:30** (`STATS_COLLECT_TIME`), keeps a daily
history, and shows them:

- **Morning agenda (8 AM):** "📈 Numbers": yesterday's values and the change from the day before.
- **Weekly report (Sunday 7 PM):** the last 7 days against the 7 before.
- **On demand:** `/stats`, `/stats week`, `/stats refresh` (fetch now), or just ask "how's my youtube".
  In the app, the **Stats** tab.
- **Alerts:** 🎉 when a total passes 100, 200, 500, 1,000, 2,000, 5,000, 10,000 … and 📈/📉 when a day's
  views, installs or downloads are far above (2×) or below (0.4×) your usual. Each alert is sent once.

Plain code, read-only access, no AI. Pausing or stopping ZAVIO also stops it contacting these
services. Each source is switched on when its settings are filled in. A half-filled source stops
ZAVIO from starting, with a message that names the missing setting. Put the settings in `.env`
(PC) or `/etc/zavio-mini/zavio-mini.env` (VPS), then restart.

Numbers arrive late at the source: YouTube analytics 1–3 days, Play Console about 2 days, Apple the
next day. ZAVIO labels old data ("on 2 Dec") instead of pretending it is yesterday's.

## YouTube (full analytics)

1. In <https://console.cloud.google.com>: create a project, then **Enable APIs**: *YouTube Data API v3*
   and *YouTube Analytics API*.
2. **OAuth consent screen**: External. Add your own Google account as a **test user**.
3. **Credentials → Create credentials → OAuth client ID → Desktop app**. Copy the ID and secret:
   ```
   YOUTUBE_CLIENT_ID=….apps.googleusercontent.com
   YOUTUBE_CLIENT_SECRET=…
   ```
4. On a PC with a browser, in the ZAVIO folder:
   ```
   node --env-file=.env scripts/youtube-auth.mjs
   ```
   Sign in with the account that owns the channel. The script prints
   `YOUTUBE_REFRESH_TOKEN=…`; add that to `.env`.
5. Click **Publish app** on the consent screen. While the app is in "Testing" mode, Google
   expires the sign-in after 7 days. Google may show an "unverified app" warning for your own app;
   that is expected.

Shows subscribers, total views and videos, plus daily views, watch time, and subscribers gained and lost.

## Google Play (installs, rating)

Play Console exports daily reports to a private Cloud Storage bucket. ZAVIO reads those reports.

1. In Google Cloud (same or new project): **IAM → Service accounts → Create**. Then **Keys → Add key → JSON**.
   Save the file on the server, e.g. `/etc/zavio-mini/play-sa.json` (`chmod 600`).
2. In **Play Console → Users and permissions → Invite**, add the service account's email. Give it
   **View app information and download bulk reports** (read-only).
3. In **Play Console → Download reports → Statistics**, copy the Cloud Storage URI. It looks like
   `gs://pubsite_prod_rev_0123…/stats/installs/`; the bucket is the `pubsite_prod_rev_…` part.
   ```
   GOOGLE_PLAY_SERVICE_ACCOUNT_FILE=/etc/zavio-mini/play-sa.json
   GOOGLE_PLAY_BUCKET=pubsite_prod_rev_0123456789
   GOOGLE_PLAY_PACKAGES=com.zav.app,com.zav.other
   ```
   New permissions can take up to a day to reach the reports.

Shows daily installs and uninstalls, active installs, and the average rating.

## Apple App Store (downloads, rating)

1. **App Store Connect → Users and Access → Integrations → App Store Connect API → Team keys → +**.
   Give it the **Sales** role (read-only reports). Download the `AuthKey_XXXX.p8` file; Apple lets you
   download it only once. Store it like the Play file (`chmod 600`).
2. Copy the **Issuer ID** and **Key ID**. Your **Vendor number** is under *Payments and Financial Reports*.
3. Each app's **Apple ID** (numbers) is under *App Information*.
   ```
   APPSTORE_ISSUER_ID=69a6de7e-…
   APPSTORE_KEY_ID=ABC123DEFG
   APPSTORE_PRIVATE_KEY_FILE=/etc/zavio-mini/AuthKey_ABC123DEFG.p8
   APPSTORE_VENDOR_NUMBER=87654321
   APPSTORE_APP_IDS=1234567890
   APPSTORE_COUNTRY=in        # which store's public rating to show
   ```

Shows daily first-time downloads (not updates or re-downloads), the rating and the number of ratings.

## Your own apps or websites

Any app of yours can give ZAVIO numbers through one small link that returns JSON:

```json
{ "users": 1520, "paid_users": 48, "orders_today": 12 }
```

or `{ "metrics": { … } }`. Each number shows as a line; ZAVIO reads it once a day and works out the
change. Up to 20 numbers per app. Text and nested values are ignored.

```
CUSTOM_STATS=Bluemantle=https://bluemantle.app/api/zavio-stats,Shop=https://shop.example/stats.json
CUSTOM_STATS_TOKEN=a-long-random-string   # optional; sent as "Authorization: Bearer …" to every link
```

Links must be `https://` (`http://` only for this machine). Protect the endpoint with the token, so
only ZAVIO can read it, and return counts only, no personal data.

## Not built

Revenue/earnings (YouTube Partner revenue, app sales), per-video breakdowns, charts. Ask if you
want them; they need extra read scopes or reports.
