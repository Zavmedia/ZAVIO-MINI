import { describe, it, expect } from 'vitest';
import { buildSlashCommands, toComponents, listensTo } from '../src/integrations/discord/discord.js';
import { Authorizer } from '../src/core/auth/authorizer.js';
import { splitText } from '../src/bot/types.js';

describe('Discord adapter helpers', () => {
  it('builds valid slash commands with a text option where needed', () => {
    const cmds = buildSlashCommands([
      { name: 'remind', description: 'Create a reminder' },
      { name: 'status', description: 'Status' },
    ]);
    expect(cmds[0]!.options?.[0]).toMatchObject({ name: 'text', required: true });
    expect(cmds[1]!.options ?? []).toHaveLength(0);
  });

  it('gives every command that takes arguments a text box (task, project, tasks, report)', () => {
    const cmds = buildSlashCommands(['task', 'project', 'tasks', 'report', 'inbox'].map((name) => ({ name, description: name })));
    expect(cmds.map((c) => c.options?.[0]?.required ?? null)).toEqual([true, true, false, false, null]);
  });

  it('splits text on line breaks within the limit and loses nothing', () => {
    const text = Array.from({ length: 100 }, (_, i) => `row ${i} ${'y'.repeat(30)}`).join('\n');
    const parts = splitText(text, 1900);
    expect(parts.length).toBeGreaterThan(1);
    expect(parts.every((p) => p.length <= 1900)).toBe(true);
    expect(parts.join('\n')).toBe(text);
    expect(splitText('short', 1900)).toEqual(['short']);
    expect(splitText('z'.repeat(5000), 1900).map((p) => p.length)).toEqual([1900, 1900, 1200]); // no line breaks: hard cut
  });

  it('maps buttons to components with styles', () => {
    const rows = toComponents({ text: 'x', buttons: [[{ label: 'Kill', data: 'ctl:kill:ab', style: 'danger' }, { label: 'No', data: 'ctl:nop' }]] });
    const json = rows[0]!.toJSON();
    expect(json.components).toHaveLength(2);
    expect(json.components[0]).toMatchObject({ custom_id: 'ctl:kill:ab', style: 4 });
  });

  it('reads DMs, mentions and the whole control channel, but ignores other server chatter', () => {
    const base = { isDm: false, mentioned: false, channelId: '555', controlChannelId: '555' };
    expect(listensTo(base)).toBe(true); // plain message in #zavio
    expect(listensTo({ ...base, channelId: '666' })).toBe(false); // other channel, no mention
    expect(listensTo({ ...base, channelId: '666', mentioned: true })).toBe(true);
    expect(listensTo({ ...base, channelId: 'dm', isDm: true })).toBe(true);
    expect(listensTo({ isDm: false, mentioned: false, channelId: '555' })).toBe(false); // no control channel set
  });

  it('enforces guild/channel allowlists but always allows DMs from owners', () => {
    const auth = new Authorizer({ TELEGRAM_ALLOWED_USER_IDS: [], DISCORD_ALLOWED_USER_IDS: ['1234567'], DISCORD_ALLOWED_GUILD_IDS: ['111111'], DISCORD_ALLOWED_CHANNEL_IDS: ['222222'] });
    expect(auth.isAllowedDiscordLocation(null, 'dm')).toBe(true);
    expect(auth.isAllowedDiscordLocation('111111', '222222')).toBe(true);
    expect(auth.isAllowedDiscordLocation('111111', '333333')).toBe(false);
    expect(auth.isAllowedDiscordLocation('999999', '222222')).toBe(false);
  });
});
