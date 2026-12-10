# MeAPI — Architecture

Status: **Phases 1–3.1 and the Codeforces half of Phase 4 implemented.**
GitHub and Codeforces both synchronise live data on one shared engine. LeetCode
and WakaTime are pending; the API reports unconfigured providers honestly
rather than returning zeros.

Section 10 records the Phase 2 requirement review (D16–D19), section 11 the
Phase 3 GitHub findings (F15–F20, D20–D23), and section 12 Codeforces
(F21–F24, D24–D26).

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
| F5 | Codeforces exposes **no global problem id** — a problem is identified by `contestId` + `index`. Verified that `user.status` submissions can carry an **empty `tags` array** on a recent contest. | Problem identity is `"<contestId>-<index>"` (D24). **Superseded in part by F22:** the original wording implied difficulty is available *only* from `problemset.problems`, which measurement disproved — `user.status` carried a rating on 207 of 212 real submissions. The enrichment pass is a gap-filler, not the sole source. |
| F6 | LeetCode has **no official, documented public API**. The unofficial `https://leetcode.com/graphql` endpoint answered `matchedUser.submitStatsGlobal`, `languageProblemCount`, `tagProblemCounts`, `userCalendar`, `recentAcSubmissionList` and `userContestRanking` without auth. | Entire LeetCode integration sits behind an adapter with a capability map. It is the one provider expected to break. |
| F7 | LeetCode returns **`null`** for `userContestRanking` when the user never entered a contest — not zeros. | Adapters propagate "unavailable" as `null`, never as `0`. The API reports absent data as absent. |
| F8 | LeetCode's `submitStatsGlobal.acSubmissionNum` has both `count` (unique problems accepted) and `submissions` (accepted submission count). | These are different metrics and are surfaced under different names (see METRICS.md). |
| F9 | `recentAcSubmissionList` only returns a short recent window — there is no full submission history endpoint. | LeetCode submission history **cannot be backfilled**. It accumulates forward from first sync. Documented as a known limitation, not hidden. |
| F10 | WakaTime: auth is `Authorization: Basic <base64(api_key)>`; rate limit ~10 req/s over any 5-min window. `all_time_since_today` is explicitly "available even for Free accounts", while long ranges are restricted on the free plan. | Daily `summaries` are synced incrementally and stored forever locally, which is how we escape the free-plan history window. |
| F11 | Prisma 7 **removed `url` from the `datasource` block** (error P1012). It requires `prisma.config.ts` plus a driver adapter. | See D14. |
| F12 | npm's `prisma@latest` currently resolves to **`8.0.0-rc.41`**, a release candidate. Newest stable is `7.10.1`. | All Prisma packages are pinned exactly. Never `latest`. |
| F13 | Prisma 7 generates a **pure-TypeScript client with no Rust query engine binary**. Verified it generates and loads under Bun 1.3.14 with typed model accessors. | Chosen deliberately: smaller image, no native-binary friction on Bun. |
| F14 | `bunx --bun prisma ...` silently swallowed both stdout and the exit code on this machine — a deliberately broken schema still exited 0. The `--bun` flag (forcing Bun's runtime) is the cause: scripts written as `npx --no-install prisma`, which `bun run` rewrites to `bun x`, do propagate errors — re-verified in Phase 2 by appending an invalid model and confirming `bun run db:generate` exits 1. | Prisma commands are written as `npx --no-install prisma` and must never carry `--bun`. This matters most in CI, where a silent exit 0 would make migrations look green while failing. |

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
PostgreSQL  ──────────────► Projection (activity_events, daily_metrics)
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

The implemented contract is `src/providers/types.ts`. Note that the
`Capability` union proposed in Phase 1 became an open `string` in Phase 2 (D17),
and that nothing in the core types names a commit or a repository (D17,
requirement 6):

```ts
// src/providers/types.ts  (as implemented)
export type Capability = string; // open vocabulary; see D17

export interface SyncContext {
  readonly mode: 'FULL_BACKFILL' | 'INCREMENTAL';
  /** Opaque watermark this adapter wrote last run. */
  readonly cursor: string | null;
  readonly window: { readonly start: Date; readonly end: Date };
  readonly timeZone: string;
  readonly logger: StepLogger;
  readonly signal: AbortSignal;
}

/** Domain-neutral: quantity + unit carries a commit, a run or a transaction. */
export interface NormalizedEvent {
  readonly domain: string;
  readonly type: string;
  readonly externalRef: string;
  readonly occurredAt: Date;
  readonly localDate: LocalDate;
  readonly quantity: number;
  readonly unit: string;
  readonly isPrivate: boolean;
  readonly providerMetadata?: Record<string, unknown>;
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
`activity_events` and `daily_metrics` are **derived projections**, rebuildable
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

**D9 — No "ALL providers" sentinel row in `daily_metrics`.** Totals are summed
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
│   │   ├── middleware/        # observability, auth, rate-limit, error
│   │   ├── routes/            # health, me, integrations (+ provider routes
│   │   │                      # from Phase 3: github, leetcode, codeforces,
│   │   │                      # coding, activity, analytics)
│   │   ├── schemas/           # Zod request/response + OpenAPI
│   │   ├── serializers/       # public.ts - explicit field allowlists (D11/req 7)
│   │   └── meta.ts            # the {data, meta} envelope builder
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
| **1** ✅ | Architecture, folder structure, schema | Schema validates; design approved |
| **2** ✅ | Bun/Hono init, pinned deps, `prisma.config.ts`, initial migration + raw SQL, env validation, API-key auth, `/health`, `/me`, `/integrations`, Swagger, logging, error handling | 160 tests green, typecheck clean, migration applied and verified against real Postgres |
| **3** | GitHub adapter (REST + GraphQL), sync engine, scheduler, locking, backoff, backfill + incremental | Re-syncing a window creates zero duplicate rows; GitHub endpoints serve real data; contributions ≠ commits verified by test |
| **4** | Codeforces, WakaTime, LeetCode adapters (in that order — most to least stable) | Each provider's `normalize()` tested from fixtures; one failing provider leaves others `SUCCESS` |
| **5** | Projections (`activity_events`, `daily_metrics`), analytics engine, snapshots, reports | Hand-computed streak/aggregate fixtures pass; rebuild is idempotent |
| **6** | Dockerfile, compose, CI, security review, README, examples | `docker compose up` works from clean clone; CI green on Linux |

Phase 4 deliberately sequences Codeforces first: it is the only fully
documented, stable, auth-free API (F4), which makes it the best shakedown for
the adapter contract before taking on LeetCode's unofficial endpoint.

---

## 10. Phase 2 requirement review

The ten additional requirements, each checked against the Phase 1 design. Four
needed schema changes; those were applied **before** the initial migration, so
there is no migration debt.

| # | Requirement | Verdict |
|---|---|---|
| 1 | UTC canonical, IST projections | **Already satisfied** (D7). `timestamptz` everywhere + precomputed `local_date`. Verified in the migration: 40 `timestamptz` columns, 13 `date`, zero naive `timestamp`. |
| 2 | Export-ready, no vendor lock-in | **Already satisfied.** Plain PostgreSQL, no proprietary service, no managed-platform coupling. `pg_dump` is a complete export today. Prisma is a client, not a storage format, and the raw-SQL analytics path means it can be dropped without a data migration. |
| 3 | Sanitised JSONB provider metadata | **Schema change** - see D18. |
| 4 | Distinguish zero / missing / partial / unavailable | **Schema change** - see D16 and D19. |
| 5 | Track earliest/latest synced dates and gaps | **Schema change** - see D19. |
| 6 | General-purpose, not developer-specific | **Schema change** - see D16 and D17. |
| 7 | Public endpoints use field allowlists | **Already satisfied in principle** (D11), now implemented as `src/http/serializers/public.ts`. Strengthened beyond the requirement: see the note below. |
| 8 | Tests for the five named areas | Implemented; 160 tests. |
| 9 | Verified versions, exact pins, lockfile, real migration verification | Implemented; `bun run db:verify`. Two toolchain traps found - see F12/F14. |
| 10 | No Redis/queues/microservices | Honoured. The only infrastructure is PostgreSQL. Rate limiting is an in-process Map; the scheduler will be an in-process timer. |

### New decisions

**D16 - `daily_metrics` is narrow (key-value), not wide (one column per
metric).** The Phase 1 design had `daily_activity` with `commit_count`,
`problems_solved_count`, `coding_seconds` and so on. That table is
domain-locked: adding Spotify means `ALTER TABLE` per metric, forever. It is now
`(provider, date, metric_key, value, unit)`, where `metric_key` is the same
string documented in METRICS.md. Adding a new data source needs **no migration**.
*Cost, stated plainly:* no compile-time column names, and "top N metrics for a
day" becomes a pivot rather than a row read. Keys are validated against a
code-side registry instead of by the database.

Also: **a missing row means "no data", never zero.** Rows are written only for
days with activity, and the API resolves absence against `provider_coverage`
before answering - which is what makes requirement 4 enforceable rather than
aspirational.

**D17 - open vocabularies where the domain will grow, enums where it will not.**
`ActivityEvent.type` and `ProviderCoverage.capability` are `String`, validated by
a registry in code: types and capabilities proliferate per domain
(`track_played`, `workout`, `transaction`) and should never need a migration.
`ActivityDomain` stays an enum because it is a small closed taxonomy, and
`Provider` stays an enum because adding a provider means shipping adapter code
anyway - an enum value in the same migration costs nothing and buys type safety
on the column most queries filter by.

This is the shape of the whole answer to requirement 6: **a domain-independent
core with a domain-specific periphery.** `activity_events`, `daily_metrics`,
`metric_snapshots`, `integrations`, `provider_coverage` and the sync tables know
nothing about commits. `github_*`, `problems`, `contests` and `coding_*` are
deliberately domain-specific and are where fidelity lives. `src/providers/types.ts`
contains no reference to commits or repositories; `quantity` + `unit` carries a
commit (1 count), a coding session (5400 seconds), a run (7.2 km) or a
transaction (420 INR) through the same pipeline.

**D18 - sanitised JSONB, never raw responses.** `provider_metadata` columns on
`github_repositories`, `problem_submissions`, `contest_participations`,
`coding_day_summaries` and `activity_events`. Everything written there passes
through `sanitizeMetadata()`, which **drops** secret-looking keys rather than
masking them (a mask still records that a credential existed, and its shape),
masks credential-shaped substrings in surviving strings, and caps depth, array
length, string length and total size at 8 KiB. The cap is the point: "keep the
raw payload" is how a database quietly becomes a credential store and a disk
problem. Callers receive the list of dropped keys so the sync log can record
that sanitisation happened instead of discarding data silently.

**D19 - explicit coverage tracking.** `provider_coverage` (per provider per
capability: earliest/latest synced date, whether backfill completed, and *why*
history stops where it does) plus `coverage_gaps` (unresolved holes with a
reason from `CoverageGapReason`). This is what lets a response say "WakaTime
only has 14 days because you are on the free plan" instead of showing a flat
line that looks like inactivity. `src/lib/completeness.ts` resolves a requested
range against coverage and gaps into one of `OK`, `NO_ACTIVITY`, `NO_DATA`,
`PARTIAL`, `NEVER_SYNCED`, `NOT_CONFIGURED`, `PROVIDER_UNAVAILABLE`, and
`asNumberOrNull()` is the enforcement point: aggregation code must pass a status
through it to get a number out, so it cannot emit a zero for an unknown range by
accident. Both `CHECK` constraints guarding date ordering are in the migration.

### Requirement 7, strengthened

The requirement asked for field allowlists rather than record filtering. The
implementation does **both**, because each catches a different leak:

- Record filtering alone publishes every column of a public row - including
  columns a future migration adds.
- Field allowlisting alone publishes a private row's allowlisted fields.

So `toPublicRepositories()` drops `isPrivate` rows *and* picks fields
explicitly. One deliberate extra: `title`, `description` and `url` are **not**
in the public activity allowlist at all. For a commit those are the message and
a link to it, which is exactly the leak requirement 7 names. Private activity
can still be *counted*; it is never *described*. The unit tests feed these
functions objects seeded with undeclared sensitive keys and assert they are
absent from the output.

### Known trade-offs carried forward

- **Rate limiting is per-process and per-IP.** It runs *before* authentication
  deliberately: if it ran after, an attacker guessing API keys would be rejected
  by auth without consuming quota, leaving key-guessing unthrottled. The cost is
  that it keys on IP rather than key id, and that counters reset on restart.
  Both are correct for a single-user single-instance service; horizontal scaling
  would require a shared store.
- **`APP_TIMEZONE` is baked into stored `local_date` values.** Changing it needs
  the projection rebuild (Phase 5), not just an env edit.
- **`daily_metrics` and `metric_snapshots` look similar but differ in
  lifecycle.** The first is derived and is wiped and rebuilt by the projection
  job; the second is captured and irreplaceable. The rebuild job must never
  truncate `metric_snapshots`.

---

## 11. Phase 3: GitHub integration and the sync engine

### Newly verified external API facts

| # | Finding | Consequence |
|---|---------|-------------|
| F15 | `contributionCalendar.weeks[].contributionDays[]` carries **only** `contributionCount` per day. The `total*Contributions` fields (commits, issues, PRs, reviews, restricted) are for the **whole queried window**, not per day. | The per-type columns on `github_contribution_days` are NULLABLE and stay NULL. Spreading a window total across its days would invent a distribution. Window totals are stored as `metric_snapshots` at YEAR granularity instead. |
| F16 | REST `GET /repos/{owner}/{repo}/commits` lists **only the default branch** unless `sha` is passed. Verified in the official docs. | Commit coverage is default-branch-only by default, and `provider_coverage.history_limit_reason` says so. The `(repository_id, sha)` unique constraint means walking extra branches later is safe - a commit reachable from two branches deduplicates itself. |
| F17 | GitHub's search API caps results at **1,000 per query**. | Pull requests and issues are fetched in yearly slices by `created:`, and a slice that reports `issueCount >= 1000` logs a warning so the truncation is visible rather than silent. |
| F18 | GraphQL answers with **HTTP 200 even for errors**, carrying an `errors` array. | The client inspects `errors` explicitly. A transport-only check would record failures as success. `RATE_LIMITED` retries; `FORBIDDEN`/`NOT_FOUND` do not; anything unrecognised is `SCHEMA_DRIFT` and is terminal, because a query that no longer matches the schema cannot be fixed by retrying. |
| F19 | Fine-grained PAT permissions, verified against GitHub's permissions reference: **Metadata: read** (`/user/repos`, languages), **Contents: read** (commits), **Pull requests: read**, **Issues: read**. | `.env.example` documents exactly this set. No write permission is ever needed. |
| F20 | Confirmed live on the owner's account: the token can see **14 private repositories**, yet `commitContributionsByRepository` returned only public ones, while `restrictedContributionsCount` was **44**. | The "restricted" aggregate is governed by the account's *profile privacy setting*, not by token scope. So GitHub's own calendar reports private work only as an opaque number, while our direct per-repository commit walk can itemise it. These two views legitimately disagree, and both are stored. |

### Three different numbers, never conflated

This is an explicit Phase 3 requirement, and the three are kept structurally apart:

1. **`github_commits` rows** - commit objects we fetched and can list, attributed to
   this user by GitHub via `?author=<login>`.
2. **Contribution calendar** - GitHub's own per-day count, including issues, PRs,
   reviews and private activity it will not itemise.
3. **Push events** - **not collected.** GitHub's Events API retains roughly 90
   days and 300 events and is documented as unsuitable for data integrity.
   Storing it would create a metric that can never be backfilled or trusted, so
   the honest choice is to omit it and say so rather than to half-collect it.

`activity_events` is projected **only** from commits, PRs and issues - never from
the calendar, which would double-count the same work.

### Commit attribution, stated

A commit is "mine" when GitHub resolves its author to my account; we rely on
GitHub's own resolution by passing `?author=<login>`. The consequences are
documented rather than hidden:

- `author` is not `committer`. A rebased or merged-by-someone-else commit keeps
  my author identity and another committer. We attribute by author.
- Commits authored with an email not linked to my account are invisible to this
  filter. They exist, but GitHub does not attribute them to me and neither do
  we - inventing attribution would be worse than under-reporting.
- A commit's activity date is its **author date** (falling back to the committer
  date). A rebase rewrites the committer date but preserves the author date, so
  the author date is the stabler answer to "when did I do this". That date is
  then bucketed into an **IST** local day, which can differ from the day
  GitHub's own calendar assigns it.

### New decisions

**D20 - per-capability cursors.** Phase 2 had one `cursor` on `integrations`,
which cannot work once a provider syncs several capabilities at different rates:
commits advance on every push, the contribution calendar once a day. The
watermark moved to `provider_coverage`, which is already unique on
`(provider, capability)`, as `cursor` + `cursor_updated_at`. The provider
contract split correspondingly: `DataProvider` now exposes `syncs: CapabilitySync[]`
rather than carrying fetch/normalize/persist itself.

**D21 - rows, activity projection and cursor commit in ONE transaction.** This is
the property the whole engine exists to protect. Per batch, the adapter's rows,
the domain-neutral `activity_events` projection, and the cursor/coverage update
are written in a single transaction. So either a batch landed and the cursor
moved, or neither did. There is no interleaving in which a crash loses history:
re-running re-reads from the last committed batch, doing idempotent work rather
than skipping data. The integration test "a failing capability does not advance
its cursor" pins this down.

**D22 - a credential failure fails the whole provider.** A 401/403 is global to a
provider, not local to a capability. Without this rule a bad token reports
`PARTIAL_SUCCESS`, because capabilities with nothing to do (no repositories
synced yet, so no commits to list) succeed vacuously - and an operator reads
`PARTIAL_SUCCESS` as "mostly fine". Found by a test that expected `FAILED`.

**D23 - stored data outlives the provider.** Completeness is resolved from
*coverage* (what we hold), not from whether credentials are currently present.
When a token is revoked or GitHub is down, previously synced rows are still
valid facts and are still served; the configuration problem surfaces as
`freshness.status = DEGRADED`. Treating "not configured" as "no data" would
discard real history, which is the mirror image of inventing zeros. Also found
by a test.

### Overlap prevention, two layers

- A Postgres **session advisory lock** (`pg_try_advisory_xact_lock`) is the real
  mutex. It is an *xact* lock, so commit, rollback or process death releases it -
  a SIGKILL cannot leave a permanent lock behind.
- The partial unique index on `sync_jobs (provider) WHERE status = 'RUNNING'` is
  the durable, queryable record for `GET /sync/status`.

Because we hold the lock, any `RUNNING` row we find must belong to a dead
process, so the engine reconciles it to `FAILED` with `errorKind = ABANDONED`.
Without that, one crash would block every future run for that provider via the
index.

### Known limitations, recorded rather than hidden

- **Default branch only** for commits (F16).
- **Search truncation** at 1,000 results per yearly slice (F17).
- **No per-day contribution type breakdown** (F15).
- **Push events not collected** by choice.
- **Private contributions** appear as an opaque `restrictedContributionsCount`
  in GitHub's calendar even when the token can read the repositories (F20).
- **Commits not attributed to the account** by GitHub are not collected.
- **`sync_logs` are buffered and flushed at the end of a capability**, so a long
  backfill shows no log rows mid-run. Live progress is visible in the console
  log and in the row counts, not in `sync_logs`.

---

## 12. Phase 4: Codeforces

### Newly verified external API facts

| # | Finding | Consequence |
|---|---------|-------------|
| F21 | Codeforces answers `{"status":"OK","result":...}` or `{"status":"FAILED","comment":"..."}`, and **FAILED arrives with HTTP 200**. There is no error code - only free-text `comment`. | The client inspects the envelope, never just the transport. Comments are classified: "not found" is terminal, "limit exceeded" retries, anything unrecognised stays retryable so a new phrasing cannot permanently fail a sync. |
| F22 | `problem.rating` is **optional, not absent**, on `user.status`. Measured on the owner's account: **207 of 212** submissions carried it. The 2 distinct problems without one were from a `*special` contest, which Codeforces does not rate. | `problem_metadata` is a gap-filler and confirmation pass, not the only source of difficulty. An earlier draft of this adapter claimed `user.status` "never" carries a rating - that was generalised from a single probe on another account and was wrong. |
| F23 | Documented limit: no more than one request every two seconds, and an exceeded limit returns a FAILED envelope with **no Retry-After**. | Requests are spaced 2.1s apart proactively. There is no header to back off from, so guessing is the only option and spacing beats being refused. |
| F24 | `problemset.problems` returns the entire archive - **11,565 problems** on the live call - in one multi-megabyte response, with no filter parameters. | Cached: the capability cursor stores the fetch instant and an INCREMENTAL run skips the download while the copy is younger than `problemsetCacheTtlDays` (7 by default). A FULL_BACKFILL always refetches, which is the documented way to force a refresh. |

### Live synchronisation result

Full backfill of handle `shashwathnayak658`, **10.2 seconds**, every figure
matching the live API exactly:

| | Stored | Live API |
|---|---|---|
| Total submissions | 212 | 212 |
| Accepted submissions | 122 | 122 |
| **Unique problems solved** | **118** | **118** |
| Unique problems attempted | 129 | 129 |
| Contests | 14 | 14 |
| Current rating | 853 | 853 |
| Max rating | 982 | 982 |

The 118-versus-122 difference is the point of keeping them apart: four problems
were solved more than once. Unsuccessful submissions are retained in full (80
WRONG_ANSWER, 8 TIME_LIMIT_EXCEEDED, 2 RUNTIME_ERROR) for later analytics, with
both the normalised enum and Codeforces' raw verdict string.

Coverage spans the **whole accessible history** - submissions from 2026-01-19,
contests from 2026-01-25 - and is deliberately not bounded by
`SYNC_BACKFILL_START_DATE`, which applies to GitHub's windowed calendar queries
rather than to an API that serves a complete list in one call.

### Codeforces-specific decisions

**D24 - problem identity is `"<contestId>-<index>"`.** Codeforces publishes no
global problem id. Gym and archive problems can have no `contestId` at all;
those become `"problemset-<index>"` so they still deduplicate instead of
colliding on a bare index like `"A"`.

**D25 - unrated means null, never zero.** Two of the owner's 129 problems have
no difficulty, and both stay NULL in the database and in
`/codeforces/stats.byDifficulty`. Writing 0 would assert a difficulty of zero,
which is a different claim from "Codeforces has not rated this".
The same rule applies to an unrated *user*: no `rating` field means null.

**D26 - `problem_metadata` never overwrites a known rating with null.** The
enrichment pass only writes a rating it actually has, so a problem rated by
`user.status` is not blanked by a problemset entry that happens to lack one.

---

## 13. Phase 4: LeetCode

### Newly verified external API facts

Verified against `https://leetcode.com/graphql` on 2026-12-10, using the
owner's public profile and **no session cookie** (`LEETCODE_SESSION` is
accepted by the config schema and redacted from logs, but no code path reads
it).

