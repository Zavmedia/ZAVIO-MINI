import * as chrono from 'chrono-node';
import { DateTime } from 'luxon';
import { firstOccurrence, type Recurrence } from './recurrence.js';

/**
 * Rule-based natural-language reminder parser. No LLM: works offline and
 * gives the same answer every time for the same input.
 */
export interface ParsedReminder {
  title: string;
  dueAt: Date;
  recurrence: Recurrence | null;
  priority: 'normal' | 'urgent';
  /** Set when the time was ambiguous (e.g. "at 7" → 7 AM or 7 PM). */
  alternativeDueAt?: Date;
  /** Human notes about assumptions made (shown to the user). */
  notes: string[];
}

export type ParseResult = { ok: true; value: ParsedReminder } | { ok: false; error: string };

const DEFAULT_TIME = { hour: 9, minute: 0 };
const WEEKDAYS: Record<string, number> = {
  mon: 1, monday: 1, tue: 2, tues: 2, tuesday: 2, wed: 3, wednesday: 3, thu: 4, thur: 4, thurs: 4,
  thursday: 4, fri: 5, friday: 5, sat: 6, saturday: 6, sun: 7, sunday: 7,
};

const HELP =
  'Try: "tomorrow at 10am call the client", "in 30 minutes check the oven", ' +
  '"every weekday at 9am standup", "every monday at 10am weekly review".';

function cleanTitle(s: string): string {
  return s
    .replace(/\s+/g, ' ')
    .replace(/^[\s,.:;-]*(to|that|about|for|i need to|i have to)\s+/i, '')
    .trim()
    .replace(/\s+(on|at|by|in|for|from)$/i, '')
    .replace(/^[\s,.:;!-]+|[\s,.:;!-]+$/g, '')
    .trim();
}

function stripPrefix(text: string): string {
  return text
    .trim()
    .replace(/^\/remind\S*\s*/i, '')
    .replace(/^((urgent|asap|important)[\s:!,-]*)+/i, '')
    .replace(/^(please\s+)?(can you\s+)?(remind|ping|notify|alert)\s+(me|us)\s*/i, '')
    .replace(/^(set\s+(a\s+)?)?reminder\s*(to|for|:)?\s*/i, '')
    .trim();
}

function tzOffsetMinutes(at: Date, tz: string): number {
  return DateTime.fromJSDate(at, { zone: tz }).offset;
}

/** Parse "9am", "21:30", "9.30 pm", "noon" → HH:MM. */
function parseClock(fragment: string | undefined, now: Date, tz: string): string | undefined {
  if (!fragment) return undefined;
  const f = fragment.trim().toLowerCase();
  if (f === 'noon') return '12:00';
  if (f === 'midnight') return '00:00';
  const m = f.match(/^(\d{1,2})(?:[:.](\d{2}))?\s*(am|pm|a\.m\.|p\.m\.)?$/);
  if (!m) {
    const r = chrono.parse(f, { instant: now, timezone: tzOffsetMinutes(now, tz) })[0];
    if (!r) return undefined;
    const h = r.start.get('hour') ?? 0;
    const mi = r.start.get('minute') ?? 0;
    return `${String(h).padStart(2, '0')}:${String(mi).padStart(2, '0')}`;
  }
  let h = Number(m[1]);
  const mi = Number(m[2] ?? 0);
  const mer = m[3]?.replace(/\./g, '');
  if (h > 23 || mi > 59) return undefined;
  if (mer === 'pm' && h < 12) h += 12;
  if (mer === 'am' && h === 12) h = 0;
  return `${String(h).padStart(2, '0')}:${String(mi).padStart(2, '0')}`;
}

const TIME_RE = String.raw`(?:\s+at\s+((?:\d{1,2}(?:[:.]\d{2})?\s*(?:am|pm|a\.m\.|p\.m\.)?)|noon|midnight))?`;

