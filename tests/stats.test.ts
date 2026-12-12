import { describe, it, expect } from 'vitest';
import { generateKeyPairSync, createVerify, verify as cryptoVerify } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { testApp, testConfig } from './helpers.js';
import { loadConfig, secretValues } from '../src/core/config/index.js';
import { crossedMilestone } from '../src/stats/service.js';
import { parseTable, decodeReport } from '../src/stats/sources.js';
import { matchIntent } from '../src/bot/nl.js';

type Handler = (url: URL, init: RequestInit) => Response | Promise<Response>;

/** Fake internet: first matching route answers; every request is recorded. */
function fakeNet(routes: Array<[RegExp, Handler]>) {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const fetch = (async (input: string | URL, init: RequestInit = {}) => {
    const url = new URL(String(input));
    calls.push({ url: url.toString(), init });
    for (const [re, h] of routes) if (re.test(url.toString())) return h(url, init);
    return new Response('not found', { status: 404 });
  }) as typeof globalThis.fetch;
  return { fetch, calls };
}
const jsonRes = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'zavio-stats-'));
const START = new Date('2026-12-04T06:54:00Z'); // 12:24 IST, Friday 4 Dec
const DAY = 86400_000;

const YT = { YOUTUBE_CLIENT_ID: 'cid.apps.googleusercontent.com', YOUTUBE_CLIENT_SECRET: 'yt-secret-123456', YOUTUBE_REFRESH_TOKEN: '1//refresh-token-abcdef' };

/** YouTube that reports `subs` subscribers and 100 views/day, except `yesterdayViews` for the last day. */
function youtube(state: { subs: number; yesterdayViews: number; tokenStatus?: number }) {
  const seen = new Map<string, number>(); // a day's number stays fixed once reported, like the real API
  return fakeNet([
    [/oauth2\.googleapis\.com\/token/, () => (state.tokenStatus ? jsonRes({ error: 'invalid_grant' }, state.tokenStatus) : jsonRes({ access_token: 'ya29.test' }))],
    [/youtube\/v3\/channels/, (_u, init) => {
      expect((init.headers as Record<string, string>).authorization).toBe('Bearer ya29.test');
      return jsonRes({ items: [{ snippet: { title: 'ZAV Media' }, statistics: { subscriberCount: String(state.subs), viewCount: '250000', videoCount: '42' } }] });
    }],
    [/youtubeanalytics\.googleapis\.com/, (u) => {
      const end = u.searchParams.get('endDate')!;
      const rows: unknown[][] = [];
      for (let d = new Date(u.searchParams.get('startDate')!); d.toISOString().slice(0, 10) <= end; d = new Date(d.getTime() + DAY)) {
        const day = d.toISOString().slice(0, 10);
        if (day === end) seen.set(day, state.yesterdayViews);
        rows.push([day, seen.get(day) ?? 100, 300, 5, 1]);
      }
      return jsonRes({ rows });
    }],
  ]);
}

