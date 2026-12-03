import { describe, it, expect } from 'vitest';
import path from 'node:path';
import { openDatabase, type DbHandle } from '../src/persistence/db.js';
import { migrateToLatest } from '../src/persistence/migrator.js';
import { AuditLog } from '../src/core/audit/audit.js';
import { SecretScrubber } from '../src/core/logger.js';
import {
  ExecutionGate,
  ExecutionBlockedError,
  InvalidTransitionError,
  type GateOptions,
} from '../src/core/emergency-stop/execution-gate.js';
import { silentLogger, tmpDir } from './helpers.js';

const defaults: GateOptions = { remindersDuringPause: true, startPausedAfterCrash: true, initialKilled: false };

/** Simulates one process lifetime against a persistent DB file. */
async function bootProcess(file: string, opts: Partial<GateOptions> = {}) {
  const dbh: DbHandle = openDatabase(file);
  await migrateToLatest(dbh.db);
  const audit = new AuditLog(dbh.db, new SecretScrubber());
  const gate = new ExecutionGate(dbh.db, audit, silentLogger, { ...defaults, ...opts });
  const boot = await gate.boot();
  return {
    dbh,
    gate,
    audit,
    boot,
    /** Graceful stop. */
    async stop() {
      await gate.markCleanShutdown();
      await dbh.close();
    },
    /** Crash: close the handle without marking a clean shutdown. */
    async crash() {
      await dbh.close();
    },
  };
}

const dbFile = () => path.join(tmpDir(), 'gate.db');

