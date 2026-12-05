import { describe, it, expect } from 'vitest';
import { Bot } from 'grammy';
import { TelegramChannel } from '../src/integrations/telegram/telegram.js';
import { SecretScrubber } from '../src/core/logger.js';
import { testApp, OWNER_TG, STRANGER, silentLogger } from './helpers.js';

/** A grammY bot that never touches the network: outgoing API calls are captured. */
function offlineBot() {
  const bot = new Bot('123456:TESTTOKENTESTTOKENTESTTOKENTESTTOKEN', {
    botInfo: {
      id: 42, is_bot: true, first_name: 'ZAVIO', username: 'ZavioMiniBot',
      can_join_groups: false, can_read_all_group_messages: false, supports_inline_queries: false,
      can_connect_to_business: false, has_main_web_app: false, has_topics_enabled: false, allows_users_to_create_topics: false,
    } as never,
  });
  const calls: Array<{ method: string; payload: Record<string, unknown> }> = [];
  bot.api.config.use(async (_prev, method, payload) => {
    calls.push({ method, payload: payload as Record<string, unknown> });
    return { ok: true, result: method === 'sendMessage' ? { message_id: calls.length, date: 0, chat: { id: 1, type: 'private' } } : true } as never;
  });
  return { bot, calls };
}

let updateId = 1;
const textUpdate = (from: string, text: string, chatType: 'private' | 'group' = 'private') => ({
  update_id: updateId++,
  message: {
    message_id: updateId, date: 0, text,
    from: { id: Number(from), is_bot: false, first_name: 'U' },
    chat: chatType === 'private' ? { id: Number(from), type: 'private' as const, first_name: 'U' } : { id: -100, type: 'group' as const, title: 'G' },
    ...(text.startsWith('/') ? { entities: [{ type: 'bot_command' as const, offset: 0, length: text.split(' ')[0]!.length }] } : {}),
  },
});
const callbackUpdate = (from: string, data: string) => ({
  update_id: updateId++,
  callback_query: {
    id: String(updateId), chat_instance: 'x', data,
    from: { id: Number(from), is_bot: false, first_name: 'U' },
    message: { message_id: 1, date: 0, chat: { id: Number(from), type: 'private' as const, first_name: 'U' }, text: 'x' },
  },
});

describe('Telegram adapter (offline)', () => {
  it('routes owner messages, renders inline buttons, and handles button taps', async () => {
    const { app } = await testApp();
    const { bot, calls } = offlineBot();
    new TelegramChannel({ token: 'x', ownerIds: [OWNER_TG], router: app.router, logger: silentLogger, scrubber: new SecretScrubber(), bot });

    await bot.handleUpdate(textUpdate(OWNER_TG, '/kill') as never);
    const ask = calls.find((c) => c.method === 'sendMessage')!;
    expect(ask.payload.text).toMatch(/Emergency stop/);
    const kb = (ask.payload.reply_markup as { inline_keyboard: Array<Array<{ callback_data: string }>> }).inline_keyboard;
    const data = kb[0]![0]!.callback_data;
    expect(data).toMatch(/^ctl:kill:/);

    calls.length = 0;
    await bot.handleUpdate(callbackUpdate(OWNER_TG, data) as never);
    expect(calls.map((c) => c.method)).toEqual(['answerCallbackQuery', 'editMessageReplyMarkup', 'sendMessage']);
    expect(calls[2]!.payload.text).toMatch(/KILLED/);
    expect(app.gate.mode).toBe('killed');
    await app.stop();
  });

  it('ignores group chats entirely and rejects strangers', async () => {
    const { app } = await testApp();
    const { bot, calls } = offlineBot();
    new TelegramChannel({ token: 'x', ownerIds: [OWNER_TG], router: app.router, logger: silentLogger, scrubber: new SecretScrubber(), bot });
    await bot.handleUpdate(textUpdate(OWNER_TG, '/status', 'group') as never);
    expect(calls).toHaveLength(0);
    await bot.handleUpdate(textUpdate(STRANGER, '/kill now') as never);
    expect(calls[0]?.payload.text).toMatch(/private assistant/);
    expect(app.gate.mode).toBe('running');
    await app.stop();
  });

  it('sendToOwner delivers to every owner ID and reports failure if none succeed', async () => {
    const { app } = await testApp();
    const { bot, calls } = offlineBot();
    const ch = new TelegramChannel({ token: 'x', ownerIds: [OWNER_TG], router: app.router, logger: silentLogger, scrubber: new SecretScrubber(), bot });
    await ch.sendToOwner({ text: 'hi', buttons: [[{ label: 'A', data: 'rem:done:1' }]] });
    expect(calls[0]).toMatchObject({ method: 'sendMessage', payload: { chat_id: OWNER_TG, text: 'hi' } });

    bot.api.config.use(async () => { throw new Error('network'); });
    await expect(ch.sendToOwner({ text: 'x' })).rejects.toThrow(/telegram send failed/);
    await app.stop();
  });

  it('splits long messages instead of truncating; buttons go on the last part', async () => {
    const { app } = await testApp();
    const { bot, calls } = offlineBot();
    const ch = new TelegramChannel({ token: 'x', ownerIds: [OWNER_TG], router: app.router, logger: silentLogger, scrubber: new SecretScrubber(), bot });
    const lines = Array.from({ length: 200 }, (_, i) => `line ${i} ${'x'.repeat(40)}`);
    await ch.sendToOwner({ text: lines.join('\n'), buttons: [[{ label: 'OK', data: 'ctl:nop' }]] });
    const sent = calls.filter((c) => c.method === 'sendMessage');
    expect(sent.length).toBeGreaterThan(1);
    expect(sent.every((c) => (c.payload.text as string).length <= 4096)).toBe(true);
    expect(sent.map((c) => c.payload.text).join('\n')).toBe(lines.join('\n')); // nothing lost
    expect(sent.at(-1)!.payload.reply_markup).toBeDefined();
    expect(sent[0]!.payload.reply_markup).toBeUndefined();
    await app.stop();
  });
});
