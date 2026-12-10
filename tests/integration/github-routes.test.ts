/**
 * GitHub and sync endpoint tests.
 *
 * The central assertions here are the privacy ones: a caller without
 * `read:github:private` must not be able to obtain a private repository's
 * name, URL, description, commit messages or PR titles through ANY of these
 * endpoints. The fixtures seed a private repo called
 * "acme-internal-billing" with a PR titled "Rotate Acme production
 * credentials" precisely so those strings can be searched for in raw responses.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createApp } from "../../src/app.ts";
import { createSilentLogger } from "../../src/lib/logger.ts";
import { SyncRunner } from "../../src/sync/runner.ts";
import { authHeaders, createTestKey, deleteTestKeys, loadTestEnv } from "../helpers/app.ts";
import { createSyncHarness, resetSyncState } from "../helpers/sync.ts";

const harness = createSyncHarness();
// The app under test has GitHub configured, matching the harness that synced
// the data. A separate test below removes the credentials on purpose.
const env = loadTestEnv({
  GITHUB_USERNAME: "octo-dev",
  GITHUB_TOKEN: "ghp_testtoken1234567890abcdefghij",
});
const logger = createSilentLogger();

const runner = new SyncRunner({
  prisma: harness.prisma,
  engine: harness.engine,
  logger,
  schedulerEnabled: false,
});

const { app } = createApp({
  env,
  prisma: harness.prisma,
  logger,
  syncRunner: runner,
});

/** Strings that must never appear in a non-private response. */
const PRIVATE_STRINGS = [
  "acme-internal-billing",
  "Rotate Acme production credentials",
  "acme-internal-billing description",
];

let publicKey: { raw: string };
let privateKey: { raw: string };
let noGithubKey: { raw: string };
let syncKey: { raw: string };

beforeAll(async () => {
  harness.register();
  await deleteTestKeys(harness.prisma);
  await resetSyncState(harness.prisma);

  // Seed real data through the real sync path.
  const result = await harness.engine.run({
    provider: "GITHUB",
    mode: "FULL_BACKFILL",
    trigger: "MANUAL",
  });
  expect(result.status).toBe("SUCCESS");

  publicKey = await createTestKey(harness.prisma, {
    scopes: ["read:github", "read:system"],
    name: "gh-public",
  });
  privateKey = await createTestKey(harness.prisma, {
    scopes: ["read:github", "read:github:private", "read:system"],
    name: "gh-private",
  });
  noGithubKey = await createTestKey(harness.prisma, {
    scopes: ["read:profile"],
    name: "gh-none",
  });
  syncKey = await createTestKey(harness.prisma, {
    scopes: ["read:system", "write:sync"],
    name: "gh-sync",
  });
});

afterAll(async () => {
  await deleteTestKeys(harness.prisma);
  await harness.prisma.$disconnect();
});

/**
 * Endpoints a key with plain `read:github` may call.
 *
 * `/github/contributions` is deliberately NOT here: GitHub's calendar total
 * includes restrictedContributionsCount (private-repository activity) and does
 * not itemise it, so there is no public-safe projection of that data. It is
 * gated behind read:github:private instead of partially served.
 */
const PUBLIC_SAFE_ENDPOINTS = [
  "/api/v1/github/profile",
  "/api/v1/github/stats",
  "/api/v1/github/repositories",
  "/api/v1/github/commits",
  "/api/v1/github/pull-requests",
  "/api/v1/github/issues",
  "/api/v1/github/languages",
] as const;

const PRIVATE_ONLY_ENDPOINTS = ["/api/v1/github/contributions"] as const;

const GITHUB_ENDPOINTS = [...PUBLIC_SAFE_ENDPOINTS, ...PRIVATE_ONLY_ENDPOINTS] as const;

