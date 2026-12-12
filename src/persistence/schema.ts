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
  projects: ProjectsTable;
  tasks: TasksTable;
  task_dependencies: TaskDependenciesTable;
  project_notes: ProjectNotesTable;
  devices: DevicesTable;
  stat_samples: StatSamplesTable;
  stat_alerts: StatAlertsTable;
}

export interface StatSamplesTable {
  id: Generated<number>;
  source: string;
  subject: string;
  metric: string;
  kind: 'total' | 'daily';
  day: string;
  value: number;
  fetched_at: IsoTime;
}
export type StatSampleRow = Selectable<StatSamplesTable>;

export interface StatAlertsTable {
  key: string;
  created_at: IsoTime;
}

export interface DevicesTable {
  id: Generated<number>;
  name: string;
  token_hash: string;
  paired_by: string;
  created_at: IsoTime;
  last_seen_at: IsoTime | null;
  revoked_at: IsoTime | null;
}
export type DeviceRow = Selectable<DevicesTable>;

export type TaskStatus =
  | 'inbox' | 'planned' | 'ready' | 'in_progress' | 'waiting_for_user' | 'blocked' | 'in_review' | 'completed' | 'cancelled';
export type TaskPriority = 'urgent' | 'high' | 'normal' | 'low';

export interface ProjectsTable {
  id: Generated<number>;
  slug: string;
  name: string;
  description: string | null;
  status: 'active' | 'archived';
  created_at: IsoTime;
  updated_at: IsoTime;
}

export interface TasksTable {
  id: Generated<number>;
  /** null = inbox */
  project_id: number | null;
  parent_id: number | null;
  kind: 'task' | 'milestone';
  title: string;
  status: TaskStatus;
  priority: TaskPriority;
  due_at: IsoTime | null;
  estimate_hours: number | null;
  blocked_reason: string | null;
  completed_at: IsoTime | null;
  created_by: string | null;
  created_at: IsoTime;
  updated_at: IsoTime;
}

export interface TaskDependenciesTable {
  task_id: number;
  depends_on_id: number;
  created_at: IsoTime;
}

export interface ProjectNotesTable {
  id: Generated<number>;
  project_id: number;
  kind: 'note' | 'decision' | 'activity';
  body: string;
  created_by: string | null;
  created_at: IsoTime;
}

export type ProjectRow = Selectable<ProjectsTable>;
export type TaskRow = Selectable<TasksTable>;
export type ProjectNoteRow = Selectable<ProjectNotesTable>;

export type ReminderRow = Selectable<RemindersTable>;

export type AuditEventRow = Selectable<AuditEventsTable>;
export type NewAuditEvent = Insertable<AuditEventsTable>;
export type ScheduledJobRow = Selectable<ScheduledJobsTable>;
export type NewScheduledJob = Insertable<ScheduledJobsTable>;
export type ScheduledJobUpdate = Updateable<ScheduledJobsTable>;
