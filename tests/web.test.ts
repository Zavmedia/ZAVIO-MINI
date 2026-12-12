import { describe, it, expect } from 'vitest';
import { testApp, testConfig, FakeVoice, OWNER_TG, OWNER_DC, STRANGER } from './helpers.js';
import { loadConfig } from '../src/core/config/index.js';

type T = Awaited<ReturnType<typeof testApp>>;

/** Pair a device through the real flow: /pair in Telegram → code → POST /api/pair. */
async function pair(t: T, name = 'Test phone') {
  const r = await t.say('/pair');
  const code = r!.text.match(/\b(\d{6})\b/)![1]!;
  const res = await t.app.web!.inject({ method: 'POST', url: '/api/pair', payload: { code, name } });
  expect(res.statusCode).toBe(200);
  return res.json() as { token: string; device: { id: number; name: string } };
}

const auth = (token: string) => ({ authorization: `Bearer ${token}` });

describe('web app: pairing and access', () => {
  it('refuses every API call from an unpaired device', async () => {
    const t = await testApp();
    for (const [method, url] of [['GET', '/api/state'], ['POST', '/api/chat'], ['POST', '/api/tap'], ['POST', '/api/voice'], ['POST', '/api/unpair']] as const) {
      const res = await t.app.web!.inject({ method, url, headers: auth('x'.repeat(43)), payload: {} });
      expect(res.statusCode, url).toBe(401);
    }
    expect((await t.app.web!.inject({ method: 'GET', url: '/api/state' })).statusCode).toBe(401);
    await t.app.stop();
  });

  it('pairs with a one-time code, stores only a hash, and the code cannot be reused', async () => {
    const t = await testApp();
    const r = await t.say('/pair');
    const code = r!.text.match(/\b(\d{6})\b/)![1]!;
    const ok = await t.app.web!.inject({ method: 'POST', url: '/api/pair', payload: { code, name: 'Pixel <script>' } });
    expect(ok.statusCode).toBe(200);
    const { token, device } = ok.json();
    expect(token).toMatch(/^[\w-]{43}$/);
    expect(device.name).toBe('Pixel script'); // name is sanitised
    const row = await t.app.dbh.db.selectFrom('devices').selectAll().executeTakeFirstOrThrow();
    expect(row.token_hash).not.toContain(token);
    expect(row.token_hash).toMatch(/^[0-9a-f]{64}$/);
    const again = await t.app.web!.inject({ method: 'POST', url: '/api/pair', payload: { code, name: 'x' } });
    expect(again.statusCode).toBe(403);
    expect((await t.app.web!.inject({ method: 'GET', url: '/api/state', headers: auth(token) })).statusCode).toBe(200);
    await t.app.stop();
  });

  it('burns the code after 5 wrong guesses and expires it after 10 minutes', async () => {
    const t = await testApp();
    const code = (await t.say('/pair'))!.text.match(/\b(\d{6})\b/)![1]!;
    const wrong = code === '000000' ? '111111' : '000000';
    for (let i = 0; i < 5; i++) {
      const res = await t.app.web!.inject({ method: 'POST', url: '/api/pair', payload: { code: wrong } });
      expect(res.statusCode).toBe(403);
    }
    expect((await t.app.web!.inject({ method: 'POST', url: '/api/pair', payload: { code } })).statusCode).toBe(403);

    const code2 = (await t.say('/pair'))!.text.match(/\b(\d{6})\b/)![1]!;
    t.clock.advance(11 * 60_000);
    const late = await t.app.web!.inject({ method: 'POST', url: '/api/pair', payload: { code: code2 } });
    expect(late.statusCode).toBe(403);
    expect(late.json().error).toMatch(/No active pairing code/);
    await t.app.stop();
  });

  it('only owners can ask for a code; a paired device cannot mint more codes', async () => {
    const t = await testApp();
    expect((await t.say('/pair', STRANGER))?.text ?? '').not.toMatch(/\d{6}/);
    const { token } = await pair(t);
    const res = await t.app.web!.inject({ method: 'POST', url: '/api/chat', headers: auth(token), payload: { text: '/pair' } });
    expect(res.json().reply.text).toMatch(/already paired/);
    expect(res.json().reply.text).not.toMatch(/\d{6}/);
    await t.app.stop();
  });

  it('revoking a device (from chat or from the app) locks it out at once', async () => {
    const t = await testApp();
    const a = await pair(t, 'Phone A');
    const b = await pair(t, 'Phone B');
    expect((await t.say('/devices'))!.text).toMatch(/#1 Phone A[\s\S]*#2 Phone B/);
    expect((await t.say(`/devices revoke ${a.device.id}`))!.text).toMatch(/can no longer use ZAVIO/);
    expect((await t.app.web!.inject({ method: 'GET', url: '/api/state', headers: auth(a.token) })).statusCode).toBe(401);
    expect((await t.app.web!.inject({ method: 'POST', url: '/api/unpair', headers: auth(b.token), payload: {} })).statusCode).toBe(200);
    expect((await t.app.web!.inject({ method: 'GET', url: '/api/state', headers: auth(b.token) })).statusCode).toBe(401);
    expect((await t.say('/devices'))!.text).toMatch(/No paired devices/);
    await t.app.stop();
  });

  it('rate-limits pairing attempts per address', async () => {
    const t = await testApp();
    let last = 0;
    for (let i = 0; i < 12; i++) last = (await t.app.web!.inject({ method: 'POST', url: '/api/pair', payload: { code: '123456' } })).statusCode;
    expect(last).toBe(429);
    await t.app.stop();
  });
});

describe('web app: using ZAVIO', () => {
  it('state shows mode, tasks with projects, next task, project progress and reminders', async () => {
    const t = await testApp();
    const { token } = await pair(t);
    await t.say('/task add bluemantle: fix login due tomorrow 5pm !high ~2h');
    await t.say('remind me in 2 hours to stretch');
    const s = (await t.app.web!.inject({ method: 'GET', url: '/api/state', headers: auth(token) })).json();
    expect(s.mode).toBe('running');
    expect(s.next).toMatchObject({ id: 1, title: 'fix login', priority: 'high', project: { name: 'Bluemantle' } });
    expect(s.tasks).toHaveLength(1);
    expect(s.projects.find((p: { slug: string }) => p.slug === 'bluemantle')).toMatchObject({ open: 1, pct: 0 });
    expect(s.reminders[0]).toMatchObject({ title: 'stretch', recurring: false });
    expect(s.voice).toEqual({ listen: false, speak: false });
    await t.app.stop();
  });

  it('chat and buttons go through the same rules: kill needs a confirm tap', async () => {
    const t = await testApp();
    const { token } = await pair(t);
    const chat = (text: string) => t.app.web!.inject({ method: 'POST', url: '/api/chat', headers: auth(token), payload: { text } }).then((r) => r.json().reply);
    const tap = (data: string) => t.app.web!.inject({ method: 'POST', url: '/api/tap', headers: auth(token), payload: { data } }).then((r) => r.json().reply);

    expect((await chat('add task call the bank')).text).toMatch(/Added #1/);
    expect((await tap('task:done:1')).text).toMatch(/#1/);
    expect((await t.app.tasks.get(1)).status).toBe('completed');

    const k = await chat('stop everything');
    expect(t.app.gate.mode).toBe('running');
    const confirm = k.buttons.flat().find((b: { style?: string }) => b.style === 'danger');
    expect(confirm.data).toMatch(/^ctl:kill:/);
    await tap(confirm.data);
    expect(t.app.gate.mode).toBe('killed');
    // The kill is audited against the device that confirmed it.
    const audit = await t.app.dbh.db.selectFrom('audit_events').select(['actor_id', 'action']).where('actor_id', 'like', 'web:device:%').execute();
    expect(audit.length).toBeGreaterThan(0);
    await t.app.stop();
  });

  it('a stranger in chat cannot use buttons minted for a device', async () => {
    const t = await testApp();
    const { token } = await pair(t);
    const k = (await t.app.web!.inject({ method: 'POST', url: '/api/chat', headers: auth(token), payload: { text: '/kill' } })).json().reply;
    const data = k.buttons.flat().find((b: { style?: string }) => b.style === 'danger').data;
    await t.tap(data, STRANGER);
    expect(t.app.gate.mode).toBe('running');
    await t.app.stop();
  });

  it('rejects bad input without crashing', async () => {
    const t = await testApp();
    const { token } = await pair(t);
    const bad = [
      { url: '/api/chat', payload: { text: '' } },
      { url: '/api/chat', payload: { text: 'x'.repeat(2001) } },
      { url: '/api/tap', payload: { data: '<script>' } },
      { url: '/api/voice', payload: { nope: 1 } },
    ];
    for (const b of bad) expect((await t.app.web!.inject({ method: 'POST', headers: auth(token), ...b })).statusCode, b.url).toBe(400);
    const huge = await t.app.web!.inject({ method: 'POST', url: '/api/chat', headers: { ...auth(token), 'content-type': 'application/json' }, payload: JSON.stringify({ text: 'a'.repeat(70_000) }) });
    expect(huge.statusCode).toBe(413);
    await t.app.stop();
  });

  it('voice messages from the app are transcribed and answered like typing', async () => {
    const voice = new FakeVoice();
    const t = await testApp({}, new Date('2026-12-04T06:54:00Z'), testConfig({ TELEGRAM_ALLOWED_USER_IDS: OWNER_TG, DISCORD_ALLOWED_USER_IDS: OWNER_DC }), voice);
    const { token } = await pair(t);
    voice.heard = 'add task call the bank';
    const res = await t.app.web!.inject({ method: 'POST', url: '/api/voice', headers: { ...auth(token), 'content-type': 'audio/webm' }, payload: Buffer.from('fake-webm') });
    expect(res.statusCode).toBe(200);
    expect(res.json().reply.text).toMatch(/^🎙 “add task call the bank”[\s\S]*Added #1/);
    expect(res.json().reply.voice).toBe(Buffer.from('OggS-fake').toString('base64'));
    await t.app.stop();
  });
});

describe('web app: static files and headers', () => {
  it('serves the app with a strict CSP and never serves files outside web/', async () => {
    const t = await testApp();
    const home = await t.app.web!.inject({ method: 'GET', url: '/' });
    expect(home.statusCode).toBe(200);
    expect(home.headers['content-type']).toMatch(/text\/html/);
    expect(home.headers['content-security-policy']).toMatch(/default-src 'none'; script-src 'self'/);
    expect(home.headers['x-frame-options']).toBe('DENY');
    expect(home.body).toMatch(/<script type="module" src="\/app.js\?v=[0-9a-f]{10}">/);
    for (const url of ['/app.js', '/app.css', '/sw.js', '/manifest.webmanifest', '/icons/icon-192.png']) {
      expect((await t.app.web!.inject({ method: 'GET', url })).statusCode, url).toBe(200);
    }
    for (const url of ['/../package.json', '/..%2fpackage.json', '/%2e%2e/.env', '/.env', '/src/app.ts', '/web/app.js']) {
      const r = await t.app.web!.inject({ method: 'GET', url });
      expect(r.statusCode, url).toBe(404);
    }
    expect((await t.app.web!.inject({ method: 'GET', url: '/tasks' })).body).toMatch(/<title>ZAVIO/); // SPA fallback
    // Updates must reach the phone on the next load: code is revalidated, never cached blindly.
    for (const url of ['/', '/app.js', '/app.css', '/sw.js']) expect((await t.app.web!.inject({ method: 'GET', url })).headers['cache-control'], url).toBe('no-cache');
    await t.app.stop();
  });

  it('never lets API responses be cached', async () => {
    const t = await testApp();
    const { token } = await pair(t);
    const r = await t.app.web!.inject({ method: 'GET', url: '/api/state', headers: auth(token) });
    expect(r.headers['cache-control']).toBe('no-store');
    await t.app.stop();
  });
});

describe('web app: config', () => {
  it('binds only to localhost or a Tailscale address', () => {
    const base = { NODE_ENV: 'test', DATABASE_URL: ':memory:' };
    expect(() => loadConfig({ ...base, WEB_HOST: '0.0.0.0' })).toThrow(/WEB_HOST/);
    expect(() => loadConfig({ ...base, WEB_HOST: '192.168.1.5' })).toThrow(/WEB_HOST/);
    expect(() => loadConfig({ ...base, WEB_HOST: '100.200.1.1' })).toThrow(/WEB_HOST/);
    expect(loadConfig({ ...base, WEB_HOST: '100.101.7.8' }).WEB_HOST).toBe('100.101.7.8');
    expect(loadConfig(base).WEB_HOST).toBe('127.0.0.1');
  });

  it('WEB_ENABLED=false removes the app and /pair says so', async () => {
    const t = await testApp({ WEB_ENABLED: 'false' });
    expect(t.app.web).toBeUndefined();
    expect((await t.say('/pair'))!.text).toMatch(/turned off/);
    await t.app.stop();
  });
});
