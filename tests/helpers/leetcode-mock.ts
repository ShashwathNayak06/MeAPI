/**
 * Deterministic, offline LeetCode GraphQL transport.
 *
 * Payload shapes are copied from the live API (verified 2026-12-10 against the
 * owner's public profile), including the details that drive correctness:
 *   - `acSubmissionNum[].count` is unique PROBLEMS, `.submissions` is accepted
 *     SUBMISSIONS; the two differ (229 vs 409 on the real account)
 *   - `totalSubmissionNum` is a separate block and is the ONLY acceptance-rate
 *     denominator; without it no rate can be computed
 *   - `recentAcSubmissionList` is capped at 20 entries no matter what `limit`
 *     asks for, which is why it is an observation window and not a history
 *   - `userContestRanking` is null for a user who never competed
 *   - errors arrive as HTTP 200 with an `errors` array
 */

export interface LcRecordedRequest {
  readonly operation: string;
  readonly variables: Record<string, unknown>;
}

export interface LcMockScenario {
  /** Serve `matchedUser: null` - an unknown or private username. */
  readonly unknownUser?: boolean;
  /** Serve `userContestRanking: null` - never competed. */
  readonly noContests?: boolean;
  /** Omit `submitStats.totalSubmissionNum`, removing the rate denominator. */
  readonly withoutTotalSubmissions?: boolean;
  /** How many recent accepted submissions to serve (the API caps at 20). */
  readonly recentCount?: number;
  /**
   * Replace the recent window wholesale, so a second sync can simulate the
   * window having fully turned over between runs.
   */
  readonly recentOverride?: ReadonlyArray<{
    id: string;
    title: string;
    titleSlug: string;
    timestamp: string;
  }>;
  /** Fail the first N calls to this operation with a GraphQL `errors` array. */
  readonly graphqlErrors?: { operation: string; times: number; message: string };
  /** Serve an HTTP status instead of a body. */
  readonly httpStatus?: { operation: string; times: number; status: number };
  /** Drop a required field, to exercise schema-drift detection. */
  readonly driftProfile?: boolean;
  /** Serve `tagProblemCounts: null`. */
  readonly noTopics?: boolean;
}

export interface LcMockTransport {
  readonly fetchImpl: typeof fetch;
  readonly requests: LcRecordedRequest[];
  countCalls(operation: string): number;
}

/** The real cap on `recentAcSubmissionList`, verified against the live API. */
export const LC_WINDOW_CAP = 20;

/**
 * One synthetic accepted submission.
 *
 * Index 0 is the most recent, matching LeetCode's ordering (newest first).
 */
export function makeRecentSubmission(index: number) {
  return {
    id: String(1_500_000_000 + index),
    title: `Mock Problem ${index}`,
    titleSlug: `mock-problem-${index}`,
    // One per day going backwards from 2026-12-01 12:00Z (mid-IST-day).
    timestamp: String(Math.floor(Date.UTC(2026, 11, 1 - index, 12, 0, 0) / 1000)),
  };
}

const FUNDAMENTAL_TAGS = [
  { tagName: "Array", tagSlug: "array", problemsSolved: 120 },
  { tagName: "String", tagSlug: "string", problemsSolved: 45 },
  { tagName: "Hash Table", tagSlug: "hash-table", problemsSolved: 60 },
];
const INTERMEDIATE_TAGS = [
  { tagName: "Dynamic Programming", tagSlug: "dynamic-programming", problemsSolved: 30 },
  { tagName: "Graph", tagSlug: "graph", problemsSolved: 12 },
];
const ADVANCED_TAGS = [{ tagName: "Segment Tree", tagSlug: "segment-tree", problemsSolved: 2 }];