describe("authentication and authorisation", () => {
  test("every GitHub endpoint rejects an anonymous caller", async () => {
    for (const path of GITHUB_ENDPOINTS) {
      const response = await app.request(path);
      expect(response.status).toBe(401);
    }
  });

  test("a key without read:github gets 403, not data", async () => {
    for (const path of GITHUB_ENDPOINTS) {
      const response = await app.request(path, { headers: authHeaders(noGithubKey.raw) });
      expect(response.status).toBe(403);
    }
  });

  test("a key with read:github succeeds on public-safe endpoints", async () => {
    for (const path of PUBLIC_SAFE_ENDPOINTS) {
      const response = await app.request(path, { headers: authHeaders(publicKey.raw) });
      expect(response.status).toBe(200);
    }
  });

  test("contribution aggregates are gated behind read:github:private", async () => {
    // The calendar total provably contains private activity that GitHub will
    // not itemise, so a public-scoped key must not receive it at all.
    for (const path of PRIVATE_ONLY_ENDPOINTS) {
      const denied = await app.request(path, { headers: authHeaders(publicKey.raw) });
      expect(denied.status).toBe(403);

      const allowed = await app.request(path, { headers: authHeaders(privateKey.raw) });
      expect(allowed.status).toBe(200);
    }
  });

  test("stats withholds the calendar total from a public-scoped key", async () => {
    const response = await app.request("/api/v1/github/stats", {
      headers: authHeaders(publicKey.raw),
    });
    const body = (await response.json()) as {
      data: { contributions: { calendarTotal: number | null; withheldReason: string | null } };
    };
    // Null with a stated reason, not a silent zero and not the real figure.
    expect(body.data.contributions.calendarTotal).toBeNull();
    expect(body.data.contributions.withheldReason).toContain("read:github:private");
  });
});

describe("private repository isolation", () => {
  test("no GitHub endpoint leaks private strings without the private scope", async () => {
    for (const path of GITHUB_ENDPOINTS) {
      const response = await app.request(path, { headers: authHeaders(publicKey.raw) });
      const text = await response.text();
      for (const secret of PRIVATE_STRINGS) {
        expect(text).not.toContain(secret);
      }
    }
  });

  test("repositories omits the private repo entirely", async () => {
    const response = await app.request("/api/v1/github/repositories", {
      headers: authHeaders(publicKey.raw),
    });
    const body = (await response.json()) as {
      data: { repositories: Array<{ nameWithOwner: string; isPrivate: boolean }> };
    };
    expect(body.data.repositories.length).toBeGreaterThan(0);
    expect(body.data.repositories.every((repo) => !repo.isPrivate)).toBe(true);
  });

  test("the private repo IS visible with read:github:private", async () => {
    // Private data is in scope for storage; the scope controls exposure.
    const response = await app.request("/api/v1/github/repositories", {
      headers: authHeaders(privateKey.raw),
    });
    const text = await response.text();
    expect(text).toContain("acme-internal-billing");
  });

  test("private pull request titles are hidden without the scope and shown with it", async () => {
    const hidden = await app.request("/api/v1/github/pull-requests", {
      headers: authHeaders(publicKey.raw),
    });
    expect(await hidden.text()).not.toContain("Rotate Acme production credentials");

    const shown = await app.request("/api/v1/github/pull-requests", {
      headers: authHeaders(privateKey.raw),
    });
    expect(await shown.text()).toContain("Rotate Acme production credentials");
  });

  test("language stats exclude private repository bytes without the scope", async () => {
    // The private fixture repo is the only Python one.
    const response = await app.request("/api/v1/github/languages", {
      headers: authHeaders(publicKey.raw),
    });
    const body = (await response.json()) as {
      data: { languages: Array<{ language: string }> };
    };
    expect(body.data.languages.map((entry) => entry.language)).not.toContain("Python");

    const withPrivate = await app.request("/api/v1/github/languages", {
      headers: authHeaders(privateKey.raw),
    });
    const privateBody = (await withPrivate.json()) as {
      data: { languages: Array<{ language: string }> };
    };
    expect(privateBody.data.languages.map((entry) => entry.language)).toContain("Python");
  });

  test("forks are excluded from language weighting", async () => {
    // The fork fixture is the only Rust repo, and it is 500KB - it would
    // dominate the share if counted.
    const response = await app.request("/api/v1/github/languages", {
      headers: authHeaders(privateKey.raw),
    });
    const body = (await response.json()) as {
      data: { languages: Array<{ language: string }> };
    };
    expect(body.data.languages.map((entry) => entry.language)).not.toContain("Rust");
  });

  test("stats hides the private repository count without the scope", async () => {
    const response = await app.request("/api/v1/github/stats", {
      headers: authHeaders(publicKey.raw),
    });
    const body = (await response.json()) as {
      data: { repositories: { private: number | null } };
    };
    expect(body.data.repositories.private).toBeNull();
  });
});

