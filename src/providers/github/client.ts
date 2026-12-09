/**
 * GitHub REST + GraphQL client.
 *
 * Verified behaviours this is built around (see docs/ARCHITECTURE.md F1-F3,
 * F16-F18):
 *   - REST: 5,000 requests/hour authenticated; quota in `x-ratelimit-remaining`
 *     and `x-ratelimit-reset`. We self-throttle from those headers rather than
 *     waiting to be refused.
 *   - 403 is overloaded: primary rate limit (remaining: 0), secondary/abuse
 *     limit (retry-after present), or a genuine permission failure. Only the
 *     first two are retryable - retrying a permission failure burns quota for
 *     an identical result.
 *   - GraphQL returns HTTP 200 with an `errors` array, so a transport-only
 *     error check would treat failures as success.
 *
 * `fetchImpl` is injectable so every test is deterministic and offline. The
 * token is read once into a private field and never logged; the only place it
 * appears is the Authorization header.
 */
import { classifyHttpStatus, ProviderError } from "../../sync/backoff.ts";

export interface GitHubClientOptions {
  readonly token: string;
  readonly userAgent?: string;
  readonly baseUrl?: string;
  readonly graphqlUrl?: string;
  readonly fetchImpl?: typeof fetch;
  readonly maxRetries?: number;
  /** Injected in tests so retries do not really sleep. */
  readonly sleep?: (ms: number) => Promise<void>;
  /**
   * Pause when fewer than this many requests remain, until the window resets.
   * Leaves headroom so a concurrent manual sync is not starved.
   */
  readonly rateLimitFloor?: number;
  readonly onRateLimit?: (info: RateLimitInfo) => void;
}

export interface RateLimitInfo {
  readonly remaining: number;
  readonly limit: number;
  readonly resetAt: Date;
  readonly resource: string;
}

export interface RestResponse<T> {
  readonly data: T;
  readonly rateLimit: RateLimitInfo | null;
  /** Parsed `rel="next"` from the Link header, when present. */
  readonly nextUrl: string | null;
}

const DEFAULT_BASE = "https://api.github.com";
const DEFAULT_GRAPHQL = "https://api.github.com/graphql";

export class GitHubClient {
  private readonly token: string;
  private readonly baseUrl: string;
  private readonly graphqlUrl: string;
  private readonly fetchImpl: typeof fetch;
  private readonly userAgent: string;
  private readonly maxRetries: number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly rateLimitFloor: number;
  private readonly onRateLimit: ((info: RateLimitInfo) => void) | undefined;

  private lastRateLimit: RateLimitInfo | null = null;
  private requestCount = 0;

  constructor(options: GitHubClientOptions) {
    this.token = options.token;
    this.baseUrl = options.baseUrl ?? DEFAULT_BASE;
    this.graphqlUrl = options.graphqlUrl ?? DEFAULT_GRAPHQL;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.userAgent = options.userAgent ?? "meapi-personal-data-api";
    this.maxRetries = options.maxRetries ?? 4;
    this.sleep = options.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.rateLimitFloor = options.rateLimitFloor ?? 50;
    this.onRateLimit = options.onRateLimit;
  }

  get stats(): { requests: number; rateLimit: RateLimitInfo | null } {
    return { requests: this.requestCount, rateLimit: this.lastRateLimit };
  }

  private headers(extra: Record<string, string> = {}): Headers {
    const headers = new Headers({
      // The ONLY place the token is used. Never logged, never serialised.
      authorization: `Bearer ${this.token}`,
      accept: "application/vnd.github+json",
      "x-github-api-version": "2022-11-28",
      "user-agent": this.userAgent,
      ...extra,
    });
    return headers;
  }

  /** Blocks before a request when the remaining quota is nearly exhausted. */
  private async respectRateLimit(signal?: AbortSignal): Promise<void> {
    const info = this.lastRateLimit;
    if (info === null || info.remaining > this.rateLimitFloor) return;

    const waitMs = info.resetAt.getTime() - Date.now() + 1_000;
    if (waitMs <= 0) return;
    this.onRateLimit?.(info);
    if (isAborted(signal)) throw new ProviderError("ABORTED", "Aborted while throttling");
    await this.sleep(waitMs);
  }

