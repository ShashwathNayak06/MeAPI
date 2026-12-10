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

---

## 14. Phase 4.3: WakaTime

### Newly verified external API facts

Verified against `https://wakatime.com/api/v1` on 2026-12-10.

| # | Finding | Consequence |
|---|---------|-------------|
| F30 | **The plugin API key no longer works for reading.** Since 2026-11-01 WakaTime restricts API keys to editor plugins and answers every read endpoint with HTTP 403 `"API Keys are only for plugins, use your personal oauth token (https://wakatime.com/oauth) instead."` Measured across four encodings (`Basic b64(key)`, `Basic b64(key:)`, `Bearer key`, `?api_key=`) and five endpoints (`/users/current`, `/all_time_since_today`, `/stats/last_7_days`, `/summaries`, `/projects`): **20 of 20 refused**. The published docs at `/developers` still describe Basic-auth API keys, so the documentation is stale relative to the service. | Reads require a **personal OAuth token** (`waka_tok_...`) over `Authorization: Bearer`. `WAKATIME_OAUTH_TOKEN` is the configured credential; `WAKATIME_API_KEY` is accepted by the config schema only so the wrong-credential case can be *named*, and is never sent. |
| F31 | `Bearer <plugin key>` answers **401 "Unauthorized"** with no explanation - the plugin-specific 403 text appears only on the Basic-auth path. | A client that correctly uses Bearer therefore gets the *least* informative error for the *most* likely misconfiguration. So the client refuses a plugin-key-shaped credential **pre-flight**, before any request: the operator is told it is the wrong kind of credential rather than that it is "expired or revoked", and a write credential is never sent to a read endpoint. Verified: 0 requests made. |
| F32 | `summaries` returns one entry per local day with `grand_total.total_seconds` plus five breakdown arrays (`languages`, `projects`, `editors`, `operating_systems`, `categories`), and **each array sums to the grand total independently**. | They are five decompositions of the same seconds, not five contributions to it. The day total is read from `grand_total` and never by summing breakdowns; summing all five would report 5x the real time. Every breakdown response carries `dimensionsAreAdditive: false`. |
| F33 | `range.date` is already aggregated **00:00-23:59 in the account's own timezone**, and `range.timezone` names that zone. | An already-summed day cannot be re-cut into another zone - the per-second detail is gone. So dates are stored verbatim and a mismatch with `APP_TIMEZONE` records a `PROVIDER_TIMEZONE_MISMATCH` limitation instead of being "corrected". Shifting the date would relabel one zone's midnight as another's. |
| F34 | Documented rate guidance is "fewer than 10 requests per second averaged over any 5 minute period", and free accounts have ranges of a year or more **recomputed on first request** (`is_up_to_date: false`). | Requests are spaced 250ms apart. A not-up-to-date lifetime total is recorded as `PROVIDER_STILL_COMPUTING` rather than presented as settled. |

### Live synchronisation result: BLOCKED, and why

**No real WakaTime synchronisation was performed, because the configured
credential cannot read the API.** The key in `.env` is a plugin API key
(`waka_` + UUID, the format WakaTime issues at `/settings/api-key`), and F30
is categorical: every read endpoint refuses it.

What *was* verified live, end to end:

- all four auth encodings against five endpoints, 20/20 refused (F30);
- `Bearer <plugin key>` returns 401, not the explanatory 403 (F31);
- `checkWakaTimeConfig()` detects the case from the environment alone and
  reports the actionable reason, so `bun run sync:now -- --provider wakatime`
  exits `SKIPPED` with the fix in the log line rather than failing obscurely;
- the client refuses the credential pre-flight with **0 requests made**.

Everything that does not depend on the credential is implemented and tested
against a 54-test offline suite built from the documented and verified payload
shapes: the three capabilities, the measured-retention walk, revision
handling, the timezone rule, the five non-additive dimensions, scope-gated
project names, and all eight endpoints.

**To unblock:** create a personal OAuth token at https://wakatime.com/oauth and
set `WAKATIME_OAUTH_TOKEN` in `.env`. The existing `WAKATIME_API_KEY` can stay
exactly where it is - the editor plugins still need it.

### WakaTime-specific decisions

**D32 - the accessible window is MEASURED, never assumed.** Nothing in the
adapter hardcodes a retention period. The backfill walks backwards in chunks
and lets the provider say where the wall is: a 402, or an empty chunk inside a
range `all_time` says has data. The boundary it finds is recorded as a
`PLAN_RESTRICTED` limitation naming the actual date and day count, and the
stretch the account has but the plan will not serve becomes a coverage gap.
A different plan therefore reports a different number with no code change -
which is the property the tests assert, by measuring a 10-day and a 4-day
window from the same code.

**D33 - daily summaries are revisable records, and revisions are visible.**
A summary is upserted; a new value REPLACES the old one rather than adding to
it. The superseded figure is kept in `previous_total_seconds` and
`revision_count` is bumped, so "this number moved" is observable instead of
silent. Breakdown rows for a revised day are deleted and rewritten, because a
language that stopped appearing would otherwise linger and over-sum its
dimension. `is_finalized` is false exactly while the day is still inside the
re-fetch overlap - claiming finality earlier would be a promise the adapter
does not keep.

**D34 - stored days outlive the provider's window.** Requirement 2, and the
reason `/wakatime/stats` computes from this database rather than from WakaTime:
once a day is stored it is never deleted, so coverage keeps growing past the
window the provider still serves. `lifetime` is kept alongside purely to
cross-check against the provider's own total.

