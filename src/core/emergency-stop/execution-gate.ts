import { EventEmitter } from 'node:events';
import type { Kysely } from 'kysely';
import type { Logger } from 'pino';
import type { Database } from '../../persistence/schema.js';
import { nowIso } from '../../persistence/db.js';
import type { AuditLog } from '../audit/audit.js';

export type ExecutionMode = 'running' | 'paused' | 'killed';

/** What kind of work is asking to run. `control` is always allowed. */
export type ExecutionCategory =
  | 'control'
  | 'reminder_delivery'
  | 'ai'
  | 'automation'
  | 'scheduler'
  | 'tool';

export interface ModeRecord {
  mode: ExecutionMode;
  reason: string | null;
  changedBy: string | null;
  changedAt: string;
}

export class ExecutionBlockedError extends Error {
  readonly code = 'EXECUTION_BLOCKED';
  constructor(
    public readonly mode: ExecutionMode,
    public readonly category: ExecutionCategory,
  ) {
    super(`Execution of ${category} is blocked: service is ${mode}`);
    this.name = 'ExecutionBlockedError';
  }
}

export class InvalidTransitionError extends Error {
  readonly code = 'INVALID_TRANSITION';
  constructor(message: string) {
    super(message);
    this.name = 'InvalidTransitionError';
  }
}

const MODE_KEY = 'execution_mode';
const CLEAN_SHUTDOWN_KEY = 'clean_shutdown';

export interface GateOptions {
  /** Deliver reminders while paused (never while killed). */
  remindersDuringPause: boolean;
  /** After an unclean shutdown, start paused instead of running. */
  startPausedAfterCrash: boolean;
  /** EMERGENCY_STOP_DEFAULT: initial mode on a brand-new database only. */
  initialKilled: boolean;
}

export interface BootResult {
  mode: ExecutionMode;
  previousShutdownClean: boolean;
  firstBoot: boolean;
}

interface GuardedJob {
  name: string;
  category: ExecutionCategory;
  controller: AbortController;
  startedAt: string;
}

/**
 * The single source of truth for whether the execution plane may run.
 * State is persisted in `service_state`, so it survives restarts and reboots.
 * Nothing here ever involves the AI model.
 */
export class ExecutionGate extends EventEmitter {
  private current: ModeRecord = {
    mode: 'paused',
    reason: 'not yet booted',
    changedBy: null,
    changedAt: nowIso(),
  };
  private readonly jobs = new Map<number, GuardedJob>();
  private nextJobId = 1;

  constructor(
    private readonly db: Kysely<Database>,
    private readonly audit: AuditLog,
    private readonly logger: Logger,
    private readonly opts: GateOptions,
  ) {
    super();
  }

  // ---------- lifecycle ----------

  /** Load persisted state and apply crash-safety policy. Call once at startup. */
  async boot(): Promise<BootResult> {
    const persisted = await this.readPersisted();
    const cleanRow = await this.db
      .selectFrom('service_state')
      .select('value')
      .where('key', '=', CLEAN_SHUTDOWN_KEY)
      .executeTakeFirst();
    const firstBoot = persisted === undefined;
    const previousShutdownClean = cleanRow ? JSON.parse(cleanRow.value) === true : true;

    let record: ModeRecord;
    if (firstBoot) {
      record = {
        mode: this.opts.initialKilled ? 'killed' : 'running',
        reason: this.opts.initialKilled ? 'EMERGENCY_STOP_DEFAULT=true' : 'first boot',
        changedBy: 'system',
        changedAt: nowIso(),
      };
      await this.persist(record);
    } else if (persisted.mode === 'running' && !previousShutdownClean && this.opts.startPausedAfterCrash) {
      record = {
        mode: 'paused',
        reason: 'unclean shutdown detected; started in safe mode',
        changedBy: 'system',
        changedAt: nowIso(),
      };
      await this.persist(record);
      await this.audit.record({
        actorType: 'system',
        action: 'gate.safe_mode_after_crash',
        outcome: 'success',
        details: { previous: persisted.mode },
      });
    } else {
      record = persisted; // killed stays killed; paused stays paused
    }

    this.current = record;
    await this.setCleanShutdown(false);
    this.logger.info({ mode: record.mode, previousShutdownClean, firstBoot }, 'execution gate booted');
    return { mode: record.mode, previousShutdownClean, firstBoot };
  }