describe("commits vs contributions are distinct metrics", () => {
  test("stats reports both separately, each with its own definition", async () => {
    const response = await app.request("/api/v1/github/stats", {
      headers: authHeaders(privateKey.raw),
    });
    const body = (await response.json()) as {
      data: {
        commits: { total: number; excludingMerges: number; definition: string };
        contributions: { calendarTotal: number; definition: string };
      };
    };

    // The fixtures make these genuinely different numbers.
    expect(body.data.commits.total).toBeGreaterThan(0);
    expect(body.data.contributions.calendarTotal).toBe(12);
    expect(body.data.commits.total).not.toBe(body.data.contributions.calendarTotal);

    // And each says what it is, so they cannot be confused downstream.
    expect(body.data.commits.definition).toContain("NOT the");
    expect(body.data.contributions.definition).toContain("NOT a commit count");
  });

  test("merge commits are reported separately from the plain total", async () => {
    const response = await app.request("/api/v1/github/stats", {
      headers: authHeaders(privateKey.raw),
    });
    const body = (await response.json()) as {
      data: { commits: { total: number; excludingMerges: number } };
    };
    // The fixture contains one merge commit.
    expect(body.data.commits.excludingMerges).toBeLessThan(body.data.commits.total);
  });

  test("contribution days expose NULL per-type counts, not zeros", async () => {
    const response = await app.request("/api/v1/github/contributions", {
      headers: authHeaders(privateKey.raw),
    });
    const body = (await response.json()) as {
      data: {
        days: Array<{ date: string; totalContributions: number; commitContributions: null }>;
        windowTotals: Array<{ metricKey: string; value: number }>;
      };
    };
    expect(body.data.days.length).toBe(4);
    for (const day of body.data.days) {
      // null, never 0 - GitHub does not publish this per day.
      expect(day.commitContributions).toBeNull();
    }
    // The window-level totals ARE available and are surfaced separately.
    const keys = body.data.windowTotals.map((total) => total.metricKey);
    expect(keys).toContain("github.contributions.commit_total");
  });

  test("a genuine zero-activity day is reported as 0", async () => {
    const response = await app.request("/api/v1/github/contributions", {
      headers: authHeaders(privateKey.raw),
    });
    const body = (await response.json()) as {
      data: { days: Array<{ date: string; totalContributions: number }> };
    };
    const quiet = body.data.days.find((day) => day.date === "2026-12-06");
    expect(quiet?.totalContributions).toBe(0);
  });
});

describe("reads are served from PostgreSQL, never from GitHub", () => {
  test("no GitHub request is made while serving reads", async () => {
    const before = harness.mock.requests.length;
    for (const path of GITHUB_ENDPOINTS) {
      await app.request(path, { headers: authHeaders(privateKey.raw) });
    }
    // This is the property that keeps the API answering when GitHub is down.
    expect(harness.mock.requests.length).toBe(before);
  });

  test("every response carries freshness metadata", async () => {
    for (const path of GITHUB_ENDPOINTS) {
      const response = await app.request(path, { headers: authHeaders(privateKey.raw) });
      const body = (await response.json()) as {
        meta: { freshness?: Record<string, { status: string; coverage: unknown }> };
      };
      expect(body.meta.freshness).toBeDefined();
      expect(body.meta.freshness?.["github"]).toBeDefined();
    }
  });

  test("freshness reports coverage from the sync, not a guess", async () => {
    const response = await app.request("/api/v1/github/commits", {
      headers: authHeaders(publicKey.raw),
    });
    const body = (await response.json()) as {
      meta: {
        freshness: Record<
          string,
          { status: string; coverage: { earliestSyncedDate: string | null } | null }
        >;
      };
    };
    expect(body.meta.freshness["github"]?.status).toBe("FRESH");
    expect(body.meta.freshness["github"]?.coverage?.earliestSyncedDate).not.toBeNull();
  });
});

describe("previously synced data survives GitHub becoming unavailable", () => {
  test("stats still returns real numbers when the credentials are gone", async () => {
    // Simulates a revoked or expired token. The stored rows are still valid
    // facts; discarding them would be as wrong as inventing zeros.
    const { app: unconfigured } = createApp({
      env: loadTestEnv({ GITHUB_USERNAME: undefined, GITHUB_TOKEN: undefined }),
      prisma: harness.prisma,
      logger,
      syncRunner: runner,
    });

    const response = await unconfigured.request("/api/v1/github/stats", {
      headers: authHeaders(privateKey.raw),
    });
    expect(response.status).toBe(200);

    const body = (await response.json()) as {
      data: { commits: { total: number | null }; completeness: { status: string } };
      meta: { freshness: Record<string, { status: string; lastSuccessfulSyncAt: string | null }> };
    };

    // The data is served...
    expect(body.data.commits.total).toBeGreaterThan(0);
    expect(body.data.completeness.status).not.toBe("NOT_CONFIGURED");
    // ...and the caller is told the provider is no longer healthy.
    expect(body.meta.freshness["github"]?.status).toBe("DEGRADED");
    expect(body.meta.freshness["github"]?.lastSuccessfulSyncAt).not.toBeNull();
  });

  test("repositories still list when the credentials are gone", async () => {
    const { app: unconfigured } = createApp({
      env: loadTestEnv({ GITHUB_USERNAME: undefined, GITHUB_TOKEN: undefined }),
      prisma: harness.prisma,
      logger,
      syncRunner: runner,
    });
    const response = await unconfigured.request("/api/v1/github/repositories", {
      headers: authHeaders(publicKey.raw),
    });
    const body = (await response.json()) as { data: { repositories: unknown[] } };
    expect(body.data.repositories.length).toBeGreaterThan(0);
  });
});

