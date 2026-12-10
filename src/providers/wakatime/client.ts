/**
 * WakaTime REST client.
 *
 * ---------------------------------------------------------------------------
 * AUTHENTICATION: personal OAuth token, NOT the plugin API key
 * ---------------------------------------------------------------------------
 * Verified live on 2026-12-10 (F30). Since 2026-11-01 WakaTime restricts API
 * keys to editor plugins - they are write credentials for sending heartbeats -
 * and every read endpoint answers HTTP 403 with:
 *
 *   "API Keys are only for plugins, use your personal oauth token
 *    (https://wakatime.com/oauth) instead."
 *
 * Measured across four encodings (`Basic b64(key)`, `Basic b64(key:)`,
 * `Bearer key`, `?api_key=`) and five endpoints: all four are refused, and
 * `Bearer <api key>` gives 401 rather than 403, which confirms Bearer is the
 * accepted scheme and the credential is simply the wrong kind. The published
 * docs at /developers still describe Basic-auth API keys, so the documentation
 * is stale relative to the live service - this is the reason the adapter
 * diagnoses the case explicitly instead of surfacing a bare 403 that would
 * look like an expired secret.
 *
 * Nothing here tries to work around that: a plugin key is never sent to a read
 * endpoint, because it would not work and because using a write credential for
 * reads is not a thing to automate.
 *
 * The Authorization header is built at call time and never logged; errors carry
 * status codes and the provider's own message text, which contains no secret.
 */
import { ProviderError } from "../../sync/backoff.ts";

export const WAKATIME_BASE_URL = "https://wakatime.com/api/v1";

/** The live 403 text, matched case-insensitively on its stable substring. */
const PLUGIN_KEY_REFUSAL = /api keys are only for plugins/i;

export interface WakaTimeClientOptions {
  /** Personal OAuth token (`waka_tok_...`). */
  readonly token: string;
  readonly baseUrl?: string;
  readonly fetchImpl?: typeof fetch;
  readonly sleep?: (ms: number) => Promise<void>;
  /** Minimum spacing between requests. */
  readonly minIntervalMs?: number;
  readonly maxRetries?: number;
  readonly now?: () => number;
}

export class WakaTimeClient {
  private readonly token: string;
  private readonly baseUrl: string;
  private readonly fetchImpl: typeof fetch;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly minIntervalMs: number;
  private readonly maxRetries: number;
  private readonly now: () => number;

  private readonly rejectIfPluginKey: boolean;
  private lastRequestAt = 0;
  private requestCount = 0;

  constructor(options: WakaTimeClientOptions) {
    this.token = options.token;
    // Refuse up front rather than sending a write credential to a read
    // endpoint. Verified live: `Bearer <plugin key>` answers 401 "Unauthorized"
    // with no explanation, while the plugin-specific 403 text appears only on
    // the Basic-auth path - so without this guard the operator would be told
    // "expired or revoked" about a credential that is neither (F31).
    this.rejectIfPluginKey = looksLikePluginApiKey(options.token);
    this.baseUrl = options.baseUrl ?? WAKATIME_BASE_URL;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.sleep = options.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    // Documented guidance is "fewer than 10 requests per second averaged over
    // any 5 minute period". 250ms is comfortably inside that; a personal
    // backfill has no reason to run near anyone's limit.
    this.minIntervalMs = options.minIntervalMs ?? 250;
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
        throw new ProviderError("ABORTED", "Aborted while throttling WakaTime");
      }
      await this.sleep(wait);
    }
    this.lastRequestAt = this.now();
  }

  /**
   * GETs a path under /api/v1 and returns the parsed body.
   *
   * `query` values are URL-encoded; the token travels in the header only, so it
   * never lands in a URL that might be logged by an intermediary.
   */
  async get<T = unknown>(
    path: string,
    query: Record<string, string> = {},
    options: { signal?: AbortSignal } = {},
  ): Promise<T> {
    if (this.rejectIfPluginKey) throw pluginKeyError(undefined);

    const url = new URL(`${this.baseUrl}${path}`);
    for (const [key, value] of Object.entries(query)) url.searchParams.set(key, value);

    let attempt = 0;
    for (;;) {
      attempt += 1;
      await this.throttle(options.signal);
      this.requestCount += 1;

      let response: Response;
      try {
        response = await this.fetchImpl(url.toString(), {
          headers: {
            // Bearer, never Basic: see the header comment.
            authorization: `Bearer ${this.token}`,
            accept: "application/json",
            "user-agent": "meapi-personal-data-api",
          },
          ...(options.signal !== undefined ? { signal: options.signal } : {}),
        });
      } catch (error) {
        if (options.signal?.aborted === true) {
          throw new ProviderError("ABORTED", "Aborted during WakaTime request", { cause: error });
        }
        if (attempt > this.maxRetries) {
          throw new ProviderError("NETWORK", "Network failure contacting WakaTime", {
            cause: error,
          });
        }
        await this.sleep(backoffMs(attempt));
        continue;
      }

      if (response.status === 429) {
        const retryAfter = response.headers.get("retry-after");
        if (attempt > this.maxRetries) {
          throw new ProviderError("RATE_LIMITED", "WakaTime rate limited this client", {
            status: 429,
            ...(retryAfter !== null ? { retryAfterSeconds: Number(retryAfter) } : {}),
          });
        }
        await this.sleep(
          retryAfter !== null ? Number(retryAfter) * 1000 : backoffMs(attempt) * 2,
        );
        continue;
      }

      if (response.status >= 500) {
        if (attempt > this.maxRetries) {
          throw new ProviderError("UPSTREAM_5XX", `WakaTime returned HTTP ${response.status}`, {
            status: response.status,
          });
        }
        await this.sleep(backoffMs(attempt));
        continue;
      }

      const text = await response.text();
      let body: unknown;
      try {
        body = text === "" ? {} : JSON.parse(text);
      } catch {
        body = undefined;
      }
      const message = extractMessage(body);

      if (!response.ok) {
        throw classifyFailure(response.status, message, path);
      }

      if (body === undefined) {
        throw new ProviderError("SCHEMA_DRIFT", "WakaTime returned a non-JSON body", {
          status: response.status,
        });
      }
      return body as T;
    }
  }
}

