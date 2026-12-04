import { describe, it, expect } from 'vitest';
import { parseReminder, parseDurationMinutes } from '../src/reminders/parse.js';
import { nextOccurrence, firstOccurrence, describeRecurrence } from '../src/reminders/recurrence.js';
import { fmtLocal } from '../src/core/time.js';

const TZ = 'Asia/Kolkata';
const NOW = new Date('2026-12-04T06:54:00Z'); // Fri 4 Dec 2026, 12:24 IST
const ok = (t: string) => {
  const r = parseReminder(t, NOW, TZ);
  if (!r.ok) throw new Error(r.error);
  return r.value;
};
const local = (d: Date) => fmtLocal(d, TZ);

describe('reminder parser (no AI)', () => {
  it.each([
    ['remind me tomorrow at 10 AM to call the client', 'call the client', 'Sat 5 Dec, 10:00 AM'],
    ['remind me in 30 minutes to check the oven', 'check the oven', 'Fri 4 Dec, 12:54 PM'],
    ['/remind next monday 5pm standup prep', 'standup prep', 'Mon 7 Dec, 5:00 PM'],
    ['remind me to pay rent on dec 10', 'pay rent', 'Thu 10 Dec, 9:00 AM'],
    ['tonight 9 pm journal', 'journal', 'Fri 4 Dec, 9:00 PM'],
  ])('%s', (input, title, when) => {
    const v = ok(input);
    expect(v.title).toBe(title);
    expect(local(v.dueAt)).toBe(when);
    expect(v.recurrence).toBeNull();
  });

  it('resolves "at 7" to the nearest future and offers the alternative', () => {
    const v = ok('/remind at 7 call mom');
    expect(local(v.dueAt)).toBe('Fri 4 Dec, 7:00 PM');
    expect(local(v.alternativeDueAt!)).toBe('Sat 5 Dec, 7:00 AM');
  });

  it('notes the default time when only a date is given', () => {
    expect(ok('remind me to pay rent on dec 10').notes[0]).toMatch(/9:00 AM/);
  });

  it('detects urgency and strips it from the title', () => {
    const v = ok('urgent: remind me at 3pm to send proposal');
    expect(v.priority).toBe('urgent');
    expect(v.title).toBe('send proposal');
  });

  it.each([
    ['remind me every weekday at 9am standup', 'standup', 'every weekday at 9:00 AM', 'Mon 7 Dec, 9:00 AM'],
    ['every monday and thursday at 6pm gym', 'gym', 'every Mon, Thu at 6:00 PM', 'Mon 7 Dec, 6:00 PM'],
    ['every month on the 1st at 10am pay invoices', 'pay invoices', 'every month on day 1 at 10:00 AM', 'Fri 1 Jan, 10:00 AM'],
    ['every 2 hours drink water', 'drink water', 'every 2 hours', 'Fri 4 Dec, 2:24 PM'],
    ['daily at 21:30 journal', 'journal', 'every day at 9:30 PM', 'Fri 4 Dec, 9:30 PM'],
    ['every morning meditate', 'meditate', 'every day at 8:00 AM', 'Sat 5 Dec, 8:00 AM'],
    ['every other friday at 4pm sprint review', 'sprint review', 'every 2 weeks on Fri at 4:00 PM', 'Fri 4 Dec, 4:00 PM'],
  ])('recurring: %s', (input, title, desc, first) => {
    const v = ok(input);
    expect(v.title).toBe(title);
    expect(describeRecurrence(v.recurrence!)).toBe(desc);
    expect(local(v.dueAt)).toBe(first);
  });

  it.each([
    ['remind me buy milk', /When/],
    ['remind me yesterday to x', /past/],
    ['every 2 min spam', /5 minutes/],
    ['remind me', /What should I remind/],
    ['every blue moon dance', /repeat pattern/],
  ])('rejects %s with a helpful message', (input, re) => {
    const r = parseReminder(input, NOW, TZ);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toMatch(re);
  });

  it('parses snooze durations', () => {
    expect(parseDurationMinutes('30m')).toBe(30);
    expect(parseDurationMinutes('2h')).toBe(120);
    expect(parseDurationMinutes('1d')).toBe(1440);
    expect(parseDurationMinutes('45')).toBe(45);
    expect(parseDurationMinutes('forever')).toBeUndefined();
  });
});

describe('recurrence engine', () => {
  it('weekday series skips the weekend', () => {
    const r = { freq: 'weekly' as const, interval: 1, days: [1, 2, 3, 4, 5], time: '09:00' };
    const fri = new Date('2026-12-04T03:30:00Z'); // Fri 9:00 IST
    expect(local(nextOccurrence(r, fri, fri, TZ))).toBe('Mon 7 Dec, 9:00 AM');
  });

  it('monthly on the 31st clamps to short months', () => {
    const r = { freq: 'monthly' as const, interval: 1, dayOfMonth: 31, time: '10:00' };
    const jan31 = new Date('2027-01-31T04:30:00Z');
    expect(local(nextOccurrence(r, jan31, jan31, TZ))).toBe('Sun 28 Feb, 10:00 AM');
  });

  it('skips missed occurrences instead of replaying a burst', () => {
    const r = { freq: 'daily' as const, interval: 1, time: '09:00' };
    const prev = new Date('2026-12-01T03:30:00Z');
    const after = new Date('2026-12-04T06:54:00Z'); // 3 days later (e.g. was killed)
    expect(local(nextOccurrence(r, prev, after, TZ))).toBe('Sat 5 Dec, 9:00 AM');
  });

  it('hourly steps keep their phase', () => {
    const r = { freq: 'hourly' as const, interval: 2 };
    const prev = new Date('2026-12-04T00:00:00Z');
    expect(nextOccurrence(r, prev, new Date('2026-12-04T05:01:00Z'), TZ).toISOString()).toBe('2026-12-04T06:00:00.000Z');
  });

  it('first occurrence today if the time has not passed', () => {
    const r = { freq: 'daily' as const, interval: 1, time: '18:00' };
    expect(local(firstOccurrence(r, NOW, TZ))).toBe('Fri 4 Dec, 6:00 PM');
  });
});