describe('stats: config', () => {
  it('refuses a half-filled source and names the missing setting', () => {
    expect(() => testConfig({ YOUTUBE_CLIENT_ID: 'x' })).toThrow(/YOUTUBE_CLIENT_SECRET.*YouTube/s);
    expect(() => testConfig({ APPSTORE_ISSUER_ID: 'x', APPSTORE_KEY_ID: 'y' })).toThrow(/APPSTORE_VENDOR_NUMBER/);
    expect(() => testConfig({ GOOGLE_PLAY_BUCKET: 'b' })).toThrow(/GOOGLE_PLAY_PACKAGES/);
  });

  it('own-app links must be https (plain http only on this machine)', () => {
    expect(() => testConfig({ CUSTOM_STATS: 'Shop=http://example.com/stats' })).toThrow(/CUSTOM_STATS/);
    expect(() => testConfig({ CUSTOM_STATS: 'no-url' })).toThrow(/CUSTOM_STATS/);
    const c = testConfig({ CUSTOM_STATS: 'Bluemantle=https://bluemantle.app/stats.json?key=s3cretkey123, Local=http://127.0.0.1:3000/s' });
    expect(c.CUSTOM_STATS).toEqual([
      { name: 'Bluemantle', url: 'https://bluemantle.app/stats.json?key=s3cretkey123' },
      { name: 'Local', url: 'http://127.0.0.1:3000/s' },
    ]);
    // The YouTube secrets and a keyed URL are scrubbed from logs and chat.
    const all = loadConfig({ ...YT, CUSTOM_STATS: 'A=https://a.example/s?key=s3cretkey123', DATABASE_URL: ':memory:' });
    expect(secretValues(all)).toEqual(expect.arrayContaining([YT.YOUTUBE_CLIENT_SECRET, YT.YOUTUBE_REFRESH_TOKEN, 'https://a.example/s?key=s3cretkey123']));
  });

  it('/stats says plainly when nothing is connected', async () => {
    const t = await testApp();
    expect((await t.say('/stats'))!.text).toMatch(/No stats sources connected/);
    expect((await t.say('/stats refresh'))!.text).toMatch(/No stats sources connected/);
    expect(await t.app.dbh.db.selectFrom('scheduled_jobs').select('id').where('kind', '=', 'stats.collect').execute()).toEqual([]);
    await t.app.stop();
  });
});

describe('stats: YouTube', () => {
  it('reads subscribers + yesterday, flags a big day once, and celebrates 1,000 subscribers once', async () => {
    const yt = { subs: 980, yesterdayViews: 350 };
    const net = youtube(yt);
    const t = await testApp(YT, START, undefined, undefined, net.fetch);

    const r1 = (await t.say('/stats refresh'))!.text;
    expect(r1).toContain('YouTube · ZAV Media');
    expect(r1).toMatch(/Subscribers: 980/);
    expect(r1).toMatch(/Views: 350 \(\+250\) · yesterday/);
    expect(r1).toMatch(/Total views: 2,50,000/); // Indian digit grouping
    const spike = t.tg.sent.map((m) => m.text).join('\n');
    expect(spike).toMatch(/📈 ZAV Media: 350 views yesterday — 3\.5× your usual 100\/day/);

    // Same day again: no repeat alert.
    const before = t.tg.sent.length;
    await t.say('/stats refresh');
    expect(t.tg.sent.length).toBe(before);

    // Next day: 1,020 subscribers → milestone message, once.
    t.clock.advance(DAY);
    yt.subs = 1020;
    yt.yesterdayViews = 110;
    const r2 = (await t.say('/stats refresh'))!.text;
    expect(r2).toMatch(/Subscribers: 1,020 \(\+40\)/);
    expect(t.tg.sent.map((m) => m.text).join('\n')).toMatch(/🎉 ZAV Media: 1,000 subscribers! \(now 1,020\)/);
    const n = t.tg.sent.length;
    await t.say('/stats refresh');
    expect(t.tg.sent.length).toBe(n);

    // Week view sums the last 7 days of views and compares with the 7 before.
    const w = (await t.say('/stats week'))!.text;
    expect(w).toMatch(/Views: 960 · 7 days to 4 Dec/); // 110 + 350 + 5×100
    await t.app.stop();
  });

  it('a revoked sign-in shows as "not updated" without leaking the token or URL', async () => {
    const net = youtube({ subs: 10, yesterdayViews: 1, tokenStatus: 400 });
    const t = await testApp(YT, START, undefined, undefined, net.fetch);
    const r = (await t.say('/stats refresh'))!.text;
    expect(r).toMatch(/Not updated:\n• YouTube sign-in: HTTP 400/);
    expect(r).not.toContain(YT.YOUTUBE_REFRESH_TOKEN);
    expect(r).not.toContain('googleapis');
    const h = await t.app.health.report();
    expect(h.checks.stats!.status).toBe('degraded');
    await t.app.stop();
  });
});

