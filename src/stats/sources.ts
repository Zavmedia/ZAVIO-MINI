import { createSign, sign as cryptoSign } from 'node:crypto';
import { gunzipSync } from 'node:zlib';
import fs from 'node:fs';
import { DateTime } from 'luxon';

/**
 * Read-only connectors for the stats report: YouTube, Google Play, App Store and the
 * owner's own apps. Plain HTTP + JSON/CSV, no SDKs and no AI. Each one returns samples;
 * the StatsService stores them and builds the reports.
 *
 * Error messages never include URLs or response bodies, so a key in a URL or an
 * error page cannot end up in a log or a chat message.
 */

export type SourceId = 'youtube' | 'play' | 'appstore' | 'custom';

export interface Sample {
  source: SourceId;
  /** Channel title, app package, app name, or the custom source's name. */
  subject: string;
  metric: string;
  /** total = running count read now (subscribers); daily = what happened on `day` (views that day). */
  kind: 'total' | 'daily';
  /** YYYY-MM-DD in the app timezone. */
  day: string;
  value: number;
}

export type Fetch = typeof fetch;

export interface CollectCtx {
  now: Date;
  tz: string;
  signal: AbortSignal;
  fetch: Fetch;
}

export interface Connector {
  id: SourceId;
  label: string;
  collect(ctx: CollectCtx): Promise<Sample[]>;
}

export class SourceError extends Error {
  constructor(message: string, readonly retryable = true) {
    super(message);
    this.name = 'SourceError';
  }
}

const TIMEOUT_MS = 20_000;
const MAX_BYTES = 8 * 1024 * 1024;

async function request(ctx: CollectCtx, what: string, url: string, init: RequestInit = {}): Promise<Response> {
  let res: Response;
  try {
    res = await ctx.fetch(url, { ...init, signal: AbortSignal.any([ctx.signal, AbortSignal.timeout(TIMEOUT_MS)]), redirect: 'follow' });
  } catch (err) {
    if (ctx.signal.aborted) throw err;
    throw new SourceError(`${what}: network error (${err instanceof Error ? err.name : 'failed'})`);
  }
  const len = Number(res.headers.get('content-length') ?? 0);
  if (len > MAX_BYTES) throw new SourceError(`${what}: response too large`, false);
  return res;
}

function httpError(what: string, status: number): SourceError {
  const hint =
    status === 401 || status === 403 ? 'access denied — check the key/permissions'
    : status === 429 ? 'rate limited'
    : `HTTP ${status}`;
  return new SourceError(`${what}: ${hint}`, status === 429 || status >= 500);
}

async function json<T>(ctx: CollectCtx, what: string, url: string, init?: RequestInit): Promise<T> {
  const res = await request(ctx, what, url, init);
  if (!res.ok) throw httpError(what, res.status);
  try {
    return (await res.json()) as T;
  } catch {
    throw new SourceError(`${what}: response was not JSON`, false);
  }
}

const b64url = (b: Buffer | string) => Buffer.from(b).toString('base64url');
const localDay = (at: Date, tz: string, minusDays = 0) => DateTime.fromJSDate(at).setZone(tz).minus({ days: minusDays }).toISODate()!;
const num = (v: unknown): number | null => {
  const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' ? Number(v.replace(/,/g, '')) : NaN;
  return Number.isFinite(n) ? n : null;
};

// ---------------------------------------------------------------- YouTube

export interface YouTubeConfig {
  clientId: string;
  clientSecret: string;
  refreshToken: string;
}

/** Scopes the one-time sign-in asks for (scripts/youtube-auth.mjs). Read-only. */
export const YOUTUBE_SCOPES = ['https://www.googleapis.com/auth/youtube.readonly', 'https://www.googleapis.com/auth/yt-analytics.readonly'];

