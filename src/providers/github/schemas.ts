/**
 * Zod contract schemas for GitHub payloads.
 *
 * These are the drift detector. When GitHub changes a field, the failure is a
 * parse error naming the exact path - not a silently wrong number in a
 * dashboard weeks later. `SCHEMA_DRIFT` is deliberately non-retryable.
 *
 * Deliberately permissive where GitHub is genuinely variable (nullable
 * language, absent commit stats) and strict where identity depends on it (ids,
 * timestamps, nameWithOwner).
 */
import { z } from "zod";

const isoDateTime = z.string().min(1);

export const RateLimitBlockSchema = z
  .object({
    limit: z.number().int(),
    cost: z.number().int(),
    remaining: z.number().int(),
    resetAt: isoDateTime,
  })
  .nullable()
  .optional();

// ---------------------------------------------------------------------------
// Profile
// ---------------------------------------------------------------------------

export const ViewerProfileSchema = z.object({
  viewer: z.object({
    login: z.string().min(1),
    name: z.string().nullable(),
    bio: z.string().nullable(),
    company: z.string().nullable(),
    location: z.string().nullable(),
    websiteUrl: z.string().nullable(),
    avatarUrl: z.string(),
    createdAt: isoDateTime,
    followers: z.object({ totalCount: z.number().int() }),
    following: z.object({ totalCount: z.number().int() }),
    repositories: z.object({ totalCount: z.number().int() }),
  }),
  rateLimit: RateLimitBlockSchema,
});

export type ViewerProfilePayload = z.infer<typeof ViewerProfileSchema>;

// ---------------------------------------------------------------------------
// Contributions
// ---------------------------------------------------------------------------

export const ContributionsSchema = z.object({
  user: z
    .object({
      contributionsCollection: z.object({
        startedAt: isoDateTime,
        endedAt: isoDateTime,
        hasAnyContributions: z.boolean(),
        totalCommitContributions: z.number().int(),
        totalIssueContributions: z.number().int(),
        totalPullRequestContributions: z.number().int(),
        totalPullRequestReviewContributions: z.number().int(),
        restrictedContributionsCount: z.number().int(),
        contributionCalendar: z.object({
          totalContributions: z.number().int(),
          weeks: z.array(
            z.object({
              contributionDays: z.array(
                z.object({
                  // GitHub returns a plain calendar date here.
                  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
                  contributionCount: z.number().int(),
                }),
              ),
            }),
          ),
        }),
        commitContributionsByRepository: z.array(
          z.object({
            repository: z.object({
              nameWithOwner: z.string().min(1),
              isPrivate: z.boolean(),
            }),
            contributions: z.object({ totalCount: z.number().int() }),
          }),
        ),
      }),
    })
    // A null user means the login does not exist or is not visible. That is a
    // configuration problem, not zero activity.
    .nullable(),
  rateLimit: RateLimitBlockSchema,
});

export type ContributionsPayload = z.infer<typeof ContributionsSchema>;

// ---------------------------------------------------------------------------
// Repositories
// ---------------------------------------------------------------------------

export const RepositoryNodeSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  nameWithOwner: z.string().min(1),
  description: z.string().nullable(),
  url: z.string(),
  homepageUrl: z.string().nullable(),
  isPrivate: z.boolean(),
  isFork: z.boolean(),
  isArchived: z.boolean(),
  diskUsage: z.number().int().nullable(),
  stargazerCount: z.number().int(),
  forkCount: z.number().int(),
  createdAt: isoDateTime,
  updatedAt: isoDateTime,
  pushedAt: isoDateTime.nullable(),
  owner: z.object({ login: z.string().min(1) }),
  primaryLanguage: z.object({ name: z.string() }).nullable(),
  defaultBranchRef: z.object({ name: z.string() }).nullable(),
  repositoryTopics: z.object({
    nodes: z.array(z.object({ topic: z.object({ name: z.string() }) })),
  }),
  watchers: z.object({ totalCount: z.number().int() }),
  issues: z.object({ totalCount: z.number().int() }),
  languages: z.object({
    edges: z.array(z.object({ size: z.number().int(), node: z.object({ name: z.string() }) })),
  }),
});

