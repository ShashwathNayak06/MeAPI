/**
 * Failure classification and backoff.
 *
 * The important judgement here is which failures are worth retrying. Retrying
 * a bad token just burns the remaining rate-limit budget and produces identical
 * failures, so `UNAUTHORIZED`, `FORBIDDEN` and `SCHEMA_DRIFT` are terminal.
 * Everything transport-shaped is retryable.
 */

export type FailureKind =
  | "RATE_LIMITED"
  | "SECONDARY_RATE_LIMITED"
  | "UNAUTHORIZED"
  | "FORBIDDEN"
  | "NOT_FOUND"
  /**
   * The resource exists but has nothing to serve, permanently.
   *
   * GitHub answers 409 Conflict for `/repos/{o}/{r}/commits` when the
   * repository has no commits at all. That state does not change by retrying,
   * and two such repositories on the owner's real account were enough to stall
   * an entire backfill: the client retried four times, then the engine retried
   * the whole capability with 60s/120s/240s backoff, re-walking every
   * repository each round. Hence a distinct terminal kind.
   */
  | "RESOURCE_EMPTY"
  | "UPSTREAM_5XX"
  | "NETWORK"
  | "TIMEOUT"
  | "ABORTED"
  | "SCHEMA_DRIFT"
  | "UNKNOWN";

/**
 * Failures where retrying cannot help.
 *
 * NOT_FOUND is terminal per-resource but NOT fatal to a sync: a deleted or
 * transferred repository 404s forever, and the right response is to skip it and
 * record the gap, not to retry or to abort the whole provider.
 */
const TERMINAL: ReadonlySet<FailureKind> = new Set<FailureKind>([
  "UNAUTHORIZED",
  "FORBIDDEN",
  "NOT_FOUND",
  "RESOURCE_EMPTY",
  "SCHEMA_DRIFT",
  "ABORTED",
]);

export function isRetryable(kind: FailureKind): boolean {
  return !TERMINAL.has(kind);
}

export class ProviderError extends Error {
  readonly kind: FailureKind;
  readonly status?: number;
  /** Seconds the provider asked us to wait, when it said so. */
  readonly retryAfterSeconds?: number;
  /** Epoch seconds when the rate-limit window resets. */
  readonly rateLimitResetAt?: number;

  constructor(
    kind: FailureKind,
    message: string,
    options: {
      status?: number;
      retryAfterSeconds?: number;
      rateLimitResetAt?: number;
      cause?: unknown;
    } = {},
  ) {
    super(message, options.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = "ProviderError";
    this.kind = kind;
    if (options.status !== undefined) this.status = options.status;
    if (options.retryAfterSeconds !== undefined) {
      this.retryAfterSeconds = options.retryAfterSeconds;
    }
    if (options.rateLimitResetAt !== undefined) {
      this.rateLimitResetAt = options.rateLimitResetAt;
    }
  }
}

export function classifyHttpStatus(
  status: number,
  headers: { get(name: string): string | null },
): FailureKind {
  if (status === 401) return "UNAUTHORIZED";
  if (status === 404) return "NOT_FOUND";
  // 409 on a commits listing means "repository has no commits" - permanent.
  if (status === 409) return "RESOURCE_EMPTY";
  // 451 is a legal takedown: permanent for our purposes.
  if (status === 451) return "FORBIDDEN";
  if (status === 429) return "RATE_LIMITED";
  if (status === 403) {
    // GitHub overloads 403. A primary rate limit sets x-ratelimit-remaining: 0;
    // a secondary (abuse) limit sets retry-after. Anything else is a genuine
    // permission problem, which must NOT be retried.
    if (headers.get("x-ratelimit-remaining") === "0") return "RATE_LIMITED";
    if (headers.get("retry-after") !== null) return "SECONDARY_RATE_LIMITED";
    return "FORBIDDEN";
  }
  if (status >= 500) return "UPSTREAM_5XX";
  return "UNKNOWN";
}

export interface BackoffOptions {
  readonly baseSeconds: number;
  readonly maxSeconds: number;
  /** Deterministic jitter source for tests. Returns [0, 1). */
  readonly random?: () => number;
}

/**
 * Full jitter: `random() * min(max, base * 2^(attempt-1))`.
 *
 * Full rather than equal jitter because every retry here targets the same
 * single upstream from a single process; spreading attempts across the whole
 * window is the cheapest way to avoid walking in lockstep with a rate-limit
 * reset boundary.
 */
export function backoffDelayMs(attempt: number, options: BackoffOptions): number {
  const random = options.random ?? Math.random;
  const exponential = options.baseSeconds * 2 ** Math.max(0, attempt - 1);
  const capped = Math.min(options.maxSeconds, exponential);
  return Math.round(random() * capped * 1000);
}

/**
 * Delay before the next attempt, preferring what the provider told us.
 *
 * A provider's own Retry-After or rate-limit reset is authoritative: guessing
 * shorter just earns another rejection. Our computed backoff is the floor, and
 * the explicit instruction wins when it is longer.
 */
export function nextAttemptDelayMs(
  error: ProviderError,
  attempt: number,
  options: BackoffOptions,
  now: Date = new Date(),
): number {
  const computed = backoffDelayMs(attempt, options);

  if (error.retryAfterSeconds !== undefined) {
    return Math.max(computed, error.retryAfterSeconds * 1000);
  }
  if (error.rateLimitResetAt !== undefined) {
    const untilReset = error.rateLimitResetAt * 1000 - now.getTime();
    // +1s so we do not race the reset boundary and immediately 403 again.
    if (untilReset > 0) return Math.max(computed, untilReset + 1000);
  }
  return computed;
}

/** Backoff for the whole provider after a failed run, for the scheduler. */
export function providerBackoffUntil(
  consecutiveFailures: number,
  options: BackoffOptions,
  now: Date = new Date(),
): Date {
  const delay = backoffDelayMs(consecutiveFailures, options);
  return new Date(now.getTime() + delay);
}
