import type { TaskPriority } from '../persistence/schema.js';
import { parseDateTime } from '../reminders/parse.js';

export interface ParsedTask {
  /** Text before the first ":" — a project reference to resolve, or part of the title if no project matches. */
  projectRef?: string;
  title: string;
  priority?: TaskPriority;
  estimateHours?: number;
  dueAt?: Date;
  kind: 'task' | 'milestone';
  parentId?: number;
}

export type TaskParseResult = { ok: true; value: ParsedTask } | { ok: false; error: string };

/**
 * `[project:] title [due <when>] [!urgent|!high|!low] [~2h|~30m] [^<parent id>] [+milestone]`
 * Rule-based, no AI. Tokens may appear anywhere after the title.
 */
export function parseTaskAdd(input: string, now: Date, tz: string): TaskParseResult {
  let s = ` ${input.trim()} `;
  const out: ParsedTask = { title: '', kind: 'task' };

  s = s.replace(/\s!(urgent|high|normal|low)\b/i, (_m, p: string) => {
    out.priority = p.toLowerCase() as TaskPriority;
    return ' ';
  });
  let estErr = false;
  s = s.replace(/\s~(\d+(?:\.\d+)?)\s*(h|hr|hrs|hours?|m|min|mins|minutes?)?(?=\s)/i, (_m, n: string, u?: string) => {
    const v = Number(n);
    const hours = u && /^m/i.test(u) ? v / 60 : v;
    if (!(hours > 0)) estErr = true;
    out.estimateHours = Math.round(hours * 100) / 100;
    return ' ';
  });
  if (estErr) return { ok: false, error: 'Estimate must be more than zero, e.g. ~2h or ~30m.' };
  s = s.replace(/\s\^#?(\d+)(?=\s)/, (_m, id: string) => {
    out.parentId = Number(id);
    return ' ';
  });
  s = s.replace(/\s\+milestone\b/i, () => {
    out.kind = 'milestone';
    return ' ';
  });

  // The last "due …" / "by …" wins, so titles may contain those words ("due diligence due friday").
  const due = s.match(/^(.*)\s(due|by)\s+(.+?)\s*$/is);
  if (due) {
    const at = parseDateTime(due[3]!, now, tz);
    if (at) {
      if (at.getTime() <= now.getTime()) return { ok: false, error: 'That due date is already in the past.' };
      out.dueAt = at;
      s = due[1]!;
    } else if (due[2]!.toLowerCase() === 'due') {
      return { ok: false, error: `I couldn't read the due date "${due[3]}". Try "due friday 5pm" or "due dec 10".` };
    } // "by email" etc.: not a date, keep it in the title
  }

  const colon = s.match(/^\s*([^:]{1,40}):\s*(.*)$/s);
  if (colon) {
    out.projectRef = colon[1]!.trim();
    out.title = colon[2]!.trim();
  } else {
    out.title = s.trim();
  }
  out.title = out.title.replace(/\s+/g, ' ');
  if (!out.title) return { ok: false, error: 'What is the task? e.g. /task add bluemantle: fix login due friday 5pm !high ~2h' };
  return { ok: true, value: out };
}
