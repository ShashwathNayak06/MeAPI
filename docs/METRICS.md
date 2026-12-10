# Metric definitions

Every number this API returns has exactly one definition, recorded here and
referenced by a stable `metricKey`. Responses list the keys they used in
`meta.definitions`, so any figure can be traced back to its formula.

Three rules hold throughout:

1. **Nothing is invented.** If a provider does not expose a statistic, the field
   is `null` with a reason — never `0`. (`userContestRanking` returns `null` for
   users who never competed; that stays `null`.)
2. **Derived values are labelled.** Anything computed by us rather than reported
   by the provider says so.
2b. **A zero is only reported when it is true.** Every metric carries a
   completeness status. `NO_ACTIVITY` means "we hold this range and you did
   nothing" and reports `0`; `NO_DATA` means "we do not hold this range" and
   reports `null`; `PARTIAL` reports the sum with `isLowerBound: true`. See
   `src/lib/completeness.ts` - aggregation code has to pass a status through
   `asNumberOrNull()` to get a number out, so an invented zero is not reachable
   by accident.
3. **None of these measure productivity.** Commit counts, contribution counts and
   coding hours measure *recorded activity*: how much of the work happened to
   pass through a tracked tool. A day of design, review, reading or debugging can
   produce one commit and zero tracked hours. These metrics are useful for
   trends in observable output; they are not a measure of value delivered, and
   the API does not aggregate them into any "productivity score".

Each metric below is `definitionVersion: 1`. Changing a formula bumps the
version so historical `metric_snapshots` stay interpretable.

---

## GitHub

### `github.contributions.count`
Sum of `github_contribution_days.total_contributions` over the range.
**Source:** GitHub's own contribution calendar (GraphQL `contributionsCollection`).
**Includes:** commits to default branches, opened issues, opened PRs, PR reviews,
and `restrictedContributions` (private activity the token cannot itemize).
**Not the same as commits** — see the note below.

### `github.commits.count`
`COUNT(*)` over `github_commits` in the range.
**Source:** commits we actually fetched per repository.
**Excludes:** commits in repositories not synced, commits outside the branches we
walk, and — when `exclude_merges=true` (the default for this metric) — merge
commits (`parent_count > 1`), since a merge authors no new work.

### `github.push_events.count` - deliberately NOT collected

GitHub's Events API retains roughly 90 days and 300 events and is documented as
unsuitable for data integrity. Collecting it would create a metric that can
never be backfilled or reconciled, so it is omitted rather than half-collected.
A push event is also not a commit: one push can carry many commits, and a
force-push can carry none that survive.

> **Why these two differ, and why neither is "wrong".**
> The calendar counts contribution *events* across all of GitHub, including
> private repos we may not be able to read in detail, and excludes commits on
> non-default branches. Our commit table counts *commit objects* we were able to
> fetch. Mixing them produces the classic "my dashboard says 1,200 commits but
> GitHub says 1,450 contributions" bug. MeAPI stores them in separate tables
> (decision D5) and never derives one from the other. When you want "what GitHub
> shows on my profile", use `github.contributions.count`.

### Why the commit count and the contribution count differ

GitHub documents when a commit counts as a *contribution*. All of these must
hold, and each is a reason our stored commit count can legitimately exceed
GitHub's:

| GitHub's documented rule | Consequence for us |
|---|---|
| The commit's email must be linked to the account | A commit authored with an unlinked email is in the repository, and may be in our store if GitHub still attributes it via `?author=`, but is not a contribution. |
| **Commits in a fork do not count** | We store commits from forks if they are returned; GitHub excludes them from contributions entirely. |
| Only the **default branch** or `gh-pages` counts | We also read only the default branch, so this one usually agrees - but a repository whose default branch changed can diverge. |
| Private-repository activity is aggregated into `restrictedContributionsCount` unless the profile setting publishes it | GitHub reports it as one opaque number; we can itemise it directly when the token can read the repository. |
| The graph can lag by up to 24 hours, and force-pushes/squashes rewrite history | A recent window can disagree simply because GitHub has not caught up. |