export const RepositoriesSchema = z.object({
  viewer: z.object({
    repositories: z.object({
      pageInfo: z.object({
        hasNextPage: z.boolean(),
        endCursor: z.string().nullable(),
      }),
      nodes: z.array(RepositoryNodeSchema),
    }),
  }),
  rateLimit: RateLimitBlockSchema,
});

export type RepositoryNode = z.infer<typeof RepositoryNodeSchema>;
export type RepositoriesPayload = z.infer<typeof RepositoriesSchema>;

// ---------------------------------------------------------------------------
// Commits (REST)
// ---------------------------------------------------------------------------

/**
 * A REST commit. `author` can be null for commits whose email matches no
 * GitHub account, and `stats`/`files` are absent from the list endpoint - both
 * are normal, so both are optional rather than a parse failure.
 */
export const RestCommitSchema = z.object({
  sha: z.string().min(7),
  html_url: z.string(),
  commit: z.object({
    message: z.string(),
    author: z
      .object({
        name: z.string().nullable().optional(),
        email: z.string().nullable().optional(),
        date: isoDateTime.nullable().optional(),
      })
      .nullable(),
    committer: z
      .object({
        name: z.string().nullable().optional(),
        email: z.string().nullable().optional(),
        date: isoDateTime.nullable().optional(),
      })
      .nullable(),
  }),
  author: z.object({ login: z.string() }).nullable().optional(),
  committer: z.object({ login: z.string() }).nullable().optional(),
  parents: z.array(z.object({ sha: z.string() })).default([]),
  stats: z
    .object({
      additions: z.number().int().optional(),
      deletions: z.number().int().optional(),
      total: z.number().int().optional(),
    })
    .nullable()
    .optional(),
});

export const RestCommitListSchema = z.array(RestCommitSchema);
export type RestCommit = z.infer<typeof RestCommitSchema>;

// ---------------------------------------------------------------------------
// Pull requests and issues (GraphQL search)
// ---------------------------------------------------------------------------

const SearchRepositorySchema = z.object({
  nameWithOwner: z.string().min(1),
  isPrivate: z.boolean(),
});

export const PullRequestNodeSchema = z.object({
  __typename: z.literal("PullRequest"),
  id: z.string().min(1),
  number: z.number().int(),
  title: z.string(),
  state: z.enum(["OPEN", "CLOSED", "MERGED"]),
  isDraft: z.boolean(),
  merged: z.boolean(),
  additions: z.number().int(),
  deletions: z.number().int(),
  changedFiles: z.number().int(),
  createdAt: isoDateTime,
  closedAt: isoDateTime.nullable(),
  mergedAt: isoDateTime.nullable(),
  url: z.string(),
  comments: z.object({ totalCount: z.number().int() }),
  repository: SearchRepositorySchema,
});

export const IssueNodeSchema = z.object({
  __typename: z.literal("Issue"),
  id: z.string().min(1),
  number: z.number().int(),
  title: z.string(),
  state: z.enum(["OPEN", "CLOSED"]),
  createdAt: isoDateTime,
  closedAt: isoDateTime.nullable(),
  url: z.string(),
  comments: z.object({ totalCount: z.number().int() }),
  repository: SearchRepositorySchema,
});

/**
 * A search for type:ISSUE returns both Issues and PullRequests, plus `{}` for
 * node types the fragment did not match. Unknown shapes are passed through and
 * filtered by `__typename` during normalisation rather than rejected, so an
 * unrelated node type cannot fail the whole page.
 */
export const SearchResultSchema = z.object({
  search: z.object({
    issueCount: z.number().int(),
    pageInfo: z.object({
      hasNextPage: z.boolean(),
      endCursor: z.string().nullable(),
    }),
    nodes: z.array(z.unknown()),
  }),
  rateLimit: RateLimitBlockSchema,
});

export type SearchResultPayload = z.infer<typeof SearchResultSchema>;

/** Parses one search node, returning null for anything we do not handle. */
export function parsePullRequestNode(node: unknown): z.infer<typeof PullRequestNodeSchema> | null {
  const result = PullRequestNodeSchema.safeParse(node);
  return result.success ? result.data : null;
}

export function parseIssueNode(node: unknown): z.infer<typeof IssueNodeSchema> | null {
  const result = IssueNodeSchema.safeParse(node);
  return result.success ? result.data : null;
}