/** Pulls WakaTime's own message out of `error`, `errors` or `message`. */
function extractMessage(body: unknown): string {
  if (body === null || typeof body !== "object") return "";
  const record = body as Record<string, unknown>;
  if (typeof record["error"] === "string") return record["error"];
  if (typeof record["message"] === "string") return record["message"];
  const errors = record["errors"];
  if (Array.isArray(errors)) {
    return errors.map((entry) => (typeof entry === "string" ? entry : JSON.stringify(entry))).join("; ");
  }
  if (errors !== null && typeof errors === "object") return JSON.stringify(errors);
  return "";
}

/**
 * Maps an HTTP failure onto a classified, actionable ProviderError.
 *
 * The distinctions matter because they lead to different operator actions:
 * a wrong credential TYPE needs a different token, an expired token needs
 * re-issuing, and a plan restriction needs neither - it is a permanent
 * property of the account that should be recorded as a coverage limitation
 * rather than retried.
 */
export function classifyFailure(
  status: number,
  message: string,
  path: string,
): ProviderError {
  if (status === 403 && PLUGIN_KEY_REFUSAL.test(message)) return pluginKeyError(status);

  if (status === 401) {
    return new ProviderError(
      "UNAUTHORIZED",
      `WakaTime rejected the token (401) on ${path}. It is missing, expired or ` +
        `revoked; re-issue a personal OAuth token at https://wakatime.com/oauth.`,
      { status },
    );
  }

  if (status === 402) {
    // Payment Required is how WakaTime says "your plan does not include this".
    // Terminal and not a defect: it is a permanent property of the account,
    // recorded as a PLAN_RESTRICTED coverage limitation by the caller.
    return new ProviderError(
      "FORBIDDEN",
      `WakaTime plan restriction (402) on ${path}: ${message || "not included in this plan"}`,
      { status },
    );
  }

  if (status === 403) {
    return new ProviderError(
      "FORBIDDEN",
      `WakaTime refused the request (403) on ${path}: ${message || "forbidden"}`,
      { status },
    );
  }

  if (status === 404) {
    return new ProviderError("NOT_FOUND", `WakaTime has no ${path} (404)`, { status });
  }

  return new ProviderError("UNKNOWN", `WakaTime returned HTTP ${status} on ${path}: ${message}`, {
    status,
  });
}

/**
 * The one diagnosis worth getting right, so both callers share it.
 *
 * UNAUTHORIZED is terminal by classification (src/sync/backoff.ts), so naming
 * that kind is what stops the engine retrying something no retry can fix.
 */
function pluginKeyError(status: number | undefined): ProviderError {
  return new ProviderError(
    "UNAUTHORIZED",
    "The configured WakaTime credential is a plugin API key, which is " +
      "write-only and valid only inside editor plugins. The REST API needs a " +
      "PERSONAL OAUTH TOKEN (`waka_tok_...`): create one at " +
      "https://wakatime.com/oauth and set WAKATIME_OAUTH_TOKEN. This is not an " +
      "expired or revoked secret, and no retry or alternative encoding will " +
      "change the answer - so the request is not sent at all.",
    status === undefined ? {} : { status },
  );
}

/** True when the configured value looks like a plugin API key, not a token. */
export function looksLikePluginApiKey(value: string): boolean {
  // Plugin keys are `waka_` + a UUID; personal OAuth tokens are `waka_tok_`.
  return /^waka_(?!tok_)/.test(value.trim());
}

function backoffMs(attempt: number): number {
  const base = Math.min(20_000, 1_000 * 2 ** (attempt - 1));
  return Math.round(base * (0.5 + Math.random() / 2));
}
