import { DateTime } from 'luxon';
import type { Kysely } from 'kysely';
import type { Logger } from 'pino';
import type { Database, ProjectRow, TaskRow, TaskStatus, TaskPriority, ProjectNoteRow } from '../persistence/schema.js';
import type { JobQueue, JobHandler, JobContext, JobOutcome } from '../scheduler/worker.js';
import type { Notifier } from '../notify/notifier.js';
import type { AuditLog } from '../core/audit/audit.js';
import { type Clock, type QuietHours, inQuietHours, quietHoursEnd, fmtLocal, fmtDuration } from '../core/time.js';
import type { OutgoingMessage } from '../bot/types.js';

export const TASK_DUE_JOB = 'task.due';

/** A user-facing problem with the request (safe to show in chat). */
export class TaskError extends Error {}

export const CLOSED: TaskStatus[] = ['completed', 'cancelled'];
/** Open but not workable right now. */
const NOT_ACTIONABLE: TaskStatus[] = ['blocked', 'in_review'];
export const PRIORITY_RANK: Record<TaskPriority, number> = { urgent: 0, high: 1, normal: 2, low: 3 };
const PRIORITY_ICON: Record<TaskPriority, string> = { urgent: '🔴', high: '🟠', normal: '', low: '🔹' };
const STATUS_ICON: Record<TaskStatus, string> = {
  inbox: '📥', planned: '⬜', ready: '🟩', in_progress: '🔨', waiting_for_user: '🙋', blocked: '⛔', in_review: '👀', completed: '✅', cancelled: '🗑',
};

export interface AddTaskInput {
  title: string;
  projectId?: number | null;
  parentId?: number | null;
  kind?: 'task' | 'milestone';
  priority?: TaskPriority;
  dueAt?: Date | null;
  estimateHours?: number | null;
  actor: string;
}

export interface Progress {
  doneHours: number;
  totalHours: number;
  /** null when there are no leaf tasks to measure. */
  pct: number | null;
}

interface DuePayload {
  taskId: number;
  dueAt: string;
  stage: 'lead' | 'due';
}

export interface TaskServiceOptions {
  timezone: string;
  quietHours?: QuietHours;
  /** Minutes before the due time for the heads-up alert. */
  leadMinutes?: number;
}

const isClosed = (t: TaskRow) => CLOSED.includes(t.status);
const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/** Order for "what next": priority, then due date (none last), then id. */
export function compareTasks(a: TaskRow, b: TaskRow): number {
  return (
    PRIORITY_RANK[a.priority] - PRIORITY_RANK[b.priority] ||
    cmp(a.due_at ?? '9999', b.due_at ?? '9999') ||
    a.id - b.id
  );
}

/**
 * Projects, tasks, subtasks, dependencies and due alerts. Plain deterministic code:
 * nothing here calls an AI, and every state change is audited.
 */
export class TaskService {
  private readonly lead: number;

  constructor(
    private readonly db: Kysely<Database>,
    private readonly queue: JobQueue,
    private readonly notifier: Notifier,
    private readonly clock: Clock,
    private readonly audit: AuditLog,
    private readonly logger: Logger,
    private readonly opts: TaskServiceOptions,
  ) {
    this.lead = opts.leadMinutes ?? 60;
  }

  // ---------------- projects ----------------