| # | Finding | Consequence |
|---|---------|-------------|
| F25 | `recentAcSubmissionList` is **hard-capped at 20 entries** regardless of the `limit` argument, exposes **only accepted** submissions, and offers no cursor, offset or date filter. | It is an observation WINDOW, not a history. The capability declares `coversRequestedWindow: false`, carries a permanent `RECENT_ONLY_NO_BACKFILL` limitation, and the API labels the resulting rows `locallyObserved` - never as a solved count. |
| F26 | `submitStatsGlobal.acSubmissionNum[].count` is unique PROBLEMS while `.submissions` is accepted SUBMISSIONS, and the acceptance-rate denominator lives in a **separate block**, `submitStats.totalSubmissionNum`. Live: 229 problems, 409 accepted submissions, 631 total submissions. | Three distinct numbers that are easy to conflate. `lifetimeAcceptanceRate()` returns null without the `totalSubmissionNum` denominator rather than dividing accepted by accepted, which is always 1. |
| F27 | `userContestRanking` is **null** for an account that never entered a contest, and `userContestRankingHistory` lists contests with `attended: false` that the user did not enter. | Rating and ranking stay null for a non-participant (never 0), and only `attended` entries become participation rows. The owner's "Weekly Contest 498" with 0/4 solved IS a participation - attended but unsuccessful is not the same as absent. |
| F28 | Contest ratings are **floats** (1448.625, 1486.357), unlike Codeforces' integers. | `contest_participations.newRating` is an Int shared with Codeforces, so the exact value is preserved in `providerMetadata.ratingExact` and served from there. Rounding a rating *progression* loses real movement, and a final history point of 1435 would not even agree with a current rating of 1435.121. |
| F29 | The GraphQL endpoint **rejects a request with no `Referer` header**, and answers errors with **HTTP 200** plus an `errors` array. The schema is undocumented and unversioned. | The site's own `Referer` is sent - not a credential, and not a bypass of anything. The envelope is always inspected, and every payload is parsed by a Zod contract schema so a changed field surfaces as `SCHEMA_DRIFT` (terminal, not retried) rather than a silently wrong number. |

