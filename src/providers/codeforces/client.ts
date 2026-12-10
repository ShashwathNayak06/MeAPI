/**
 * Codeforces API client.
 *
 * The one fully documented, official, auth-free API of the four providers,
 * which is why it goes first in Phase 4: it shakes down the adapter contract
 * without unofficial-endpoint noise.
 *
 * Verified against the live API (see docs/ARCHITECTURE.md F21-F23):
 *   - Every response is `{ "status": "OK", "result": ... }` or
 *     `{ "status": "FAILED", "comment": "..." }`. FAILED arrives with HTTP 200,
 *     so a transport-only check would read failures as success - the same trap
 *     as GitHub's GraphQL.
 *   - No authentication is needed for public data, so there is no credential
 *     to leak here. The handle is the entire configuration.
 *   - Documented limit: no more than one request every two seconds. We space
 *     requests conservatively rather than waiting to be refused, because
 *     Codeforces answers an exceeded limit with a FAILED envelope, not a 429
 *     with Retry-After.
 */
import { ProviderError, type FailureKind } from "../../sync/backoff.ts";

export interface CodeforcesClientOptions {
  readonly baseUrl?: string;
  readonly fetchImpl?: typeof fetch;
  readonly sleep?: (ms: number) => Promise<void>;
  /** Minimum spacing between requests. Documented limit is one per 2s. */
  readonly minIntervalMs?: number;
  readonly maxRetries?: number;
  readonly now?: () => number;
}

const DEFAULT_BASE = "https://codeforces.com/api";

/** Envelope shape, before the payload is validated by a Zod schema. */
interface Envelope {
  status?: string;
  result?: unknown;
  comment?: string;
}

export class CodeforcesClient {
  private readonly baseUrl: string;
  private readonly fetchImpl: typeof fetch;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly minIntervalMs: number;
  private readonly maxRetries: number;
  private readonly now: () => number;

  private lastRequestAt = 0;
  private requestCount = 0;

  constructor(options: CodeforcesClientOptions = {}) {
    this.baseUrl = options.baseUrl ?? DEFAULT_BASE;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.sleep = options.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    // 2.1s rather than exactly 2s: clock skew and request latency make an
    // exact-boundary schedule land just inside the window often enough to
    // matter over a long backfill.
    this.minIntervalMs = options.minIntervalMs ?? 2_100;
    this.maxRetries = options.maxRetries ?? 3;
    this.now = options.now ?? (() => Date.now());
  }

  get stats(): { requests: number } {
    return { requests: this.requestCount };
  }

  /** Spaces requests to respect the documented one-per-two-seconds limit. */
  private async throttle(signal?: AbortSignal): Promise<void> {
    const elapsed = this.now() - this.lastRequestAt;
    const wait = this.minIntervalMs - elapsed;
    if (this.lastRequestAt !== 0 && wait > 0) {
      if (signal?.aborted === true) {
        throw new ProviderError("ABORTED", "Aborted while throttling Codeforces");
      }
      await this.sleep(wait);
    }
    this.lastRequestAt = this.now();
  }

  /**
   * Calls one API method and returns the unwrapped `result`.
   *
   * Classification of a FAILED envelope is done on the comment text, because
   * that is the only signal Codeforces gives: there is no error code field.
   */
  async call<T = unknown>(
    method: string,
    params: Record<string, string | number | undefined> = {},
    options: { signal?: AbortSignal } = {},
  ): Promise<T> {
    const url = new URL(`${this.baseUrl}/${method}`);
    for (const [key, value] of Object.entries(params)) {
      if (value !== undefined) url.searchParams.set(key, String(value));
    }

    let attempt = 0;
    for (;;) {
      attempt += 1;
      await this.throttle(options.signal);
      this.requestCount += 1;

      let response: Response;
      try {
        response = await this.fetchImpl(url.toString(), {
          headers: { accept: "application/json", "user-agent": "meapi-personal-data-api" },
          ...(options.signal !== undefined ? { signal: options.signal } : {}),
        });
      } catch (error) {
        if (options.signal?.aborted === true) {
          throw new ProviderError("ABORTED", "Aborted during Codeforces request", { cause: error });
        }
        if (attempt > this.maxRetries) {
          throw new ProviderError("NETWORK", "Network failure contacting Codeforces", {
            cause: error,
          });
        }
        await this.sleep(backoffMs(attempt));
        continue;
      }

      // Codeforces serves 503 behind its own protection during contests.
      if (response.status >= 500) {
        if (attempt > this.maxRetries) {
          throw new ProviderError("UPSTREAM_5XX", `Codeforces returned HTTP ${response.status}`, {
            status: response.status,
          });
        }
        await this.sleep(backoffMs(attempt));
        continue;
      }

      if (response.status === 403) {
        // Cloudflare interstitial, not a permission problem we can fix.
        throw new ProviderError(
          "FORBIDDEN",
          "Codeforces refused the request (403). This is usually its bot protection, not a credential problem.",
          { status: response.status },
        );
      }

      let body: Envelope;
      try {
        body = (await response.json()) as Envelope;
      } catch (error) {
        if (attempt > this.maxRetries) {
          throw new ProviderError("SCHEMA_DRIFT", "Codeforces returned a non-JSON body", {
            cause: error,
          });
        }
        await this.sleep(backoffMs(attempt));
        continue;
      }

      if (body.status === "OK") {
        if (body.result === undefined) {
          throw new ProviderError("SCHEMA_DRIFT", "Codeforces returned OK with no result");
        }
        return body.result as T;
      }

      // FAILED arrives with HTTP 200; the comment is the only diagnostic.
      const comment = body.comment ?? "no comment";
      const kind = classifyComment(comment);

      if (kind === "RATE_LIMITED" && attempt <= this.maxRetries) {
        // Codeforces gives no Retry-After, so back off on our own schedule.
        await this.sleep(Math.max(this.minIntervalMs, backoffMs(attempt)));
        continue;
      }

      throw new ProviderError(kind, `Codeforces ${method} failed: ${comment}`, {
        status: response.status,
      });
    }
  }
}

/**
 * Maps a FAILED comment onto a failure kind.
 *
 * A missing handle is terminal: retrying cannot conjure the user. A rate-limit
 * complaint is retryable. Anything unrecognised is treated as retryable-unknown
 * rather than terminal, because Codeforces' comments are free text and a new
 * phrasing should not permanently fail a sync.
 */
export function classifyComment(comment: string): FailureKind {
  const text = comment.toLowerCase();
  if (text.includes("not found")) return "NOT_FOUND";
  if (text.includes("limit exceeded") || text.includes("too many requests")) {
    return "RATE_LIMITED";
  }
  if (text.includes("should contain") || text.includes("incorrect")) return "SCHEMA_DRIFT";
  return "UNKNOWN";
}

function backoffMs(attempt: number): number {
  const base = Math.min(16_000, 1_000 * 2 ** (attempt - 1));
  return Math.round(base * (0.5 + Math.random() / 2));
}
