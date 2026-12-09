/**
 * Client tests: pagination, rate limiting, 403 disambiguation, invalid
 * credentials, and GraphQL's habit of returning errors with HTTP 200.
 */
import { describe, expect, test } from "bun:test";
import { GitHubClient, parseNextLink } from "../../src/providers/github/client.ts";
import { ProviderError } from "../../src/sync/backoff.ts";
import { createGitHubMock } from "../helpers/github-mock.ts";

function client(scenario = {}, overrides = {}): GitHubClient {
  const mock = createGitHubMock(scenario);
  return new GitHubClient({
    token: "ghp_testtoken1234567890abcdefghij",
    fetchImpl: mock.fetchImpl,
    // No real sleeping in tests.
    sleep: async () => undefined,
    ...overrides,
  });
}

describe("parseNextLink", () => {
  test("extracts rel=next from a multi-rel Link header", () => {
    const header =
      '<https://api.github.com/x?page=2>; rel="next", ' +
      '<https://api.github.com/x?page=9>; rel="last"';
    expect(parseNextLink(header)).toBe("https://api.github.com/x?page=2");
  });

  test("returns null when there is no next page", () => {
    expect(parseNextLink('<https://api.github.com/x?page=1>; rel="prev"')).toBeNull();
    expect(parseNextLink(null)).toBeNull();
    expect(parseNextLink("")).toBeNull();
  });
});

describe("authentication", () => {
  test("sends the token as a bearer header and nowhere else", async () => {
    const mock = createGitHubMock();
    const github = new GitHubClient({
      token: "ghp_secretvalue1234567890abcdef",
      fetchImpl: mock.fetchImpl,
      sleep: async () => undefined,
    });
    await github.rest("/user");

    const request = mock.requests[0]!;
    expect(request.authorization).toBe("Bearer ghp_secretvalue1234567890abcdef");
    // The token must never be smuggled into the URL, where it would be logged.
    expect(request.url).not.toContain("ghp_");
  });

  test("401 is terminal and names the likely cause", async () => {
    const github = client({
      failures: [{ matches: () => true, times: 10, status: 401 }],
    });
    try {
      await github.rest("/user");
      throw new Error("expected a throw");
    } catch (error) {
      expect(error).toBeInstanceOf(ProviderError);
      expect((error as ProviderError).kind).toBe("UNAUTHORIZED");
      expect((error as ProviderError).message).toContain("GITHUB_TOKEN");
    }
  });

  test("an invalid token is not retried", async () => {
    // Retrying a bad credential burns quota for an identical answer.
    const mock = createGitHubMock({
      failures: [{ matches: () => true, times: 10, status: 401 }],
    });
    const github = new GitHubClient({
      token: "bad",
      fetchImpl: mock.fetchImpl,
      sleep: async () => undefined,
    });
    await github.rest("/user").catch(() => undefined);
    expect(mock.requests.length).toBe(1);
  });
});

describe("403 disambiguation", () => {
  test("403 with remaining=0 is a retryable rate limit", async () => {
    const mock = createGitHubMock({
      failures: [
        {
          matches: () => true,
          times: 1,
          status: 403,
          headers: {
            "x-ratelimit-remaining": "0",
            "x-ratelimit-reset": String(Math.floor(Date.now() / 1000) + 1),
          },
        },
      ],
    });
    const github = new GitHubClient({
      token: "t",
      fetchImpl: mock.fetchImpl,
      sleep: async () => undefined,
    });
    // Recovers on the retry rather than failing.
    const response = await github.rest("/user");
    expect(response.data).toBeDefined();
    expect(mock.requests.length).toBe(2);
  });

  test("403 with retry-after is a retryable secondary limit", async () => {
    const mock = createGitHubMock({
      failures: [{ matches: () => true, times: 1, status: 403, headers: { "retry-after": "1" } }],
    });
    const github = new GitHubClient({
      token: "t",
      fetchImpl: mock.fetchImpl,
      sleep: async () => undefined,
    });
    await github.rest("/user");
    expect(mock.requests.length).toBe(2);
  });

  test("a bare 403 is a permission failure and is NOT retried", async () => {
    const mock = createGitHubMock({
      failures: [{ matches: () => true, times: 10, status: 403 }],
    });
    const github = new GitHubClient({
      token: "t",
      fetchImpl: mock.fetchImpl,
      sleep: async () => undefined,
    });
    try {
      await github.rest("/user");
      throw new Error("expected a throw");
    } catch (error) {
      expect((error as ProviderError).kind).toBe("FORBIDDEN");
    }
    expect(mock.requests.length).toBe(1);
  });
});