### Live synchronisation result

Full backfill of `ShashwathNayak06`, **27.3 seconds** (19 of those spent on
one-problem-at-a-time metadata enrichment; LeetCode has no bulk problem
endpoint). Every lifetime figure matches the live profile exactly:

| | Stored | Live API |
|---|---|---|
| **Unique problems solved (lifetime)** | **229** | **229** |
| Easy / Medium / Hard | 112 / 106 / 11 | 112 / 106 / 11 |
| Accepted submissions (lifetime) | 409 | 409 |
| Total submissions (lifetime) | 631 | 631 |
| Problems attempted (lifetime) | 251 | 251 |
| Acceptance rate | 0.6482 | 409/631 |
| Global ranking | 756,919 | 756,919 |
| Contest rating | 1435.121 | 1435.121 |
| Contests attended | 5 | 5 |
| Topic tags | 34 | 34 |
| *Locally observed* submissions | *20* | *window cap* |

The last row is the one that must never be read as the first: **20 observed
submissions against 229 lifetime solved**, a factor of eleven. `/leetcode/stats`
returns them in separately named blocks, each stating its source, and the
observed block carries a caveat in the payload itself.

A second run took **5.0 seconds**, created nothing, skipped all 20 submissions
and made zero metadata requests; a third left every row count byte-identical.
GitHub (55 repositories, 49 commits) and Codeforces (212 submissions, 118 solved)
were unchanged throughout.

