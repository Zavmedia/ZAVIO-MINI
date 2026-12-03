import { loadConfig } from '../core/config/index.js';
import { openDatabase } from '../persistence/db.js';
import { backupDatabase, pruneBackups } from '../persistence/backup.js';

const cfg = loadConfig();
const keep = Number(process.env.BACKUP_KEEP ?? 14);
const dbh = openDatabase(cfg.DATABASE_URL);
try {
  console.log(`backup: ${await backupDatabase(dbh.raw, cfg.BACKUP_DIR, process.argv[2] ?? 'manual')}`);
  for (const f of pruneBackups(cfg.BACKUP_DIR, keep)) console.log(`pruned: ${f}`);
} finally {
  await dbh.close();
}
