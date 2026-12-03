import fs from 'node:fs';
import path from 'node:path';
import SQLite from 'better-sqlite3';
import { Kysely, SqliteDialect } from 'kysely';
import type { Database } from './schema.js';

export interface DbHandle {
  db: Kysely<Database>;
  /** Raw connection, for backups and pragmas only. */
  raw: SQLite.Database;
  file: string;
  close(): Promise<void>;
}

/**
 * Open (creating if needed) the SQLite database.
 * `file` may be ':memory:' for tests. DATABASE_URL may be given as "sqlite:./x.db" or a path.
 */
export function openDatabase(url: string): DbHandle {
  const file = url.replace(/^sqlite:(\/\/)?/, '');
  if (file !== ':memory:') {
    fs.mkdirSync(path.dirname(path.resolve(file)), { recursive: true });
  }
  const raw = new SQLite(file);
  raw.pragma('journal_mode = WAL'); // readers don't block the writer; crash-safe
  raw.pragma('synchronous = NORMAL'); // durable with WAL, much faster than FULL
  raw.pragma('foreign_keys = ON');
  raw.pragma('busy_timeout = 5000');

  const db = new Kysely<Database>({ dialect: new SqliteDialect({ database: raw }) });
  return {
    db,
    raw,
    file,
    async close() {
      await db.destroy(); // also closes `raw`
    },
  };
}

export const nowIso = (): string => new Date().toISOString();