describe('ExecutionGate', () => {
  it('starts running on first boot, or killed if EMERGENCY_STOP_DEFAULT', async () => {
    const a = await bootProcess(dbFile());
    expect(a.boot).toMatchObject({ mode: 'running', firstBoot: true });
    await a.stop();
    const b = await bootProcess(dbFile(), { initialKilled: true });
    expect(b.gate.mode).toBe('killed');
    await b.stop();
  });

  it('enforces the category policy per mode', async () => {
    const p = await bootProcess(dbFile());
    const g = p.gate;
    expect(g.canExecute('ai')).toBe(true);

    await g.pause('owner');
    expect(g.canExecute('ai')).toBe(false);
    expect(g.canExecute('automation')).toBe(false);
    expect(g.canExecute('reminder_delivery')).toBe(true);
    expect(g.canExecute('control')).toBe(true);
    expect(() => g.assertCanExecute('ai')).toThrow(ExecutionBlockedError);

    await g.kill('owner');
    expect(g.canExecute('reminder_delivery')).toBe(false);
    expect(g.canExecute('scheduler')).toBe(false);
    expect(g.canExecute('control')).toBe(true);
    await p.stop();
  });

  it('cannot resume or pause while killed; recover lands in paused', async () => {
    const p = await bootProcess(dbFile());
    await p.gate.kill('owner');
    await expect(p.gate.resume('owner')).rejects.toBeInstanceOf(InvalidTransitionError);
    await expect(p.gate.pause('owner')).rejects.toBeInstanceOf(InvalidTransitionError);
    await p.gate.recover('owner');
    expect(p.gate.mode).toBe('paused');
    await p.gate.resume('owner');
    expect(p.gate.mode).toBe('running');
    await expect(p.gate.recover('owner')).rejects.toBeInstanceOf(InvalidTransitionError);
    await p.stop();
  });

  it('kill persists across a graceful restart AND across a crash', async () => {
    const file = dbFile();
    const a = await bootProcess(file);
    await a.gate.kill('owner', 'test');
    await a.stop();

    const b = await bootProcess(file);
    expect(b.gate.mode).toBe('killed'); // restart does not clear the flag
    await b.crash();

    const c = await bootProcess(file);
    expect(c.boot.previousShutdownClean).toBe(false);
    expect(c.gate.mode).toBe('killed'); // crash recovery does not clear it either
    await c.stop();
  });

  it('enters safe (paused) mode after an unclean shutdown while running', async () => {
    const file = dbFile();
    const a = await bootProcess(file);
    expect(a.gate.mode).toBe('running');
    await a.crash();

    const b = await bootProcess(file);
    expect(b.boot.previousShutdownClean).toBe(false);
    expect(b.gate.mode).toBe('paused');
    const events = await b.audit.recent(10, 'gate.safe_mode_after_crash');
    expect(events).toHaveLength(1);
    await b.stop();

    const c = await bootProcess(file); // graceful restart: stays paused, no new safe-mode event
    expect(c.boot.previousShutdownClean).toBe(true);
    expect(c.gate.mode).toBe('paused');
    await c.stop();
  });

  it('can be configured to resume running after a crash', async () => {
    const file = dbFile();
    const a = await bootProcess(file);
    await a.crash();
    const b = await bootProcess(file, { startPausedAfterCrash: false });
    expect(b.gate.mode).toBe('running');
    await b.stop();
  });

  it('kill aborts in-flight guarded work and refuses new work', async () => {
    const p = await bootProcess(dbFile());
    let observedAbort: unknown;
    const job = p.gate.runGuarded('long-job', 'automation', (signal) =>
      new Promise<string>((resolve, reject) => {
        const t = setTimeout(() => resolve('finished'), 10_000);
        signal.addEventListener('abort', () => {
          clearTimeout(t);
          observedAbort = signal.reason;
          reject(signal.reason);
        });
      }),
    );
    job.catch(() => undefined);
    expect(p.gate.activeJobs()).toHaveLength(1);
    const result = await p.gate.kill('owner');
    expect(result.aborted).toBe(1);
    await expect(job).rejects.toBeInstanceOf(ExecutionBlockedError);
    expect(observedAbort).toBeInstanceOf(ExecutionBlockedError);
    expect(p.gate.activeJobs()).toHaveLength(0);
    await expect(p.gate.runGuarded('new', 'ai', async () => 1)).rejects.toBeInstanceOf(ExecutionBlockedError);
    await p.stop();
  });

  it('pause aborts automation but lets reminder delivery finish', async () => {
    const p = await bootProcess(dbFile());
    const signals: Record<string, AbortSignal> = {};
    let releaseReminder!: () => void;
    const auto = p.gate.runGuarded('auto', 'automation', (s) => {
      signals.auto = s;
      return new Promise((_, rej) => s.addEventListener('abort', () => rej(s.reason)));
    });
    auto.catch(() => undefined);
    const rem = p.gate.runGuarded('rem', 'reminder_delivery', (s) => {
      signals.rem = s;
      return new Promise<string>((res) => (releaseReminder = () => res('sent')));
    });
    await p.gate.pause('owner');
    await expect(auto).rejects.toBeInstanceOf(ExecutionBlockedError);
    expect(signals.rem?.aborted).toBe(false);
    releaseReminder();
    await expect(rem).resolves.toBe('sent');
    await p.stop();
  });

  it('sync() adopts a kill written by another process and aborts local work', async () => {
    const file = dbFile();
    const worker = await bootProcess(file);
    const control = openDatabase(file);
    const controlGate = new ExecutionGate(
      control.db,
      new AuditLog(control.db, new SecretScrubber()),
      silentLogger,
      defaults,
    );
    // Load state without the boot side effects of a real second service.
    await controlGate.sync();

    const job = worker.gate.runGuarded('w', 'tool', (s) => new Promise((_, rej) => s.addEventListener('abort', () => rej(s.reason))));
    job.catch(() => undefined);
    await controlGate.kill('owner', 'from control plane');
    expect(worker.gate.mode).toBe('running'); // not yet seen
    expect(await worker.gate.sync()).toBe(true);
    expect(worker.gate.mode).toBe('killed');
    await expect(job).rejects.toBeInstanceOf(ExecutionBlockedError);
    await control.close();
    await worker.stop();
  });

  it('audits every transition with actor and from/to', async () => {
    const p = await bootProcess(dbFile());
    await p.gate.pause('tg:111');
    await p.gate.kill('tg:111');
    await p.gate.recover('tg:111');
    const actions = (await p.audit.recent(10)).map((e) => e.action).reverse();
    expect(actions).toEqual(['gate.pause', 'gate.kill', 'gate.recover']);
    const kill = (await p.audit.recent(1, 'gate.kill'))[0]!;
    expect(kill.actor_id).toBe('tg:111');
    expect(kill.risk_level).toBe(2);
    expect(JSON.parse(kill.details!)).toMatchObject({ from: 'paused', to: 'killed' });
    await p.stop();
  });

  it('fails closed on a corrupt persisted mode', async () => {
    const file = dbFile();
    const a = await bootProcess(file);
    await a.dbh.db
      .updateTable('service_state')
      .set({ value: JSON.stringify({ mode: 'banana' }) })
      .where('key', '=', 'execution_mode')
      .execute();
    await a.stop();
    const b = await bootProcess(file);
    expect(b.gate.mode).toBe('killed');
    await b.stop();
  });
});
