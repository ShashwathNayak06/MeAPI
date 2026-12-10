/**
 * The consolidated personal summary.
 *
 * ---------------------------------------------------------------------------
 * WHAT IS KEPT APART, AND WHY
 * ---------------------------------------------------------------------------
 * Every field here belongs to exactly one of four categories, and mixing them
 * is the whole failure mode of a "personal dashboard":
 *
 *   LIFETIME (provider-reported) - "LeetCode says I have solved 229".
 *     Authoritative for the platform, unverifiable locally, no per-date claim.
 *   OBSERVED (locally stored)    - "this database holds 20 LeetCode
 *     submissions". A subset by construction, and never a solved count.
 *   PERIOD                       - "5 commits this week". Scoped to dates.
 *   DERIVED                      - computed here from the above, with the
 *     inputs named.
 *
 * ---------------------------------------------------------------------------
 * PLATFORM-SPECIFIC SOLVES ARE NOT A DEDUPLICATED TOTAL
 * ---------------------------------------------------------------------------
 * 229 LeetCode + 118 Codeforces = 347 PLATFORM-SPECIFIC solves. It is NOT 347
 * distinct problems: "Two Sum" on LeetCode and an equivalent Codeforces
 * problem are different rows by construction (D28), and no cross-platform
 * identity exists to deduplicate against. The field is named
 * `platformSpecificSolves` and carries that caveat in the payload.
 *
 * ---------------------------------------------------------------------------
 * RATINGS ARE NEVER COMBINED
 * ---------------------------------------------------------------------------
 * A Codeforces 853 and a LeetCode 1435.121 are different scales with different
 * populations, different formulas and different volatility. Averaging them, or
 * picking a "primary" rating, produces a number that means nothing. They are
 * reported side by side, each with its own current and peak.
 *
 * And there is no productivity score anywhere. Coding seconds, commits and
 * submissions have different units; the only cross-provider aggregate is a
 * count of ACTIVE DAYS, which is unit-free and defensible.
 */
import type { PrismaClient } from "../db/client.ts";
import type { Provider } from "../generated/prisma/enums.ts";
import { dbDateToLocalDate, type LocalDate } from "../lib/time.ts";
import type { Visibility } from "./visibility.ts";

export interface ProviderFreshnessLite {
  readonly provider: string;
  readonly lastSuccessfulSyncAt: string | null;
  readonly state: string;
  readonly coverage: Array<{
    capability: string;
    kind: string;
    observedFrom: string | null;
    observedTo: string | null;
    sweptFrom: string | null;
    sweptTo: string | null;
    limitations: string[];
  }>;
}

/** Latest value of each snapshot metric, per provider. */
export async function latestSnapshots(
  prisma: PrismaClient,
  provider: Provider,
  keys: readonly string[],
): Promise<Record<string, number | null>> {
  if (keys.length === 0) return {};
  const rows = await prisma.metricSnapshot.findMany({
    where: { provider, metricKey: { in: [...keys] } },
    orderBy: { periodStart: "desc" },
  });
  const out: Record<string, number | null> = {};
  for (const key of keys) {
    const row = rows.find((candidate) => candidate.metricKey === key);
    // Absent snapshot means never reported: null, never 0.
    out[key] = row === undefined ? null : Number(row.value);
  }
  return out;
}

/**
 * Peak value of a snapshot metric across its whole stored series.
 *
 * A "peak rating" must come from the snapshot SERIES, not from reconstructing
 * history out of event rows - requirement 4 forbids deriving lifetime counters
 * from incomplete event history, and the snapshots are the only record of what
 * the provider reported on a given day.
 */
export async function peakSnapshot(
  prisma: PrismaClient,
  provider: Provider,
  key: string,
): Promise<{ value: number; onDate: LocalDate } | null> {
  const row = await prisma.metricSnapshot.findFirst({
    where: { provider, metricKey: key },
    orderBy: [{ value: "desc" }, { periodStart: "asc" }],
  });
  return row === null
    ? null
    : { value: Number(row.value), onDate: dbDateToLocalDate(row.periodStart) };
}

export interface GithubSummary {
  readonly repositories: { total: number; public: number; private: number | null; forks: number };
  readonly observed: {
    commits: number;
    commitsExcludingMerges: number;
    pullRequests: number;
    issues: number;
  };
  readonly lifetimeReported: { calendarContributions: number | null };
  readonly stars: number;
  readonly caveat: string;
}

