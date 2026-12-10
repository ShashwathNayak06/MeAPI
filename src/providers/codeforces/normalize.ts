/**
 * Pure normalisation for Codeforces.
 *
 * ---------------------------------------------------------------------------
 * PROBLEM IDENTITY
 * ---------------------------------------------------------------------------
 * Codeforces publishes no global problem id (verified, F5). A problem is
 * addressed by `contestId` + `index`, so the stable external id is
 * `"<contestId>-<index>"` - e.g. `"2286-H"`. Gym and archive problems can lack
 * a contestId; those use `"problemset-<index>"` so they still deduplicate
 * rather than colliding on a bare index.
 *
 * ---------------------------------------------------------------------------
 * SOLVED vs ACCEPTED
 * ---------------------------------------------------------------------------
 * These are different numbers and never conflated:
 *   - unique problems solved  = COUNT(DISTINCT problem) where verdict OK
 *   - accepted submissions    = COUNT(submissions) where verdict OK
 * Re-solving the same problem five times is one solved problem and five
 * accepted submissions.
 */
import { toLocalDate, type LocalDate } from "../../lib/time.ts";
import type { NormalizedBatch, NormalizedEvent } from "../types.ts";
import type {
  CfProblem,
  CfRatingChange,
  CfSubmission,
  CfUser,
} from "./schemas.ts";

export const CODEFORCES_DOMAIN = "PROBLEM_SOLVING";

/** Stable identity for a Codeforces problem. */
export function problemExternalId(problem: Pick<CfProblem, "contestId" | "index">): string {
  return problem.contestId === undefined
    ? `problemset-${problem.index}`
    : `${problem.contestId}-${problem.index}`;
}

export function problemUrl(problem: Pick<CfProblem, "contestId" | "index">): string | null {
  if (problem.contestId === undefined) return null;
  return `https://codeforces.com/contest/${problem.contestId}/problem/${problem.index}`;
}

/**
 * Maps a Codeforces verdict onto our normalised enum while keeping the raw
 * string, so normalisation is never lossy (decision D3).
 */
export function mapVerdict(verdict: string | undefined): {
  verdict:
    | "ACCEPTED"
    | "WRONG_ANSWER"
    | "TIME_LIMIT_EXCEEDED"
    | "MEMORY_LIMIT_EXCEEDED"
    | "RUNTIME_ERROR"
    | "COMPILE_ERROR"
    | "PARTIAL"
    | "PENDING"
    | "OTHER";
  isAccepted: boolean;
} {
  switch (verdict) {
    case "OK":
      return { verdict: "ACCEPTED", isAccepted: true };
    case "WRONG_ANSWER":
      return { verdict: "WRONG_ANSWER", isAccepted: false };
    case "TIME_LIMIT_EXCEEDED":
      return { verdict: "TIME_LIMIT_EXCEEDED", isAccepted: false };
    case "MEMORY_LIMIT_EXCEEDED":
      return { verdict: "MEMORY_LIMIT_EXCEEDED", isAccepted: false };
    case "IDLENESS_LIMIT_EXCEEDED":
      // A time-based limit, so TLE is the closest normalised bucket. The exact
      // Codeforces verdict survives in `rawVerdict` either way.
      return { verdict: "TIME_LIMIT_EXCEEDED", isAccepted: false };
    case "RUNTIME_ERROR":
      return { verdict: "RUNTIME_ERROR", isAccepted: false };
    case "COMPILATION_ERROR":
      return { verdict: "COMPILE_ERROR", isAccepted: false };
    case "PARTIAL":
      return { verdict: "PARTIAL", isAccepted: false };
    case "TESTING":
    case undefined:
      // Still being judged. Not a failure, and definitely not an acceptance.
      return { verdict: "PENDING", isAccepted: false };
    default:
      // SKIPPED, CHALLENGED, PRESENTATION_ERROR, REJECTED, ...
      return { verdict: "OTHER", isAccepted: false };
  }
}

// ---------------------------------------------------------------------------
// Profile
// ---------------------------------------------------------------------------

