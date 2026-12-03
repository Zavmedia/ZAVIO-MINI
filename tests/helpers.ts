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