There is one more cause that is ours, not GitHub's: **day boundaries**. Our
`local_date` is an IST day derived from the commit's author date, whereas the
contribution calendar uses GitHub's own day boundary. A commit near midnight can
land on different dates in the two systems.

> **Measured on the owner's real account (90-day window, 2026-09-10 to
> 2026-12-09):**
>
> | Number | Value |
> |---|---|
> | Commits stored | **48** (9 merges; 11 in private repos; **0 in forks**) |
> | of which public, non-fork | **37** |
> | GitHub `totalCommitContributions` | **35** |
> | Calendar total | **82** |
> | `restrictedContributionsCount` | **44** |
>
> Note what this does **not** show. It would be wrong to say "the gap is the
> private repositories": 37 public non-fork commits against 35 reported commit
> contributions still leaves a residual of 2, and forks contributed nothing
> here at all. The residual is explained by the rules above - unlinked author
> emails, the 24-hour lag, and IST-versus-GitHub day boundaries - and we do not
> attribute it to a single cause we have not measured.
>
> GitHub also reported `pull_request_total: 0` for this window while we stored
> **5** pull requests, all in private repositories. The numbers answer different
> questions, which is why they are stored separately and never summed.

### `github.commits.net_lines`
`SUM(additions) - SUM(deletions)`. Reported alongside `added` and `deleted`
separately, never as a standalone quality signal. Null for commits where GitHub
did not return stats.

### `github.languages.share`
For each language: `SUM(bytes) / SUM(all bytes)` across
`github_repository_languages`.
**Weighting:** by **bytes of code**, not repository count — one abandoned
one-file repo should not weigh the same as a large active one.
Filters: forks excluded by default (`is_fork = false`); private repos included in
private responses only. A secondary variant, `github.languages.share_by_repo`
(count of repos where the language is primary), is available and labelled.

### `github.repositories.stars`
`SUM(stargazer_count)` over non-fork repositories. A point-in-time value from the
last sync, also snapshotted into `metric_snapshots` so it can be trended (D8).

---

## Problem solving (LeetCode + Codeforces)

### `problems.solved.unique`
`COUNT(DISTINCT problem_id)` where `is_accepted = true`.
**This is the headline "problems solved" number.** Solving one problem five times
counts once. Per-difficulty variants (`problems.solved.easy|medium|hard`) use the
same rule filtered on `problems.difficulty`.

### `problems.solved.first_accepted_in_range`
Problems whose **first ever** accepted submission falls inside the range. This is
the correct metric for "how many problems did I solve this week" — it excludes
re-solving something from last year, which `problems.solved.unique` over a range
would otherwise count as new.
The `problems.solved.first_accepted_in_range` metric key in `daily_metrics` is
built on this definition.

### `problems.submissions.count` / `problems.submissions.accepted`
Raw submission counts from `problem_submissions`. Includes repeats; this is
attempt volume, not problems solved.

### `problems.acceptance_rate`
`accepted submissions / total submissions`, reported **per provider only**.
Never averaged across judges — Codeforces and LeetCode have different retry
cultures and verdict semantics, so a blended rate is meaningless.
`null` when the denominator is 0.

### LeetCode `count` vs `submissions`
LeetCode's `acSubmissionNum` returns both. We expose them distinctly:
`leetcode.solved.unique` ← `count` (unique problems accepted);
`leetcode.accepted.submissions` ← `submissions` (accepted submission count).
A third number lives in a separate block, `submitStats.totalSubmissionNum`:
`leetcode.submissions.total` (ALL submissions, accepted or not) and
`leetcode.problems.attempted` (distinct problems tried). Measured live:
229 solved / 409 accepted submissions / 631 total submissions / 251 attempted.

### LeetCode lifetime statistics vs locally observed submissions
The single most important distinction in this provider, because the two differ
by a factor of eleven on real data.