export async function githubSummary(
  prisma: PrismaClient,
  visibility: Visibility,
): Promise<GithubSummary | null> {
  if (!visibility.providers.includes("GITHUB")) return null;
  const privateFilter = visibility.includePrivate ? {} : { isPrivate: false as const };

  const [repos, commits, merges, prs, issues, stars, contributionSum] = await Promise.all([
    prisma.githubRepository.findMany({
      where: privateFilter,
      select: { isPrivate: true, isFork: true, stargazerCount: true },
    }),
    prisma.githubCommit.count({ where: { repository: privateFilter } }),
    prisma.githubCommit.count({
      where: { repository: privateFilter, isMergeCommit: true },
    }),
    // PR and issue repositories are nullable (SetNull on delete), so a row
    // whose repository is gone must not silently count as public. `is` scopes
    // the filter to rows that still have one.
    prisma.githubPullRequest.count({ where: { repository: { is: privateFilter } } }),
    prisma.githubIssue.count({ where: { repository: { is: privateFilter } } }),
    prisma.githubRepository.aggregate({
      where: privateFilter,
      _sum: { stargazerCount: true },
    }),
    // The calendar total is a provider-reported figure that INCLUDES private
    // activity GitHub will not itemise, so it is only offered to a key that
    // may see private activity. Otherwise it would leak by comparison.
    visibility.includePrivate
      ? prisma.githubContributionDay.aggregate({ _sum: { totalContributions: true } })
      : Promise.resolve({ _sum: { totalContributions: null } }),
  ]);

  return {
    repositories: {
      total: repos.length,
      public: repos.filter((repo) => !repo.isPrivate).length,
      private: visibility.includePrivate ? repos.filter((repo) => repo.isPrivate).length : null,
      forks: repos.filter((repo) => repo.isFork).length,
    },
    observed: {
      commits,
      commitsExcludingMerges: commits - merges,
      pullRequests: prs,
      issues,
    },
    lifetimeReported: {
      calendarContributions: contributionSum._sum.totalContributions ?? null,
    },
    stars: stars._sum.stargazerCount ?? 0,
    caveat:
      "Commits are those authored to the DEFAULT BRANCH of synced " +
      "repositories. GitHub's calendar total is a different metric that also " +
      "counts issues, reviews and private activity it will not itemise, and " +
      "is served only to a key holding read:github:private.",
  };
}

export interface ProblemPlatformSummary {
  readonly provider: string;
  readonly lifetimeReported: {
    solvedUnique: number | null;
    acceptedSubmissions: number | null;
    totalSubmissions: number | null;
    problemsAttempted: number | null;
    acceptanceRate: number | null;
    acceptanceRateNote: string;
  };
  readonly locallyObserved: {
    submissions: number;
    accepted: number;
    distinctProblems: number;
    earliest: string | null;
    latest: string | null;
    acceptanceRate: number | null;
    note: string;
  };
  readonly rating: {
    current: number | null;
    peak: number | null;
    peakOnDate: string | null;
    contestsEntered: number;
    scale: string;
  };
}

