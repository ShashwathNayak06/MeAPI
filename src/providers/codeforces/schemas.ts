/**
 * Zod contract schemas for Codeforces payloads.
 *
 * Shapes verified against the live API on 2026-12-10. Permissive exactly where
 * Codeforces genuinely varies:
 *   - `problem.rating` is OPTIONAL on `user.status`. Measured on a real
 *     account: 207 of 212 submissions carried it. It is absent for genuinely
 *     unrated problems (e.g. `*special` April-Fools contests) and for problems
 *     Codeforces has not yet rated. `problemset.problems` is the fallback and
 *     the confirmation source - not the only source.
 *   - `problem.tags` can be an empty array while a contest is recent.
 *   - `contestId` is absent for gym/practice problems outside a contest.
 */
import { z } from "zod";

export const CfUserSchema = z.object({
  handle: z.string().min(1),
  firstName: z.string().optional(),
  lastName: z.string().optional(),
  country: z.string().optional(),
  city: z.string().optional(),
  organization: z.string().optional(),
  // A completely unrated user has no rating fields at all, which is NOT the
  // same as a rating of zero.
  rating: z.number().int().optional(),
  maxRating: z.number().int().optional(),
  rank: z.string().optional(),
  maxRank: z.string().optional(),
  contribution: z.number().int().optional(),
  friendOfCount: z.number().int().optional(),
  avatar: z.string().optional(),
  titlePhoto: z.string().optional(),
  registrationTimeSeconds: z.number().int().optional(),
  lastOnlineTimeSeconds: z.number().int().optional(),
});

export const CfUserListSchema = z.array(CfUserSchema);
export type CfUser = z.infer<typeof CfUserSchema>;

export const CfRatingChangeSchema = z.object({
  contestId: z.number().int(),
  contestName: z.string(),
  handle: z.string(),
  rank: z.number().int(),
  ratingUpdateTimeSeconds: z.number().int(),
  oldRating: z.number().int(),
  newRating: z.number().int(),
});

export const CfRatingChangeListSchema = z.array(CfRatingChangeSchema);
export type CfRatingChange = z.infer<typeof CfRatingChangeSchema>;

export const CfProblemSchema = z.object({
  // Absent for gym problems and some archive entries.
  contestId: z.number().int().optional(),
  problemsetName: z.string().optional(),
  index: z.string().min(1),
  name: z.string(),
  type: z.string(),
  points: z.number().optional(),
  /**
   * Difficulty. Usually present on BOTH problemset.problems and user.status,
   * but optional on each: an unrated problem has no rating at all, and that
   * must stay null rather than becoming 0.
   */
  rating: z.number().int().optional(),
  tags: z.array(z.string()).default([]),
});

export type CfProblem = z.infer<typeof CfProblemSchema>;

export const CfSubmissionSchema = z.object({
  id: z.number().int(),
  contestId: z.number().int().optional(),
  creationTimeSeconds: z.number().int(),
  relativeTimeSeconds: z.number().int().optional(),
  problem: CfProblemSchema,
  author: z.object({
    contestId: z.number().int().optional(),
    participantId: z.number().int().optional(),
    members: z.array(z.object({ handle: z.string() })).default([]),
    participantType: z.string().optional(),
    ghost: z.boolean().optional(),
    teamId: z.number().int().optional(),
    teamName: z.string().optional(),
  }),
  programmingLanguage: z.string(),
  // A submission still being judged has no verdict yet.
  verdict: z.string().optional(),
  testset: z.string().optional(),
  passedTestCount: z.number().int().optional(),
  timeConsumedMillis: z.number().int().optional(),
  memoryConsumedBytes: z.number().int().optional(),
});

export const CfSubmissionListSchema = z.array(CfSubmissionSchema);
export type CfSubmission = z.infer<typeof CfSubmissionSchema>;

/** problemset.problems returns problems plus a parallel statistics array. */
export const CfProblemsetSchema = z.object({
  problems: z.array(CfProblemSchema),
  problemStatistics: z
    .array(
      z.object({
        contestId: z.number().int().optional(),
        index: z.string(),
        solvedCount: z.number().int(),
      }),
    )
    .default([]),
});

export type CfProblemset = z.infer<typeof CfProblemsetSchema>;
