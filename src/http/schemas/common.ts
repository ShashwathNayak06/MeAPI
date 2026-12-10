/**
 * Shared response schemas.
 *
 * Every success response is { data, meta } and every failure is { error }, so
 * clients can be written once. `meta.freshness` is mandatory on anything backed
 * by synced data - that is the contract that keeps a stale answer honest.
 */
import { z } from "@hono/zod-openapi";

export const ProviderSchema = z
  .enum(["GITHUB", "LEETCODE", "CODEFORCES", "WAKATIME"])
  .openapi({ example: "GITHUB" });

export const DataStatusSchema = z
  .enum([
    "OK",
    "NO_ACTIVITY",
    "NO_DATA",
    "PARTIAL",
    "NEVER_SYNCED",
    "NOT_CONFIGURED",
    "PROVIDER_UNAVAILABLE",
  ])
  .openapi({
    description:
      "Completeness of the answer. NO_ACTIVITY means a true zero; NO_DATA " +
      "means unknown and is never rendered as zero.",
    example: "OK",
  });

export const CoverageSchema = z
  .object({
    earliestSyncedDate: z.string().nullable().openapi({ example: "2024-01-01" }),
    latestSyncedDate: z.string().nullable().openapi({ example: "2026-12-08" }),
    backfillCompleted: z.boolean(),
    historyLimitReason: z.string().nullable().openapi({
      example: "WakaTime free plan restricts historical ranges",
    }),
    limitations: z
      .array(z.object({ code: z.string(), detail: z.string() }))
      .openapi({
        description:
          "Caveats about what this coverage means. A fully covered range can " +
          "still be incomplete - e.g. DEFAULT_BRANCH_ONLY, " +
          "SEARCH_WINDOW_SATURATED, REPOSITORY_INACCESSIBLE.",
      }),
  })
  .openapi("Coverage");

export const FreshnessSchema = z
  .object({
    status: z
      .enum(["FRESH", "STALE", "DEGRADED", "NEVER_SYNCED", "NOT_CONFIGURED"])
      .openapi({ example: "FRESH" }),
    lastSuccessfulSyncAt: z.string().nullable(),
    ageSeconds: z.number().int().nullable(),
    staleness: z.number().nullable().openapi({
      description: "Age as a multiple of the provider's sync interval; >1 is overdue.",
    }),
    syncIntervalMinutes: z.number().int().nullable(),
    consecutiveFailures: z.number().int(),
    coverage: CoverageSchema.nullable(),
  })
  .openapi("Freshness");

export const MetaSchema = z
  .object({
    requestId: z.string().openapi({ example: "4e2f8c1a-0b7d-4a5e-9c3f-1d2b3a4c5d6e" }),
    generatedAt: z.string().openapi({ example: "2026-12-08T14:30:00.000Z" }),
    timezone: z.string().openapi({
      description: "IANA zone used for every local date in this response.",
      example: "Asia/Kolkata",
    }),
    freshness: z.record(z.string(), FreshnessSchema).optional(),
    definitions: z
      .array(z.string())
      .optional()
      .openapi({
        description: "Metric keys used, as documented in docs/METRICS.md.",
        example: ["github.commits.count"],
      }),
  })
  .openapi("Meta");

export const ErrorSchema = z
  .object({
    error: z.object({
      code: z.string().openapi({ example: "UNAUTHORIZED" }),
      message: z.string().openapi({ example: "A valid API key is required" }),
      details: z
        .array(z.object({ field: z.string().optional(), message: z.string() }))
        .optional(),
      requestId: z.string(),
    }),
  })
  .openapi("Error");

/** Wraps a payload schema in the standard envelope. */
export function envelope<T extends z.ZodType>(data: T) {
  return z.object({ data, meta: MetaSchema });
}

export const HealthSchema = z
  .object({
    status: z.enum(["ok", "degraded", "down"]).openapi({ example: "ok" }),
    version: z.string().openapi({ example: "0.2.0" }),
    uptimeSeconds: z.number().int(),
    timezone: z.string().openapi({ example: "Asia/Kolkata" }),
    /** Canonical server time, always UTC (requirement 1). */
    serverTimeUtc: z.string().openapi({ example: "2026-12-08T14:30:00.000Z" }),
    localDate: z.string().openapi({
      description: "Today's date in the configured timezone.",
      example: "2026-12-08",
    }),
    database: z.object({
      status: z.enum(["up", "down"]),
      latencyMs: z.number().int(),
      migrationsApplied: z.number().int().nullable(),
    }),
  })
  .openapi("Health");

export const ProfileSchema = z
  .object({
    displayName: z.string().openapi({ example: "Shashwath" }),
    headline: z.string().nullable(),
    bio: z.string().nullable(),
    email: z.string().nullable(),
    avatarUrl: z.string().nullable(),
    locationLabel: z.string().nullable(),
    websiteUrl: z.string().nullable(),
    timezone: z.string().openapi({ example: "Asia/Kolkata" }),
    createdAt: z.string(),
    updatedAt: z.string(),
  })
  .openapi("Profile");

export const IntegrationSchema = z
  .object({
    provider: ProviderSchema,
    enabled: z.boolean().openapi({
      description:
        "The effective switch the scheduler reads. Prefer `state`: a false " +
        "here has four different causes needing four different responses.",
    }),
    state: z
      .enum(["ENABLED", "DISABLED_BY_OWNER", "CONFIGURATION_REMOVED", "NEVER_CONFIGURED"])
      .openapi({
        description:
          "Why this provider is or is not syncing. NEVER_CONFIGURED means no " +
          "credentials have been seen and nothing is wrong. " +
          "CONFIGURATION_REMOVED means it was configured and is not now - the " +
          "data it already synced is still real and still served. " +
          "DISABLED_BY_OWNER is a deliberate decision that no re-seed undoes.",
      }),
    stateReason: z.string().nullable(),
    schedulable: z.boolean().openapi({
      description: "Whether the scheduler will run this provider.",
    }),
    configured: z.boolean().openapi({
      description: "Whether credentials/handle are present in the environment.",
    }),
    externalUsername: z.string().nullable(),
    syncIntervalMinutes: z.number().int(),
    capabilities: z.array(z.string()).openapi({ example: ["commits", "repositories"] }),
    freshness: FreshnessSchema,
    coverageGaps: z.array(
      z.object({
        capability: z.string(),
        startDate: z.string(),
        endDate: z.string(),
        reason: z.string(),
        detail: z.string().nullable(),
      }),
    ),
    /**
     * Reported next to the gaps because the two are read together and the
     * wrong inference is the obvious one.
     */
    gapsProveCompleteness: z.literal(false).openapi({
      description:
        "ALWAYS false. An empty `coverageGaps` array does NOT mean the " +
        "history is complete. A gap is only recorded where something was " +
        "detected as missing, and detection depends on the provider " +
        "admitting it: WakaTime answers HTTP 200 with zero-filled days for " +
        "dates before the account existed, LeetCode simply never serves more " +
        "than its 20 most recent accepted submissions, and GitHub aggregates " +
        "private activity without itemising it. Read " +
        "`freshness.coverage.earliestSyncedDate`, `backfillCompleted` and " +
        "`freshness.coverage.limitations` to know what is actually held.",
    }),
  })
  .openapi("Integration");
