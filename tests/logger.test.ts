import { describe, it, expect } from 'vitest';
import { Writable } from 'node:stream';
import { createLogger, SecretScrubber } from '../src/core/logger.js';

function capture() {
  const lines: string[] = [];
  const stream = new Writable({
    write(chunk, _enc, cb) {
      lines.push(chunk.toString());
      cb();
    },
  });
  return { lines, stream };
}

describe('secret redaction', () => {
  const telegram = '1234567890:AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsawQ';
  const google = 'AIzaSyD-abcdefghijklmnopqrstuvwxyz012345';
  const custom = 'my-very-private-value-42';

  it('scrubs known literals and token-shaped strings', () => {
    const s = new SecretScrubber([custom]);
    const out = s.scrub(`a ${telegram} b ${google} c ${custom}`);
    expect(out).not.toContain(telegram);
    expect(out).not.toContain(google);
    expect(out).not.toContain(custom);
    expect(out.match(/\[REDACTED\]/g)).toHaveLength(3);
  });

  it('removes secrets from log messages, fields, nested objects and errors', () => {
    const { lines, stream } = capture();
    const log = createLogger({ level: 'info', scrubber: new SecretScrubber([custom]), destination: stream });
    log.info({ token: 'plain-field-token', nested: { note: `key=${google}` } }, `msg ${telegram}`);
    log.error({ err: new Error(`failed with ${custom}`) }, 'boom');
    const all = lines.join('\n');
    expect(all).not.toContain(telegram);
    expect(all).not.toContain(google);
    expect(all).not.toContain(custom);
    expect(all).not.toContain('plain-field-token');
    expect(all).toContain('[REDACTED]');
  });
});
