/**
 * Public serialisation tests (requirement 7).
 *
 * The decisive tests are the "unknown field" ones: they seed inputs with extra
 * sensitive keys that the type does not declare, mimicking a future schema
 * column. An allowlist drops them; a spread-based serialiser would publish
 * them. That is the regression this file exists to prevent.
 */
import { describe, expect, test } from "bun:test";
import {
  pick,
  PUBLIC_ACTIVITY_FIELDS,
  PUBLIC_PROFILE_FIELDS,
  PUBLIC_REPOSITORY_FIELDS,
  toPublicActivityEvents,
  toPublicProfile,
  toPublicRepositories,
  type ActivityEventLike,
  type ProfileLike,
  type RepositoryLike,
} from "../../src/http/serializers/public.ts";

describe("pick", () => {
  test("copies only the named keys", () => {
    const source = { a: 1, b: 2, c: 3 };
    expect(pick(source, ["a", "c"])).toEqual({ a: 1, c: 3 });
  });

  test("omits absent keys instead of emitting undefined", () => {
    const result = pick({ a: 1 } as { a: number; b?: number }, ["a", "b"]);
    expect(Object.hasOwn(result, "b")).toBe(false);
  });

  test("ignores inherited properties", () => {
    const parent = { inherited: "leak" };
    const child = Object.create(parent) as { inherited: string; own: string };
    child.own = "fine";
    const result = pick(child, ["own", "inherited"]);
    expect(result.own).toBe("fine");
    expect(Object.hasOwn(result, "inherited")).toBe(false);
  });
});

describe("toPublicProfile", () => {
  const profile: ProfileLike & Record<string, unknown> = {
    displayName: "Owner",
    headline: "Backend engineer",
    bio: null,
    avatarUrl: null,
    locationLabel: "Bengaluru",
    websiteUrl: null,
    timezone: "Asia/Kolkata",
    email: "owner@example.com",
    // Fields a future migration might add:
    internalNotes: "do not publish",
    apiKeyHash: "deadbeef",
  };

  test("omits email", () => {
    const result = toPublicProfile(profile) as Record<string, unknown>;
    expect(Object.hasOwn(result, "email")).toBe(false);
  });

  test("omits undeclared fields entirely", () => {
    const result = toPublicProfile(profile) as Record<string, unknown>;
    expect(Object.hasOwn(result, "internalNotes")).toBe(false);
    expect(Object.hasOwn(result, "apiKeyHash")).toBe(false);
    expect(Object.keys(result).sort()).toEqual([...PUBLIC_PROFILE_FIELDS].sort());
  });

  test("keeps the fields a portfolio needs", () => {
    const result = toPublicProfile(profile);
    expect(result.displayName).toBe("Owner");
    expect(result.timezone).toBe("Asia/Kolkata");
  });
});

describe("toPublicRepositories", () => {
  function repo(overrides: Partial<RepositoryLike> = {}): RepositoryLike & Record<string, unknown> {
    return {
      nameWithOwner: "owner/public-repo",
      name: "public-repo",
      description: "A public thing",
      primaryLanguage: "TypeScript",
      htmlUrl: "https://github.com/owner/public-repo",
      homepageUrl: null,
      topics: ["api"],
      stargazerCount: 12,
      forkCount: 2,
      isFork: false,
      isArchived: false,
      isPrivate: false,
      pushedAt: new Date("2026-12-01T00:00:00Z"),
      repoCreatedAt: new Date("2024-01-01T00:00:00Z"),
      ...overrides,
    };
  }

  test("excludes private repositories entirely", () => {
    const result = toPublicRepositories([
      repo(),
      repo({ nameWithOwner: "owner/secret-client-work", isPrivate: true }),
    ]);
    expect(result.length).toBe(1);
    expect(JSON.stringify(result)).not.toContain("secret-client-work");
  });

  test("never leaks a private repository name, url or description", () => {
    const result = toPublicRepositories([
      repo({
        nameWithOwner: "owner/acme-private",
        name: "acme-private",
        description: "Acme Corp internal billing",
        htmlUrl: "https://github.com/owner/acme-private",
        isPrivate: true,
      }),
    ]);
    const serialised = JSON.stringify(result);
    for (const secret of ["acme-private", "Acme Corp internal billing"]) {
      expect(serialised).not.toContain(secret);
    }
  });

  test("drops isPrivate and any undeclared field from the output", () => {
    const result = toPublicRepositories([
      repo({ ...{ internalCostCentre: "CC-42" } } as Partial<RepositoryLike>),
    ]);
    const first = result[0] as Record<string, unknown>;
    expect(Object.hasOwn(first, "isPrivate")).toBe(false);
    expect(Object.hasOwn(first, "internalCostCentre")).toBe(false);
    expect(Object.keys(first).sort()).toEqual([...PUBLIC_REPOSITORY_FIELDS].sort());
  });
});

describe("toPublicActivityEvents", () => {
  function event(overrides: Partial<ActivityEventLike> = {}): ActivityEventLike {
    return {
      provider: "GITHUB",
      domain: "SOFTWARE_DEVELOPMENT",
      type: "commit",
      occurredAt: new Date("2026-12-08T10:00:00Z"),
      localDate: new Date("2026-12-08T00:00:00Z"),
      quantity: 1,
      unit: "count",
      isPrivate: false,
      title: "fix: correct the timezone bucket",
      description: "long body",
      url: "https://github.com/owner/repo/commit/abc",
      ...overrides,
    };
  }

  test("never includes title, description or url even for public events", () => {
    // Commit messages are the leak vector requirement 7 names explicitly, so
    // they are excluded from the public projection across the board.
    const result = toPublicActivityEvents([event()]);
    const first = result[0] as Record<string, unknown>;
    expect(Object.hasOwn(first, "title")).toBe(false);
    expect(Object.hasOwn(first, "description")).toBe(false);
    expect(Object.hasOwn(first, "url")).toBe(false);
    expect(Object.keys(first).sort()).toEqual([...PUBLIC_ACTIVITY_FIELDS].sort());
  });

  test("excludes private events by default", () => {
    const result = toPublicActivityEvents([
      event(),
      event({ isPrivate: true, type: "commit", title: "internal: rotate prod secret" }),
    ]);
    expect(result.length).toBe(1);
  });

  test("private commit messages never appear, in either mode", () => {
    const secret = "internal: rotate prod credentials for acme";
    const events = [event({ isPrivate: true, title: secret, url: "https://x/private" })];
    expect(JSON.stringify(toPublicActivityEvents(events))).not.toContain("acme");
    // Even when counted anonymously, the description must not come along.
    const anonymous = toPublicActivityEvents(events, { includePrivateAsAnonymous: true });
    expect(anonymous.length).toBe(1);
    expect(JSON.stringify(anonymous)).not.toContain("acme");
    expect(JSON.stringify(anonymous)).not.toContain("private");
  });

  test("counts private activity without describing it", () => {
    const result = toPublicActivityEvents(
      [event(), event({ isPrivate: true, externalRef: "x" } as Partial<ActivityEventLike>)],
      { includePrivateAsAnonymous: true },
    );
    expect(result.length).toBe(2);
  });
});
