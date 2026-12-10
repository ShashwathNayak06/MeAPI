# Post-MVP backlog

Deliberately deferred work, with enough context to pick each item up cold.
Nothing here is a known defect: these are capabilities the MVP does not need,
plus one guard that stands in for a deferred feature.

Phase 5 was scoped down to close the MVP rather than build the whole original
brief. The items below were part of that brief.

---

## 1. Timezone projection rebuild — **has an active guard**

**Status:** deferred, with a guard that prevents the damage in the meantime.

Every `local_date` in this database is a DERIVED value: a UTC instant bucketed
into a calendar day using `APP_TIMEZONE` at write time. Changing
`APP_TIMEZONE` does not re-derive them, so old rows keep describing the old
zone while new rows describe the new one — two different 24-hour windows under
the same date, with nothing in the data to tell them apart. Heatmaps, streaks,
trends and every day-boundary comparison would be silently wrong, and no later
rebuild could tell which rows needed fixing.

**The guard (`src/lib/projection-guard.ts`, active now):** the server and
`sync:now` refuse to start when `APP_TIMEZONE` differs from
`profiles.timezone` and any derived row exists. The error names both zones, the
affected tables and row counts, and the way out. When *nothing* has been
projected yet the new zone is simply adopted — there is nothing to corrupt, and
refusing on an empty database would be obstruction rather than safety.

**What the real rebuild needs:**

- canonical timestamps stay untouched; only derived `local_date` / `date`
  columns are recomputed
- affected daily metrics and activity projections rebuilt from the same
  instants
- date-only provider records (WakaTime daily summaries, GitHub contribution
  days) cannot be reprojected at all — they were aggregated by the provider in
  *its* zone and the per-second detail is gone. These must be reported as
  un-reprojectable rather than silently shifted
- a dry-run mode that reports what would change
- an advisory lock so no sync runs concurrently
- resumability, since this touches every projected table
- idempotency, verified by running it twice
- an explicit operator action; never automatic on boot

**Tables affected:** `activity_events.local_date`, `daily_metrics.date`,
`coding_day_summaries.date`, `github_commits.local_date`,
`github_contribution_days.date`, `problem_submissions.local_date`,
`contest_participations.local_date`.

---

## 2. Competitive-programming analytics

`GET /analytics/problems`, `/topics`, `/ratings`, `/contests`.

Most of the data is already stored and the honesty rules are already decided:

- difficulty distributions must preserve each provider's own scale. **Do not
  invent a mapping** between LeetCode's Easy/Medium/Hard and Codeforces'
  numeric ratings — they measure different things against different
  populations.
- topic distributions **overlap**: one problem carries several tags, so the
  per-tag counts sum to more than the problems solved and are not a partition.
  They must never be labelled proficiency.
- "first solved" has two meanings and both are needed: first-ever solve
  (unavailable for LeetCode) versus first *locally observed* solve.
- rating progression already exists as `contest_participations` ordered by
  `participated_at`, with exact fractional values in `DECIMAL(10,3)`.

---

## 3. Developer analytics

`GET /analytics/languages`, `/projects`, `/consistency`.

- **Do not merge language rankings.** Repository language *bytes*, competitive
  submission *counts* and WakaTime *seconds* are three different units
  answering three different questions. Three rankings, clearly labelled.
- **Do not match a WakaTime project to a GitHub repository by name.** A name
  collision is not an identity, and asserting one would attach private
  repository context to a project name or vice versa.
- WakaTime project names stay behind `read:wakatime:projects`.

---

## 4. Automated reports

`GET /analytics/weekly-report`, `/monthly-report`, `/year-in-review`.

Deterministic structured JSON, no LLM. The period, comparison, streak and
coverage machinery all exists; a report is an assembly of them plus personal
records. Must not fabricate achievements or productivity judgements, and must
carry the same coverage warnings as the endpoints it draws on.

---

## 5. Large-scale benchmarking

The current check measures real data (~800 rows): every endpoint is 7–39 ms
with sub-linear day scaling. A synthetic dataset two or three orders of
magnitude larger would be needed to find the real ceiling, together with
`EXPLAIN ANALYZE` on the grouped queries and a decision about whether
`daily_metrics` should be populated for every measure rather than aggregated
on read.

No caching layer should be added before that measurement exists.

---

## 6. Smaller items

- **`profile` capability coverage spans.** A profile snapshot records one date,
  which is correct, but the *coverage* row for `repositories` still describes a
  list rather than a dated series. Cosmetic; no number depends on it.
- **GitHub's 2-commit residual.** 37 public non-fork commits versus 35
  reported by the calendar. Documented in `docs/METRICS.md`, unexplained.
- **`BreakdownDimension.MACHINE`** exists in the schema and is deliberately
  never written. Remove it or start collecting it.
- **Capability-level sync intervals.** LeetCode's 30-minute interval exists for
  `recent_submissions` alone; `profile`, `topics` and `contests` are re-fetched
  at the same rate for no benefit. Worth splitting only if rate limits bite.
- **Off-machine backup copies.** `db:backup` writes locally; copying elsewhere
  is manual on purpose (see `docs/BACKUP.md`).
