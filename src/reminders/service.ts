import crypto from 'node:crypto';
import { DateTime } from 'luxon';
import type { Kysely } from 'kysely';
import type { Logger } from 'pino';
import type { Database, ReminderRow, ScheduledJobRow } from '../persistence/schema.js';
import type { JobQueue, JobHandler, JobContext, JobOutcome } from '../scheduler/worker.js';
import type { Notifier, ChannelPreference } from '../notify/notifier.js';
import { NoChannelAvailableError } from '../notify/notifier.js';
import type { AuditLog } from '../core/audit/audit.js';
import { type Clock, type QuietHours, inQuietHours, quietHoursEnd, fmtLocal, fmtDuration } from '../core/time.js';
import { describeRecurrence, nextOccurrence, isRecurrence, type Recurrence } from './recurrence.js';
import type { OutgoingMessage } from '../bot/types.js';

export const REMINDER_JOB = 'reminder.fire';

interface FirePayload {
  reminderId: number;
  occurrenceAt: string;
  snooze?: boolean;
}

export interface CreateReminderInput {
  title: string;
  dueAt: Date;
  recurrence?: Recurrence | null;
  priority?: 'normal' | 'urgent';
  channels?: ChannelPreference;
  createdBy?: string;
  description?: string;
}

export interface ReminderServiceOptions {
  timezone: string;
  quietHours?: QuietHours;
  /** A delivery later than this is labelled "late" in the message. */
  lateThresholdMs?: number;
}

const ACTIVE = ['scheduled', 'snoozed'] as const;

export class ReminderNotFoundError extends Error {
  constructor(id: number) {
    super(`Reminder #${id} not found.`);
  }
}

/** A user-facing problem with the requested change (safe to show in chat). */
export class ReminderStateError extends Error {}

/**
 * Reminders: persistent, deterministic, duplicate-safe. Delivery runs through the
 * job queue under the `reminder_delivery` gate category.
 */
export class ReminderService {
  private readonly late: number;

  constructor(
    private readonly db: Kysely<Database>,
    private readonly queue: JobQueue,
    private readonly notifier: Notifier,
    private readonly clock: Clock,
    private readonly audit: AuditLog,
    private readonly logger: Logger,
    private readonly opts: ReminderServiceOptions,
  ) {
    this.late = opts.lateThresholdMs ?? 2 * 60_000;
  }

  // ---------------- commands ----------------

  async create(input: CreateReminderInput): Promise<{ reminder: ReminderRow; duplicate: boolean }> {
    const now = this.clock.now().toISOString();
    const recurrence = input.recurrence ?? null;
    const dedupeKey = crypto
      .createHash('sha256')
      .update(
        JSON.stringify([
          input.title.trim().toLowerCase().replace(/\s+/g, ' '),
          recurrence ? JSON.stringify(recurrence) : input.dueAt.toISOString().slice(0, 16),
        ]),
      )
      .digest('hex')
      .slice(0, 32);

    const existing = await this.db
      .selectFrom('reminders')
      .selectAll()
      .where('dedupe_key', '=', dedupeKey)
      .where('status', 'in', [...ACTIVE])
      .executeTakeFirst();
    if (existing) return { reminder: existing, duplicate: true };

    const reminder = await this.db
      .insertInto('reminders')
      .values({
        title: input.title.slice(0, 500),
        description: input.description ?? null,
        due_at: input.dueAt.toISOString(),
        timezone: this.opts.timezone,
        recurrence: recurrence ? JSON.stringify(recurrence) : null,
        priority: input.priority ?? 'normal',
        channels: input.channels ?? 'auto',
        lead_minutes: null,
        related_type: null,
        related_id: null,
        status: 'scheduled',
        dedupe_key: dedupeKey,
        created_by: input.createdBy ?? null,
        last_sent_at: null,
        created_at: now,
        updated_at: now,
      })
      .returningAll()
      .executeTakeFirstOrThrow();

    await this.enqueueFire(reminder.id, input.dueAt);
    await this.audit.record({
      actorType: input.createdBy ? 'user' : 'system',
      actorId: input.createdBy ?? null,
      action: 'reminder.create',
      target: `reminder#${reminder.id}`,
      riskLevel: 1,
      outcome: 'success',
      details: { dueAt: reminder.due_at, recurring: !!recurrence },
    });
    return { reminder, duplicate: false };
  }

