import type { Kysely } from 'kysely';
import type { Database, AuditEventRow, AuditEventsTable } from '../../persistence/schema.js';
import type { SecretScrubber } from '../logger.js';
import { nowIso } from '../../persistence/db.js';

export interface AuditInput {
  actorType: AuditEventsTable['actor_type'];
  actorId?: string | null;
  action: string;
  target?: string | null;
  riskLevel?: 0 | 1 | 2 | 3;
  outcome: AuditEventsTable['outcome'];
  details?: Record<string, unknown>;
}

/** Append-only audit trail. Details are scrubbed of secrets before they are stored. */
export class AuditLog {
  constructor(
    private readonly db: Kysely<Database>,
    private readonly scrubber: SecretScrubber,
  ) {}

  async record(e: AuditInput): Promise<number> {
    const details = e.details ? JSON.stringify(this.scrubber.scrubValue(e.details)) : null;
    const row = await this.db
      .insertInto('audit_events')
      .values({
        ts: nowIso(),
        actor_type: e.actorType,
        actor_id: e.actorId ?? null,
        action: e.action,
        target: e.target ?? null,
        risk_level: e.riskLevel ?? 0,
        outcome: e.outcome,
        details,
      })
      .returning('id')
      .executeTakeFirstOrThrow();
    return row.id;
  }

  async recent(limit = 20, action?: string): Promise<AuditEventRow[]> {
    let q = this.db.selectFrom('audit_events').selectAll().orderBy('id', 'desc').limit(limit);
    if (action) q = q.where('action', '=', action);
    return q.execute();
  }
}
