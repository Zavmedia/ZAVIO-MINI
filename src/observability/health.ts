import fs from 'node:fs';
import path from 'node:path';
import { sql, type Kysely } from 'kysely';
import type { Database } from '../persistence/schema.js';
import type { ExecutionGate } from '../core/emergency-stop/execution-gate.js';

export type CheckStatus = 'ok' | 'degraded' | 'down' | 'disabled';

export interface CheckResult {
  status: CheckStatus;
  detail?: string;
  data?: Record<string, unknown>;
}

export type HealthCheck = () => Promise<CheckResult> | CheckResult;

export interface HealthReport {
  status: 'ok' | 'degraded' | 'down';
  mode: string;
  uptimeSec: number;
  version: string;
  checks: Record<string, CheckResult>;
  ts: string;
}

/** Registry of named checks. Integrations (Telegram, Discord, Gemini, worker) register theirs later. */
export class HealthRegistry {
  private readonly checks = new Map<string, HealthCheck>();
  private readonly startedAt = Date.now();

  constructor(
    private readonly gate: ExecutionGate,
    private readonly version: string,
    private readonly timeoutMs = 3000,
  ) {}

  register(name: string, check: HealthCheck): void {
    this.checks.set(name, check);
  }

  async report(): Promise<HealthReport> {
    const entries = await Promise.all(
      [...this.checks.entries()].map(async ([name, check]) => [name, await this.runOne(check)] as const),
    );
    const checks = Object.fromEntries(entries);
    const statuses = entries.map(([, r]) => r.status);
    const status = statuses.includes('down') ? 'down' : statuses.includes('degraded') ? 'degraded' : 'ok';
    return {
      status,
      mode: this.gate.mode,
      uptimeSec: Math.round((Date.now() - this.startedAt) / 1000),
      version: this.version,
      checks,
      ts: new Date().toISOString(),
    };
  }

  private async runOne(check: HealthCheck): Promise<CheckResult> {
    let timer: NodeJS.Timeout | undefined;
    try {
      return await Promise.race([
        Promise.resolve().then(check),
        new Promise<CheckResult>((resolve) => {
          timer = setTimeout(() => resolve({ status: 'down', detail: 'check timed out' }), this.timeoutMs);
        }),
      ]);
    } catch (err) {
      return { status: 'down', detail: err instanceof Error ? err.message : 'check failed' };
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
}

// ---------- built-in checks ----------

export const databaseCheck =
  (db: Kysely<Database>): HealthCheck =>
  async () => {
    const t0 = performance.now();
    await sql`select 1`.execute(db);
    return { status: 'ok', data: { latencyMs: Math.round(performance.now() - t0) } };
  };

export const diskCheck =
  (dir: string, warnBelowMb = 1024, downBelowMb = 200): HealthCheck =>
  async () => {
    const target = fs.existsSync(dir) ? dir : path.dirname(path.resolve(dir));
    const s = await fs.promises.statfs(target);
    const freeMb = Math.round((s.bavail * s.bsize) / 1024 / 1024);
    const status: CheckStatus = freeMb < downBelowMb ? 'down' : freeMb < warnBelowMb ? 'degraded' : 'ok';
    return { status, data: { freeMb } };
  };

export const memoryCheck = (): HealthCheck => () => {
  const m = process.memoryUsage();
  return {
    status: 'ok',
    data: { rssMb: Math.round(m.rss / 1048576), heapUsedMb: Math.round(m.heapUsed / 1048576) },
  };
};

export const executionModeCheck =
  (gate: ExecutionGate): HealthCheck =>
  () => {
    const s = gate.state;
    // Paused/killed are deliberate states, reported as degraded so they are visible, not hidden.
    return {
      status: s.mode === 'running' ? 'ok' : 'degraded',
      detail: s.mode === 'running' ? undefined : `${s.mode}: ${s.reason ?? ''}`.trim(),
      data: { mode: s.mode, changedAt: s.changedAt, changedBy: s.changedBy },
    };
  };
