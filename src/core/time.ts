import { DateTime } from 'luxon';

/** Injectable clock so scheduling logic is testable without real time passing. */
export interface Clock {
  now(): Date;
}

export const systemClock: Clock = { now: () => new Date() };

export class FakeClock implements Clock {
  constructor(private t: Date) {}
  now(): Date {
    return new Date(this.t);
  }
  set(t: Date | string): void {
    this.t = new Date(t);
  }
  advance(ms: number): void {
    this.t = new Date(this.t.getTime() + ms);
  }
}

export interface QuietHours {
  start: string; // HH:MM
  end: string; // HH:MM
}

const toMinutes = (hhmm: string): number => {
  const [h, m] = hhmm.split(':').map(Number);
  return (h ?? 0) * 60 + (m ?? 0);
};

/** Is `at` inside quiet hours (in `tz`)? Handles windows that cross midnight. */
export function inQuietHours(at: Date, tz: string, q: QuietHours | undefined): boolean {
  if (!q) return false;
  const local = DateTime.fromJSDate(at, { zone: tz });
  const mins = local.hour * 60 + local.minute;
  const s = toMinutes(q.start);
  const e = toMinutes(q.end);
  if (s === e) return false;
  return s < e ? mins >= s && mins < e : mins >= s || mins < e;
}

/** First instant at or after `at` that is outside quiet hours. */
export function quietHoursEnd(at: Date, tz: string, q: QuietHours): Date {
  const local = DateTime.fromJSDate(at, { zone: tz });
  const [eh, em] = q.end.split(':').map(Number);
  let end = local.set({ hour: eh ?? 0, minute: em ?? 0, second: 0, millisecond: 0 });
  if (end <= local) end = end.plus({ days: 1 });
  return end.toJSDate();
}

/** Human-friendly local time, e.g. "Fri 5 Dec, 10:00 AM". */
export function fmtLocal(at: Date | string, tz: string): string {
  return DateTime.fromJSDate(new Date(at), { zone: tz }).toFormat("ccc d LLL, h:mm a");
}

/** "in 2h 5m" / "3m ago" */
export function fmtRelative(at: Date | string, now: Date): string {
  const diff = new Date(at).getTime() - now.getTime();
  const abs = Math.abs(diff);
  const m = Math.round(abs / 60000);
  const text = m < 1 ? 'now' : m < 60 ? `${m}m` : m < 1440 ? `${Math.floor(m / 60)}h ${m % 60}m` : `${Math.floor(m / 1440)}d ${Math.floor((m % 1440) / 60)}h`;
  if (text === 'now') return 'now';
  return diff >= 0 ? `in ${text}` : `${text} ago`;
}

export function fmtDuration(ms: number): string {
  const m = Math.round(ms / 60000);
  if (m < 60) return `${m}m`;
  if (m < 1440) return `${Math.floor(m / 60)}h ${m % 60}m`;
  return `${Math.floor(m / 1440)}d ${Math.floor((m % 1440) / 60)}h`;
}
