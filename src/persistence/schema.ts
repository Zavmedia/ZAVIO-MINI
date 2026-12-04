import type { Generated, Insertable, Selectable, Updateable } from 'kysely';

/** Timestamps are UTC ISO-8601 strings, e.g. 2026-12-03T05:00:00.000Z */
export type IsoTime = string;

export interface UsersTable {
  id: Generated<number>;
  display_name: string;
  role: 'owner' | 'admin' | 'viewer';
  timezone: string;
  created_at: IsoTime;
  updated_at: IsoTime;
}

export interface AuthorizedIdentitiesTable {
  id: Generated<number>;
  user_id: number;
  platform: 'telegram' | 'discord';
  /** Numeric platform user ID as a string. Never a username. */
  platform_user_id: string;
  active: number; // 0 | 1
  created_at: IsoTime;
}

export interface AuditEventsTable {
  id: Generated<number>;
  ts: IsoTime;
  actor_type: 'user' | 'system' | 'ai' | 'scheduler';
  actor_id: string | null;
  action: string;
  target: string | null;
  risk_level: number; // 0..3
  outcome: 'success' | 'failure' | 'rejected' | 'pending';
  details: string | null; // JSON, already scrubbed
}

export interface ServiceStateTable {
  key: string;
  value: string; // JSON
  updated_at: IsoTime;
  updated_by: string | null;
}

export interface ScheduledJobsTable {
  id: Generated<number>;
  kind: string;
  payload: string; // JSON
  run_at: IsoTime;
  status: 'pending' | 'running' | 'succeeded' | 'failed' | 'cancelled';
  attempts: Generated<number>;
  max_attempts: number;
  /** Prevents the same logical job from being enqueued (and therefore delivered) twice. */
  idempotency_key: string | null;
  locked_until: IsoTime | null;
  locked_by: string | null;
  last_error: string | null;
  created_at: IsoTime;
  updated_at: IsoTime;
}

export interface RemindersTable {
  id: Generated<number>;
  title: string;
  description: string | null;
  /** Next (or only) occurrence, UTC. */
  due_at: IsoTime;
  timezone: string;
  recurrence: string | null; // JSON Recurrence
  priority: 'normal' | 'urgent';
  channels: 'auto' | 'telegram' | 'discord' | 'both';
  lead_minutes: string | null;
  related_type: string | null;
  related_id: number | null;
  status: 'scheduled' | 'sent' | 'snoozed' | 'completed' | 'cancelled' | 'failed';
  dedupe_key: string;
  created_by: string | null;
  last_sent_at: IsoTime | null;
  created_at: IsoTime;
  updated_at: IsoTime;
}

export interface ReminderDeliveriesTable {
  id: Generated<number>;
  reminder_id: number;
  occurrence_at: IsoTime;
  attempt: number;
  channel: string | null;
  status: 'sent' | 'failed';
  error: string | null;
  created_at: IsoTime;
}

export interface Database {
  users: UsersTable;
  authorized_identities: AuthorizedIdentitiesTable;
  audit_events: AuditEventsTable;
  service_state: ServiceStateTable;
  scheduled_jobs: ScheduledJobsTable;
  reminders: RemindersTable;
  reminder_deliveries: ReminderDeliveriesTable;
}

export type ReminderRow = Selectable<RemindersTable>;

export type AuditEventRow = Selectable<AuditEventsTable>;
export type NewAuditEvent = Insertable<AuditEventsTable>;
export type ScheduledJobRow = Selectable<ScheduledJobsTable>;
export type NewScheduledJob = Insertable<ScheduledJobsTable>;
export type ScheduledJobUpdate = Updateable<ScheduledJobsTable>;
