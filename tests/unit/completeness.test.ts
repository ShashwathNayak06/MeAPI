/**
 * Completeness tests (requirement 4).
 *
 * The distinction under test: a zero that is TRUE (synced, no activity) versus
 * a zero that is a LIE (never synced, or outside coverage). asNumberOrNull is
 * the mechanism that makes the lie impossible to emit by accident.
 */
import { describe, expect, test } from "bun:test";
import {
  asNumberOrNull,
  qualifyNumber,
  resolveCompleteness,
  type CoverageState,
  type GapState,
  type IntegrationState,
} from "../../src/lib/completeness.ts";

const NOW = new Date("2026-12-08T12:00:00Z");

function integration(overrides: Partial<IntegrationState> = {}): IntegrationState {
  return {
    enabled: true,
    configured: true,
    lastSuccessfulSyncAt: new Date("2026-12-08T06:00:00Z"),
    consecutiveFailures: 0,
    backoffUntil: null,
    syncIntervalMinutes: 360,
    ...overrides,
  };
}

function coverage(overrides: Partial<CoverageState> = {}): CoverageState {
  return {
    earliestSyncedDate: "2026-01-01",
    latestSyncedDate: "2026-12-08",
    backfillCompleted: true,
    historyLimitReason: null,
    ...overrides,
  };
}

