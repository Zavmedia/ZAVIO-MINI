import type { Kysely } from 'kysely';
import { Migrator, type Migration, type MigrationProvider } from 'kysely/migration';
import * as m0001 from './migrations/0001_core.js';
import * as m0002 from './migrations/0002_reminders.js';
import * as m0003 from './migrations/0003_projects.js';
import * as m0004 from './migrations/0004_devices.js';
import * as m0005 from './migrations/0005_stats.js';

/**
 * Migrations are registered statically (not discovered from disk) so they work
 * identically from `src/` under tsx and from `dist/` in production.
 * Add new migrations here in order; never edit one that has shipped.
 */
const MIGRATIONS: Record<string, Migration> = {
  '0001_core': m0001,
  '0002_reminders': m0002,
  '0003_projects': m0003,
  '0004_devices': m0004,
  '0005_stats': m0005,
};

class StaticProvider implements MigrationProvider {
  async getMigrations(): Promise<Record<string, Migration>> {
    return MIGRATIONS;
  }
}

export interface MigrationReport {
  applied: string[];
  pendingBefore: string[];
}

export function createMigrator<DB>(db: Kysely<DB>): Migrator {
  return new Migrator({ db, provider: new StaticProvider() });
}

export async function pendingMigrations<DB>(db: Kysely<DB>): Promise<string[]> {
  const all = await createMigrator(db).getMigrations();
  return all.filter((m) => !m.executedAt).map((m) => m.name);
}

export async function migrateToLatest<DB>(db: Kysely<DB>): Promise<MigrationReport> {
  const pendingBefore = await pendingMigrations(db);
  const { error, results } = await createMigrator(db).migrateToLatest();
  const failed = results?.find((r) => r.status === 'Error');
  if (error || failed) {
    const reason = error instanceof Error ? error.message : String(error ?? 'unknown');
    throw new Error(`Migration failed${failed ? ` at ${failed.migrationName}` : ''}: ${reason}`);
  }
  return {
    pendingBefore,
    applied: (results ?? []).filter((r) => r.status === 'Success').map((r) => r.migrationName),
  };
}