describe('stats: own apps (custom JSON)', () => {
  it('stores every number, keeps working apps when one fails, and sends the bearer token', async () => {
    const net = fakeNet([
      [/bluemantle\.app/, (_u, init) => {
        expect((init.headers as Record<string, string>).authorization).toBe('Bearer app-token-12345678');
        return jsonRes({ metrics: { users: 1520, 'signups today': 12, name: 'ignored text', nested: { x: 1 } } });
      }],
      [/broken\.example/, () => new Response('<html>oops</html>', { status: 500 })],
    ]);
    const t = await testApp({
      CUSTOM_STATS: 'Bluemantle=https://bluemantle.app/stats?key=abcdef123456,Broken=https://broken.example/s',
      CUSTOM_STATS_TOKEN: 'app-token-12345678',
    }, START, undefined, undefined, net.fetch);
    const r = (await t.say('/stats refresh'))!.text;
    expect(r).toMatch(/Your apps · Bluemantle\n• Signups today: 12\n• Users: 1,520/);
    expect(r).toMatch(/Not updated:\n• Broken: HTTP 500/);
    expect(r).not.toContain('abcdef123456');
    await t.app.stop();
  });
});

describe('stats: Google Play', () => {
  it('signs in with the service account and reads the UTF-16 install + rating reports', async () => {
    const dir = tmp();
    const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const saFile = path.join(dir, 'sa.json');
    fs.writeFileSync(saFile, JSON.stringify({ client_email: 'zavio@proj.iam.gserviceaccount.com', private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }) }));
    const utf16 = (s: string) => Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(s, 'utf16le')]);
    const net = fakeNet([
      [/oauth2\.googleapis\.com\/token/, async (_u, init) => {
        const jwt = new URLSearchParams(String(init.body)).get('assertion')!;
        const [h, b, s] = jwt.split('.');
        const v = createVerify('RSA-SHA256');
        v.update(`${h}.${b}`);
        expect(v.verify(publicKey, Buffer.from(s!, 'base64url'))).toBe(true);
        expect(JSON.parse(Buffer.from(b!, 'base64url').toString()).scope).toContain('devstorage.read_only');
        return jsonRes({ access_token: 'gcs-token' });
      }],
      [/installs_com\.zav\.app_202612_overview\.csv/, () => new Response(utf16(
        'Date,Package Name,Daily Device Installs,Daily User Installs,Daily User Uninstalls,Active Device Installs\r\n' +
        '2026-12-01,com.zav.app,40,30,4,"1,190"\r\n2026-12-02,com.zav.app,50,45,5,1230\r\n'))],
      [/ratings_com\.zav\.app_202612_overview\.csv/, () => new Response(utf16('Date,Package Name,Daily Average Rating,Total Average Rating\n2026-12-02,com.zav.app,NA,4.37\n'))],
    ]);
    const t = await testApp({ GOOGLE_PLAY_SERVICE_ACCOUNT_FILE: saFile, GOOGLE_PLAY_BUCKET: 'pubsite_prod_rev_123', GOOGLE_PLAY_PACKAGES: 'com.zav.app' }, START, undefined, undefined, net.fetch);
    const r = (await t.say('/stats refresh'))!.text;
    expect(r).toMatch(/Google Play · com\.zav\.app/);
    expect(r).toMatch(/Installs: 45 \(\+15\) · on 2 Dec/); // User installs preferred over device installs
    expect(r).toMatch(/Active installs: 1,230 \(\+40\)/);
    expect(r).toMatch(/Rating: 4\.37/);
    expect(net.calls.some((c) => c.url.includes('pubsite_prod_rev_123'))).toBe(true);
    // Crossing 1,000 active installs between 1 and 2 Dec is not a fresh crossing (both rows arrive at once), but 1,190→1,230 is no milestone either.
    expect(t.tg.sent.map((m) => m.text).join()).not.toMatch(/🎉/);
    await t.app.stop();
  });
});