  private readRateLimit(headers: Headers): RateLimitInfo | null {
    const remaining = headers.get("x-ratelimit-remaining");
    const limit = headers.get("x-ratelimit-limit");
    const reset = headers.get("x-ratelimit-reset");
    if (remaining === null || reset === null) return null;

    const info: RateLimitInfo = {
      remaining: Number(remaining),
      limit: limit === null ? 0 : Number(limit),
      resetAt: new Date(Number(reset) * 1000),
      resource: headers.get("x-ratelimit-resource") ?? "core",
    };
    this.lastRateLimit = info;
    return info;
  }

  private async send(
    url: string,
    init: RequestInit,
    signal?: AbortSignal,
  ): Promise<Response> {
    let attempt = 0;
    for (;;) {
      attempt += 1;
      if (isAborted(signal)) throw new ProviderError("ABORTED", "Aborted before request");
      await this.respectRateLimit(signal);

      this.requestCount += 1;
      let response: Response;
      try {
        response = await this.fetchImpl(url, {
          ...init,
          ...(signal !== undefined ? { signal } : {}),
        });
      } catch (error) {
        if (isAborted(signal)) {
          throw new ProviderError("ABORTED", "Aborted during request", { cause: error });
        }
        // DNS failure, connection reset, TLS error - all transient-shaped.
        if (attempt > this.maxRetries) {
          throw new ProviderError("NETWORK", `Network failure contacting GitHub`, {
            cause: error,
          });
        }
        await this.sleep(backoffMs(attempt));
        continue;
      }

      this.readRateLimit(response.headers);

      if (response.ok) return response;

      const kind = classifyHttpStatus(response.status, response.headers);
      const retryAfter = response.headers.get("retry-after");
      const reset = response.headers.get("x-ratelimit-reset");

      const error = new ProviderError(kind, githubErrorMessage(response.status, kind), {
        status: response.status,
        ...(retryAfter !== null ? { retryAfterSeconds: Number(retryAfter) } : {}),
        ...(reset !== null ? { rateLimitResetAt: Number(reset) } : {}),
      });

      // Terminal statuses are thrown immediately; the caller decides what a
      // 404 or an empty repository means (usually: skip that resource).
      if (
        kind === "UNAUTHORIZED" ||
        kind === "FORBIDDEN" ||
        kind === "NOT_FOUND" ||
        kind === "RESOURCE_EMPTY"
      ) {
        throw error;
      }
      if (attempt > this.maxRetries) throw error;

      const waitMs =
        error.retryAfterSeconds !== undefined
          ? error.retryAfterSeconds * 1000
          : error.rateLimitResetAt !== undefined
            ? Math.max(0, error.rateLimitResetAt * 1000 - Date.now()) + 1_000
            : backoffMs(attempt);
      await this.sleep(waitMs);
    }
  }

  async rest<T>(
    pathOrUrl: string,
    options: { query?: Record<string, string | number | undefined>; signal?: AbortSignal } = {},
  ): Promise<RestResponse<T>> {
    const url = this.buildUrl(pathOrUrl, options.query);
    const response = await this.send(url, { method: "GET", headers: this.headers() }, options.signal);

    const data = (await response.json()) as T;
    return {
      data,
      rateLimit: this.lastRateLimit,
      nextUrl: parseNextLink(response.headers.get("link")),
    };
  }

  /**
   * Walks a REST collection via the Link header.
   *
   * Follows `rel="next"` rather than incrementing `page`: GitHub's own docs
   * treat the Link header as authoritative, and page arithmetic breaks on
   * endpoints that cap total results.
   */
  async *restPaginate<T>(
    path: string,
    options: {
      query?: Record<string, string | number | undefined>;
      signal?: AbortSignal;
      maxPages?: number;
    } = {},
  ): AsyncGenerator<{ items: T[]; page: number; nextUrl: string | null }> {
    let url: string | null = this.buildUrl(path, { per_page: 100, ...options.query });
    let page = 0;
    const maxPages = options.maxPages ?? Number.POSITIVE_INFINITY;

    while (url !== null && page < maxPages) {
      page += 1;
      const response = await this.send(
        url,
        { method: "GET", headers: this.headers() },
        options.signal,
      );
      const items = (await response.json()) as T[];
      const nextUrl = parseNextLink(response.headers.get("link"));
      yield { items: Array.isArray(items) ? items : [], page, nextUrl };
      url = nextUrl;
    }
  }