| | Lifetime | Locally observed |
|---|---|---|
| Source | `submitStatsGlobal` / `submitStats` | `recentAcSubmissionList` |
| Stored as | dated `metric_snapshots` | rows in `problem_submissions` |
| Live value | **229 solved** | **20 submissions** |
| Completeness | authoritative | at most 20, accepted only, no backfill |
| Endpoint field | `stats.lifetime` | `stats.locallyObserved` |

`leetcode.solved.unique` is the headline solved count and is **never** derived
from stored rows. The stored row count is **never** presented as a solved count.
Verified cap F25: LeetCode serves at most 20 accepted submissions with no
cursor, offset or date filter, so this store accrues forward from the first sync
and whatever was older than that window at first sync is permanently gone.

### `leetcode.acceptance_rate`
`leetcode.accepted.submissions / leetcode.submissions.total` — the second value
comes from `totalSubmissionNum`, which is a different block of the response.
**`null` when that block is absent.** The rate is never computed from the
locally observed submissions: those are accepted-only, so the arithmetic would
be `accepted / accepted = 1.0` for every account on earth. `/leetcode/stats`
returns `locallyObserved.acceptanceRate: null` permanently and by design.

### `problems.topics.coverage`
Per tag: number of distinct solved problems carrying that tag, plus that tag's
share of all solved problems.
**Important caveat, surfaced in the response:** a problem has many tags, so these
counts **sum to more than the total solved** and are not a partition.
For Codeforces, tags come from `problemset.problems`, because submission payloads
can carry an empty `tags` array (finding F5).
For LeetCode, only an aggregate per-tag count is available (`tagProblemCounts`);
it is stored and labelled as provider-reported, not per-submission derived.

### `problems.topics.neglected`
Tags ranked by `solved_count` ascending, restricted to tags with at least
`minProblemsAvailable` problems on the judge, so an obscure tag with three total
problems doesn't dominate the "neglected" list. This is explicitly a **heuristic
over recorded solves**, not a judgement about what you should study.

---

## Contests and rating

### `contests.rating.current`
`new_rating` of the most recent `contest_participations` row for the provider,
ordered by `participated_at`. Derived by query, not stored (D6).
`null` if the user has never been rated.

### `contests.rating.max`
`MAX(new_rating)`. For Codeforces this is cross-checked against `user.info`'s own
`maxRating`; a mismatch is logged as potential drift rather than silently
resolved.

### `contests.rating.history`
The `(participated_at, old_rating, new_rating, rating_change, rank)` series.
Codeforces provides this fully. LeetCode does too, measured on the live API:
`userContestRankingHistory` returned all 5 attended contests, agreeing with
`attendedContestsCount` (an earlier draft of this document called LeetCode's
history "only partial" - that was an assumption, and the measurement
contradicts it). What LeetCode does NOT provide is `old_rating` or
`rating_change` per contest; both are left null rather than inferred by
differencing, since a non-attended contest between two entries would make the
difference wrong.

**LeetCode ratings are floats** (1448.625, 1486.357), unlike Codeforces'
integers. `contest_participations.newRating` is an Int shared by both providers,
so the exact LeetCode value is preserved in `providerMetadata.ratingExact` and
`/leetcode/contests` serves it from there. A progression rounded to whole points
loses real movement, and its final point would not agree with
`leetcode.contest.rating` (1435.121).

`leetcode.contest.rating`, `leetcode.contest.global_ranking`,
`leetcode.contest.attended` and `leetcode.contest.top_percentage` are `null` -
never 0 - for an account that has never entered a contest (finding F27). A
contest *attended* with 0 problems solved is still a participation; only
`attended: false` entries are excluded.

---

## Coding time (WakaTime)

### `coding.seconds`
`SUM(coding_day_summaries.total_seconds)` over the range, by local date.
**Source:** WakaTime daily summaries — editor-tracked time only.
**Measures:** time the editor was active with heartbeats, subject to WakaTime's
own idle timeout. It is not hours worked, and it does not include time spent
reading, in review, on a whiteboard, or in any untracked editor.
Days where `is_finalized = false` may still grow; responses flag this.