export function youtubeConnector(cfg: YouTubeConfig): Connector {
  return {
    id: 'youtube',
    label: 'YouTube',
    async collect(ctx) {
      const tok = await json<{ access_token?: string }>(ctx, 'YouTube sign-in', 'https://oauth2.googleapis.com/token', {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ client_id: cfg.clientId, client_secret: cfg.clientSecret, refresh_token: cfg.refreshToken, grant_type: 'refresh_token' }),
      });
      if (!tok.access_token) throw new SourceError('YouTube sign-in: no access token (run scripts/youtube-auth.mjs again)', false);
      const auth = { authorization: `Bearer ${tok.access_token}` };

      const ch = await json<{ items?: Array<{ snippet?: { title?: string }; statistics?: Record<string, string> }> }>(
        ctx, 'YouTube channel', 'https://www.googleapis.com/youtube/v3/channels?part=snippet,statistics&mine=true', { headers: auth },
      );
      const item = ch.items?.[0];
      if (!item) throw new SourceError('YouTube channel: this Google account has no channel', false);
      const subject = (item.snippet?.title ?? 'YouTube').slice(0, 60);
      const today = localDay(ctx.now, ctx.tz);
      const out: Sample[] = [];
      const total = (metric: string, v: unknown) => {
        const n = num(v);
        if (n !== null) out.push({ source: 'youtube', subject, metric, kind: 'total', day: today, value: n });
      };
      total('subscribers', item.statistics?.subscriberCount);
      total('views_total', item.statistics?.viewCount);
      total('videos', item.statistics?.videoCount);

      // Analytics lag 1-3 days; asking for the last 10 days fills each day in as it arrives.
      const q = new URLSearchParams({
        ids: 'channel==MINE',
        startDate: localDay(ctx.now, ctx.tz, 10),
        endDate: localDay(ctx.now, ctx.tz, 1),
        metrics: 'views,estimatedMinutesWatched,subscribersGained,subscribersLost',
        dimensions: 'day',
        sort: 'day',
      });
      const rep = await json<{ rows?: unknown[][] }>(ctx, 'YouTube analytics', `https://youtubeanalytics.googleapis.com/v2/reports?${q}`, { headers: auth });
      const names = ['views', 'watch_minutes', 'subs_gained', 'subs_lost'];
      for (const row of rep.rows ?? []) {
        const day = String(row[0]);
        if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) continue;
        names.forEach((metric, i) => {
          const n = num(row[i + 1]);
          if (n !== null) out.push({ source: 'youtube', subject, metric, kind: 'daily', day, value: n });
        });
      }
      return out;
    },
  };
}

// ---------------------------------------------------------------- Google Play

export interface PlayConfig {
  serviceAccountFile: string;
  bucket: string;
  packages: string[];
}

/** Service-account OAuth (RFC 7523 JWT bearer), signed locally with node:crypto. */
async function googleServiceToken(ctx: CollectCtx, file: string, scope: string): Promise<string> {
  let sa: { client_email?: string; private_key?: string };
  try {
    sa = JSON.parse(fs.readFileSync(file, 'utf8')) as typeof sa;
  } catch {
    throw new SourceError('Google Play: cannot read the service account file', false);
  }
  if (!sa.client_email || !sa.private_key) throw new SourceError('Google Play: service account file has no client_email/private_key', false);
  const iat = Math.floor(ctx.now.getTime() / 1000);
  const head = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const body = b64url(JSON.stringify({ iss: sa.client_email, scope, aud: 'https://oauth2.googleapis.com/token', iat, exp: iat + 3600 }));
  const signer = createSign('RSA-SHA256');
  signer.update(`${head}.${body}`);
  const jwt = `${head}.${body}.${signer.sign(sa.private_key).toString('base64url')}`;
  const tok = await json<{ access_token?: string }>(ctx, 'Google Play sign-in', 'https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: jwt }),
  });
  if (!tok.access_token) throw new SourceError('Google Play sign-in: no access token', false);
  return tok.access_token;
}

/** Play Console reports are UTF-16 CSV; decode by BOM. */
export function decodeReport(buf: Buffer): string {
  if (buf[0] === 0xff && buf[1] === 0xfe) return buf.subarray(2).toString('utf16le');
  if (buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) return buf.subarray(3).toString('utf8');
  return buf.toString('utf8');
}

/** Small CSV/TSV parser: quoted fields, "" escapes, CRLF. Returns rows as header→value maps. */
export function parseTable(text: string, delim = ','): Array<Record<string, string>> {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (quoted) {
      if (c === '"' && text[i + 1] === '"') { field += '"'; i++; }
      else if (c === '"') quoted = false;
      else field += c;
    } else if (c === '"' && field === '') quoted = true;
    else if (c === delim) { row.push(field); field = ''; }
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i++;
      row.push(field); field = '';
      if (row.some((f) => f !== '')) rows.push(row);
      row = [];
    } else field += c;
  }
  row.push(field);
  if (row.some((f) => f !== '')) rows.push(row);
  const [head, ...data] = rows;
  if (!head) return [];
  return data.map((r) => Object.fromEntries(head.map((h, i) => [h.trim(), (r[i] ?? '').trim()])));
}

