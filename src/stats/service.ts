import type { Kysely } from 'kysely';
import type { Logger } from 'pino';
import { DateTime } from 'luxon';
import type { Database, StatSampleRow } from '../persistence/schema.js';
import type { JobQueue, JobHandler, JobContext, JobOutcome } from '../scheduler/worker.js';
import type { Notifier } from '../notify/notifier.js';
import type { ExecutionGate } from '../core/emergency-stop/execution-gate.js';
import { firstOccurrence, nextOccurrence, type Recurrence } from '../reminders/recurrence.js';
import type { Clock } from '../core/time.js';
import { SourceError, type Connector, type Fetch, type Sample } from './sources.js';

export const STATS_JOB = 'stats.collect';

const LABELS: Record<string, string> = {
  subscribers: 'Subscribers', views_total: 'Total views', videos: 'Videos',
  views: 'Views', watch_minutes: 'Watch time (min)', subs_gained: 'New subscribers', subs_lost: 'Lost subscribers',
  installs: 'Installs', uninstalls: 'Uninstalls', active_installs: 'Active installs', total_installs: 'Total installs',
  downloads: 'Downloads', rating: 'Rating', ratings_count: 'Ratings',
};
const label = (metric: string) => LABELS[metric] ?? metric.replace(/[_-]+/g, ' ').replace(/^\w/, (c) => c.toUpperCase());

/** Display order inside a group; unknown (custom) metrics follow in name order. */
const ORDER = Object.keys(LABELS);
/** Daily metrics worth a "big day / quiet day" message. */
const SPIKE_METRICS = new Set(['views', 'installs', 'downloads']);
/** Running totals that are not counts. */
const NOT_COUNTS = new Set(['rating']);

const fmt = new Intl.NumberFormat('en-IN', { maximumFractionDigits: 2 });
const signed = (n: number) => (n > 0 ? '+' : n < 0 ? '−' : '±') + fmt.format(Math.abs(n));

export interface StatLine {
  metric: string;
  label: string;
  value: string;
  /** "+120" / "−3 (−2.1%)"; absent when there is nothing to compare with. */
  change?: string;
  up?: boolean;
  /** e.g. "last data 5 Dec" when a source is behind. */
  note?: string;
}
export interface StatGroup {
  source: string;
  sourceLabel: string;
  subject: string;
  lines: StatLine[];
}
export interface RunResult {
  at: string;
  results: Array<{ source: string; label: string; ok: boolean; samples: number; error?: string }>;
}

export interface StatsOptions {
  timezone: string;
  collectTime: string;
  connectors: Connector[];
  fetch?: Fetch;
}

/**
 * Collects numbers once a day (and on /stats refresh), keeps a daily history in SQLite,
 * and turns it into report sections, the /stats reply, the app's Stats screen, and
 * milestone / big-day alerts. Plain code only.
 */
export class StatsService {
  private last: RunResult | null = null;
  private readonly fetchFn: Fetch;

  constructor(
    private readonly db: Kysely<Database>,
    private readonly queue: JobQueue,
    private readonly notifier: Notifier,
    private readonly gate: ExecutionGate,
    private readonly clock: Clock,
    private readonly logger: Logger,
    private readonly opts: StatsOptions,
  ) {
    this.fetchFn = opts.fetch ?? fetch;
  }

  get enabled(): boolean {
    return this.opts.connectors.length > 0;
  }
  get sources(): string[] {
    return this.opts.connectors.map((c) => c.label);
  }
  get lastRun(): RunResult | null {
    return this.last;
  }

  private get schedule(): Recurrence {
    return { freq: 'daily', interval: 1, time: this.opts.collectTime };
  }

  async ensureScheduled(): Promise<void> {
    if (!this.enabled) return;
    const pending = await this.db
      .selectFrom('scheduled_jobs').select('id')
      .where('kind', '=', STATS_JOB).where('status', 'in', ['pending', 'running'])
      .executeTakeFirst();
    if (!pending) await this.enqueue(firstOccurrence(this.schedule, this.clock.now(), this.opts.timezone));
  }

  jobHandler(): JobHandler {
    // automation: pausing or stopping ZAVIO also stops it calling outside services.
    return { category: 'automation', timeoutMs: 3 * 60_000, handle: (ctx) => this.fire(ctx) };
  }