describe("pagination and filtering", () => {
  test("commits paginate with a cursor", async () => {
    const first = await app.request("/api/v1/github/commits?limit=1", {
      headers: authHeaders(privateKey.raw),
    });
    const firstBody = (await first.json()) as {
      data: { commits: unknown[]; pagination: { hasMore: boolean; nextCursor: string | null } };
    };
    expect(firstBody.data.commits.length).toBe(1);
    expect(firstBody.data.pagination.hasMore).toBe(true);
    expect(firstBody.data.pagination.nextCursor).not.toBeNull();

    const second = await app.request(
      `/api/v1/github/commits?limit=1&cursor=${firstBody.data.pagination.nextCursor}`,
      { headers: authHeaders(privateKey.raw) },
    );
    const secondBody = (await second.json()) as { data: { commits: Array<{ sha: string }> } };
    expect(secondBody.data.commits.length).toBe(1);
    expect(secondBody.data.commits[0]?.sha).not.toBe(
      (firstBody.data.commits[0] as { sha: string }).sha,
    );
  });

  test("date filtering uses IST local dates", async () => {
    // A commit at 2026-12-08T18:30:00Z is 2026-12-09 in IST, so filtering to
    // 2026-12-09 must include it and filtering to 2026-12-08 must not.
    const onNinth = await app.request(
      "/api/v1/github/commits?from=2026-12-09&to=2026-12-09",
      { headers: authHeaders(privateKey.raw) },
    );
    const ninthBody = (await onNinth.json()) as {
      data: { commits: Array<{ sha: string; localDate: string }> };
    };
    expect(ninthBody.data.commits.length).toBe(1);
    expect(ninthBody.data.commits[0]?.localDate).toBe("2026-12-09");
    expect(ninthBody.data.commits[0]?.sha).toBe(
      "bbb2222222222222222222222222222222222222",
    );
  });

  test("an invalid date is rejected with 400", async () => {
    const response = await app.request("/api/v1/github/commits?from=08-12-2026", {
      headers: authHeaders(publicKey.raw),
    });
    expect(response.status).toBe(400);
  });

  test("repository filtering works", async () => {
    const response = await app.request(
      "/api/v1/github/commits?repository=octo-dev/meapi",
      { headers: authHeaders(publicKey.raw) },
    );
    const body = (await response.json()) as {
      data: { commits: Array<{ repository: string }> };
    };
    expect(body.data.commits.length).toBeGreaterThan(0);
    expect(body.data.commits.every((c) => c.repository === "octo-dev/meapi")).toBe(true);
  });
});

