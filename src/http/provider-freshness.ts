/**
 * Freshness and completeness for any provider.
 *
 * Extracted when Codeforces arrived: the GitHub routes had grown their own
 * copy, and a second one would have guaranteed the two drifted. Every provider
 * endpoint uses this, so no response can quietly omit provenance.
 */
import type { GapState } from "../lib/completeness.ts";
import { resolveCompleteness, type CompletenessResult } from "../lib/completeness.ts";
import { describeFreshness, type ProviderFreshness } from "../lib/freshness.ts";
import { dbDateToLocalDate, todayLocalDate, type LocalDate } from "../lib/time.ts";
import type { Provider } from "../generated/prisma/enums.ts";
import type { AppDeps } from "./types.ts";

/** Reads the JSONB limitations array defensively. */
export function parseLimitations(value: unknown): Array<{ code: string; detail: string }> {
  if (!Array.isArray(value)) return [];
  const out: Array<{ code: string; detail: string }> = [];
  for (const entry of value) {
    if (entry !== null && typeof entry === "object") {
      const record = entry as Record<string, unknown>;
      if (typeof record["code"] === "string" && typeof record["detail"] === "string") {
        out.push({ code: record["code"], detail: record["detail"] });
      }
    }
  }
  return out;
}

export interface ProviderContext {
  readonly freshness: Record<string, ProviderFreshness>;
  readonly gaps: GapState[];
  readonly coverageFrom: LocalDate | null;
  readonly coverageTo: LocalDate | null;
  /** Whether credentials/handle are present for this provider right now. */
  readonly configured: boolean;
}

/** Which env var(s) make a provider usable. Presence only, never values. */
function isConfigured(deps: AppDeps, provider: Provider): boolean {
  switch (provider) {
    case "GITHUB":
      return deps.env.GITHUB_USERNAME !== undefined && deps.env.GITHUB_TOKEN !== undefined;
    case "CODEFORCES":
      return deps.env.CODEFORCES_HANDLE !== undefined;
    case "LEETCODE":
      return deps.env.LEETCODE_USERNAME !== undefined;
    case "WAKATIME":
      // The OAuth token, not the plugin API key: the REST API rejects the
      // latter outright (F30), so its presence is not configuration.
      return deps.env.WAKATIME_OAUTH_TOKEN !== undefined;
    default:
      return false;
  }
}

export async function providerContext(
  deps: AppDeps,
  provider: Provider,
  capability: string,
  key = provider.toLowerCase(),
): Promise<ProviderContext> {
  const now = deps.now?.() ?? new Date();
  const [integration, coverage, gapRows] = await Promise.all([
    deps.prisma.integration.findUnique({ where: { provider } }),
    deps.prisma.providerCoverage.findUnique({
      where: { provider_capability: { provider, capability } },
    }),
    deps.prisma.coverageGap.findMany({ where: { provider, capability, resolvedAt: null } }),
  ]);

  const configured = isConfigured(deps, provider);
  const coverageFrom =
    coverage?.earliestSyncedDate == null ? null : dbDateToLocalDate(coverage.earliestSyncedDate);
  const coverageTo =
    coverage?.latestSyncedDate == null ? null : dbDateToLocalDate(coverage.latestSyncedDate);

  const freshness = describeFreshness(
    integration === null
      ? null
      : {
          enabled: integration.enabled,
          configured,
          lastSuccessfulSyncAt: integration.lastSuccessfulSyncAt,
          consecutiveFailures: integration.consecutiveFailures,
          backoffUntil: integration.backoffUntil,
          syncIntervalMinutes: integration.syncIntervalMinutes,
        },
    coverage === null
      ? null
      : {
          earliestSyncedDate: coverageFrom,
          latestSyncedDate: coverageTo,
          backfillCompleted: coverage.backfillCompleted,
          historyLimitReason: coverage.historyLimitReason,
          limitations: parseLimitations(coverage.limitations),
        },
    now,
  );

  return {
    freshness: { [key]: freshness },
    gaps: gapRows.map((gap) => ({
      startDate: dbDateToLocalDate(gap.startDate),
      endDate: dbDateToLocalDate(gap.endDate),
      reason: gap.reason,
      detail: gap.detail,
    })),
    coverageFrom,
    coverageTo,
    configured,
  };
}

/**
 * Resolves completeness for a requested range against what we actually hold.
 *
 * Keeps every provider honest about the zero-versus-missing distinction
 * without each route re-deriving it.
 */
export async function resolveProviderCompleteness(
  deps: AppDeps,
  provider: Provider,
  context: ProviderContext,
  observedRowCount: number,
  requested?: { from?: LocalDate; to?: LocalDate },
): Promise<CompletenessResult> {
  const now = deps.now?.() ?? new Date();
  const today = todayLocalDate(deps.env.APP_TIMEZONE, now);
  const integration = await deps.prisma.integration.findUnique({ where: { provider } });

  return resolveCompleteness({
    requested: {
      from: requested?.from ?? context.coverageFrom ?? today,
      to: requested?.to ?? today,
    },
    integration:
      integration === null
        ? null
        : {
            enabled: integration.enabled,
            configured: context.configured,
            lastSuccessfulSyncAt: integration.lastSuccessfulSyncAt,
            consecutiveFailures: integration.consecutiveFailures,
            backoffUntil: integration.backoffUntil,
            syncIntervalMinutes: integration.syncIntervalMinutes,
          },
    coverage:
      context.coverageFrom === null && context.coverageTo === null
        ? null
        : {
            earliestSyncedDate: context.coverageFrom,
            latestSyncedDate: context.coverageTo,
            backfillCompleted: true,
            historyLimitReason: null,
          },
    gaps: context.gaps,
    observedRowCount,
    now,
  });
}
