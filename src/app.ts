import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { Logger } from 'pino';
import type { FastifyInstance } from 'fastify';
import { loadConfig, secretValues, type AppConfig } from './core/config/index.js';
import { createLogger, SecretScrubber } from './core/logger.js';
import { openDatabase, type DbHandle } from './persistence/db.js';
import { migrateToLatest, pendingMigrations } from './persistence/migrator.js';
import { backupDatabase } from './persistence/backup.js';
import { AuditLog } from './core/audit/audit.js';
import { ExecutionGate, GateWatcher } from './core/emergency-stop/execution-gate.js';
import {
  HealthRegistry,
  databaseCheck,
  diskCheck,
  memoryCheck,
  executionModeCheck,
} from './observability/health.js';
import { buildHealthServer } from './api/server.js';

export const VERSION = readVersion();

function readVersion(): string {
  try {
    const pkgPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'package.json');
    return (JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as { version: string }).version;
  } catch {
    return '0.0.0';
  }
}

export interface App {
  config: AppConfig;
  logger: Logger;
  scrubber: SecretScrubber;
  dbh: DbHandle;
  audit: AuditLog;
  gate: ExecutionGate;
  health: HealthRegistry;
  server: FastifyInstance;
  start(): Promise<void>;
  stop(reason?: string): Promise<void>;
}

export interface CreateAppOptions {
  config?: AppConfig;
  logger?: Logger;
  /** Skip binding the HTTP port (tests). */
  listen?: boolean;
}

export async function createApp(opts: CreateAppOptions = {}): Promise<App> {
  const config = opts.config ?? loadConfig();
  const scrubber = new SecretScrubber(secretValues(config));
  const logger =
    opts.logger ??
    createLogger({ level: config.LOG_LEVEL, scrubber, pretty: config.NODE_ENV === 'development' });

  const dbh = openDatabase(config.DATABASE_URL);

  // Migrations: back up first if there is anything to apply to an existing database.
  if (config.MIGRATE_ON_START) {
    const pending = await pendingMigrations(dbh.db);
    if (pending.length > 0 && dbh.file !== ':memory:' && fs.statSync(dbh.file).size > 0) {
      const existing = await dbh.db.introspection.getTables();
      if (existing.some((t) => t.name === 'service_state')) {
        const file = await backupDatabase(dbh.raw, config.BACKUP_DIR, 'pre-migrate');
        logger.info({ file, pending }, 'backed up database before migrating');
      }
    }
    const report = await migrateToLatest(dbh.db);
    if (report.applied.length) logger.info({ applied: report.applied }, 'migrations applied');
  } else {
    const pending = await pendingMigrations(dbh.db);
    if (pending.length) throw new Error(`Pending migrations and MIGRATE_ON_START=false: ${pending.join(', ')}`);
  }

  const audit = new AuditLog(dbh.db, scrubber);
  const gate = new ExecutionGate(dbh.db, audit, logger, {
    remindersDuringPause: config.REMINDERS_DURING_PAUSE,
    startPausedAfterCrash: config.START_PAUSED_AFTER_CRASH,
    initialKilled: config.EMERGENCY_STOP_DEFAULT,
  });
  const watcher = new GateWatcher(gate, logger);

  const health = new HealthRegistry(gate, VERSION);
  health.register('database', databaseCheck(dbh.db));
  health.register('disk', diskCheck(path.dirname(path.resolve(dbh.file === ':memory:' ? '.' : dbh.file))));
  health.register('memory', memoryCheck());
  health.register('execution', executionModeCheck(gate));

  const server = buildHealthServer(health);
  let stopped = false;

  return {
    config,
    logger,
    scrubber,
    dbh,
    audit,
    gate,
    health,
    server,

    async start() {
      const boot = await gate.boot();
      watcher.start();
      await audit.record({
        actorType: 'system',
        action: 'service.start',
        outcome: 'success',
        details: { version: VERSION, mode: boot.mode, previousShutdownClean: boot.previousShutdownClean },
      });
      if (opts.listen !== false) {
        await server.listen({ host: config.HEALTH_HOST, port: config.HEALTH_PORT });
        logger.info({ host: config.HEALTH_HOST, port: config.HEALTH_PORT }, 'health server listening');
      }
      logger.info({ version: VERSION, mode: boot.mode }, 'ZAVIO Mini started');
    },

    async stop(reason = 'shutdown') {
      if (stopped) return;
      stopped = true;
      logger.info({ reason }, 'stopping');
      watcher.stop();
      await server.close().catch(() => undefined);
      await audit
        .record({ actorType: 'system', action: 'service.stop', outcome: 'success', details: { reason } })
        .catch(() => undefined);
      await gate.markCleanShutdown();
      await dbh.close();
    },
  };
}
