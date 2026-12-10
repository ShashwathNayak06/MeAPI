/**
 * Deterministic, offline GitHub transport.
 *
 * Routes requests to recorded fixtures and lets a test script failures:
 * rate limits, 5xx, 401, 404, mid-sync aborts. Nothing here touches the
 * network, so the suite is reproducible and fast.
 */
import commitsPage1 from "../fixtures/github/commits-page1.json" with { type: "json" };
import commitsPage2 from "../fixtures/github/commits-page2.json" with { type: "json" };
import contributions from "../fixtures/github/contributions.json" with { type: "json" };
import issues from "../fixtures/github/issues.json" with { type: "json" };
import profile from "../fixtures/github/profile.json" with { type: "json" };
import pullRequests from "../fixtures/github/pull-requests.json" with { type: "json" };
import repositories from "../fixtures/github/repositories.json" with { type: "json" };

export const fixtures = {
  profile,
  repositories,
  contributions,
  commitsPage1,
  commitsPage2,
  pullRequests,
  issues,
};

export interface RecordedRequest {
  readonly url: string;
  readonly method: string;
  readonly operation: string;
  readonly authorization: string | null;
}

export interface MockScenario {
  /** Fail the Nth matching request (1-based) with this response. */
  readonly failures?: Array<{
    matches: (req: RecordedRequest) => boolean;
    /** How many times to fail before succeeding. */
    times: number;
    status: number;
    headers?: Record<string, string>;
    body?: unknown;
  }>;
  /** Force every GraphQL reply to carry this errors array. */
  readonly graphqlErrors?: Array<{ type?: string; message: string }>;
  /** Rate-limit headers attached to successful REST responses. */
  readonly rateLimitRemaining?: number;
  readonly rateLimitReset?: number;
  /** Called before each response, e.g. to abort mid-sync. */
  readonly onRequest?: (req: RecordedRequest, index: number) => void;
  /** Serve only one page of commits, for the incremental tests. */
  readonly commitPages?: number;
  /**
   * Force search to report this many results, simulating GitHub's 1,000-result
   * cap so the recursive window-splitting path can be exercised.
   */
  readonly searchIssueCount?: number;
}

export interface MockTransport {
  readonly fetchImpl: typeof fetch;
  readonly requests: RecordedRequest[];
  countOperations(operation: string): number;
}

function json(body: unknown, init: ResponseInit = {}): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json" },
    ...init,
  });
}

/** Identifies the GraphQL operation from the document text. */
function graphqlOperation(query: string): string {
  const match = /query\s+(\w+)/.exec(query);
  return match?.[1] ?? "UnknownQuery";
}

export function createGitHubMock(scenario: MockScenario = {}): MockTransport {
  const requests: RecordedRequest[] = [];
  const failureCounts = new Map<number, number>();

  const impl = async (
    input: string | Request | URL,
    init?: RequestInit,
  ): Promise<Response> => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const method = init?.method ?? "GET";
    const headers = new Headers(init?.headers ?? {});

    let operation = "REST";
    let body: { query?: string; variables?: Record<string, unknown> } = {};
    if (url.includes("/graphql")) {
      body = JSON.parse(String(init?.body ?? "{}")) as typeof body;
      operation = graphqlOperation(body.query ?? "");
    } else if (/\/commits/.test(url)) {
      operation = "ListCommits";
    } else if (/\/repos\/[^/]+\/[^/]+$/.test(url)) {
      operation = "GetRepository";
    }

    const record: RecordedRequest = {
      url,
      method,
      operation,
      authorization: headers.get("authorization"),
    };
    requests.push(record);
    scenario.onRequest?.(record, requests.length);

    // Scripted failures first, so retry behaviour can be driven precisely.
    for (const [index, failure] of (scenario.failures ?? []).entries()) {
      if (!failure.matches(record)) continue;
      const used = failureCounts.get(index) ?? 0;
      if (used >= failure.times) continue;
      failureCounts.set(index, used + 1);
      return new Response(JSON.stringify(failure.body ?? { message: "scripted failure" }), {
        status: failure.status,
        headers: { "content-type": "application/json", ...(failure.headers ?? {}) },
      });
    }

    const rateHeaders: Record<string, string> = {
      "x-ratelimit-limit": "5000",
      "x-ratelimit-remaining": String(scenario.rateLimitRemaining ?? 4987),
      "x-ratelimit-reset": String(
        scenario.rateLimitReset ?? Math.floor(Date.now() / 1000) + 3600,
      ),
      "x-ratelimit-resource": "core",
    };

    if (url.includes("/graphql")) {
      if (scenario.graphqlErrors !== undefined) {
        return json({ errors: scenario.graphqlErrors }, { headers: rateHeaders });
      }
      // Simulate a search window GitHub reports as larger than it will serve.
      if (
        scenario.searchIssueCount !== undefined &&
        (operation === "AuthoredPullRequests" || operation === "AuthoredIssues")
      ) {
        const base =
          operation === "AuthoredPullRequests" ? fixtures.pullRequests : fixtures.issues;
        return json(
          {
            data: {
              ...base,
              search: { ...base.search, issueCount: scenario.searchIssueCount },
            },
          },
          { headers: rateHeaders },
        );
      }

      const data =
        operation === "ViewerProfile"
          ? fixtures.profile
          : operation === "Repositories"
            ? fixtures.repositories
            : operation === "Contributions"
              ? fixtures.contributions
              : operation === "AuthoredPullRequests"
                ? fixtures.pullRequests
                : operation === "AuthoredIssues"
                  ? fixtures.issues
                  : {};
      return json({ data }, { headers: rateHeaders });
    }

    // REST: commit listing, with Link-header pagination.
    if (operation === "ListCommits") {
      const parsed = new URL(url);
      const page = Number(parsed.searchParams.get("page") ?? "1");
      const maxPages = scenario.commitPages ?? 2;

      // Only the fixture repository has commits; everything else is empty.
      if (!url.includes("/octo-dev/meapi/commits")) {
        return json([], { headers: rateHeaders });
      }

      if (page >= maxPages) {
        return json(page === 1 ? fixtures.commitsPage1 : fixtures.commitsPage2, {
          headers: rateHeaders,
        });
      }

      const next = new URL(url);
      next.searchParams.set("page", String(page + 1));
      return json(fixtures.commitsPage1, {
        headers: { ...rateHeaders, link: `<${next.toString()}>; rel="next"` },
      });
    }

    if (operation === "GetRepository") {
      const match = /\/repos\/([^/]+)\/([^/?]+)/.exec(url);
      const owner = match?.[1] ?? "someorg";
      const name = match?.[2] ?? "upstream-tool";
      return json(
        { node_id: `R_ext_${name}`, full_name: `${owner}/${name}`, private: false },
        { headers: rateHeaders },
      );
    }

    return json({}, { headers: rateHeaders });
  };

  // Bun's `typeof fetch` includes a `preconnect` property that a plain
  // function cannot satisfy; the client only ever calls it as a function.
  const fetchImpl = impl as unknown as typeof fetch;

  return {
    fetchImpl,
    requests,
    countOperations: (operation: string) =>
      requests.filter((request) => request.operation === operation).length,
  };
}
