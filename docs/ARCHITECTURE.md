# MeAPI — Architecture (Phase 1)

Status: **proposed, awaiting approval**. No application code exists yet.

MeAPI is long-lived personal data infrastructure: a single-user service that
pulls activity from external developer platforms, normalizes it, stores it
locally, and serves it over a versioned REST API. It is a **system of record**,
not a proxy — once data is synced, the API keeps answering even when every
upstream provider is down.

---

## 1. Verified external API facts

Everything below was checked against live APIs or official docs on 2026-12-08,
not recalled. These findings drive several schema and sync decisions, so they
come first.

| # | Finding | Consequence |
|---|---------|-------------|
| F1 | GitHub GraphQL `contributionsCollection` **rejects ranges longer than one year**. | Historical backfill must loop one 1-year window at a time. `github_contribution_days.source_window_start` records which window produced each row. |
| F2 | GitHub REST: 5,000 req/hr authenticated; secondary limits of 100 concurrent requests and 900 points/min. Quota is reported via `x-ratelimit-remaining` / `x-ratelimit-reset`. | The HTTP client reads those headers and self-throttles; it never relies on catching 403s. |
| F3 | GitHub's contribution calendar is **not** the same number as commits we can fetch. It includes issues, PRs, reviews, and a `restrictedContributionsCount` for private repos; it excludes commits outside the default branch. | Contributions and commits are stored in **separate tables** and never derived from one another (D5). |
| F4 | Codeforces API is public, needs no auth, and returns `{"status":"OK","result":[...]}`. Verified `user.info`, `user.rating`, `user.status` live. | Normalization unwraps the envelope and treats `status != "OK"` as a provider error. |
| F5 | Codeforces exposes **no global problem id** — a problem is identified by `contestId` + `index`. Verified that `user.status` submissions can carry an **empty `tags` array**, while `problemset.problems` returns full tags and difficulty. | Problem identity is `"<contestId>-<index>"`; tags/difficulty are seeded from `problemset.problems`, not from submissions (D4). |
| F6 | LeetCode has **no official, documented public API**. The unofficial `https://leetcode.com/graphql` endpoint answered `matchedUser.submitStatsGlobal`, `languageProblemCount`, `tagProblemCounts`, `userCalendar`, `recentAcSubmissionList` and `userContestRanking` without auth. | Entire LeetCode integration sits behind an adapter with a capability map. It is the one provider expected to break. |
| F7 | LeetCode returns **`null`** for `userContestRanking` when the user never entered a contest — not zeros. | Adapters propagate "unavailable" as `null`, never as `0`. The API reports absent data as absent. |
| F8 | LeetCode's `submitStatsGlobal.acSubmissionNum` has both `count` (unique problems accepted) and `submissions` (accepted submission count). | These are different metrics and are surfaced under different names (see METRICS.md). |
| F9 | `recentAcSubmissionList` only returns a short recent window — there is no full submission history endpoint. | LeetCode submission history **cannot be backfilled**. It accumulates forward from first sync. Documented as a known limitation, not hidden. |
| F10 | WakaTime: auth is `Authorization: Basic <base64(api_key)>`; rate limit ~10 req/s over any 5-min window. `all_time_since_today` is explicitly "available even for Free accounts", while long ranges are restricted on the free plan. | Daily `summaries` are synced incrementally and stored forever locally, which is how we escape the free-plan history window. |
| F11 | Prisma 7 **removed `url` from the `datasource` block** (error P1012). It requires `prisma.config.ts` plus a driver adapter. | See D14. |
| F12 | npm's `prisma@latest` currently resolves to **`8.0.0-rc.41`**, a release candidate. Newest stable is `7.10.1`. | All Prisma packages are pinned exactly. Never `latest`. |
| F13 | Prisma 7 generates a **pure-TypeScript client with no Rust query engine binary**. Verified it generates and loads under Bun 1.3.14 with typed model accessors. | Chosen deliberately: smaller image, no native-binary friction on Bun. |
| F14 | `bunx --bun prisma ...` silently swallowed both stdout and the exit code on this machine — a deliberately broken schema still exited 0. | Prisma CLI is always invoked through Node (`npx` / `node_modules/.bin`), never `bunx --bun`. This matters for CI, where a silent exit 0 would make migrations look green while failing. |

### What we will *not* pretend to collect

- **LeetCode topic-wise stats** exist only as aggregate counts per tag
  (`tagProblemCounts`), not per submission. We store the aggregate and label it
  as such.
- **LeetCode full submission history** — see F9.
- **Codeforces private data** — the API is public-only; there is no auth.
- **GitHub private repo file contents / diffs** are never stored; only counts
  and metadata, gated by `is_private`.