  async get(id: number): Promise<ReminderRow> {
    const r = await this.db.selectFrom('reminders').selectAll().where('id', '=', id).executeTakeFirst();
    if (!r) throw new ReminderNotFoundError(id);
    return r;
  }

  /** Active + needing attention, soonest first. */
  async listOpen(limit = 30): Promise<ReminderRow[]> {
    return this.db
      .selectFrom('reminders')
      .selectAll()
      .where((eb) =>
        eb.or([
          eb('status', 'in', [...ACTIVE]),
          eb.and([eb('status', '=', 'sent'), eb('recurrence', 'is', null)]),
          eb('status', '=', 'failed'),
        ]),
      )
      .orderBy('due_at')
      .limit(limit)
      .execute();
  }

  /** Everything relevant to "today" in the user's timezone. */
  async today(): Promise<{ upcoming: ReminderRow[]; awaiting: ReminderRow[]; failed: ReminderRow[] }> {
    const now = this.clock.now();
    const endOfDay = DateTime.fromJSDate(now, { zone: this.opts.timezone }).endOf('day').toJSDate().toISOString();
    const upcoming = await this.db
      .selectFrom('reminders')
      .selectAll()
      .where('status', 'in', [...ACTIVE])
      .where('due_at', '<=', endOfDay)
      .orderBy('due_at')
      .execute();
    const awaiting = await this.db
      .selectFrom('reminders')
      .selectAll()
      .where('status', '=', 'sent')
      .where('recurrence', 'is', null)
      .orderBy('due_at')
      .execute();
    const failed = await this.db.selectFrom('reminders').selectAll().where('status', '=', 'failed').execute();
    return { upcoming, awaiting, failed };
  }

  async snooze(id: number, minutes: number, actor: string): Promise<ReminderRow> {
    const r = await this.get(id);
    if (r.status === 'completed' || r.status === 'cancelled') {
      throw new ReminderStateError(`Reminder #${id} is already ${r.status}.`);
    }
    const at = new Date(this.clock.now().getTime() + minutes * 60_000);
    await this.queue.cancelWhere(REMINDER_JOB, 'snoozeOf', id);
    if (r.recurrence) {
      // Recurring: one extra delivery; the series itself continues unchanged.
      await this.queue.enqueue({
        kind: REMINDER_JOB,
        payload: { reminderId: id, occurrenceAt: at.toISOString(), snooze: true, snoozeOf: id } satisfies FirePayload & { snoozeOf: number },
        runAt: at,
        idempotencyKey: `rem:${id}:snooze:${at.toISOString()}`,
      });
    } else {
      await this.queue.cancelWhere(REMINDER_JOB, 'reminderId', id);
      await this.update(id, { status: 'snoozed', due_at: at.toISOString() });
      await this.enqueueFire(id, at);
    }
    await this.audit.record({ actorType: 'user', actorId: actor, action: 'reminder.snooze', target: `reminder#${id}`, riskLevel: 1, outcome: 'success', details: { minutes } });
    return this.get(id);
  }

  /** One-time: mark done. Recurring: acknowledge this occurrence (series continues). */
  async complete(id: number, actor: string): Promise<{ reminder: ReminderRow; seriesContinues: boolean }> {
    const r = await this.get(id);
    if (r.recurrence) {
      await this.queue.cancelWhere(REMINDER_JOB, 'snoozeOf', id);
      await this.audit.record({ actorType: 'user', actorId: actor, action: 'reminder.ack', target: `reminder#${id}`, riskLevel: 1, outcome: 'success' });
      return { reminder: r, seriesContinues: r.status === 'scheduled' };
    }
    await this.queue.cancelWhere(REMINDER_JOB, 'reminderId', id);
    await this.update(id, { status: 'completed' });
    await this.audit.record({ actorType: 'user', actorId: actor, action: 'reminder.complete', target: `reminder#${id}`, riskLevel: 1, outcome: 'success' });
    return { reminder: await this.get(id), seriesContinues: false };
  }