  /** Find by #id, slug or exact name (case-insensitive), else a unique slug/name prefix. */
  async findProject(ref: string, includeArchived = false, exactOnly = false): Promise<ProjectRow | undefined> {
    const r = ref.trim().toLowerCase().replace(/^#/, '');
    if (!r) return undefined;
    let q = this.db.selectFrom('projects').selectAll();
    if (!includeArchived) q = q.where('status', '=', 'active');
    const all = await q.execute();
    const exact = all.find((p) => String(p.id) === r || p.slug === r || p.name.toLowerCase() === r);
    if (exact || exactOnly) return exact;
    const prefix = all.filter((p) => p.slug.startsWith(r) || p.name.toLowerCase().startsWith(r));
    return prefix.length === 1 ? prefix[0] : undefined;
  }

  async requireProject(ref: string, includeArchived = false): Promise<ProjectRow> {
    const p = await this.findProject(ref, includeArchived);
    if (!p) throw new TaskError(`No project "${ref}". See /projects.`);
    return p;
  }

  async listProjects(): Promise<ProjectRow[]> {
    return this.db.selectFrom('projects').selectAll().where('status', '=', 'active').orderBy('id').execute();
  }

  async createProject(name: string, actor: string): Promise<ProjectRow> {
    const clean = name.trim().replace(/\s+/g, ' ').slice(0, 100);
    const slug = clean.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40);
    if (!slug) throw new TaskError('Give the project a name, e.g. /project create Client website');
    const clash = await this.db.selectFrom('projects').select('id').where('slug', '=', slug).executeTakeFirst();
    if (clash) throw new TaskError(`A project with the short name "${slug}" already exists.`);
    const now = this.now();
    const p = await this.db
      .insertInto('projects')
      .values({ slug, name: clean, description: null, status: 'active', created_at: now, updated_at: now })
      .returningAll()
      .executeTakeFirstOrThrow();
    await this.record(actor, 'project.create', `project#${p.id}`, { name: clean });
    return p;
  }

  async archiveProject(id: number, actor: string): Promise<void> {
    const open = await this.listOpen(id);
    if (open.length) {
      throw new TaskError(`This project still has ${open.length} open task(s). Complete, cancel or move them first (/tasks ${id}).`);
    }
    await this.db.updateTable('projects').set({ status: 'archived', updated_at: this.now() }).where('id', '=', id).execute();
    await this.record(actor, 'project.archive', `project#${id}`);
  }

  async restoreProject(id: number, actor: string): Promise<void> {
    await this.db.updateTable('projects').set({ status: 'active', updated_at: this.now() }).where('id', '=', id).execute();
    await this.record(actor, 'project.restore', `project#${id}`);
  }

  async addNote(projectId: number, kind: 'note' | 'decision' | 'activity', body: string, actor: string | null): Promise<void> {
    await this.db
      .insertInto('project_notes')
      .values({ project_id: projectId, kind, body: body.slice(0, 2000), created_by: actor, created_at: this.now() })
      .execute();
  }

  async recentNotes(projectId: number, limit = 5): Promise<ProjectNoteRow[]> {
    return this.db.selectFrom('project_notes').selectAll().where('project_id', '=', projectId).orderBy('id', 'desc').limit(limit).execute();
  }

  /**
   * Σ estimate hours of completed leaf tasks ÷ Σ of non-cancelled leaf tasks.
   * A leaf has no non-cancelled children; no estimate counts as 1 h; milestones are excluded.
   */
  async progress(projectId: number): Promise<Progress> {
    const tasks = await this.db.selectFrom('tasks').selectAll().where('project_id', '=', projectId).where('status', '!=', 'cancelled').execute();
    const parents = new Set(tasks.map((t) => t.parent_id).filter((id): id is number => id !== null));
    let doneHours = 0;
    let totalHours = 0;
    for (const t of tasks) {
      if (t.kind === 'milestone' || parents.has(t.id)) continue;
      const h = t.estimate_hours ?? 1;
      totalHours += h;
      if (t.status === 'completed') doneHours += h;
    }
    return { doneHours, totalHours, pct: totalHours ? Math.round((doneHours / totalHours) * 100) : null };
  }

  // ---------------- tasks ----------------

  async get(id: number): Promise<TaskRow> {
    const t = await this.db.selectFrom('tasks').selectAll().where('id', '=', id).executeTakeFirst();
    if (!t) throw new TaskError(`Task #${id} not found.`);
    return t;
  }

