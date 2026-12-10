/**
 * Pure normalisation for LeetCode.
 *
 * ---------------------------------------------------------------------------
 * LIFETIME STATISTICS vs LOCALLY OBSERVED SUBMISSIONS
 * ---------------------------------------------------------------------------
 * This is the distinction that governs the whole adapter, and conflating the
 * two would be the single most misleading thing this provider could do.
 *
 *   LIFETIME (provider-reported, authoritative)
 *     From `submitStatsGlobal` / `submitStats`. "I have solved 229 problems."
 *     Stored as metric SNAPSHOTS, because LeetCode reports only a current
 *     value with no history endpoint.
 *
 *   LOCALLY OBSERVED (ours, necessarily partial)
 *     Rows in `problem_submissions`, built from `recentAcSubmissionList`,
 *     which returns at most 20 entries (verified cap, F25). After one sync we
 *     might hold 20 submissions covering 20 problems. That is NOT "I have
 *     solved 20 problems".
 *
 * So the lifetime solved count is NEVER derived from our stored rows, and our
 * stored row count is never presented as a lifetime figure. The API names them
 * differently and says which is which.
 *
 * ---------------------------------------------------------------------------
 * PROBLEM IDENTITY
 * ---------------------------------------------------------------------------
 * A LeetCode problem is identified by its `titleSlug`, scoped to the LEETCODE
 * provider. Problems are never merged with Codeforces problems on a matching
 * title: the unique key is `(provider, externalId)`, so "Two Sum" on LeetCode
 * and a Codeforces problem of the same name are different rows by construction.
 */
import { toLocalDate, type LocalDate } from "../../lib/time.ts";
import type { NormalizedBatch, NormalizedEvent } from "../types.ts";
import type {
  LcContestsPayload,
  LcProfilePayload,
  LcRecentSubmissionsPayload,
  LcTopicsPayload,
} from "./schemas.ts";

export const LEETCODE_DOMAIN = "PROBLEM_SOLVING";

export class LeetCodeUserNotFoundError extends Error {
  constructor(username: string) {
    super(
      `LeetCode returned no user for "${username}". The profile may be private, ` +
        `renamed, or the username may be wrong. This is a configuration problem, ` +
        `not zero activity.`,
    );
    this.name = "LeetCodeUserNotFoundError";
  }
}

// ---------------------------------------------------------------------------
// Profile and lifetime statistics
// ---------------------------------------------------------------------------

export interface LcDifficultyStats {
  /** Unique problems solved. */
  readonly solved: number;
  /** Accepted submissions. A different number from `solved`. */
  readonly acceptedSubmissions: number;
}

export interface LcProfileRecord {
  readonly username: string;
  readonly realName: string | null;
  readonly countryName: string | null;
  readonly school: string | null;
  readonly company: string | null;
  readonly githubUrl: string | null;
  /** LeetCode's global problem-solving rank. Null when unranked. */
  readonly ranking: number | null;
  readonly reputation: number | null;

  /** LIFETIME, provider-reported. Keyed All/Easy/Medium/Hard. */
  readonly solvedByDifficulty: Readonly<Record<string, LcDifficultyStats>>;
  /** LIFETIME unique problems ATTEMPTED (accepted or not), if reported. */
  readonly attemptedTotal: number | null;
  /** LIFETIME total submissions - the acceptance-rate denominator. */
  readonly totalSubmissions: number | null;
  readonly languages: ReadonlyArray<{ language: string; problemsSolved: number }>;
}

