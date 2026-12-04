import { sql, type Kysely } from 'kysely';

export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema
    .createTable('reminders')
    .addColumn('id', 'integer', (c) => c.primaryKey().autoIncrement())
    .addColumn('title', 'text', (c) => c.notNull())
    .addColumn('description', 'text')
    .addColumn('due_at', 'text', (c) => c.notNull())
    .addColumn('timezone', 'text', (c) => c.notNull())
    .addColumn('recurrence', 'text') // JSON Recurrence or null
    .addColumn('priority', 'text', (c) =>
      c.notNull().defaultTo('normal').check(sql`priority in ('normal','urgent')`),
    )
    .addColumn('channels', 'text', (c) =>
      c.notNull().defaultTo('auto').check(sql`channels in ('auto','telegram','discord','both')`),
    )
    .addColumn('lead_minutes', 'text') // JSON number[]; reserved for deadline lead times
    .addColumn('related_type', 'text')
    .addColumn('related_id', 'integer')
    .addColumn('status', 'text', (c) =>
      c
        .notNull()
        .defaultTo('scheduled')
        .check(sql`status in ('scheduled','sent','snoozed','completed','cancelled','failed')`),
    )
    .addColumn('dedupe_key', 'text', (c) => c.notNull())
    .addColumn('created_by', 'text')
    .addColumn('last_sent_at', 'text')
    .addColumn('created_at', 'text', (c) => c.notNull())
    .addColumn('updated_at', 'text', (c) => c.notNull())
    .execute();
  await db.schema.createIndex('ix_reminders_status_due').on('reminders').columns(['status', 'due_at']).execute();
  await db.schema.createIndex('ix_reminders_dedupe').on('reminders').column('dedupe_key').execute();

  await db.schema
    .createTable('reminder_deliveries')
    .addColumn('id', 'integer', (c) => c.primaryKey().autoIncrement())
    .addColumn('reminder_id', 'integer', (c) => c.notNull().references('reminders.id').onDelete('cascade'))
    .addColumn('occurrence_at', 'text', (c) => c.notNull())
    .addColumn('attempt', 'integer', (c) => c.notNull())
    .addColumn('channel', 'text')
    .addColumn('status', 'text', (c) => c.notNull().check(sql`status in ('sent','failed')`))
    .addColumn('error', 'text')
    .addColumn('created_at', 'text', (c) => c.notNull())
    .execute();
  await db.schema
    .createIndex('ix_deliveries_reminder')
    .on('reminder_deliveries')
    .columns(['reminder_id', 'occurrence_at'])
    .execute();
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await db.schema.dropTable('reminder_deliveries').execute();
  await db.schema.dropTable('reminders').execute();
}
