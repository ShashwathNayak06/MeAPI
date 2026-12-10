/**
 * Deterministic, offline Codeforces transport.
 *
 * Payload shapes are copied from the live API (verified 2026-12-10), including
 * the details that matter for correctness:
 *   - submissions carry `tags` but NEVER `rating`
 *   - an unrated user has no `rating`/`maxRating` fields at all
 *   - failures arrive as HTTP 200 with `{"status":"FAILED","comment":...}`
 */

export interface CfRecordedRequest {
  readonly url: string;
  readonly method: string;
}

export interface CfMockScenario {
  /** Fail the first N matching calls with a FAILED envelope. */
  readonly failures?: Array<{ method: string; times: number; comment: string }>;
  /** Return HTTP statuses instead of an envelope. */
  readonly httpStatus?: { method: string; times: number; status: number };
  /** Total submissions to synthesise, for pagination tests. */
  readonly submissionCount?: number;
  /** Simulate an unrated user (no rating fields). */
  readonly unrated?: boolean;
  /** Serve an empty user array for a "successful" lookup. */
  readonly emptyUserList?: boolean;
}

export interface CfMockTransport {
  readonly fetchImpl: typeof fetch;
  readonly requests: CfRecordedRequest[];
  countCalls(method: string): number;
}

const TAGS = ["dp", "greedy", "implementation", "math", "graphs", "binary search"];

function makeSubmission(index: number) {
  // Spread across days so date bucketing is exercised; id is the natural key.
  const day = 1 + (index % 20);
  const contestId = 1800 + (index % 7);
  const problemIndex = String.fromCharCode(65 + (index % 5));
  const accepted = index % 3 !== 0;
  return {
    id: 300000 + index,
    contestId,
    // 2026-11-<day> at 12:00Z, well inside an IST day.
    creationTimeSeconds: Math.floor(Date.UTC(2026, 10, day, 12, 0, 0) / 1000),
    relativeTimeSeconds: 1200,
    problem: {
      contestId,
      index: problemIndex,
      name: `Problem ${contestId}${problemIndex}`,
      type: "PROGRAMMING",
      // VERIFIED: user.status carries tags but no `rating`.
      tags: [TAGS[index % TAGS.length] as string],
    },
    author: {
      contestId,
      participantId: 900 + index,
      members: [{ handle: "test-handle" }],
      participantType: index % 2 === 0 ? "CONTESTANT" : "PRACTICE",
      ghost: false,
    },
    programmingLanguage: index % 2 === 0 ? "C++20 (GCC 13)" : "Python 3.8.10",
    verdict: accepted ? "OK" : "WRONG_ANSWER",
    testset: "TESTS",
    passedTestCount: accepted ? 42 : 7,
    timeConsumedMillis: 120,
    memoryConsumedBytes: 2252800,
  };
}

export function createCodeforcesMock(scenario: CfMockScenario = {}): CfMockTransport {
  const requests: CfRecordedRequest[] = [];
  const failureCounts = new Map<string, number>();
  let httpCount = 0;

  const impl = async (input: string | Request | URL): Promise<Response> => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    requests.push({ url, method: "GET" });

    const parsed = new URL(url);
    const method = parsed.pathname.split("/").pop() ?? "";

    const json = (body: unknown, status = 200): Response =>
      new Response(JSON.stringify(body), {
        status,
        headers: { "content-type": "application/json" },
      });

    if (scenario.httpStatus?.method === method && httpCount < scenario.httpStatus.times) {
      httpCount += 1;
      return json({ message: "upstream" }, scenario.httpStatus.status);
    }

    for (const failure of scenario.failures ?? []) {
      if (failure.method !== method) continue;
      const used = failureCounts.get(method) ?? 0;
      if (used >= failure.times) continue;
      failureCounts.set(method, used + 1);
      // FAILED arrives with HTTP 200 - the trap this client must not fall into.
      return json({ status: "FAILED", comment: failure.comment });
    }

    if (method === "user.info") {
      if (scenario.emptyUserList === true) return json({ status: "OK", result: [] });
      const base = {
        handle: "test-handle",
        firstName: "Test",
        lastName: "User",
        country: "India",
        organization: "Example University",
        contribution: 5,
        friendOfCount: 12,
        registrationTimeSeconds: Math.floor(Date.UTC(2024, 1, 13) / 1000),
      };
      // An unrated user genuinely has NO rating fields, which is not zero.
      const rated = scenario.unrated === true
        ? base
        : { ...base, rating: 1456, maxRating: 1572, rank: "specialist", maxRank: "expert" };
      return json({ status: "OK", result: [rated] });
    }

    if (method === "user.rating") {
      return json({
        status: "OK",
        result: [
          {
            contestId: 1801,
            contestName: "Codeforces Round 860 (Div. 2)",
            handle: "test-handle",
            rank: 2100,
            ratingUpdateTimeSeconds: Math.floor(Date.UTC(2026, 9, 15, 14, 35, 0) / 1000),
            oldRating: 1400,
            newRating: 1456,
          },
          {
            contestId: 1802,
            contestName: "Educational Codeforces Round 161",
            handle: "test-handle",
            rank: 900,
            // 18:35Z -> next IST day, so date bucketing is exercised.
            ratingUpdateTimeSeconds: Math.floor(Date.UTC(2026, 10, 20, 18, 35, 0) / 1000),
            oldRating: 1456,
            newRating: 1572,
          },
        ],
      });
    }

    if (method === "user.status") {
      const total = scenario.submissionCount ?? 5;
      const from = Number(parsed.searchParams.get("from") ?? "1");
      const count = Number(parsed.searchParams.get("count") ?? "1000");
      const slice: unknown[] = [];
      for (let i = from - 1; i < Math.min(total, from - 1 + count); i += 1) {
        slice.push(makeSubmission(i));
      }
      return json({ status: "OK", result: slice });
    }

    if (method === "problemset.problems") {
      // Difficulty lives ONLY here - the reason this capability exists.
      const problems: unknown[] = [];
      for (let i = 0; i < 40; i += 1) {
        const contestId = 1800 + (i % 7);
        const index = String.fromCharCode(65 + (i % 5));
        problems.push({
          contestId,
          index,
          name: `Problem ${contestId}${index}`,
          type: "PROGRAMMING",
          rating: 800 + (i % 10) * 100,
          tags: [TAGS[i % TAGS.length] as string, TAGS[(i + 2) % TAGS.length] as string],
        });
      }
      return json({ status: "OK", result: { problems, problemStatistics: [] } });
    }

    return json({ status: "FAILED", comment: `unknown method ${method}` });
  };

  return {
    fetchImpl: impl as unknown as typeof fetch,
    requests,
    countCalls: (method: string) =>
      requests.filter((request) => request.url.includes(`/${method}`)).length,
  };
}