  /** Mark a graceful shutdown so the next boot does not enter crash-safe mode. */
  async markCleanShutdown(): Promise<void> {
    await this.setCleanShutdown(true);
  }

  // ---------- queries ----------

  get mode(): ExecutionMode {
    return this.current.mode;
  }

  get state(): Readonly<ModeRecord> {
    return { ...this.current };
  }

  canExecute(category: ExecutionCategory): boolean {
    if (category === 'control') return true;
    switch (this.current.mode) {
      case 'running':
        return true;
      case 'paused':
        return category === 'reminder_delivery' && this.opts.remindersDuringPause;
      case 'killed':
        return false;
    }
  }

  assertCanExecute(category: ExecutionCategory): void {
    if (!this.canExecute(category)) throw new ExecutionBlockedError(this.current.mode, category);
  }

  activeJobs(): Array<Omit<GuardedJob, 'controller'>> {
    return [...this.jobs.values()].map(({ name, category, startedAt }) => ({ name, category, startedAt }));
  }

  /**
   * Run cancellable work under the gate. The function receives an AbortSignal
   * that fires on kill (any category) or pause (non-reminder categories).
   */
  async runGuarded<T>(
    name: string,
    category: Exclude<ExecutionCategory, 'control'>,
    fn: (signal: AbortSignal) => Promise<T>,
  ): Promise<T> {
    this.assertCanExecute(category);
    const id = this.nextJobId++;
    const controller = new AbortController();
    this.jobs.set(id, { name, category, controller, startedAt: nowIso() });
    try {
      return await fn(controller.signal);
    } finally {
      this.jobs.delete(id);
    }
  }

  // ---------- transitions (control plane) ----------

  async pause(actor: string, reason = 'paused by owner'): Promise<ModeRecord> {
    if (this.current.mode === 'killed') {
      throw new InvalidTransitionError('Service is killed. Use /recover first.');
    }
    if (this.current.mode === 'paused') return this.state;
    return this.transition('paused', actor, reason, 'gate.pause');
  }

  async resume(actor: string): Promise<ModeRecord> {
    if (this.current.mode === 'killed') {
      throw new InvalidTransitionError('Emergency stop is active. Use /recover before /resume.');
    }
    if (this.current.mode === 'running') return this.state;
    return this.transition('running', actor, 'resumed by owner', 'gate.resume');
  }

  /** Emergency stop. Persists first, then aborts everything in flight. */
  async kill(actor: string, reason = 'emergency stop'): Promise<ModeRecord & { aborted: number }> {
    const { record, aborted } = await this.transitionWithAborts('killed', actor, reason, 'gate.kill', 2);
    return { ...record, aborted: aborted + this.abortAll('killed') };
  }

  /** Clear an emergency stop. Lands in `paused`: the owner must /resume deliberately. */
  async recover(actor: string): Promise<ModeRecord> {
    if (this.current.mode !== 'killed') {
      throw new InvalidTransitionError(`Nothing to recover: service is ${this.current.mode}.`);
    }
    return this.transition('paused', actor, 'recovered from emergency stop', 'gate.recover', 2);
  }

  // ---------- cross-process sync ----------

  /**
   * Re-read persisted state. If another process (or a direct DB edit by the
   * operator) changed the mode, adopt it and abort work that is no longer allowed.
   */
  async sync(): Promise<boolean> {
    const persisted = await this.readPersisted();
    if (!persisted || persisted.mode === this.current.mode) return false;
    const previous = this.current.mode;
    this.current = persisted;
    this.logger.warn({ from: previous, to: persisted.mode }, 'execution mode changed externally');
    this.abortDisallowed();
    this.emit('modeChanged', { from: previous, to: persisted.mode, record: persisted });
    return true;
  }

