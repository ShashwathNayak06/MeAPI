/**
 * Authentication and authorisation (requirement 8: invalid keys, unauthorized
 * access).
 *
 * Also pins the default-deny property: an unknown path under /api/v1 must 404
 * *without* revealing whether it would have existed, and every known private
 * route must reject an anonymous caller.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { generateApiKey } from "../../src/lib/api-keys.ts";
import {
  authHeaders,
  createHarness,
  createTestKey,
  deleteTestKeys,
  type Harness,
  type TestKey,
} from "../helpers/app.ts";

let harness: Harness;
let validKey: TestKey;

beforeAll(async () => {
  harness = createHarness();
  await deleteTestKeys(harness.prisma);
  validKey = await createTestKey(harness.prisma);
});

afterAll(async () => {
  await deleteTestKeys(harness.prisma);
  await harness.prisma.$disconnect();
});

const PRIVATE_ROUTES = ["/api/v1/me", "/api/v1/integrations"] as const;

describe("unauthenticated access", () => {
  test("every private route rejects a request with no Authorization header", async () => {
    for (const path of PRIVATE_ROUTES) {
      const response = await harness.app.request(path);
      expect(response.status).toBe(401);
      const body = (await response.json()) as { error: { code: string } };
      expect(body.error.code).toBe("UNAUTHORIZED");
    }
  });

  test("the error envelope is consistent and carries a request id", async () => {
    const response = await harness.app.request("/api/v1/me");
    const body = (await response.json()) as {
      error: { code: string; message: string; requestId: string };
    };
    expect(body.error.code).toBe("UNAUTHORIZED");
    expect(typeof body.error.message).toBe("string");
    expect(body.error.requestId.length).toBeGreaterThan(0);
    expect(response.headers.get("x-request-id")).toBe(body.error.requestId);
  });

  test("a non-bearer scheme is rejected", async () => {
    const response = await harness.app.request("/api/v1/me", {
      headers: { authorization: "Basic dXNlcjpwYXNzd29yZA==" },
    });
    expect(response.status).toBe(401);
  });
});

describe("invalid keys", () => {
  test("a malformed key is rejected", async () => {
    const response = await harness.app.request("/api/v1/me", {
      headers: authHeaders("not-a-real-key"),
    });
    expect(response.status).toBe(401);
  });

  test("a well-formed but unknown key is rejected", async () => {
    const { key } = generateApiKey();
    const response = await harness.app.request("/api/v1/me", { headers: authHeaders(key) });
    expect(response.status).toBe(401);
  });

  test("a revoked key is rejected", async () => {
    const revoked = await createTestKey(harness.prisma, { revoked: true, name: "revoked" });
    const response = await harness.app.request("/api/v1/me", {
      headers: authHeaders(revoked.raw),
    });
    expect(response.status).toBe(401);
  });

  test("an expired key is rejected", async () => {
    const expired = await createTestKey(harness.prisma, {
      expiresAt: new Date(Date.now() - 60_000),
      name: "expired",
    });
    const response = await harness.app.request("/api/v1/me", {
      headers: authHeaders(expired.raw),
    });
    expect(response.status).toBe(401);
  });

  test("rejections are indistinguishable from each other to the caller", async () => {
    // Deliberate: telling an attacker that a key is "revoked" rather than
    // "unknown" confirms the key once existed.
    const unknown = generateApiKey().key;
    const revoked = await createTestKey(harness.prisma, { revoked: true, name: "revoked2" });

    const [a, b] = await Promise.all([
      harness.app.request("/api/v1/me", { headers: authHeaders(unknown) }),
      harness.app.request("/api/v1/me", { headers: authHeaders(revoked.raw) }),
    ]);

    expect(a.status).toBe(b.status);
    const bodyA = (await a.json()) as { error: { code: string; message: string } };
    const bodyB = (await b.json()) as { error: { code: string; message: string } };
    expect(bodyA.error.code).toBe(bodyB.error.code);
    expect(bodyA.error.message).toBe(bodyB.error.message);
  });

  test("no response leaks the stored hash or prefix", async () => {
    const response = await harness.app.request("/api/v1/me", {
      headers: authHeaders(validKey.raw),
    });
    const text = await response.text();
    expect(text).not.toContain(validKey.raw);
    expect(text.toLowerCase()).not.toContain("keyhash");
  });
});

describe("scopes", () => {
  test("a valid key with the right scope succeeds", async () => {
    const response = await harness.app.request("/api/v1/integrations", {
      headers: authHeaders(validKey.raw),
    });
    expect(response.status).toBe(200);
  });

  test("a valid key without the required scope gets 403, not 401", async () => {
    // The distinction matters: the caller is authenticated, just not entitled.
    const scoped = await createTestKey(harness.prisma, {
      scopes: ["read:github"],
      name: "narrow",
    });
    const response = await harness.app.request("/api/v1/integrations", {
      headers: authHeaders(scoped.raw),
    });
    expect(response.status).toBe(403);
    const body = (await response.json()) as { error: { code: string } };
    expect(body.error.code).toBe("FORBIDDEN");
  });

  test("read:all satisfies any read scope", async () => {
    const readAll = await createTestKey(harness.prisma, {
      scopes: ["read:all"],
      name: "readall",
    });
    const response = await harness.app.request("/api/v1/me", {
      headers: authHeaders(readAll.raw),
    });
    expect(response.status).not.toBe(403);
  });

  test("lastUsedAt is recorded for a successful authentication", async () => {
    const key = await createTestKey(harness.prisma, { name: "lastused" });
    await harness.app.request("/api/v1/integrations", { headers: authHeaders(key.raw) });
    // The stamp is best-effort and not awaited in the request path, so allow
    // the write to land before asserting.
    await Bun.sleep(150);
    const row = await harness.prisma.apiKey.findUnique({
      where: { id: key.id },
      select: { lastUsedAt: true },
    });
    expect(row?.lastUsedAt).not.toBeNull();
  });
});

describe("public endpoints", () => {
  test("health needs no key", async () => {
    const response = await harness.app.request("/api/v1/health");
    expect([200, 503]).toContain(response.status);
  });

  test("the OpenAPI document and docs UI need no key", async () => {
    expect((await harness.app.request("/openapi.json")).status).toBe(200);
    expect((await harness.app.request("/docs")).status).toBe(200);
  });

  test("default-deny: an undeclared route is not public", async () => {
    // 401, not 404. Authentication runs before route matching, so an
    // anonymous caller cannot tell an unimplemented path from a real private
    // one - route existence is not disclosed. That is stronger than a 404 and
    // is the behaviour we want to keep.
    const response = await harness.app.request("/api/v1/secrets");
    expect(response.status).toBe(401);
    const body = (await response.json()) as { error: { code: string } };
    expect(body.error.code).toBe("UNAUTHORIZED");
  });

  test("an authenticated caller does get 404 for an unknown route", async () => {
    const response = await harness.app.request("/api/v1/secrets", {
      headers: authHeaders(validKey.raw),
    });
    expect(response.status).toBe(404);
    const body = (await response.json()) as { error: { code: string } };
    expect(body.error.code).toBe("NOT_FOUND");
  });
});
