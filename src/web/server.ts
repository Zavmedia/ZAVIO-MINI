import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Fastify, { type FastifyInstance, type FastifyRequest } from 'fastify';
import type { StatsService } from '../stats/service.js';
import type { CommandRouter } from '../bot/router.js';
import type { OutgoingMessage } from '../bot/types.js';
import type { ExecutionGate } from '../core/emergency-stop/execution-gate.js';
import type { HealthRegistry } from '../observability/health.js';
import type { TaskService } from '../tasks/service.js';
import type { ReminderService } from '../reminders/service.js';
import type { VoiceEngine } from '../voice/voice.js';
import type { Clock } from '../core/time.js';
import type { Logger } from 'pino';
import { DeviceService, PairingError } from './devices.js';

export interface WebDeps {
  router: CommandRouter;
  devices: DeviceService;
  gate: ExecutionGate;
  health: HealthRegistry;
  tasks: TaskService;
  reminders: ReminderService;
  stats?: StatsService;
  voice?: VoiceEngine;
  clock: Clock;
  logger: Logger;
  version: string;
  /** Folder with the app's static files; defaults to <repo>/web. */
  staticDir?: string;
}

const MAX_VOICE_BYTES = 5 * 1024 * 1024;

const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.webmanifest': 'application/manifest+json',
  '.json': 'application/json',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

const CSP = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self' data:",
  "connect-src 'self'",
  "media-src 'self' blob: data:",
  "manifest-src 'self'",
  "worker-src 'self'",
  "base-uri 'none'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join('; ');

/** Read every file under dir once at start: only these exact paths are ever served (no traversal). */
function loadStatic(dir: string): Map<string, { body: Buffer; type: string }> {
  const files = new Map<string, { body: Buffer; type: string }>();
  const walk = (d: string) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const full = path.join(d, e.name);
      if (e.isDirectory()) walk(full);
      else if (e.isFile() && TYPES[path.extname(e.name)]) {
        files.set('/' + path.relative(dir, full).split(path.sep).join('/'), { body: fs.readFileSync(full), type: TYPES[path.extname(e.name)]! });
      }
    }
  };
  if (fs.existsSync(dir)) walk(dir);
  // Fingerprint code + styles in the page (/app.js → /app.js?v=<hash>) so an update can never
  // be hidden behind a browser's cached copy.
  const index = files.get('/index.html');
  if (index) {
    let html = index.body.toString('utf8');
    for (const asset of ['/app.js', '/app.css']) {
      const f = files.get(asset);
      if (f) html = html.replaceAll(`"${asset}"`, `"${asset}?v=${createHash('sha256').update(f.body).digest('hex').slice(0, 10)}"`);
    }
    files.set('/index.html', { ...index, body: Buffer.from(html) });
  }
  return files;
}

const bearer = (req: FastifyRequest) => {
  const h = req.headers.authorization;
  return h?.startsWith('Bearer ') ? h.slice(7).trim() : undefined;
};

/** The reply shape the app renders (same content as a chat reply). */
const toJson = (r: OutgoingMessage | null) =>
  r ? { text: r.text, buttons: r.buttons ?? [], ...(r.voice ? { voice: r.voice.toString('base64') } : {}) } : null;

/**
 * The web / phone app (PWA): static files + a small JSON API. Every API call needs a paired
 * device key (Authorization: Bearer); everything that changes state goes through the same
 * command router as chat, so confirmations (kill), rate limits and audit apply unchanged.
 */
