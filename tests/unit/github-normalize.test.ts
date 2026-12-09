/**
 * Normalisation tests, driven entirely from recorded fixtures.
 *
 * These are the tests that pin down the mapping of GitHub's shapes onto ours,
 * including the three assertions that matter most for honesty:
 *   - IST day bucketing at the 18:30Z seam
 *   - per-day contribution types stay NULL, not 0
 *   - commit message bodies never leave the fixture
 */
import { describe, expect, test } from "bun:test";
import {
  commitToEvent,
  GithubUserNotFoundError,
  hashEmail,
  messageHeadline,
  normalizeCommit,
  normalizeCommitBatch,
  normalizeContributions,
  normalizeProfile,
  normalizeRepository,
  normalizePullRequest,
} from "../../src/providers/github/normalize.ts";
import {
  ContributionsSchema,
  parseIssueNode,
  parsePullRequestNode,
  RepositoriesSchema,
  RestCommitListSchema,
  ViewerProfileSchema,
} from "../../src/providers/github/schemas.ts";
import { yearWindows } from "../../src/providers/github/provider.ts";
import { fixtures } from "../helpers/github-mock.ts";

const IST = "Asia/Kolkata";

const REPO = { externalId: "R_pub1", nameWithOwner: "octo-dev/meapi", isPrivate: false };

describe("fixtures match the declared contract schemas", () => {
  // If GitHub changes a shape, this is the test that fails first, naming the
  // field - rather than a wrong number appearing somewhere downstream.
  test("every fixture parses", () => {
    expect(() => ViewerProfileSchema.parse(fixtures.profile)).not.toThrow();
    expect(() => RepositoriesSchema.parse(fixtures.repositories)).not.toThrow();
    expect(() => ContributionsSchema.parse(fixtures.contributions)).not.toThrow();
    expect(() => RestCommitListSchema.parse(fixtures.commitsPage1)).not.toThrow();
  });

  test("a drifted payload fails loudly instead of silently", () => {
    // Simulate GitHub renaming stargazerCount: the parse must fail, naming the
    // field, rather than yielding a silently wrong number downstream.
    const drifted = structuredClone(fixtures.repositories) as unknown as {
      viewer: { repositories: { nodes: Array<Record<string, unknown>> } };
    };
    delete drifted.viewer.repositories.nodes[0]!["stargazerCount"];
    expect(() => RepositoriesSchema.parse(drifted)).toThrow();
  });
});

describe("normalizeProfile", () => {
  test("maps the viewer payload", () => {
    const record = normalizeProfile(ViewerProfileSchema.parse(fixtures.profile));
    expect(record.login).toBe("octo-dev");
    expect(record.followers).toBe(42);
    expect(record.publicRepositories).toBe(23);
    expect(record.accountCreatedAt.toISOString()).toBe("2019-04-02T10:00:00.000Z");
  });
});

describe("normalizeRepository", () => {
  const parsed = RepositoriesSchema.parse(fixtures.repositories);
  const nodes = parsed.viewer.repositories.nodes;

  test("uses the node id as identity, not the name", () => {
    // A rename changes nameWithOwner but not id, which is why id is the key.
    const record = normalizeRepository(nodes[0]!);
    expect(record.externalId).toBe("R_pub1");
    expect(record.nameWithOwner).toBe("octo-dev/meapi");
  });

  test("captures language byte counts, not just the primary language", () => {
    const record = normalizeRepository(nodes[0]!);
    expect(record.primaryLanguage).toBe("TypeScript");
    expect(record.languages).toEqual([
      { languageName: "TypeScript", bytes: 180000 },
      { languageName: "Dockerfile", bytes: 2000 },
    ]);
  });

  test("preserves the private flag that gates every public response", () => {
    expect(normalizeRepository(nodes[1]!).isPrivate).toBe(true);
    expect(normalizeRepository(nodes[0]!).isPrivate).toBe(false);
  });
});