export interface CfProfileRecord {
  readonly handle: string;
  readonly displayName: string | null;
  readonly country: string | null;
  readonly organization: string | null;
  /** Null for an unrated user - NOT zero. */
  readonly rating: number | null;
  readonly maxRating: number | null;
  readonly rank: string | null;
  readonly maxRank: string | null;
  readonly contribution: number | null;
  readonly friendOfCount: number | null;
  readonly registeredAt: Date | null;
}

export function normalizeProfile(user: CfUser): CfProfileRecord {
  const name = [user.firstName, user.lastName].filter((part) => part !== undefined).join(" ");
  return {
    handle: user.handle,
    displayName: name === "" ? null : name,
    country: user.country ?? null,
    organization: user.organization ?? null,
    // An unrated user has no rating field. Reporting 0 would claim they
    // competed and scored nothing.
    rating: user.rating ?? null,
    maxRating: user.maxRating ?? null,
    rank: user.rank ?? null,
    maxRank: user.maxRank ?? null,
    contribution: user.contribution ?? null,
    friendOfCount: user.friendOfCount ?? null,
    registeredAt:
      user.registrationTimeSeconds === undefined
        ? null
        : new Date(user.registrationTimeSeconds * 1000),
  };
}

// ---------------------------------------------------------------------------
// Contests and rating history
// ---------------------------------------------------------------------------

export interface CfContestRecord {
  readonly externalId: string;
  readonly name: string;
  readonly participatedAt: Date;
  readonly localDate: LocalDate;
  readonly rank: number;
  readonly oldRating: number;
  readonly newRating: number;
  readonly ratingChange: number;
}

export function normalizeRatingChange(
  change: CfRatingChange,
  timeZone: string,
): CfContestRecord {
  const participatedAt = new Date(change.ratingUpdateTimeSeconds * 1000);
  return {
    externalId: String(change.contestId),
    name: change.contestName,
    participatedAt,
    localDate: toLocalDate(participatedAt, timeZone),
    rank: change.rank,
    oldRating: change.oldRating,
    newRating: change.newRating,
    // Stored explicitly rather than recomputed at read time, so a rating
    // history series needs no arithmetic in the query.
    ratingChange: change.newRating - change.oldRating,
  };
}

export function contestToEvent(record: CfContestRecord): NormalizedEvent {
  return {
    domain: CODEFORCES_DOMAIN,
    // Codeforces reports creationTimeSeconds, a real submission instant.
    timestampPrecision: "EXACT",
    provenance: "PROVIDER_EVENT",
    sourceTable: "problem_submissions",
    type: "contest",
    externalRef: record.externalId,
    occurredAt: record.participatedAt,
    localDate: record.localDate,
    title: record.name,
    url: `https://codeforces.com/contest/${record.externalId}`,
    quantity: 1,
    unit: "count",
    isPrivate: false,
    providerMetadata: {
      rank: record.rank,
      oldRating: record.oldRating,
      newRating: record.newRating,
      ratingChange: record.ratingChange,
    },
  };
}

export function normalizeContestsBatch(
  changes: readonly CfRatingChange[],
  timeZone: string,
): NormalizedBatch {
  const records = changes.map((change) => normalizeRatingChange(change, timeZone));
  const dates = records.map((record) => record.localDate).sort();
  return {
    capability: "contests",
    events: records.map(contestToEvent),
    records,
    observedRange:
      dates.length === 0
        ? null
        : { from: dates[0] as LocalDate, to: dates[dates.length - 1] as LocalDate },
  };
}

// ---------------------------------------------------------------------------
// Submissions
// ---------------------------------------------------------------------------

export interface CfSubmissionRecord {
  readonly externalId: string;
  readonly submittedAt: Date;
  readonly localDate: LocalDate;
  readonly verdict: ReturnType<typeof mapVerdict>["verdict"];
  readonly rawVerdict: string;
  readonly isAccepted: boolean;
  readonly language: string;
  readonly runtimeMs: number | null;
  readonly memoryBytes: number | null;
  readonly passedTestCount: number | null;
  readonly contestExternalId: string | null;
  readonly participantType: string | null;
  readonly url: string | null;
  readonly problem: {
    readonly externalId: string;
    readonly title: string;
    readonly index: string;
    readonly contestExternalId: string | null;
    readonly ratingValue: number | null;
    readonly tags: readonly string[];
    readonly url: string | null;
  };
}

