import type { Context } from "hono";
import type { ProviderFreshness } from "../lib/freshness.ts";
import type { AppDeps, AppEnv } from "./types.ts";

export interface ResponseMeta {
  readonly requestId: string;
  readonly generatedAt: string;
  readonly timezone: string;
  readonly freshness?: Record<string, ProviderFreshness>;
  // Mutable on purpose: this is compared against the Zod-inferred response
  // type, and a `readonly string[]` is not assignable to that `string[]`.
  readonly definitions?: string[];
}

/**
 * Builds the `meta` block carried by every success response.
 *
 * `generatedAt` is UTC and `timezone` names the zone used for any local date in
 * the payload, so a consumer never has to guess which calendar a date belongs
 * to (requirement 1).
 */
export function buildMeta(
  c: Context<AppEnv>,
  deps: AppDeps,
  extra: {
    freshness?: Record<string, ProviderFreshness>;
    definitions?: string[];
  } = {},
): ResponseMeta {
  const now = deps.now?.() ?? new Date();
  return {
    requestId: c.get("requestId") ?? "unknown",
    generatedAt: now.toISOString(),
    timezone: deps.env.APP_TIMEZONE,
    ...(extra.freshness !== undefined ? { freshness: extra.freshness } : {}),
    ...(extra.definitions !== undefined ? { definitions: extra.definitions } : {}),
  };
}