export function buildWebServer(d: WebDeps): FastifyInstance {
  const dir = d.staticDir ?? fileURLToPath(new URL('../../web/', import.meta.url));
  const files = loadStatic(dir);
  const app = Fastify({ logger: false, bodyLimit: 64 * 1024, trustProxy: false });

  app.addContentTypeParser(/^audio\/|^video\/webm|^application\/octet-stream/, { parseAs: 'buffer', bodyLimit: MAX_VOICE_BYTES }, (_req, body, done) => done(null, body));

  app.addHook('onSend', async (req, reply) => {
    reply.header('Content-Security-Policy', CSP);
    reply.header('X-Content-Type-Options', 'nosniff');
    reply.header('Referrer-Policy', 'no-referrer');
    reply.header('X-Frame-Options', 'DENY');
    reply.header('Cross-Origin-Opener-Policy', 'same-origin');
    reply.header('Permissions-Policy', 'microphone=(self), camera=(), geolocation=(), payment=()');
    if (req.url.startsWith('/api/')) reply.header('Cache-Control', 'no-store');
  });

  // Pairing attempts per client address: a tight cap on top of the 5-tries-per-code limit.
  const pairHits = new Map<string, number[]>();
  const pairAllowed = (ip: string) => {
    const now = d.clock.now().getTime();
    const hits = (pairHits.get(ip) ?? []).filter((t) => now - t < 60_000);
    hits.push(now);
    pairHits.set(ip, hits);
    return hits.length <= 10;
  };

  app.post('/api/pair', async (req, reply) => {
    if (!pairAllowed(req.ip)) return reply.code(429).send({ error: 'Too many tries. Wait a minute.' });
    const b = (req.body ?? {}) as { code?: unknown; name?: unknown };
    const code = typeof b.code === 'string' ? b.code.replace(/\D/g, '') : '';
    const name = typeof b.name === 'string' ? b.name : 'Device';
    if (code.length !== 6) return reply.code(400).send({ error: 'Enter the 6-digit code from /pair.' });
    try {
      const { device, token } = await d.devices.pair(code, name);
      return { token, device: { id: device.id, name: device.name } };
    } catch (err) {
      if (err instanceof PairingError) return reply.code(403).send({ error: err.message });
      throw err;
    }
  });

  // Everything else under /api needs a paired device.
  app.addHook('preHandler', async (req, reply) => {
    if (!req.url.startsWith('/api/') || req.url.startsWith('/api/pair')) return;
    const device = await d.devices.verify(bearer(req));
    if (!device) return reply.code(401).send({ error: 'This device is not paired (or was removed). Pair it again.' });
    (req as FastifyRequest & { deviceId: string }).deviceId = `device:${device.id}`;
  });
  const who = (req: FastifyRequest) => (req as FastifyRequest & { deviceId: string }).deviceId;

  app.get('/api/state', async () => {
    const [report, open, next, projects, names, reminders] = await Promise.all([
      d.health.report(),
      d.tasks.listOpen(),
      d.tasks.next(),
      d.tasks.listProjects(),
      d.tasks.projectNames(),
      d.reminders.listOpen(50),
    ]);
    const progress = await Promise.all(projects.map((p) => d.tasks.progress(p.id)));
    const task = (t: (typeof open)[number]) => ({
      id: t.id, title: t.title, status: t.status, priority: t.priority, due: t.due_at, kind: t.kind,
      project: t.project_id ? { id: t.project_id, name: names.get(t.project_id) ?? '' } : null,
      blockedReason: t.blocked_reason, estimate: t.estimate_hours,
    });
    const gate = d.gate.state;
    return {
      version: d.version,
      now: d.clock.now().toISOString(),
      mode: gate.mode,
      modeReason: gate.reason ?? null,
      health: report.status,
      checks: Object.fromEntries(Object.entries(report.checks).map(([k, v]) => [k, v.status])),
      voice: { listen: !!d.voice?.canListen, speak: !!d.voice?.canSpeak },
      next: next ? task(next) : null,
      tasks: open.map(task),
      projects: projects.map((p, i) => ({ id: p.id, slug: p.slug, name: p.name, open: open.filter((t) => t.project_id === p.id).length, pct: progress[i]!.pct })),
      reminders: reminders.map((r) => ({ id: r.id, title: r.title, due: r.due_at, status: r.status, priority: r.priority, recurring: !!r.recurrence })),
    };
  });

  app.post('/api/chat', async (req, reply) => {
    const t = (req.body as { text?: unknown } | undefined)?.text;
    if (typeof t !== 'string' || !t.trim() || t.length > 2000) return reply.code(400).send({ error: 'Type a message (max 2000 characters).' });
    const id = who(req);
    return { reply: toJson(await d.router.handleMessage({ platform: 'web', userId: id, chatId: id, text: t })) };
  });

  app.post('/api/tap', async (req, reply) => {
    const data = (req.body as { data?: unknown } | undefined)?.data;
    if (typeof data !== 'string' || !/^[a-z]+:[\w:.-]{1,60}$/.test(data)) return reply.code(400).send({ error: 'Bad button.' });
    const id = who(req);
    return { reply: toJson(await d.router.handleCallback({ platform: 'web', userId: id, chatId: id, data })) };
  });

  app.post('/api/voice', async (req, reply) => {
    const body = req.body;
    if (!Buffer.isBuffer(body) || !body.length) return reply.code(400).send({ error: 'Send the recording as audio.' });
    const id = who(req);
    const r = await d.router.handleVoice({ platform: 'web', userId: id, chatId: id, sizeBytes: body.length, download: async () => body });
    return { reply: toJson(r) };
  });

  app.get('/api/stats', async () => {
    if (!d.stats?.enabled) return { enabled: false, groups: [], week: [], problems: [] };
    const last = d.stats.lastRun;
    return {
      enabled: true,
      sources: d.stats.sources,
      updatedAt: last?.at ?? null,
      groups: await d.stats.groups('day'),
      week: await d.stats.groups('week'),
      problems: last?.results.filter((r) => !r.ok).map((r) => r.error) ?? [],
    };
  });

  app.post('/api/unpair', async (req) => {
    const id = Number(who(req).slice('device:'.length));
    await d.devices.revoke(id, who(req));
    return { ok: true };
  });

  app.get('/*', async (req, reply) => {
    const url = req.url.split('?')[0]!;
    const f = files.get(url === '/' ? '/index.html' : url) ?? (url.includes('.') ? undefined : files.get('/index.html'));
    if (!f) return reply.code(404).type('text/plain').send('Not found');
    // Code and styles are always revalidated so an update shows up on the next load; only icons are cached.
    reply.header('Cache-Control', url.startsWith('/icons/') ? 'public, max-age=86400' : 'no-cache');
    return reply.type(f.type).send(f.body);
  });

  app.setErrorHandler((err, _req, reply) => {
    const status = (err as { statusCode?: number }).statusCode ?? 500;
    if (status >= 500) d.logger.error({ err }, 'web api error');
    reply.code(status).send({ error: status === 413 ? 'Too large.' : status >= 500 ? 'Something went wrong on the server.' : 'Bad request.' });
  });

  return app;
}
