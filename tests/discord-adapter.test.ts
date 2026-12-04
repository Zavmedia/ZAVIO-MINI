import { describe, it, expect } from 'vitest';
import { buildSlashCommands, toComponents } from '../src/integrations/discord/discord.js';
import { Authorizer } from '../src/core/auth/authorizer.js';

describe('Discord adapter helpers', () => {
  it('builds valid slash commands with a text option where needed', () => {
    const cmds = buildSlashCommands([
      { name: 'remind', description: 'Create a reminder' },
      { name: 'status', description: 'Status' },
    ]);
    expect(cmds[0]!.options?.[0]).toMatchObject({ name: 'text', required: true });
    expect(cmds[1]!.options ?? []).toHaveLength(0);
  });

  it('maps buttons to components with styles', () => {
    const rows = toComponents({ text: 'x', buttons: [[{ label: 'Kill', data: 'ctl:kill:ab', style: 'danger' }, { label: 'No', data: 'ctl:nop' }]] });
    const json = rows[0]!.toJSON();
    expect(json.components).toHaveLength(2);
    expect(json.components[0]).toMatchObject({ custom_id: 'ctl:kill:ab', style: 4 });
  });

  it('enforces guild/channel allowlists but always allows DMs from owners', () => {
    const auth = new Authorizer({ TELEGRAM_ALLOWED_USER_IDS: [], DISCORD_ALLOWED_USER_IDS: ['1234567'], DISCORD_ALLOWED_GUILD_IDS: ['111111'], DISCORD_ALLOWED_CHANNEL_IDS: ['222222'] });
    expect(auth.isAllowedDiscordLocation(null, 'dm')).toBe(true);
    expect(auth.isAllowedDiscordLocation('111111', '222222')).toBe(true);
    expect(auth.isAllowedDiscordLocation('111111', '333333')).toBe(false);
    expect(auth.isAllowedDiscordLocation('999999', '222222')).toBe(false);
  });
});