---

## 2. Architecture

A **modular monolith**: one deployable Bun process, hard internal seams.

```
External APIs
    │   (HTTP, per-provider rate limiting + retry)
    ▼
Integration Adapters        src/providers/<name>/
    │   fetch() → raw provider payloads
    ▼
Normalization Layer         src/providers/<name>/normalize.ts   [pure functions]
    │   → provider-agnostic domain records
    ▼
Persistence                 idempotent upserts on natural keys
    │
    ▼
PostgreSQL  ──────────────► Projection (activity_events, daily_activity)
    │
    ▼
Analytics Engine            src/analytics/     [SQL + typed aggregation]
    │
    ▼
REST API (Hono)             /api/v1/*
```

The critical property: **`normalize()` is a pure function**. It takes a recorded
provider payload and returns domain records with no network, clock, or database
access. That is what makes the test suite fast and real — we replay captured
fixtures through it. `fetch()` is the only impure part, and it is the only thing
tests mock.

### 2.1 The provider contract

Every integration implements one interface. Adding a provider means adding a
folder and one registry line; **no existing integration is touched.**

```ts
// src/providers/types.ts  (shape proposed for Phase 2)
export type Capability =
  | 'profile' | 'repositories' | 'commits' | 'contributions'
  | 'pull_requests' | 'issues' | 'problems' | 'submissions'
  | 'contests' | 'coding_time';

export interface SyncContext {
  mode: 'FULL_BACKFILL' | 'INCREMENTAL';
  /** Opaque watermark this adapter wrote last run. */
  cursor: string | null;
  window: { start: Date; end: Date };
  logger: StepLogger;
  signal: AbortSignal;
}

export interface DataProvider<TRaw = unknown> {
  readonly key: Provider;
  readonly displayName: string;
  /** Declared up front so /integrations can report degraded capabilities. */
  readonly capabilities: readonly Capability[];

  /** Env/config completeness check. Runs at boot; never throws. */
  checkConfig(): ConfigStatus;

  /** Paginates, throttles and yields batches. The only impure step. */
  fetch(ctx: SyncContext): AsyncIterable<RawBatch<TRaw>>;

  /** PURE. Recorded-payload → domain records. Unit-tested from fixtures. */
  normalize(batch: RawBatch<TRaw>): NormalizedBatch;

  /** Idempotent upserts. Returns counts for the sync job row. */
  persist(batch: NormalizedBatch, tx: Tx): Promise<PersistStats>;

  /** Watermark for the next incremental run. */
  nextCursor(batch: NormalizedBatch, previous: string | null): string | null;
}
```

`fetch` returning `AsyncIterable` matters: a 10-year GitHub backfill streams in
batches that are persisted and checkpointed as they arrive, so a failure at hour
three doesn't discard three hours of work.

### 2.2 Sync engine

`src/sync/engine.ts` orchestrates; it knows nothing provider-specific.

- **Overlap protection — two layers.** The real mutex is a Postgres **advisory
  lock** (`pg_try_advisory_lock(hashtext('meapi:sync:' || provider))`), which the
  database releases automatically if the process dies. The partial unique index
  on `sync_jobs (provider) WHERE status = 'RUNNING'` is the durable, observable
  record. A row-only approach would deadlock permanently after a hard crash; an
  advisory-lock-only approach would be invisible to `GET /sync/status`.
- **Independent failure.** Each provider runs in its own try/catch and writes its
  own `sync_jobs` row. One provider failing never aborts the others, and the run
  is reported as `PARTIAL_SUCCESS` with `degraded_capabilities` populated.
- **Exponential backoff with jitter**, persisted to
  `integrations.backoff_until` so it survives restarts. Formula and failure
  classes (`RATE_LIMITED`, `UNAUTHORIZED`, `NOT_FOUND`, `UPSTREAM_5XX`,
  `SCHEMA_DRIFT`, `NETWORK`) live in `src/sync/backoff.ts`. `UNAUTHORIZED` and
  `SCHEMA_DRIFT` do **not** retry — retrying a bad token just burns quota.
- **Rate limits** are respected proactively from response headers (F2, F10), with
  `Retry-After` honoured when present.
- **Idempotency** comes from the database, not from application bookkeeping:
  every write is an upsert on a natural unique key (D2). Re-running any sync
  window is safe by construction.
- **Checkpointing.** `cursor_after` is written per batch, so an interrupted
  backfill resumes rather than restarts.

### 2.3 Freshness in responses

Because the API serves local data, every response carries provenance:

