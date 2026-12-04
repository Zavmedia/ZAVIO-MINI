import { sql, type Kysely } from 'kysely';

const TASK_STATUSES = `'inbox','planned','ready','in_progress','waiting_for_user','blocked','in_review','completed','cancelled'`;

/** Starter projects, seeded once (this migration only ever runs once per database). */
const STARTERS: Array<[slug: string, name: string]> = [
  ['zav', 'ZAV Info Tech'],
  ['bluemantle', 'Bluemantle'],
  ['trading', 'Auto Trading'],
  ['life', 'Life Execution OS'],
];

export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema
    .createTable('projects')
    .addColumn('id', 'integer', (c) => c.primaryKey().autoIncrement())
    .addColumn('slug', 'text', (c) => c.notNull().unique())
    .addColumn('name', 'text', (c) => c.notNull())
    .addColumn('description', 'text')
    .addColumn('status', 'text', (c) => c.notNull().defaultTo('active').check(sql`status in ('active','archived')`))
    .addColumn('created_at', 'text', (c) => c.notNull())
    .addColumn('updated_at', 'text', (c) => c.notNull())
    .execute();

  await db.schema
    .createTable('tasks')
    .addColumn('id', 'integer', (c) => c.primaryKey().autoIncrement())
    .addColumn('project_id', 'integer', (c) => c.references('projects.id')) // null = inbox
    .addColumn('parent_id', 'integer', (c) => c.references('tasks.id'))
    .addColumn('kind', 'text', (c) => c.notNull().defaultTo('task').check(sql`kind in ('task','milestone')`))
    .addColumn('title', 'text', (c) => c.notNull())
    .addColumn('status', 'text', (c) => c.notNull().check(sql.raw(`status in (${TASK_STATUSES})`)))
    .addColumn('priority', 'text', (c) =>
      c.notNull().defaultTo('normal').check(sql`priority in ('urgent','high','normal','low')`),
    )
    .addColumn('due_at', 'text')
    .addColumn('estimate_hours', 'real')
    .addColumn('blocked_reason', 'text')
    .addColumn('completed_at', 'text')
    .addColumn('created_by', 'text')
    .addColumn('created_at', 'text', (c) => c.notNull())
    .addColumn('updated_at', 'text', (c) => c.notNull())
    .execute();
  await db.schema.createIndex('ix_tasks_project_status').on('tasks').columns(['project_id', 'status']).execute();
  await db.schema.createIndex('ix_tasks_parent').on('tasks').column('parent_id').execute();
  await db.schema.createIndex('ix_tasks_due').on('tasks').column('due_at').execute();

  await db.schema
    .createTable('task_dependencies')
    .addColumn('task_id', 'integer', (c) => c.notNull().references('tasks.id').onDelete('cascade'))
    .addColumn('depends_on_id', 'integer', (c) => c.notNull().references('tasks.id').onDelete('cascade'))
    .addColumn('created_at', 'text', (c) => c.notNull())
    .addPrimaryKeyConstraint('pk_task_dependencies', ['task_id', 'depends_on_id'])
    .addCheckConstraint('ck_task_dep_self', sql`task_id <> depends_on_id`)
    .execute();

  await db.schema
    .createTable('project_notes')
    .addColumn('id', 'integer', (c) => c.primaryKey().autoIncrement())
    .addColumn('project_id', 'integer', (c) => c.notNull().references('projects.id'))
    .addColumn('kind', 'text', (c) => c.notNull().check(sql`kind in ('note','decision','activity')`))
    .addColumn('body', 'text', (c) => c.notNull())
    .addColumn('created_by', 'text')
    .addColumn('created_at', 'text', (c) => c.notNull())
    .execute();
  await db.schema.createIndex('ix_project_notes_project').on('project_notes').columns(['project_id', 'created_at']).execute();

  const now = new Date().toISOString();
  for (const [slug, name] of STARTERS) {
    await sql`insert into projects (slug, name, status, created_at, updated_at) values (${slug}, ${name}, 'active', ${now}, ${now})`.execute(db);
  }
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await db.schema.dropTable('project_notes').execute();
  await db.schema.dropTable('task_dependencies').execute();
  await db.schema.dropTable('tasks').execute();
  await db.schema.dropTable('projects').execute();
}
