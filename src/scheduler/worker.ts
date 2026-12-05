import { sql, type Kysely } from 'kysely';
import type { Logger } from 'pino';
import type { Database, ScheduledJobRow } from '../persistence/schema.js';
import type { ExecutionGate, ExecutionCategory } from '../core/emergency-stop/execution-gate.js';
import { ExecutionBlockedError } from '../core/emergency-stop/execution-gate.js';
import type { Clock } from '../core/time.js';
import type { AuditLog } from '../core/audit/audit.js';

/**
 * What a job handler tells the worker. Handlers are plain deterministic code —
 * no handler is allowed to depend on an LLM to make progress.
 */
export type JobOutcome =
  | { type: 'done' }
  /** Try again later without counting it as a failure (e.g. quiet hours). */
  | { type: 'defer'; until: Date; reason: string }
  /** Transient failure: retry with backoff until max_attempts. */
  | { type: 'retry'; error: string }
  /** Permanent failure: stop retrying. */
  | { type: 'fail'; error: string };

export interface JobContext {
  job: ScheduledJobRow;
  payload: unknown;
  signal: AbortSignal;
  now: Date;
}

export interface JobHandler {
  /** Gate category this job runs under (e.g. reminder_delivery, automation). */
  category: Exclude<ExecutionCategory, 'control'>;
  /** Hard limit per attempt (default 10 min). The signal aborts, and the attempt counts as a retry. */
  timeoutMs?: number;
  handle(ctx: JobContext): Promise<JobOutcome>;
  /** Called once when a job finally fails (all attempts used) so the owner can be told. */
  onFinalFailure?(job: ScheduledJobRow, error: string): Promise<void>;
}

export class JobTimeoutError extends Error {
  constructor(ms: number) {
    super(`timed out after ${Math.round(ms / 1000)}s`);
    this.name = 'JobTimeoutError';
  }
}

export interface EnqueueInput {
  kind: string;
  payload?: unknown;
  runAt: Date;
  idempotencyKey?: string;
  maxAttempts?: number;
}

export interface WorkerOptions {
  pollMs?: number;
  leaseMs?: number;
  batchSize?: number;
  maxConcurrent?: number;
  workerId?: string;
  baseBackoffMs?: number;
  maxBackoffMs?: number;
}

/**
 * Persistent, DB-backed job queue + worker.
 * - Jobs survive restarts (no in-memory-only timers).
 * - Each job is leased before running; a crash leaves an expired lease that is reclaimed.
 * - Idempotency keys stop the same logical job being enqueued twice.
 * - The execution gate is consulted before every job: blocked jobs stay queued, never dropped.
 */
export class JobQueue {
  private readonly handlers = new Map<string, JobHandler>();
  private timer: NodeJS.Timeout | undefined;
  private running = 0;
  private ticking = false;
  /** Jobs this worker is executing right now (id → promise). */
  private readonly inflight = new Map<number, Promise<void>>();
  private lastTickAt: Date | undefined;
  private readonly opts: Required<WorkerOptions>;

  constructor(
    private readonly db: Kysely<Database>,
    private readonly gate: ExecutionGate,
    private readonly clock: Clock,
    private readonly logger: Logger,
    private readonly audit: AuditLog,
    opts: WorkerOptions = {},
  ) {
    this.opts = {
      pollMs: opts.pollMs ?? 2000,
      leaseMs: opts.leaseMs ?? 120_000,
      batchSize: opts.batchSize ?? 10,
      maxConcurrent: opts.maxConcurrent ?? 2,
      workerId: opts.workerId ?? `w-${process.pid}`,
      baseBackoffMs: opts.baseBackoffMs ?? 30_000,
      maxBackoffMs: opts.maxBackoffMs ?? 30 * 60_000,
    };
  }

  register(kind: string, handler: JobHandler): void {
    this.handlers.set(kind, handler);
  }

  /**
   * Insert a job. Returns the existing id if the idempotency key was already used,
   * except that a *cancelled* job with that key is revived (e.g. a task reopened, or a
   * reminder moved back to an earlier time) — cancelled work must be schedulable again.
   */
  async enqueue(input: EnqueueInput): Promise<{ id: number; created: boolean }> {
    const now = this.clock.now().toISOString();
    if (input.idempotencyKey) {
      const existing = await this.db
        .selectFrom('scheduled_jobs')
        .select(['id', 'status'])
        .where('idempotency_key', '=', input.idempotencyKey)
        .executeTakeFirst();
      if (existing?.status === 'cancelled') {
        await this.db
          .updateTable('scheduled_jobs')
          .set({
            status: 'pending', payload: JSON.stringify(input.payload ?? {}), run_at: input.runAt.toISOString(),
            attempts: 0, max_attempts: input.maxAttempts ?? 6, locked_until: null, locked_by: null, last_error: null, updated_at: now,
          })
          .where('id', '=', existing.id)
          .execute();
        return { id: existing.id, created: true };
      }
      if (existing) return { id: existing.id, created: false };
    }
    const row = await this.db
      .insertInto('scheduled_jobs')
      .values({
        kind: input.kind,
        payload: JSON.stringify(input.payload ?? {}),
        run_at: input.runAt.toISOString(),
        status: 'pending',
        max_attempts: input.maxAttempts ?? 6,
        idempotency_key: input.idempotencyKey ?? null,
        locked_until: null,
        locked_by: null,
        last_error: null,
        created_at: now,
        updated_at: now,
      })
      .returning('id')
      .executeTakeFirstOrThrow();
    return { id: row.id, created: true };
  }

