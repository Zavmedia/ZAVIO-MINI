import { createApp } from './app.js';
import { ConfigError } from './core/config/index.js';

/**
 * Process entry point. systemd restarts the process on failure; the execution
 * gate (persisted in SQLite) decides whether work may run after a restart.
 */
async function main(): Promise<void> {
  let app: Awaited<ReturnType<typeof createApp>>;
  try {
    app = await createApp();
  } catch (err) {
    if (err instanceof ConfigError) {
      // Names the variables, never their values.
      console.error(err.message);
      process.exit(78); // EX_CONFIG: systemd's RestartPreventExitStatus stops a restart loop
    }
    throw err;
  }

  const shutdown = (signal: string) => {
    app
      .stop(signal)
      .then(() => process.exit(0))
      .catch((err: unknown) => {
        app.logger.error({ err }, 'error during shutdown');
        process.exit(1);
      });
    // Hard deadline so a hung dependency can't block systemd forever.
    setTimeout(() => process.exit(1), 10_000).unref();
  };
  process.once('SIGTERM', () => shutdown('SIGTERM'));
  process.once('SIGINT', () => shutdown('SIGINT'));

  process.on('unhandledRejection', (reason) => {
    app.logger.error({ err: reason }, 'unhandled promise rejection');
  });
  process.on('uncaughtException', (err) => {
    // State may be corrupt: log and exit WITHOUT marking a clean shutdown,
    // so the next boot enters safe (paused) mode.
    app.logger.fatal({ err }, 'uncaught exception — exiting');
    process.exit(1);
  });

  await app.start();
}

main().catch((err: unknown) => {
  console.error('Fatal startup error:', err instanceof Error ? err.message : err);
  process.exit(1);
});