**D35 - a zero day is stored; an absent day is unknown.** `total_seconds: 0`
is a measurement and gets a row. No row means no measurement. `/wakatime/daily`
states `absentDatesAreUnknownNotZero: true`, zero days are counted separately
from days with activity, and `/wakatime/stats` returns `null` rather than 0 for
every stored figure when nothing has been synced.

**D36 - project names are the restricted dimension.** Durations are not
sensitive; the names attached to them are, because a project name routinely
identifies a client, an employer or an unreleased product.
`/wakatime/projects` requires `read:wakatime:projects` and `/stats` withholds
project names without it, carrying an explicit `withheldReason` - the same
treatment GitHub private repository metadata gets. Machine names and
dependencies are not collected at all, and neither is the account email.

### Review of two Phase 4.2 decisions

**D37 - contest ratings are DECIMAL(10,3), not Int.** Phase 4.2 kept LeetCode's
fractional ratings in `provider_metadata.ratingExact` because the shared column
was an integer. That made a rating a second-class value: every analytics query
would have had to reach into JSONB, and two copies of one number can drift.
The columns are now `DECIMAL(10,3)`, the migration promotes every stored
`ratingExact` into `new_rating` and then deletes the JSONB copy, so a rating
lives in exactly one place. Verified on real data: LeetCode's
1448.625/1486.357/1456/1478.888/1435.121 are exact, and Codeforces' integers
(`0->377 (377)`, `377->632 (255)`, ...) survived the widening unchanged.
`old_rating` and `rating_change` stay null for LeetCode, which does not report
them - differencing adjacent history entries would be wrong whenever a
non-attended contest sits between two of them.

**D38 - enablement intent is recorded, not inferred.** Phase 4.2 used
`lastSuccessfulSyncAt === null` as a proxy for "never really configured". That
is unreliable in both directions: it also matches a correctly configured
provider whose first sync has not run or has only ever failed, so a deliberate
disable would be silently undone; and it stops matching as soon as a provider
the owner later disables has one successful sync behind it. Two explicit
columns replace the proxy - `configured_at` (first time credentials were seen,
never cleared) and `disabled_by_owner_at` (set only by an explicit decision) -
and `resolveEnablement()` derives a four-way state from them:

| State | Meaning | Response |
|---|---|---|
| `ENABLED` | configured and running | - |
| `DISABLED_BY_OWNER` | a deliberate decision | nothing undoes it, re-seeds included |
| `CONFIGURATION_REMOVED` | was configured, is not now | data already synced stays real and served (D23) |
| `NEVER_CONFIGURED` | no credentials ever seen | nothing is wrong; add them and re-seed |

`/integrations` reports `state`, `stateReason` and `schedulable` alongside the
old boolean. An explicit disable now blocks even a MANUAL sync unless
`--force` is passed, because it records a decision rather than a default.
`bun run integration:disable -- --provider <name>` is how the decision is made
- a script rather than an HTTP endpoint, because the API is read-only by design
and one local administrative action does not justify a write surface.

The same bug had a third instance, found while verifying: the seed treated
`WAKATIME_API_KEY` as configuration, so it reported
`WAKATIME enabled=true configured=true` for a provider whose adapter could not
register. It now checks `WAKATIME_OAUTH_TOKEN`.

---

## 15. Phase 4.4: live WakaTime, the scheduler, and data preservation

### Newly verified external API facts

| # | Finding | Consequence |
|---|---------|-------------|
| F35 | **WakaTime zero-fills any range rather than refusing it.** A request for `2026-01-01..2026-01-07` on an account created `2026-12-08` returned HTTP 200 and **seven days of `total_seconds: 0`** - not a 402, not an empty array. A 90-day request returned 90 zero days. | This is the most dangerous finding in Phase 4, because the failure is silent and looks like data. The backfill is clamped to the account's own first day (`all_time.range.start_date`), so days the account could not have data for are never requested and never stored. Storing them would assert "the owner did no coding on 2026-01-01" when the truth is "no measurement can exist". A `PROVIDER_ZERO_FILLS_HISTORY` limitation is recorded on every sync, and when the floor is unknown zero-second days are dropped rather than stored (D39). |
| F36 | `/users/current` returns **no `plan` or `has_premium_features` field at all** - 50+ fields, neither among them. It does return `timezone`, `created_at`, `last_heartbeat_at`. | The plan cannot be determined from the API, so it stays configuration. The adapter writes those two keys only when the provider actually reports them; writing the nulls would overwrite the configured value with "unknown" on every sync. |
| F37 | `all_time_since_today` flips `is_up_to_date` to **false with `percent_calculated: 0`** after a summaries request, then back to true. Observed within three minutes: probe `true/100`, sync `false/0`, re-probe `true/100` three times. | A summaries request invalidates the account's cached aggregate. The `PROVIDER_STILL_COMPUTING` limitation is therefore **transient**, and limitations needed a way to be withdrawn - see D40. |
| F38 | Day boundaries are exactly the IST seam: for `date: 2026-12-10`, `range.start` is `2026-12-09T18:30:00Z` and `range.end` is `2026-12-10T18:29:59Z`, with `timezone: "Asia/Kolkata"`. | Confirms the alignment this project assumes, and the stored `range_start`/`range_end` prove it per row rather than relying on it. |

### Live WakaTime synchronisation result

Account `Anonymous User`, created **2026-12-08T13:55:18Z**, timezone
**Asia/Kolkata** (matching `APP_TIMEZONE`, so no mismatch limitation).

