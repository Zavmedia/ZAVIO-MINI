import { describe, it, expect } from 'vitest';
import { testApp, OWNER_TG, OWNER_DC, STRANGER } from './helpers.js';
import { matchIntent } from '../src/bot/nl.js';

const killButton = (r: { buttons?: { data: string }[][] } | null) => r?.buttons?.flat().find((b) => b.data.startsWith('ctl:kill:'))?.data;

describe('control plane (no AI anywhere)', () => {
  it('rejects strangers before doing anything, and audits it', async () => {
    const { say, tap, app } = await testApp();
    const r = await say('/kill now', STRANGER);
    expect(r?.text).toMatch(/private assistant/);
    expect(app.gate.mode).toBe('running');
    expect(await say('/status', STRANGER)).toBeNull(); // told only once per hour
    expect(await tap('ctl:kill:abc', STRANGER)).toBeNull();
    const rejected = await app.audit.recent(10, 'auth.rejected');
    expect(rejected[0]?.actor_id).toBe(`telegram:${STRANGER}`);
    await app.stop();
  });

  it('identities are per platform: a Telegram ID is not a Discord owner', async () => {
    const { say, app } = await testApp();
    expect((await say('/status', OWNER_TG, 'discord'))?.text).toMatch(/private/);
    expect((await say('/status', OWNER_DC, 'discord'))?.text).toMatch(/ZAVIO Mini/);
    await app.stop();
  });

  it('/kill asks for confirmation; the button is single-use and bound to the user', async () => {
    const { say, tap, app } = await testApp();
    const ask = await say('/kill');
    const data = killButton(ask);
    expect(data).toBeDefined();
    expect(app.gate.mode).toBe('running');
    expect((await tap(data!, OWNER_DC, 'discord'))?.text).toMatch(/expired/); // other identity
    const ask2 = await say('/kill');
    const ok = await tap(killButton(ask2)!);
    expect(ok?.text).toMatch(/KILLED/);
    expect(app.gate.mode).toBe('killed');
    expect((await tap(killButton(ask2)!))?.text).toMatch(/expired/); // reused
    await app.stop();
  });

  it('kill confirmations expire after 60s', async () => {
    const { say, tap, clock, app } = await testApp();
    const data = killButton(await say('/kill'));
    clock.advance(61_000);
    expect((await tap(data!))?.text).toMatch(/expired/);
    expect(app.gate.mode).toBe('running');
    await app.stop();
  });

  it('"/kill now" and "stop everything" — the latter still needs a tap', async () => {
    const { say, app } = await testApp();
    const nl = await say('stop everything');
    expect(killButton(nl)).toBeDefined();
    expect(app.gate.mode).toBe('running');
    expect((await say('/kill now'))?.text).toMatch(/KILLED/);
    expect(app.gate.mode).toBe('killed');
    await app.stop();
  });

  it('control commands keep working while killed; resume is refused until recover', async () => {
    const { say, tap, app } = await testApp();
    await say('/kill now');
    expect((await say('/status'))?.text).toMatch(/KILLED/);
    expect((await say('/resume'))?.text).toMatch(/recover/i);
    expect((await say('/pause'))?.text).toMatch(/recover/i);
    const rec = await say('/recover');
    const btn = rec?.buttons?.flat().find((b) => b.data.startsWith('ctl:recover:'));
    expect((await tap(btn!.data))?.text).toMatch(/PAUSED/);
    expect(app.gate.mode).toBe('paused');
    expect((await say('resume'))?.text).toMatch(/Resumed/);
    expect(app.gate.mode).toBe('running');
    await app.stop();
  });

  it('/pause tells the truth about reminders', async () => {
    const off = await testApp({ REMINDERS_DURING_PAUSE: 'false' });
    expect((await off.say('/pause'))?.text).toMatch(/reminders are held/);
    await off.app.stop();
    const on = await testApp();
    expect((await on.say('/pause'))?.text).toMatch(/reminders still deliver/);
    await on.app.stop();
  });

  it('/pause and /resume', async () => {
    const { say, app } = await testApp();
    expect((await say('/pause'))?.text).toMatch(/Paused/);
    expect(app.gate.mode).toBe('paused');
    expect((await say('/resume'))?.text).toMatch(/Resumed/);
    await app.stop();
  });

  it('/restart asks the service manager to restart and never touches the gate', async () => {
    const { say, restarts, app } = await testApp();
    await say('/kill now');
    const r = await say('/restart');
    expect(r?.text).toMatch(/never clears \/kill/);
    await new Promise((res) => setTimeout(res, 1700));
    expect(restarts).toHaveLength(1);
    expect(app.gate.mode).toBe('killed');
    await app.stop();
  });

  it('rate limits floods but the kill button still works', async () => {
    const { say, tap, app } = await testApp();
    const ask = await say('/kill');
    let limited = false;
    for (let i = 0; i < 30; i++) if ((await say('/status'))?.text.includes('Slow down')) limited = true;
    expect(limited).toBe(true);
    expect((await tap(killButton(ask)!))?.text).toMatch(/KILLED/);
    await app.stop();
  });

  it('status, health, help, today, logs all answer without any AI configured', async () => {
    const { say, app } = await testApp();
    expect((await say('/status'))?.text).toMatch(/works without AI/);
    expect((await say('/health'))?.text).toMatch(/database/);
    expect((await say('/help'))?.text).toMatch(/\/kill/);
    expect((await say("what's on today"))?.text).toMatch(/Today/);
    expect((await say('/logs 3'))?.text).toMatch(/service.start/);
    await app.stop();
  });

  it('unknown text gets a rule-based hint; unbuilt features say so honestly', async () => {
    const { say, app } = await testApp();
    expect((await say('write me a poem about clouds'))?.text).toMatch(/didn't catch/);
    expect((await say('/projects'))?.text).toMatch(/Milestone 4/);
    expect((await say('/nonsense'))?.text).toMatch(/Unknown command/);
    await app.stop();
  });

  it('never leaks internals on errors', async () => {
    const { say, app } = await testApp();
    await app.dbh.db.schema.dropTable('reminder_deliveries').execute();
    await app.dbh.db.schema.dropTable('reminders').execute();
    const r = await say('/reminders');
    expect(r?.text).toMatch(/Something went wrong \(error \w+\)/);
    expect(r?.text).not.toMatch(/SQLITE|no such table|at .*\.ts/);
    await app.stop();
  });

  it('handles Telegram-style /cmd@BotName', async () => {
    const { say, app } = await testApp();
    expect((await say('/status@ZavioMiniBot'))?.text).toMatch(/ZAVIO Mini/);
    await app.stop();
  });
});

describe('rule-based intents', () => {
  it.each([
    ['remind me at 5 to call', 'remind'],
    ['every monday at 10am review', 'remind'],
    ['URGENT: remind me in 10 min to call bank', 'remind'],
    ['show my reminders', 'reminders'],
    ["what's on my agenda today?", 'today'],
    ['are you alive?', 'status'],
    ['Emergency stop!', 'kill'],
    ['snooze 4 30m', 'reminder'],
    ['done #4', 'reminder'],
    ['hello', 'start'],
  ])('%s → %s', (text, command) => {
    expect(matchIntent(text)?.command).toBe(command);
  });

  it('returns null for things it does not understand', () => {
    expect(matchIntent('explain quantum physics')).toBeNull();
  });
});