### `coding.languages.share` / `coding.projects.share` / `coding.editors.share`
`SUM(seconds)` per `coding_breakdowns.name` for the matching dimension, divided
by the range total. Distinct from `github.languages.share`, which is weighted by
bytes committed rather than time spent — the two legitimately disagree and both
are reported.

### The five breakdown dimensions are NOT additive
`LANGUAGE`, `PROJECT`, `EDITOR`, `OPERATING_SYSTEM` and `CATEGORY` are five
different **decompositions of the same seconds**, verified against the live
payload shape (F32). One hour of TypeScript, in VS Code, on Windows, in project
`meapi`, under category `Coding` appears once in *each* list.

|  | Correct | Wrong |
|---|---|---|
| Day total | `grand_total.total_seconds` | sum of any breakdown array |
| Share | `entry.seconds / grandTotal` | `entry.seconds / dimensionSum` |
| Combining dimensions | never | `languages + editors` (2x the real time) |

Each dimension sums to the grand total on its own, so summing all five reports
**five times** the real figure. `coding.seconds` is always taken from
`coding_day_summaries.total_seconds`, never derived from `coding_breakdowns`,
and every breakdown response carries `dimensionsAreAdditive: false`.

### `coding.seconds` is not a productivity metric
Stated here because it is the single most common misreading of this number.
Coding duration is **time an editor reported activity**. Thinking, reading,
reviewing, pairing, debugging on paper and designing away from the keyboard all
register as zero, and a long heartbeat total can equally mean deep work or a
morning of fighting a flaky test. Nothing in this API presents it as output,
effort or productivity, and `/wakatime/stats` says so in the payload itself
(`notAProductivityMetric`).

### Zero coding time vs no data
The distinction is load-bearing (requirement 4):

| State | Representation |
|---|---|
| Measured zero | a `coding_day_summaries` row with `total_seconds = 0` |
| Not measured | **no row** for that date |
| Never synced | no rows at all; `/wakatime/stats.stored.*` is `null`, not `0` |
| Outside the plan window | a `PLAN_RESTRICTED` coverage gap for the range |

A zero day is stored deliberately and produces no activity event — projecting
one would put an "activity" entry on a day with no activity. `/wakatime/daily`
returns `absentDatesAreUnknownNotZero: true` and counts zero days separately
from days with activity.

### Daily summaries are revisable
A WakaTime day is not an append-only fact. Today's total grows all day, and
earlier days gain time when a machine reconnects and uploads late heartbeats.
So a summary is **replaced** by a later value rather than added to, and the
replacement is recorded: `previous_total_seconds` keeps the superseded figure
and `revision_count` counts the rewrites. `is_finalized` is false exactly while
a day is still inside `WAKATIME_OVERLAP_DAYS`, which is precisely the window
this adapter keeps re-reading — claiming finality earlier would be a promise it
does not keep.

Durations are stored as **integer seconds and nothing else**. `hours`,
`minutes` and `text` are computed at the HTTP edge by `humanizeSeconds()`;
no stored value is ever an hour count.

### WakaTime historical coverage is measured, not assumed
`wakatime.all_time.seconds` and `wakatime.all_time.daily_average_seconds` are
the provider's own lifetime figures, snapshotted daily, and are kept only to
cross-check against what this database holds. They can arrive flagged
`PROVIDER_STILL_COMPUTING`: on the free plan WakaTime recomputes long ranges on
first request (F34).

How far back summaries can actually be read is a property of the plan, so the
backfill **measures** it rather than hardcoding a retention period — it walks
backwards until the provider refuses (402) or returns nothing, then records the
boundary it found as a `PLAN_RESTRICTED` limitation naming the date and day
count. Days stored before the window closed are never deleted, so this
database's coverage keeps growing past the window the provider still serves
(requirement 2); that is why `/wakatime/stats` computes from stored days rather
than from WakaTime.