**The account has never received a heartbeat.** `last_heartbeat_at` is null and
`all_time.total_seconds` is 0, so every stored figure is a genuine zero. That is
a legitimate and useful result - it exercises precisely the distinction
requirement 4 is about:

| | Value |
|---|---|
| Daily summary rows | **3** (2026-12-08, 09, 10) |
| Days with activity | **0** |
| Days with a MEASURED zero | **3** |
| Total coding seconds | 0 (matches `all_time.total_seconds`) |
| Breakdown rows | 0 (nothing to decompose) |
| Activity events | 0 (a zero day projects no event) |
| Language / editor distribution | empty - correctly, not "unknown" |
| Measured accessible window | **3 days**, 2026-12-08..2026-12-10 |
| Coverage | 2026-12-08 → 2026-12-10 |
| Coverage gaps | 0 |
| Full backfill duration | **3.0 s** (first run, `created=3`) |
| Repeat sync duration | 2.2-5.5 s, `created=0`, `skipped=3` |

A 90-day `FULL_BACKFILL` stored **3** rows, not 90. That is the F35 clamp
working: the other 87 days would have arrived as zero-filled and been stored as
fabricated measurements.

Idempotency: three consecutive syncs left row counts, revision counts and
breakdown counts byte-identical.

**What could NOT be verified live:** the revision path (D33) and the breakdown
dimensions. Both need actual coding activity, and this account has none. They
are covered by the offline suite - `a revised day REPLACES its value and records
the revision`, `a revised day's breakdowns are replaced, not accumulated`, and
`each breakdown endpoint decomposes the same total` - but they have not been
exercised against the live API, and that is remaining debt rather than a
verified result.

### New decisions

**D39 - a zero is only a measurement if it can be attributed.** The floor from
F35 is load-bearing, so its absence must be safe rather than silently
destructive. When the account's first-data date is unknown, the adapter drops
zero-second days instead of storing them: a missing row reads as "unknown",
while a stored 0 reads as "measured no activity". Carried from `fetch` to
`normalize` on `RawBatch.meta`, so the rule stays pure and testable.

**D40 - a transient limitation must be withdrawable.** Most limitations are
permanent properties of a provider; LeetCode's 20-entry cap will not change
because we synced again. F37 produced the first transient one, and
`recordLimitation` could only ever add. `clearLimitation()` removes a code in
SQL (same concurrency reasoning as recording one), and the WakaTime `all_time`
capability withdraws `PROVIDER_STILL_COMPUTING` once `is_up_to_date` is true.
Without it, a caveat saying "this figure is provisional" would have outlived the
figure settling - a statement that is simply false.

**D41 - per-provider sync intervals, in the environment.** Each is independent
because the providers have different cadences and different costs:

| Provider | Interval | Why |
|---|---|---|
| GitHub | 60 min | ~60-80 requests per sync against a 5000/hour budget. |
| Codeforces | 120 min | Documented 1 request / 2 s; a sync is a handful of calls, and the multi-megabyte problemset is cached 7 days so routine syncs never fetch it. |
| LeetCode | **30 min** | Not a freshness preference - a **data-loss boundary**. `recentAcSubmissionList` serves at most 20 accepted submissions with no cursor, so solving more than 20 between two syncs loses the overflow permanently. The previous 720 minutes needed under two solves an hour to start dropping records. |
| WakaTime | 60 min | ~3-5 requests per sync against "fewer than 10 requests per second over any 5 minute period", and the 7-day overlap re-read means an hourly miss loses nothing. |

`SYNC_SCHEDULER_TICK_MINUTES` (default 5) bounds how precisely an interval is
honoured; it is not itself an interval. The seed writes the interval on every
run, because it is configuration - leaving it out of the update branch would let
the documented default and the stored value drift apart while the scheduler
quietly used the old one.

### Scheduler verification

Verified twice: 23 offline tests for the decision logic, and one **live tick
against the real registry and the real providers**.

| Behaviour | Result |
|---|---|
| Scheduled sync actually executes | GitHub, Codeforces and LeetCode dispatched and ran (`SUCCESS`, 49.8 s wall); WakaTime correctly `NOT_DUE` 10 minutes into a 60-minute interval |
| Interval boundary | fires at exactly the interval, not at interval-1 |
| First run is a backfill, later runs incremental | verified both offline and live (all three live runs `INCREMENTAL`) |
| Disabled providers not synchronised | `DISABLED_BY_OWNER` skipped with no job row and no fetch |
| One failure does not stop the others | a failing provider is `FAILED` while its siblings are `SUCCESS` in the same tick |
| Manual vs scheduled overlap | a tick during a manual run skips `ALREADY_RUNNING`; live tick 2 skipped all three in-flight providers |
| Two runners (two processes) | the second is refused by the Postgres advisory lock and reports `SKIPPED` |
| Restart does not corrupt state | an orphaned `RUNNING` row is reconciled to `FAILED`/`ABANDONED` with its earned counters intact; the committed cursor survives |
| Graceful shutdown | aborts in-flight runs, waits, leaves **0** `RUNNING` rows; refuses new dispatches |
| Backoff | a failing provider is skipped `IN_BACKOFF` instead of accumulating one job row per tick |

Three real defects were found while writing those tests:

1. **The engine violated its own cursor contract.** `CapabilitySync.nextCursor`
   documents "null to leave it unchanged", but the engine always wrote the
   returned value - so null *erased* a stored watermark. No current capability
   returns null after having set one, so nothing was lost in practice, but a
   future capability that conditionally returned null would have silently reset
   its position. Now only a non-null cursor is written.