  async cancel(id: number, actor: string): Promise<ReminderRow> {
    await this.get(id);
    await this.queue.cancelWhere(REMINDER_JOB, 'reminderId', id);
    await this.update(id, { status: 'cancelled' });
    await this.audit.record({ actorType: 'user', actorId: actor, action: 'reminder.cancel', target: `reminder#${id}`, riskLevel: 1, outcome: 'success' });
    return this.get(id);
  }

  /** Move a one-time reminder to a new time (used by the "use 7 AM instead" button). */
  async reschedule(id: number, at: Date, actor: string): Promise<ReminderRow> {
    const r = await this.get(id);
    if (r.recurrence) throw new ReminderStateError('Recurring reminders cannot be moved; cancel and create a new one.');
    await this.queue.cancelWhere(REMINDER_JOB, 'reminderId', id);
    await this.update(id, { status: 'scheduled', due_at: at.toISOString() });
    await this.enqueueFire(id, at);
    await this.audit.record({ actorType: 'user', actorId: actor, action: 'reminder.reschedule', target: `reminder#${id}`, riskLevel: 1, outcome: 'success', details: { at: at.toISOString() } });
    return this.get(id);
  }

  describe(r: ReminderRow): string {
    const rec = r.recurrence ? JSON.parse(r.recurrence) as unknown : null;
    const when = fmtLocal(r.due_at, r.timezone);
    const icon = r.status === 'failed' ? '⚠️' : r.status === 'sent' ? '📬' : r.status === 'snoozed' ? '😴' : r.priority === 'urgent' ? '❗' : '⏰';
    const repeat = isRecurrence(rec) ? ` · 🔁 ${describeRecurrence(rec)}` : '';
    const status = r.status === 'sent' ? ' · sent, not marked done' : r.status === 'failed' ? ' · DELIVERY FAILED' : '';
    return `${icon} #${r.id} ${r.title}\n    ${when}${repeat}${status}`;
  }

  // ---------------- job handler ----------------

  jobHandler(): JobHandler {
    return {
      category: 'reminder_delivery',
      handle: (ctx) => this.fire(ctx),
      onFinalFailure: (job, error) => this.onFinalFailure(job, error),
    };
  }

  private async fire(ctx: JobContext): Promise<JobOutcome> {
    const p = ctx.payload as FirePayload;
    const r = await this.db.selectFrom('reminders').selectAll().where('id', '=', p.reminderId).executeTakeFirst();
    if (!r || r.status === 'completed' || r.status === 'cancelled') return { type: 'done' };
    // Stale job from before a reschedule: ignore.
    if (!p.snooze && p.occurrenceAt !== r.due_at) return { type: 'done' };

    const now = ctx.now;
    const quiet = this.opts.quietHours;
    if (r.priority !== 'urgent' && quiet && inQuietHours(now, r.timezone, quiet)) {
      return { type: 'defer', until: quietHoursEnd(now, r.timezone, quiet), reason: 'quiet hours' };
    }

    // Idempotency: if this occurrence was already delivered (e.g. crash after send), don't resend.
    const already = await this.db
      .selectFrom('reminder_deliveries')
      .select('id')
      .where('reminder_id', '=', r.id)
      .where('occurrence_at', '=', p.occurrenceAt)
      .where('status', '=', 'sent')
      .executeTakeFirst();

    if (!already) {
      const lateMs = now.getTime() - new Date(p.occurrenceAt).getTime();
      const heldForQuiet = ctx.job.last_error?.startsWith('deferred: quiet hours') ?? false;
      const msg = this.deliveryMessage(r, lateMs, !!p.snooze, heldForQuiet);
      try {
        const channels = await this.notifier.send(msg, r.channels);
        await this.recordDelivery(r.id, p.occurrenceAt, ctx.job.attempts, channels.join(','), 'sent', null);
      } catch (err) {
        const error = err instanceof NoChannelAvailableError ? JSON.stringify(err.errors) : String(err);
        await this.recordDelivery(r.id, p.occurrenceAt, ctx.job.attempts, null, 'failed', error);
        return { type: 'retry', error };
      }
    }

    if (p.snooze) return { type: 'done' };

    const rec = r.recurrence ? (JSON.parse(r.recurrence) as unknown) : null;
    if (isRecurrence(rec)) {
      const next = nextOccurrence(rec, new Date(p.occurrenceAt), now, r.timezone);
      await this.update(r.id, { status: 'scheduled', due_at: next.toISOString(), last_sent_at: now.toISOString() });
      await this.enqueueFire(r.id, next);
    } else {
      await this.update(r.id, { status: 'sent', last_sent_at: now.toISOString() });
    }
    return { type: 'done' };
  }