```jsonc
{
  "data": { /* ... */ },
  "meta": {
    "freshness": {
      "github": {
        "lastSuccessfulSyncAt": "2026-12-08T04:10:22Z",
        "ageSeconds": 53640,
        "status": "STALE",          // FRESH | STALE | NEVER_SYNCED | DEGRADED
        "degradedCapabilities": []
      }
    },
    "definitions": ["commits.count"]  // metric keys used, → METRICS.md
  }
}
```

`STALE` is computed against that provider's own `sync_interval_minutes`, so a
6-hourly provider isn't flagged stale at 30 minutes.

---

## 3. Database design decisions

The schema is `prisma/schema.prisma` — validated against prisma 7.10.1 with a
deliberately-broken control file to confirm the validator was actually running.

**D1 — Hybrid model: provider tables are truth, unified tables are derived.**
Provider tables (`github_commits`, `problem_submissions`, …) keep full fidelity.
`activity_events` and `daily_activity` are **derived projections**, rebuildable
from the provider tables. *Why:* a request-time `UNION` across six provider
tables is both slow and a coupling point — every new provider would change the
activity query. *Cost:* derived data can drift, so it must be deterministically
rebuildable; every row keeps `source_table` + `source_id` for lineage.

**D2 — Idempotency lives in unique constraints.** Every synced row has a
provider-scoped natural key: `(provider, external_id)` for submissions and
problems, `(repository_id, sha)` for commits, `date` for contribution days.
Writes are upserts. *Why a composite for commits:* a SHA is unique per
repository, not globally — forks legitimately share SHAs, so a global unique on
`sha` would silently drop real rows.

**D3 — Normalize without losing the original.** `problem_submissions` stores
both a `verdict` enum and the judge's `raw_verdict` string. Enum-only would lose
information we can't recover without a re-sync; string-only would make every
query do string matching.

**D4 — `Problem` is separate from `ProblemSubmission`.** Problem metadata
(difficulty, tags) is a slowly-changing dimension shared by many submissions.
Separating them is what makes "which DSA topics am I neglecting?" a join instead
of a guess. Codeforces identity is `"<contestId>-<index>"` (F5); LeetCode's is
`titleSlug`.

**D5 — Contributions and commits are different tables, by design.**
`github_contribution_days` holds the calendar (authoritative for
"contributions"); `github_commits` holds commits we actually fetched. Per F3
these are *structurally* different quantities. The analytics layer never sums one
to produce the other, and METRICS.md states which is which. This is the single
most common bug in GitHub stats dashboards.

**D6 — Rating history is `contest_participations` ordered by date.** Codeforces
`user.rating` already gives old/new rating per contest. A separate
`rating_history` table would duplicate those facts and could drift from them.
Current rating is a query (`ORDER BY participated_at DESC LIMIT 1`), not a
stored column.

**D7 — Store UTC instants *and* a precomputed `local_date`.** Streaks, "today",
heatmaps and "most active weekday" are all human-local-day concepts. Converting
`timestamptz → local date` inside every aggregate query prevents index usage and
invites off-by-one bugs at month boundaries. So the local date is computed once
at write time from `profiles.timezone` and stored as a `DATE` column.
*Cost, stated plainly:* changing the timezone later requires a recompute job
over the `local_date` columns. That job ships with the projection rebuild.

**D8 — `metric_snapshots` captures what upstream only reports as "now".** Total
problems solved, stars, current rating: these have no history endpoint. If we
don't snapshot them, no trend line can ever be drawn retroactively.
`definition_version` is stored so that changing a formula doesn't silently
corrupt old points.

**D9 — No "ALL providers" sentinel row in `daily_activity`.** Totals are summed
in SQL. A stored aggregate row can disagree with the rows it aggregates, and that
class of bug is miserable to find.

**D10 — API keys: `key_prefix` (indexed, non-secret) + SHA-256 `key_hash`.**
Keys are 32 bytes of CSPRNG output, not human passwords. Password-grade KDFs
(bcrypt/argon2) exist to slow brute force against *low-entropy* secrets; against
256 bits of entropy they add latency and no security. Crucially, a salted KDF
also can't be looked up by hash — it would force a table scan plus a verify per
row on every request. The prefix gives O(1) lookup; the hash is the check.

**D11 — Privacy is a column, not a convention.** `is_private` /
`is_private_repo` are denormalized onto every exposable row, including
`activity_events`. Public endpoints filter on that indexed column in a shared
serializer. Relying on remembering to join to `github_repositories.is_private`
in each handler is how private repo names leak.