function parseRecurring(text: string, now: Date, tz: string): { rec: Recurrence; rest: string } | null | { error: string } {
  const t = text;
  let m: RegExpMatchArray | null;

  // every N minutes / hours
  m = t.match(/\bevery\s+(\d+)?\s*(min|mins|minute|minutes|hr|hrs|hour|hours)\b/i);
  if (m) {
    const n = Number(m[1] ?? 1);
    const unit = m[2]!.toLowerCase().startsWith('h') ? 'hourly' : 'minutely';
    if (unit === 'minutely' && n < 5) return { error: 'The shortest repeat is every 5 minutes.' };
    return { rec: unit === 'hourly' ? { freq: 'hourly', interval: n } : { freq: 'minutely', interval: n }, rest: t.replace(m[0], ' ') };
  }

  // every weekday / every day / daily / every morning / every night / every N days
  m = t.match(new RegExp(String.raw`\b(every\s+(weekday|weekdays|work\s*day|day|morning|evening|night|(\d+)\s+days)|daily|weekdays)` + TIME_RE, 'i'));
  if (m) {
    const kind = (m[2] ?? m[1] ?? '').toLowerCase();
    const defaults: Record<string, string> = { morning: '08:00', evening: '18:00', night: '21:00' };
    const time = parseClock(m[4], now, tz) ?? defaults[kind] ?? '09:00';
    if (/weekday|work/.test(kind)) {
      return { rec: { freq: 'weekly', interval: 1, days: [1, 2, 3, 4, 5], time }, rest: t.replace(m[0], ' ') };
    }
    const interval = m[3] ? Number(m[3]) : 1;
    return { rec: { freq: 'daily', interval, time }, rest: t.replace(m[0], ' ') };
  }

  // every month on the 5th / monthly on 5
  m = t.match(new RegExp(String.raw`\b(?:every\s+month|monthly)(?:\s+on)?(?:\s+the)?\s+(\d{1,2})(?:st|nd|rd|th)?` + TIME_RE, 'i'));
  if (m) {
    const day = Number(m[1]);
    if (day < 1 || day > 31) return { error: 'Day of month must be 1–31.' };
    const time = parseClock(m[2], now, tz) ?? '09:00';
    return { rec: { freq: 'monthly', interval: 1, dayOfMonth: day, time }, rest: t.replace(m[0], ' ') };
  }

  // every (other) monday[, wed and fri]
  const DAY = String.raw`(?:monday|tuesday|wednesday|thursday|friday|saturday|sunday|mon|tues|tue|wed|thurs|thur|thu|fri|sat|sun)\b`;
  m = t.match(new RegExp(String.raw`\bevery\s+(other\s+)?(${DAY}(?:\s*(?:,|and|&)\s*${DAY})*)` + TIME_RE, 'i'));
  if (m) {
    const days = [...new Set(m[2]!.toLowerCase().split(/\s*(?:,|and|&)\s*/).map((d) => WEEKDAYS[d.trim()]).filter((d): d is number => !!d))].sort();
    const time = parseClock(m[3], now, tz) ?? '09:00';
    return { rec: { freq: 'weekly', interval: m[1] ? 2 : 1, days, time }, rest: t.replace(m[0], ' ') };
  }

  if (/\bevery\b/i.test(t)) return { error: `I couldn't understand that repeat pattern. ${HELP}` };
  return null;
}