  /** Cancel pending jobs matching a kind + JSON payload field (e.g. all jobs of a reminder). */
  async cancelWhere(kind: string, payloadField: string, value: string | number): Promise<number> {
    const res = await this.db
      .updateTable('scheduled_jobs')
      .set({ status: 'cancelled', updated_at: this.clock.now().toISOString() })
      .where('kind', '=', kind)
      .where('status', '=', 'pending')
      .where(sql<string>`json_extract(payload, ${'$.' + payloadField})`, '=', value as never)
      .executeTakeFirst();
    return Number(res.numUpdatedRows);
  }

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => void this.tick(), this.opts.pollMs);
    this.timer.unref();
    void this.tick();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  heartbeat(): { lastTickAt?: string; running: number; pollMs: number } {
    return { lastTickAt: this.lastTickAt?.toISOString(), running: this.running, pollMs: this.opts.pollMs };
  }

  async stats(): Promise<Record<string, number>> {
    const rows = await this.db
      .selectFrom('scheduled_jobs')
      .select(['status', sql<number>`count(*)`.as('n')])
      .groupBy('status')
      .execute();
    return Object.fromEntries(rows.map((r) => [r.status, Number(r.n)]));
  }

  /**
   * One polling cycle: renew our own leases, reclaim dead ones, claim due jobs and
   * START them. It does not wait for jobs to finish, so a slow job never delays a
   * reminder that falls due meanwhile. Returns the number of jobs started.
   */
  async tick(): Promise<number> {
    if (this.ticking) return 0;
    this.ticking = true;
    try {
      this.lastTickAt = this.clock.now();
      await this.renewOwnLeases();
      await this.reclaimExpiredLeases();
      const free = this.opts.maxConcurrent - this.running;
      if (free <= 0) return 0;
      const jobs = await this.claimDue(Math.min(free, this.opts.batchSize));
      for (const job of jobs) {
        this.running++;
        const p = this.runJob(job)
          .catch((err: unknown) => this.logger.error({ err, jobId: job.id }, 'job runner crashed'))
          .finally(() => {
            this.running--;
            this.inflight.delete(job.id);
          });
        this.inflight.set(job.id, p);
      }
      return jobs.length;
    } catch (err) {
      this.logger.error({ err }, 'job worker tick failed');
      return 0;
    } finally {
      this.ticking = false;
    }
  }

  /** Wait for every job this worker has started. */
  async drain(): Promise<void> {
    while (this.inflight.size) await Promise.all([...this.inflight.values()]);
  }

  /** Tick and wait for the started jobs (tests, CLI). */
  async runDue(): Promise<number> {
    const n = await this.tick();
    await this.drain();
    return n;
  }

  /** Long-running jobs keep their lease, so no other worker or later boot runs them twice. */
  private async renewOwnLeases(): Promise<void> {
    if (!this.inflight.size) return;
    const until = new Date(this.clock.now().getTime() + this.opts.leaseMs).toISOString();
    await this.db
      .updateTable('scheduled_jobs')
      .set({ locked_until: until })
      .where('status', '=', 'running')
      .where('locked_by', '=', this.opts.workerId)
      .where('id', 'in', [...this.inflight.keys()])
      .execute();
  }

  private async reclaimExpiredLeases(): Promise<void> {
    const now = this.clock.now().toISOString();
    const res = await this.db
      .updateTable('scheduled_jobs')
      .set({ status: 'pending', locked_until: null, locked_by: null, updated_at: now })
      .where('status', '=', 'running')
      .where('locked_until', '<', now)
      .executeTakeFirst();
    if (Number(res.numUpdatedRows) > 0) {
      this.logger.warn({ n: Number(res.numUpdatedRows) }, 'reclaimed jobs with expired leases (crash recovery)');
    }
  }

  /** Atomically claim due jobs whose category the gate currently allows. */
  private async claimDue(limit: number): Promise<ScheduledJobRow[]> {
    const now = this.clock.now();
    const allowedKinds = [...this.handlers.entries()]
      .filter(([, h]) => this.gate.canExecute(h.category))
      .map(([k]) => k);
    if (allowedKinds.length === 0) return [];

    const leaseUntil = new Date(now.getTime() + this.opts.leaseMs).toISOString();
    return this.db
      .updateTable('scheduled_jobs')
      .set((eb) => ({
        status: 'running',
        locked_until: leaseUntil,
        locked_by: this.opts.workerId,
        attempts: eb('attempts', '+', 1),
        updated_at: now.toISOString(),
      }))
      .where('id', 'in', (qb) =>
        qb
          .selectFrom('scheduled_jobs')
          .select('id')
          .where('status', '=', 'pending')
          .where('run_at', '<=', now.toISOString())
          .where('kind', 'in', allowedKinds)
          .orderBy('run_at')
          .limit(limit),
      )
      .where('status', '=', 'pending')
      .returningAll()
      .execute();
  }

  private async runJob(job: ScheduledJobRow): Promise<void> {
    const handler = this.handlers.get(job.kind);
    if (!handler) {
      await this.finish(job, 'failed', `no handler for ${job.kind}`);
      return;
    }
    let outcome: JobOutcome;
    const timeoutMs = handler.timeoutMs ?? 10 * 60_000;
    try {
      outcome = await this.gate.runGuarded(`job:${job.kind}#${job.id}`, handler.category, (gateSignal) => {
        const timeout = new AbortController();
        const timer = setTimeout(() => timeout.abort(new JobTimeoutError(timeoutMs)), timeoutMs);
        timer.unref();
        const signal = AbortSignal.any([gateSignal, timeout.signal]);
        const work = handler.handle({ job, payload: JSON.parse(job.payload), signal, now: this.clock.now() });
        // Cooperative handlers stop on `signal`; this race also frees the slot for ones that don't.
        const aborted = new Promise<never>((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
        return Promise.race([work, aborted]).finally(() => clearTimeout(timer));
      });
    } catch (err) {
      if (err instanceof ExecutionBlockedError) {
        // Gate closed mid-run: put it back untouched (do not burn an attempt).
        await this.db
          .updateTable('scheduled_jobs')
          .set({ status: 'pending', locked_until: null, locked_by: null, attempts: Math.max(0, job.attempts - 1), updated_at: this.clock.now().toISOString() })
          .where('id', '=', job.id)
          .execute();
        return;
      }
      outcome = { type: 'retry', error: err instanceof Error ? err.message : String(err) };
    }

    switch (outcome.type) {
      case 'done':
        await this.finish(job, 'succeeded', null);
        break;
      case 'defer':
        await this.db
          .updateTable('scheduled_jobs')
          .set({
            status: 'pending',
            run_at: outcome.until.toISOString(),
            attempts: Math.max(0, job.attempts - 1),
            locked_until: null,
            locked_by: null,
            last_error: `deferred: ${outcome.reason}`,
            updated_at: this.clock.now().toISOString(),
          })
          .where('id', '=', job.id)
          .execute();
        break;
      case 'retry':
        if (job.attempts >= job.max_attempts) {
          await this.finish(job, 'failed', outcome.error);
          await this.reportFinalFailure(handler, job, outcome.error);
        } else {
          const backoff = Math.min(this.opts.baseBackoffMs * 2 ** (job.attempts - 1), this.opts.maxBackoffMs);
          await this.db
            .updateTable('scheduled_jobs')
            .set({
              status: 'pending',
              run_at: new Date(this.clock.now().getTime() + backoff).toISOString(),
              locked_until: null,
              locked_by: null,
              last_error: outcome.error.slice(0, 500),
              updated_at: this.clock.now().toISOString(),
            })
            .where('id', '=', job.id)
            .execute();
          this.logger.warn({ jobId: job.id, kind: job.kind, attempt: job.attempts, backoffMs: backoff, error: outcome.error }, 'job failed, will retry');
        }
        break;
      case 'fail':
        await this.finish(job, 'failed', outcome.error);
        await this.reportFinalFailure(handler, job, outcome.error);
        break;
    }
  }

  private async finish(job: ScheduledJobRow, status: 'succeeded' | 'failed', error: string | null): Promise<void> {
    await this.db
      .updateTable('scheduled_jobs')
      .set({ status, locked_until: null, locked_by: null, last_error: error?.slice(0, 500) ?? null, updated_at: this.clock.now().toISOString() })
      .where('id', '=', job.id)
      .execute();
  }

  private async reportFinalFailure(handler: JobHandler, job: ScheduledJobRow, error: string): Promise<void> {
    this.logger.error({ jobId: job.id, kind: job.kind, error }, 'job failed permanently');
    await this.audit.record({
      actorType: 'scheduler',
      action: 'job.failed',
      target: `${job.kind}#${job.id}`,
      outcome: 'failure',
      details: { error, attempts: job.attempts },
    });
    await handler.onFinalFailure?.(job, error).catch((err: unknown) =>
      this.logger.error({ err }, 'onFinalFailure handler threw'),
    );
  }
}
