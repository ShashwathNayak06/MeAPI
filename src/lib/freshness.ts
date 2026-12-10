/**
 * Response provenance.
 *
 * Because this API serves its own store rather than proxying providers, every
 * response has to say how old the data is and whether anything is known to be
 * missing. Otherwise a stale answer is indistinguishable from a current one.
 *
 * Staleness is judged against each provider's OWN sync interval, so a provider
 * configured to sync twice a day is not reported stale after thirty minutes.
 */
import type { CoverageState, DataStatus, IntegrationState } from "./completeness.ts";

export type FreshnessStatus =
  | "FRESH"
  | "STALE"
  | "DEGRADED"
  | "NEVER_SYNCED"
  | "NOT_CONFIGURED";

export interface ProviderFreshness {
  readonly status: FreshnessStatus;
  readonly lastSuccessfulSyncAt: string | null;
  readonly ageSeconds: number | null;
  /** Multiples of the configured interval; > 1 means overdue. */
  readonly staleness: number | null;
  readonly syncIntervalMinutes: number | null;
  readonly consecutiveFailures: number;
  readonly coverage: {
    readonly earliestSyncedDate: string | null;
    readonly latestSyncedDate: string | null;
    readonly backfillCompleted: boolean;
    readonly historyLimitReason: string | null;
    /**
     * Why "covered" may still not mean "complete". Mutable array because this
     * is compared against the Zod-inferred response type, which is not
     * readonly.
     */
    readonly limitations: Array<{ code: string; detail: string }>;
  } | null;
}

export function describeFreshness(
  integration: IntegrationState | null,
  coverage: CoverageState | null,
  now: Date = new Date(),
): ProviderFreshness {
  const coverageBlock =
    coverage === null
      ? null
      : {
          earliestSyncedDate: coverage.earliestSyncedDate,
          latestSyncedDate: coverage.latestSyncedDate,
          backfillCompleted: coverage.backfillCompleted,
          historyLimitReason: coverage.historyLimitReason,
          // Copied into a fresh array: the response type is not readonly, and
          // callers must not be able to mutate the source.
          limitations: [...(coverage.limitations ?? [])],
        };

  // NOT_CONFIGURED only when there is also nothing to report the age of.
  // If a successful sync happened before the credentials went away, the data
  // is real and its age is the useful fact; the configuration problem is then
  // surfaced as DEGRADED below rather than erasing the timestamp.
  if (integration === null || (!integration.configured && integration.lastSuccessfulSyncAt === null)) {
    return {
      status: "NOT_CONFIGURED",
      lastSuccessfulSyncAt: null,
      ageSeconds: null,
      staleness: null,
      syncIntervalMinutes: null,
      consecutiveFailures: 0,
      coverage: coverageBlock,
    };
  }

  const last = integration.lastSuccessfulSyncAt;
  if (last === null) {
    return {
      status: "NEVER_SYNCED",
      lastSuccessfulSyncAt: null,
      ageSeconds: null,
      staleness: null,
      syncIntervalMinutes: integration.syncIntervalMinutes,
      consecutiveFailures: integration.consecutiveFailures,
      coverage: coverageBlock,
    };
  }

  const ageSeconds = Math.max(0, Math.floor((now.getTime() - last.getTime()) / 1000));
  const intervalSeconds = integration.syncIntervalMinutes * 60;
  const staleness = intervalSeconds > 0 ? ageSeconds / intervalSeconds : null;

  // Degradation outranks staleness: a provider that is erroring - or no longer
  // configured at all - is the more actionable fact, even if the last good
  // sync was recent.
  const degraded =
    !integration.configured ||
    integration.consecutiveFailures > 0 ||
    (integration.backoffUntil !== null && integration.backoffUntil.getTime() > now.getTime());

  const status: FreshnessStatus = degraded
    ? "DEGRADED"
    : staleness !== null && staleness > 1
      ? "STALE"
      : "FRESH";

  return {
    status,
    lastSuccessfulSyncAt: last.toISOString(),
    ageSeconds,
    staleness: staleness === null ? null : Math.round(staleness * 100) / 100,
    syncIntervalMinutes: integration.syncIntervalMinutes,
    consecutiveFailures: integration.consecutiveFailures,
    coverage: coverageBlock,
  };
}

/**
 * Maps a completeness status onto the HTTP shape callers should see. Note that
 * missing data is NOT an error: the request succeeded, the answer is "unknown".
 * Only a provider that has never produced anything justifies 503.
 */
export function completenessToHttpStatus(status: DataStatus): 200 | 503 {
  return status === "NEVER_SYNCED" || status === "NOT_CONFIGURED" ? 503 : 200;
}
