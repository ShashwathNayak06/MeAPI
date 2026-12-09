/**
 * GraphQL documents.
 *
 * GraphQL is used where REST would need many round-trips: the contribution
 * calendar (one request per year instead of nothing comparable in REST) and
 * repositories with their language byte counts (REST needs a separate
 * /languages call per repository).
 *
 * REST is used for commit history, where it has the parameters we need
 * (`since`/`until`/`author`/`sha`) and simple Link-header pagination.
 */

export const VIEWER_PROFILE_QUERY = /* GraphQL */ `
  query ViewerProfile {
    viewer {
      login
      name
      bio
      company
      location
      websiteUrl
      avatarUrl
      createdAt
      followers {
        totalCount
      }
      following {
        totalCount
      }
      repositories(privacy: PUBLIC) {
        totalCount
      }
    }
    rateLimit {
      limit
      cost
      remaining
      resetAt
    }
  }
`;

/**
 * The contribution calendar for one window.
 *
 * VERIFIED: `from`/`to` must be at most one year apart, so the caller walks
 * the history one year at a time (F1).
 *
 * VERIFIED LIMITATION (F15): `contributionCalendar.weeks[].contributionDays[]`
 * carries only `contributionCount` per day. The `total*Contributions` fields
 * below are for the WHOLE WINDOW, not per day, and are stored as
 * window-granularity snapshots rather than being spread across dates.
 *
 * `restrictedContributionsCount` is private activity the token cannot itemise.
 * It is counted but never described (requirement 5).
 */
export const CONTRIBUTIONS_QUERY = /* GraphQL */ `
  query Contributions($login: String!, $from: DateTime!, $to: DateTime!) {
    user(login: $login) {
      contributionsCollection(from: $from, to: $to) {
        startedAt
        endedAt
        hasAnyContributions
        totalCommitContributions
        totalIssueContributions
        totalPullRequestContributions
        totalPullRequestReviewContributions
        restrictedContributionsCount
        contributionCalendar {
          totalContributions
          weeks {
            contributionDays {
              date
              contributionCount
            }
          }
        }
        commitContributionsByRepository(maxRepositories: 100) {
          repository {
            nameWithOwner
            isPrivate
          }
          contributions {
            totalCount
          }
        }
      }
    }
    rateLimit {
      limit
      cost
      remaining
      resetAt
    }
  }
`;

/**
 * Repositories the viewer owns or collaborates on, with language bytes.
 *
 * `affiliations: [OWNER, COLLABORATOR, ORGANIZATION_MEMBER]` matters: a user's
 * contributions are not confined to repositories they own, and assuming
 * otherwise undercounts (explicit Phase 3 requirement).
 */
export const REPOSITORIES_QUERY = /* GraphQL */ `
  query Repositories($cursor: String) {
    viewer {
      repositories(
        first: 50
        after: $cursor
        orderBy: { field: PUSHED_AT, direction: DESC }
        affiliations: [OWNER, COLLABORATOR, ORGANIZATION_MEMBER]
        ownerAffiliations: [OWNER, COLLABORATOR, ORGANIZATION_MEMBER]
      ) {
        pageInfo {
          hasNextPage
          endCursor
        }
        nodes {
          id
          name
          nameWithOwner
          description
          url
          homepageUrl
          isPrivate
          isFork
          isArchived
          diskUsage
          stargazerCount
          forkCount
          createdAt
          updatedAt
          pushedAt
          owner {
            login
          }
          primaryLanguage {
            name
          }
          defaultBranchRef {
            name
          }
          repositoryTopics(first: 20) {
            nodes {
              topic {
                name
              }
            }
          }
          watchers {
            totalCount
          }
          issues(states: OPEN) {
            totalCount
          }
          languages(first: 20, orderBy: { field: SIZE, direction: DESC }) {
            edges {
              size
              node {
                name
              }
            }
          }
        }
      }
    }
    rateLimit {
      limit
      cost
      remaining
      resetAt
    }
  }
`;

/**
 * Pull requests authored by the viewer, across ALL repositories.
 *
 * Uses `search` rather than per-repository listing precisely because PRs
 * opened against repositories the user does not own must be captured.
 * Trade-off: GitHub's search caps results at 1,000 per query, so the caller
 * slices by date range to stay under the cap and records a coverage gap if a
 * slice saturates.
 */
export const AUTHORED_PULL_REQUESTS_QUERY = /* GraphQL */ `
  query AuthoredPullRequests($q: String!, $cursor: String) {
    search(query: $q, type: ISSUE, first: 50, after: $cursor) {
      issueCount
      pageInfo {
        hasNextPage
        endCursor
      }
      nodes {
        __typename
        ... on PullRequest {
          id
          number
          title
          state
          isDraft
          merged
          additions
          deletions
          changedFiles
          createdAt
          closedAt
          mergedAt
          url
          comments {
            totalCount
          }
          repository {
            nameWithOwner
            isPrivate
          }
        }
      }
    }
    rateLimit {
      limit
      cost
      remaining
      resetAt
    }
  }
`;

/** Issues authored by the viewer, across all repositories. Same caveat. */
export const AUTHORED_ISSUES_QUERY = /* GraphQL */ `
  query AuthoredIssues($q: String!, $cursor: String) {
    search(query: $q, type: ISSUE, first: 50, after: $cursor) {
      issueCount
      pageInfo {
        hasNextPage
        endCursor
      }
      nodes {
        __typename
        ... on Issue {
          id
          number
          title
          state
          createdAt
          closedAt
          url
          comments {
            totalCount
          }
          repository {
            nameWithOwner
            isPrivate
          }
        }
      }
    }
    rateLimit {
      limit
      cost
      remaining
      resetAt
    }
  }
`;