export async function codeforcesSummary(
  prisma: PrismaClient,
  visibility: Visibility,
): Promise<ProblemPlatformSummary | null> {
  if (!visibility.providers.includes("CODEFORCES")) return null;

  const [snapshots, peak, total, accepted, distinct, bounds, contests] = await Promise.all([
    latestSnapshots(prisma, "CODEFORCES", [
      "codeforces.rating.current",
      "codeforces.rating.max",
    ]),
    peakSnapshot(prisma, "CODEFORCES", "codeforces.rating.current"),
    prisma.problemSubmission.count({ where: { provider: "CODEFORCES" } }),
    prisma.problemSubmission.count({ where: { provider: "CODEFORCES", isAccepted: true } }),
    prisma.problemSubmission.findMany({
      where: { provider: "CODEFORCES", isAccepted: true, problemId: { not: null } },
      select: { problemId: true },
      distinct: ["problemId"],
    }),
    prisma.problemSubmission.aggregate({
      where: { provider: "CODEFORCES" },
      _min: { localDate: true },
      _max: { localDate: true },
    }),
    prisma.contestParticipation.count({ where: { provider: "CODEFORCES" } }),
  ]);

  // Codeforces serves the COMPLETE submission list, so its observed figures
  // are also its lifetime figures - unusually, the two coincide here, and
  // saying so is more useful than duplicating the numbers silently.
  return {
    provider: "CODEFORCES",
    lifetimeReported: {
      solvedUnique: distinct.length,
      acceptedSubmissions: accepted,
      totalSubmissions: total,
      problemsAttempted: await prisma.problem.count({ where: { provider: "CODEFORCES" } }),
      acceptanceRate: total === 0 ? null : Math.round((accepted / total) * 10000) / 10000,
      acceptanceRateNote:
        "accepted / total submissions. Codeforces serves the complete " +
        "submission list, so this denominator is real and the rate is exact.",
    },
    locallyObserved: {
      submissions: total,
      accepted,
      distinctProblems: distinct.length,
      earliest:
        bounds._min.localDate === null ? null : dbDateToLocalDate(bounds._min.localDate),
      latest: bounds._max.localDate === null ? null : dbDateToLocalDate(bounds._max.localDate),
      acceptanceRate: total === 0 ? null : Math.round((accepted / total) * 10000) / 10000,
      note:
        "For Codeforces the observed set IS the lifetime set: the API serves " +
        "the full submission history, so these figures coincide with the " +
        "lifetime block above rather than being a subset of it.",
    },
    rating: {
      current: snapshots["codeforces.rating.current"] ?? null,
      peak: snapshots["codeforces.rating.max"] ?? peak?.value ?? null,
      peakOnDate: peak?.onDate ?? null,
      contestsEntered: contests,
      scale:
        "Codeforces Elo-like integer rating. NOT comparable with LeetCode's " +
        "rating - different scale, population and formula.",
    },
  };
}

export async function leetcodeSummary(
  prisma: PrismaClient,
  visibility: Visibility,
): Promise<ProblemPlatformSummary | null> {
  if (!visibility.providers.includes("LEETCODE")) return null;

  const [snapshots, peak, observed, distinct, bounds, contests] = await Promise.all([
    latestSnapshots(prisma, "LEETCODE", [
      "leetcode.solved.unique",
      "leetcode.accepted.submissions",
      "leetcode.submissions.total",
      "leetcode.problems.attempted",
      "leetcode.acceptance_rate",
      "leetcode.contest.rating",
    ]),
    peakSnapshot(prisma, "LEETCODE", "leetcode.contest.rating"),
    prisma.problemSubmission.count({ where: { provider: "LEETCODE" } }),
    prisma.problemSubmission.findMany({
      where: { provider: "LEETCODE", problemId: { not: null } },
      select: { problemId: true },
      distinct: ["problemId"],
    }),
    prisma.problemSubmission.aggregate({
      where: { provider: "LEETCODE" },
      _min: { localDate: true },
      _max: { localDate: true },
    }),
    prisma.contestParticipation.count({ where: { provider: "LEETCODE" } }),
  ]);

  return {
    provider: "LEETCODE",
    lifetimeReported: {
      solvedUnique: snapshots["leetcode.solved.unique"] ?? null,
      acceptedSubmissions: snapshots["leetcode.accepted.submissions"] ?? null,
      totalSubmissions: snapshots["leetcode.submissions.total"] ?? null,
      problemsAttempted: snapshots["leetcode.problems.attempted"] ?? null,
      acceptanceRate: snapshots["leetcode.acceptance_rate"] ?? null,
      acceptanceRateNote:
        "accepted / TOTAL submissions, both provider-reported. Never computed " +
        "from the locally observed set, which contains accepted submissions " +
        "only and would yield 1.0 for every account.",
    },
    locallyObserved: {
      submissions: observed,
      accepted: observed,
      distinctProblems: distinct.length,
      earliest:
        bounds._min.localDate === null ? null : dbDateToLocalDate(bounds._min.localDate),
      latest: bounds._max.localDate === null ? null : dbDateToLocalDate(bounds._max.localDate),
      acceptanceRate: null,
      note:
        "A 20-entry window onto recent ACCEPTED submissions, so this is a " +
        "small subset that grows forward from the first sync and can never be " +
        "backfilled. It is NOT a solved count - use lifetimeReported for " +
        "that. No acceptance rate is possible here: rejected submissions are " +
        "not exposed at all, so the denominator does not exist.",
    },
    rating: {
      current: snapshots["leetcode.contest.rating"] ?? null,
      peak: peak?.value ?? null,
      peakOnDate: peak?.onDate ?? null,
      contestsEntered: contests,
      scale:
        "LeetCode fractional contest rating. NOT comparable with Codeforces - " +
        "different scale, population and formula.",
    },
  };
}