  /**
   * Executes a GraphQL query.
   *
   * GraphQL answers with HTTP 200 even for errors, so the `errors` array is
   * checked explicitly. A `RATE_LIMITED` type there is retryable; anything
   * else is schema drift or a permission problem and must not be retried.
   */
  async graphql<T>(
    query: string,
    variables: Record<string, unknown> = {},
    options: { signal?: AbortSignal } = {},
  ): Promise<T> {
    const response = await this.send(
      this.graphqlUrl,
      {
        method: "POST",
        headers: this.headers({ "content-type": "application/json" }),
        body: JSON.stringify({ query, variables }),
      },
      options.signal,
    );

    const body = (await response.json()) as {
      data?: T;
      errors?: Array<{ type?: string; message: string; path?: unknown[] }>;
    };

    if (body.errors !== undefined && body.errors.length > 0) {
      const first = body.errors[0];
      const type = first?.type ?? "";
      const message = body.errors.map((e) => e.message).join("; ");

      if (type === "RATE_LIMITED") {
        throw new ProviderError("RATE_LIMITED", `GraphQL rate limited: ${message}`);
      }
      if (type === "FORBIDDEN" || type === "INSUFFICIENT_SCOPES") {
        throw new ProviderError("FORBIDDEN", `GraphQL forbidden: ${message}`);
      }
      if (type === "NOT_FOUND") {
        throw new ProviderError("NOT_FOUND", `GraphQL not found: ${message}`);
      }
      // An unrecognised GraphQL error usually means the query no longer
      // matches the schema. Retrying cannot fix that.
      throw new ProviderError("SCHEMA_DRIFT", `GraphQL error: ${message}`);
    }

    if (body.data === undefined) {
      throw new ProviderError("SCHEMA_DRIFT", "GraphQL response contained no data");
    }
    return body.data;
  }

  private buildUrl(
    pathOrUrl: string,
    query: Record<string, string | number | undefined> = {},
  ): string {
    const url = pathOrUrl.startsWith("http")
      ? new URL(pathOrUrl)
      : new URL(`${this.baseUrl}${pathOrUrl}`);
    for (const [key, value] of Object.entries(query)) {
      if (value !== undefined) url.searchParams.set(key, String(value));
    }
    return url.toString();
  }
}

/**
 * Reads `aborted` through a call so TypeScript cannot carry a stale narrowing
 * across an await. `signal.aborted` is a readonly boolean, so an inline check
 * early in a loop makes every later check look unreachable to the compiler
 * even though the value genuinely changes.
 */
function isAborted(signal: AbortSignal | undefined): boolean {
  return signal !== undefined && signal.aborted;
}

function backoffMs(attempt: number): number {
  // Local transport retries: short, jittered, capped. Capability-level backoff
  // is the engine's job.
  const base = Math.min(8_000, 500 * 2 ** (attempt - 1));
  return Math.round(base * (0.5 + Math.random() / 2));
}

function githubErrorMessage(status: number, kind: string): string {
  switch (kind) {
    case "UNAUTHORIZED":
      return "GitHub rejected the token (401). Check GITHUB_TOKEN is valid and not expired.";
    case "FORBIDDEN":
      return "GitHub returned 403 without a rate-limit signal: the token lacks a required permission.";
    case "NOT_FOUND":
      return "GitHub returned 404: the resource is missing, renamed, transferred, or not visible to this token.";
    case "RESOURCE_EMPTY":
      return "GitHub returned 409: the repository has no commits yet.";
    case "RATE_LIMITED":
      return "GitHub primary rate limit exhausted.";
    case "SECONDARY_RATE_LIMITED":
      return "GitHub secondary (abuse) rate limit triggered.";
    default:
      return `GitHub request failed with HTTP ${status}.`;
  }
}

/** Extracts `rel="next"` from a Link header. */
export function parseNextLink(link: string | null): string | null {
  if (link === null || link.length === 0) return null;
  for (const part of link.split(",")) {
    const match = /<([^>]+)>\s*;\s*rel="([^"]+)"/.exec(part.trim());
    if (match?.[2] === "next" && match[1] !== undefined) return match[1];
  }
  return null;
}