### WakaTime project names are restricted
Durations are not sensitive; the names attached to them are. A project name
routinely identifies a client, an employer or an unreleased product, so
`/wakatime/projects` requires the narrower `read:wakatime:projects` scope and
`/wakatime/stats` withholds project names without it, with an explicit
`projectsWithheldReason`. Machine names, dependencies and the account email are
not collected at all.

---

## Streaks and activity

### `activity.streak.current` / `activity.streak.longest`
A **day** counts as active if, for that `local_date`, any provider has a
`daily_metrics` row with `value > 0` for any metric key in the activity set:
`github.commits.count`, `github.contributions.count`,
`problems.submissions.count`, `problems.solved.first_accepted_in_range`,
`coding.seconds`, `github.pull_requests.count`, `contests.participated.count`.

A day with **no rows at all** is not automatically a break in the streak: it is
only a break if that date falls inside the provider's synced coverage. A date
outside coverage, or inside a recorded gap, makes the streak **indeterminate**
rather than broken, and the response says so. Reporting a broken streak because
a sync failed would be inventing a fact (requirement 4).

- Days are **local** dates from `profiles.timezone` (decision D7).
- The current streak counts back from **today**, and is *not* broken by today
  being empty — today is still in progress, so the walk starts at the most
  recent day with activity if that day is today or yesterday. If the last active
  day is older than yesterday, the current streak is `0`.
