import crypto from 'node:crypto';

interface Pending {
  userId: string;
  action: string;
  arg?: string;
  expiresAt: number;
}

/**
 * Short-lived confirmation tokens for dangerous buttons (kill, recover).
 * Bound to the user who asked; single use; expire after `ttlMs`.
 */
export class ConfirmationStore {
  private readonly pending = new Map<string, Pending>();

  constructor(
    private readonly ttlMs = 60_000,
    private readonly now: () => number = Date.now,
  ) {}

  create(userId: string, action: string, arg?: string): string {
    this.gc();
    const nonce = crypto.randomBytes(6).toString('hex');
    this.pending.set(nonce, { userId, action, ...(arg !== undefined ? { arg } : {}), expiresAt: this.now() + this.ttlMs });
    return nonce;
  }

  consume(userId: string, nonce: string): { action: string; arg?: string } | undefined {
    const p = this.pending.get(nonce);
    if (!p) return undefined;
    this.pending.delete(nonce);
    if (p.userId !== userId || p.expiresAt < this.now()) return undefined;
    return p.arg !== undefined ? { action: p.action, arg: p.arg } : { action: p.action };
  }

  private gc(): void {
    const t = this.now();
    for (const [k, v] of this.pending) if (v.expiresAt < t) this.pending.delete(k);
  }
}