  private enqueue(at: Date) {
    return this.queue.enqueue({ kind: STATS_JOB, payload: { at: at.toISOString() }, runAt: at, idempotencyKey: `stats:${at.toISOString()}`, maxAttempts: 4 });
  }

  private async fire(ctx: JobContext): Promise<JobOutcome> {
    const at = new Date((ctx.payload as { at: string }).at);
    await this.enqueue(nextOccurrence(this.schedule, at, ctx.now, this.opts.timezone));
    const run = await this.collect(ctx.signal);
    const failed = run.results.filter((r) => !r.ok);
    if (failed.length === run.results.length && failed.some((r) => r.error?.includes('network') || r.error?.includes('HTTP 5') || r.error?.includes('rate limited'))) {
      return { type: 'retry', error: failed.map((r) => r.error).join('; ') };
    }
    return { type: 'done' };
  }

  /** /stats refresh: same as the daily run, but refused while paused or stopped. */
  refreshNow(): Promise<RunResult> {
    return this.gate.runGuarded('stats.refresh', 'automation', (signal) => this.collect(signal));
  }

  async collect(signal: AbortSignal): Promise<RunResult> {
    const now = this.clock.now();
    const run: RunResult = { at: now.toISOString(), results: [] };
    const fresh: Sample[] = [];
    for (const c of this.opts.connectors) {
      let samples: Sample[] = [];
      let error: string | undefined;
      try {
        samples = await c.collect({ now, tz: this.opts.timezone, signal, fetch: this.fetchFn });
      } catch (err) {
        if (signal.aborted) throw err;
        samples = (err as { partial?: Sample[] }).partial ?? [];
        error = err instanceof SourceError ? err.message : `${c.label}: unexpected error`;
        this.logger.warn({ source: c.id, error }, 'stats source failed');
      }
      await this.store(samples, now);
      fresh.push(...samples);
      run.results.push({ source: c.id, label: c.label, ok: !error, samples: samples.length, ...(error ? { error } : {}) });
    }
    this.last = run;
    await this.alert(fresh).catch((err: unknown) => this.logger.warn({ err }, 'stats alerts not delivered'));
    return run;
  }

  private async store(samples: Sample[], now: Date): Promise<void> {
    for (const s of samples) {
      await this.db
        .insertInto('stat_samples')
        .values({ ...s, fetched_at: now.toISOString() })
        .onConflict((oc) => oc.columns(['source', 'subject', 'metric', 'day']).doUpdateSet({ value: s.value, kind: s.kind, fetched_at: now.toISOString() }))
        .execute();
    }
  }

  // ---------------------------------------------------------------- reading

  private today(offset = 0): string {
    return DateTime.fromJSDate(this.clock.now()).setZone(this.opts.timezone).minus({ days: offset }).toISODate()!;
  }
  private shortDay(day: string): string {
    return DateTime.fromISO(day).toFormat('d LLL');
  }

  /** History for the last ~45 days, grouped per (source, subject, metric). */
  private async series(): Promise<Map<string, StatSampleRow[]>> {
    const rows = await this.db.selectFrom('stat_samples').selectAll().where('day', '>=', this.today(45)).orderBy('day').execute();
    const map = new Map<string, StatSampleRow[]>();
    for (const r of rows) {
      const k = JSON.stringify([r.source, r.subject, r.metric]);
      (map.get(k) ?? map.set(k, []).get(k)!).push(r);
    }
    return map;
  }

  /** day = latest values vs the reading before; week = last 7 days vs the 7 before. */
  async groups(view: 'day' | 'week'): Promise<StatGroup[]> {
    const groups = new Map<string, StatGroup>();
    const sourceLabel = new Map(this.opts.connectors.map((c) => [c.id, c.label]));
    for (const [k, rows] of await this.series()) {
      const [source, subject, metric] = JSON.parse(k) as [string, string, string];
      const line = rows[0]!.kind === 'total' ? this.totalLine(metric, rows, view) : this.dailyLine(metric, rows, view);
      if (!line) continue;
      const gk = JSON.stringify([source, subject]);
      const g = groups.get(gk) ?? groups.set(gk, { source, sourceLabel: sourceLabel.get(source as never) ?? source, subject, lines: [] }).get(gk)!;
      g.lines.push(line);
    }
    const rank = (m: string) => (ORDER.includes(m) ? ORDER.indexOf(m) : ORDER.length);
    const out = [...groups.values()];
    for (const g of out) g.lines.sort((a, b) => rank(a.metric) - rank(b.metric) || a.metric.localeCompare(b.metric));
    const srcRank = (s: string) => ['youtube', 'play', 'appstore', 'custom'].indexOf(s);
    return out.sort((a, b) => srcRank(a.source) - srcRank(b.source) || a.subject.localeCompare(b.subject));
  }