export interface WakatimeSummary {
  readonly observed: {
    totalSeconds: number;
    daysWithData: number;
    daysVerifiedZero: number;
    earliest: string | null;
    latest: string | null;
    averageSecondsOverCoveredDays: number | null;
  };
  readonly lifetimeReported: { totalSeconds: number | null; dailyAverageSeconds: number | null };
  readonly caveat: string;
}

export async function wakatimeSummary(
  prisma: PrismaClient,
  visibility: Visibility,
): Promise<WakatimeSummary | null> {
  if (!visibility.providers.includes("WAKATIME")) return null;

  const [days, snapshots] = await Promise.all([
    prisma.codingDaySummary.findMany({
      where: { provider: "WAKATIME" },
      select: { date: true, totalSeconds: true },
      orderBy: { date: "asc" },
    }),
    latestSnapshots(prisma, "WAKATIME", [
      "wakatime.all_time.seconds",
      "wakatime.all_time.daily_average_seconds",
    ]),
  ]);

  const withData = days.filter((day) => day.totalSeconds > 0);
  const totalSeconds = days.reduce((sum, day) => sum + day.totalSeconds, 0);

  return {
    observed: {
      totalSeconds,
      daysWithData: withData.length,
      // A stored 0 is a MEASUREMENT, counted apart from days with no row.
      daysVerifiedZero: days.length - withData.length,
      earliest: days[0] === undefined ? null : dbDateToLocalDate(days[0].date),
      latest:
        days[days.length - 1] === undefined
          ? null
          : dbDateToLocalDate(days[days.length - 1]!.date),
      // Averaged over days we actually hold, not over calendar days: dividing
      // by a range we never measured would understate it arbitrarily.
      averageSecondsOverCoveredDays:
        days.length === 0 ? null : Math.round(totalSeconds / days.length),
    },
    lifetimeReported: {
      totalSeconds: snapshots["wakatime.all_time.seconds"] ?? null,
      dailyAverageSeconds: snapshots["wakatime.all_time.daily_average_seconds"] ?? null,
    },
    caveat:
      "Coding duration is time an editor reported activity. It is NOT a " +
      "measure of productivity, output or effort. Days stored with 0 seconds " +
      "are measured zeros; days with no row at all are unknown.",
  };
}

/** Per-provider freshness and metric-level coverage, for the summary tail. */
export async function providerFreshnessList(
  prisma: PrismaClient,
  visibility: Visibility,
): Promise<ProviderFreshnessLite[]> {
  const providers = [...visibility.providers];
  if (providers.length === 0) return [];

  const [integrations, coverage] = await Promise.all([
    prisma.integration.findMany({ where: { provider: { in: providers } } }),
    prisma.providerCoverage.findMany({
      where: { provider: { in: providers } },
      orderBy: [{ provider: "asc" }, { capability: "asc" }],
    }),
  ]);

  return providers.map((provider) => {
    const integration = integrations.find((row) => row.provider === provider);
    return {
      provider,
      lastSuccessfulSyncAt: integration?.lastSuccessfulSyncAt?.toISOString() ?? null,
      state: integration === undefined ? "NEVER_CONFIGURED" : integration.enabled ? "ENABLED" : "DISABLED",
      coverage: coverage
        .filter((row) => row.provider === provider)
        .map((row) => ({
          capability: row.capability,
          kind: row.coverageKind,
          observedFrom:
            row.earliestSyncedDate === null
              ? null
              : dbDateToLocalDate(row.earliestSyncedDate),
          observedTo:
            row.latestSyncedDate === null ? null : dbDateToLocalDate(row.latestSyncedDate),
          sweptFrom: row.sweptFrom === null ? null : dbDateToLocalDate(row.sweptFrom),
          sweptTo: row.sweptTo === null ? null : dbDateToLocalDate(row.sweptTo),
          limitations: parseCodes(row.limitations),
        })),
    };
  });
}

function parseCodes(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  for (const entry of value) {
    if (entry !== null && typeof entry === "object") {
      const code = (entry as Record<string, unknown>)["code"];
      if (typeof code === "string") out.push(code);
    }
  }
  return out;
}