describe("normalizeContributions", () => {
  const parsed = ContributionsSchema.parse(fixtures.contributions);

  test("keeps GitHub's own calendar dates verbatim", () => {
    // Re-deriving these from an instant would shift the day; GitHub already
    // gives a plain date in the user's contribution timezone.
    const records = normalizeContributions(parsed, "octo-dev");
    expect(records.days.map((day) => day.date)).toEqual([
      "2026-12-05",
      "2026-12-06",
      "2026-12-07",
      "2026-12-08",
    ]);
  });

  test("a genuine zero-contribution day is preserved as 0", () => {
    const records = normalizeContributions(parsed, "octo-dev");
    const quiet = records.days.find((day) => day.date === "2026-12-06");
    expect(quiet?.totalContributions).toBe(0);
  });

  test("per-type totals are window-level and are NOT spread across days", () => {
    const records = normalizeContributions(parsed, "octo-dev");
    // The window reports 9 commit contributions over 4 days. Attributing them
    // per day would require inventing a distribution, so the day records carry
    // only the calendar total.
    expect(records.windowTotals.commitContributions).toBe(9);
    expect(records.windowTotals.restrictedContributions).toBe(4);
    for (const day of records.days) {
      expect(Object.keys(day).sort()).toEqual(["date", "totalContributions"]);
    }
  });

  test("the calendar total is not the commit total", () => {
    const records = normalizeContributions(parsed, "octo-dev");
    // 12 calendar contributions vs 9 commit contributions: different metrics.
    expect(records.windowTotals.calendarTotal).toBe(12);
    expect(records.windowTotals.calendarTotal).not.toBe(
      records.windowTotals.commitContributions,
    );
  });

  test("surfaces repositories the user does not own", () => {
    const records = normalizeContributions(parsed, "octo-dev");
    const names = records.contributedRepositories.map((repo) => repo.nameWithOwner);
    expect(names).toContain("someorg/upstream-tool");
  });

  test("a null user throws rather than reporting zero activity", () => {
    const empty = { user: null, rateLimit: null };
    expect(() => normalizeContributions(empty, "ghost")).toThrow(GithubUserNotFoundError);
  });
});

describe("normalizeCommit - IST boundaries", () => {
  const commits = RestCommitListSchema.parse(fixtures.commitsPage1);

  test("18:29:59Z falls on the same IST day", () => {
    const record = normalizeCommit(commits[0]!, REPO, IST);
    expect(record.localDate).toBe("2026-12-08");
  });

  test("18:30:00Z rolls into the next IST day", () => {
    // The seam: +05:30 means the UTC day boundary is 18:30 local.
    const record = normalizeCommit(commits[1]!, REPO, IST);
    expect(record.localDate).toBe("2026-12-09");
  });

  test("the same commits bucket differently under UTC", () => {
    expect(normalizeCommit(commits[1]!, REPO, "UTC").localDate).toBe("2026-12-08");
    expect(normalizeCommit(commits[1]!, REPO, IST).localDate).toBe("2026-12-09");
  });

  test("the UTC instant is preserved exactly regardless of local date", () => {
    const record = normalizeCommit(commits[1]!, REPO, IST);
    expect(record.committedAt.toISOString()).toBe("2026-12-08T18:30:00.000Z");
  });
});

describe("normalizeCommit - content and attribution", () => {
  const commits = RestCommitListSchema.parse(fixtures.commitsPage1);

  test("stores only the message headline, never the body", () => {
    const record = normalizeCommit(commits[0]!, REPO, IST);
    expect(record.messageHeadline).toBe("feat: add sync engine");
    // The fixture body contains a token-shaped string on purpose.
    expect(record.messageHeadline).not.toContain("ghp_");
    expect(JSON.stringify(record)).not.toContain("ghp_");
  });

  test("hashes the author email instead of storing it", () => {
    const record = normalizeCommit(commits[0]!, REPO, IST);
    expect(record.authorEmailHash).toMatch(/^[0-9a-f]{64}$/);
    expect(JSON.stringify(record)).not.toContain("octo@example.dev");
  });

  test("attributes by author login", () => {
    expect(normalizeCommit(commits[0]!, REPO, IST).authorLogin).toBe("octo-dev");
  });

  test("flags merge commits by parent count", () => {
    const merge = normalizeCommit(commits[2]!, REPO, IST);
    expect(merge.parentCount).toBe(2);
    expect(merge.isMergeCommit).toBe(true);
    expect(normalizeCommit(commits[0]!, REPO, IST).isMergeCommit).toBe(false);
  });

  test("absent commit stats become null, not zero", () => {
    // The list endpoint omits stats; zero would claim an empty diff.
    const merge = normalizeCommit(commits[2]!, REPO, IST);
    expect(merge.additions).toBeNull();
    expect(merge.deletions).toBeNull();
  });
});

