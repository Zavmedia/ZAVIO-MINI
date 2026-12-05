import { Bot, GrammyError, InlineKeyboard, InputFile, type Context } from 'grammy';
import type { Logger } from 'pino';
import type { CommandRouter } from '../../bot/router.js';
import { splitText, type OutgoingMessage } from '../../bot/types.js';
import type { NotifyChannel } from '../../notify/notifier.js';
import type { SecretScrubber } from '../../core/logger.js';

const MAX_LEN = 4000; // Telegram hard limit is 4096

export function toKeyboard(msg: OutgoingMessage): InlineKeyboard | undefined {
  if (!msg.buttons?.length) return undefined;
  const kb = new InlineKeyboard();
  msg.buttons.forEach((row, i) => {
    for (const b of row) kb.text(b.label, b.data);
    if (i < msg.buttons!.length - 1) kb.row();
  });
  return kb;
}


export interface TelegramOptions {
  token: string;
  ownerIds: string[];
  router: CommandRouter;
  logger: Logger;
  scrubber: SecretScrubber;
  /** Inject a pre-built bot (tests). */
  bot?: Bot;
}

/**
 * Telegram adapter: long polling (outbound only — no open ports).
 * Only private chats are served; groups are ignored by design.
 */
export class TelegramChannel implements NotifyChannel {
  readonly name = 'telegram' as const;
  readonly bot: Bot;
  private ready = false;
  private stopping = false;
  private lastError: string | undefined;

  constructor(private readonly o: TelegramOptions) {
    this.bot = o.bot ?? new Bot(o.token, { client: { timeoutSeconds: 60 } });
    this.install();
  }

  isReady(): boolean {
    return this.ready;
  }

  status(): { ready: boolean; lastError?: string } {
    return { ready: this.ready, ...(this.lastError ? { lastError: this.lastError } : {}) };
  }

  private install(): void {
    const { router, logger } = this.o;

    this.bot.on('message:text', async (ctx) => {
      if (ctx.chat.type !== 'private') return; // never act in groups
      const reply = await router.handleMessage({
        platform: 'telegram',
        userId: String(ctx.from.id),
        chatId: String(ctx.chat.id),
        text: ctx.message.text,
      });
      if (reply) await this.reply(ctx, reply);
    });

    // Voice notes (hold-to-talk) and audio files, private chats only.
    this.bot.on(['message:voice', 'message:audio'], async (ctx) => {
      if (ctx.chat.type !== 'private') return;
      const media = ctx.message.voice ?? ctx.message.audio!;
      const reply = await router.handleVoice({
        platform: 'telegram',
        userId: String(ctx.from.id),
        chatId: String(ctx.chat.id),
        ...(media.file_size ? { sizeBytes: media.file_size } : {}),
        download: async () => {
          await ctx.replyWithChatAction('typing').catch(() => undefined);
          const file = await ctx.getFile();
          if (!file.file_path) throw new Error('telegram returned no file path');
          // The URL contains the bot token: never log it.
          const res = await fetch(`https://api.telegram.org/file/bot${this.o.token}/${file.file_path}`, { signal: AbortSignal.timeout(30_000) });
          if (!res.ok) throw new Error(`telegram file download failed: HTTP ${res.status}`);
          return Buffer.from(await res.arrayBuffer());
        },
      });
      if (reply) await this.reply(ctx, reply);
    });

    this.bot.on('callback_query:data', async (ctx) => {
      const reply = await router.handleCallback({
        platform: 'telegram',
        userId: String(ctx.from.id),
        chatId: String(ctx.chat?.id ?? ctx.from.id),
        data: ctx.callbackQuery.data,
      });
      await ctx.answerCallbackQuery().catch(() => undefined);
      if (reply) {
        // Remove the buttons from the message that was tapped, then answer.
        await ctx.editMessageReplyMarkup({ reply_markup: undefined }).catch(() => undefined);
        await this.reply(ctx, reply);
      }
    });

    this.bot.catch((err) => {
      this.lastError = this.o.scrubber.scrub(err.error instanceof Error ? err.error.message : String(err.error));
      logger.error({ err: err.error, update: err.ctx.update.update_id }, 'telegram handler error');
    });
  }

  private async reply(ctx: Context, msg: OutgoingMessage): Promise<void> {
    const kb = toKeyboard(msg);
    const parts = splitText(msg.text, MAX_LEN);
    for (const [i, part] of parts.entries()) await ctx.reply(part, kb && i === parts.length - 1 ? { reply_markup: kb } : {});
    if (msg.voice) await ctx.replyWithVoice(new InputFile(msg.voice, 'zavio.ogg'));
  }

  async sendToOwner(msg: OutgoingMessage): Promise<void> {
    const kb = toKeyboard(msg);
    const errors: string[] = [];
    let ok = 0;
    for (const id of this.o.ownerIds) {
      try {
        const parts = splitText(msg.text, MAX_LEN);
        for (const [i, part] of parts.entries()) await this.bot.api.sendMessage(id, part, kb && i === parts.length - 1 ? { reply_markup: kb } : {});
        ok++;
      } catch (err) {
        errors.push(err instanceof Error ? err.message : String(err));
      }
    }
    if (ok === 0) throw new Error(`telegram send failed: ${this.o.scrubber.scrub(errors.join('; '))}`);
  }

  /** Start long polling with reconnect-on-failure. Resolves once connected (or after first failure). */
  async start(menu: Array<{ name: string; description: string }>): Promise<void> {
    this.stopping = false;
    const loop = async (attempt: number): Promise<void> => {
      try {
        await this.bot.init();
        await this.bot.api.setMyCommands(menu.map((c) => ({ command: c.name, description: c.description }))).catch(() => undefined);
        await this.bot.start({
          drop_pending_updates: false,
          allowed_updates: ['message', 'callback_query'],
          onStart: (info) => {
            this.ready = true;
            this.lastError = undefined;
            this.o.logger.info({ bot: info.username }, 'telegram connected (long polling)');
          },
        });
        this.ready = false; // bot.start resolves only when polling stops
        if (!this.stopping) setTimeout(() => void loop(0), 5000).unref();
      } catch (err) {
        this.ready = false;
        this.lastError = this.o.scrubber.scrub(err instanceof Error ? err.message : String(err));
        const fatal = err instanceof GrammyError && (err.error_code === 401 || err.error_code === 404);
        this.o.logger.error({ err: this.lastError, attempt, fatal }, 'telegram polling stopped');
        if (fatal) {
          this.o.logger.error('telegram token rejected — fix TELEGRAM_BOT_TOKEN; Discord control still works');
          return;
        }
        if (this.stopping) return;
        const delay = Math.min(5000 * 2 ** attempt, 300_000);
        setTimeout(() => void loop(attempt + 1), delay).unref();
      }
    };
    void loop(0);
  }

  async stop(): Promise<void> {
    this.stopping = true;
    this.ready = false;
    if (this.bot.isRunning()) await this.bot.stop();
  }
}
