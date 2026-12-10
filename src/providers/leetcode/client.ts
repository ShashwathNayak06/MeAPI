/**
 * LeetCode GraphQL client.
 *
 * Public profile queries only. Deliberately NOT implemented:
 *   - no session cookie or CSRF token is ever sent, so no authenticated-only
 *     data is reachable and no mutation is possible
 *   - no attempt to work around rate limiting, Cloudflare, or any bot check:
 *     a 403 is reported as terminal, not retried behind a different disguise
 *
 * The polite parts are deliberate too: requests are spaced out, a plain
 * identifying User-Agent is sent, and a 429 is honoured rather than hammered.
 *
 * GraphQL answers HTTP 200 with an `errors` array, so the envelope is always
 * inspected - the same trap as GitHub and Codeforces.
 */
import { ProviderError } from "../../sync/backoff.ts";

export interface LeetCodeClientOptions {
  readonly endpoint?: string;
  readonly fetchImpl?: typeof fetch;
  readonly sleep?: (ms: number) => Promise<void>;
  /** Minimum spacing between requests. LeetCode publishes no limit. */
  readonly minIntervalMs?: number;
  readonly maxRetries?: number;
  readonly now?: () => number;
}

const DEFAULT_ENDPOINT = "https://leetcode.com/graphql";

export class LeetCodeClient {
  private readonly endpoint: string;
  private readonly fetchImpl: typeof fetch;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly minIntervalMs: number;
  private readonly maxRetries: number;
  private readonly now: () => number;

  private lastRequestAt = 0;
  private requestCount = 0;

  constructor(options: LeetCodeClientOptions = {}) {
    this.endpoint = options.endpoint ?? DEFAULT_ENDPOINT;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.sleep = options.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    // LeetCode documents no rate limit, which is a reason to be conservative
    // rather than permissive: an undocumented limit is still a limit.
    this.minIntervalMs = options.minIntervalMs ?? 1_200;
    this.maxRetries = options.maxRetries ?? 3;
    this.now = options.now ?? (() => Date.now());
  }

  get stats(): { requests: number } {
    return { requests: this.requestCount };
  }

  private async throttle(signal?: AbortSignal): Promise<void> {
    const elapsed = this.now() - this.lastRequestAt;
    const wait = this.minIntervalMs - elapsed;
    if (this.lastRequestAt !== 0 && wait > 0) {
      if (signal?.aborted === true) {
        throw new ProviderError("ABORTED", "Aborted while throttling LeetCode");
      }
      await this.sleep(wait);
    }
    this.lastRequestAt = this.now();
  }

  async graphql<T = unknown>(
    query: string,
    variables: Record<string, unknown> = {},
    options: { signal?: AbortSignal } = {},
  ): Promise<T> {
    let attempt = 0;
    for (;;) {
      attempt += 1;
      await this.throttle(options.signal);
      this.requestCount += 1;

      let response: Response;
      try {
        response = await this.fetchImpl(this.endpoint, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            accept: "application/json",
            // LeetCode's GraphQL rejects requests without a Referer. This is
            // the header its own site sends; it is not a credential and not a
            // bypass of anything.
            referer: "https://leetcode.com",
            "user-agent": "meapi-personal-data-api",
          },
          body: JSON.stringify({ query, variables }),
          ...(options.signal !== undefined ? { signal: options.signal } : {}),
        });
      } catch (error) {
        if (options.signal?.aborted === true) {
          throw new ProviderError("ABORTED", "Aborted during LeetCode request", { cause: error });
        }
        if (attempt > this.maxRetries) {
          throw new ProviderError("NETWORK", "Network failure contacting LeetCode", {
            cause: error,
          });
        }
        await this.sleep(backoffMs(attempt));
        continue;
      }

      if (response.status === 429) {
        const retryAfter = response.headers.get("retry-after");
        if (attempt > this.maxRetries) {
          throw new ProviderError("RATE_LIMITED", "LeetCode rate limited this client", {
            status: 429,
            ...(retryAfter !== null ? { retryAfterSeconds: Number(retryAfter) } : {}),
          });
        }
        // Honour the server's own instruction when it gives one.
        await this.sleep(
          retryAfter !== null ? Number(retryAfter) * 1000 : backoffMs(attempt) * 2,
        );
        continue;
      }

      if (response.status === 403) {
        // Bot protection or a blocked client. Terminal on purpose: retrying
        // behind a different guise is exactly what we must not do.
        throw new ProviderError(
          "FORBIDDEN",
          "LeetCode refused the request (403). This is its bot protection; the " +
            "adapter does not attempt to work around it.",
          { status: 403 },
        );
      }

      if (response.status >= 500) {
        if (attempt > this.maxRetries) {
          throw new ProviderError("UPSTREAM_5XX", `LeetCode returned HTTP ${response.status}`, {
            status: response.status,
          });
        }
        await this.sleep(backoffMs(attempt));
        continue;
      }

      if (!response.ok) {
        throw new ProviderError("UNKNOWN", `LeetCode returned HTTP ${response.status}`, {
          status: response.status,
        });
      }

      let body: { data?: T; errors?: Array<{ message?: string }> };
      try {
        body = (await response.json()) as typeof body;
      } catch (error) {
        // An HTML body where JSON was expected usually means an interstitial.
        throw new ProviderError("SCHEMA_DRIFT", "LeetCode returned a non-JSON body", {
          cause: error,
        });
      }

      if (body.errors !== undefined && body.errors.length > 0) {
        const message = body.errors.map((e) => e.message ?? "unknown").join("; ");
        // LeetCode's GraphQL errors carry no machine-readable type, so the
        // text is all there is to go on.
        const lower = message.toLowerCase();
        if (lower.includes("too many") || lower.includes("rate limit")) {
          throw new ProviderError("RATE_LIMITED", `LeetCode rate limited: ${message}`);
        }
        if (lower.includes("authentication") || lower.includes("permission")) {
          throw new ProviderError("FORBIDDEN", `LeetCode refused: ${message}`);
        }
        // Most likely the undocumented schema moved under us.
        throw new ProviderError("SCHEMA_DRIFT", `LeetCode GraphQL error: ${message}`);
      }

      if (body.data === undefined) {
        throw new ProviderError("SCHEMA_DRIFT", "LeetCode response contained no data");
      }
      return body.data;
    }
  }
}

function backoffMs(attempt: number): number {
  const base = Math.min(20_000, 1_500 * 2 ** (attempt - 1));
  return Math.round(base * (0.5 + Math.random() / 2));
}
