import { describe, it, expect } from 'vitest';
import { testApp } from './helpers.js';
import { parseTaskAdd } from '../src/tasks/parse.js';
import { matchIntent } from '../src/bot/nl.js';

const MIN = 60_000;
const HOUR = 60 * MIN;
const TZ = 'Asia/Kolkata';
// testApp starts at 2026-12-04T06:54:00Z = Fri 4 Dec, 12:24 PM IST

/** Advance like the real worker would: in small steps, so on-time jobs run on time. */
async function walk(advance: (ms: number) => Promise<void>, ms: number) {
  for (let t = 0; t < ms; t += 10 * MIN) await advance(Math.min(10 * MIN, ms - t));
}

describe('task add parser', () => {
  const now = new Date('2026-12-04T06:54:00Z');

  it('parses project, due, priority and estimate', () => {
    const r = parseTaskAdd('bluemantle: fix login due friday 5pm !high ~2h', now, TZ);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.value.projectRef).toBe('bluemantle');
    expect(r.value.title).toBe('fix login');
    expect(r.value.priority).toBe('high');
    expect(r.value.estimateHours).toBe(2);
    expect(r.value.dueAt?.toISOString()).toBe('2026-12-04T11:30:00.000Z'); // today 5 PM IST
  });

  it('handles no project, minutes estimate, parent and milestone', () => {
    const r = parseTaskAdd('buy milk ~30m ^4 +milestone', now, TZ);
    expect(r.ok && r.value).toMatchObject({ title: 'buy milk', estimateHours: 0.5, parentId: 4, kind: 'milestone' });
    expect(r.ok && r.value.projectRef).toBeUndefined();
  });

  it('uses the last "due", and keeps a non-date "by" in the title', () => {
    const a = parseTaskAdd('due diligence due tomorrow', now, TZ);
    expect(a.ok && a.value.title).toBe('due diligence');
    const b = parseTaskAdd('send report by email', now, TZ);
    expect(b.ok && b.value).toMatchObject({ title: 'send report by email' });
    expect(b.ok && b.value.dueAt).toBeUndefined();
  });

  it('defaults a date-only due to 6 PM and rejects bad input', () => {
    const r = parseTaskAdd('x due tomorrow', now, TZ);
    expect(r.ok && r.value.dueAt?.toISOString()).toBe('2026-12-05T12:30:00.000Z');
    expect(parseTaskAdd('', now, TZ).ok).toBe(false);
    expect(parseTaskAdd('x due blorp', now, TZ).ok).toBe(false);
    expect(parseTaskAdd('x ~0h', now, TZ).ok).toBe(false);
  });
});

