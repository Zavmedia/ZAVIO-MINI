import { describe, it, expect } from 'vitest';
import { createApp } from '../src/app.js';
import { testConfig, silentLogger } from './helpers.js';

describe('app lifecycle + health server', () => {
  it('boots, reports health on /healthz and /status, and shuts down cleanly', async () => {
    const config = testConfig();
    const app = await createApp({ config, logger: silentLogger, listen: false });
    await app.start();

    const live = await app.server.inject({ method: 'GET', url: '/healthz' });
    expect(live.statusCode).toBe(200);
    expect(live.json()).toEqual({ ok: true });

    const status = await app.server.inject({ method: 'GET', url: '/status' });
    const body = status.json();
    expect(status.statusCode).toBe(200);
    expect(body.mode).toBe('running');
    expect(body.checks.database.status).toBe('ok');
    expect(body.checks.execution.status).toBe('ok');
    expect(body.checks.disk.data.freeMb).toBeGreaterThan(0);

    await app.gate.kill('test');
    const killed = (await app.server.inject({ method: 'GET', url: '/status' })).json();
    expect(killed.mode).toBe('killed');
    expect(killed.status).toBe('degraded');

    await app.stop('test');

    // Second lifetime on the same DB: kill survived the restart.
    const app2 = await createApp({ config, logger: silentLogger, listen: false });
    await app2.start();
    expect(app2.gate.mode).toBe('killed');
    const actions = (await app2.audit.recent(10)).map((e) => e.action);
    expect(actions).toContain('service.stop');
    expect(actions).toContain('gate.kill');
    await app2.stop('test');
  });

  it('exposes no mutating HTTP endpoints', async () => {
    const app = await createApp({ config: testConfig(), logger: silentLogger, listen: false });
    await app.start();
    for (const url of ['/kill', '/pause', '/resume', '/recover']) {
      const r = await app.server.inject({ method: 'POST', url });
      expect(r.statusCode).toBe(404);
    }
    await app.stop('test');
  });
});
