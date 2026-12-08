/**
 * Fixed-window rate limiting, in process memory.
 *
 * No Redis (requirement 10). This is a single-user, single-instance service, so
 * a Map is the correct amount of machinery. The trade-off is explicit: counters
 * reset on restart and are not shared between instances, so if this is ever run
 * horizontally the limiter must move to a shared store. Documented in
 * docs/ARCHITECTURE.md rather than discovered later.
 *
 * Keyed by API key id where available, falling back to client IP for public
 * endpoints - otherwise one unauthenticated caller could exhaust the budget
 * for everyone.
 */
import type { MiddlewareHandler } from "hono";
import { errors } from "../../lib/errors.ts";
import type { AppDeps, AppEnv } from "../types.ts";

interface Window {
  count: number;
  resetAtMs: number;
}

export interface RateLimiterOptions {
  readonly max: number;
  readonly windowSeconds: number;
  readonly now?: () => Date;
}

export class FixedWindowRateLimiter {
  private readonly windows = new Map<string, Window>();
  private readonly max: number;
  private readonly windowMs: number;
  private readonly now: () => Date;

  constructor(options: RateLimiterOptions) {
    this.max = options.max;
    this.windowMs = options.windowSeconds * 1000;
    this.now = options.now ?? (() => new Date());
  }

  check(key: string): {
    allowed: boolean;
    remaining: number;
    resetAtMs: number;
    retryAfterSeconds: number;
  } {
    const nowMs = this.now().getTime();
    const existing = this.windows.get(key);

    if (existing === undefined || existing.resetAtMs <= nowMs) {
      const resetAtMs = nowMs + this.windowMs;
      this.windows.set(key, { count: 1, resetAtMs });
      this.evictExpired(nowMs);
      return { allowed: true, remaining: this.max - 1, resetAtMs, retryAfterSeconds: 0 };
    }

    existing.count += 1;
    const allowed = existing.count <= this.max;
    return {
      allowed,
      remaining: Math.max(0, this.max - existing.count),
      resetAtMs: existing.resetAtMs,
      retryAfterSeconds: Math.max(1, Math.ceil((existing.resetAtMs - nowMs) / 1000)),
    };
  }

  /** Keeps the Map from growing without bound across many distinct keys. */
  private evictExpired(nowMs: number): void {
    if (this.windows.size < 1_000) return;
    for (const [key, window] of this.windows) {
      if (window.resetAtMs <= nowMs) this.windows.delete(key);
    }
  }

  reset(): void {
    this.windows.clear();
  }
}

/**
 * Registered BEFORE authentication, deliberately.
 *
 * If the limiter ran after auth, an unauthenticated attacker guessing API keys
 * would be rejected by auth without ever consuming budget - leaving key
 * guessing unthrottled, which is the one thing rate limiting here most needs to
 * prevent. Running first means every request costs quota.
 *
 * The consequence is that the key is the client IP rather than the API key id.
 * For a single-user service that is the right trade: one caller, and the
 * guessing protection is worth more than per-key granularity.
 */
export function rateLimit(
  deps: AppDeps,
  limiter: FixedWindowRateLimiter,
): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    const forwarded = c.req.header("x-forwarded-for")?.split(",")[0]?.trim();
    const identity = `ip:${forwarded ?? c.req.header("x-real-ip") ?? "local"}`;

    const result = limiter.check(identity);
    c.header("x-ratelimit-limit", String(deps.env.RATE_LIMIT_MAX));
    c.header("x-ratelimit-remaining", String(result.remaining));
    c.header("x-ratelimit-reset", String(Math.ceil(result.resetAtMs / 1000)));

    if (!result.allowed) {
      throw errors.rateLimited(result.retryAfterSeconds);
    }
    await next();
  };
}