**D12 — Per-repo language *bytes*, not a single `primary_language`.** "Which
languages do I use most?" weighted by repository count is misleading; weighted by
bytes it is defensible. Both are stored; METRICS.md says which is used.

**D13 — One `coding_breakdowns` table with a `dimension` enum**, instead of five
near-identical tables for language/project/editor/OS/category. *Cost:* slightly
weaker typing per dimension. *Benefit:* new dimensions need no migration, and
"top N by X" is one parameterized query.

**D14 — Prisma 7 + `pg` driver adapter + `prisma.config.ts`.** Forced by F11 and
chosen because of F13 (no Rust binary → clean Bun story, smaller image).
Consequences, all verified: the `url` line cannot live in `schema.prisma`;
`prisma.config.ts` needs an explicit `import "dotenv/config"` because `env()`
there does **not** read `.env` on its own (reproduced); the CLI must be run via
Node, not `bunx --bun` (F14).

**D15 — Singleton `profiles` row.** `id` is pinned to `1` by a CHECK constraint
in the initial migration. This is a single-user system; enforce it in the
database rather than hoping.

### Raw SQL added in the initial migration

Prisma cannot express these, so the initial migration carries hand-written SQL:

1. `ALTER TABLE profiles ADD CONSTRAINT profiles_singleton CHECK (id = 1);`
2. `CREATE UNIQUE INDEX sync_jobs_one_running_per_provider ON sync_jobs (provider) WHERE status = 'RUNNING';`

---

## 4. API surface

All endpoints under `/api/v1`, private by default. Shape:

```jsonc
// success
{ "data": …, "meta": { "freshness": …, "pagination": … } }
// error
{ "error": { "code": "VALIDATION_FAILED", "message": "…", "details": [ … ] } }
```

Conventions: cursor pagination (`?limit=&cursor=`) for timelines where stable
paging matters, date ranges as `?from=&to=` (ISO dates, interpreted in the
profile timezone), Zod validation at the edge, `400` on validation failure,
`401` missing/invalid key, `403` valid key without scope, `404` unknown
resource, `409` sync already running, `429` rate limited, `503` only when a
provider has **never** synced and so there is genuinely nothing to serve.

Endpoint list is exactly as specified in the brief (profile, github, leetcode,
codeforces, coding, activity, analytics, system). Two additions I recommend:
`GET /api/v1/sync/jobs/:id` (inspect one run and its logs) and
`GET /api/v1/meta/definitions` (machine-readable metric definitions).

---

## 5. Security model

- Every route requires `Authorization: Bearer <key>` **except** `/health` and an
  explicit allowlist in `src/config/public-endpoints.ts`. Default-deny: a new
  route is private unless it is added to that list on purpose.
- Public responses go through a serializer that drops private-sourced rows and
  never emits repository names, URLs, or titles from private repos (D11).
- Provider credentials live only in env vars, validated by Zod at boot. They are
  never written to the database, logs, or responses.
- Commit author emails are stored as SHA-256 only; commit *bodies* are not
  stored, just the headline (bodies are a common accidental-secret location).
- Structured logging with a redaction helper applied to every log and to
  `sync_logs.meta`; tokens are matched and replaced before write.
- Rate limiting: in-memory token bucket, keyed per API key. Correct for a
  single-instance single-user service and avoids a Redis dependency — documented
  as needing a shared store if this is ever scaled horizontally.
- Least privilege: the GitHub token needs `read:user` + `repo` (per R2, private
  activity is synced). Recommended as a **fine-grained** token limited to your
  own repositories with read-only Contents / Metadata / Pull requests
  permissions — never write. Codeforces needs no credential at all; LeetCode
  needs none for public profile queries.

---

## 6. Testing strategy

- **Unit (fast, no network):** every `normalize()` against **recorded real
  payloads** in `tests/fixtures/<provider>/`. Captured from the live APIs, with
  identifiers scrubbed. This is why normalization is pure.
- **Contract/drift tests:** Zod schemas parse each fixture, so when a provider
  silently changes shape the failure is a clear parse error naming the field —
  not a wrong number in a dashboard. This is the main defence for LeetCode (F6).
- **Integration:** real Postgres (Docker), real migrations, mocked HTTP. Covers
  idempotency (sync the same window twice → identical row counts), overlap
  locking, backoff, and projection rebuilds.
- **Analytics:** fixed seed dataset with hand-computed expected values, so
  streaks and date bucketing are verified against arithmetic done by hand.

---

## 7. Folder structure