/** Play column → our metric. Column names differ between report generations; the first present wins. */
const PLAY_INSTALL_COLUMNS: Array<[string, 'total' | 'daily', string[]]> = [
  ['installs', 'daily', ['Daily User Installs', 'Daily Device Installs', 'Install events']],
  ['uninstalls', 'daily', ['Daily User Uninstalls', 'Daily Device Uninstalls', 'Uninstall events']],
  ['active_installs', 'total', ['Active Device Installs']],
  ['total_installs', 'total', ['Total User Installs']],
];

export function playConnector(cfg: PlayConfig): Connector {
  return {
    id: 'play',
    label: 'Google Play',
    async collect(ctx) {
      const token = await googleServiceToken(ctx, cfg.serviceAccountFile, 'https://www.googleapis.com/auth/devstorage.read_only');
      const now = DateTime.fromJSDate(ctx.now).setZone(ctx.tz);
      // Reports lag ~2 days, so early in a month the useful rows are in last month's file.
      const months = [...new Set([now.toFormat('yyyyLL'), now.minus({ days: 4 }).toFormat('yyyyLL')])];
      const out: Sample[] = [];
      const get = async (object: string): Promise<Array<Record<string, string>> | null> => {
        const url = `https://storage.googleapis.com/storage/v1/b/${encodeURIComponent(cfg.bucket)}/o/${encodeURIComponent(object)}?alt=media`;
        const res = await request(ctx, 'Google Play report', url, { headers: { authorization: `Bearer ${token}` } });
        if (res.status === 404) return null; // no file for that month (yet)
        if (!res.ok) throw httpError('Google Play report', res.status);
        return parseTable(decodeReport(Buffer.from(await res.arrayBuffer())));
      };
      for (const pkg of cfg.packages) {
        for (const ym of months) {
          for (const r of (await get(`stats/installs/installs_${pkg}_${ym}_overview.csv`)) ?? []) {
            const day = r['Date'];
            if (!day || !/^\d{4}-\d{2}-\d{2}$/.test(day)) continue;
            for (const [metric, kind, cols] of PLAY_INSTALL_COLUMNS) {
              const col = cols.find((c) => c in r && r[c] !== '');
              const n = col ? num(r[col]) : null;
              if (n !== null) out.push({ source: 'play', subject: pkg, metric, kind, day, value: n });
            }
          }
          for (const r of (await get(`stats/ratings/ratings_${pkg}_${ym}_overview.csv`)) ?? []) {
            const day = r['Date'];
            const n = num(r['Total Average Rating']);
            if (day && /^\d{4}-\d{2}-\d{2}$/.test(day) && n !== null && n > 0) out.push({ source: 'play', subject: pkg, metric: 'rating', kind: 'total', day, value: n });
          }
        }
      }
      return out;
    },
  };
}

// ---------------------------------------------------------------- App Store

export interface AppStoreConfig {
  issuerId: string;
  keyId: string;
  privateKeyFile: string;
  vendorNumber: string;
  appIds: string[];
  country: string;
}

/** First-time downloads (not updates or re-downloads) in Apple's sales reports. */
const APPLE_DOWNLOAD_TYPES = new Set(['1', '1F', '1T', 'F1', '1E', '1EP', '1EU']);