2. **A tick was not isolated per provider.** One database error reading one
   integration row would throw out of the loop and skip every provider after it
   in the list - one provider's transient problem becoming a total scheduling
   outage. Each provider now has its own `try`/`catch`.
3. **The tick reasoned about enablement differently from everything else.** It
   checked `integration.enabled` directly, so a provider the owner disabled
   could in principle be revived by a code path that did not know about
   `disabled_by_owner_at`. It now calls the same `resolveEnablement()` as
   `/integrations` and the CLI.

A fourth was in the test harness rather than the code, and is worth recording
because it looks exactly like a bug: the backoff uses **full jitter**
(`random() * capped`), so a harness passing `random: () => 0` collapses every
delay to zero and makes the scheduler's backoff check appear broken.

### Two further defects found by live verification

**The seed destroyed adapter-written state.** `integrations.settings` holds two
different things - static configuration from the seed, and facts the adapters
write during a sync - and the seed's update branch replaced the whole JSON
object. That deleted `accountEarliestDate`, which is the F35 floor. A
`db:seed` therefore armed the exact failure F35 describes: the next backfill
would have walked back 90 days and stored 90 fabricated zeros. The seed now
merges, with seed keys winning on conflict.

**The WakaTime adapter did the same thing.** Its `profile` persist also replaced
`settings` wholesale. That only kept working because `all_time` happens to run
after `profile` in the same sync and rewrote the key. It now merges too, which
removes the dependency on capability ordering entirely. D39 exists so that even
if both merges regress, the consequence is missing rows rather than invented
ones.

### Zero recorded coverage gaps does NOT mean complete history

Stated as data, not only prose: every `/integrations` entry carries
`gapsProveCompleteness: false`.

A coverage gap is recorded where something was **detected** as missing, and
detection depends on the provider admitting it. Each of the four fails to admit
it in a different way:

| Provider | Why an empty gap list proves nothing |
|---|---|
| WakaTime | Answers HTTP 200 with zero-filled days for dates before the account existed (F35). Nothing to detect. |
| LeetCode | Never serves more than 20 recent accepted submissions, and no rejected ones. Anything older at first sync was never visible. |
| GitHub | Aggregates private activity into a count without itemising it (`PRIVATE_ACTIVITY_NOT_ITEMISED`), and commits are read from the default branch only. |
| Codeforces | Serves full history, but `problemset.problems` is cached, so problem metadata can lag. |

The fields that actually answer "what is held" are
`freshness.coverage.earliestSyncedDate`, `backfillCompleted`, and
`freshness.coverage.limitations`. The last of those was being **dropped
entirely** by `/integrations` until this phase - the one endpoint an operator
reads to find out what the data does not cover was omitting the machine-readable
reasons and leaving an empty gap list as the only thing to look at. Limitations
are now aggregated across capabilities and deduplicated by code.

### Live cross-provider verification

Every comparable metric checked against the live API on 2026-12-10:

| Provider | Metrics compared | Result |
|---|---|---|
| GitHub | repositories, 90-day calendar total | **match** (55 = 55, 85 = 85) |
| Codeforces | total/accepted submissions, unique solved, contests, current/max rating | **6/6 match** |
| LeetCode | lifetime solved, accepted and total submissions, global ranking, contest rating, contests attended | **6/6 match** |
| WakaTime | all-time seconds, day rows, per-day seconds, timezone, earliest date | **8/8 match** |

Two apparent mismatches were defects in the verification query, not the data,
and both are worth recording because they are easy traps:

- **Repositories 55 vs 40.** The adapter queries
  `affiliations: [OWNER, COLLABORATOR, ORGANIZATION_MEMBER]` deliberately,
  because a user's contributions are not confined to repositories they own
  (a Phase 3 requirement). Comparing against owner-only returns 40. With
  matching affiliations: 55 = 55.
- **Calendar total 7 vs 85.** `github.contributions.calendar_total` is
  snapshotted per day, so reading the newest row returns *today's* 7
  contributions, not the window total. Summing the 92 stored contribution-day
  rows gives 85, which is what the live calendar reports for the same window.

### Cross-provider privacy boundaries

| Check | Result |
|---|---|
| A `read:github` key against the other three providers' endpoints | 403, 403, 403 |
| A `read:wakatime` key against the other three | 403, 403, 403 |
| 14 private repository names across 8 endpoints with `read:github` but not `read:github:private` | **0 occurrences** |
| The same 14 names unauthenticated | **0 occurrences** |
| `/wakatime/projects` without `read:wakatime:projects` | 403 |
| `/wakatime/stats` without it | project names withheld, `projectsWithheldReason` set, durations still served |
| WakaTime account email (served by the API) | never stored |

### Fractional rating serialisation

From the one shared `DECIMAL(10,3)` column, as real JSON numbers - not strings,
not Prisma `Decimal` wrapper objects:

```
/leetcode/contests     1448.625  1486.357  1456  1478.888  1435.121
/codeforces/rating-history   377 -> 632 -> 775   (change 377, 255, 143)
```

LeetCode's fractions survive exactly and agree with
`leetcode.contest.rating` (1435.121); Codeforces' integers render as integers.

---

## 16. Phase 5A: unified timeline, heatmap, and coverage semantics

### New metric and coverage concepts

