import type { RateLimitWindow } from '../../config.js';

export type Decision = { allowed: true } | { allowed: false; retryAfterSeconds: number };

/**
 * Fixed-window counters, one per partition key ("financial:key:<id>", "checkout:<token>", …).
 * Kept in memory, so each instance enforces its own limits: behind a load balancer the
 * effective limit is the configured one times the number of instances. Counted against wall
 * time, not the application clock.
 */
export class FixedWindowLimiter {
  private readonly windows = new Map<string, { resetAt: number; count: number }>();
  private nextSweep = 0;

  constructor(private readonly now: () => number = Date.now) {}

  take(key: string, window: RateLimitWindow): Decision {
    const now = this.now();
    this.sweep(now);

    let state = this.windows.get(key);
    if (!state || now >= state.resetAt) {
      state = { resetAt: now + window.windowSeconds * 1000, count: 0 };
      this.windows.set(key, state);
    }

    if (state.count >= window.permitLimit) return { allowed: false, retryAfterSeconds: Math.max(1, Math.ceil((state.resetAt - now) / 1000)) };
    state.count++;
    return { allowed: true };
  }

  private sweep(now: number): void {
    if (now < this.nextSweep) return;
    this.nextSweep = now + 60_000;
    for (const [key, state] of this.windows) if (now >= state.resetAt) this.windows.delete(key);
  }
}
