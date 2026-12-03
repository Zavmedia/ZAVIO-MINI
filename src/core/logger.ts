import pino, { type Logger, type DestinationStream } from 'pino';

/** Token shapes we never want in logs or chat, even if they arrive from an unexpected place. */
const SECRET_PATTERNS: RegExp[] = [
  /\b\d{6,12}:[A-Za-z0-9_-]{30,}\b/g, // Telegram bot token
  /\bAIza[0-9A-Za-z_-]{30,}\b/g, // Google API key
  /\b[MNO][A-Za-z\d_-]{23,27}\.[A-Za-z\d_-]{6}\.[A-Za-z\d_-]{27,}\b/g, // Discord bot token
  /\bgh[pousr]_[A-Za-z0-9]{30,}\b/g, // GitHub tokens
  /\bgithub_pat_[A-Za-z0-9_]{40,}\b/g, // GitHub fine-grained PAT
  /\bAGE-SECRET-KEY-1[0-9A-Z]{50,}\b/g, // age private key
];

const REDACTED = '[REDACTED]';

export class SecretScrubber {
  private readonly literals: string[];

  constructor(knownSecrets: string[] = []) {
    // Longest first so a secret that contains another is fully replaced.
    this.literals = [...new Set(knownSecrets.filter((s) => s.length >= 8))].sort(
      (a, b) => b.length - a.length,
    );
  }

  scrub(text: string): string {
    let out = text;
    for (const lit of this.literals) out = out.split(lit).join(REDACTED);
    for (const re of SECRET_PATTERNS) out = out.replace(re, REDACTED);
    return out;
  }

  /** Deep-scrub any JSON-like value. */
  scrubValue<T>(value: T, depth = 0): T {
    if (depth > 8) return value;
    if (typeof value === 'string') return this.scrub(value) as T;
    if (Array.isArray(value)) return value.map((v) => this.scrubValue(v, depth + 1)) as T;
    if (value && typeof value === 'object') {
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(value)) out[k] = this.scrubValue(v, depth + 1);
      return out as T;
    }
    return value;
  }
}

/** Field paths whose values are always removed, whatever they contain. */
export const REDACT_PATHS = [
  'token',
  'apiKey',
  'password',
  'secret',
  'authorization',
  '*.token',
  '*.apiKey',
  '*.password',
  '*.secret',
  '*.authorization',
  'headers.authorization',
  'req.headers.authorization',
  'config.GEMINI_API_KEY',
  'config.TELEGRAM_BOT_TOKEN',
  'config.DISCORD_BOT_TOKEN',
];

export interface LoggerOptions {
  level: string;
  scrubber: SecretScrubber;
  pretty?: boolean;
  destination?: DestinationStream;
}

export function createLogger(opts: LoggerOptions): Logger {
  const { scrubber } = opts;
  return pino(
    {
      level: opts.level,
      base: { app: 'zavio-mini' },
      timestamp: pino.stdTimeFunctions.isoTime,
      redact: { paths: REDACT_PATHS, censor: REDACTED },
      formatters: {
        log: (obj) => scrubber.scrubValue(obj),
      },
      hooks: {
        // Scrub the message string itself (and interpolation args).
        logMethod(args, method) {
          const scrubbed = args.map((a) => (typeof a === 'string' ? scrubber.scrub(a) : a));
          return method.apply(this, scrubbed as Parameters<typeof method>);
        },
      },
      serializers: {
        err: (err: unknown) => {
          const s = pino.stdSerializers.err(err as Error);
          return scrubber.scrubValue(s);
        },
      },
      ...(opts.pretty && !opts.destination
        ? { transport: { target: 'pino-pretty', options: { colorize: true } } }
        : {}),
    },
    opts.destination,
  );
}