  async add(input: AddTaskInput): Promise<TaskRow & { duplicate?: boolean }> {
    const title = input.title.trim().replace(/\s+/g, ' ').slice(0, 300);
    if (!title) throw new TaskError('What is the task? e.g. /task add bluemantle: fix login due friday 5pm');
    let projectId = input.projectId ?? null;
    if (input.parentId) {
      const parent = await this.get(input.parentId);
      if (isClosed(parent)) throw new TaskError(`Parent #${parent.id} is already ${parent.status}.`);
      projectId = parent.project_id; // subtasks always live in their parent's project
    }
    // A redelivered or double-sent message must not create the same task twice.
    const recent = await this.db
      .selectFrom('tasks')
      .selectAll()
      .where('title', '=', title)
      .where('created_by', '=', input.actor)
      .where('project_id', 'is', projectId)
      .where('status', 'not in', CLOSED)
      .where('created_at', '>=', new Date(this.clock.now().getTime() - 2 * 60_000).toISOString())
      .executeTakeFirst();
    if (recent) return { ...recent, duplicate: true };
    if (input.estimateHours != null && !(input.estimateHours > 0 && input.estimateHours <= 1000)) {
      throw new TaskError('Estimate must be between 0 and 1000 hours.');
    }
    const now = this.now();
    const task = await this.db
      .insertInto('tasks')
      .values({
        project_id: projectId,
        parent_id: input.parentId ?? null,
        kind: input.kind ?? 'task',
        title,
        status: projectId === null ? 'inbox' : 'planned',
        priority: input.priority ?? 'normal',
        due_at: input.dueAt ? input.dueAt.toISOString() : null,
        estimate_hours: input.estimateHours ?? null,
        blocked_reason: null,
        completed_at: null,
        created_by: input.actor,
        created_at: now,
        updated_at: now,
      })
      .returningAll()
      .executeTakeFirstOrThrow();
    await this.scheduleDue(task);
    await this.activity(task, `added ${task.kind} #${task.id} "${task.title}"`, input.actor);
    await this.record(input.actor, 'task.create', `task#${task.id}`, { projectId, parentId: task.parent_id });
    return task;
  }

  /** Open tasks of a project (`null` = inbox), or of everything when `projectId` is undefined. */
  async listOpen(projectId?: number | null): Promise<TaskRow[]> {
    let q = this.db.selectFrom('tasks').selectAll().where('status', 'not in', CLOSED);
    if (projectId === null) q = q.where('project_id', 'is', null);
    else if (projectId !== undefined) q = q.where('project_id', '=', projectId);
    return (await q.execute()).sort(compareTasks);
  }