- Longest streak scans all history.
- Variants are available per provider (`github.streak.current`,
  `problems.streak.current`) using only that provider's counters. The
  provider-specific streak is **not** compared to platform-reported streaks
  (LeetCode's `userCalendar.streak` is stored separately as provider-reported,
  because its day boundary is LeetCode's, not yours).

### `activity.most_active_weekday`
`AVG` of daily event counts grouped by `EXTRACT(DOW FROM local_date)`.
Uses the **mean per occurrence of that weekday**, not the total, so a range
containing five Mondays and four Tuesdays doesn't bias toward Monday.

### `activity.heatmap`
One cell per local date: per-provider counters plus a total event count. Dates
with no activity are returned explicitly as zero, so the client needn't infer
gaps.

---

## Comparison and trends

### `analytics.comparison.period_over_period`
Each metric computed over the requested range and the immediately preceding
range **of equal length**, with absolute and percentage change.
- Percentage change is `null` when the previous value is `0` — not `100%` and not
  `Infinity`.
- Comparisons flag `partialPeriod: true` when the current range includes today,
  because an in-progress period is not comparable to a completed one. This is the
  second-most-common bug in self-tracking dashboards, after D5.

### `analytics.trends`
Per-bucket (`DAY`/`WEEK`/`MONTH`) series for a metric, plus a simple moving
average over `window` buckets. No forecasting, no smoothing beyond the stated
moving average, and the window size is always echoed in the response.

---

## Unified activity (Phase 5)

### `activity.qualifying`
Whether a day saw activity that is the OWNER's, not MeAPI's. Qualifying:
commits, pull requests, issues, problem submissions, contest participation, and
non-zero coding time. **Not** qualifying: profile synchronisation, problem
metadata enrichment, snapshot writes, or a sync job running. Those are this
system's activity; counting them would make a streak measure "did the scheduler
run" rather than "did the owner work".

### Day coverage states
Every heatmap day reports one of four states per measure, and the four
**partition** the requested range exactly:

| State | Meaning |
|---|---|
| `OBSERVED` | Every contributing capability covers this day, and activity was seen |
| `VERIFIED_ZERO` | Every contributing capability covers this day, and the measurement is zero |
| `PARTIAL` | Some contributing capabilities cover this day, some do not |
| `UNKNOWN` | No contributing capability covers this day. **Not zero** |

`daysWithActivity` is **orthogonal** to the partition: a day can have activity
and still be `PARTIAL`, because something happened and another provider cannot
speak for that date. A missing record is never a zero.

The states come from two stored ranges per capability — `sweptFrom/sweptTo`
("where we looked") and `earliest/latestSyncedDate` ("where we found data") —
plus unresolved coverage gaps, which outrank both.

### `activity.units` — why there is no activity score
The heatmap returns named measures with separate units and never a combined
figure:

| Measure | Unit |
|---|---|
| `github.commits`, `github.pull_requests` | count |
| `codeforces.submissions`, `codeforces.accepted` | count |
| `leetcode.accepted_observed` | count (20-entry window, never a lifetime) |
| `contests.participated` | count |
| `wakatime.coding_seconds` | **seconds** |

`3 commits + 7200 seconds = 7208` has no unit and no meaning, and would change
character entirely if the owner coded one more hour. The only cross-measure
field is the boolean `qualifyingActivity`.

### Timestamp precision and provenance
Every timeline entry carries both:

- `timestampPrecision: EXACT` — the provider reported a real instant
- `timestampPrecision: DATE_ONLY` — the provider reported a local date only;
  the API returns `occurredAt: null` and `localDate` is authoritative

- `provenance: PROVIDER_EVENT` — an itemised event the provider reported
- `provenance: PROVIDER_DAILY_SUMMARY` — a daily aggregate standing for an
  unknown number of underlying actions
- `provenance: DERIVED` — computed by MeAPI, never a provider statement

A WakaTime coding day is `DATE_ONLY` + `PROVIDER_DAILY_SUMMARY`. It must not be
counted as one action, and its timestamp must not be read as a measurement.

### Aggregate privacy
Totals are computed over the **same row set** as their subtotals. If a key
cannot see private GitHub activity, that activity is excluded from the total
too — so the total is "the total of what you may see", never "everything, of
which you may see some". Two keys with different scopes legitimately report
different totals, and the difference between them is deliberately not derivable
from either. Every analytics response states its row set in `data.visibility`.

---

## Streaks and period analytics (Phase 5B)

### `activity.streak.current` / `activity.streak.longest`
A run of consecutive **ACTIVE** days. Three rules, and every figure carries its
own uncertainty:

1. **Positive evidence extends a streak.** A known qualifying activity makes a
   day active however incomplete the other providers are that day.
2. **An UNKNOWN day does not break a streak, but it ends certainty.** The
   streak is reported as a lower bound (`exact: false`, `isLowerBound: true`) —
   never silently truncated, never silently bridged.
3. **Only a VERIFIED ZERO breaks a streak.** Every contributing measure must
   cover the day *and* be able to prove absence.

**Today never breaks a streak.** The day is not over, so "no activity yet" is
not "no activity"; `includesToday` says whether today contributed.

**`longest` is the longest OBSERVED run, not a lifetime record.** Historical
coverage is incomplete, so a lifetime maximum is not available and is not
claimed.

### Who can prove absence
| Capability | Can prove a zero? | Why |
|---|---|---|
| GitHub `commits` | yes | the sweep is exhaustive *for default-branch commits in synced repositories* |
| GitHub `pull_requests`, `issues` | yes | exhaustive within synced repositories |
| Codeforces `submissions` | yes | the API serves the complete submission list |
| Codeforces/LeetCode `contests` | yes | the full participation list is served |
| **LeetCode `recent_submissions`** | **no** | at most 20 recent accepted submissions. A day with none stored may simply have lost them to later ones |
| WakaTime `daily_summaries` | yes | the adapter clamps to the attributable window and drops zeros it cannot attribute, so a stored 0 is a measurement |

A limitation that **narrows what a metric means** (`DEFAULT_BRANCH_ONLY`) still
allows proving absence. A limitation that **truncates a result set**
(`RECENT_ONLY_NO_BACKFILL`, `SEARCH_WINDOW_SATURATED`) does not.

### Future dates
A date that has not happened is `FUTURE`, not `UNKNOWN`. Future dates are
excluded from unknown-day counts, coverage percentages and streak walks. A
calendar-year heatmap requested in March does not charge nine months of unborn
dates against coverage.

### `analytics.platform_specific_solves`
The **sum of per-platform solved counts**, not a count of distinct problems.
229 LeetCode + 118 Codeforces = 347 platform-specific solves. The platforms'
problems are different rows by construction (D28) and no cross-platform
identity exists to deduplicate against, so a "347 distinct problems" reading
would be false.

### Ratings are never combined
Codeforces (integer, Elo-like) and LeetCode (fractional) use different scales,
populations, formulas and volatility. They are reported side by side with a
`scale` string each. There is no average, no "primary" rating, and no
cross-platform rating conversion. **Peaks come from the stored snapshot
series**, never from reconstructing history out of event rows.

### `analytics.change.*` — four kinds of change
| Kind | Condition | `percentage` |
|---|---|---|
| `EXACT` | both periods fully covered, baseline ≠ 0 | a number |
| `UNDEFINED_ZERO_BASELINE` | baseline = 0 | **null** |
| `LOWER_BOUND_UNKNOWN_COVERAGE` | a period has unclassifiable days | **null** |

Growth from a zero baseline has no percentage: `0 → 5` is neither "+500%" nor
infinite, it is a start. The absolute change is the real answer. A percentage
across a period containing unknown days would be false precision over a lower
bound.

### Equivalent elapsed periods
While the current period is **still running**, the previous period is truncated
to the same number of **elapsed** days — 10 days of December against the first
10 days of November, not against all 30. `previous.fullPeriod` reports the
untruncated bounds. A **completed** period is never truncated, even when
calendar lengths differ (November 30 vs October 31).

### Weeks
Monday to Sunday, Asia/Kolkata, per ISO-8601 — which is also the Indian
convention. This is *not* the US Sunday-start week, and the two disagree about
which week a Sunday belongs to.

### There is no productivity score
Coding seconds, commits and submissions have different units; combining them
produces a number with no interpretation. The only cross-provider aggregate is
a count of **active days**, which is unit-free. Coding duration in particular
is time an editor reported activity, not a measure of output or effort.

---

## Comparison deltas (Phase 5 closure)

### `observedDelta` versus `exactDelta`
Two different quantities, both reported:

| Field | Meaning | When available |
|---|---|---|
| `observedDelta` | the difference between what was **observed** in each period | always |
| `exactDelta` | the change in the **real** quantity | only when both periods are exhaustively covered *for that metric* |
| `percentage` | derived from `exactDelta` alone | and `null` for a zero baseline |

`observedDelta: +3` means "three more were observed". It does **not** mean "you
did three more" unless `exactDelta` is also `+3` — the unobserved parts of
either period could move the real figure either way.

| Kind | Meaning |
|---|---|
| `EXACT` | both periods covered, baseline non-zero. `exactDelta` and `percentage` are real |
| `EXACT_UNDEFINED_PERCENTAGE` | both covered, baseline 0. The **delta is exact**; only the ratio is undefined. `0 → 5` is neither `+500%` nor infinite |
| `OBSERVED_ONLY_INCOMPLETE_COVERAGE` | a period has uncitable elapsed days. Only `observedDelta` is available |

### Completeness is per metric
Each change carries `coverage.current` and `coverage.previous`:

```
elapsedDays   dates in the period that have happened (future dates excluded)
citableDays   of those, days whose value is a measurement
uncitableDays days nothing can speak for, or that a non-exhaustive source saw
complete      citableDays === elapsedDays
```

One metric being incomplete says **nothing** about the others. On real data
`github.commits` is `EXACT` at `+150%` in the same response where
`leetcode.accepted_observed` is observed-only at `1/10` citable days — because
LeetCode's 20-entry window can never prove absence while GitHub's sweep is
exhaustive for its own narrow metric.

`activeDays` follows the same rules: the count is citable only when every
elapsed day could be classified, since an unknown day might have been active.

### Timezone changes are refused, not absorbed
`APP_TIMEZONE` is baked into every stored `local_date` at write time. Changing
it without a projection rebuild would leave old and new rows describing
different 24-hour windows under the same dates. The server and `sync:now`
therefore **refuse to start** when the configured zone differs from
`profiles.timezone` and any derived row exists. A zone change on an empty
database is adopted instead. See `docs/BACKLOG.md` item 1 for the rebuild.