  private deliveryMessage(r: ReminderRow, lateMs: number, snoozed: boolean, heldForQuiet: boolean): OutgoingMessage {
    const lines = [`${r.priority === 'urgent' ? '❗' : '⏰'} Reminder: ${r.title}`];
    if (r.description) lines.push(r.description);
    if (lateMs > this.late) {
      const dueAt = new Date(this.clock.now().getTime() - lateMs);
      lines.push(`⚠️ Late by ${fmtDuration(lateMs)}: was due ${fmtLocal(dueAt, r.timezone)} ${heldForQuiet ? '(held for quiet hours)' : '(service was stopped, killed or offline)'}.`);
    }
    if (snoozed) lines.push('(snoozed)');
    lines.push(`#${r.id}`);
    return {
      text: lines.join('\n'),
      buttons: [
        [
          { label: r.recurrence ? '✅ Got it' : '✅ Done', data: `rem:done:${r.id}`, style: 'primary' },
          { label: '⏰ 15m', data: `rem:snz:${r.id}:15` },
          { label: '⏰ 1h', data: `rem:snz:${r.id}:60` },
          { label: '🗑 Cancel', data: `rem:cxl:${r.id}`, style: 'danger' },
        ],
      ],
    };
  }

  private async onFinalFailure(job: ScheduledJobRow, error: string): Promise<void> {
    const p = JSON.parse(job.payload) as FirePayload;
    const r = await this.db.selectFrom('reminders').selectAll().where('id', '=', p.reminderId).executeTakeFirst();
    if (!r) return;
    if (!r.recurrence) await this.update(r.id, { status: 'failed' });
    this.logger.error({ reminderId: r.id, error }, 'reminder delivery failed permanently');
    // Best effort; it will also show as ⚠️ in /reminders and /today.
    await this.notifier
      .send({ text: `⚠️ I could not deliver reminder #${r.id} "${r.title}" after ${job.attempts} attempts.` })
      .catch(() => undefined);
  }

  // ---------------- helpers ----------------

  private async enqueueFire(id: number, at: Date): Promise<void> {
    await this.queue.enqueue({
      kind: REMINDER_JOB,
      payload: { reminderId: id, occurrenceAt: at.toISOString() } satisfies FirePayload,
      runAt: at,
      idempotencyKey: `rem:${id}:${at.toISOString()}`,
      maxAttempts: 8,
    });
  }

  private async update(id: number, values: Partial<Pick<ReminderRow, 'status' | 'due_at' | 'last_sent_at'>>): Promise<void> {
    await this.db
      .updateTable('reminders')
      .set({ ...values, updated_at: this.clock.now().toISOString() })
      .where('id', '=', id)
      .execute();
  }

  private async recordDelivery(reminderId: number, occurrenceAt: string, attempt: number, channel: string | null, status: 'sent' | 'failed', error: string | null): Promise<void> {
    await this.db
      .insertInto('reminder_deliveries')
      .values({ reminder_id: reminderId, occurrence_at: occurrenceAt, attempt, channel, status, error: error?.slice(0, 500) ?? null, created_at: this.clock.now().toISOString() })
      .execute();
  }
}
