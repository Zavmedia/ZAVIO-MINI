import { loadConfig } from '../core/config/index.js';
import { openDatabase } from '../persistence/db.js';
import { migrateToLatest } from '../persistence/migrator.js';
import { backupDatabase } from '../persistence/backup.js';

const cfg = loadConfig();
const dbh = openDatabase(cfg.DATABASE_URL);
try {
  const tables = await dbh.db.introspection.getTables();
  if (tables.length > 0) {
    console.log(`backup: ${await backupDatabase(dbh.raw, cfg.BACKUP_DIR, 'pre-migrate')}`);
  }
  const r = await migrateToLatest(dbh.db);
  console.log(r.applied.length ? `applied: ${r.applied.join(', ')}` : 'database is up to date');
} finally {
  await dbh.close();
}