describe('stats: App Store', () => {
  it('signs an ES256 token, counts first-time downloads only, and reads the public rating', async () => {
    const dir = tmp();
    const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
    const keyFile = path.join(dir, 'AuthKey_ABC123.p8');
    fs.writeFileSync(keyFile, privateKey.export({ type: 'pkcs8', format: 'pem' }));
    const tsv = (rows: string[][]) => gzipSync(['Provider\tTitle\tProduct Type Identifier\tUnits\tApple Identifier', ...rows.map((r) => r.join('\t'))].join('\n'));
    const net = fakeNet([
      [/api\.appstoreconnect\.apple\.com\/v1\/salesReports/, (u, init) => {
        const jwt = (init.headers as Record<string, string>).authorization!.slice('Bearer '.length);
        const [h, b, s] = jwt.split('.');
        expect(cryptoVerify('sha256', Buffer.from(`${h}.${b}`), { key: publicKey, dsaEncoding: 'ieee-p1363' }, Buffer.from(s!, 'base64url'))).toBe(true);
        expect(JSON.parse(Buffer.from(h!, 'base64url').toString())).toMatchObject({ alg: 'ES256', kid: 'ABC123' });
        expect(u.searchParams.get('filter[vendorNumber]')).toBe('87654321');
        if (u.searchParams.get('filter[reportDate]') === '2026-12-03') {
          return new Response(tsv([
            ['APPLE', 'Zav Notes', '1', '12', '1234567890'], // download
            ['APPLE', 'Zav Notes', '1F', '3', '1234567890'], // universal download
            ['APPLE', 'Zav Notes', '7', '40', '1234567890'], // update, not counted
            ['APPLE', 'Other App', '1', '99', '5555555555'], // not in APPSTORE_APP_IDS
          ]));
        }
        return new Response('{"errors":[{"detail":"no sales"}]}', { status: 404 });
      }],
      [/itunes\.apple\.com\/lookup/, (u) => {
        expect(u.searchParams.get('country')).toBe('in');
        return jsonRes({ results: [{ trackId: 1234567890, trackName: 'Zav Notes', averageUserRating: 4.6123, userRatingCount: 87 }] });
      }],
    ]);
    const t = await testApp({
      APPSTORE_ISSUER_ID: '69a6de7e-0000-47e3-e053-5b8c7c11a4d1', APPSTORE_KEY_ID: 'ABC123', APPSTORE_PRIVATE_KEY_FILE: keyFile,
      APPSTORE_VENDOR_NUMBER: '87654321', APPSTORE_APP_IDS: '1234567890',
    }, START, undefined, undefined, net.fetch);
    const r = (await t.say('/stats refresh'))!.text;
    expect(r).toMatch(/App Store · Zav Notes\n• Downloads: 15 · yesterday\n• Rating: 4\.61\n• Ratings: 87/);
    expect(r).not.toMatch(/Other App/);
    await t.app.stop();
  });
});

