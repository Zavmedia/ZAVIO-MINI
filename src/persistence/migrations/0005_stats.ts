import type { Kysely } from 'kysely';

/**
 * Numbers pulled from YouTube, app stores and the owner's own apps.
 * One row per (source, subject, metric, day); re-collecting a day overwrites it.
 * stat_alerts remembers which milestone/spike messages were already sent.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema
    .createTable('stat_samples')
    .addColumn('id', 'integer', (c) => c.primaryKey().autoIncrement())
    .addColumn('source', 'text', (c) => c.notNull())
    .addColumn('subject', 'text', (c) => c.notNull())
    .addColumn('metric', 'text', (c) => c.notNull())
    .addColumn('kind', 'text', (c) => c.notNull()) // total | daily
    .addColumn('day', 'text', (c) => c.notNull()) // YYYY-MM-DD in APP_TIMEZONE (daily: the day it counts; total: day it was read)
    .addColumn('value', 'real', (c) => c.notNull())
    .addColumn('fetched_at', 'text', (c) => c.notNull())
    .addUniqueConstraint('stat_samples_key', ['source', 'subject', 'metric', 'day'])
    .execute();
  await db.schema.createIndex('stat_samples_lookup').on('stat_samples').columns(['source', 'subject', 'metric', 'day']).execute();
  await db.schema
    .createTable('stat_alerts')
    .addColumn('key', 'text', (c) => c.primaryKey())
    .addColumn('created_at', 'text', (c) => c.notNull())
    .execute();
}
