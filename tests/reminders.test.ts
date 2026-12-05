import { describe, it, expect } from 'vitest';
import { testApp, OWNER_TG } from './helpers.js';
import { createApp } from '../src/app.js';
import { FakeChannel, silentLogger } from './helpers.js';

const MIN = 60_000;

describe('reminders end-to-end (fake clock, fake channels)', () => {
  it('creates from natural language and delivers once, on time, with action buttons', async () => {
    const { say, tg, dc, advance, app } = await testApp();
    const r = await say('remind me in 30 minutes to check the oven');
    expect(r?.text).toMatch(/Reminder #1 set/);
    expect(r?.text).toMatch(/check the oven/);

    await advance(29 * MIN);
    expect(tg.sent).toHaveLength(0);
    await advance(1 * MIN);
    expect(tg.sent).toHaveLength(1);
    expect(tg.sent[0]!.text).toMatch(/Reminder: check the oven/);
    expect(tg.sent[0]!.buttons?.[0]?.map((b) => b.data)).toEqual(['rem:done:1', 'rem:snz:1:15', 'rem:snz:1:60', 'rem:cxl:1']);
    expect(dc.sent).toHaveLength(0); // auto = primary only

    await advance(60 * MIN); // no duplicate
    expect(tg.sent).toHaveLength(1);
    expect((await app.reminders.get(1)).status).toBe('sent');
    await app.stop();
  });

  it('does not create duplicates when the same request is repeated', async () => {
    const { say, app } = await testApp();
    await say('remind me tomorrow at 10am to call the client');
    const again = await say('Remind me tomorrow at 10 AM to call the client');
    expect(again?.text).toMatch(/already have this reminder/);
    expect(await app.reminders.listOpen()).toHaveLength(1);
    await app.stop();
  });

  it('falls back to Discord when Telegram is down', async () => {
    const { say, tg, dc, advance, app } = await testApp();
    tg.failAlways = true;
    await say('remind me in 5 minutes to stretch');
    await advance(5 * MIN);
    expect(dc.sent[0]?.text).toMatch(/stretch/);
    await app.stop();
  });

  it('retries when every channel is down, then delivers when one returns', async () => {
    const { say, tg, dc, advance, app } = await testApp();
    tg.ready = false;
    dc.ready = false;
    await say('remind me in 5 minutes to stretch');
    await advance(5 * MIN);
    await advance(10 * MIN);
    expect(tg.sent).toHaveLength(0);
    tg.ready = true;
    await advance(30 * MIN);
    expect(tg.sent).toHaveLength(1);
    const deliveries = await app.dbh.db.selectFrom('reminder_deliveries').selectAll().execute();
    expect(deliveries.filter((d) => d.status === 'failed').length).toBeGreaterThanOrEqual(1);
    expect(deliveries.filter((d) => d.status === 'sent')).toHaveLength(1);
    await app.stop();
  });

  it('marks a reminder failed after max attempts and surfaces it in /today', async () => {
    const { say, tg, dc, advance, app } = await testApp();
    tg.ready = false;
    dc.ready = false;
    await say('remind me in 5 minutes to stretch');
    for (let i = 0; i < 12; i++) await advance(31 * MIN);
    expect((await app.reminders.get(1)).status).toBe('failed');
    expect((await say('/today'))?.text).toMatch(/Failed deliveries[\s\S]*stretch/);
    await app.stop();
  });

  it('recurring reminders advance to the next occurrence after each delivery', async () => {
    const { say, tg, advance, app } = await testApp({}, new Date('2026-12-04T06:54:00Z')); // Fri 12:24 IST
    await say('every weekday at 1pm lunch break');
    await advance(36 * MIN); // Fri 13:00
    expect(tg.sent).toHaveLength(1);
    const r = await app.reminders.get(1);
    expect(r.status).toBe('scheduled');
    expect(r.due_at).toBe('2026-12-07T07:30:00.000Z'); // Mon 13:00 IST
    await advance(3 * 24 * 60 * MIN);
    expect(tg.sent).toHaveLength(2);
    await app.stop();
  });

  it('holds reminders during quiet hours and delivers when they end (unless urgent)', async () => {
    const { say, tg, advance, app } = await testApp({ QUIET_HOURS_START: '22:00', QUIET_HOURS_END: '07:00' }, new Date('2026-12-04T16:00:00Z')); // 21:30 IST
    await say('remind me in 45 minutes to sleep');
    await say('urgent remind me in 45 minutes to check server');
    await advance(45 * MIN); // 22:15 IST, quiet
    expect(tg.sent.map((m) => m.text)).toEqual([expect.stringMatching(/check server/)]);
    await advance(9 * 60 * MIN); // past 07:00 IST
    expect(tg.sent).toHaveLength(2);
    expect(tg.sent[1]!.text).toMatch(/sleep/);
    expect(tg.sent[1]!.text).toMatch(/Late by .*\(held for quiet hours\)/);
    await app.stop();
  });

  it('snooze, done and cancel work from buttons', async () => {
    const { say, tap, tg, advance, app } = await testApp();
    await say('remind me in 10 minutes to call Arun');
    await advance(10 * MIN);
    expect((await tap('rem:snz:1:15'))?.text).toMatch(/snoozed 15/);
    await advance(15 * MIN);
    expect(tg.sent).toHaveLength(2);
    expect((await tap('rem:done:1'))?.text).toMatch(/done/);
    expect((await app.reminders.get(1)).status).toBe('completed');

    await say('remind me in 10 minutes to drink water');
    expect((await tap('rem:cxl:2'))?.text).toMatch(/cancelled/);
    await advance(20 * MIN);
    expect(tg.sent).toHaveLength(2);
    await app.stop();
  });

  it('"did you mean" button moves an ambiguous time', async () => {
    const { say, tap, app } = await testApp();
    const r = await say('/remind at 7 call mom');
    const mv = r?.buttons?.flat().find((b) => b.data.startsWith('rem:mv:'));
    expect(mv?.label).toMatch(/7:00 AM/);
    expect((await tap(mv!.data))?.text).toMatch(/moved to Sat 5 Dec, 7:00 AM/);
    await app.stop();
  });

  it('survives a restart: pending reminders still fire exactly once', async () => {
    const { say, config, app } = await testApp();
    await say('remind me in 20 minutes to deploy');
    await app.stop();

    const { FakeClock } = await import('../src/core/time.js');
    const clock = new FakeClock(new Date('2026-12-04T07:20:00Z'));
    const app2 = await createApp({ config, logger: silentLogger, clock, listen: false, connectBots: false, startWorker: false });
    const tg = new FakeChannel('telegram');
    app2.notifier.register(tg);
    await app2.start();
    await app2.queue.runDue();
    await app2.queue.runDue();
    expect(tg.sent).toHaveLength(1);
    expect(tg.sent[0]!.text).toMatch(/deploy/);
    await app2.stop();
  });

  it('kill holds reminders; after /recover they are delivered late, never dropped', async () => {
    const { say, tg, advance, app } = await testApp();
    await say('remind me in 10 minutes to send invoice');
    await say('/kill now');
    await advance(60 * MIN);
    expect(tg.sent).toHaveLength(0);
    await app.gate.recover(`telegram:${OWNER_TG}`); // paused → reminders allowed
    await advance(1000);
    expect(tg.sent).toHaveLength(1);
    expect(tg.sent[0]!.text).toMatch(/Late by 50m/);
    await app.stop();
  });

  it('still fires after being moved away and back to the original time', async () => {
    const { say, tg, advance, app } = await testApp();
    await say('remind me in 30 minutes to call Arun');
    const original = new Date((await app.reminders.get(1)).due_at);
    await app.reminders.reschedule(1, new Date(original.getTime() + 60 * MIN), 'test');
    await app.reminders.reschedule(1, original, 'test'); // same idempotency key as the cancelled job
    await advance(30 * MIN);
    expect(tg.sent.filter((m) => /call Arun/.test(m.text))).toHaveLength(1);
    await advance(2 * 60 * MIN);
    expect(tg.sent.filter((m) => /call Arun/.test(m.text))).toHaveLength(1); // and only once
    await app.stop();
  });

  it('queue: a cancelled job can be enqueued again under the same key; a live one cannot', async () => {
    const { app } = await testApp();
    const at = new Date('2026-12-05T00:00:00Z');
    const a = await app.queue.enqueue({ kind: 'x', payload: { ref: 1 }, runAt: at, idempotencyKey: 'k1' });
    expect((await app.queue.enqueue({ kind: 'x', payload: { ref: 1 }, runAt: at, idempotencyKey: 'k1' })).created).toBe(false);
    await app.queue.cancelWhere('x', 'ref', 1);
    const b = await app.queue.enqueue({ kind: 'x', payload: { ref: 1 }, runAt: at, idempotencyKey: 'k1' });
    expect(b).toEqual({ id: a.id, created: true });
    const row = await app.dbh.db.selectFrom('scheduled_jobs').selectAll().where('id', '=', a.id).executeTakeFirstOrThrow();
    expect(row.status).toBe('pending');
    await app.stop();
  });
});
