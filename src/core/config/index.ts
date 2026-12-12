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

const isLoopback = (h: string) => h === '127.0.0.1' || h === '::1' || h === 'localhost';
/** Tailscale hands out addresses from the CGNAT block 100.64.0.0/10 (100.64.x.x - 100.127.x.x). */
export const isTailscaleIp = (h: string) => {
  const m = h.match(/^100\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  return !!m && Number(m[1]) >= 64 && Number(m[1]) <= 127 && Number(m[2]) <= 255 && Number(m[3]) <= 255;
};

/** Comma-separated words ("a, b") → string[]. */
const list = z
  .string()
  .optional()
  .transform((v) => (v ?? '').split(',').map((s) => s.trim()).filter((s) => s.length > 0));

function isSafeStatsUrl(u: string): boolean {
  try {
    const url = new URL(u);
    return url.protocol === 'https:' || (url.protocol === 'http:' && isLoopback(url.hostname.replace(/^\[|\]$/g, '')));
  } catch {
    return false;
  }
}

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
    // Web / phone app (PWA). Loopback by default; reach it from a phone through Tailscale
    // (`tailscale serve`), or bind to this machine's Tailscale 100.x address. Never a public port.
    WEB_ENABLED: bool(true),
    WEB_HOST: z.string().default('127.0.0.1'),
    WEB_PORT: z.coerce.number().int().min(0).max(65535).default(8788),
    /** Address shown with /pair codes, e.g. https://zavio.your-tailnet.ts.net */
    WEB_PUBLIC_URL: z.string().optional(),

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

    // Stats reports (docs/STATS.md). Each source is on when its settings are filled in.
    STATS_COLLECT_TIME: hhmm.transform((v) => v ?? '07:30'),
    YOUTUBE_CLIENT_ID: optionalSecret,
    YOUTUBE_CLIENT_SECRET: optionalSecret,
    YOUTUBE_REFRESH_TOKEN: optionalSecret,
    GOOGLE_PLAY_SERVICE_ACCOUNT_FILE: optionalSecret,
    GOOGLE_PLAY_BUCKET: optionalSecret,
    GOOGLE_PLAY_PACKAGES: list,
    APPSTORE_ISSUER_ID: optionalSecret,
    APPSTORE_KEY_ID: optionalSecret,
    APPSTORE_PRIVATE_KEY_FILE: optionalSecret,
    APPSTORE_VENDOR_NUMBER: optionalSecret,
    APPSTORE_APP_IDS: list.refine((ids) => ids.every((id) => /^\d{5,15}$/.test(id)), { message: 'must be numeric Apple app IDs' }),
    APPSTORE_COUNTRY: z.string().regex(/^[a-z]{2}$/i).default('in'),
    /** Name=https://url pairs, comma-separated: "Bluemantle=https://bluemantle.app/stats.json" */
    CUSTOM_STATS: z
      .string()
      .optional()
      .transform((v, ctx) => {
        const out: Array<{ name: string; url: string }> = [];
        for (const part of (v ?? '').split(',').map((s) => s.trim()).filter(Boolean)) {
          const i = part.indexOf('=');
          const name = i > 0 ? part.slice(0, i).trim() : '';
          const url = i > 0 ? part.slice(i + 1).trim() : '';
          if (!/^[\w .&-]{1,40}$/.test(name) || !isSafeStatsUrl(url)) {
            ctx.addIssue({ code: 'custom', message: 'each entry must be Name=https://… (http only for localhost)' });
            continue;
          }
          out.push({ name, url });
        }
        return out;
      }),
    CUSTOM_STATS_TOKEN: optionalSecret,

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
    if (!isLoopback(env.WEB_HOST) && !isTailscaleIp(env.WEB_HOST)) {
      ctx.addIssue({
        code: 'custom',
        path: ['WEB_HOST'],
        message: 'web app must bind to localhost or a Tailscale 100.64.0.0/10 address (never a public interface)',
      });
    }
    if (env.HEALTH_HOST !== '127.0.0.1' && env.HEALTH_HOST !== '::1' && env.HEALTH_HOST !== 'localhost') {
      ctx.addIssue({
        code: 'custom',
        path: ['HEALTH_HOST'],
        message: 'health server must bind to localhost',
      });
    }
    // A half-configured stats source is a mistake, not "off": say which setting is missing.
    const groups: Array<[string, Array<keyof typeof env>]> = [
      ['YouTube', ['YOUTUBE_CLIENT_ID', 'YOUTUBE_CLIENT_SECRET', 'YOUTUBE_REFRESH_TOKEN']],
      ['Google Play', ['GOOGLE_PLAY_SERVICE_ACCOUNT_FILE', 'GOOGLE_PLAY_BUCKET', 'GOOGLE_PLAY_PACKAGES']],
      ['App Store', ['APPSTORE_ISSUER_ID', 'APPSTORE_KEY_ID', 'APPSTORE_PRIVATE_KEY_FILE', 'APPSTORE_VENDOR_NUMBER']],
    ];
    const isSet = (v: unknown) => (Array.isArray(v) ? v.length > 0 : v !== undefined);
    for (const [name, keys] of groups) {
      const set = keys.filter((k) => isSet(env[k]));
      if (set.length > 0 && set.length < keys.length) {
        for (const k of keys.filter((k) => !isSet(env[k]))) {
          ctx.addIssue({ code: 'custom', path: [k], message: `required for ${name} stats (or clear the other ${name} settings)` });
        }
      }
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
  return [
    cfg.GEMINI_API_KEY, cfg.TELEGRAM_BOT_TOKEN, cfg.DISCORD_BOT_TOKEN,
    cfg.YOUTUBE_CLIENT_SECRET, cfg.YOUTUBE_REFRESH_TOKEN, cfg.CUSTOM_STATS_TOKEN,
    // A custom stats URL may carry a key in its query string.
    ...cfg.CUSTOM_STATS.map((c) => c.url).filter((u) => u.includes('?')),
  ].filter(
    (v): v is string => typeof v === 'string' && v.length >= 8,
  );
}
