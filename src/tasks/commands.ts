import type { OutgoingMessage } from '../bot/types.js';
import type { TaskStatus } from '../persistence/schema.js';
import { type Clock, fmtLocal } from '../core/time.js';
import { parseDateTime } from '../reminders/parse.js';
import { TaskService, TaskError, taskButtons } from './service.js';
import type { ReportService, ReportType } from './reports.js';
import { parseTaskAdd } from './parse.js';

export interface TaskCommandDeps {
  tasks: TaskService;
  reports: ReportService;
  clock: Clock;
  timezone: string;
}

export interface TaskCommandDef {
  summary: string;
  usage?: string;
  section: 'Projects & tasks';
  run: (ctx: { actor: string; args: string }) => Promise<OutgoingMessage>;
}

const text = (t: string, buttons?: OutgoingMessage['buttons']): OutgoingMessage => (buttons ? { text: t, buttons } : { text: t });
const SECTION = 'Projects & tasks' as const;
const STATUSES: TaskStatus[] = ['inbox', 'planned', 'ready', 'in_progress', 'waiting_for_user', 'blocked', 'in_review', 'completed', 'cancelled'];

function idArg(raw: string | undefined): number {
  const id = Number((raw ?? '').replace('#', ''));
  if (!Number.isInteger(id) || id <= 0) throw new TaskError('Which task? Give its number, e.g. #12.');
  return id;
}

/**
 * Project named without a colon, as speech transcripts (and quick typing) do:
 * "to ZAV Info Tech, call client" (anything before a comma; prefix match allowed) or
 * "bluemantle fix login" (first word must be an exact project name/short name).
 */
async function spokenProject(tasks: TaskService, title: string): Promise<{ projectId: number; title: string } | null> {
  const t = title.replace(/^(?:to|for|in|into|under|on)\s+(?:the\s+)?/i, '');
  const comma = t.match(/^([^,]{1,40}?)(?:\s+project)?\s*,\s*(.+)$/i);
  if (comma) {
    const p = await tasks.findProject(comma[1]!);
    if (p) return { projectId: p.id, title: comma[2]! };
  }
  const word = t.match(/^(\S+)\s+(.+)$/);
  if (word) {
    const p = await tasks.findProject(word[1]!, false, true);
    if (p) return { projectId: p.id, title: word[2]! };
  }
  return null;
}