export function normalizeProfile(
  payload: LcProfilePayload,
  username: string,
): LcProfileRecord {
  const user = payload.matchedUser;
  if (user === null) throw new LeetCodeUserNotFoundError(username);

  const solvedByDifficulty: Record<string, LcDifficultyStats> = {};
  for (const row of user.submitStatsGlobal?.acSubmissionNum ?? []) {
    solvedByDifficulty[row.difficulty] = {
      // `count` is unique problems; `submissions` is accepted submissions.
      solved: row.count,
      acceptedSubmissions: row.submissions,
    };
  }

  const totals = user.submitStats?.totalSubmissionNum ?? [];
  const allTotals = totals.find((row) => row.difficulty === "All");

  return {
    username: user.username,
    realName: user.profile?.realName ?? null,
    countryName: user.profile?.countryName ?? null,
    school: user.profile?.school ?? null,
    company: user.profile?.company ?? null,
    githubUrl: user.githubUrl ?? null,
    // 0 is LeetCode's "unranked" sentinel, so it becomes null rather than
    // claiming rank zero - which would read as the best rank possible.
    ranking:
      user.profile?.ranking === undefined || user.profile.ranking === null
        ? null
        : user.profile.ranking === 0
          ? null
          : user.profile.ranking,
    reputation: user.profile?.reputation ?? null,
    solvedByDifficulty,
    attemptedTotal: allTotals?.count ?? null,
    // Null when LeetCode omits the block: without it, no acceptance rate can
    // honestly be computed.
    totalSubmissions: allTotals?.submissions ?? null,
    languages: (user.languageProblemCount ?? []).map((row) => ({
      language: row.languageName,
      problemsSolved: row.problemsSolved,
    })),
  };
}

/**
 * Lifetime acceptance rate, or null.
 *
 * Requires a TOTAL submission count as the denominator. Accepted submissions
 * alone cannot produce a rate - dividing accepted by accepted is always 1,
 * which is the specific mistake this function exists to prevent.
 */
export function lifetimeAcceptanceRate(record: LcProfileRecord): number | null {
  const accepted = record.solvedByDifficulty["All"]?.acceptedSubmissions;
  const total = record.totalSubmissions;
  if (accepted === undefined || total === null || total <= 0) return null;
  return Math.round((accepted / total) * 10000) / 10000;
}

// ---------------------------------------------------------------------------
// Topics
// ---------------------------------------------------------------------------

export interface LcTopicRecord {
  readonly tagSlug: string;
  readonly tagName: string;
  readonly band: "fundamental" | "intermediate" | "advanced";
  /** LIFETIME solved count for this tag, as LeetCode reports it. */
  readonly problemsSolved: number;
}