  // ---------- internals ----------

  private async transition(
    mode: ExecutionMode,
    actor: string,
    reason: string,
    action: string,
    riskLevel: 0 | 1 | 2 = 1,
  ): Promise<ModeRecord> {
    return (await this.transitionWithAborts(mode, actor, reason, action, riskLevel)).record;
  }

  private async transitionWithAborts(
    mode: ExecutionMode,
    actor: string,
    reason: string,
    action: string,
    riskLevel: 0 | 1 | 2 = 1,
  ): Promise<{ record: ModeRecord; aborted: number }> {
    const previous = this.current.mode;
    const record: ModeRecord = { mode, reason, changedBy: actor, changedAt: nowIso() };
    await this.persist(record); // persist BEFORE acting, so a crash can't lose a kill
    this.current = record;
    const aborted = this.abortDisallowed();
    await this.audit.record({
      actorType: actor === 'system' ? 'system' : 'user',
      actorId: actor,
      action,
      target: 'execution_plane',
      riskLevel,
      outcome: 'success',
      details: { from: previous, to: mode, reason, abortedJobs: aborted },
    });
    this.logger.warn({ from: previous, to: mode, actor, reason, aborted }, 'execution mode changed');
    this.emit('modeChanged', { from: previous, to: mode, record });
    return { record: { ...record }, aborted };
  }

  private abortDisallowed(): number {
    let n = 0;
    for (const job of this.jobs.values()) {
      if (!this.canExecute(job.category) && !job.controller.signal.aborted) {
        job.controller.abort(new ExecutionBlockedError(this.current.mode, job.category));
        n++;
      }
    }
    return n;
  }

  private abortAll(why: ExecutionMode): number {
    let n = 0;
    for (const job of this.jobs.values()) {
      if (!job.controller.signal.aborted) {
        job.controller.abort(new ExecutionBlockedError(why, job.category));
        n++;
      }
    }
    return n;
  }

  private async readPersisted(): Promise<ModeRecord | undefined> {
    const row = await this.db
      .selectFrom('service_state')
      .select(['value'])
      .where('key', '=', MODE_KEY)
      .executeTakeFirst();
    if (!row) return undefined;
    const parsed = JSON.parse(row.value) as ModeRecord;
    if (!['running', 'paused', 'killed'].includes(parsed.mode)) {
      // Corrupt value: fail closed.
      return { mode: 'killed', reason: 'corrupt execution_mode record', changedBy: 'system', changedAt: nowIso() };
    }
    return parsed;
  }

  private async persist(record: ModeRecord): Promise<void> {
    await this.upsert(MODE_KEY, record, record.changedBy);
  }

  private async setCleanShutdown(clean: boolean): Promise<void> {
    await this.upsert(CLEAN_SHUTDOWN_KEY, clean, 'system');
  }

  private async upsert(key: string, value: unknown, by: string | null): Promise<void> {
    const now = nowIso();
    await this.db
      .insertInto('service_state')
      .values({ key, value: JSON.stringify(value), updated_at: now, updated_by: by })
      .onConflict((oc) =>
        oc.column('key').doUpdateSet({ value: JSON.stringify(value), updated_at: now, updated_by: by }),
      )
      .execute();
  }
}

/** Polls persisted state so a kill issued by another process is honoured within ~interval. */
export class GateWatcher {
  private timer: NodeJS.Timeout | undefined;
  constructor(
    private readonly gate: ExecutionGate,
    private readonly logger: Logger,
    private readonly intervalMs = 1000,
  ) {}

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      this.gate.sync().catch((err: unknown) => this.logger.error({ err }, 'gate sync failed'));
    }, this.intervalMs);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }
}
