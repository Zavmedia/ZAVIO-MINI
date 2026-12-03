import { describe, it, expect } from 'vitest';
import { loadConfig, ConfigError, secretValues } from '../src/core/config/index.js';

describe('config', () => {
  it('applies safe defaults', () => {
    const c = loadConfig({});
    expect(c.APP_TIMEZONE).toBe('Asia/Kolkata');
    expect(c.HEALTH_HOST).toBe('127.0.0.1');
    expect(c.APPROVAL_REQUIRED_FOR_EXTERNAL_ACTIONS).toBe(true);
    expect(c.EMERGENCY_STOP_DEFAULT).toBe(false);
    expect(c.TELEGRAM_ALLOWED_USER_IDS).toEqual([]);
  });

  it('parses comma-separated numeric ID allowlists', () => {
    const c = loadConfig({ TELEGRAM_ALLOWED_USER_IDS: ' 123456789 , 987654321 ' });
    expect(c.TELEGRAM_ALLOWED_USER_IDS).toEqual(['123456789', '987654321']);
  });

  it('rejects usernames in allowlists', () => {
    expect(() => loadConfig({ TELEGRAM_ALLOWED_USER_IDS: '@vishnu' })).toThrow(ConfigError);
  });

  it('refuses a bot token without an allowlist (fail closed)', () => {
    expect(() => loadConfig({ TELEGRAM_BOT_TOKEN: '123456:ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghi' })).toThrow(
      /TELEGRAM_ALLOWED_USER_IDS/,
    );
    expect(() => loadConfig({ DISCORD_BOT_TOKEN: 'x'.repeat(40) })).toThrow(/DISCORD_ALLOWED_USER_IDS/);
  });

  it('refuses to expose the health server publicly', () => {
    expect(() => loadConfig({ HEALTH_HOST: '0.0.0.0' })).toThrow(/localhost/);
  });

  it('rejects invalid timezones and half-configured quiet hours', () => {
    expect(() => loadConfig({ APP_TIMEZONE: 'Mars/Olympus' })).toThrow(/timezone/);
    expect(() => loadConfig({ QUIET_HOURS_START: '23:00' })).toThrow(/QUIET_HOURS/);
    expect(() => loadConfig({ QUIET_HOURS_START: '25:00', QUIET_HOURS_END: '07:00' })).toThrow(/HH:MM/);
  });

  it('never includes secret values in error messages', () => {
    const token = '123456:SUPERSECRETVALUEabcdefghijklmnopqrs';
    try {
      loadConfig({ TELEGRAM_BOT_TOKEN: token });
      expect.unreachable();
    } catch (e) {
      expect((e as Error).message).not.toContain('SUPERSECRET');
    }
  });

  it('collects configured secrets for scrubbing', () => {
    const c = loadConfig({ GEMINI_API_KEY: 'gemini-secret-value-123' });
    expect(secretValues(c)).toContain('gemini-secret-value-123');
  });
});
