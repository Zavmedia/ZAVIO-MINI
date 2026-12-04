import { describe, it, expect } from 'vitest';
import { openDatabase } from '../src/persistence/db.js';
import { migrateToLatest } from '../src/persistence/migrator.js';
import { AuditLog } from '../src/core/audit/audit.js';
import { SecretScrubber } from '../src/core/logger.js';
import { ExecutionGate } from '../src/core/emergency-stop/execution-gate.js';
import { JobQueue, type JobOutcome } from '../src/scheduler/worker.js';
import { FakeClock } from '../src/core/time.js';
import { silentLogger } from './helpers.js';

async function setup() {
  const dbh = openDatabase(':memory:');
  await migrateToLatest(dbh.db);
  const audit = new AuditLog(dbh.db, new SecretScrubber());
  const gate = new ExecutionGate(dbh.db, audit, silentLogger, { remindersDuringPause: true, startPausedAfterCrash: true, initialKilled: false });
  await gate.boot();
  const clock = new FakeClock(new Date('2026-12-04T00:00:00Z'));
  const q = new JobQueue(dbh.db, gate, clock, silentLogger, audit, { baseBackoffMs: 1000, maxBackoffMs: 8000, leaseMs: 60_000 });
  const job = async (id: number) => dbh.db.selectFrom('scheduled_jobs').selectAll().where('id', '=', id).executeTakeFirstOrThrow();
  return { dbh, gate, clock, q, audit, job };
}