  private totalLine(metric: string, rows: StatSampleRow[], view: 'day' | 'week'): StatLine {
    const last = rows[rows.length - 1]!;
    const line: StatLine = { metric, label: label(metric), value: fmt.format(last.value) };
    const cutoff = view === 'week' ? DateTime.fromISO(last.day).minus({ days: 7 }).toISODate()! : last.day;
    const before = rows.filter((r) => r.day < last.day && r.day <= cutoff);
    const base = view === 'week' ? before[before.length - 1] ?? rows.find((r) => r.day < last.day) : before[before.length - 1];
    if (base) {
      const d = last.value - base.value;
      line.change = signed(d) + (view === 'week' && base.day > cutoff ? ` since ${this.shortDay(base.day)}` : '');
      if (d !== 0) line.up = d > 0;
    }
    if (last.day < this.today(2)) line.note = `as of ${this.shortDay(last.day)}`;
    return line;
  }

  private dailyLine(metric: string, rows: StatSampleRow[], view: 'day' | 'week'): StatLine | null {
    const last = rows[rows.length - 1]!;
    const byDay = new Map(rows.map((r) => [r.day, r.value]));
    const line: StatLine = { metric, label: label(metric), value: '' };
    if (view === 'day') {
      line.value = fmt.format(last.value);
      const prevDay = DateTime.fromISO(last.day).minus({ days: 1 }).toISODate()!;
      if (byDay.has(prevDay)) {
        const d = last.value - byDay.get(prevDay)!;
        line.change = signed(d);
        if (d !== 0) line.up = d > 0;
      }
      line.note = last.day === this.today(1) ? 'yesterday' : `on ${this.shortDay(last.day)}`;
      return line;
    }
    // Week: the 7 days ending at the latest day with data, against the 7 days before.
    const sum = (from: number, to: number) => {
      let total = 0;
      let n = 0;
      for (let i = from; i < to; i++) {
        const v = byDay.get(DateTime.fromISO(last.day).minus({ days: i }).toISODate()!);
        if (v !== undefined) { total += v; n++; }
      }
      return { total, n };
    };
    const cur = sum(0, 7);
    const prev = sum(7, 14);
    line.value = fmt.format(cur.total);
    if (prev.n >= 5 && cur.n >= 5) {
      const d = cur.total - prev.total;
      line.change = signed(d) + (prev.total > 0 ? ` (${d >= 0 ? '+' : '−'}${fmt.format(Math.abs(Math.round((d / prev.total) * 1000) / 10))}%)` : '');
      if (d !== 0) line.up = d > 0;
    }
    line.note = cur.n < 7 ? `${cur.n} day(s) of data` : `7 days to ${this.shortDay(last.day)}`;
    return line;
  }

  private render(groups: StatGroup[]): string {
    return groups
      .map((g) => `${g.sourceLabel === g.subject ? g.subject : `${g.sourceLabel} · ${g.subject}`}\n` +
        g.lines.map((l) => `• ${l.label}: ${l.value}${l.change ? ` (${l.change})` : ''}${l.note ? ` · ${l.note}` : ''}`).join('\n'))
      .join('\n\n');
  }

  private problems(): string {
    const bad = this.last?.results.filter((r) => !r.ok) ?? [];
    return bad.length ? '\n\n⚠️ Not updated:\n' + bad.map((r) => `• ${r.error}`).join('\n') : '';
  }