describe("commit activity events", () => {
  test("externalRef is repository-scoped because SHAs are not globally unique", () => {
    const commits = RestCommitListSchema.parse(fixtures.commitsPage1);
    const event = commitToEvent(normalizeCommit(commits[0]!, REPO, IST));
    // A fork shares SHAs with its upstream; keying on sha alone would collide.
    expect(event.externalRef).toBe(
      "octo-dev/meapi@aaa1111111111111111111111111111111111111",
    );
    expect(event.quantity).toBe(1);
    expect(event.unit).toBe("count");
    expect(event.isPrivate).toBe(false);
  });

  test("private repository commits are marked private", () => {
    const commits = RestCommitListSchema.parse(fixtures.commitsPage1);
    const event = commitToEvent(
      normalizeCommit(commits[0]!, { ...REPO, isPrivate: true }, IST),
    );
    expect(event.isPrivate).toBe(true);
  });
});

describe("normalizeCommitBatch", () => {
  test("reports the observed date range from the data, not the request", () => {
    const commits = RestCommitListSchema.parse(fixtures.commitsPage1);
    const batch = normalizeCommitBatch(commits, REPO, IST);
    // Coverage must only ever widen over dates we genuinely saw.
    expect(batch.observedRange).toEqual({ from: "2026-12-07", to: "2026-12-09" });
    expect(batch.events.length).toBe(3);
  });

  test("an empty page yields no observed range", () => {
    const batch = normalizeCommitBatch([], REPO, IST);
    expect(batch.observedRange).toBeNull();
    expect(batch.events).toEqual([]);
  });
});

describe("pull requests and issues", () => {
  test("parses pull request nodes and marks private ones", () => {
    const nodes = fixtures.pullRequests.search.nodes;
    const parsedNodes = nodes.map(parsePullRequestNode).filter((node) => node !== null);
    expect(parsedNodes.length).toBe(2);

    const records = parsedNodes.map((node) => normalizePullRequest(node!, IST));
    const privateOne = records.find((record) => record.isPrivateRepo);
    expect(privateOne?.repoNameWithOwner).toBe("octo-dev/acme-internal-billing");
    expect(records.find((r) => !r.isPrivateRepo)?.merged).toBe(true);
  });

  test("a PR opened at 19:00Z is an IST next-day event", () => {
    const node = parsePullRequestNode(fixtures.pullRequests.search.nodes[1]);
    const record = normalizePullRequest(node!, IST);
    // createdAt 2026-12-08T19:00:00Z -> 2026-12-09 in IST
    expect(record.localDate).toBe("2026-12-09");
  });

  test("unmatched search node types are skipped, not fatal", () => {
    // type:ISSUE search returns `{}` for node types the fragment missed.
    const nodes = fixtures.issues.search.nodes;
    const parsedNodes = nodes.map(parseIssueNode).filter((node) => node !== null);
    expect(nodes.length).toBe(2);
    expect(parsedNodes.length).toBe(1);
  });

  test("a pull request is not parsed as an issue", () => {
    expect(parseIssueNode(fixtures.pullRequests.search.nodes[0])).toBeNull();
    expect(parsePullRequestNode(fixtures.issues.search.nodes[0])).toBeNull();
  });
});

describe("helpers", () => {
  test("messageHeadline takes the first line and truncates", () => {
    expect(messageHeadline("one\ntwo\nthree")).toBe("one");
    expect(messageHeadline("x".repeat(600)).length).toBeLessThanOrEqual(503);
  });

  test("hashEmail is stable, case-insensitive and null-safe", () => {
    expect(hashEmail("A@B.com")).toBe(hashEmail("a@b.com"));
    expect(hashEmail(null)).toBeNull();
    expect(hashEmail("  ")).toBeNull();
  });
});

describe("yearWindows", () => {
  test("never exceeds GitHub's one-year limit per window", () => {
    const windows = yearWindows("2020-01-01", "2026-12-08");
    expect(windows.length).toBeGreaterThan(1);
    for (const window of windows) {
      const days =
        (Date.parse(`${window.to}T00:00:00Z`) - Date.parse(`${window.from}T00:00:00Z`)) /
        86_400_000;
      expect(days).toBeLessThan(366);
    }
  });

  test("covers the range contiguously with no gaps or overlaps", () => {
    const windows = yearWindows("2024-01-01", "2026-06-30");
    expect(windows[0]?.from).toBe("2024-01-01");
    expect(windows[windows.length - 1]?.to).toBe("2026-06-30");
    for (let i = 1; i < windows.length; i += 1) {
      const previousEnd = Date.parse(`${windows[i - 1]!.to}T00:00:00Z`);
      const thisStart = Date.parse(`${windows[i]!.from}T00:00:00Z`);
      expect(thisStart - previousEnd).toBe(86_400_000);
    }
  });

  test("a short range is a single window", () => {
    expect(yearWindows("2026-12-01", "2026-12-08")).toEqual([
      { from: "2026-12-01", to: "2026-12-08" },
    ]);
  });
});