describe("retry behaviour", () => {
  test("a 500 is retried and then succeeds", async () => {
    const mock = createGitHubMock({
      failures: [{ matches: () => true, times: 2, status: 500 }],
    });
    const github = new GitHubClient({
      token: "t",
      fetchImpl: mock.fetchImpl,
      sleep: async () => undefined,
    });
    await github.rest("/user");
    expect(mock.requests.length).toBe(3);
  });

  test("gives up after maxRetries", async () => {
    const mock = createGitHubMock({
      failures: [{ matches: () => true, times: 99, status: 503 }],
    });
    const github = new GitHubClient({
      token: "t",
      fetchImpl: mock.fetchImpl,
      sleep: async () => undefined,
      maxRetries: 2,
    });
    await expect(github.rest("/user")).rejects.toThrow();
    // 1 initial attempt + 2 retries.
    expect(mock.requests.length).toBe(3);
  });

  test("409 (empty repository) is terminal and not retried", async () => {
    // Regression: GitHub answers 409 for a repository with no commits. This
    // was first classified as retryable UNKNOWN, and two empty repos on a real
    // account stalled an entire backfill - the client retried 4x, then the
    // engine retried the whole capability with minutes of backoff, re-walking
    // every repository each round.
    const mock = createGitHubMock({
      failures: [{ matches: () => true, times: 10, status: 409 }],
    });
    const github = new GitHubClient({
      token: "t",
      fetchImpl: mock.fetchImpl,
      sleep: async () => undefined,
    });
    try {
      await github.rest("/repos/owner/empty-repo/commits");
      throw new Error("expected a throw");
    } catch (error) {
      expect((error as ProviderError).kind).toBe("RESOURCE_EMPTY");
    }
    expect(mock.requests.length).toBe(1);
  });

  test("451 is treated as permanent, not retried", async () => {
    const mock = createGitHubMock({
      failures: [{ matches: () => true, times: 10, status: 451 }],
    });
    const github = new GitHubClient({
      token: "t",
      fetchImpl: mock.fetchImpl,
      sleep: async () => undefined,
    });
    await github.rest("/repos/owner/dmca").catch(() => undefined);
    expect(mock.requests.length).toBe(1);
  });

  test("404 is terminal, so a deleted repository does not burn retries", async () => {
    const mock = createGitHubMock({
      failures: [{ matches: () => true, times: 10, status: 404 }],
    });
    const github = new GitHubClient({
      token: "t",
      fetchImpl: mock.fetchImpl,
      sleep: async () => undefined,
    });
    try {
      await github.rest("/repos/gone/away");
      throw new Error("expected a throw");
    } catch (error) {
      expect((error as ProviderError).kind).toBe("NOT_FOUND");
    }
    expect(mock.requests.length).toBe(1);
  });
});

describe("proactive rate limiting", () => {
  test("waits when the remaining quota is below the floor", async () => {
    const waits: number[] = [];
    const resetAt = Math.floor(Date.now() / 1000) + 60;
    const mock = createGitHubMock({ rateLimitRemaining: 3, rateLimitReset: resetAt });
    const github = new GitHubClient({
      token: "t",
      fetchImpl: mock.fetchImpl,
      sleep: async (ms) => {
        waits.push(ms);
      },
      rateLimitFloor: 50,
    });

    // The first call learns the quota; the second must pause before sending.
    await github.rest("/user");
    expect(waits.length).toBe(0);
    await github.rest("/user");
    expect(waits.length).toBe(1);
    expect(waits[0]!).toBeGreaterThan(50_000);
  });

  test("does not wait when quota is healthy", async () => {
    const waits: number[] = [];
    const mock = createGitHubMock({ rateLimitRemaining: 4999 });
    const github = new GitHubClient({
      token: "t",
      fetchImpl: mock.fetchImpl,
      sleep: async (ms) => {
        waits.push(ms);
      },
    });
    await github.rest("/user");
    await github.rest("/user");
    expect(waits).toEqual([]);
  });

  test("exposes quota for observability", async () => {
    const github = client({ rateLimitRemaining: 1234 });
    await github.rest("/user");
    expect(github.stats.rateLimit?.remaining).toBe(1234);
    expect(github.stats.requests).toBe(1);
  });
});

