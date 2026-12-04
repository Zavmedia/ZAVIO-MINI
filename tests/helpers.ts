import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import pino from 'pino';
import { loadConfig, type AppConfig } from '../src/core/config/index.js';

export const silentLogger = pino({ level: 'silent' });

export function tmpDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'zavio-test-'));
}

export function testConfig(overrides: Record<string, string> = {}): AppConfig {
  const dir = tmpDir();
  return loadConfig({
    NODE_ENV: 'test',
    DATABASE_URL: path.join(dir, 'test.db'),
    BACKUP_DIR: path.join(dir, 'backups'),
    LOG_LEVEL: 'silent',
    HEALTH_PORT: '0',
    ...overrides,
  });
}

import type { NotifyChannel } from '../src/notify/notifier.js';
import type { OutgoingMessage, Platform } from '../src/bot/types.js';
import { createApp } from '../src/app.js';
import { FakeClock } from '../src/core/time.js';

export class FakeChannel implements NotifyChannel {
  sent: OutgoingMessage[] = [];
  ready = true;
  failNext = 0;
  failAlways = false;
  constructor(readonly name: Platform) {}
  isReady() {
    return this.ready;
  }
  async sendToOwner(msg: OutgoingMessage) {
    if (this.failAlways || this.failNext > 0) {
      this.failNext--;
      throw new Error(`${this.name} down`);
    }
    this.sent.push(msg);
  }
}

export const OWNER_TG = '111111111';
export const OWNER_DC = '222222222222222222';
export const STRANGER = '999999999';

/** A full app wired with a fake clock and fake channels; no network, no timers. */
export async function testApp(overrides: Record<string, string> = {}, start = new Date('2026-12-04T06:54:00Z'), config = testConfig({
  TELEGRAM_ALLOWED_USER_IDS: OWNER_TG,
  DISCORD_ALLOWED_USER_IDS: OWNER_DC,
  ...overrides,
})) {
  const clock = new FakeClock(start);
  const restarts: number[] = [];
  const app = await createApp({ config, logger: silentLogger, clock, listen: false, connectBots: false, startWorker: false, onRestart: () => restarts.push(1) });
  const tg = new FakeChannel('telegram');
  const dc = new FakeChannel('discord');
  app.notifier.register(tg);
  app.notifier.register(dc);
  await app.start();
  const say = (text: string, userId = OWNER_TG, platform: Platform = 'telegram') =>
    app.router.handleMessage({ platform, userId, chatId: userId, text });
  const tap = (data: string, userId = OWNER_TG, platform: Platform = 'telegram') =>
    app.router.handleCallback({ platform, userId, chatId: userId, data });
  /** Advance time and run the worker until idle. */
  const advance = async (ms: number) => {
    clock.advance(ms);
    for (let i = 0; i < 20; i++) if ((await app.queue.runDue()) === 0) break;
  };
  return { app, clock, tg, dc, say, tap, advance, restarts, config };
}