export function appStoreConnector(cfg: AppStoreConfig): Connector {
  return {
    id: 'appstore',
    label: 'App Store',
    async collect(ctx) {
      let key: string;
      try {
        key = fs.readFileSync(cfg.privateKeyFile, 'utf8');
      } catch {
        throw new SourceError('App Store: cannot read the .p8 key file', false);
      }
      const iat = Math.floor(ctx.now.getTime() / 1000);
      const head = b64url(JSON.stringify({ alg: 'ES256', kid: cfg.keyId, typ: 'JWT' }));
      const body = b64url(JSON.stringify({ iss: cfg.issuerId, iat, exp: iat + 1200, aud: 'appstoreconnect-v1' }));
      let sig: string;
      try {
        sig = cryptoSign('sha256', Buffer.from(`${head}.${body}`), { key, dsaEncoding: 'ieee-p1363' }).toString('base64url');
      } catch {
        throw new SourceError('App Store: the .p8 key could not be used', false);
      }
      const jwt = `${head}.${body}.${sig}`;
      const out: Sample[] = [];
      const wanted = new Set(cfg.appIds);
      const names = new Map<string, string>();

      // Daily summary sales report: yesterday and the day before (Apple publishes the next morning, US time).
      for (const back of [1, 2]) {
        const day = localDay(ctx.now, ctx.tz, back);
        const q = new URLSearchParams({
          'filter[frequency]': 'DAILY', 'filter[reportType]': 'SALES', 'filter[reportSubType]': 'SUMMARY',
          'filter[vendorNumber]': cfg.vendorNumber, 'filter[reportDate]': day, 'filter[version]': '1_0',
        });
        const res = await request(ctx, 'App Store sales report', `https://api.appstoreconnect.apple.com/v1/salesReports?${q}`, {
          headers: { authorization: `Bearer ${jwt}`, accept: 'application/a-gzip' },
        });
        if (res.status === 404) continue; // not published yet, or no sales that day
        if (!res.ok) throw httpError('App Store sales report', res.status);
        let text: string;
        try {
          text = gunzipSync(Buffer.from(await res.arrayBuffer())).toString('utf8');
        } catch {
          throw new SourceError('App Store sales report: could not unpack', false);
        }
        const perApp = new Map<string, number>();
        for (const r of parseTable(text, '\t')) {
          const id = r['Apple Identifier'] ?? '';
          if (!APPLE_DOWNLOAD_TYPES.has(r['Product Type Identifier'] ?? '')) continue;
          if (wanted.size && !wanted.has(id)) continue;
          names.set(id, (r['Title'] || id).slice(0, 60));
          perApp.set(id, (perApp.get(id) ?? 0) + (num(r['Units']) ?? 0));
        }
        for (const [id, units] of perApp) out.push({ source: 'appstore', subject: names.get(id)!, metric: 'downloads', kind: 'daily', day, value: units });
      }

      // Public rating for each listed app (no key needed).
      if (cfg.appIds.length) {
        const look = await json<{ results?: Array<{ trackId?: number; trackName?: string; averageUserRating?: number; userRatingCount?: number }> }>(
          ctx, 'App Store ratings', `https://itunes.apple.com/lookup?id=${cfg.appIds.join(',')}&country=${cfg.country}`,
        );
        const today = localDay(ctx.now, ctx.tz);
        for (const a of look.results ?? []) {
          const subject = names.get(String(a.trackId)) ?? (a.trackName ?? String(a.trackId)).slice(0, 60);
          if (typeof a.averageUserRating === 'number' && a.userRatingCount) out.push({ source: 'appstore', subject, metric: 'rating', kind: 'total', day: today, value: Math.round(a.averageUserRating * 100) / 100 });
          if (typeof a.userRatingCount === 'number') out.push({ source: 'appstore', subject, metric: 'ratings_count', kind: 'total', day: today, value: a.userRatingCount });
        }
      }
      return out;
    },
  };
}

// ---------------------------------------------------------------- Your own apps

/**
 * GET a JSON stats link from one of the owner's own apps. Accepted shapes:
 *   { "users": 1520, "signups_today": 12 }
 *   { "metrics": { "users": 1520 } }
 * Each number becomes a running total, read once a day. Up to 20 metrics.
 */
export function customConnector(sources: Array<{ name: string; url: string }>, token?: string): Connector {
  return {
    id: 'custom',
    label: 'Your apps',
    async collect(ctx) {
      const out: Sample[] = [];
      const today = localDay(ctx.now, ctx.tz);
      const failures: string[] = [];
      for (const s of sources) {
        try {
          const body = await json<unknown>(ctx, s.name, s.url, { headers: { accept: 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) } });
          const obj = body && typeof body === 'object' && 'metrics' in body ? (body as { metrics: unknown }).metrics : body;
          if (!obj || typeof obj !== 'object' || Array.isArray(obj)) throw new SourceError(`${s.name}: expected a JSON object of numbers`, false);
          let count = 0;
          for (const [k, v] of Object.entries(obj)) {
            const n = num(v);
            if (n === null || !/^[A-Za-z0-9_ .-]{1,40}$/.test(k) || count >= 20) continue;
            out.push({ source: 'custom', subject: s.name, metric: k, kind: 'total', day: today, value: n });
            count++;
          }
        } catch (err) {
          if (ctx.signal.aborted) throw err;
          failures.push(err instanceof Error ? err.message : `${s.name}: failed`);
        }
      }
      // One bad app must not hide the others: return what worked, report the rest.
      if (failures.length) throw Object.assign(new SourceError(failures.join('; ')), { partial: out });
      return out;
    },
  };
}