export function normalizeTopics(
  payload: LcTopicsPayload,
  username: string,
): LcTopicRecord[] {
  const user = payload.matchedUser;
  if (user === null) throw new LeetCodeUserNotFoundError(username);

  const counts = user.tagProblemCounts;
  if (counts === null) return [];

  const out: LcTopicRecord[] = [];
  for (const band of ["fundamental", "intermediate", "advanced"] as const) {
    for (const row of counts[band]) {
      out.push({
        tagSlug: row.tagSlug,
        tagName: row.tagName,
        band,
        problemsSolved: row.problemsSolved,
      });
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Contests
// ---------------------------------------------------------------------------

export interface LcContestRecord {
  readonly externalId: string;
  readonly title: string;
  readonly startedAt: Date;
  readonly localDate: LocalDate;
  readonly rating: number;
  readonly ranking: number | null;
  readonly problemsSolved: number;
  readonly totalProblems: number;
}

export interface LcContestSummary {
  /** Null when the user has never entered a contest (F7). */
  readonly rating: number | null;
  readonly globalRanking: number | null;
  readonly totalParticipants: number | null;
  readonly topPercentage: number | null;
  readonly attendedContestsCount: number;
}

export interface LcContestsRecords {
  readonly summary: LcContestSummary;
  readonly contests: readonly LcContestRecord[];
}

export function normalizeContests(
  payload: LcContestsPayload,
  timeZone: string,
): LcContestsRecords {
  const ranking = payload.userContestRanking;

  const summary: LcContestSummary = {
    // VERIFIED (F7): null for a user who never competed. Mapping that to 0
    // would claim a rating of zero, which is a different and false statement.
    rating: ranking === null ? null : ranking.rating,
    globalRanking: ranking?.globalRanking ?? null,
    totalParticipants: ranking?.totalParticipants ?? null,
    topPercentage: ranking?.topPercentage ?? null,
    attendedContestsCount: ranking?.attendedContestsCount ?? 0,
  };

  const contests = (payload.userContestRankingHistory ?? [])
    // History includes contests the user did NOT enter; those are not
    // participation and must not become rows.
    .filter((entry) => entry.attended)
    .map((entry): LcContestRecord => {
      const startedAt = new Date(entry.contest.startTime * 1000);
      return {
        // Slugified title: LeetCode's history gives no contest id.
        externalId: entry.contest.title.trim().toLowerCase().replace(/\s+/g, "-"),
        title: entry.contest.title,
        startedAt,
        localDate: toLocalDate(startedAt, timeZone),
        rating: entry.rating,
        ranking: entry.ranking,
        problemsSolved: entry.problemsSolved,
        totalProblems: entry.totalProblems,
      };
    });

  return { summary, contests };
}

export function contestToEvent(record: LcContestRecord): NormalizedEvent {
  return {
    domain: LEETCODE_DOMAIN,
    // The contest's startTime. The rating change IS this event (D42).
    timestampPrecision: "EXACT",
    provenance: "PROVIDER_EVENT",
    sourceTable: "contest_participations",
    type: "contest",
    externalRef: record.externalId,
    occurredAt: record.startedAt,
    localDate: record.localDate,
    title: record.title,
    url: null,
    quantity: 1,
    unit: "count",
    isPrivate: false,
    providerMetadata: {
      rating: record.rating,
      ranking: record.ranking,
      problemsSolved: record.problemsSolved,
      totalProblems: record.totalProblems,
    },
  };
}

export function normalizeContestsBatch(
  payload: LcContestsPayload,
  timeZone: string,
): NormalizedBatch {
  const records = normalizeContests(payload, timeZone);
  const dates = records.contests.map((contest) => contest.localDate).sort();
  return {
    capability: "contests",
    events: records.contests.map(contestToEvent),
    records: [records],
    observedRange:
      dates.length === 0
        ? null
        : { from: dates[0] as LocalDate, to: dates[dates.length - 1] as LocalDate },
  };
}

// ---------------------------------------------------------------------------
// Recent accepted submissions (the observation window)
// ---------------------------------------------------------------------------

export interface LcSubmissionRecord {
  /** LeetCode's own submission id - stable, so re-syncing deduplicates. */
  readonly externalId: string;
  readonly titleSlug: string;
  readonly title: string;
  readonly submittedAt: Date;
  readonly localDate: LocalDate;
  readonly url: string;
}

export function normalizeRecentSubmissions(
  payload: LcRecentSubmissionsPayload,
  timeZone: string,
): LcSubmissionRecord[] {
  return (payload.recentAcSubmissionList ?? []).map((entry) => {
    // `timestamp` is epoch SECONDS delivered as a string.
    const submittedAt = new Date(Number(entry.timestamp) * 1000);
    return {
      externalId: entry.id,
      titleSlug: entry.titleSlug,
      title: entry.title,
      submittedAt,
      localDate: toLocalDate(submittedAt, timeZone),
      url: `https://leetcode.com/problems/${entry.titleSlug}/`,
    };
  });
}

export function submissionToEvent(record: LcSubmissionRecord): NormalizedEvent {
  return {
    domain: LEETCODE_DOMAIN,
    // recentAcSubmissionList reports a real submission timestamp.
    timestampPrecision: "EXACT",
    provenance: "PROVIDER_EVENT",
    sourceTable: "problem_submissions",
    // Every entry from this endpoint is an ACCEPTED submission by definition.
    type: "problem_solved",
    externalRef: record.externalId,
    occurredAt: record.submittedAt,
    localDate: record.localDate,
    title: record.title,
    url: record.url,
    quantity: 1,
    unit: "count",
    isPrivate: false,
    providerMetadata: { titleSlug: record.titleSlug },
  };
}

export function normalizeRecentSubmissionsBatch(
  payload: LcRecentSubmissionsPayload,
  timeZone: string,
): NormalizedBatch {
  const records = normalizeRecentSubmissions(payload, timeZone);
  const dates = records.map((record) => record.localDate).sort();
  return {
    capability: "recent_submissions",
    events: records.map(submissionToEvent),
    records,
    observedRange:
      dates.length === 0
        ? null
        : { from: dates[0] as LocalDate, to: dates[dates.length - 1] as LocalDate },
  };
}

/** Maps LeetCode's difficulty label onto our enum. */
export function mapDifficulty(
  difficulty: string | null | undefined,
): "EASY" | "MEDIUM" | "HARD" | "UNKNOWN" {
  switch (difficulty) {
    case "Easy":
      return "EASY";
    case "Medium":
      return "MEDIUM";
    case "Hard":
      return "HARD";
    default:
      return "UNKNOWN";
  }
}
