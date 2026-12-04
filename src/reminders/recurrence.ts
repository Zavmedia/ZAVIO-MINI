import { DateTime } from 'luxon';

/** Deterministic recurrence rules, evaluated in the reminder's own timezone. */
export type Recurrence =
  | { freq: 'minutely'; interval: number }
  | { freq: 'hourly'; interval: number }
  | { freq: 'daily'; interval: number; time: string }
  | { freq: 'weekly'; interval: number; days: number[]; time: string } // 1=Mon … 7=Sun
  | { freq: 'monthly'; interval: number; dayOfMonth: number; time: string };

const DAY_NAMES = ['', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];

const parseTime = (t: string) => {
  const [h, m] = t.split(':').map(Number);
  return { hour: h ?? 0, minute: m ?? 0, second: 0, millisecond: 0 };
};

const fmtTime = (t: string) => DateTime.fromObject(parseTime(t)).toFormat('h:mm a');

export function describeRecurrence(r: Recurrence): string {
  const every = (unit: string) => (r.interval === 1 ? `every ${unit}` : `every ${r.interval} ${unit}s`);
  switch (r.freq) {
    case 'minutely':
      return every('minute');
    case 'hourly':
      return every('hour');
    case 'daily':
      return `${every('day')} at ${fmtTime(r.time)}`;
    case 'weekly': {
      const days =
        r.days.length === 5 && [1, 2, 3, 4, 5].every((d) => r.days.includes(d))
          ? 'weekday'
          : r.days.map((d) => DAY_NAMES[d]).join(', ');
      return `${r.interval === 1 ? 'every' : `every ${r.interval} weeks on`} ${days} at ${fmtTime(r.time)}`;
    }
    case 'monthly':
      return `${every('month')} on day ${r.dayOfMonth} at ${fmtTime(r.time)}`;
  }
}

/** First occurrence strictly after `after`, given a starting point `from` (in `tz`). */
export function firstOccurrence(r: Recurrence, after: Date, tz: string): Date {
  if (r.freq === 'minutely' || r.freq === 'hourly') {
    const ms = r.interval * (r.freq === 'minutely' ? 60_000 : 3_600_000);
    return new Date(after.getTime() + ms);
  }
  // Start from "yesterday" so today's slot is considered too.
  const seed = DateTime.fromJSDate(after, { zone: tz }).minus({ days: 1 }).set(parseTime(r.time));
  return nextOccurrence(r, seed.toJSDate(), after, tz, true);
}

/**
 * Next occurrence after `after`, stepping from the previous occurrence `prev`.
 * Missed occurrences (e.g. while killed) are skipped, never replayed in a burst.
 */
export function nextOccurrence(r: Recurrence, prev: Date, after: Date, tz: string, seeding = false): Date {
  const afterMs = after.getTime();
  if (r.freq === 'minutely' || r.freq === 'hourly') {
    const step = r.interval * (r.freq === 'minutely' ? 60_000 : 3_600_000);
    let t = prev.getTime() + step;
    if (t <= afterMs) t += Math.ceil((afterMs - t + 1) / step) * step;
    return new Date(t);
  }

  const time = parseTime(r.time);
  let cur = DateTime.fromJSDate(prev, { zone: tz }).set(time);

  if (r.freq === 'daily') {
    const step = seeding ? 1 : r.interval;
    do cur = cur.plus({ days: step }).set(time);
    while (cur.toMillis() <= afterMs);
    return cur.toJSDate();
  }

  if (r.freq === 'weekly') {
    if (r.interval > 1 && r.days.length === 1 && !seeding) {
      do cur = cur.plus({ weeks: r.interval }).set(time);
      while (cur.toMillis() <= afterMs);
      return cur.toJSDate();
    }
    for (let i = 0; i < 7 * 60; i++) {
      cur = cur.plus({ days: 1 }).set(time);
      if (r.days.includes(cur.weekday) && cur.toMillis() > afterMs) return cur.toJSDate();
    }
    throw new Error('weekly recurrence has no valid days');
  }

  // monthly — clamp to the last day of short months
  const step = seeding ? 0 : r.interval;
  let month = cur.startOf('month').plus({ months: step });
  for (let i = 0; i < 240; i++) {
    const day = Math.min(r.dayOfMonth, month.daysInMonth ?? 28);
    const candidate = month.set({ day, ...time });
    if (candidate.toMillis() > afterMs) return candidate.toJSDate();
    month = month.plus({ months: seeding ? 1 : r.interval });
  }
  throw new Error('monthly recurrence did not converge');
}

export function isRecurrence(v: unknown): v is Recurrence {
  if (!v || typeof v !== 'object') return false;
  const r = v as Record<string, unknown>;
  return typeof r.freq === 'string' && typeof r.interval === 'number' && r.interval >= 1;
}
