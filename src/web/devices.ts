import { createHash, randomBytes, randomInt, timingSafeEqual } from 'node:crypto';
import type { Kysely } from 'kysely';
import type { Database, DeviceRow } from '../persistence/schema.js';
import type { Clock } from '../core/time.js';
import type { AuditLog } from '../core/audit/audit.js';
import type { Authorizer } from '../core/auth/authorizer.js';

const CODE_TTL_MS = 10 * 60_000;
const MAX_CODE_ATTEMPTS = 5;
const SEEN_WRITE_EVERY_MS = 5 * 60_000;

const hash = (token: string) => createHash('sha256').update(token).digest('hex');

/** A user-facing pairing problem (safe to show). */
export class PairingError extends Error {}

/**
 * Web/phone-app devices. Pairing: the owner sends /pair in Telegram or Discord and gets a
 * one-time 6-digit code (10 minutes, 5 tries); the app trades it for a random 256-bit device
 * key. Only the key's SHA-256 is stored. A device acts as the owner until revoked (/devices).
 */
export class DeviceService {
  private code: { value: string; expiresAt: number; attempts: number; by: string } | null = null;
  private lastSeenWrite = new Map<number, number>();

  constructor(
    private readonly db: Kysely<Database>,
    private readonly auth: Authorizer,
    private readonly audit: AuditLog,
    private readonly clock: Clock,
  ) {}

  /** Load active devices into the authorizer. Call once at start. */
  async init(): Promise<void> {
    await this.syncAuthorizer();
  }

  /** New one-time pairing code; replaces any earlier unused code. */
  async createCode(actor: string): Promise<{ code: string; expiresAt: Date }> {
    const value = String(randomInt(0, 1_000_000)).padStart(6, '0');
    const expiresAt = this.clock.now().getTime() + CODE_TTL_MS;
    this.code = { value, expiresAt, attempts: 0, by: actor };
    await this.audit.record({ actorType: 'user', actorId: actor, action: 'device.pair_code', target: 'web', outcome: 'success' });
    return { code: value, expiresAt: new Date(expiresAt) };
  }

  /** Trade a pairing code for a device key. The plain key is returned once and never stored. */
  async pair(code: string, name: string): Promise<{ device: DeviceRow; token: string }> {
    const c = this.code;
    const now = this.clock.now().getTime();
    if (!c || now > c.expiresAt) {
      this.code = null;
      throw new PairingError('No active pairing code. Send /pair to ZAVIO in Telegram or Discord.');
    }
    const ok = code.length === c.value.length && timingSafeEqual(Buffer.from(code), Buffer.from(c.value));
    if (!ok) {
      c.attempts++;
      if (c.attempts >= MAX_CODE_ATTEMPTS) this.code = null;
      await this.audit.record({ actorType: 'system', actorId: 'web', action: 'device.pair', target: 'web', outcome: 'rejected', details: { attempts: c.attempts } });
      throw new PairingError(this.code ? 'Wrong code.' : 'Too many wrong codes. Send /pair again for a new one.');
    }
    this.code = null;
    const token = randomBytes(32).toString('base64url');
    const cleanName = name.replace(/[^\p{L}\p{N} ._()'-]/gu, '').trim().slice(0, 40) || 'Device';
    const device = await this.db
      .insertInto('devices')
      .values({ name: cleanName, token_hash: hash(token), paired_by: c.by, created_at: this.clock.now().toISOString() })
      .returningAll()
      .executeTakeFirstOrThrow();
    await this.audit.record({ actorType: 'user', actorId: c.by, action: 'device.pair', target: `device:${device.id}`, outcome: 'success', details: { name: cleanName } });
    await this.syncAuthorizer();
    return { device, token };
  }

  /** The active device for a key, or null. */
  async verify(token: string | undefined): Promise<DeviceRow | null> {
    if (!token || token.length < 20 || token.length > 100) return null;
    const device = await this.db
      .selectFrom('devices')
      .selectAll()
      .where('token_hash', '=', hash(token))
      .where('revoked_at', 'is', null)
      .executeTakeFirst();
    if (!device) return null;
    const now = this.clock.now().getTime();
    if (now - (this.lastSeenWrite.get(device.id) ?? 0) > SEEN_WRITE_EVERY_MS) {
      this.lastSeenWrite.set(device.id, now);
      await this.db.updateTable('devices').set({ last_seen_at: this.clock.now().toISOString() }).where('id', '=', device.id).execute();
    }
    return device;
  }

  async list(): Promise<DeviceRow[]> {
    return this.db.selectFrom('devices').selectAll().where('revoked_at', 'is', null).orderBy('id').execute();
  }

  async revoke(id: number, actor: string): Promise<DeviceRow | null> {
    const res = await this.db
      .updateTable('devices')
      .set({ revoked_at: this.clock.now().toISOString() })
      .where('id', '=', id)
      .where('revoked_at', 'is', null)
      .returningAll()
      .executeTakeFirst();
    if (res) {
      await this.audit.record({ actorType: 'user', actorId: actor, action: 'device.revoke', target: `device:${id}`, outcome: 'success' });
      await this.syncAuthorizer();
    }
    return res ?? null;
  }

  private async syncAuthorizer(): Promise<void> {
    const rows = await this.db.selectFrom('devices').select('id').where('revoked_at', 'is', null).execute();
    this.auth.setWebDevices(rows.map((r) => `device:${r.id}`));
  }
}
