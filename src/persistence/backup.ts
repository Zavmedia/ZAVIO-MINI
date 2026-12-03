import fs from 'node:fs';
import path from 'node:path';
import type SQLite from 'better-sqlite3';

/**
 * Consistent online backup using SQLite's backup API (safe while the service runs).
 * Returns the backup file path.
 */
export async function backupDatabase(
  raw: SQLite.Database,
  backupDir: string,
  label = 'manual',
  now: Date = new Date(),
): Promise<string> {
  fs.mkdirSync(backupDir, { recursive: true, mode: 0o700 });
  const stamp = now.toISOString().replace(/[:.]/g, '-');
  const target = path.join(backupDir, `zavio-mini-${stamp}-${label}.db`);
  await raw.backup(target);
  fs.chmodSync(target, 0o600);
  return target;
}

/** Keep the newest `keep` backups in the directory; delete older ones. Returns deleted paths. */
export function pruneBackups(backupDir: string, keep: number): string[] {
  if (!fs.existsSync(backupDir)) return [];
  const files = fs
    .readdirSync(backupDir)
    .filter((f) => /^zavio-mini-.*\.db$/.test(f))
    .map((f) => path.join(backupDir, f))
    .sort()
    .reverse();
  const doomed = files.slice(keep);
  for (const f of doomed) fs.unlinkSync(f);
  return doomed;
}