/** Chat commands for projects, tasks and reports. Deterministic; no AI. */
export function taskCommands(d: TaskCommandDeps): Record<string, TaskCommandDef> {
  const { tasks } = d;

  const list = async (title: string, rows: Awaited<ReturnType<TaskService['listOpen']>>, empty: string, showProject = false) => {
    if (!rows.length) return text(empty);
    const names = showProject ? await tasks.projectNames() : undefined;
    const shown = rows.slice(0, 40).map((t) => tasks.describe(t, names ? (t.project_id ? names.get(t.project_id) : 'Inbox') : undefined));
    if (rows.length > 40) shown.push(`…and ${rows.length - 40} more`);
    return text(`${title} (${rows.length})\n\n${shown.join('\n')}`);
  };

  const project = async (sub: string, rest: string, actor: string): Promise<OutgoingMessage> => {
    switch (sub) {
      case 'create':
      case 'new':
      case 'add': {
        const p = await tasks.createProject(rest, actor);
        return text(`📁 Project "${p.name}" created (short name: ${p.slug}).\nAdd tasks: /task add ${p.slug}: first task`);
      }
      case 'status':
      case 'show': {
        const p = await tasks.requireProject(rest);
        const prog = await tasks.progress(p.id);
        const open = await tasks.listOpen(p.id);
        const counts = new Map<string, number>();
        for (const t of open) counts.set(t.status, (counts.get(t.status) ?? 0) + 1);
        const overdue = open.filter((t) => t.due_at && t.due_at < d.clock.now().toISOString()).length;
        const next = await tasks.next(p.id);
        const notes = await tasks.recentNotes(p.id, 5);
        const lines = [
          `📁 ${p.name} (${p.slug})`,
          `Progress: ${prog.pct === null ? 'no tasks yet' : `${prog.pct}% · ${prog.doneHours}/${prog.totalHours} h of leaf tasks done`}`,
          `Open: ${open.length}${counts.size ? ` (${[...counts].map(([s, n]) => `${n} ${s.replace(/_/g, ' ')}`).join(', ')})` : ''}${overdue ? ` · ⚠️ ${overdue} overdue` : ''}`,
          `Next: ${next ? `#${next.id} ${next.title}` : 'nothing workable right now'}`,
        ];
        if (notes.length) lines.push('\n🗒 Recent\n' + notes.map((n) => `• ${n.kind === 'activity' ? '' : `[${n.kind}] `}${n.body} · ${fmtLocal(n.created_at, d.timezone)}`).join('\n'));
        return text(lines.join('\n'));
      }
      case 'archive': {
        const p = await tasks.requireProject(rest);
        await tasks.archiveProject(p.id, actor);
        return text(`🗄 Archived "${p.name}". Its tasks are kept. Bring it back with /project restore ${p.slug}.`);
      }
      case 'restore':
      case 'unarchive': {
        const p = await tasks.requireProject(rest, true);
        await tasks.restoreProject(p.id, actor);
        return text(`📁 "${p.name}" is active again.`);
      }
      case 'note':
      case 'decision': {
        const [ref = '', ...body] = rest.split(/\s+/);
        const p = await tasks.requireProject(ref);
        let note = body.join(' ').trim();
        let kind: 'note' | 'decision' = sub === 'decision' ? 'decision' : 'note';
        if (/^decision:\s*/i.test(note)) {
          kind = 'decision';
          note = note.replace(/^decision:\s*/i, '');
        }
        if (!note) throw new TaskError('Usage: /project note <project> <text>  (start with "decision:" to log a decision)');
        await tasks.addNote(p.id, kind, note, actor);
        return text(`🗒 ${kind === 'decision' ? 'Decision' : 'Note'} saved to ${p.name}.`);
      }
      default:
        throw new TaskError('Usage: /project create <name> · status <p> · note <p> <text> · archive <p> · restore <p>');
    }
  };

  const task = async (sub: string, rest: string, actor: string): Promise<OutgoingMessage> => {
    const [a, ...more] = rest.split(/\s+/);
    const tail = more.join(' ').trim();
    switch (sub) {
      case 'add':
      case 'new': {
        const parsed = parseTaskAdd(rest, d.clock.now(), d.timezone);
        if (!parsed.ok) throw new TaskError(parsed.error);
        const v = parsed.value;
        let projectId: number | null = null;
        let title = v.title;
        if (v.projectRef) {
          const p = await tasks.findProject(v.projectRef);
          if (p) projectId = p.id;
          else title = `${v.projectRef}: ${v.title}`; // not a project: keep the colon text in the title
        } else {
          const spoken = await spokenProject(tasks, v.title);
          if (spoken) ({ projectId, title } = spoken);
        }
        const t = await tasks.add({
          title, projectId, actor, kind: v.kind,
          ...(v.parentId ? { parentId: v.parentId } : {}),
          ...(v.priority ? { priority: v.priority } : {}),
          ...(v.dueAt ? { dueAt: v.dueAt } : {}),
          ...(v.estimateHours ? { estimateHours: v.estimateHours } : {}),
        });
        if (t.duplicate) return text(`ℹ️ You just added this one:\n${tasks.describe(t)}`);
        const where = t.project_id ? (await tasks.projectNames()).get(t.project_id) : '📥 Inbox';
        const lines = [`✅ Added #${t.id} to ${where}`, tasks.describe(t)];
        if (v.projectRef && !projectId) lines.push(`ℹ️ No project called "${v.projectRef}", so it went to the inbox. Move it: /task move ${t.id} <project>`);
        return text(lines.join('\n'), [[{ label: '🗑 Undo', data: `task:cxl:${t.id}`, style: 'danger' }]]);
      }
      case 'start': {
        const t = await tasks.setStatus(idArg(a), 'in_progress', actor);
        return text(`🔨 Started #${t.id} ${t.title}`);
      }
      case 'complete':
      case 'done':
      case 'finish': {
        const t = await tasks.setStatus(idArg(a), 'completed', actor);
        const next = await tasks.next(t.project_id);
        return text(`✅ Completed #${t.id} ${t.title}${next ? `\n➡️ Next: #${next.id} ${next.title}` : ''}`);
      }
      case 'block': {
        const t = await tasks.setStatus(idArg(a), 'blocked', actor, tail || undefined);
        return text(`⛔ #${t.id} blocked${tail ? `: ${tail}` : ''}. /task unblock ${t.id} when it's clear.`);
      }
      case 'unblock': {
        const t = await tasks.get(idArg(a));
        if (t.status !== 'blocked') throw new TaskError(`#${t.id} is not blocked (it's ${t.status}).`);
        await tasks.setStatus(t.id, 'ready', actor);
        return text(`🟩 #${t.id} unblocked and ready.`);
      }
      case 'cancel':
      case 'delete': {
        const t = await tasks.setStatus(idArg(a), 'cancelled', actor);
        return text(`🗑 Cancelled #${t.id} ${t.title}`);
      }
      case 'reopen':
      case 'undo': {
        const t = await tasks.reopen(idArg(a), actor);
        return text(`↩️ Reopened #${t.id} ${t.title}`);
      }
      case 'status':
      case 'set': {
        const s = tail.toLowerCase().replace(/[\s-]+/g, '_') as TaskStatus;
        if (!STATUSES.includes(s)) throw new TaskError(`Status must be one of: ${STATUSES.join(', ')}.`);
        const t = await tasks.setStatus(idArg(a), s, actor);
        return text(tasks.describe(t));
      }
      case 'next': {
        const p = rest ? (rest.toLowerCase() === 'inbox' ? null : (await tasks.requireProject(rest)).id) : undefined;
        const t = await tasks.next(p);
        if (!t) return text('🎉 Nothing workable right now: everything is done, blocked or waiting on dependencies.');
        const name = t.project_id ? (await tasks.projectNames()).get(t.project_id) : 'Inbox';
        return text(`➡️ Next up\n${tasks.describe(t, name)}`, [[{ label: '🔨 Start', data: `task:start:${t.id}`, style: 'primary' }, ...taskButtons(t.id)![0]!.slice(0, 1)]]);
      }
      case 'reschedule':
      case 'due':
      case 'move-due': {
        const id = idArg(a);
        if (/^(none|clear|remove)$/i.test(tail)) {
          await tasks.reschedule(id, null, actor);
          return text(`📅 #${id} has no due date now.`);
        }
        const at = parseDateTime(tail, d.clock.now(), d.timezone);
        if (!at) throw new TaskError('When? e.g. /task reschedule 12 monday 10am (or "none")');
        if (at <= d.clock.now()) throw new TaskError('That time is already in the past.');
        const t = await tasks.reschedule(id, at, actor);
        return text(`📅 #${t.id} now due ${fmtLocal(t.due_at!, d.timezone)}.`);
      }
      case 'depends': {
        const id = idArg(a);
        const other = idArg(tail.replace(/^on\s+/i, ''));
        await tasks.addDependency(id, other, actor);
        return text(`🔗 #${id} now waits for #${other}.`);
      }
      case 'move': {
        const p = await tasks.requireProject(tail);
        const t = await tasks.move(idArg(a), p.id, actor);
        return text(`📁 Moved #${t.id} to ${p.name}.`);
      }
      case 'show':
      case 'info': {
        const t = await tasks.get(idArg(a));
        const name = t.project_id ? (await tasks.projectNames()).get(t.project_id) : 'Inbox';
        const subs = await tasks.subtasks(t.id);
        const deps = await tasks.unmetDependencies(t.id);
        const lines = [tasks.describe(t, name)];
        if (subs.length) lines.push('Subtasks:\n' + subs.map((s) => '  ' + tasks.describe(s).split('\n')[0]).join('\n'));
        if (deps.length) lines.push('Waiting for: ' + deps.map((x) => `#${x.id} ${x.title}`).join(', '));
        return text(lines.join('\n'), taskButtons(t.id));
      }
      default:
        throw new TaskError(`Usage: ${TASK_USAGE}`);
    }
  };

  return {
    projects: {
      summary: 'List projects with progress',
      section: SECTION,
      run: async () => {
        const ps = await tasks.listProjects();
        if (!ps.length) return text('No active projects. Create one: /project create <name>');
        const lines = [];
        for (const p of ps) {
          const prog = await tasks.progress(p.id);
          const open = (await tasks.listOpen(p.id)).length;
          lines.push(`📁 ${p.name} (${p.slug}) — ${prog.pct === null ? 'no tasks yet' : `${prog.pct}%`} · ${open} open`);
        }
        return text(`Projects\n\n${lines.join('\n')}\n\nDetails: /project status <name>`);
      },
    },
    project: {
      summary: 'Create, inspect, note or archive a project',
      usage: '/project create <name> · status <p> · note <p> <text> · archive <p>',
      section: SECTION,
      run: async ({ args, actor }) => {
        const [sub = '', ...rest] = args.split(/\s+/);
        return project(sub.toLowerCase(), rest.join(' ').trim(), actor);
      },
    },
    tasks: {
      summary: 'Open tasks (all, a project, or inbox)',
      usage: '/tasks [project|inbox]',
      section: SECTION,
      run: async ({ args }) => {
        if (!args) return list('📋 Open tasks', await tasks.listOpen(), 'No open tasks. Add one: /task add <project>: <title>', true);
        if (args.toLowerCase() === 'inbox') return list('📥 Inbox', await tasks.listOpen(null), 'Inbox is empty.');
        const p = await tasks.requireProject(args);
        return list(`📋 ${p.name}`, await tasks.listOpen(p.id), `No open tasks in ${p.name}.`);
      },
    },
    task: {
      summary: 'Add or update a task',
      usage: TASK_USAGE,
      section: SECTION,
      run: async ({ args, actor }) => {
        const [sub = '', ...rest] = args.split(/\s+/);
        if (/^#?\d+$/.test(sub)) return task('show', sub, actor); // "/task 12"
        return task(sub.toLowerCase(), rest.join(' ').trim(), actor);
      },
    },
    inbox: {
      summary: 'Unsorted tasks',
      section: SECTION,
      run: async () => list('📥 Inbox', await tasks.listOpen(null), 'Inbox is empty. 🎉 (Tasks added without a project land here.)'),
    },
    report: {
      summary: 'Morning, evening or weekly report now',
      usage: '/report daily|evening|weekly',
      section: SECTION,
      run: async ({ args }) => {
        const a = (args || 'daily').toLowerCase();
        const type: ReportType | undefined = /^(daily|day|morning|agenda)$/.test(a) ? 'morning' : /^(evening|review|night)$/.test(a) ? 'evening' : /^(weekly|week)$/.test(a) ? 'weekly' : undefined;
        if (!type) throw new TaskError('Usage: /report daily|evening|weekly');
        return text(await d.reports.build(type));
      },
    },
  };
}

export const TASK_USAGE =
  '/task add [project:] title [due friday 5pm] [!urgent|!high|!low] [~2h] [^parent] [+milestone]\n' +
  '    /task <id> · start|complete|cancel|reopen|unblock <id> · block <id> [reason]\n' +
  '    /task next [project] · reschedule <id> <when|none> · depends <id> on <id> · move <id> <project> · status <id> <state>';

/** Inline button actions: task:<action>:<id> */
export async function taskCallback(d: TaskCommandDeps, actor: string, action: string, id: number): Promise<OutgoingMessage> {
  if (!Number.isInteger(id) || id <= 0) return text('Invalid task.');
  switch (action) {
    case 'done': {
      const t = await d.tasks.setStatus(id, 'completed', actor);
      return text(`✅ #${t.id} done.`);
    }
    case 'start': {
      const t = await d.tasks.setStatus(id, 'in_progress', actor);
      return text(`🔨 Started #${t.id}.`);
    }
    case 'cxl': {
      await d.tasks.setStatus(id, 'cancelled', actor);
      return text(`🗑 #${id} cancelled.`);
    }
    case 'tmr': {
      const t = await d.tasks.get(id);
      const base = t.due_at ? new Date(t.due_at) : d.clock.now();
      let at = new Date(base.getTime() + 86400_000);
      if (at <= d.clock.now()) at = new Date(d.clock.now().getTime() + 86400_000);
      const r = await d.tasks.reschedule(id, at, actor);
      return text(`➡️ #${id} moved to ${fmtLocal(r.due_at!, d.timezone)}.`);
    }
    default:
      return text('Unknown action.');
  }
}
