import { sql, type Kysely } from 'kysely';

/**
 * Core tables: identity, audit trail, persistent service state, persistent job queue.
 * Feature tables (reminders, projects, ...) arrive in later migrations.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema
    .createTable('users')
    .addColumn('id', 'integer', (c) => c.primaryKey().autoIncrement())
    .addColumn('display_name', 'text', (c) => c.notNull())
    .addColumn('role', 'text', (c) =>
      c.notNull().check(sql`role in ('owner','admin','viewer')`),
    )
    .addColumn('timezone', 'text', (c) => c.notNull().defaultTo('Asia/Kolkata'))
    .addColumn('created_at', 'text', (c) => c.notNull())
    .addColumn('updated_at', 'text', (c) => c.notNull())
    .execute();

  await db.schema
    .createTable('authorized_identities')
    .addColumn('id', 'integer', (c) => c.primaryKey().autoIncrement())
    .addColumn('user_id', 'integer', (c) =>
      c.notNull().references('users.id').onDelete('cascade'),
    )
    .addColumn('platform', 'text', (c) =>
      c.notNull().check(sql`platform in ('telegram','discord')`),
    )
    .addColumn('platform_user_id', 'text', (c) => c.notNull())
    .addColumn('active', 'integer', (c) => c.notNull().defaultTo(1))
    .addColumn('created_at', 'text', (c) => c.notNull())
    .addUniqueConstraint('uq_identity_platform_user', ['platform', 'platform_user_id'])
    .execute();

  await db.schema
    .createTable('audit_events')
    .addColumn('id', 'integer', (c) => c.primaryKey().autoIncrement())
    .addColumn('ts', 'text', (c) => c.notNull())
    .addColumn('actor_type', 'text', (c) =>
      c.notNull().check(sql`actor_type in ('user','system','ai','scheduler')`),
    )
    .addColumn('actor_id', 'text')
    .addColumn('action', 'text', (c) => c.notNull())
    .addColumn('target', 'text')
    .addColumn('risk_level', 'integer', (c) =>
      c.notNull().defaultTo(0).check(sql`risk_level between 0 and 3`),
    )
    .addColumn('outcome', 'text', (c) =>
      c.notNull().check(sql`outcome in ('success','failure','rejected','pending')`),
    )
    .addColumn('details', 'text')
    .execute();
  await db.schema.createIndex('ix_audit_ts').on('audit_events').column('ts').execute();
  await db.schema.createIndex('ix_audit_action').on('audit_events').column('action').execute();

  // Append-only audit trail: the database itself refuses edits and deletes.
  await sql`CREATE TRIGGER trg_audit_no_update BEFORE UPDATE ON audit_events
            BEGIN SELECT RAISE(ABORT, 'audit_events is append-only'); END`.execute(db);
  await sql`CREATE TRIGGER trg_audit_no_delete BEFORE DELETE ON audit_events
            BEGIN SELECT RAISE(ABORT, 'audit_events is append-only'); END`.execute(db);

  await db.schema
    .createTable('service_state')
    .addColumn('key', 'text', (c) => c.primaryKey())
    .addColumn('value', 'text', (c) => c.notNull())
    .addColumn('updated_at', 'text', (c) => c.notNull())
    .addColumn('updated_by', 'text')
    .execute();

  await db.schema
    .createTable('scheduled_jobs')
    .addColumn('id', 'integer', (c) => c.primaryKey().autoIncrement())
    .addColumn('kind', 'text', (c) => c.notNull())
    .addColumn('payload', 'text', (c) => c.notNull().defaultTo('{}'))
    .addColumn('run_at', 'text', (c) => c.notNull())
    .addColumn('status', 'text', (c) =>
      c
        .notNull()
        .defaultTo('pending')
        .check(sql`status in ('pending','running','succeeded','failed','cancelled')`),
    )
    .addColumn('attempts', 'integer', (c) => c.notNull().defaultTo(0))
    .addColumn('max_attempts', 'integer', (c) => c.notNull().defaultTo(5))
    .addColumn('idempotency_key', 'text', (c) => c.unique())
    .addColumn('locked_until', 'text')
    .addColumn('locked_by', 'text')
    .addColumn('last_error', 'text')
    .addColumn('created_at', 'text', (c) => c.notNull())
    .addColumn('updated_at', 'text', (c) => c.notNull())
    .execute();
  await db.schema
    .createIndex('ix_jobs_due')
    .on('scheduled_jobs')
    .columns(['status', 'run_at'])
    .execute();
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await db.schema.dropTable('scheduled_jobs').execute();
  await db.schema.dropTable('service_state').execute();
  await sql`DROP TRIGGER IF EXISTS trg_audit_no_update`.execute(db);
  await sql`DROP TRIGGER IF EXISTS trg_audit_no_delete`.execute(db);
  await db.schema.dropTable('audit_events').execute();
  await db.schema.dropTable('authorized_identities').execute();
  await db.schema.dropTable('users').execute();
}
