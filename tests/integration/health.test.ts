/**
 * Health and database connectivity failure (requirement 8).
 *
 * The connectivity test points the app at a closed port rather than mocking
 * Prisma. A mock would assert that our stub returns what we told it to; this
 * asserts what actually happens when Postgres is unreachable - which is the
 * scenario that matters at 3am.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  createBrokenDatabaseHarness,
  createHarness,
  deleteTestKeys,
  type Harness,
} from "../helpers/app.ts";

let harness: Harness;

beforeAll(() => {
  harness = createHarness();
});

afterAll(async () => {
  await deleteTestKeys(harness.prisma);
  await harness.prisma.$disconnect();
});

describe("GET /api/v1/health with a working database", () => {
  test("returns 200 and reports the database up", async () => {
    const response = await harness.app.request("/api/v1/health");
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      data: {
        status: string;
        database: { status: string; latencyMs: number; migrationsApplied: number | null };
        timezone: string;
        serverTimeUtc: string;
        localDate: string;
        uptimeSeconds: number;
      };
      meta: { requestId: string; timezone: string; generatedAt: string };
    };

    expect(body.data.status).toBe("ok");
    expect(body.data.database.status).toBe("up");
    expect(body.data.database.latencyMs).toBeGreaterThanOrEqual(0);
  });

  test("confirms the migrations actually ran, from the live ledger", async () => {
    const response = await harness.app.request("/api/v1/health");
    const body = (await response.json()) as {
      data: { database: { migrationsApplied: number | null } };
    };
    // Not a hardcoded count: just that the ledger is readable and non-empty.
    expect(body.data.database.migrationsApplied).not.toBeNull();
    expect(body.data.database.migrationsApplied ?? 0).toBeGreaterThan(0);
  });

  test("reports canonical UTC time and the IST local date together", async () => {
    const response = await harness.app.request("/api/v1/health");
    const body = (await response.json()) as {
      data: { serverTimeUtc: string; localDate: string; timezone: string };
    };
    // requirement 1: timestamps UTC, dates local.
    expect(body.data.serverTimeUtc.endsWith("Z")).toBe(true);
    expect(body.data.timezone).toBe(harness.env.APP_TIMEZONE);
    expect(body.data.localDate).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });

  test("carries the standard meta block", async () => {
    const response = await harness.app.request("/api/v1/health");
    const body = (await response.json()) as {
      meta: { requestId: string; timezone: string; generatedAt: string };
    };
    expect(body.meta.requestId.length).toBeGreaterThan(0);
    expect(body.meta.timezone).toBe(harness.env.APP_TIMEZONE);
    expect(body.meta.generatedAt.endsWith("Z")).toBe(true);
  });

  test("echoes a caller-supplied request id for correlation", async () => {
    const response = await harness.app.request("/api/v1/health", {
      headers: { "x-request-id": "trace-me-123" },
    });
    expect(response.headers.get("x-request-id")).toBe("trace-me-123");
  });

  test("exposes no configuration, credentials or provider detail", async () => {
    // Health is the most-scraped URL on any service, so it is the worst place
    // to describe the deployment.
    const text = await (await harness.app.request("/api/v1/health")).text();
    for (const needle of ["DATABASE_URL", "postgresql://", "password", "GITHUB_TOKEN"]) {
      expect(text).not.toContain(needle);
    }
  });
});

describe("GET /api/v1/health with an unreachable database", () => {
  let broken: Harness;

  beforeAll(() => {
    broken = createBrokenDatabaseHarness();
  });

  afterAll(async () => {
    // Disconnecting a never-connected client can itself reject; the test is
    // about the HTTP behaviour, not teardown.
    await broken.prisma.$disconnect().catch(() => undefined);
  });

  test("returns 503 so uptime checks actually notice", async () => {
    const response = await broken.app.request("/api/v1/health");
    expect(response.status).toBe(503);
  });

  test("reports the database down without leaking the connection string", async () => {
    const response = await broken.app.request("/api/v1/health");
    const text = await response.text();
    const body = JSON.parse(text) as {
      data: { status: string; database: { status: string; migrationsApplied: number | null } };
    };
    expect(body.data.status).toBe("down");
    expect(body.data.database.status).toBe("down");
    // Unknown, not zero: we cannot read the ledger, so we must not claim it
    // has no migrations (requirement 4).
    expect(body.data.database.migrationsApplied).toBeNull();
    // The pg error text contains host, port and user; none of it may escape.
    expect(text).not.toContain("nobody");
    expect(text).not.toContain("nothing");
    expect(text).not.toContain("127.0.0.1");
  });

  test("a private route fails without exposing database internals", async () => {
    // Auth needs a database lookup, so this exercises the error handler's
    // unknown-error path.
    const response = await broken.app.request("/api/v1/me", {
      headers: { authorization: "Bearer meapi_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" },
    });
    expect([401, 500, 503]).toContain(response.status);
    const text = await response.text();
    expect(text).not.toContain("127.0.0.1");
    expect(text).not.toContain("ECONNREFUSED");
    expect(text).not.toContain("prisma");
  });
});
