import Fastify, { type FastifyInstance } from 'fastify';
import type { HealthRegistry } from '../observability/health.js';

/**
 * Local-only HTTP surface for systemd/monitoring. Bound to 127.0.0.1 by config
 * validation; there are no mutating endpoints here — control happens via the bots.
 */
export function buildHealthServer(health: HealthRegistry): FastifyInstance {
  const app = Fastify({ logger: false });

  // Liveness: is the process up and answering?
  app.get('/healthz', async () => ({ ok: true }));

  // Full status: subsystem checks + execution mode.
  app.get('/status', async (_req, reply) => {
    const report = await health.report();
    reply.code(report.status === 'down' ? 503 : 200);
    return report;
  });

  return app;
}