describe('stats: schedule, safety and reports', () => {
  const custom = () => {
    const state = { users: 400 };
    return { state, ...fakeNet([[/stats\.example/, () => jsonRes({ users: state.users })]]) };
  };

  it('collects every morning at 07:30 IST and adds a Numbers section to the 8 AM agenda', async () => {
    const net = custom();
    const t = await testApp({ CUSTOM_STATS: 'Shop=https://stats.example/s' }, START, undefined, undefined, net.fetch);
    const job = await t.app.dbh.db.selectFrom('scheduled_jobs').selectAll().where('kind', '=', 'stats.collect').executeTakeFirstOrThrow();
    expect(job.run_at).toBe('2026-12-05T02:00:00.000Z'); // 07:30 IST next day
    await t.advance(new Date('2026-12-05T02:00:01Z').getTime() - t.clock.now().getTime());
    expect(net.calls.length).toBe(1);
    net.state.users = 520;
    await t.advance(30 * 60_000); // 08:00 morning agenda
    const agenda = t.tg.sent.find((m) => m.text.startsWith('☀️'))!.text;
    expect(agenda).toMatch(/📈 Numbers\n\nYour apps · Shop\n• Users: 400/);
    // The chain continues: next collection is booked for tomorrow.
    const next = await t.app.dbh.db.selectFrom('scheduled_jobs').select('run_at').where('kind', '=', 'stats.collect').where('status', '=', 'pending').executeTakeFirstOrThrow();
    expect(next.run_at).toBe('2026-12-06T02:00:00.000Z');
    await t.app.stop();
  });

  it('does not contact outside services while paused or stopped', async () => {
    const net = custom();
    const t = await testApp({ CUSTOM_STATS: 'Shop=https://stats.example/s' }, START, undefined, undefined, net.fetch);
    await t.say('/pause');
    expect((await t.say('/stats refresh'))!.text).toMatch(/paused.*\/resume/s);
    await t.advance(new Date('2026-12-05T02:05:00Z').getTime() - t.clock.now().getTime());
    expect(net.calls.length).toBe(0);
    await t.say('/resume');
    await t.advance(1000);
    expect(net.calls.length).toBe(1); // the missed run happens once resumed
    await t.app.stop();
  });

  it('weekly report shows the change over the week', async () => {
    const net = custom();
    const t = await testApp({ CUSTOM_STATS: 'Shop=https://stats.example/s' }, START, undefined, undefined, net.fetch);
    await t.say('/stats refresh');
    t.clock.advance(7 * DAY);
    net.state.users = 640;
    await t.say('/stats refresh');
    const weekly = (await t.say('/report weekly'))!.text;
    expect(weekly).toMatch(/📈 Numbers this week\n\nYour apps · Shop\n• Users: 640 \(\+240\)/);
    expect((await t.say('/report evening'))!.text).not.toMatch(/Numbers/);
    await t.app.stop();
  });

  it('the app can read stats only after pairing', async () => {
    const net = custom();
    const t = await testApp({ CUSTOM_STATS: 'Shop=https://stats.example/s' }, START, undefined, undefined, net.fetch);
    expect((await t.app.web!.inject({ method: 'GET', url: '/api/stats' })).statusCode).toBe(401);
    const code = (await t.say('/pair'))!.text.match(/\b(\d{6})\b/)![1]!;
    const { token } = (await t.app.web!.inject({ method: 'POST', url: '/api/pair', payload: { code, name: 'phone' } })).json();
    await t.say('/stats refresh');
    const res = await t.app.web!.inject({ method: 'GET', url: '/api/stats', headers: { authorization: `Bearer ${token}` } });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ enabled: true, sources: ['Your apps'], groups: [{ subject: 'Shop', lines: [{ label: 'Users', value: '400' }] }], problems: [] });
    await t.app.stop();
  });
});

describe('stats: helpers', () => {
  it('milestones: 100, 200, 500, 1k, 2k, 5k …, highest one crossed', () => {
    expect(crossedMilestone(980, 1020)).toBe(1000);
    expect(crossedMilestone(90, 600)).toBe(500);
    expect(crossedMilestone(1001, 1900)).toBeNull();
    expect(crossedMilestone(99_000, 100_000)).toBe(100_000);
    expect(crossedMilestone(50, 99)).toBeNull();
  });

  it('CSV: quotes, commas in numbers, CRLF, BOMs', () => {
    expect(parseTable('a,b\r\n"1,190","x ""y"""\r\n')).toEqual([{ a: '1,190', b: 'x "y"' }]);
    expect(decodeReport(Buffer.from([0xef, 0xbb, 0xbf, 0x61]))).toBe('a');
  });

  it('understands everyday questions about the numbers', () => {
    for (const s of ["how's my youtube", 'how is my channel doing', 'show me my stats', 'stats', 'how are my apps performing?']) {
      expect(matchIntent(s), s).toMatchObject({ command: 'stats' });
    }
    expect(matchIntent('stats for this week')).toEqual({ command: 'stats', args: 'week' });
  });
});