describe("REST pagination", () => {
  test("follows rel=next until exhausted", async () => {
    const mock = createGitHubMock({ commitPages: 3 });
    const github = new GitHubClient({
      token: "t",
      fetchImpl: mock.fetchImpl,
      sleep: async () => undefined,
    });

    const pages: number[] = [];
    for await (const page of github.restPaginate("/repos/octo-dev/meapi/commits")) {
      pages.push(page.items.length);
    }
    // Three requests: two with a next link, one without.
    expect(mock.countOperations("ListCommits")).toBe(3);
    expect(pages.length).toBe(3);
  });

  test("requests 100 per page by default", async () => {
    const mock = createGitHubMock({ commitPages: 1 });
    const github = new GitHubClient({
      token: "t",
      fetchImpl: mock.fetchImpl,
      sleep: async () => undefined,
    });
    for await (const _page of github.restPaginate("/repos/octo-dev/meapi/commits")) {
      // drain
    }
    expect(mock.requests[0]?.url).toContain("per_page=100");
  });

  test("maxPages bounds the walk", async () => {
    const mock = createGitHubMock({ commitPages: 10 });
    const github = new GitHubClient({
      token: "t",
      fetchImpl: mock.fetchImpl,
      sleep: async () => undefined,
    });
    let count = 0;
    for await (const _page of github.restPaginate("/repos/octo-dev/meapi/commits", {
      maxPages: 2,
    })) {
      count += 1;
    }
    expect(count).toBe(2);
  });
});

describe("GraphQL error handling", () => {
  test("errors arriving with HTTP 200 are still errors", async () => {
    // The trap: a transport-only check treats this as success.
    const github = client({
      graphqlErrors: [{ type: "FORBIDDEN", message: "Resource not accessible" }],
    });
    try {
      await github.graphql("query ViewerProfile { viewer { login } }");
      throw new Error("expected a throw");
    } catch (error) {
      expect((error as ProviderError).kind).toBe("FORBIDDEN");
    }
  });

  test("RATE_LIMITED is classified as retryable", async () => {
    const github = client({
      graphqlErrors: [{ type: "RATE_LIMITED", message: "API rate limit exceeded" }],
    });
    try {
      await github.graphql("query Contributions { x }");
      throw new Error("expected a throw");
    } catch (error) {
      expect((error as ProviderError).kind).toBe("RATE_LIMITED");
    }
  });

  test("an unrecognised GraphQL error is treated as schema drift, not retried", async () => {
    const github = client({
      graphqlErrors: [{ message: "Field 'stargazerCount' doesn't exist" }],
    });
    try {
      await github.graphql("query Repositories { x }");
      throw new Error("expected a throw");
    } catch (error) {
      expect((error as ProviderError).kind).toBe("SCHEMA_DRIFT");
    }
  });
});

describe("abort", () => {
  test("an aborted signal stops before sending", async () => {
    const mock = createGitHubMock();
    const github = new GitHubClient({
      token: "t",
      fetchImpl: mock.fetchImpl,
      sleep: async () => undefined,
    });
    const controller = new AbortController();
    controller.abort();

    try {
      await github.rest("/user", { signal: controller.signal });
      throw new Error("expected a throw");
    } catch (error) {
      expect((error as ProviderError).kind).toBe("ABORTED");
    }
    expect(mock.requests.length).toBe(0);
  });
});
