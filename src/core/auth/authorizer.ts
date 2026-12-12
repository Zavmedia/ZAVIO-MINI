import type { Kysely } from 'kysely';
import type { Database } from '../../persistence/schema.js';
import type { AppConfig } from '../config/index.js';
import type { ChatPlatform, Platform } from '../../bot/types.js';
import { nowIso } from '../../persistence/db.js';

/**
 * Identity allowlist. Authorisation is by numeric platform user ID from config,
 * mirrored into authorized_identities for auditing. Display names, usernames and
 * message text are never consulted.
 */
export class Authorizer {
  private readonly allowed: Record<ChatPlatform, Set<string>>;
  /** Paired web/phone-app devices (ids), kept in sync by DeviceService. */
  private webDevices = new Set<string>();
  private readonly discordGuilds: Set<string>;
  private readonly discordChannels: Set<string>;

  constructor(cfg: Pick<AppConfig, 'TELEGRAM_ALLOWED_USER_IDS' | 'DISCORD_ALLOWED_USER_IDS' | 'DISCORD_ALLOWED_GUILD_IDS' | 'DISCORD_ALLOWED_CHANNEL_IDS'>) {
    this.allowed = {
      telegram: new Set(cfg.TELEGRAM_ALLOWED_USER_IDS),
      discord: new Set(cfg.DISCORD_ALLOWED_USER_IDS),
    };
    this.discordGuilds = new Set(cfg.DISCORD_ALLOWED_GUILD_IDS);
    this.discordChannels = new Set(cfg.DISCORD_ALLOWED_CHANNEL_IDS);
  }

  isAllowedUser(platform: Platform, userId: string): boolean {
    if (platform === 'web') return this.webDevices.has(userId);
    return this.allowed[platform].has(userId);
  }

  /** Replace the set of paired, unrevoked web devices. */
  setWebDevices(ids: Iterable<string>): void {
    this.webDevices = new Set(ids);
  }

  /**
   * Discord messages in a server must also come from an allowed guild/channel
   * (when those lists are configured). DMs (guildId null) only need the user check.
   */
  isAllowedDiscordLocation(guildId: string | null, channelId: string): boolean {
    if (guildId === null) return true;
    if (this.discordGuilds.size > 0 && !this.discordGuilds.has(guildId)) return false;
    if (this.discordChannels.size > 0 && !this.discordChannels.has(channelId)) return false;
    return true;
  }

  ownerIds(platform: ChatPlatform): string[] {
    return [...this.allowed[platform]];
  }

  /** Ensure an owner user exists and mirror config allowlists into the DB. */
  async syncToDatabase(db: Kysely<Database>, timezone: string): Promise<void> {
    const now = nowIso();
    let owner = await db.selectFrom('users').select('id').where('role', '=', 'owner').executeTakeFirst();
    if (!owner) {
      owner = await db
        .insertInto('users')
        .values({ display_name: 'Owner', role: 'owner', timezone, created_at: now, updated_at: now })
        .returning('id')
        .executeTakeFirstOrThrow();
    }
    for (const platform of ['telegram', 'discord'] as const) {
      // Deactivate identities removed from config; activate/insert configured ones.
      await db
        .updateTable('authorized_identities')
        .set({ active: 0 })
        .where('platform', '=', platform)
        .execute();
      for (const id of this.allowed[platform]) {
        await db
          .insertInto('authorized_identities')
          .values({ user_id: owner.id, platform, platform_user_id: id, active: 1, created_at: now })
          .onConflict((oc) => oc.columns(['platform', 'platform_user_id']).doUpdateSet({ active: 1 }))
          .execute();
      }
    }
  }
}