  /** Section for the morning agenda (day view) and weekly report (week view). */
  async reportSection(type: 'morning' | 'evening' | 'weekly'): Promise<string | null> {
    if (!this.enabled || type === 'evening') return null;
    const groups = await this.groups(type === 'weekly' ? 'week' : 'day');
    const title = type === 'weekly' ? '📈 Numbers this week' : '📈 Numbers';
    if (!groups.length) return `${title}\nNo numbers collected yet.${this.problems()}`;
    return `${title}\n\n${this.render(groups)}${this.problems()}`;
  }

  /** The /stats reply. */
  async text(view: 'day' | 'week' = 'day'): Promise<string> {
    if (!this.enabled) {
      return '📈 No stats sources connected yet. Set up YouTube, Google Play, App Store or your own apps — see docs/STATS.md.';
    }
    const groups = await this.groups(view);
    const when = this.last ? ` · updated ${DateTime.fromISO(this.last.at).setZone(this.opts.timezone).toFormat('d LLL, h:mm a')}` : '';
    if (!groups.length) return `📈 Stats${when}\nNo numbers collected yet. Send /stats refresh to fetch them now.${this.problems()}`;
    return `📈 Stats${view === 'week' ? ' · last 7 days' : ''}${when}\n\n${this.render(groups)}${this.problems()}`;
  }

  // ---------------------------------------------------------------- alerts

  private async alert(fresh: Sample[]): Promise<void> {
    if (!fresh.length) return;
    const all = await this.series();
    const touched = new Set(fresh.map((s) => JSON.stringify([s.source, s.subject, s.metric])));
    const messages: string[] = [];
    for (const k of touched) {
      const rows = all.get(k);
      if (!rows?.length) continue;
      const [, who, metric] = JSON.parse(k) as [string, string, string];
      const last = rows[rows.length - 1]!;
      if (last.kind === 'total' && !NOT_COUNTS.has(metric) && rows.length >= 2) {
        const prev = rows[rows.length - 2]!.value;
        const m = crossedMilestone(prev, last.value);
        if (m && (await this.once(`ms:${k}:${m}`))) messages.push(`🎉 ${who}: ${fmt.format(m)} ${label(metric).toLowerCase()}! (now ${fmt.format(last.value)})`);
      }
      if (last.kind === 'daily' && SPIKE_METRICS.has(metric)) {
        const before = rows.filter((r) => r.day < last.day && r.day >= DateTime.fromISO(last.day).minus({ days: 7 }).toISODate()!);
        if (before.length >= 3) {
          const avg = before.reduce((a, r) => a + r.value, 0) / before.length;
          const day = last.day === this.today(1) ? 'yesterday' : `on ${this.shortDay(last.day)}`;
          const usual = `usual ${fmt.format(Math.round(avg))}/day`;
          if (avg >= 10 && last.value >= 2 * avg && (await this.once(`up:${k}:${last.day}`))) {
            messages.push(`📈 ${who}: ${fmt.format(last.value)} ${label(metric).toLowerCase()} ${day} — ${fmt.format(Math.round((last.value / avg) * 10) / 10)}× your ${usual}.`);
          } else if (avg >= 20 && last.value <= 0.4 * avg && (await this.once(`down:${k}:${last.day}`))) {
            messages.push(`📉 ${who}: only ${fmt.format(last.value)} ${label(metric).toLowerCase()} ${day} (${usual}). Worth a look.`);
          }
        }
      }
    }
    if (messages.length) await this.notifier.send({ text: messages.join('\n') });
  }

  /** True the first time a key is seen; makes each alert go out once even across restarts. */
  private async once(key: string): Promise<boolean> {
    const r = await this.db
      .insertInto('stat_alerts').values({ key, created_at: this.clock.now().toISOString() })
      .onConflict((oc) => oc.column('key').doNothing())
      .executeTakeFirst();
    return Number(r.numInsertedOrUpdatedRows ?? 0) > 0;
  }
}

/** 100, 200, 500, 1k, 2k, 5k, 10k … — the highest one passed going from prev to cur, if any. */
export function crossedMilestone(prev: number, cur: number): number | null {
  let hit: number | null = null;
  for (let p = 100; p <= 1e10; p *= 10) {
    for (const m of [p, 2 * p, 5 * p]) if (prev < m && cur >= m) hit = m;
  }
  return hit;
}
