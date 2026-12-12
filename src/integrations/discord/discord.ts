import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ChannelType,
  Client,
  Events,
  GatewayIntentBits,
  Partials,
  REST,
  Routes,
  SlashCommandBuilder,
  MessageFlags,
  type Interaction,
  type Message,
} from 'discord.js';
import type { Logger } from 'pino';
import type { CommandRouter } from '../../bot/router.js';
import { splitText, type OutgoingMessage } from '../../bot/types.js';
import type { NotifyChannel } from '../../notify/notifier.js';
import type { Authorizer } from '../../core/auth/authorizer.js';
import type { SecretScrubber } from '../../core/logger.js';

const MAX_LEN = 1900; // Discord hard limit is 2000

/** One payload per part of a long reply; buttons ride on the last part. */
const payloads = (msg: OutgoingMessage) => {
  const parts = splitText(msg.text, MAX_LEN);
  return parts.map((content, i) => {
    const last = i === parts.length - 1;
    return {
      content,
      components: last ? toComponents(msg) : [],
      ...(last && msg.voice ? { files: [{ attachment: msg.voice, name: 'zavio-reply.ogg' }] } : {}),
    };
  });
};

export function toComponents(msg: OutgoingMessage): ActionRowBuilder<ButtonBuilder>[] {
  return (msg.buttons ?? []).slice(0, 5).map((row) =>
    new ActionRowBuilder<ButtonBuilder>().addComponents(
      row.slice(0, 5).map((b) =>
        new ButtonBuilder()
          .setCustomId(b.data.slice(0, 100))
          .setLabel(b.label.slice(0, 80))
          .setStyle(b.style === 'danger' ? ButtonStyle.Danger : b.style === 'primary' ? ButtonStyle.Primary : ButtonStyle.Secondary),
      ),
    ),
  );
}

/** Commands that take free text get a single optional "text" option. */
const TAKES_TEXT = new Set(['remind', 'reminder', 'logs', 'kill', 'task', 'tasks', 'project', 'report']);
const NEEDS_TEXT = new Set(['remind', 'task', 'project']);

/** Which messages the bot reads: DMs, @mentions, and everything in the private control channel. Other server chatter is ignored. */
export function listensTo(m: { isDm: boolean; mentioned: boolean; channelId: string; controlChannelId?: string | undefined }): boolean {
  return m.isDm || m.mentioned || (!!m.controlChannelId && m.channelId === m.controlChannelId);
}

export function buildSlashCommands(menu: Array<{ name: string; description: string }>) {
  return menu.map((c) => {
    const b = new SlashCommandBuilder().setName(c.name).setDescription(c.description.slice(0, 100) || c.name);
    if (TAKES_TEXT.has(c.name)) {
      b.addStringOption((o) => o.setName('text').setDescription('Details, e.g. "tomorrow 10am call client"').setRequired(NEEDS_TEXT.has(c.name)));
    }
    return b.toJSON();
  });
}

export interface DiscordOptions {
  token: string;
  applicationId?: string;
  auth: Authorizer;
  ownerIds: string[];
  guildIds: string[];
  controlChannelId?: string;
  router: CommandRouter;
  logger: Logger;
  scrubber: SecretScrubber;
}

/**
 * Discord adapter: gateway websocket (outbound only). Responds to slash commands,
 * DMs, and messages that @mention the bot in allowed guilds/channels. Needs no
 * privileged intents.
 */
export class DiscordChannel implements NotifyChannel {
  readonly name = 'discord' as const;
  readonly client: Client;
  private ready = false;
  private lastError: string | undefined;

  constructor(private readonly o: DiscordOptions) {
    this.client = new Client({
      // Reading plain (un-mentioned) messages in the control channel needs the
      // privileged Message Content intent, so ask for it only when that channel is set.
      intents: [
        GatewayIntentBits.Guilds, GatewayIntentBits.GuildMessages, GatewayIntentBits.DirectMessages,
        ...(o.controlChannelId ? [GatewayIntentBits.MessageContent] : []),
      ],
      partials: [Partials.Channel],
    });
    this.install();
  }

  isReady(): boolean {
    return this.ready && this.client.isReady();
  }

  status(): { ready: boolean; lastError?: string } {
    return { ready: this.isReady(), ...(this.lastError ? { lastError: this.lastError } : {}) };
  }

  private install(): void {
    const { logger } = this.o;

    this.client.once(Events.ClientReady, (c) => {
      this.ready = true;
      logger.info({ bot: c.user.tag }, 'discord connected (gateway)');
    });
    this.client.on(Events.ShardDisconnect, () => (this.ready = false));
    this.client.on(Events.ShardResume, () => (this.ready = true));
    this.client.on(Events.ShardReady, () => (this.ready = true));
    this.client.on(Events.Error, (err) => {
      this.lastError = this.o.scrubber.scrub(err.message);
      logger.error({ err }, 'discord client error');
    });

    this.client.on(Events.InteractionCreate, (i) => void this.onInteraction(i).catch((err: unknown) => logger.error({ err }, 'discord interaction failed')));

    this.client.on(Events.MessageCreate, (m) => void this.onMessage(m).catch((err: unknown) => logger.error({ err }, 'discord message failed')));

  }