### LeetCode-specific decisions

**D27 - lifetime statistics and locally observed submissions are different
columns, different names, and different endpoints blocks.** Lifetime figures
are provider-reported and stored as dated `metric_snapshots` (LeetCode has no
history endpoint, so a trend can only accrue forward from the first sync).
Observed submissions are rows in `problem_submissions`. The lifetime count is
never derived from the rows, and the row count is never presented as lifetime.

**D28 - problem identity is `(provider, titleSlug)`.** A LeetCode "Two Sum" and
any same-named problem on another judge are distinct rows by construction.
Titles are never used to merge across providers - only the provider-scoped
external id is.

**D29 - a saturated observation window gaps the interval BETWEEN syncs, never
its own dates.** Found by the live run: the first version recorded the window's
own range (2026-10-03..2026-12-09) as a coverage gap, and because a gap
subtracts from coverage, the API then reported the twenty days it *did* hold as
missing. `recordObservationWindowGap()` now distinguishes three cases:

- **first sync** - no prior coverage, so no interval between syncs exists. What
  is unreachable is everything *before* the window, which is permanent and
  unbounded, and is stated as the `RECENT_ONLY_NO_BACKFILL` limitation rather
  than as an unresolvable dated gap;
- **whole days missing** - a gap row for exactly `[lastObserved+1,
  windowEarliest-1]`;
