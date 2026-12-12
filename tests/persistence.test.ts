import { describe, it, expect, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { openDatabase, nowIso, type DbHandle } from '../src/persistence/db.js';
import { migrateToLatest, pendingMigrations } from '../src/persistence/migrator.js';
import { backupDatabase, pruneBackups } from '../src/persistence/backup.js';
import { AuditLog } from '../src/core/audit/audit.js';
import { SecretScrubber } from '../src/core/logger.js';
import { tmpDir } from './helpers.js';

let dbh: DbHandle | undefined;
afterEach(async () => {
  await dbh?.close();
  dbh = undefined;
});

describe('migrations', () => {
  it('creates the core schema and is idempotent', async () => {
    dbh = openDatabase(path.join(tmpDir(), 'm.db'));
    expect(await pendingMigrations(dbh.db)).toEqual(['0001_core', '0002_reminders', '0003_projects', '0004_devices', '0005_stats']);
    const first = await migrateToLatest(dbh.db);
    expect(first.applied).toEqual(['0001_core', '0002_reminders', '0003_projects', '0004_devices', '0005_stats']);
    const second = await migrateToLatest(dbh.db);
    expect(second.applied).toEqual([]);
    const tables = (await dbh.db.introspection.getTables()).map((t) => t.name);
    for (const t of ['users', 'authorized_identities', 'audit_events', 'service_state', 'scheduled_jobs', 'projects', 'tasks', 'task_dependencies', 'project_notes']) {
      expect(tables).toContain(t);
    }
    expect(dbh.raw.pragma('journal_mode', { simple: true })).toBe('wal');
  });

  it('enforces unique idempotency keys on scheduled jobs', async () => {
    dbh = openDatabase(':memory:');
    await migrateToLatest(dbh.db);
    const job = {
      kind: 'reminder.deliver',
      payload: '{}',
      run_at: nowIso(),
      status: 'pending' as const,
      max_attempts: 5,
      idempotency_key: 'reminder:1:2026-12-03T04:30:00Z',
      created_at: nowIso(),
      updated_at: nowIso(),
    };
    await dbh.db.insertInto('scheduled_jobs').values(job).execute();
    await expect(dbh.db.insertInto('scheduled_jobs').values(job).execute()).rejects.toThrow(/UNIQUE/);
  });
});

describe('audit log', () => {
  it('is append-only at the database level', async () => {
    dbh = openDatabase(':memory:');
    await migrateToLatest(dbh.db);
    const audit = new AuditLog(dbh.db, new SecretScrubber());
    const id = await audit.record({ actorType: 'system', action: 'test.event', outcome: 'success' });
    await expect(
      dbh.db.updateTable('audit_events').set({ outcome: 'failure' }).where('id', '=', id).execute(),
    ).rejects.toThrow(/append-only/);
    await expect(dbh.db.deleteFrom('audit_events').where('id', '=', id).execute()).rejects.toThrow(/append-only/);
    expect(await audit.recent()).toHaveLength(1);
  });

  it('scrubs secrets from stored details', async () => {
    dbh = openDatabase(':memory:');
    await migrateToLatest(dbh.db);
    const audit = new AuditLog(dbh.db, new SecretScrubber(['topsecretvalue99']));
    await audit.record({
      actorType: 'user',
      action: 'x',
      outcome: 'success',
      details: { note: 'token=topsecretvalue99', key: 'AIzaSyD-abcdefghijklmnopqrstuvwxyz012345' },
    });
    const [row] = await audit.recent();
    expect(row?.details).not.toContain('topsecretvalue99');
    expect(row?.details).not.toContain('AIzaSy');
  });
});

describe('backup', () => {
  it('produces a readable copy and prunes old ones', async () => {
    const dir = tmpDir();
    dbh = openDatabase(path.join(dir, 'live.db'));
    await migrateToLatest(dbh.db);
    await new AuditLog(dbh.db, new SecretScrubber()).record({ actorType: 'system', action: 'b', outcome: 'success' });
    const backups = path.join(dir, 'backups');
    const files: string[] = [];
    for (let i = 0; i < 3; i++) {
      files.push(await backupDatabase(dbh.raw, backups, 'test', new Date(Date.UTC(2026, 0, 1 + i))));
    }
    const copy = openDatabase(files[2]!);
    const rows = await copy.db.selectFrom('audit_events').selectAll().execute();
    await copy.close();
    expect(rows).toHaveLength(1);
    const pruned = pruneBackups(backups, 2);
    expect(pruned).toEqual([files[0]]);
    expect(fs.readdirSync(backups).filter((f) => f.endsWith('.db'))).toHaveLength(2);
  });
});
