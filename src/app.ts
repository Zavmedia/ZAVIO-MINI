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
import { HealthRegistry, databaseCheck, diskCheck, memoryCheck, executionModeCheck } from './observability/health.js';
import { buildHealthServer } from './api/server.js';
import { buildWebServer } from './web/server.js';
import { DeviceService } from './web/devices.js';
import { systemClock, type Clock } from './core/time.js';
import { Authorizer } from './core/auth/authorizer.js';
import { Notifier } from './notify/notifier.js';
import { JobQueue } from './scheduler/worker.js';
import { ReminderService, REMINDER_JOB } from './reminders/service.js';
import { CommandRouter } from './bot/router.js';
import { TaskService, TASK_DUE_JOB } from './tasks/service.js';
import { ReportService, REPORT_JOB } from './tasks/reports.js';
import { LocalVoiceEngine, type VoiceEngine } from './voice/voice.js';
import { StatsService, STATS_JOB } from './stats/service.js';
import { youtubeConnector, playConnector, appStoreConnector, customConnector, type Connector, type Fetch } from './stats/sources.js';
import { TelegramChannel } from './integrations/telegram/telegram.js';
import { DiscordChannel } from './integrations/discord/discord.js';

export const VERSION = readVersion();

function readVersion(): string {
  try {
    const pkgPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'package.json');
    return (JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as { version: string }).version;
  } catch {
    return '0.0.0';
  }
}

/** Exit code that asks the service manager to start us again (systemd: Restart=on-failure). */
export const RESTART_EXIT_CODE = 75;

export interface App {
  config: AppConfig;
  logger: Logger;
  scrubber: SecretScrubber;
  dbh: DbHandle;
  audit: AuditLog;
  gate: ExecutionGate;
  health: HealthRegistry;
  server: FastifyInstance;
  queue: JobQueue;
  notifier: Notifier;
  reminders: ReminderService;
  tasks: TaskService;
  reports: ReportService;
  stats: StatsService;
  router: CommandRouter;
  devices: DeviceService;
  /** Web / phone app server (absent when WEB_ENABLED=false). */
  web?: FastifyInstance;
  telegram?: TelegramChannel;
  discord?: DiscordChannel;
  start(): Promise<void>;
  stop(reason?: string): Promise<void>;
}

export interface CreateAppOptions {
  config?: AppConfig;
  logger?: Logger;
  clock?: Clock;
  /** Skip binding the HTTP port (tests). */
  listen?: boolean;
  /** Skip connecting to Telegram/Discord even if tokens are set (tests). */
  connectBots?: boolean;
  /** Skip the background worker timer (tests drive queue.tick()). */
  startWorker?: boolean;
  onRestart?: () => void;
  /** Replace the local speech engine (tests). */
  voice?: VoiceEngine;
  /** Replace HTTP for stats sources (tests). */
  fetch?: Fetch;
}

