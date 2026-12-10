/**
 * LeetCode GraphQL documents.
 *
 * LeetCode publishes NO official, documented public API. These queries target
 * the same endpoint its own web app uses, with public profile data only:
 *   - no session cookie, so no authenticated-only data is reached
 *   - no CSRF token, so no mutation is even possible
 *   - polite request spacing and a plain User-Agent
 *
 * Nothing here attempts to defeat authentication or bot protection. If LeetCode
 * blocks or changes these shapes, the adapter degrades to a recorded failure
 * and the API keeps serving what was already synced - which is exactly why this
 * provider was built last and isolated hardest (F6).
 *
 * Every field below was verified against the live endpoint on 2026-12-10.
 */

/**
 * Profile plus LIFETIME submission statistics.
 *
 * Two stat blocks, and the difference matters:
 *   submitStatsGlobal.acSubmissionNum - ACCEPTED only
 *       .count       = unique problems solved
 *       .submissions = accepted submission count
 *   submitStats.totalSubmissionNum    - ALL submissions
 *       .count       = unique problems attempted
 *       .submissions = total submission count
 *
 * The second block is what makes a real acceptance rate possible: without a
 * total-submissions denominator the rate would have to be null.
 */
export const PROFILE_QUERY = /* GraphQL */ `
  query MeApiProfile($username: String!) {
    matchedUser(username: $username) {
      username
      githubUrl
      profile {
        realName
        aboutMe
        countryName
        company
        school
        ranking
        reputation
        userAvatar
      }
      submitStatsGlobal {
        acSubmissionNum {
          difficulty
          count
          submissions
        }
      }
      submitStats {
        totalSubmissionNum {
          difficulty
          count
          submissions
        }
      }
      languageProblemCount {
        languageName
        problemsSolved
      }
    }
  }
`;

/**
 * Topic statistics, as LEETCODE-REPORTED AGGREGATES.
 *
 * These are per-tag solved counts for the whole account, not per-submission
 * data we could derive ourselves. They are stored as snapshots and labelled
 * provider-reported, never recomputed from our 20-submission window.
 */
export const TOPICS_QUERY = /* GraphQL */ `
  query MeApiTopics($username: String!) {
    matchedUser(username: $username) {
      tagProblemCounts {
        fundamental {
          tagName
          tagSlug
          problemsSolved
        }
        intermediate {
          tagName
          tagSlug
          problemsSolved
        }
        advanced {
          tagName
          tagSlug
          problemsSolved
        }
      }
    }
  }
`;

/**
 * Contest rating, ranking and per-contest history.
 *
 * VERIFIED (F7): `userContestRanking` is **null** for a user who has never
 * entered a contest - not a zero-filled object. That null is propagated as
 * null, because 0 would assert they competed and scored nothing.
 */
export const CONTESTS_QUERY = /* GraphQL */ `
  query MeApiContests($username: String!) {
    userContestRanking(username: $username) {
      attendedContestsCount
      rating
      globalRanking
      totalParticipants
      topPercentage
    }
    userContestRankingHistory(username: $username) {
      attended
      trendDirection
      problemsSolved
      totalProblems
      finishTimeInSeconds
      rating
      ranking
      contest {
        title
        startTime
      }
    }
  }
`;

/**
 * The recent accepted-submission window.
 *
 * VERIFIED HARD CAP (F25): LeetCode returns at most **20** entries no matter
 * what `limit` is set to - requests for 50 and 100 both came back with 20.
 * There is no cursor, no offset and no date filter, so this is a sliding
 * observation window and NOT a submission history. It can never be backfilled;
 * history only accrues forward from the first sync.
 */
export const RECENT_SUBMISSIONS_QUERY = /* GraphQL */ `
  query MeApiRecentAccepted($username: String!, $limit: Int!) {
    recentAcSubmissionList(username: $username, limit: $limit) {
      id
      title
      titleSlug
      timestamp
    }
  }
`;

/** Per-problem difficulty, so a stored submission can be classified. */
export const PROBLEM_QUERY = /* GraphQL */ `
  query MeApiProblem($titleSlug: String!) {
    question(titleSlug: $titleSlug) {
      questionFrontendId
      title
      titleSlug
      difficulty
      topicTags {
        name
        slug
      }
    }
  }
`;
