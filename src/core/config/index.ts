import { z } from 'zod';
import { IANAZone } from 'luxon';

/** Comma-separated list of numeric platform IDs ("123, 456") → string[]. */
const idList = z
  .string()
  .optional()
  .transform((v) =>
    (v ?? '')
      .split(',')
      .map((s) => s.trim())
      .filter((s) => s.length > 0),
  )
  .refine((ids) => ids.every((id) => /^\d{5,25}$/.test(id)), {
    message: 'must be a comma-separated list of numeric IDs',
  });

const bool = (def: boolean) =>
  z
    .enum(['true', 'false', '1', '0', 'yes', 'no'])
    .optional()
    .transform((v) => (v === undefined ? def : ['true', '1', 'yes'].includes(v)));

const optionalSecret = z
  .string()
  .optional()
  .transform((v) => (v && v.trim().length > 0 ? v.trim() : undefined));

const hhmm = z
  .string()
  .optional()
  .transform((v) => (v && v.trim() ? v.trim() : undefined))
  .refine((v) => v === undefined || /^([01]\d|2[0-3]):[0-5]\d$/.test(v), {
    message: 'must be HH:MM (24h)',
  });

export const envSchema = z
  .object({
    NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
    APP_TIMEZONE: z
      .string()
      .default('Asia/Kolkata')
      .refine((tz) => IANAZone.isValidZone(tz), { message: 'must be a valid IANA timezone' }),
    DATABASE_URL: z.string().min(1).default('./data/zavio-mini.db'),
    BACKUP_DIR: z.string().min(1).default('./backups'),
    MIGRATE_ON_START: bool(true),

    HEALTH_HOST: z.string().default('127.0.0.1'),
    HEALTH_PORT: z.coerce.number().int().min(0).max(65535).default(8787),

    GEMINI_API_KEY: optionalSecret,
    GEMINI_MODEL: z.string().default('gemini-3.5-flash'),

    TELEGRAM_BOT_TOKEN: optionalSecret,
    TELEGRAM_ALLOWED_USER_IDS: idList,

    DISCORD_BOT_TOKEN: optionalSecret,
    DISCORD_APPLICATION_ID: z.string().optional(),
    DISCORD_ALLOWED_USER_IDS: idList,
    DISCORD_ALLOWED_GUILD_IDS: idList,
    DISCORD_ALLOWED_CHANNEL_IDS: idList,
    DISCORD_CONTROL_CHANNEL_ID: z.string().optional(),

    APPROVAL_REQUIRED_FOR_EXTERNAL_ACTIONS: bool(true),
    AUTOMATION_ENABLED: bool(true),
    EMERGENCY_STOP_DEFAULT: bool(false),
    REMINDERS_DURING_PAUSE: bool(true),
    START_PAUSED_AFTER_CRASH: bool(true),

    QUIET_HOURS_START: hhmm,
    QUIET_HOURS_END: hhmm,

    // Voice (all local; unset model = that direction is off)
    FFMPEG_BIN: z.string().default('ffmpeg'),
    WHISPER_BIN: z.string().default('whisper-cli'),
    WHISPER_MODEL: optionalSecret,
    WHISPER_THREADS: z.coerce.number().int().min(1).max(32).default(4),
    VOICE_TRANSLATE_TO_ENGLISH: bool(true),
    VOICE_MAX_SECONDS: z.coerce.number().int().min(5).max(600).default(120),
    PIPER_BIN: z.string().default('piper'),
    PIPER_MODEL: optionalSecret,
    VOICE_REPLIES: bool(true),

    NOTIFY_PRIMARY: z.enum(['telegram', 'discord']).default('telegram'),
    WORKER_POLL_MS: z.coerce.number().int().min(250).max(60000).default(2000),
    MAX_CONCURRENT_JOBS: z.coerce.number().int().min(1).max(16).default(2),
    AI_DAILY_BUDGET: z.coerce.number().int().min(0).optional(),
    LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
  })
  .superRefine((env, ctx) => {
    // Fail safe: a bot without an allowlist would answer anyone.
    if (env.TELEGRAM_BOT_TOKEN && env.TELEGRAM_ALLOWED_USER_IDS.length === 0) {
      ctx.addIssue({
        code: 'custom',
        path: ['TELEGRAM_ALLOWED_USER_IDS'],
        message: 'required when TELEGRAM_BOT_TOKEN is set',
      });
    }
    if (env.DISCORD_BOT_TOKEN && env.DISCORD_ALLOWED_USER_IDS.length === 0) {
      ctx.addIssue({
        code: 'custom',
        path: ['DISCORD_ALLOWED_USER_IDS'],
        message: 'required when DISCORD_BOT_TOKEN is set',
      });
    }
    if (env.HEALTH_HOST !== '127.0.0.1' && env.HEALTH_HOST !== '::1' && env.HEALTH_HOST !== 'localhost') {
      ctx.addIssue({
        code: 'custom',
        path: ['HEALTH_HOST'],
        message: 'health server must bind to localhost',
      });
    }
    if ((env.QUIET_HOURS_START === undefined) !== (env.QUIET_HOURS_END === undefined)) {
      ctx.addIssue({
        code: 'custom',
        path: ['QUIET_HOURS_END'],
        message: 'set both QUIET_HOURS_START and QUIET_HOURS_END, or neither',
      });
    }
  });

export type AppConfig = z.infer<typeof envSchema>;

export class ConfigError extends Error {
  constructor(public readonly issues: string[]) {
    super(`Invalid configuration:\n  - ${issues.join('\n  - ')}`);
    this.name = 'ConfigError';
  }
}

/**
 * Parse and validate configuration. Error messages name the variable and the
 * problem but never echo the value, so secrets cannot leak through a bad config.
 */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const result = envSchema.safeParse(env);
  if (!result.success) {
    throw new ConfigError(
      result.error.issues.map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`),
    );
  }
  return result.data;
}

/** Every configured secret value, used by the log/message scrubber. */
export function secretValues(cfg: AppConfig): string[] {
  return [cfg.GEMINI_API_KEY, cfg.TELEGRAM_BOT_TOKEN, cfg.DISCORD_BOT_TOKEN].filter(
    (v): v is string => typeof v === 'string' && v.length >= 8,
  );
}