export async function createApp(opts: CreateAppOptions = {}): Promise<App> {
  const config = opts.config ?? loadConfig();
  const clock = opts.clock ?? systemClock;
  const scrubber = new SecretScrubber(secretValues(config));
  const logger = opts.logger ?? createLogger({ level: config.LOG_LEVEL, scrubber, pretty: config.NODE_ENV === 'development' });

  const dbh = openDatabase(config.DATABASE_URL);

  // Migrations: back up first if there is anything to apply to an existing database.
  if (config.MIGRATE_ON_START) {
    const pending = await pendingMigrations(dbh.db);
    if (pending.length > 0 && dbh.file !== ':memory:') {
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

  const auth = new Authorizer(config);
  const notifier = new Notifier(logger, config.NOTIFY_PRIMARY);
  const queue = new JobQueue(dbh.db, gate, clock, logger, audit, {
    pollMs: config.WORKER_POLL_MS,
    maxConcurrent: config.MAX_CONCURRENT_JOBS,
  });
  const quietHours =
    config.QUIET_HOURS_START && config.QUIET_HOURS_END ? { start: config.QUIET_HOURS_START, end: config.QUIET_HOURS_END } : undefined;
  const reminders = new ReminderService(dbh.db, queue, notifier, clock, audit, logger, {
    timezone: config.APP_TIMEZONE,
    ...(quietHours ? { quietHours } : {}),
  });
  queue.register(REMINDER_JOB, reminders.jobHandler());
  const tasks = new TaskService(dbh.db, queue, notifier, clock, audit, logger, {
    timezone: config.APP_TIMEZONE,
    ...(quietHours ? { quietHours } : {}),
  });
  queue.register(TASK_DUE_JOB, tasks.dueJobHandler());
  const reports = new ReportService(dbh.db, tasks, reminders, queue, notifier, clock, config.APP_TIMEZONE, quietHours);
  queue.register(REPORT_JOB, reports.jobHandler());
  const stats = new StatsService(dbh.db, queue, notifier, gate, clock, logger, {
    timezone: config.APP_TIMEZONE,
    collectTime: config.STATS_COLLECT_TIME,
    connectors: statsConnectors(config),
    ...(opts.fetch ? { fetch: opts.fetch } : {}),
  });
  queue.register(STATS_JOB, stats.jobHandler());
  reports.addSection((type) => stats.reportSection(type));

  const health = new HealthRegistry(gate, VERSION);
  health.register('database', databaseCheck(dbh.db));
  health.register('disk', diskCheck(path.dirname(path.resolve(dbh.file === ':memory:' ? '.' : dbh.file))));
  health.register('memory', memoryCheck());
  health.register('execution', executionModeCheck(gate));
  health.register('scheduler', () => {
    const hb = queue.heartbeat();
    if (opts.startWorker === false) return { status: 'disabled', detail: 'worker not started' };
    const age = hb.lastTickAt ? clock.now().getTime() - new Date(hb.lastTickAt).getTime() : Infinity;
    return { status: age < hb.pollMs * 5 + 5000 ? 'ok' : 'down', data: { lastTickAt: hb.lastTickAt, running: hb.running } };
  });
  health.register('stats', () => {
    if (!stats.enabled) return { status: 'disabled', detail: 'no stats sources configured' };
    const bad = stats.lastRun?.results.filter((r) => !r.ok) ?? [];
    return bad.length ? { status: 'degraded', detail: bad.map((r) => r.error).join('; ') } : { status: 'ok', detail: stats.sources.join(', ') };
  });
  health.register('ai', () => ({ status: 'disabled', detail: 'optional; core engine does not need it (Milestone 9)' }));

  const voice =
    opts.voice ??
    new LocalVoiceEngine({
      ffmpegBin: config.FFMPEG_BIN,
      whisperBin: config.WHISPER_BIN,
      ...(config.WHISPER_MODEL ? { whisperModel: config.WHISPER_MODEL } : {}),
      translate: config.VOICE_TRANSLATE_TO_ENGLISH,
      maxSeconds: config.VOICE_MAX_SECONDS,
      threads: config.WHISPER_THREADS,
      piperBin: config.PIPER_BIN,
      ...(config.PIPER_MODEL ? { piperModel: config.PIPER_MODEL } : {}),
    });
  health.register('voice', () =>
    voice.canListen
      ? { status: 'ok', detail: `listening${voice.canSpeak && config.VOICE_REPLIES ? ' + spoken replies' : ''} (local, no cloud)` }
      : { status: 'disabled', detail: 'WHISPER_MODEL not set — voice notes get a "please type it" reply' },
  );

  let app: App;
  const requestRestart = () => {
    if (opts.onRestart) return opts.onRestart();
    void app.stop('restart requested').finally(() => process.exit(RESTART_EXIT_CODE));
  };

  const devices = new DeviceService(dbh.db, auth, audit, clock);
  const webUrl = config.WEB_PUBLIC_URL ?? `http://${config.WEB_HOST === '::1' ? '[::1]' : config.WEB_HOST}:${config.WEB_PORT}`;
  const router = new CommandRouter({
    auth, audit, gate, health, queue, notifier, reminders, tasks, reports, stats, clock, logger,
    timezone: config.APP_TIMEZONE,
    version: VERSION,
    voice,
    voiceReplies: config.VOICE_REPLIES,
    requestRestart,
    ...(config.WEB_ENABLED ? { devices, webUrl } : {}),
  });

  let telegram: TelegramChannel | undefined;
  let discord: DiscordChannel | undefined;
  if (opts.connectBots !== false && config.TELEGRAM_BOT_TOKEN) {
    telegram = new TelegramChannel({ token: config.TELEGRAM_BOT_TOKEN, ownerIds: config.TELEGRAM_ALLOWED_USER_IDS, router, logger, scrubber });
    notifier.register(telegram);
    const t = telegram;
    health.register('telegram', () => {
      const s = t.status();
      return { status: s.ready ? 'ok' : 'down', ...(s.lastError ? { detail: s.lastError } : {}) };
    });
  } else {
    health.register('telegram', () => ({ status: 'disabled', detail: 'TELEGRAM_BOT_TOKEN not set' }));
  }
  if (opts.connectBots !== false && config.DISCORD_BOT_TOKEN) {
    discord = new DiscordChannel({
      token: config.DISCORD_BOT_TOKEN,
      ...(config.DISCORD_APPLICATION_ID ? { applicationId: config.DISCORD_APPLICATION_ID } : {}),
      ...(config.DISCORD_CONTROL_CHANNEL_ID ? { controlChannelId: config.DISCORD_CONTROL_CHANNEL_ID } : {}),
      auth,
      ownerIds: config.DISCORD_ALLOWED_USER_IDS,
      guildIds: config.DISCORD_ALLOWED_GUILD_IDS,
      router, logger, scrubber,
    });
    notifier.register(discord);
    const dch = discord;
    health.register('discord', () => {
      const s = dch.status();
      return { status: s.ready ? 'ok' : 'down', ...(s.lastError ? { detail: s.lastError } : {}) };
    });
  } else {
    health.register('discord', () => ({ status: 'disabled', detail: 'DISCORD_BOT_TOKEN not set' }));
  }

  const server = buildHealthServer(health);
  const web = config.WEB_ENABLED
    ? buildWebServer({ router, devices, gate, health, tasks, reminders, stats, clock, logger, version: VERSION, ...(voice ? { voice } : {}) })
    : undefined;
  health.register('web', () => (web ? { status: 'ok', detail: webUrl } : { status: 'disabled', detail: 'WEB_ENABLED=false' }));
  let stopped = false;

  app = {
    config, logger, scrubber, dbh, audit, gate, health, server, queue, notifier, reminders, tasks, reports, stats, router, devices,
    ...(web ? { web } : {}),
    ...(telegram ? { telegram } : {}),
    ...(discord ? { discord } : {}),

    async start() {
      const boot = await gate.boot();
      watcher.start();
      await auth.syncToDatabase(dbh.db, config.APP_TIMEZONE);
      await devices.init();
      await reports.ensureScheduled();
      await stats.ensureScheduled();
      await audit.record({
        actorType: 'system',
        action: 'service.start',
        outcome: 'success',
        details: { version: VERSION, mode: boot.mode, previousShutdownClean: boot.previousShutdownClean },
      });
      if (opts.listen !== false) {
        await server.listen({ host: config.HEALTH_HOST, port: config.HEALTH_PORT });
        logger.info({ host: config.HEALTH_HOST, port: config.HEALTH_PORT }, 'health server listening');
        if (web) {
          await web.listen({ host: config.WEB_HOST, port: config.WEB_PORT });
          logger.info({ url: webUrl }, 'web app listening');
        }
      }
      if (opts.startWorker !== false) queue.start();

      const menu = router.menu();
      await Promise.all([telegram?.start(menu), discord?.start(menu)]);
      if (!telegram && !discord) logger.warn('no bot tokens configured — only the local health server is available');

      logger.info({ version: VERSION, mode: boot.mode }, 'ZAVIO Mini started');

      // Tell the owner we're up — and loudly if we came back from a crash.
      if (telegram || discord) {
        const note = !boot.previousShutdownClean
          ? `⚠️ ZAVIO Mini restarted after an unexpected stop. Mode: ${boot.mode.toUpperCase()}${boot.mode === 'paused' ? ' (safe mode) — send /resume when ready' : boot.mode === 'killed' ? ' — send /recover when ready' : ''}.`
          : `🟢 ZAVIO Mini v${VERSION} online. Mode: ${boot.mode}.`;
        setTimeout(() => {
          notifier.send({ text: note }).catch((err: unknown) => logger.warn({ err }, 'startup notice not delivered'));
        }, 4000).unref();
      }
    },

    async stop(reason = 'shutdown') {
      if (stopped) return;
      stopped = true;
      logger.info({ reason }, 'stopping');
      queue.stop();
      // Let in-flight jobs finish (bounded) before the DB closes; unfinished ones are reclaimed on next boot.
      await Promise.race([queue.drain(), new Promise((r) => setTimeout(r, 5000).unref())]);
      watcher.stop();
      await Promise.allSettled([telegram?.stop(), discord?.stop()]);
      await server.close().catch(() => undefined);
      await web?.close().catch(() => undefined);
      await audit.record({ actorType: 'system', action: 'service.stop', outcome: 'success', details: { reason } }).catch(() => undefined);
      await gate.markCleanShutdown();
      await dbh.close();
    },
  };
  return app;
}

/** The stats sources whose settings are filled in (config validation already rejects half-filled ones). */
function statsConnectors(c: AppConfig): Connector[] {
  const out: Connector[] = [];
  if (c.YOUTUBE_CLIENT_ID && c.YOUTUBE_CLIENT_SECRET && c.YOUTUBE_REFRESH_TOKEN) {
    out.push(youtubeConnector({ clientId: c.YOUTUBE_CLIENT_ID, clientSecret: c.YOUTUBE_CLIENT_SECRET, refreshToken: c.YOUTUBE_REFRESH_TOKEN }));
  }
  if (c.GOOGLE_PLAY_SERVICE_ACCOUNT_FILE && c.GOOGLE_PLAY_BUCKET && c.GOOGLE_PLAY_PACKAGES.length) {
    out.push(playConnector({ serviceAccountFile: c.GOOGLE_PLAY_SERVICE_ACCOUNT_FILE, bucket: c.GOOGLE_PLAY_BUCKET, packages: c.GOOGLE_PLAY_PACKAGES }));
  }
  if (c.APPSTORE_ISSUER_ID && c.APPSTORE_KEY_ID && c.APPSTORE_PRIVATE_KEY_FILE && c.APPSTORE_VENDOR_NUMBER) {
    out.push(appStoreConnector({
      issuerId: c.APPSTORE_ISSUER_ID, keyId: c.APPSTORE_KEY_ID, privateKeyFile: c.APPSTORE_PRIVATE_KEY_FILE,
      vendorNumber: c.APPSTORE_VENDOR_NUMBER, appIds: c.APPSTORE_APP_IDS, country: c.APPSTORE_COUNTRY.toLowerCase(),
    }));
  }
  if (c.CUSTOM_STATS.length) out.push(customConnector(c.CUSTOM_STATS, c.CUSTOM_STATS_TOKEN));
  return out;
}