export function parseReminder(input: string, now: Date, tz: string): ParseResult {
  const text = stripPrefix(input);
  if (!text) return { ok: false, error: `What should I remind you about, and when? ${HELP}` };

  const priority: 'normal' | 'urgent' = /\b(urgent|asap|important|critical)\b/i.test(input) ? 'urgent' : 'normal';
  const notes: string[] = [];

  // 1) Recurring?
  const rec = parseRecurring(text, now, tz);
  if (rec && 'error' in rec) return { ok: false, error: rec.error };
  if (rec) {
    const title = cleanTitle(rec.rest);
    if (!title) return { ok: false, error: 'What should the reminder say?' };
    return {
      ok: true,
      value: { title, dueAt: firstOccurrence(rec.rec, now, tz), recurrence: rec.rec, priority, notes },
    };
  }

  // 2) One-time: chrono, interpreted in the user's timezone, always forward in time.
  const ref = { instant: now, timezone: tzOffsetMinutes(now, tz) };
  const results = chrono.parse(text, ref, { forwardDate: true });
  const r = results[0];
  if (!r) return { ok: false, error: `When should I remind you? ${HELP}` };

  const title = cleanTitle(text.slice(0, r.index) + ' ' + text.slice(r.index + r.text.length));
  if (!title) return { ok: false, error: 'What should the reminder say?' };

  let due: DateTime = DateTime.fromJSDate(r.start.date(), { zone: tz });
  let alternativeDueAt: Date | undefined;

  if (!r.start.isCertain('hour')) {
    due = due.set({ ...DEFAULT_TIME, second: 0, millisecond: 0 });
    notes.push('No time given, so I used 9:00 AM.');
  } else if (!r.start.isCertain('meridiem')) {
    const hour = r.start.get('hour') ?? 0;
    const relative = /\bin\s+\d/i.test(r.text);
    if (!relative && hour >= 1 && hour <= 11) {
      // "at 7": pick the nearest future of 7 AM / 7 PM and offer the other.
      const base = r.start.isCertain('day') ? due : DateTime.fromJSDate(now, { zone: tz });
      const candidates: DateTime[] = [];
      for (const h of [hour, hour + 12]) {
        let c = base.set({ hour: h, minute: r.start.get('minute') ?? 0, second: 0, millisecond: 0 });
        if (!r.start.isCertain('day') && c.toMillis() <= now.getTime()) c = c.plus({ days: 1 });
        if (c.toMillis() > now.getTime()) candidates.push(c);
      }
      candidates.sort((a, b) => a.toMillis() - b.toMillis());
      if (candidates[0]) {
        due = candidates[0];
        alternativeDueAt = candidates[1]?.toJSDate();
      }
    }
  }

  if (due.toMillis() <= now.getTime()) {
    return { ok: false, error: 'That time is already in the past. When should I remind you?' };
  }
  return {
    ok: true,
    value: { title, dueAt: due.toJSDate(), recurrence: null, priority, notes, ...(alternativeDueAt ? { alternativeDueAt } : {}) },
  };
}

/**
 * Parse a standalone date/time ("friday 5pm", "tomorrow", "dec 10") in `tz`, forward in time.
 * No time given → `defaultTime` (HH:MM). Returns null when nothing date-like is found.
 */
export function parseDateTime(text: string, now: Date, tz: string, defaultTime = '18:00'): Date | null {
  const r = chrono.parse(text, { instant: now, timezone: tzOffsetMinutes(now, tz) }, { forwardDate: true })[0];
  if (!r) return null;
  let at = DateTime.fromJSDate(r.start.date(), { zone: tz });
  if (!r.start.isCertain('hour')) {
    const [h, m] = defaultTime.split(':').map(Number);
    at = at.set({ hour: h ?? 0, minute: m ?? 0, second: 0, millisecond: 0 });
  }
  return at.toJSDate();
}

/** "30m", "2h", "1d", "90" (minutes) → minutes. */
export function parseDurationMinutes(s: string | undefined): number | undefined {
  if (!s) return undefined;
  const m = s.trim().toLowerCase().match(/^(\d+)\s*(m|min|mins|minutes?|h|hr|hrs|hours?|d|days?)?$/);
  if (!m) return undefined;
  const n = Number(m[1]);
  const u = m[2] ?? 'm';
  const mins = u.startsWith('h') ? n * 60 : u.startsWith('d') ? n * 1440 : n;
  return mins > 0 && mins <= 60 * 24 * 30 ? mins : undefined;
}
