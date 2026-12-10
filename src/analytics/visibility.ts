/**
 * Authorization resolved BEFORE aggregation, not after serialization.
 *
 * ---------------------------------------------------------------------------
 * WHY THE ORDER MATTERS
 * ---------------------------------------------------------------------------
 * Phase 3 and 4 endpoints were single-provider, so filtering private rows out
 * of the response was enough. Unified analytics break that: a heatmap, a
 * streak or a total is a NUMBER computed over many rows, and a number computed
 * over private rows leaks them even though no private field appears in the
 * response.
 *
 * Concretely, these all leak private GitHub activity without naming a single
 * private repository:
 *
 *   - a heatmap cell that is "active" only because of a private commit
 *   - a streak that survives a day whose only activity was private
 *   - a commit total of 51 next to a public subtotal of 35, which publishes
 *     "16 private commits" by subtraction
 *   - a "most active projects" ranking whose positions shift
 *
 * So the visibility decision is made once, here, and becomes part of the SQL
 * WHERE clause of every aggregate. Nothing downstream can re-widen it.
 *
 * ---------------------------------------------------------------------------
 * THE SUBTRACTION RULE
 * ---------------------------------------------------------------------------
 * A total and its subtotals must be computed over the SAME row set. If private
 * rows are excluded, they are excluded from the total too - so the total is
 * "your visible commits", not "all your commits, broken down into the ones you
 * may see". Totals in this codebase are therefore always scoped, and the
 * response says so via `visibility.scope`.
 */
import { hasScope } from "../lib/api-keys.ts";
import type { Provider } from "../generated/prisma/enums.ts";

export const ALL_PROVIDERS: readonly Provider[] = [
  "GITHUB",
  "CODEFORCES",
  "LEETCODE",
  "WAKATIME",
];

/** The scope that unlocks each provider on a unified endpoint. */
const PROVIDER_SCOPE: Readonly<Record<Provider, string>> = {
  GITHUB: "read:github",
  CODEFORCES: "read:codeforces",
  LEETCODE: "read:leetcode",
  WAKATIME: "read:wakatime",
};

export interface Visibility {
  /**
   * Providers this key may read at all. Anything outside this list is excluded
   * from every query, so a `read:codeforces`-only key cannot learn GitHub
   * totals by asking a unified endpoint.
   */
  readonly providers: readonly Provider[];
  /**
   * Whether private GitHub activity may contribute to ANY aggregate - cells,
   * counts, streaks, rankings, reports. False unless `read:github:private`.
   */
  readonly includePrivate: boolean;
  /** Whether WakaTime project NAMES may be returned or ranked. */
  readonly includeProjectNames: boolean;
  /** Human-readable description of the row set every number is computed over. */
  readonly scopeLabel: string;
}

export function resolveVisibility(scopes: readonly string[]): Visibility {
  const providers = ALL_PROVIDERS.filter((provider) =>
    hasScope(scopes, PROVIDER_SCOPE[provider]),
  );
  const includePrivate = hasScope(scopes, "read:github:private");
  const includeProjectNames = hasScope(scopes, "read:wakatime:projects");

  return {
    providers,
    includePrivate,
    includeProjectNames,
    scopeLabel: includePrivate
      ? `all activity across ${providers.length} provider(s)`
      : `public activity only, across ${providers.length} provider(s)`,
  };
}

/**
 * Prisma `where` fragment for activity_events under a visibility.
 *
 * Returned as a fragment rather than applied by a helper so every call site
 * spreads it explicitly and a missing one is visible in review.
 */
export function activityVisibilityWhere(visibility: Visibility): {
  provider: { in: Provider[] };
  isPrivate?: false;
} {
  return {
    provider: { in: [...visibility.providers] },
    // Omitted entirely when private rows are allowed, so the planner can use
    // the (occurred_at, id) index without the extra predicate.
    ...(visibility.includePrivate ? {} : { isPrivate: false as const }),
  };
}

/** True when the key may read nothing; the caller should 403. */
export function isBlind(visibility: Visibility): boolean {
  return visibility.providers.length === 0;
}

/**
 * The `visibility` block echoed on every analytics response.
 *
 * Making the scope explicit in the payload is part of the contract: a consumer
 * comparing two responses needs to know they were computed over different row
 * sets, and requirement 12 asks for aggregate privacy behaviour to be stated
 * rather than implied.
 */
export interface VisibilityReport {
  /** Mutable for the same Zod-assignability reason as TimelinePage.entries. */
  readonly providers: string[];
  readonly includesPrivateActivity: boolean;
  readonly includesProjectNames: boolean;
  readonly scope: string;
  readonly note: string;
}

export function describeVisibility(visibility: Visibility): VisibilityReport {
  return {
    providers: [...visibility.providers],
    includesPrivateActivity: visibility.includePrivate,
    includesProjectNames: visibility.includeProjectNames,
    scope: visibility.scopeLabel,
    note:
      "Every number in this response is computed over exactly this row set - " +
      "totals included. A total is therefore not 'everything, of which you " +
      "may see some'; it is the total of what you may see. Two keys with " +
      "different scopes will legitimately see different totals, and the " +
      "difference between them is deliberately not derivable from either.",
  };
}