export function createLeetCodeMock(scenario: LcMockScenario = {}): LcMockTransport {
  const requests: LcRecordedRequest[] = [];
  const errorCounts = new Map<string, number>();
  let httpCount = 0;

  const impl = async (_input: unknown, init?: RequestInit): Promise<Response> => {
    const body = JSON.parse(String(init?.body ?? "{}")) as {
      query: string;
      variables: Record<string, unknown>;
    };
    // Dispatch on the operation name embedded in the query text.
    const operation = /query\s+(\w+)/.exec(body.query)?.[1] ?? "unknown";
    requests.push({ operation, variables: body.variables });

    const json = (payload: unknown, status = 200): Response =>
      new Response(JSON.stringify(payload), {
        status,
        headers: { "content-type": "application/json" },
      });

    if (scenario.httpStatus?.operation === operation && httpCount < scenario.httpStatus.times) {
      httpCount += 1;
      return json({ message: "upstream" }, scenario.httpStatus.status);
    }

    if (
      scenario.graphqlErrors?.operation === operation &&
      (errorCounts.get(operation) ?? 0) < scenario.graphqlErrors.times
    ) {
      errorCounts.set(operation, (errorCounts.get(operation) ?? 0) + 1);
      // HTTP 200 carrying errors - the trap the client must not fall into.
      return json({ data: null, errors: [{ message: scenario.graphqlErrors.message }] });
    }

    switch (operation) {
      case "MeApiProfile": {
        if (scenario.unknownUser === true) return json({ data: { matchedUser: null } });
        if (scenario.driftProfile === true) {
          // `username` gone: Zod must reject rather than invent a value.
          return json({ data: { matchedUser: { profile: null, submitStatsGlobal: null } } });
        }
        return json({
          data: {
            matchedUser: {
              username: "mock-user",
              githubUrl: "https://github.com/mock-user",
              profile: {
                realName: "Mock User",
                aboutMe: "",
                countryName: "India",
                company: null,
                school: "Example University",
                ranking: 756_919,
                reputation: 0,
                userAvatar: "https://example.invalid/a.png",
              },
              submitStatsGlobal: {
                // count = unique problems, submissions = accepted submissions.
                acSubmissionNum: [
                  { difficulty: "All", count: 229, submissions: 409 },
                  { difficulty: "Easy", count: 112, submissions: 190 },
                  { difficulty: "Medium", count: 106, submissions: 198 },
                  { difficulty: "Hard", count: 11, submissions: 21 },
                ],
              },
              ...(scenario.withoutTotalSubmissions === true
                ? {}
                : {
                    submitStats: {
                      totalSubmissionNum: [
                        // count = problems attempted, submissions = ALL submissions.
                        { difficulty: "All", count: 251, submissions: 631 },
                        { difficulty: "Easy", count: 118, submissions: 240 },
                        { difficulty: "Medium", count: 118, submissions: 330 },
                        { difficulty: "Hard", count: 15, submissions: 61 },
                      ],
                    },
                  }),
              languageProblemCount: [
                { languageName: "C++", problemsSolved: 220 },
                { languageName: "Java", problemsSolved: 11 },
              ],
            },
          },
        });
      }

      case "MeApiTopics": {
        if (scenario.unknownUser === true) return json({ data: { matchedUser: null } });
        if (scenario.noTopics === true) {
          return json({ data: { matchedUser: { tagProblemCounts: null } } });
        }
        return json({
          data: {
            matchedUser: {
              tagProblemCounts: {
                fundamental: FUNDAMENTAL_TAGS,
                intermediate: INTERMEDIATE_TAGS,
                advanced: ADVANCED_TAGS,
              },
            },
          },
        });
      }

      case "MeApiContests": {
        if (scenario.noContests === true) {
          // A user who never competed: null summary, and history may still
          // list contests with attended=false.
          return json({
            data: {
              userContestRanking: null,
              userContestRankingHistory: [
                {
                  attended: false,
                  trendDirection: "NONE",
                  problemsSolved: 0,
                  totalProblems: 4,
                  finishTimeInSeconds: null,
                  rating: 1500,
                  ranking: null,
                  contest: {
                    title: "Weekly Contest 400",
                    startTime: Math.floor(Date.UTC(2026, 5, 7, 2, 30, 0) / 1000),
                  },
                },
              ],
            },
          });
        }
        return json({
          data: {
            userContestRanking: {
              attendedContestsCount: 2,
              rating: 1435.121,
              globalRanking: 609_203,
              totalParticipants: 1_780_000,
              topPercentage: 68.46,
            },
            userContestRankingHistory: [
              {
                attended: true,
                trendDirection: "UP",
                problemsSolved: 2,
                totalProblems: 4,
                finishTimeInSeconds: 3600,
                rating: 1478.89,
                ranking: 12_345,
                contest: {
                  title: "Weekly Contest 401",
                  startTime: Math.floor(Date.UTC(2026, 5, 14, 2, 30, 0) / 1000),
                },
              },
              {
                attended: true,
                trendDirection: "DOWN",
                problemsSolved: 1,
                totalProblems: 4,
                finishTimeInSeconds: 2400,
                rating: 1435.121,
                ranking: 20_111,
                // 18:35Z -> the NEXT IST day, exercising the day seam.
                contest: {
                  title: "Biweekly Contest 130",
                  startTime: Math.floor(Date.UTC(2026, 5, 20, 18, 35, 0) / 1000),
                },
              },
              {
                // Not attended: must never become a participation row.
                attended: false,
                trendDirection: "NONE",
                problemsSolved: 0,
                totalProblems: 4,
                finishTimeInSeconds: null,
                rating: 1435.121,
                ranking: null,
                contest: {
                  title: "Weekly Contest 402",
                  startTime: Math.floor(Date.UTC(2026, 5, 21, 2, 30, 0) / 1000),
                },
              },
            ],
          },
        });
      }

      case "MeApiRecentAccepted": {
        if (scenario.recentOverride !== undefined) {
          return json({ data: { recentAcSubmissionList: [...scenario.recentOverride] } });
        }
        // The server caps the list regardless of the requested `limit`.
        const requested = Number(scenario.recentCount ?? LC_WINDOW_CAP);
        const size = Math.min(requested, LC_WINDOW_CAP);
        const list = Array.from({ length: size }, (_unused, index) =>
          makeRecentSubmission(index),
        );
        return json({ data: { recentAcSubmissionList: list } });
      }

      case "MeApiProblem": {
        const slug = String(body.variables["titleSlug"] ?? "");
        const index = Number(/\d+$/.exec(slug)?.[0] ?? "0");
        return json({
          data: {
            question: {
              questionFrontendId: String(100 + index),
              title: `Mock Problem ${index}`,
              titleSlug: slug,
              difficulty: (["Easy", "Medium", "Hard"] as const)[index % 3],
              topicTags: [
                { name: "Array", slug: "array" },
                { name: "Hash Table", slug: "hash-table" },
              ],
            },
          },
        });
      }

      default:
        return json({ data: null, errors: [{ message: `unknown operation ${operation}` }] });
    }
  };

  return {
    fetchImpl: impl as unknown as typeof fetch,
    requests,
    countCalls: (operation: string) =>
      requests.filter((request) => request.operation === operation).length,
  };
}
