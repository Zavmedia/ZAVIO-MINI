import { sql, type Kysely } from 'kysely';
import type { Database, TaskRow } from '../persistence/schema.js';
import type { JobQueue, JobHandler, JobContext, JobOutcome } from '../scheduler/worker.js';
import type { Notifier } from '../notify/notifier.js';
import type { ReminderService } from '../reminders/service.js';
import { firstOccurrence, nextOccurrence, type Recurrence } from '../reminders/recurrence.js';
import { type Clock, type QuietHours, fmtLocal, inQuietHours, quietHoursEnd } from '../core/time.js';
import type { TaskService } from './service.js';

export const REPORT_JOB = 'report.send';
export type ReportType = 'morning' | 'evening' | 'weekly';

/** shortcut: fixed report times; make them config values if the owner wants to move them. */
export const REPORT_SCHEDULE: Record<ReportType, Recurrence> = {
  morning: { freq: 'daily', interval: 1, time: '08:00' },
  evening: { freq: 'daily', interval: 1, time: '20:00' },
  weekly: { freq: 'weekly', interval: 1, days: [7], time: '19:00' }, // Sunday evening
};

/** A report more than this late (service was down/killed) is skipped, not sent stale. */
const MAX_LATE_MS = 2 * 3600_000;

interface ReportPayload {
  type: ReportType;
  at: string;
}

/**
 * Morning agenda, evening review and weekly report. Templates over real data only:
 * empty sections say so plainly, nothing is invented.
 */
export class ReportService {
  private readonly extras: Array<(type: ReportType) => Promise<string | null>> = [];

  /** Extra sections from other modules (e.g. stats), appended in order. */
  addSection(fn: (type: ReportType) => Promise<string | null>): void {
    this.extras.push(fn);
  }

  constructor(
    private readonly db: Kysely<Database>,
    private readonly tasks: TaskService,
    private readonly reminders: ReminderService,
    private readonly queue: JobQueue,
    private readonly notifier: Notifier,
    private readonly clock: Clock,
    private readonly timezone: string,
    private readonly quietHours?: QuietHours,
  ) {}

  /** Make sure each report has one pending job. Safe to call on every start. */
  async ensureScheduled(): Promise<void> {
    const now = this.clock.now();
    for (const type of Object.keys(REPORT_SCHEDULE) as ReportType[]) {
      const pending = await this.db
        .selectFrom('scheduled_jobs')
        .select('id')
        .where('kind', '=', REPORT_JOB)
        .where('status', 'in', ['pending', 'running'])
        .where(sql<string>`json_extract(payload, '$.type')`, '=', type)
        .executeTakeFirst();
      if (!pending) await this.enqueue(type, firstOccurrence(REPORT_SCHEDULE[type], now, this.timezone));
    }
  }

  jobHandler(): JobHandler {
    return { category: 'reminder_delivery', handle: (ctx) => this.fire(ctx) };
  }

  async build(type: ReportType): Promise<string> {
    const base = type === 'morning' ? await this.morning() : type === 'evening' ? await this.evening() : await this.weekly();
    const extra: string[] = [];
    for (const fn of this.extras) {
      // A broken extra section must never stop the report itself.
      const s = await fn(type).catch(() => null);
      if (s) extra.push(s);
    }
    return [base, ...extra].join('\n\n');
  }

  private async fire(ctx: JobContext): Promise<JobOutcome> {
    const p = ctx.payload as ReportPayload;
    const at = new Date(p.at);
    // Schedule the next one first (idempotent), so a send failure never breaks the chain.
    await this.enqueue(p.type, nextOccurrence(REPORT_SCHEDULE[p.type], at, ctx.now, this.timezone));
    if (ctx.now.getTime() - at.getTime() > MAX_LATE_MS) return { type: 'done' };
    if (this.quietHours && inQuietHours(ctx.now, this.timezone, this.quietHours)) {
      return { type: 'defer', until: quietHoursEnd(ctx.now, this.timezone, this.quietHours), reason: 'quiet hours' };
    }
    try {
      await this.notifier.send({ text: await this.build(p.type) });
    } catch (err) {
      return { type: 'retry', error: String(err) };
    }
    return { type: 'done' };
  }

  private enqueue(type: ReportType, at: Date) {
    return this.queue.enqueue({
      kind: REPORT_JOB,
      payload: { type, at: at.toISOString() } satisfies ReportPayload,
      runAt: at,
      idempotencyKey: `report:${type}:${at.toISOString()}`,
      maxAttempts: 4,
    });
  }

  // ---------------- templates ----------------

