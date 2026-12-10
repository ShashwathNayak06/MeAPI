/**
 * Zod contract schemas for LeetCode payloads.
 *
 * These matter more here than for any other provider: LeetCode's GraphQL is
 * unofficial and undocumented, so it can change without notice. A schema
 * mismatch must surface as a parse error naming the field - classified
 * SCHEDULED-drift and therefore NOT retried - rather than as a silently wrong
 * number (F6).
 *
 * Nullable in exactly the places the live API is nullable:
 *   - `matchedUser` is null for an unknown username
 *   - `userContestRanking` is null for a user who never competed (F7)
 *   - `userContestRankingHistory` can be null or empty
 *   - profile fields are frequently absent on sparse accounts
 */
import { z } from "zod";

/** One row of `acSubmissionNum` / `totalSubmissionNum`. */
export const LcStatRowSchema = z.object({
  difficulty: z.enum(["All", "Easy", "Medium", "Hard"]),
  /** Unique PROBLEMS in this bucket. */
  count: z.number().int(),
  /** SUBMISSIONS in this bucket. A different number from `count`. */
  submissions: z.number().int(),
});

export const LcProfileSchema = z.object({
  matchedUser: z
    .object({
      username: z.string().min(1),
      githubUrl: z.string().nullable().optional(),
      profile: z
        .object({
          realName: z.string().nullable().optional(),
          aboutMe: z.string().nullable().optional(),
          countryName: z.string().nullable().optional(),
          company: z.string().nullable().optional(),
          school: z.string().nullable().optional(),
          // Absent/0 for users below LeetCode's ranking threshold.
          ranking: z.number().int().nullable().optional(),
          reputation: z.number().int().nullable().optional(),
          userAvatar: z.string().nullable().optional(),
        })
        .nullable(),
      submitStatsGlobal: z
        .object({ acSubmissionNum: z.array(LcStatRowSchema) })
        .nullable(),
      submitStats: z
        .object({ totalSubmissionNum: z.array(LcStatRowSchema) })
        .nullable()
        .optional(),
      languageProblemCount: z
        .array(z.object({ languageName: z.string(), problemsSolved: z.number().int() }))
        .nullable()
        .optional(),
    })
    // Null means the username does not exist or is not public. That is a
    // configuration problem, never zero activity.
    .nullable(),
});

export type LcProfilePayload = z.infer<typeof LcProfileSchema>;

const TagRowSchema = z.object({
  tagName: z.string(),
  tagSlug: z.string(),
  problemsSolved: z.number().int(),
});

export const LcTopicsSchema = z.object({
  matchedUser: z
    .object({
      tagProblemCounts: z
        .object({
          fundamental: z.array(TagRowSchema).default([]),
          intermediate: z.array(TagRowSchema).default([]),
          advanced: z.array(TagRowSchema).default([]),
        })
        .nullable(),
    })
    .nullable(),
});

export type LcTopicsPayload = z.infer<typeof LcTopicsSchema>;

export const LcContestsSchema = z.object({
  // VERIFIED null for a user who never competed (F7).
  userContestRanking: z
    .object({
      attendedContestsCount: z.number().int(),
      // A float, e.g. 1435.121.
      rating: z.number(),
      globalRanking: z.number().int().nullable(),
      totalParticipants: z.number().int().nullable(),
      topPercentage: z.number().nullable(),
    })
    .nullable(),
  userContestRankingHistory: z
    .array(
      z.object({
        attended: z.boolean(),
        trendDirection: z.string().nullable().optional(),
        problemsSolved: z.number().int(),
        totalProblems: z.number().int(),
        finishTimeInSeconds: z.number().int().nullable().optional(),
        rating: z.number(),
        ranking: z.number().int().nullable(),
        contest: z.object({
          title: z.string(),
          // Epoch seconds, as a number.
          startTime: z.number().int(),
        }),
      }),
    )
    .nullable(),
});

export type LcContestsPayload = z.infer<typeof LcContestsSchema>;

export const LcRecentSubmissionsSchema = z.object({
  recentAcSubmissionList: z
    .array(
      z.object({
        /** Stable submission id, as a STRING in this API. */
        id: z.string().min(1),
        title: z.string(),
        titleSlug: z.string().min(1),
        /** Epoch seconds, as a string. */
        timestamp: z.string().min(1),
      }),
    )
    .nullable(),
});

export type LcRecentSubmissionsPayload = z.infer<typeof LcRecentSubmissionsSchema>;

export const LcProblemSchema = z.object({
  question: z
    .object({
      questionFrontendId: z.string().nullable().optional(),
      title: z.string(),
      titleSlug: z.string(),
      difficulty: z.enum(["Easy", "Medium", "Hard"]).nullable().optional(),
      topicTags: z
        .array(z.object({ name: z.string(), slug: z.string() }))
        .nullable()
        .optional(),
    })
    .nullable(),
});

export type LcProblemPayload = z.infer<typeof LcProblemSchema>;