describe('JobQueue (persistent, LLM-free scheduler)', () => {
  it('runs due jobs only, in order', async () => {
    const { q, clock } = await setup();
    const ran: string[] = [];
    q.register('t', { category: 'automation', handle: async ({ payload }) => (ran.push((payload as { n: string }).n), { type: 'done' }) });
    await q.enqueue({ kind: 't', payload: { n: 'b' }, runAt: new Date('2026-12-04T00:02:00Z') });
    await q.enqueue({ kind: 't', payload: { n: 'a' }, runAt: new Date('2026-12-04T00:01:00Z') });
    await q.runDue();
    expect(ran).toEqual([]);
    clock.advance(3 * 60_000);
    await q.runDue();
    expect(ran.sort()).toEqual(['a', 'b']);
  });

  it('idempotency key prevents duplicate enqueue', async () => {
    const { q } = await setup();
    const a = await q.enqueue({ kind: 't', runAt: new Date(), idempotencyKey: 'k1' });
    const b = await q.enqueue({ kind: 't', runAt: new Date(), idempotencyKey: 'k1' });
    expect(a.created).toBe(true);
    expect(b).toEqual({ id: a.id, created: false });
  });

  it('retries with exponential backoff, then fails permanently and audits', async () => {
    const { q, clock, job, audit } = await setup();
    let calls = 0;
    let finalError = '';
    q.register('flaky', {
      category: 'automation',
      handle: async () => (calls++, { type: 'retry', error: 'network down' }),
      onFinalFailure: async (_j, e) => void (finalError = e),
    });
    const { id } = await q.enqueue({ kind: 'flaky', runAt: clock.now(), maxAttempts: 3 });
    await q.runDue();
    expect((await job(id)).run_at).toBe('2026-12-04T00:00:01.000Z'); // 1s
    clock.advance(1000);
    await q.runDue();
    expect((await job(id)).run_at).toBe('2026-12-04T00:00:03.000Z'); // +2s
    clock.advance(2000);
    await q.runDue();
    const j = await job(id);
    expect(calls).toBe(3);
    expect(j.status).toBe('failed');
    expect(finalError).toBe('network down');
    expect((await audit.recent(5, 'job.failed'))).toHaveLength(1);
  });

  it('thrown errors are treated as retryable', async () => {
    const { q, clock, job } = await setup();
    q.register('boom', { category: 'automation', handle: async () => { throw new Error('kaboom'); } });
    const { id } = await q.enqueue({ kind: 'boom', runAt: clock.now() });
    await q.runDue();
    const j = await job(id);
    expect(j.status).toBe('pending');
    expect(j.last_error).toBe('kaboom');
  });

  it('defer moves the job without burning an attempt', async () => {
    const { q, clock, job } = await setup();
    const until = new Date('2026-12-04T02:00:00Z');
    q.register('d', { category: 'reminder_delivery', handle: async (): Promise<JobOutcome> => ({ type: 'defer', until, reason: 'quiet hours' }) });
    const { id } = await q.enqueue({ kind: 'd', runAt: clock.now() });
    await q.runDue();
    const j = await job(id);
    expect(j.status).toBe('pending');
    expect(j.attempts).toBe(0);
    expect(j.run_at).toBe(until.toISOString());
  });

  it('respects the gate: killed → nothing runs, jobs stay queued (never dropped)', async () => {
    const { q, clock, gate, job } = await setup();
    let ran = 0;
    q.register('r', { category: 'reminder_delivery', handle: async () => (ran++, { type: 'done' }) });
    q.register('a', { category: 'automation', handle: async () => (ran++, { type: 'done' }) });
    const r = await q.enqueue({ kind: 'r', runAt: clock.now() });
    const a = await q.enqueue({ kind: 'a', runAt: clock.now() });

    await gate.kill('owner');
    await q.runDue();
    expect(ran).toBe(0);
    expect((await job(r.id)).status).toBe('pending');

    await gate.recover('owner'); // → paused: reminders allowed, automation not
    await q.runDue();
    expect(ran).toBe(1);
    expect((await job(r.id)).status).toBe('succeeded');
    expect((await job(a.id)).status).toBe('pending');

    await gate.resume('owner');
    await q.runDue();
    expect((await job(a.id)).status).toBe('succeeded');
  });

  it('kill during a running job puts it back without losing it', async () => {
    const { q, clock, gate, job } = await setup();
    q.register('long', {
      category: 'automation',
      handle: ({ signal }) => new Promise((_, rej) => signal.addEventListener('abort', () => rej(signal.reason))),
    });
    const { id } = await q.enqueue({ kind: 'long', runAt: clock.now() });
    await q.tick(); // starts the job, does not wait
    await gate.kill('owner');
    await q.drain();
    const j = await job(id);
    expect(j.status).toBe('pending');
    expect(j.attempts).toBe(0);
  });

  it('reclaims jobs whose lease expired (crash mid-job)', async () => {
    const { q, clock, job, dbh } = await setup();
    let ran = 0;
    q.register('c', { category: 'automation', handle: async () => (ran++, { type: 'done' }) });
    const { id } = await q.enqueue({ kind: 'c', runAt: clock.now() });
    // Simulate another worker that claimed it and then died.
    await dbh.db.updateTable('scheduled_jobs').set({ status: 'running', locked_until: '2026-12-04T00:00:30.000Z', locked_by: 'dead' }).where('id', '=', id).execute();
    await q.runDue();
    expect(ran).toBe(0); // lease still valid
    clock.advance(60_000);
    await q.runDue();
    expect(ran).toBe(1);
    expect((await job(id)).status).toBe('succeeded');
  });

  it('cancelWhere cancels pending jobs by payload field', async () => {
    const { q, clock, job } = await setup();
    const a = await q.enqueue({ kind: 'x', payload: { reminderId: 7 }, runAt: clock.now() });
    const b = await q.enqueue({ kind: 'x', payload: { reminderId: 8 }, runAt: clock.now() });
    expect(await q.cancelWhere('x', 'reminderId', 7)).toBe(1);
    expect((await job(a.id)).status).toBe('cancelled');
    expect((await job(b.id)).status).toBe('pending');
  });

  it('a slow job does not delay other due jobs (no head-of-line blocking)', async () => {
    const { dbh, gate, audit, clock } = await setup();
    const q = new JobQueue(dbh.db, gate, clock, silentLogger, audit, { maxConcurrent: 2 });
    let release!: () => void;
    q.register('slow', { category: 'automation', handle: () => new Promise((r) => (release = () => r({ type: 'done' }))) });
    let delivered = 0;
    q.register('rem', { category: 'reminder_delivery', handle: async () => (delivered++, { type: 'done' }) });
    await q.enqueue({ kind: 'slow', runAt: clock.now() });
    await q.tick(); // slow job starts and keeps running
    await q.enqueue({ kind: 'rem', runAt: clock.now() });
    await q.tick();
    await new Promise((r) => setTimeout(r, 5));
    expect(delivered).toBe(1);
    release();
    await q.drain();
  });

  it('renews its own lease so a long job is never reclaimed and run twice', async () => {
    const { dbh, gate, audit, clock, job } = await setup();
    const a = new JobQueue(dbh.db, gate, clock, silentLogger, audit, { leaseMs: 60_000, workerId: 'A' });
    const b = new JobQueue(dbh.db, gate, clock, silentLogger, audit, { leaseMs: 60_000, workerId: 'B' });
    let starts = 0;
    let release!: () => void;
    const handler = { category: 'automation' as const, handle: () => (starts++, new Promise<JobOutcome>((r) => (release = () => r({ type: 'done' })))) };
    a.register('long', handler);
    b.register('long', handler);
    const { id } = await a.enqueue({ kind: 'long', runAt: clock.now() });
    await a.tick();
    for (let i = 0; i < 5; i++) {
      clock.advance(50_000); // well past the original 60 s lease in total
      await a.tick(); // renews
      await b.tick(); // must not reclaim
    }
    expect(starts).toBe(1);
    expect((await job(id)).locked_by).toBe('A');
    release();
    await a.drain();
    expect((await job(id)).status).toBe('succeeded');
  });

  it('times out a hung handler and retries it', async () => {
    const { q, clock, job } = await setup();
    let sawAbort = false;
    q.register('hang', {
      category: 'automation',
      timeoutMs: 30,
      handle: ({ signal }) => new Promise(() => signal.addEventListener('abort', () => (sawAbort = true))),
    });
    const { id } = await q.enqueue({ kind: 'hang', runAt: clock.now() });
    await q.runDue();
    const j = await job(id);
    expect(sawAbort).toBe(true);
    expect(j.status).toBe('pending');
    expect(j.last_error).toMatch(/timed out/);
  });
});