**D42 - a rating change is not a separate activity.** The brief lists
"Codeforces rating changes" and "contest participation" as separate timeline
inputs, but they are the same act: a rating change is the RESULT of entering a
contest, and Codeforces delivers it at the same instant
(`ratingUpdateTimeSeconds` *is* the contest event's timestamp). Emitting both
would double every contest in the timeline and in any "contests entered"
count - precisely the duplication requirement 2 forbids. So one event carries
the contest plus its `oldRating`/`newRating`/`ratingChange`, and rating
PROGRESSION is a separate view over the same rows rather than separate rows.

**D43 - `occurredAt` is null for date-only records.** A WakaTime day covers
00:00-23:59 and has no single moment. The database stores a placeholder so the
event sorts into the right day, but the API returns `occurredAt: null` with
`timestampPrecision: "DATE_ONLY"`, and `localDate` is authoritative. Returning
a plausible-looking midnight would present a storage artefact as a measurement.

**D44 - coverage has four KINDS, not one shape.** The Phase 4 bug was
structural: one coverage shape for every capability meant a profile snapshot
recorded the requested window and so claimed three months of profile history
where one current value existed. `CoverageKind` splits the claim four ways -
`SNAPSHOT`, `EVENT_HISTORY`, `DAILY_COVERAGE`, `LIFETIME_REPORTED` - and only
`DAILY_COVERAGE` may claim the requested window, because only it produces one
verified record per day. All 18 capabilities across the four providers now
declare their kind, and the migration retracted the false historical claims by
collapsing snapshot ranges to their most recent date. Under-claiming is the
correct direction to be wrong in: a snapshot series rebuilds itself as syncs
run, whereas a false three-month claim never corrects itself.

**D45 - "where we looked" is a different column from "where we found data".**
Answering "was this day a verified zero?" needs both, and Phase 4 stored only
one. `earliest/latestSyncedDate` is where data was FOUND; `sweptFrom/sweptTo`
is where we LOOKED. A Codeforces sweep of 2026-09-10..today that found
submissions from 2026-01-19 to 2026-09-06 has an observed range outside its
swept window in one direction and inside it in the other. A day with no rows
*inside* the swept window is a measurement; the same day outside it is nothing
at all. Collapsing the two would force a choice between inventing measurements
and discarding real ones.

Capabilities report their own swept range when they narrow their fetch, because
the engine's requested window is not always what was asked for: WakaTime clamps
the backfill to the account's first day (F35), so assuming the request would
have made `DAILY_COVERAGE` claim verified zeros for dates before the account
existed. Caught during live verification.

**D46 - a day's coverage state is a four-way partition, and activity is
orthogonal.** `OBSERVED`, `VERIFIED_ZERO`, `PARTIAL` and `UNKNOWN` partition
every requested day exactly, which the API asserts with
`coverageStatesPartitionTheRange: true`. `daysWithActivity` is deliberately NOT
part of that sum: a day can have activity and still be `PARTIAL`, because
something happened and some other provider cannot speak for that date. Rolling
a mixed day up to `UNKNOWN` would discard a measurement actually held, so mixed
rolls up to `PARTIAL`.

**D47 - authorization happens before aggregation, and totals are scoped.**
Single-provider endpoints could filter private rows out of a response. A
unified aggregate cannot: a heatmap cell, a streak or a total is a NUMBER
computed over rows, and a number computed over private rows leaks them even
though no private field appears anywhere. A commit total of 51 beside a public
subtotal of 40 publishes "11 private commits" by subtraction.

So visibility is resolved once from the key's scopes and becomes part of the
SQL `WHERE` clause of every aggregate. The consequence is that a total is "the
total of what you may see", not "everything, of which you may see some" - and
the response states the row set it was computed over in `data.visibility`.
Verified live: the same heatmap reports 51 commits to a full key and 40 to a
`read:github` key, with each one's day values summing to its own total.

### Units are never combined

`/activity/heatmap` returns named measures with their own units and no combined
score. Adding 3 commits to 7200 seconds gives 7208 of nothing: the sum has no
unit, no interpretation, and changes meaning entirely if someone codes an extra
hour. GitHub's green squares get away with one number because they only ever
count contributions. `unitsAreNotComparable: true` is in the payload, and
`qualifyingActivity` - the one cross-metric field - is a BOOLEAN, which is a
defensible union where a weighted sum would not be.

### Deterministic ordering and keyset pagination

The timeline orders by `occurred_at DESC, id DESC`. The id tiebreak is
load-bearing rather than decorative: the owner's 51 GitHub commits share a
handful of timestamps, and an `occurred_at`-only cursor would repeat or skip
rows across pages. The cursor encodes the whole ordering tuple and the seek is
served by a dedicated `(occurred_at DESC, id DESC)` index, so page 50 costs what
page 1 costs. Tested with 12 events sharing one timestamp, paged 5 at a time:
12 distinct rows, no repeats.

### Live results

| | |
|---|---|
| Timeline entries | 217 across 4 event types |
| Heatmap, calendar year 2026 | 365 days, partition exact |
| `daysObserved` / `VERIFIED_ZERO` / `PARTIAL` / `UNKNOWN` | 3 / 0 / 323 / 39 |
| `daysWithActivity` (orthogonal) | 101 |
| Totals | 51 commits, 5 PRs, 212 CF submissions (122 accepted), 20 LeetCode observed, 19 contests, 0 coding seconds |
| Unknown ranges | 2026-01-01..01-18 and 2026-12-11..12-31 |

The 323 PARTIAL days are correct, not a defect: the providers cover different
stretches (Codeforces from 2026-01-19, GitHub from 2026-09-10, WakaTime from
2026-12-08), so a January day is covered by Codeforces and by nothing else.
Only three days - 2026-12-08, 09 and 10 - have all four providers able to speak
for them, and all three have activity, which is why `VERIFIED_ZERO` is 0.

### Coverage after the correction

```
PROVIDER    CAPABILITY          KIND               OBSERVED                SWEPT
GITHUB      profile             SNAPSHOT           2026-12-10..2026-12-10  null..null
GITHUB      repositories        SNAPSHOT           2026-12-10..2026-12-10  null..null
GITHUB      commits             EVENT_HISTORY      2026-09-10..2026-12-10  2026-09-10..2026-12-10
GITHUB      contributions       DAILY_COVERAGE     2026-09-10..2026-12-10  2026-09-10..2026-12-10
CODEFORCES  submissions         EVENT_HISTORY      2026-01-19..2026-12-10  2026-09-10..2026-12-10
LEETCODE    profile             LIFETIME_REPORTED  2026-12-10..2026-12-10  null..null
LEETCODE    recent_submissions  EVENT_HISTORY      2026-10-03..2026-12-09  2026-09-10..2026-12-10
WAKATIME    all_time            LIFETIME_REPORTED  2026-12-08..2026-12-10  null..null
WAKATIME    daily_summaries     DAILY_COVERAGE     2026-12-08..2026-12-10  2026-12-08..2026-12-10
WAKATIME    profile             SNAPSHOT           2026-12-10..2026-12-10  null..null
```

Every snapshot now claims one date. Before this phase each claimed
2026-09-10..2026-12-10.

---

## 17. Phase 5B: streaks, consolidated summary, period analytics

### The coverage correction that drove the milestone

**D48 - positive evidence is reliable; negative evidence needs
exhaustiveness.** This is the asymmetry the whole milestone turns on, and
Milestone A got it wrong.

Seeing a submission PROVES the day was active, whatever else is missing. NOT
seeing one proves inactivity only if the source could have shown us
everything. LeetCode cannot: `recentAcSubmissionList` serves at most the 20
most recent accepted submissions, so a day inside its *observed range* with no
stored submission may simply have had its submissions pushed out of the window
by later ones. Milestone A treated "inside the observed range" as exhaustive
and so manufactured verified zeros out of a 20-entry cap.

Each capability now declares whether it can establish ABSENCE, derived from its
recorded limitations rather than stored, so a newly recorded limitation takes
effect at once. A capability that cannot reports `OBSERVED` for a day with
activity and `UNKNOWN` for a day without - never `VERIFIED_ZERO`.

**D49 - an absence-destroying limitation is not the same as a coverage
caveat.** Two explicit lists, because the distinction decides whether real
measurements survive:

| Destroys absence | Caveat only |
|---|---|
| `RECENT_ONLY_NO_BACKFILL` | `DEFAULT_BRANCH_ONLY` |
| `SEARCH_WINDOW_SATURATED` | `PRIVATE_ACTIVITY_NOT_ITEMISED` |
| | `PROVIDER_ZERO_FILLS_HISTORY` |
| | `PLAN_RESTRICTED`, `PROVIDER_STILL_COMPUTING`, `PROVIDER_TIMEZONE_MISMATCH` |

`DEFAULT_BRANCH_ONLY` narrows what `github.commits` MEANS; within that narrower
definition the sweep really is exhaustive, so a swept day with no commits
really had no default-branch commits. The metric is named and documented
narrowly instead, and nothing aggregates it into "no GitHub activity".

`PROVIDER_ZERO_FILLS_HISTORY` was initially classed as absence-destroying, and
the live run showed that was wrong: it made WakaTime report `exact: false` and
discarded its three genuinely measured zeros. The adapter already clamps the
walk to the account's first day and DROPS zeros it cannot attribute (D39), so
every WakaTime row that reaches the database is attributable. Treating the
caveat as absence-destroying double-counted one protection and lost real data
to it. Corrected: WakaTime now reports `exact: true`.

**D50 - completeness is a property of a METRIC, not of a provider.** "GitHub is
covered" is not a statement this system can make. Each measure carries its own
capabilities, its own coverage, its own limitations, and a `zeroMeans` string
saying what a zero on it does and does not assert - for
`leetcode.accepted_observed` that string is "NOTHING".

**D51 - FUTURE is a fifth state, distinct from UNKNOWN.** A date that has not
happened is not missing data. Asking for a calendar year in March would
otherwise charge nine months of unborn dates against coverage and interrupt
every streak. Future days are excluded from unknown-day counts, from
coverage percentages and from streak walks, and the heatmap reports
`daysFuture` separately.

### Streak semantics

**D52 - three rules, and uncertainty is reported rather than hidden.**

1. **Positive evidence extends a streak.** A known qualifying activity makes a
   day active however incomplete the other providers are.
2. **An unknown day does not break a streak, but it ends certainty.** It is not
   inactivity. The streak is a LOWER BOUND with `exact: false` - never silently
   truncated (which under-reports) and never silently bridged (which invents
   activity).
3. **Only a verified zero breaks a streak.** Every contributing measure must
   cover the day AND be able to prove absence. LeetCode alone can therefore
   never end a streak.

**Today never breaks a streak.** The day is not over, so "no activity yet" is
not "no activity". A streak that ran through yesterday continues with
`includesToday: false` and a note. Treating today as a zero would reset every
streak at local midnight.

**The longest streak is never a lifetime record.** It is the longest OBSERVED
run, with `isLowerBound` and the reason. GitHub is swept from 2026-09-10,
LeetCode can never prove absence, WakaTime starts at account creation - a
lifetime maximum from that history would be the most misleading number this API
could produce.

### Consolidated summary

**D53 - platform-specific solves are not a deduplicated total.** 229 LeetCode +
118 Codeforces = **347 platform-specific solves**, and the field is named
`platformSpecificSolves` with the caveat in the payload. It is not 347 distinct
problems: the two platforms' problems are different rows by construction (D28)
and no cross-platform identity exists to deduplicate against.

**D54 - ratings are never combined.** Codeforces 853 and LeetCode 1435.121 are
different scales with different populations, formulas and volatility. They are
reported side by side, each with its own current, peak and `scale` string.
There is no average and no "primary" rating. Peaks come from the stored
snapshot SERIES, never from reconstructing history out of event rows.

**D55 - there is no productivity score.** Coding seconds, commits and
submissions have different units; combining them yields a number with no
interpretation. The only cross-provider aggregate is a count of ACTIVE DAYS,
which is unit-free. The payload states this in `noProductivityScore`.

### Period analytics

**D56 - four kinds of change, not one number.**

| Kind | When | `percentage` |
|---|---|---|
| `EXACT` | both periods fully covered, baseline non-zero | a number |
| `UNDEFINED_ZERO_BASELINE` | baseline is 0 | **null** - growth from zero has no percentage. 0 -> 5 is not "+500%" or infinite; it is a start |
| `LOWER_BOUND_UNKNOWN_COVERAGE` | a period contains unclassifiable days | **null** - the figures are lower bounds and their difference is not a measured change |

**D57 - equivalent elapsed periods.** When the current period is incomplete the
previous one is truncated to the same number of ELAPSED days, so 10 days of
December are compared with the first 10 days of November rather than with all
30. The untruncated bounds are reported in `previous.fullPeriod`.

Truncation applies **only** while the current period is still running. A
completed November (30 days) against October (31) is NOT truncated: both are
whole, and calendar months simply differ in length. Truncating there would
silently drop 31 October - a bug caught by the test suite.

### Live results on real data

```
GET /analytics/streaks            (2026-12-10, Asia/Kolkata)
  unified     current 3  (2026-12-08..12-10, includesToday, LOWER BOUND)
              longest 34 (2026-01-19..02-21, LOWER BOUND, not a lifetime record)
              active: week 3, month 3, year 101; unknown days 226
              limitations: DEFAULT_BRANCH_ONLY, PROVIDER_ZERO_FILLS_HISTORY,
                           RECENT_ONLY_NO_BACKFILL
  github      current 3  EXACT     longest 3   active/yr 20
  codeforces  current 0  EXACT     longest 34  active/yr 72
  leetcode    current 1  not exact longest 3   active/yr 33
  wakatime    current 0  EXACT     longest 0   active/yr 0
```

The unified streak is a lower bound while GitHub's is exact, and the reason is
instructive: 2026-12-07 has no activity anywhere, and because LeetCode can
never prove absence the unified day is UNKNOWN rather than a zero. GitHub
scoped on its own can prove its own absence, so its boundary is verified.

```
GET /summary
  github      55 repos (41 public / 14 private), 51 commits (42 non-merge),
              5 PRs, 0 issues, 31 stars; calendar 85 (private scope only)
  codeforces  lifetime = observed: 118 solved / 122 accepted / 212 total,
              rate 0.5755, rating 853 (peak 982), 14 contests
  leetcode    lifetime 229 solved / 409 accepted / 631 total, rate 0.6482
              OBSERVED 20 submissions / 19 problems, rate null
              rating 1435.121, 5 contests
  wakatime    0 seconds over 3 days, all three VERIFIED ZERO
  platformSpecificSolves 347 = 118 + 229   (not distinct problems)
  contests 19 = 14 + 5
```

Codeforces is the one provider whose observed set IS its lifetime set, because
the API serves the complete submission history. The payload says so rather than
duplicating the numbers silently.

```
GET /analytics/comparison?period=month
  current  2026-12-01..12-31  partial, 10 elapsed days
  previous 2026-11-01..11-10  TRUNCATED (full: 11-01..11-30)
  commits  5 vs 2  (+3)   percentage null, LOWER_BOUND_UNKNOWN_COVERAGE
```

Every change on this dataset is `LOWER_BOUND_UNKNOWN_COVERAGE`, and that is the
honest answer rather than a defect: LeetCode cannot prove absence, so every
period contains unclassifiable days and no percentage is defensible. The
absolute changes remain exact and useful. Percentages will appear as soon as a
comparison window is fully covered by absence-capable measures - for instance a
GitHub-scoped or Codeforces-scoped key.

### Privacy verified across seven scope combinations

Active-day counts under the same data, which has one public GitHub commit, one
private GitHub commit and one Codeforces submission on three separate days:

| Scopes | Active days |
|---|---|
| `read:github` | 1 |
| `read:github` + `read:github:private` | 2 |
| `read:codeforces` | 1 |
| `read:github` + `read:codeforces` | 2 |
| all three | 3 |
| `read:leetcode` only | 0 |
| `read:wakatime` only | 0 |

Restricted activity influences no streak, no active-day count, no trend bucket
and no comparison. The GitHub calendar total is withheld entirely without
`read:github:private`, because it INCLUDES private activity GitHub will not
itemise and would therefore leak by comparison; `repositories.private` is
`null` rather than a count a key could subtract.

---

## 18. Phase 5 closure

Phase 5 was scoped down to close the MVP. Milestones C and D were not built;
their contents are in `docs/BACKLOG.md` with the design decisions already made
written down, so each can be picked up cold.

### D58 - two deltas, not one

Milestone B returned a single `absolute` field and labelled the whole
comparison a lower bound whenever coverage was incomplete. That conflated two
genuinely different quantities, and the one that survived into the payload was
the ambiguous one.

| Field | Meaning | Availability |
|---|---|---|
| `observedDelta` | difference between what was OBSERVED in each period | always |
| `exactDelta` | the change in the real quantity | only when BOTH periods are exhaustively covered for that metric |
| `percentage` | derived from `exactDelta` alone | and null for a zero baseline |

Reporting `observedDelta: +3` as "the change" invites reading it as "you did
three more", when the honest statement is "three more were observed, and the
unobserved parts of either period could move that either way".

A zero baseline now yields `EXACT_UNDEFINED_PERCENTAGE`: the DELTA is exact
when both periods are covered, and only the RATIO is undefined. Milestone B
threw away the exact delta along with the percentage.

### D59 - completeness is evaluated per metric

The other half of the same bug, and the more damaging one. Milestone B computed
a single `hasUnknownCoverage` flag across every measure, so LeetCode's
permanent inability to prove absence - a property of a 20-entry window -
suppressed the percentage on GitHub commits, Codeforces submissions and
everything else. Every comparison on real data came back `LOWER_BOUND`:
cautious in form, useless in substance, and it hid the metrics that genuinely
were exact.

Coverage is now assessed independently per measure over each period's ELAPSED
days, and each change carries its own `coverage.current` / `coverage.previous`
counts. Measured live on the real database:

```
/analytics/comparison?period=month   (current partial, 10 elapsed days)
  github.commits              5 vs 2   exactDelta +3   +150%   EXACT        10/10
  github.pull_requests        0 vs 0   exactDelta  0    null   EXACT_UNDEF  10/10
  codeforces.submissions      0 vs 0   exactDelta  0    null   EXACT_UNDEF  10/10
  leetcode.accepted_observed  1 vs 2   exactDelta null  null   OBSERVED_ONLY 1/10
  wakatime.coding_seconds     0 vs 0   exactDelta null  null   OBSERVED_ONLY 3/10
  activeDays                  3 vs 2   exactDelta null  null   OBSERVED_ONLY 3/10
```

Four metrics are exact and three are not, in one response, each for its own
reason. Before this fix all nine read `LOWER_BOUND_UNKNOWN_COVERAGE`.

`activeDays` is treated as a measure so it gets the same rules: a count of
active days is citable only when every elapsed day could be classified, since
an unknown day might have been active.

### D60 - refuse a timezone change rather than corrupt projections

The projection rebuild is deferred, so the guard stands in for it
(`src/lib/projection-guard.ts`). The server and `sync:now` refuse to start when
`APP_TIMEZONE` differs from `profiles.timezone` and any derived row exists; the
error names both zones, the affected tables with row counts, and the way out.

When nothing has been projected yet the new zone is adopted instead - there is
nothing to corrupt, and refusing on an empty database would be obstruction.
A failed guard never writes, so a second boot cannot succeed against
half-changed state.

The asymmetry is the argument: this failure is recoverable in one line, and a
corrupted projection is silent and not recoverable at all.

### Performance

Seven samples per endpoint against the real database (~800 rows), warm-up
discarded:

| Endpoint | p50 | max | Payload |
|---|---|---|---|
| `/activity?limit=200` | 16 ms | 19 ms | 116 KB |
| `/activity/heatmap?year=2026` | 27 ms | 33 ms | 216 KB |
| `/activity/heatmap` 730 days (max) | 35 ms | 37 ms | 423 KB |
| `/analytics/streaks` | 21 ms | 27 ms | 8 KB |
| `/summary` | 34 ms | 39 ms | 10 KB |
| `/analytics/trends` (30 daily) | 11 ms | 12 ms | 35 KB |
| `/analytics/comparison?period=year` | 29 ms | 33 ms | 7 KB |
| `/health` (framework baseline) | 4 ms | 6 ms | - |

Day scaling is sub-linear: 365 days costs 27 ms and 730 days costs 35 ms, so
the per-day work is dominated by the fixed query count rather than by the
range. Nothing is accidentally quadratic. No caching layer was added, and none
should be before a large-scale measurement exists (backlog item 5).

The rate limiter was incidentally confirmed during this: the first run tripped
`429` after 120 requests in a minute, which is the configured behaviour.

### Final privacy audit

Eight key shapes against eleven unified endpoints and six provider endpoints,
checking four properties:

| Property | Result |
|---|---|
| Scope gate - provider endpoints 403 without their scope; unified endpoints 403 with no provider scope at all | pass, 8/8 keys |
| No leak - no private repository name, `nameWithOwner` or URL in any response a key is not entitled to | pass: 15 hits for the two entitled keys, **0** for the other six |
| No subtraction channel - a scoped total equals the sum of that key's own visible parts | pass: heatmap total 40 = day sum 40 for `read:github`, 51 = 51 with private |
| Self-describing - every analytics response states the row set it was computed over | pass, 0 endpoints missing `data.visibility` |

`summary.repositories.private` is `null` rather than a count, and the GitHub
calendar total is withheld entirely without `read:github:private` - it includes
private activity GitHub will not itemise, so serving it would leak by
comparison.