describe('projects and tasks via chat', () => {
  it('seeds the four starter projects once', async () => {
    const { say, app } = await testApp();
    const r = await say('/projects');
    for (const n of ['ZAV Info Tech', 'Bluemantle', 'Auto Trading', 'Life Execution OS']) expect(r?.text).toContain(n);
    expect(r?.text).toMatch(/no tasks yet/);
    await app.stop();
  });

  it('adds to a project or the inbox, and moves inbox tasks', async () => {
    const { say, app } = await testApp();
    const a = await say('/task add bluemantle: fix login due friday 5pm !high ~2h');
    expect(a?.text).toMatch(/Added #1 to Bluemantle/);
    const b = await say('/task add call the bank');
    expect(b?.text).toMatch(/Added #2 to 📥 Inbox/);
    const c = await say('/task add nowhere: thing');
    expect(c?.text).toMatch(/No project called "nowhere"/);
    expect((await app.tasks.get(3)).title).toBe('nowhere: thing');
    expect((await say('/inbox'))?.text).toMatch(/Inbox \(2\)/);
    expect((await say('/task move 2 zav'))?.text).toMatch(/Moved #2 to ZAV Info Tech/);
    expect((await app.tasks.get(2)).status).toBe('planned');
    expect((await say('/tasks bluemantle'))?.text).toMatch(/#1 fix login/);
    await app.stop();
  });

  it('picks the next task by priority, then due date, then id; skips blocked, deps and parents', async () => {
    const { say, app } = await testApp();
    await say('/task add life: low thing !low');                 // 1
    await say('/task add life: normal later due dec 20');         // 2
    await say('/task add life: normal sooner due dec 10');        // 3
    await say('/task add life: normal no due');                   // 4
    expect((await app.tasks.next())?.id).toBe(3);
    await say('/task add life: urgent one !urgent');               // 5
    expect((await app.tasks.next())?.id).toBe(5);
    await say('/task block 5 waiting for vendor');
    expect((await app.tasks.next())?.id).toBe(3);
    await say('/task depends 3 on 4');
    expect((await app.tasks.next())?.id).toBe(2);
    await say('/task add life: sub of 2 ^2');                      // 6 → 2 has an open subtask
    expect((await app.tasks.next())?.id).toBe(4);
    expect((await say('/task start 3'))?.text).toMatch(/depends on unfinished #4/);
    expect((await say('/task complete 2'))?.text).toMatch(/still has open subtasks: #6/);
    await say('/task complete 6');
    await say('/task complete 4');
    expect((await app.tasks.next())?.id).toBe(3);
    expect((await say('/task unblock 5'))?.text).toMatch(/unblocked/);
    expect((await say("what's next"))?.text).toMatch(/#5 urgent one/);
    await app.stop();
  });

  it('rejects dependency loops and self-dependencies', async () => {
    const { say, app } = await testApp();
    await say('/task add zav: a');
    await say('/task add zav: b');
    await say('/task add zav: c');
    await say('/task depends 2 on 1');
    await say('/task depends 3 on 2');
    expect((await say('/task depends 1 on 3'))?.text).toMatch(/loop/);
    expect((await say('/task depends 1 on 1'))?.text).toMatch(/itself/);
    await app.stop();
  });

  it('computes progress from leaf estimates, excluding milestones and cancelled work', async () => {
    const { say, app } = await testApp();
    await say('/task add zav: parent ~10h');        // 1: has a child → not a leaf
    await say('/task add zav: child ~3h ^1');       // 2
    await say('/task add zav: no estimate');        // 3: counts as 1h
    await say('/task add zav: launch +milestone');  // 4: excluded
    await say('/task add zav: dropped ~50h');       // 5: cancelled → excluded
    await say('/task cancel 5');
    await say('/task complete 2');
    const zav = (await app.tasks.findProject('zav'))!;
    expect(await app.tasks.progress(zav.id)).toEqual({ doneHours: 3, totalHours: 4, pct: 75 });
    expect((await say('/project status zav'))?.text).toMatch(/75%/);
    await app.stop();
  });

  it('manages projects: create, note, decision, archive, restore', async () => {
    const { say, app } = await testApp();
    expect((await say('/project create Client Website'))?.text).toMatch(/short name: client-website/);
    expect((await say('/project create client website'))?.text).toMatch(/already exists/);
    await say('/project note client-website decision: use Astro');
    await say('/task add client-website: hero section');
    const status = await say('/project status client');
    expect(status?.text).toMatch(/\[decision\] use Astro/);
    expect(status?.text).toMatch(/added task #1/);
    expect((await say('/project archive client-website'))?.text).toMatch(/still has 1 open task/);
    await say('/task complete 1');
    await say('/project archive client-website');
    expect((await say('/projects'))?.text).not.toMatch(/Client Website/);
    await say('/project restore client-website');
    expect((await say('/projects'))?.text).toMatch(/Client Website/);
    await app.stop();
  });

  it('reopens a closed task and brings its due alerts back', async () => {
    const { say, tap, tg, advance, app } = await testApp();
    await say('/task add zav: invoice due today 3pm');
    expect((await tap('task:cxl:1'))?.text).toMatch(/cancelled/); // the Undo / Cancel button
    expect((await say('/task reopen 1'))?.text).toMatch(/Reopened #1 invoice/);
    expect((await app.tasks.get(1)).status).toBe('planned');
    expect((await say('/task reopen 1'))?.text).toMatch(/not closed/);
    await walk(advance, 3 * HOUR);
    expect(tg.sent.filter((m) => /invoice/.test(m.text))).toHaveLength(2); // lead + due
    await app.stop();
  });

  it('does not create the same task twice from a repeated message, but allows real repeats', async () => {
    const { say, advance, app } = await testApp();
    await say('/task add zav: fix login');
    expect((await say('/task add zav: fix login'))?.text).toMatch(/just added this one/);
    expect((await say('/task add bluemantle: fix login'))?.text).toMatch(/Added #2 to Bluemantle/); // other project is fine
    await advance(3 * MIN);
    expect((await say('/task add zav: fix login'))?.text).toMatch(/Added #3/); // later on purpose: allowed
    await app.stop();
  });

  it('sends due alerts at due − lead and at due, with buttons that work', async () => {
    const { say, tap, tg, advance, app } = await testApp();
    await say('/task add zav: send invoice due today 3pm'); // 3 PM IST = 09:30Z, 2h36m away
    await advance(95 * MIN); // 1:59 PM IST
    expect(tg.sent).toHaveLength(0);
    await advance(1 * MIN); // 2:00 PM = due − 60m
    expect(tg.sent[0]?.text).toMatch(/Due in 1h 0m: send invoice/);
    expect(tg.sent[0]?.buttons?.[0]?.map((b) => b.data)).toEqual(['task:done:1', 'task:tmr:1', 'task:cxl:1']);
    await advance(HOUR);
    expect(tg.sent[1]?.text).toMatch(/Task due now: send invoice/);

    expect((await tap('task:tmr:1'))?.text).toMatch(/moved to Sat 5 Dec, 3:00 PM/);
    expect((await tap('task:done:1'))?.text).toMatch(/#1 done/);
    await advance(30 * HOUR); // the rescheduled alerts were cancelled by completion
    expect(tg.sent.filter((m) => /send invoice/.test(m.text))).toHaveLength(2);
    await app.stop();
  });

  it('ignores alerts for rescheduled tasks and does not fire while killed', async () => {
    const { say, tg, advance, app } = await testApp();
    await say('/task add zav: a due today 2pm');
    await say('/task reschedule 1 tomorrow 2pm');
    await advance(3 * HOUR);
    expect(tg.sent.filter((m) => /: a$|: a\n/.test(m.text))).toHaveLength(0);
    await say('/kill now');
    await advance(24 * HOUR);
    expect(tg.sent.filter((m) => /Task due|Due in/.test(m.text))).toHaveLength(0);
    await app.stop();
  });

  it('/today lists tasks due today and overdue, and the next task', async () => {
    const { say, advance, app } = await testApp();
    await say('/task add zav: due soon due today 1pm');
    await say('/task add zav: later due dec 30');
    await advance(2 * HOUR);
    const r = await say('/today');
    expect(r?.text).toMatch(/#1 due soon .* overdue/);
    expect(r?.text).not.toMatch(/#2 later —/);
    expect(r?.text).toMatch(/Next up: #1 due soon/);
    await app.stop();
  });

  it('understands task requests in plain English without AI', () => {
    expect(matchIntent('add task bluemantle: fix login due friday')).toEqual({ command: 'task', args: 'add bluemantle: fix login due friday' });
    expect(matchIntent("what's next")).toEqual({ command: 'task', args: 'next' });
    expect(matchIntent('next task for zav')).toEqual({ command: 'task', args: 'next zav' });
    expect(matchIntent('done task 4')).toEqual({ command: 'task', args: 'complete 4' });
    expect(matchIntent('cancel task 4')).toEqual({ command: 'task', args: 'cancel 4' });
    expect(matchIntent('show my tasks')).toEqual({ command: 'tasks', args: '' });
    expect(matchIntent('tasks for bluemantle')).toEqual({ command: 'tasks', args: 'bluemantle' });
    expect(matchIntent('weekly report')).toEqual({ command: 'report', args: 'weekly' });
    expect(matchIntent('done 4')).toEqual({ command: 'reminder', args: 'complete 4' }); // reminders unchanged
  });
});

describe('scheduled reports', () => {
  it('delivers the evening review, morning agenda and weekly report on schedule', async () => {
    const { say, tg, advance, app } = await testApp();
    await say('/task add zav: ship it due today 6pm');
    await say('/task complete 1');
    await say('/task add life: gym due tomorrow 10am');
    tg.sent = [];
    await walk(advance, 8 * HOUR + 6 * MIN); // 8:30 PM IST
    const evening = tg.sent.find((m) => /Evening review/.test(m.text));
    expect(evening?.text).toMatch(/Completed today\n• #1 ship it/);
    expect(evening?.text).toMatch(/Due tomorrow\n• #2 gym/);
    await walk(advance, 12 * HOUR); // 8:30 AM Sat
    const morning = tg.sent.find((m) => /Morning agenda/.test(m.text));
    expect(morning?.text).toMatch(/Due today\n• #2 gym/);
    expect(morning?.text).toMatch(/No reminders today/);
    await walk(advance, 35 * HOUR); // past Sun 7 PM
    const weekly = tg.sent.find((m) => /Weekly report/.test(m.text));
    expect(weekly?.text).toMatch(/ZAV Info Tech: 100%/);
    expect(weekly?.text).toMatch(/Bluemantle: no tasks yet/);
    expect(tg.sent.filter((m) => /Morning agenda/.test(m.text))).toHaveLength(2); // Sat + Sun, no duplicates
    await app.stop();
  });

  it('holds reports during quiet hours and sends them when quiet hours end', async () => {
    const { tg, advance, app } = await testApp({ QUIET_HOURS_START: '07:00', QUIET_HOURS_END: '08:45' });
    await walk(advance, 20 * HOUR); // to Sat 8:24 AM IST: 8:00 report held
    expect(tg.sent.filter((m) => /Morning agenda/.test(m.text))).toHaveLength(0);
    await walk(advance, 30 * MIN); // past 8:45
    expect(tg.sent.filter((m) => /Morning agenda/.test(m.text))).toHaveLength(1);
    await app.stop();
  });

  it('skips a report that would be more than 2 hours late, and keeps the schedule going', async () => {
    const { say, tg, advance, app } = await testApp();
    await say('/kill now');
    await advance(10 * HOUR); // evening report time passes while killed
    await app.gate.recover('test');
    await app.gate.resume('test');
    await advance(MIN);
    expect(tg.sent.filter((m) => /Evening review/.test(m.text))).toHaveLength(0);
    await walk(advance, 24 * HOUR);
    expect(tg.sent.filter((m) => /Evening review/.test(m.text))).toHaveLength(1);
    await app.stop();
  });

  it('/report builds on demand; restart does not duplicate report jobs; tasks survive', async () => {
    const first = await testApp();
    await first.say('/task add zav: persist me');
    expect((await first.say('/report weekly'))?.text).toMatch(/Weekly report/);
    expect((await first.say('/report daily'))?.text).toMatch(/Morning agenda/);
    expect((await first.say('/report nonsense'))?.text).toMatch(/Usage/);
    await first.app.stop();

    const second = await testApp({}, new Date('2026-12-04T07:00:00Z'), first.config);
    const jobs = await second.app.dbh.db.selectFrom('scheduled_jobs').select('payload').where('kind', '=', 'report.send').where('status', '=', 'pending').execute();
    expect(jobs).toHaveLength(3);
    expect((await second.app.tasks.get(1)).title).toBe('persist me');
    await second.app.stop();
  });
});