  private async morning(): Promise<string> {
    const now = this.clock.now();
    const endOfDay = this.tasks.dayStart(now, 1);
    const names = await this.tasks.projectNames();
    const due = await this.tasks.dueBefore(endOfDay);
    const overdue = due.filter((t) => t.due_at! < now.toISOString());
    const today = due.filter((t) => t.due_at! >= now.toISOString());
    const { upcoming } = await this.reminders.today();
    const inbox = await this.tasks.listOpen(null);

    const out = [`☀️ Morning agenda · ${this.day(now)}`];
    out.push(this.section('⚠️ Overdue', overdue, names, 'Nothing overdue.'));
    out.push(this.section('📌 Due today', today, names, 'No tasks due today.'));
    out.push(
      upcoming.length
        ? '⏰ Reminders today\n' + upcoming.map((r) => `• ${fmtLocal(r.due_at, this.timezone).split(', ')[1]} — ${r.title}`).join('\n')
        : '⏰ No reminders today.',
    );
    out.push(await this.nextPerProject());
    if (inbox.length) out.push(`📥 Inbox: ${inbox.length} unsorted task(s) — /inbox`);
    return out.join('\n\n');
  }

  private async evening(): Promise<string> {
    const now = this.clock.now();
    const names = await this.tasks.projectNames();
    const done = await this.tasks.completedBetween(this.tasks.dayStart(now), now);
    const stillOpen = await this.tasks.dueBefore(this.tasks.dayStart(now, 1));
    const tomorrow = await this.tasks.dueBetween(this.tasks.dayStart(now, 1), this.tasks.dayStart(now, 2));
    return [
      `🌙 Evening review · ${this.day(now)}`,
      this.section('✅ Completed today', done, names, 'No tasks marked done today.'),
      this.section('⏳ Due today or overdue, still open', stillOpen, names, 'Nothing left over. 👏'),
      this.section('📅 Due tomorrow', tomorrow, names, 'Nothing due tomorrow.'),
    ].join('\n\n');
  }

  private async weekly(): Promise<string> {
    const now = this.clock.now();
    const weekAgo = new Date(now.getTime() - 7 * 86400_000);
    const names = await this.tasks.projectNames();
    const projects = await this.tasks.listProjects();
    const lines: string[] = [];
    for (const p of projects) {
      const prog = await this.tasks.progress(p.id);
      const open = (await this.tasks.listOpen(p.id)).length;
      lines.push(`• ${p.name}: ${prog.pct === null ? 'no tasks yet' : `${prog.pct}% (${fmtH(prog.doneHours)}/${fmtH(prog.totalHours)} h)`} · ${open} open`);
    }
    const done = await this.tasks.completedBetween(weekAgo, now);
    const overdue = await this.tasks.dueBefore(now);
    const nextWeek = await this.tasks.dueBetween(now, new Date(now.getTime() + 7 * 86400_000));
    return [
      `📊 Weekly report · week ending ${this.day(now)}`,
      '📁 Projects\n' + (lines.length ? lines.join('\n') : 'No active projects.'),
      this.section(`✅ Completed this week (${done.length})`, done, names, 'No tasks completed this week.'),
      this.section('⚠️ Overdue', overdue, names, 'Nothing overdue.'),
      this.section('📅 Due in the next 7 days', nextWeek, names, 'Nothing due next week.'),
    ].join('\n\n');
  }

  private async nextPerProject(): Promise<string> {
    const lines: string[] = [];
    for (const p of await this.tasks.listProjects()) {
      const t = await this.tasks.next(p.id);
      if (t) lines.push(`• ${p.name}: #${t.id} ${t.title}`);
    }
    return lines.length ? '➡️ Next up per project\n' + lines.join('\n') : '➡️ No workable tasks in any project.';
  }

  private section(title: string, tasks: TaskRow[], names: Map<number, string>, empty: string): string {
    if (!tasks.length) return `${title}\n${empty}`;
    const shown = tasks.slice(0, 15).map((t) => {
      const where = t.project_id ? names.get(t.project_id) : 'Inbox';
      const due = t.due_at ? ` · ${fmtLocal(t.due_at, this.timezone)}` : '';
      return `• #${t.id} ${t.title} (${where}${due})`;
    });
    if (tasks.length > 15) shown.push(`…and ${tasks.length - 15} more`);
    return `${title}\n${shown.join('\n')}`;
  }

  private day(at: Date): string {
    return fmtLocal(at, this.timezone).replace(/, .*$/, '');
  }
}

const fmtH = (h: number) => String(Math.round(h * 10) / 10);