- **date-contiguous turnover** - no calendar day is missing, but a full window
  with nothing familiar in it means entries may have been lost *within* the
  boundary days. Undated and unquantifiable, so it records a
  `SEARCH_WINDOW_SATURATED` limitation, not a gap.

This lives in `src/sync/coverage.ts` because it is domain-neutral: any
"most recent N items" feed has the same failure mode.

**D30 - an identity-critical capability failure fails the whole provider.**
`CapabilitySync.identityCritical` is new core contract. LeetCode's `profile` is
the capability that resolves `LEETCODE_USERNAME` to an account; if it fails, we
do not know *whose* data the run collected, so other capabilities that returned
something cannot be called a success. Same reasoning as D22 for credentials,
one step earlier in the chain. A failure in a non-identity capability (topics,
say) still reports PARTIAL_SUCCESS, because what it did store is genuinely the
owner's.

**D31 - the seed adopts a newly configured provider.** The re-seed rule was
one-way: disable when credentials vanish, never enable. That silently left
LeetCode at `enabled = false` after its username was configured, because the
row had been created before the credential existed, so the scheduler would
never have picked it up. `lastSuccessfulSyncAt === null` separates "not
configured yet" from "deliberately turned off": a provider that has never
synced successfully was never working, so a disabled row is adopted; once it
has synced, the stored preference wins. (Residual: configuring a provider and
disabling it *before* its first successful sync is undone by a re-seed -
recoverable in one request, and better than a provider that silently never
syncs.)