export function normalizeSubmission(
  submission: CfSubmission,
  timeZone: string,
): CfSubmissionRecord {
  const submittedAt = new Date(submission.creationTimeSeconds * 1000);
  const mapped = mapVerdict(submission.verdict);

  return {
    // Codeforces submission ids are globally unique integers, so this alone
    // makes re-syncing idempotent.
    externalId: String(submission.id),
    submittedAt,
    localDate: toLocalDate(submittedAt, timeZone),
    verdict: mapped.verdict,
    rawVerdict: submission.verdict ?? "TESTING",
    isAccepted: mapped.isAccepted,
    language: submission.programmingLanguage,
    runtimeMs: submission.timeConsumedMillis ?? null,
    memoryBytes: submission.memoryConsumedBytes ?? null,
    passedTestCount: submission.passedTestCount ?? null,
    contestExternalId:
      submission.contestId === undefined ? null : String(submission.contestId),
    participantType: submission.author.participantType ?? null,
    url:
      submission.contestId === undefined
        ? null
        : `https://codeforces.com/contest/${submission.contestId}/submission/${submission.id}`,
    problem: {
      externalId: problemExternalId(submission.problem),
      title: submission.problem.name,
      index: submission.problem.index,
      contestExternalId:
        submission.problem.contestId === undefined
          ? null
          : String(submission.problem.contestId),
      // Usually present on user.status (207/212 on a real account) but absent
      // for unrated problems such as `*special` contests. Null means "no
      // rating", never "difficulty zero"; problem_metadata fills gaps where a
      // rating does exist.
      ratingValue: submission.problem.rating ?? null,
      tags: submission.problem.tags,
      url: problemUrl(submission.problem),
    },
  };
}

/**
 * An accepted submission is an activity event; a rejected one is not.
 *
 * Emitting every attempt would make the unified timeline count failed tries as
 * achievements. Attempt volume is still available from problem_submissions.
 */
export function submissionToEvent(record: CfSubmissionRecord): NormalizedEvent | null {
  if (!record.isAccepted) return null;
  return {
    domain: CODEFORCES_DOMAIN,
    // ratingUpdateTimeSeconds is a real instant. The rating change IS this
    // event, not a second one - see D42.
    timestampPrecision: "EXACT",
    provenance: "PROVIDER_EVENT",
    sourceTable: "contest_participations",
    type: "problem_solved",
    externalRef: record.externalId,
    occurredAt: record.submittedAt,
    localDate: record.localDate,
    title: record.problem.title,
    url: record.url,
    quantity: 1,
    unit: "count",
    isPrivate: false,
    providerMetadata: {
      problem: record.problem.externalId,
      language: record.language,
      ratingValue: record.problem.ratingValue,
    },
  };
}

export function normalizeSubmissionsBatch(
  submissions: readonly CfSubmission[],
  timeZone: string,
): NormalizedBatch {
  const records = submissions.map((submission) => normalizeSubmission(submission, timeZone));
  const dates = records.map((record) => record.localDate).sort();
  const events = records
    .map(submissionToEvent)
    .filter((event): event is NormalizedEvent => event !== null);

  return {
    capability: "submissions",
    events,
    records,
    observedRange:
      dates.length === 0
        ? null
        : { from: dates[0] as LocalDate, to: dates[dates.length - 1] as LocalDate },
  };
}

// ---------------------------------------------------------------------------
// Problem metadata
// ---------------------------------------------------------------------------

export interface CfProblemMetadataRecord {
  readonly externalId: string;
  readonly ratingValue: number | null;
  readonly tags: readonly string[];
}

/**
 * Difficulty and tags for problems, from `problemset.problems`.
 *
 * A separate pass because `user.status` does not guarantee either field: the
 * rating is absent for unrated problems and recently-added ones, and `tags`
 * can come back empty while a contest is fresh. This pass confirms and fills
 * gaps; it does not overwrite a known rating with null.
 */
export function normalizeProblemMetadata(
  problems: readonly CfProblem[],
): CfProblemMetadataRecord[] {
  return problems.map((problem) => ({
    externalId: problemExternalId(problem),
    ratingValue: problem.rating ?? null,
    tags: problem.tags,
  }));
}
