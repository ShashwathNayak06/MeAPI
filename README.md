# MeAPI — Personal Data API

A single-user **system of record** for personal digital activity. It syncs from
external developer platforms, normalises the data, stores it in PostgreSQL, and
serves it over a versioned REST API — so the API keeps answering even when every
upstream provider is down.

Phase 2 of 6 is complete: application skeleton, database, authentication, health
and documentation. **No provider integrations exist yet** (Phase 3 onwards), and
the API reports that honestly rather than returning zeros.

Two contracts hold everywhere:

| Contract | Rule |
|---|---|
| **Time** | Canonical timestamps are **UTC**. Dates, day boundaries, streaks and daily aggregation are **Asia/Kolkata**. |
| **Completeness** | Missing data is `null` with status `NO_DATA`. A genuine zero is `0` with status `NO_ACTIVITY`. The two are never conflated. |

---

## Requirements

- [Bun](https://bun.sh) 1.3+ (developed on 1.3.14)
- Docker (for PostgreSQL), or an existing PostgreSQL 16+
- Node.js 22+ — only because the **Prisma CLI must run under Node**, not Bun
  (see Troubleshooting)

## Quick start

```bash
git clone <your-fork> && cd MeAPI
bun install
cp .env.example .env        # Windows: copy .env.example .env

bun run db:generate         # generates the Prisma client (gitignored, so required)
bun run db:up               # starts PostgreSQL on host port 5433
bun run db:deploy           # applies migrations
bun run db:seed             # creates the profile + integration rows
bun run db:verify           # proves the schema is really correct

bun run key:create -- --name laptop --scopes read:all,read:profile,read:system
bun run dev
```

Then open <http://localhost:3000/docs>.

The key is printed **once**. Only its SHA-256 hash is stored, so a lost key must
be replaced, not recovered.

`db:generate` must come *after* `cp .env.example .env`: `prisma.config.ts`
resolves `DATABASE_URL` at load time, so every Prisma CLI command — `generate`
included — fails without a `.env`. That is also why there is no `postinstall`
hook running it: it would break `bun install` on a fresh clone.

### Windows notes

Everything above works in PowerShell unchanged except `cp` → `copy`. Two
gotchas this machine actually hit:

- **Port 5432 may be taken** by another project's container, and a local
  PostgreSQL install often sits on **5434**. The compose file therefore defaults
  to **5433**; override `POSTGRES_HOST_PORT` (and the port inside
  `DATABASE_URL`) if that is busy too.
- Docker Desktop must be running before `bun run db:up`.

### Linux notes

Identical, with `sudo` for Docker if your user is not in the `docker` group.
Port collisions are less common; the 5433 default is still safe.

### Without Docker

Point `DATABASE_URL` at any PostgreSQL 16+ instance and skip `db:up`. Confirm
the port first — a stock Windows PostgreSQL 18 listens on 5434:

```bash
DATABASE_URL=postgresql://user:pass@localhost:5434/meapi?schema=public
```

---

## Commands

| Command | What it does |
|---|---|
| `bun run dev` | Dev server with watch reload |
| `bun run start` | Run once, no watcher |
| `bun run typecheck` | `tsc --noEmit`, strict |
| `bun test` | Whole suite (unit + integration) |
| `bun run test:unit` | Unit only — no database needed |
| `bun run db:up` / `db:down` | Start/stop the PostgreSQL container |
| `bun run db:migrate` | Create + apply a migration in development |
| `bun run db:deploy` | Apply existing migrations (CI/production) |
| `bun run db:status` | Migration ledger state |
| `bun run db:seed` | Idempotent profile + integration seed |
| `bun run db:verify` | **Verifies the live schema**, structurally and behaviourally |
| `bun run key:create` | Mint a personal API key |

### Why `db:verify` exists

`prisma migrate deploy` exiting 0 proves a process ended, not that the schema is
right — and during Phase 1 we hit a toolchain where a *deliberately broken*
schema still exited 0. So `db:verify` reads the live PostgreSQL catalog and then
tries to violate each constraint:

```
Migration verification: 35 passed, 0 failed
All structural and behavioural checks passed.
```

It checks that every table exists, that the partial unique index exists **with
its predicate**, that the `CHECK` constraints exist, that no column is a naive
`timestamp without time zone`, and that the constraints actually *reject* bad
writes (every test write happens in a rolled-back transaction).

---

## API

Versioned under `/api/v1`. Everything requires
`Authorization: Bearer <key>` except the explicit allowlist in
`src/config/public-endpoints.ts` (`/api/v1/health`, `/openapi.json`, `/docs`).

Success is `{ data, meta }`; failure is `{ error }`.

### `GET /api/v1/health` — public

```bash
curl http://localhost:3000/api/v1/health
```

```json
{
  "data": {
    "status": "ok",
    "version": "0.2.0",
    "uptimeSeconds": 15,
    "timezone": "Asia/Kolkata",
    "serverTimeUtc": "2026-12-08T14:39:10.396Z",
    "localDate": "2026-12-08",
    "database": { "status": "up", "latencyMs": 3, "migrationsApplied": 1 }
  },
  "meta": {
    "requestId": "f555a6f6-f94c-4988-9876-83b019c2d0c1",
    "generatedAt": "2026-12-08T14:39:10.402Z",
    "timezone": "Asia/Kolkata"
  }
}
```

`serverTimeUtc` and `localDate` together show the time contract: 14:39 UTC is
already 20:09 on 8 December in IST. Returns **503** when the database is
unreachable, so uptime checkers actually notice.

### `GET /api/v1/me`

```bash
curl -H "Authorization: Bearer $MEAPI_KEY" http://localhost:3000/api/v1/me
```

```json
{
  "data": {
    "displayName": "Owner",
    "headline": null,
    "timezone": "Asia/Kolkata",
    "createdAt": "2026-12-08T14:36:00.553Z",
    "updatedAt": "2026-12-08T14:36:00.553Z"
  },
  "meta": { "requestId": "94515b14-...", "timezone": "Asia/Kolkata" }
}
```

### `GET /api/v1/integrations`

```bash
curl -H "Authorization: Bearer $MEAPI_KEY" http://localhost:3000/api/v1/integrations
```

```json
{
  "data": [
    {
      "provider": "GITHUB",
      "enabled": false,
      "configured": false,
      "externalUsername": null,
      "syncIntervalMinutes": 360,
      "capabilities": [],
      "freshness": {
        "status": "NOT_CONFIGURED",
        "lastSuccessfulSyncAt": null,
        "ageSeconds": null,
        "staleness": null,
        "consecutiveFailures": 0,
        "coverage": null
      },
      "coverageGaps": []
    }
  ]
}
```

`capabilities: []` is the honest Phase 2 answer: no adapter is registered yet.
`NOT_CONFIGURED` rather than a zero-filled summary is requirement 4 in action.

### Errors

```bash
curl -i http://localhost:3000/api/v1/me                      # 401 UNAUTHORIZED
curl -i -H "Authorization: Bearer meapi_wrong..." .../me     # 401, same message
curl -i -H "Authorization: Bearer $NARROW_KEY" .../integrations  # 403 FORBIDDEN
```

```json
{
  "error": {
    "code": "UNAUTHORIZED",
    "message": "A valid API key is required",
    "requestId": "d84966e1-ab3f-4c2a-952f-1b477aed965d"
  }
}
```

Every rejection reason — unknown, revoked, expired, hash mismatch — returns the
**same** 401 body. Distinguishing them would confirm which keys once existed.
A valid key lacking a scope gets 403, which is a genuinely different situation.

Rate limiting is a fixed window per IP, advertised on every response:

```
x-ratelimit-limit: 120
x-ratelimit-remaining: 109
x-ratelimit-reset: 1796740801
retry-after: 50          # on 429 only
```

---

## Project layout

```
prisma/
  schema.prisma          # 24 models; see docs/ARCHITECTURE.md §3
  migrations/            # includes hand-written SQL Prisma cannot express
  seed.ts
prisma.config.ts         # Prisma 7 requires the datasource URL here
src/
  app.ts                 # Hono composition (does NOT listen - keeps tests real)
  index.ts               # entrypoint
  config/                # Zod-validated env, public endpoint allowlist
  db/client.ts           # PrismaClient + pg driver adapter
  generated/prisma/      # generated client (gitignored)
  http/
    middleware/          # observability, auth, rate-limit, error
    routes/              # health, me, integrations
    schemas/             # Zod + OpenAPI response contracts
    serializers/public.ts# explicit field allowlists for public output
  lib/                   # time, completeness, redact, metadata, api-keys, ...
  providers/             # domain-independent provider contract + registry
tests/
  unit/                  # no database required
  integration/           # real PostgreSQL, real middleware stack
docs/
  ARCHITECTURE.md        # design decisions and verified API constraints
  METRICS.md             # one definition per metric
```

## Testing

```bash
bun test              # 160 tests
bun run typecheck
```

Unit tests need no database. Integration tests use the real one — mocking
Prisma would only assert that a stub returns what it was told to, and would miss
middleware ordering, query validity and real status codes.

Covered deliberately: IST/UTC day boundaries (including a DST zone, to keep the
generic offset solver honest), invalid/revoked/expired API keys, unauthorized
and under-scoped access, missing environment variables, database connectivity
failure, and that private repository names and commit messages cannot reach a
public serialiser.

## Troubleshooting

**`port is already allocated` on `db:up`** — something else holds 5433. Set
`POSTGRES_HOST_PORT` and the `DATABASE_URL` port to a free one.

**`PrismaConfigEnvError: Cannot resolve environment variable: DATABASE_URL`** —
`prisma.config.ts` needs its `import "dotenv/config"`; `env()` there does not
read `.env` on its own.

**Never run the Prisma CLI through `bunx --bun`.** On this machine the `--bun`
flag silently swallowed both stdout *and* the exit code: a deliberately invalid
schema still exited 0. A CI job using it would report green migrations while
actually failing.

The `--bun` flag is the problem, not Bun itself. The scripts are written as
`npx --no-install prisma`, and `bun run` rewrites that to `bun x`, which
respects the CLI's Node shebang — verified by appending an invalid model to the
schema and confirming `bun run db:generate` exits 1 and prints the error. If you
add Prisma commands, keep them in this form and never add `--bun`.

**`prisma@latest` installs a release candidate.** At time of writing `latest` is
`8.0.0-rc.41` while newest stable is `7.10.1`. All Prisma packages are pinned to
exact versions; keep them that way.

**Migrations "succeeded" but something is wrong** — run `bun run db:verify`.

## Roadmap

| Phase | Scope | State |
|---|---|---|
| 1 | Architecture, schema, metric definitions | done |
| 2 | App skeleton, DB, auth, health, docs | **done** |
| 3 | GitHub integration + sync engine | next |
| 4 | Codeforces, WakaTime, LeetCode adapters | |
| 5 | Unified activity projections + analytics | |
| 6 | Docker image, CI, security review, deployment docs | |

Phase 4 does Codeforces first: it is the only fully documented, stable,
auth-free API of the four, which makes it the best shakedown for the adapter
contract before taking on LeetCode's unofficial endpoint.