  private async onInteraction(i: Interaction): Promise<void> {
    const { router, auth } = this.o;
    if (!auth.isAllowedDiscordLocation(i.guildId, i.channelId ?? '')) {
      if (i.isRepliable()) await i.reply({ content: '⛔ Not available here.', flags: MessageFlags.Ephemeral });
      return;
    }
    if (i.isChatInputCommand()) {
      const extra = i.options.getString('text') ?? '';
      const reply = await router.handleMessage({
        platform: 'discord',
        userId: i.user.id,
        chatId: i.channelId,
        text: `/${i.commandName} ${extra}`.trim(),
      });
      if (!reply) {
        await i.reply({ content: '…', flags: MessageFlags.Ephemeral });
        return;
      }
      const [first, ...more] = payloads(reply);
      await i.reply(first!);
      for (const p of more) await i.followUp(p);
      return;
    }
    if (i.isButton()) {
      const reply = await router.handleCallback({ platform: 'discord', userId: i.user.id, chatId: i.channelId, data: i.customId });
      if (!reply) {
        await i.deferUpdate();
        return;
      }
      // Replace the buttons on the original message, then answer.
      await i.update({ components: [] }).catch(() => undefined);
      for (const p of payloads(reply)) await i.followUp(p);
    }
  }

  private async onMessage(m: Message): Promise<void> {
    if (m.author.bot) return;
    const isDm = m.channel.type === ChannelType.DM;
    const me = this.client.user;
    const mentioned = !!me && m.mentions.users.has(me.id);
    if (!listensTo({ isDm, mentioned, channelId: m.channelId, controlChannelId: this.o.controlChannelId })) return;
    if (!this.o.auth.isAllowedDiscordLocation(m.guildId, m.channelId)) return;
    const audio = m.attachments.find((a) => a.contentType?.startsWith('audio/'));
    if (audio) {
      const reply = await this.o.router.handleVoice({
        platform: 'discord',
        userId: m.author.id,
        chatId: m.channelId,
        sizeBytes: audio.size,
        download: async () => {
          if ('sendTyping' in m.channel) await m.channel.sendTyping().catch(() => undefined);
          const res = await fetch(audio.url, { signal: AbortSignal.timeout(30_000) });
          if (!res.ok) throw new Error(`discord attachment download failed: HTTP ${res.status}`);
          return Buffer.from(await res.arrayBuffer());
        },
      });
      if (reply) for (const p of payloads(reply)) await m.reply(p);
      return;
    }
    const content = me ? m.content.replace(new RegExp(`<@!?${me.id}>`, 'g'), '').trim() : m.content;
    const reply = await this.o.router.handleMessage({ platform: 'discord', userId: m.author.id, chatId: m.channelId, text: content });
    if (reply) for (const p of payloads(reply)) await m.reply(p);
  }

  async sendToOwner(msg: OutgoingMessage): Promise<void> {
    const all = payloads(msg);
    if (this.o.controlChannelId) {
      const ch = await this.client.channels.fetch(this.o.controlChannelId);
      if (ch?.isSendable()) {
        for (const p of all) await ch.send(p);
        return;
      }
    }
    let ok = 0;
    const errors: string[] = [];
    for (const id of this.o.ownerIds) {
      try {
        const user = await this.client.users.fetch(id);
        for (const p of all) await user.send(p);
        ok++;
      } catch (err) {
        errors.push(err instanceof Error ? err.message : String(err));
      }
    }
    if (ok === 0) throw new Error(`discord send failed: ${this.o.scrubber.scrub(errors.join('; '))}`);
  }

  private stopping = false;

  /** Log in with retry/backoff. Never throws: a Discord outage must not stop the service. */
  async start(menu: Array<{ name: string; description: string }>): Promise<void> {
    this.stopping = false;
    const attempt = async (n: number): Promise<void> => {
      try {
        await this.client.login(this.o.token);
        await this.registerCommands(menu).catch((err: unknown) =>
          this.o.logger.error({ err }, 'discord slash command registration failed (DMs and mentions still work)'),
        );
      } catch (err) {
        this.ready = false;
        this.lastError = this.o.scrubber.scrub(err instanceof Error ? err.message : String(err));
        const code = (err as { code?: string }).code;
        const fatal = code === 'TokenInvalid' || code === 'DisallowedIntents';
        this.o.logger.error({ err: this.lastError, attempt: n, fatal }, 'discord login failed — Telegram control still works');
        if (fatal || this.stopping) return;
        setTimeout(() => void attempt(n + 1), Math.min(5000 * 2 ** n, 300_000)).unref();
      }
    };
    void attempt(0);
  }

  private async registerCommands(menu: Array<{ name: string; description: string }>): Promise<void> {
    const appId = this.o.applicationId ?? this.client.application?.id;
    if (!appId) return;
    const rest = new REST().setToken(this.o.token);
    const body = buildSlashCommands(menu);
    if (this.o.guildIds.length) {
      for (const g of this.o.guildIds) await rest.put(Routes.applicationGuildCommands(appId, g), { body });
    } else {
      await rest.put(Routes.applicationCommands(appId), { body });
    }
    this.o.logger.info({ count: body.length, scope: this.o.guildIds.length ? 'guild' : 'global' }, 'discord slash commands registered');
  }

  async stop(): Promise<void> {
    this.stopping = true;
    this.ready = false;
    await this.client.destroy();
  }
}
