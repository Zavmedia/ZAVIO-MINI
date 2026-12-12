import type { Logger } from 'pino';
import type { OutgoingMessage, ChatPlatform as Platform } from '../bot/types.js';

export interface NotifyChannel {
  readonly name: Platform;
  /** Connected and able to send right now. */
  isReady(): boolean;
  /** Deliver to the owner (all allowlisted owner identities on this platform). */
  sendToOwner(msg: OutgoingMessage): Promise<void>;
}

export type ChannelPreference = 'auto' | 'telegram' | 'discord' | 'both';

export class NoChannelAvailableError extends Error {
  constructor(public readonly errors: Record<string, string>) {
    super(`No notification channel could deliver: ${JSON.stringify(errors)}`);
    this.name = 'NoChannelAvailableError';
  }
}

/**
 * Sends owner notifications with automatic fallback: if the preferred platform is
 * down, the other one is tried. Pure plumbing — no AI involved.
 */
export class Notifier {
  private readonly channels = new Map<Platform, NotifyChannel>();

  constructor(
    private readonly logger: Logger,
    private readonly primary: Platform = 'telegram',
  ) {}

  register(channel: NotifyChannel): void {
    this.channels.set(channel.name, channel);
  }

  available(): Platform[] {
    return [...this.channels.values()].filter((c) => c.isReady()).map((c) => c.name);
  }

  /** Returns the platforms that delivered. Throws if none did. */
  async send(msg: OutgoingMessage, pref: ChannelPreference = 'auto'): Promise<Platform[]> {
    const order = this.order(pref);
    const errors: Record<string, string> = {};
    const delivered: Platform[] = [];
    for (const name of order) {
      const ch = this.channels.get(name);
      if (!ch) continue;
      if (!ch.isReady()) {
        errors[name] = 'not connected';
        continue;
      }
      try {
        await ch.sendToOwner(msg);
        delivered.push(name);
        if (pref !== 'both') break;
      } catch (err) {
        errors[name] = err instanceof Error ? err.message : String(err);
        this.logger.warn({ channel: name, err }, 'notification channel failed, trying fallback');
      }
    }
    if (delivered.length === 0) throw new NoChannelAvailableError(errors);
    return delivered;
  }

  private order(pref: ChannelPreference): Platform[] {
    const other: Platform = this.primary === 'telegram' ? 'discord' : 'telegram';
    switch (pref) {
      case 'telegram':
        return ['telegram', 'discord'];
      case 'discord':
        return ['discord', 'telegram'];
      case 'both':
      case 'auto':
        return [this.primary, other];
    }
  }
}