```
MeAPI/
├── prisma/
│   ├── schema.prisma          # validated (prisma 7.10.1)
│   ├── migrations/
│   └── seed.ts
├── prisma.config.ts           # Prisma 7 requirement (D14)
├── src/
│   ├── index.ts               # entrypoint: server + scheduler
│   ├── app.ts                 # Hono composition (no listen → testable)
│   ├── config/
│   │   ├── env.ts             # Zod-validated process.env
│   │   └── public-endpoints.ts
│   ├── db/client.ts           # PrismaClient + pg adapter
│   ├── generated/prisma/      # generated client (gitignored)
│   ├── http/
│   │   ├── middleware/        # auth, rate-limit, error, request-id, logging
│   │   ├── routes/            # health, me, github, leetcode, codeforces,
│   │   │                      # coding, activity, analytics, system
│   │   └── schemas/           # Zod request/response + OpenAPI
│   ├── providers/
│   │   ├── types.ts           # DataProvider contract
│   │   ├── registry.ts        # the one file a new provider touches
│   │   ├── github/            # client, queries, normalize, provider
│   │   ├── leetcode/
│   │   ├── codeforces/
│   │   └── wakatime/
│   ├── sync/                  # engine, scheduler, lock, backoff, logger
│   ├── analytics/             # activity, streaks, trends, languages,
│   │                          # topics, definitions
│   ├── lib/                   # logger, errors, pagination, redact, http
│   └── types/
├── tests/
│   ├── fixtures/{github,leetcode,codeforces,wakatime}/
│   ├── unit/
│   └── integration/
├── docs/{ARCHITECTURE.md, METRICS.md}
├── scripts/
├── .github/workflows/ci.yml
├── Dockerfile  docker-compose.yml  .env.example
└── tsconfig.json  package.json  README.md
```

---

## 8. Resolved decisions and remaining inputs

Settled on 2026-12-08:

- **R1 — Timezone: `Asia/Kolkata`.** Every `local_date`, streak, heatmap bucket
  and "today" is an IST day (D7). This is the schema default on
  `profiles.timezone` and the `APP_TIMEZONE` default. Changing it later requires
  the projection rebuild, which ships in Phase 5.
- **R2 — Private GitHub activity: synced, private-gated.** The token needs
  `read:user` + `repo`. Private repository *counts and metadata* are stored so
  the totals are honest, but names, titles and URLs from private repos are never
  served on public endpoints — enforced by the indexed `is_private` column and a
  shared serializer (D11), not by per-handler discipline. Phase 6's security
  review includes an explicit test that a public endpoint cannot leak a private
  repository name.
- **R3 — WakaTime: free plan.** Long historical ranges are restricted (F10), so
  deep backfill is not attempted as a correctness requirement. Phase 4 requests
  what is available, records what actually came back in the sync job row, and
  accrues full history forward from first sync. This is exactly why coding
  summaries are stored locally rather than proxied — the local store outlives
  the plan's retention window.

Still needed, and only when the phase that uses them arrives:

- **I1 — Account handles** for GitHub / LeetCode / Codeforces, and a WakaTime API
  key. Config-driven via `.env`; required to run a real sync in Phase 3/4, not
  before.
- **I2 — Backfill start date.** *Default:* GitHub account creation date, walked
  in 1-year windows (F1). Override with `SYNC_BACKFILL_START_DATE`.

---

## 9. Implementation plan

| Phase | Deliverable | Exit criteria |
|---|---|---|
| **1** *(this doc)* | Architecture, folder structure, schema | Schema validates; design approved |
| **2** | Bun/Hono init, pinned deps, `prisma.config.ts`, initial migration + raw SQL, env validation, API-key auth, `/health`, `/me`, Swagger, logging, error handling | `bun test` green, typecheck clean, migration applies to a real Postgres, `/health` reports DB status |
| **3** | GitHub adapter (REST + GraphQL), sync engine, scheduler, locking, backoff, backfill + incremental | Re-syncing a window creates zero duplicate rows; GitHub endpoints serve real data; contributions ≠ commits verified by test |
| **4** | Codeforces, WakaTime, LeetCode adapters (in that order — most to least stable) | Each provider's `normalize()` tested from fixtures; one failing provider leaves others `SUCCESS` |
| **5** | Projections (`activity_events`, `daily_activity`), analytics engine, snapshots, reports | Hand-computed streak/aggregate fixtures pass; rebuild is idempotent |
| **6** | Dockerfile, compose, CI, security review, README, examples | `docker compose up` works from clean clone; CI green on Linux |

Phase 4 deliberately sequences Codeforces first: it is the only fully
documented, stable, auth-free API (F4), which makes it the best shakedown for
the adapter contract before taking on LeetCode's unofficial endpoint.