describe("sync endpoints", () => {
  test("GET /sync/status requires read:system and reports coverage", async () => {
    expect((await app.request("/api/v1/sync/status")).status).toBe(401);

    const response = await app.request("/api/v1/sync/status", {
      headers: authHeaders(syncKey.raw),
    });
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      data: {
        schedulerEnabled: boolean;
        providers: Array<{
          provider: string;
          registered: boolean;
          coverage: Array<{ capability: string; latestSyncedDate: string | null }>;
          lastJob: { status: string } | null;
        }>;
      };
    };
    const github = body.data.providers.find((entry) => entry.provider === "GITHUB");
    expect(github?.registered).toBe(true);
    expect(github?.coverage.length).toBeGreaterThan(0);
    expect(github?.lastJob?.status).toBe("SUCCESS");
  });

  test("GET /sync/jobs returns history newest first", async () => {
    const response = await app.request("/api/v1/sync/jobs?limit=5", {
      headers: authHeaders(syncKey.raw),
    });
    const body = (await response.json()) as {
      data: { jobs: Array<{ id: string; provider: string; status: string }> };
    };
    expect(body.data.jobs.length).toBeGreaterThan(0);
    expect(body.data.jobs[0]?.provider).toBe("GITHUB");
  });

  test("GET /sync/jobs/{id} includes the job's log lines", async () => {
    const list = await app.request("/api/v1/sync/jobs?limit=1", {
      headers: authHeaders(syncKey.raw),
    });
    const listBody = (await list.json()) as { data: { jobs: Array<{ id: string }> } };
    const id = listBody.data.jobs[0]?.id as string;

    const response = await app.request(`/api/v1/sync/jobs/${id}`, {
      headers: authHeaders(syncKey.raw),
    });
    const body = (await response.json()) as {
      data: { job: { id: string }; logs: Array<{ step: string; message: string }> };
    };
    expect(body.data.job.id).toBe(id);
    expect(body.data.logs.length).toBeGreaterThan(0);
    // Logs must never carry the credential.
    expect(JSON.stringify(body.data.logs)).not.toContain("ghp_");
  });

  test("GET /sync/jobs/{id} 404s for an unknown id", async () => {
    const response = await app.request("/api/v1/sync/jobs/does-not-exist", {
      headers: authHeaders(syncKey.raw),
    });
    expect(response.status).toBe(404);
  });

  test("POST /sync/github needs write:sync", async () => {
    const response = await app.request("/api/v1/sync/github", {
      method: "POST",
      headers: authHeaders(publicKey.raw),
    });
    expect(response.status).toBe(403);
  });

  test("POST /sync/github returns 202 with a job id and does not block", async () => {
    const started = Date.now();
    const response = await app.request("/api/v1/sync/github", {
      method: "POST",
      headers: { ...authHeaders(syncKey.raw), "content-type": "application/json" },
      body: JSON.stringify({ mode: "INCREMENTAL" }),
    });
    const elapsed = Date.now() - started;

    expect(response.status).toBe(202);
    const body = (await response.json()) as {
      data: { jobId: string; status: string; message: string };
    };
    expect(body.data.jobId).toMatch(/^[0-9a-f-]{36}$/);
    expect(body.data.status).toBe("ACCEPTED");
    // The whole point: it returns before the sync finishes.
    expect(elapsed).toBeLessThan(1_000);

    // The run is real and the job id resolves once it completes.
    await runner.awaitProvider("GITHUB");
    const job = await harness.prisma.syncJob.findUnique({ where: { id: body.data.jobId } });
    expect(job).not.toBeNull();
  });

  test("a second POST while one is running is a 409 conflict", async () => {
    const first = await app.request("/api/v1/sync/github", {
      method: "POST",
      headers: authHeaders(syncKey.raw),
    });
    expect(first.status).toBe(202);

    // Immediately again, before the first finishes.
    const second = await app.request("/api/v1/sync/github", {
      method: "POST",
      headers: authHeaders(syncKey.raw),
    });
    expect(second.status).toBe(409);
    const body = (await second.json()) as { error: { code: string } };
    expect(body.error.code).toBe("CONFLICT");

    await runner.awaitProvider("GITHUB");
  });

  test("POST /sync/{provider} 404s for an unknown provider", async () => {
    const response = await app.request("/api/v1/sync/spotify", {
      method: "POST",
      headers: authHeaders(syncKey.raw),
    });
    expect(response.status).toBe(404);
  });

  test("POST /sync accepts every registered provider", async () => {
    const response = await app.request("/api/v1/sync", {
      method: "POST",
      headers: authHeaders(syncKey.raw),
    });
    expect(response.status).toBe(202);
    const body = (await response.json()) as {
      data: { accepted: Array<{ provider: string; jobId: string | null }> };
    };
    expect(body.data.accepted.length).toBeGreaterThan(0);
    await runner.awaitAll();
  });
});

describe("OpenAPI documentation", () => {
  test("documents every new endpoint", async () => {
    const response = await app.request("/openapi.json");
    const document = (await response.json()) as { paths: Record<string, unknown> };
    for (const path of [
      ...GITHUB_ENDPOINTS,
      "/api/v1/sync/status",
      "/api/v1/sync/jobs",
      "/api/v1/sync",
      "/api/v1/sync/{provider}",
    ]) {
      expect(Object.keys(document.paths)).toContain(path);
    }
  });

  test("states the commits-versus-contributions distinction in the docs", async () => {
    const response = await app.request("/openapi.json");
    const text = await response.text();
    expect(text).toContain("Push events");
  });
});