describe("resolveCompleteness", () => {
  test("NOT_CONFIGURED when the provider has no credentials", () => {
    const result = resolveCompleteness({
      requested: { from: "2026-12-01", to: "2026-12-07" },
      integration: integration({ configured: false }),
      coverage: null,
      gaps: [],
      observedRowCount: 0,
      now: NOW,
    });
    expect(result.status).toBe("NOT_CONFIGURED");
  });

  test("NEVER_SYNCED when configured but never synced", () => {
    const result = resolveCompleteness({
      requested: { from: "2026-12-01", to: "2026-12-07" },
      integration: integration({ lastSuccessfulSyncAt: null }),
      coverage: null,
      gaps: [],
      observedRowCount: 0,
      now: NOW,
    });
    expect(result.status).toBe("NEVER_SYNCED");
  });

  test("PROVIDER_UNAVAILABLE when it has never synced AND is failing", () => {
    const result = resolveCompleteness({
      requested: { from: "2026-12-01", to: "2026-12-07" },
      integration: integration({ lastSuccessfulSyncAt: null, consecutiveFailures: 3 }),
      coverage: null,
      gaps: [],
      observedRowCount: 0,
      now: NOW,
    });
    expect(result.status).toBe("PROVIDER_UNAVAILABLE");
    expect(result.providerDegraded).toBe(true);
  });

  test("NO_ACTIVITY is a TRUE zero: fully covered, nothing found", () => {
    const result = resolveCompleteness({
      requested: { from: "2026-12-01", to: "2026-12-07" },
      integration: integration(),
      coverage: coverage(),
      gaps: [],
      observedRowCount: 0,
      now: NOW,
    });
    expect(result.status).toBe("NO_ACTIVITY");
    expect(result.missingRanges).toEqual([]);
    expect(result.reason).toContain("genuinely contains no activity");
  });

  test("OK when fully covered with rows", () => {
    const result = resolveCompleteness({
      requested: { from: "2026-12-01", to: "2026-12-07" },
      integration: integration(),
      coverage: coverage(),
      gaps: [],
      observedRowCount: 42,
      now: NOW,
    });
    expect(result.status).toBe("OK");
    expect(result.reason).toBeNull();
  });

  test("NO_DATA when the range predates coverage entirely", () => {
    const result = resolveCompleteness({
      requested: { from: "2020-01-01", to: "2020-12-31" },
      integration: integration(),
      coverage: coverage({ earliestSyncedDate: "2026-01-01" }),
      gaps: [],
      observedRowCount: 0,
      now: NOW,
    });
    expect(result.status).toBe("NO_DATA");
    expect(result.missingRanges).toEqual([{ from: "2020-01-01", to: "2020-12-31" }]);
  });

  test("surfaces the provider's history limit as the reason", () => {
    const result = resolveCompleteness({
      requested: { from: "2024-01-01", to: "2024-06-30" },
      integration: integration(),
      coverage: coverage({
        earliestSyncedDate: "2026-11-24",
        historyLimitReason: "WakaTime free plan restricts historical ranges",
      }),
      gaps: [],
      observedRowCount: 0,
      now: NOW,
    });
    expect(result.status).toBe("NO_DATA");
    // A short history must be explained, not look like inactivity.
    expect(result.reason).toContain("free plan");
  });

  test("PARTIAL when the request starts before coverage does", () => {
    const result = resolveCompleteness({
      requested: { from: "2025-06-01", to: "2026-06-30" },
      integration: integration(),
      coverage: coverage({ earliestSyncedDate: "2026-01-01" }),
      gaps: [],
      observedRowCount: 10,
      now: NOW,
    });
    expect(result.status).toBe("PARTIAL");
    expect(result.missingRanges).toEqual([{ from: "2025-06-01", to: "2025-12-31" }]);
  });

  test("PARTIAL when the request extends past coverage", () => {
    const result = resolveCompleteness({
      requested: { from: "2026-12-01", to: "2026-12-20" },
      integration: integration(),
      coverage: coverage({ latestSyncedDate: "2026-12-08" }),
      gaps: [],
      observedRowCount: 5,
      now: NOW,
    });
    expect(result.status).toBe("PARTIAL");
    expect(result.missingRanges).toEqual([{ from: "2026-12-09", to: "2026-12-20" }]);
  });

  test("PARTIAL when an unresolved gap sits inside coverage", () => {
    const gaps: GapState[] = [
      { startDate: "2026-03-01", endDate: "2026-03-05", reason: "SYNC_FAILED", detail: null },
    ];
    const result = resolveCompleteness({
      requested: { from: "2026-02-25", to: "2026-03-10" },
      integration: integration(),
      coverage: coverage(),
      gaps,
      observedRowCount: 20,
      now: NOW,
    });
    expect(result.status).toBe("PARTIAL");
    expect(result.missingRanges).toEqual([{ from: "2026-03-01", to: "2026-03-05" }]);
    expect(result.gaps.length).toBe(1);
  });

  test("ignores a gap outside the requested range", () => {
    const gaps: GapState[] = [
      { startDate: "2026-01-01", endDate: "2026-01-05", reason: "SYNC_FAILED", detail: null },
    ];
    const result = resolveCompleteness({
      requested: { from: "2026-06-01", to: "2026-06-30" },
      integration: integration(),
      coverage: coverage(),
      gaps,
      observedRowCount: 3,
      now: NOW,
    });
    expect(result.status).toBe("OK");
  });

  test("produces non-overlapping ordered holes when gaps overlap each other", () => {
    const gaps: GapState[] = [
      { startDate: "2026-03-01", endDate: "2026-03-10", reason: "SYNC_FAILED", detail: null },
      { startDate: "2026-03-05", endDate: "2026-03-15", reason: "RATE_LIMITED", detail: null },
    ];
    const result = resolveCompleteness({
      requested: { from: "2026-02-28", to: "2026-03-20" },
      integration: integration(),
      coverage: coverage(),
      gaps,
      observedRowCount: 1,
      now: NOW,
    });
    expect(result.status).toBe("PARTIAL");
    // Merged into one hole rather than two overlapping ones.
    expect(result.missingRanges).toEqual([{ from: "2026-03-01", to: "2026-03-15" }]);
  });

  test("a single-day request inside coverage resolves cleanly", () => {
    const result = resolveCompleteness({
      requested: { from: "2026-06-15", to: "2026-06-15" },
      integration: integration(),
      coverage: coverage(),
      gaps: [],
      observedRowCount: 1,
      now: NOW,
    });
    expect(result.status).toBe("OK");
  });

  test("marks a provider degraded while inside its backoff window", () => {
    const result = resolveCompleteness({
      requested: { from: "2026-12-01", to: "2026-12-07" },
      integration: integration({ backoffUntil: new Date("2026-12-08T18:00:00Z") }),
      coverage: coverage(),
      gaps: [],
      observedRowCount: 4,
      now: NOW,
    });
    // Previously synced data is still served and still OK...
    expect(result.status).toBe("OK");
    // ...but the caller is told the provider is currently unhealthy.
    expect(result.providerDegraded).toBe(true);
  });
});

describe("asNumberOrNull", () => {
  test("returns the value only when a number is truthful", () => {
    expect(asNumberOrNull("OK", 42)).toBe(42);
    // The crux: a real zero survives.
    expect(asNumberOrNull("NO_ACTIVITY", 0)).toBe(0);
  });

  test("returns null for every status where a zero would be invented", () => {
    for (const status of [
      "NO_DATA",
      "PARTIAL",
      "NEVER_SYNCED",
      "NOT_CONFIGURED",
      "PROVIDER_UNAVAILABLE",
    ] as const) {
      expect(asNumberOrNull(status, 0)).toBeNull();
    }
  });
});

describe("qualifyNumber", () => {
  test("labels a partial sum as a lower bound rather than hiding it", () => {
    expect(qualifyNumber("PARTIAL", 17)).toEqual({
      value: 17,
      isLowerBound: true,
      status: "PARTIAL",
    });
  });

  test("a complete answer is not a lower bound", () => {
    expect(qualifyNumber("OK", 17).isLowerBound).toBe(false);
    expect(qualifyNumber("NO_ACTIVITY", 0).value).toBe(0);
  });

  test("an unknown answer has no value at all", () => {
    expect(qualifyNumber("NO_DATA", 0).value).toBeNull();
  });
});