  async setStatus(id: number, status: TaskStatus, actor: string, reason?: string): Promise<TaskRow> {
    const t = await this.get(id);
    if (t.status === status) return t;
    if (isClosed(t)) throw new TaskError(`Task #${id} is already ${t.status}.`);
    if (status === 'completed') {
      const open = await this.openChildren(id);
      if (open.length) throw new TaskError(`#${id} still has open subtasks: ${open.map((c) => `#${c.id}`).join(', ')}.`);
    }
    if (status === 'in_progress') {
      const waiting = await this.unmetDependencies(id);
      if (waiting.length) throw new TaskError(`#${id} depends on unfinished ${waiting.map((w) => `#${w.id}`).join(', ')}.`);
    }
    const now = this.now();
    await this.db
      .updateTable('tasks')
      .set({
        status,
        blocked_reason: status === 'blocked' ? (reason?.slice(0, 300) || null) : null,
        completed_at: status === 'completed' ? now : null,
        updated_at: now,
      })
      .where('id', '=', id)
      .execute();
    if (CLOSED.includes(status)) await this.queue.cancelWhere(TASK_DUE_JOB, 'taskId', id);
    await this.activity(t, `#${id} "${t.title}": ${t.status} → ${status}${reason ? ` (${reason})` : ''}`, actor);
    await this.record(actor, `task.${status}`, `task#${id}`, { from: t.status, ...(reason ? { reason } : {}) });
    return this.get(id);
  }

  /** Undo a completion or cancellation: back to planned (or inbox), due alerts rescheduled. */
  async reopen(id: number, actor: string): Promise<TaskRow> {
    const t = await this.get(id);
    if (!isClosed(t)) throw new TaskError(`#${id} is not closed (it's ${t.status.replace(/_/g, ' ')}).`);
    const status: TaskStatus = t.project_id === null ? 'inbox' : 'planned';
    await this.db.updateTable('tasks').set({ status, completed_at: null, updated_at: this.now() }).where('id', '=', id).execute();
    const reopened = await this.get(id);
    await this.scheduleDue(reopened);
    await this.activity(t, `#${id} "${t.title}": ${t.status} → reopened`, actor);
    await this.record(actor, 'task.reopen', `task#${id}`, { from: t.status });
    return reopened;
  }

  /** Move a top-level task (and its subtasks) to a project; inbox tasks become planned. */
  async move(id: number, projectId: number, actor: string): Promise<TaskRow> {
    const t = await this.get(id);
    if (t.parent_id) throw new TaskError(`#${id} is a subtask; move its parent #${t.parent_id} instead.`);
    const now = this.now();
    const ids = [id];
    for (let i = 0; i < ids.length; i++) {
      const kids = await this.db.selectFrom('tasks').select('id').where('parent_id', '=', ids[i]!).execute();
      ids.push(...kids.map((k) => k.id));
    }
    await this.db.updateTable('tasks').set({ project_id: projectId, updated_at: now }).where('id', 'in', ids).execute();
    await this.db.updateTable('tasks').set({ status: 'planned' }).where('id', 'in', ids).where('status', '=', 'inbox').execute();
    const moved = await this.get(id);
    await this.activity(moved, `moved #${id} "${t.title}" here`, actor);
    await this.record(actor, 'task.move', `task#${id}`, { from: t.project_id, to: projectId });
    return moved;
  }

  async subtasks(id: number): Promise<TaskRow[]> {
    return this.db.selectFrom('tasks').selectAll().where('parent_id', '=', id).orderBy('id').execute();
  }

  async reschedule(id: number, dueAt: Date | null, actor: string): Promise<TaskRow> {
    const t = await this.get(id);
    if (isClosed(t)) throw new TaskError(`Task #${id} is already ${t.status}.`);
    await this.queue.cancelWhere(TASK_DUE_JOB, 'taskId', id);
    await this.db.updateTable('tasks').set({ due_at: dueAt?.toISOString() ?? null, updated_at: this.now() }).where('id', '=', id).execute();
    const updated = await this.get(id);
    await this.scheduleDue(updated);
    await this.activity(t, `#${id} due ${dueAt ? fmtLocal(dueAt, this.opts.timezone) : 'date removed'}`, actor);
    await this.record(actor, 'task.reschedule', `task#${id}`, { dueAt: updated.due_at });
    return updated;
  }

  async addDependency(id: number, dependsOnId: number, actor: string): Promise<void> {
    if (id === dependsOnId) throw new TaskError('A task cannot depend on itself.');
    await this.get(id);
    await this.get(dependsOnId);
    // Reject cycles: walking dependsOn's own dependencies must never reach `id`.
    const seen = new Set<number>();
    const stack = [dependsOnId];
    while (stack.length) {
      const cur = stack.pop()!;
      if (cur === id) throw new TaskError(`That would create a loop: #${dependsOnId} already depends on #${id}.`);
      if (seen.has(cur)) continue;
      seen.add(cur);
      const deps = await this.db.selectFrom('task_dependencies').select('depends_on_id').where('task_id', '=', cur).execute();
      stack.push(...deps.map((d) => d.depends_on_id));
    }
    await this.db
      .insertInto('task_dependencies')
      .values({ task_id: id, depends_on_id: dependsOnId, created_at: this.now() })
      .onConflict((oc) => oc.doNothing())
      .execute();
    await this.record(actor, 'task.depends', `task#${id}`, { dependsOn: dependsOnId });
  }

  /**
   * Next eligible task: open and workable, every dependency completed, no open subtasks.
   * Ordered by priority, then due date (none last), then id.
   */
  async next(projectId?: number | null): Promise<TaskRow | null> {
    // shortcut: loads all open tasks in scope; fine for one person's task list, index it if it grows past ~10k.
    const open = (await this.listOpen(projectId)).filter((t) => !NOT_ACTIONABLE.includes(t.status));
    for (const t of open) {
      if ((await this.openChildren(t.id)).length) continue;
      if ((await this.unmetDependencies(t.id)).length) continue;
      return t;
    }
    return null;
  }

  /** Open tasks due before `before` (overdue + due soon), soonest first. */
  async dueBefore(before: Date): Promise<TaskRow[]> {
    return this.db
      .selectFrom('tasks')
      .selectAll()
      .where('status', 'not in', CLOSED)
      .where('due_at', 'is not', null)
      .where('due_at', '<=', before.toISOString())
      .orderBy('due_at')
      .execute();
  }

  async completedBetween(from: Date, to: Date): Promise<TaskRow[]> {
    return this.db
      .selectFrom('tasks')
      .selectAll()
      .where('status', '=', 'completed')
      .where('completed_at', '>=', from.toISOString())
      .where('completed_at', '<', to.toISOString())
      .orderBy('completed_at')
      .execute();
  }

  async dueBetween(from: Date, to: Date): Promise<TaskRow[]> {
    return this.db
      .selectFrom('tasks')
      .selectAll()
      .where('status', 'not in', CLOSED)
      .where('due_at', '>=', from.toISOString())
      .where('due_at', '<', to.toISOString())
      .orderBy('due_at')
      .execute();
  }

  describe(t: TaskRow, projectName?: string): string {
    const bits = [`${STATUS_ICON[t.status]}${PRIORITY_ICON[t.priority]} #${t.id} ${t.kind === 'milestone' ? '🏁 ' : ''}${t.title}`];
    const meta: string[] = [];
    if (projectName) meta.push(projectName);
    if (t.parent_id) meta.push(`sub of #${t.parent_id}`);
    if (t.due_at) meta.push(`due ${fmtLocal(t.due_at, this.opts.timezone)}${t.due_at < this.now() && !isClosed(t) ? ' ⚠️ overdue' : ''}`);
    if (t.estimate_hours) meta.push(`~${t.estimate_hours}h`);
    if (t.status === 'blocked' && t.blocked_reason) meta.push(`blocked: ${t.blocked_reason}`);
    if (!['planned', 'inbox'].includes(t.status)) meta.push(t.status.replace(/_/g, ' '));
    return meta.length ? `${bits[0]}\n    ${meta.join(' · ')}` : bits[0]!;
  }

  async projectNames(): Promise<Map<number, string>> {
    const rows = await this.db.selectFrom('projects').select(['id', 'name']).execute();
    return new Map(rows.map((r) => [r.id, r.name]));
  }

  // ---------------- due alerts ----------------

  dueJobHandler(): JobHandler {
    return { category: 'reminder_delivery', handle: (ctx) => this.fireDue(ctx) };
  }

  private async scheduleDue(t: TaskRow): Promise<void> {
    if (!t.due_at || isClosed(t)) return;
    const due = new Date(t.due_at);
    const now = this.clock.now();
    const lead = new Date(due.getTime() - this.lead * 60_000);
    if (lead > now) await this.enqueueDue(t.id, t.due_at, 'lead', lead);
    if (due > now) await this.enqueueDue(t.id, t.due_at, 'due', due);
  }

  private enqueueDue(taskId: number, dueAt: string, stage: DuePayload['stage'], runAt: Date) {
    return this.queue.enqueue({
      kind: TASK_DUE_JOB,
      payload: { taskId, dueAt, stage } satisfies DuePayload,
      runAt,
      idempotencyKey: `task:${taskId}:${dueAt}:${stage}`,
      maxAttempts: 8,
    });
  }

  private async fireDue(ctx: JobContext): Promise<JobOutcome> {
    const p = ctx.payload as DuePayload;
    const t = await this.db.selectFrom('tasks').selectAll().where('id', '=', p.taskId).executeTakeFirst();
    if (!t || isClosed(t) || t.due_at !== p.dueAt) return { type: 'done' }; // gone, closed or rescheduled
    const now = ctx.now;
    if (p.stage === 'lead' && now.getTime() >= new Date(p.dueAt).getTime()) return { type: 'done' }; // the due alert covers it
    const quiet = this.opts.quietHours;
    if (t.priority !== 'urgent' && quiet && inQuietHours(now, this.opts.timezone, quiet)) {
      return { type: 'defer', until: quietHoursEnd(now, this.opts.timezone, quiet), reason: 'quiet hours' };
    }
    const lateMs = now.getTime() - new Date(p.dueAt).getTime();
    const lines = [
      p.stage === 'lead'
        ? `🔔 Due in ${fmtDuration(new Date(p.dueAt).getTime() - now.getTime())}: ${t.title}`
        : `⏰ Task due now: ${t.title}`,
      `#${t.id} · due ${fmtLocal(p.dueAt, this.opts.timezone)}`,
    ];
    if (p.stage === 'due' && lateMs > 2 * 60_000) lines.push(`⚠️ Alert is late by ${fmtDuration(lateMs)} (service was stopped, killed or offline).`);
    try {
      await this.notifier.send({ text: lines.join('\n'), buttons: taskButtons(t.id) });
    } catch (err) {
      return { type: 'retry', error: String(err) };
    }
    return { type: 'done' };
  }

  // ---------------- helpers ----------------

  private async openChildren(id: number): Promise<TaskRow[]> {
    return this.db.selectFrom('tasks').selectAll().where('parent_id', '=', id).where('status', 'not in', CLOSED).execute();
  }

  /** Dependencies of `id` that are not completed (a cancelled dependency still blocks: decide explicitly). */
  async unmetDependencies(id: number): Promise<TaskRow[]> {
    return this.db
      .selectFrom('task_dependencies as d')
      .innerJoin('tasks as t', 't.id', 'd.depends_on_id')
      .selectAll('t')
      .where('d.task_id', '=', id)
      .where('t.status', '!=', 'completed')
      .execute();
  }

  private async activity(t: TaskRow, body: string, actor: string): Promise<void> {
    if (t.project_id !== null) await this.addNote(t.project_id, 'activity', body, actor);
  }

  private record(actor: string, action: string, target: string, details?: Record<string, unknown>) {
    return this.audit.record({ actorType: 'user', actorId: actor, action, target, riskLevel: 1, outcome: 'success', ...(details ? { details } : {}) });
  }

  private now(): string {
    return this.clock.now().toISOString();
  }

  /** Start of the local day containing `at`, plus `days`. */
  dayStart(at: Date, days = 0): Date {
    return DateTime.fromJSDate(at, { zone: this.opts.timezone }).startOf('day').plus({ days }).toJSDate();
  }
}

export function taskButtons(id: number): OutgoingMessage['buttons'] {
  return [
    [
      { label: '✅ Done', data: `task:done:${id}`, style: 'primary' },
      { label: '➡️ Tomorrow', data: `task:tmr:${id}` },
      { label: '🗑 Cancel', data: `task:cxl:${id}`, style: 'danger' },
    ],
  ];
}
