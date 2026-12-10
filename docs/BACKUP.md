# Backup and restore

MeAPI is a source of truth, which means losing the database loses data that
cannot all be re-synced. Some of it is genuinely unrecoverable:

| Data | Re-syncable? |
|---|---|
| GitHub repositories, commits, PRs, issues | yes, fully |
| Codeforces submissions, contests, ratings | yes, fully |
| LeetCode lifetime statistics | yes, fully |
| **LeetCode observed submissions** | **no** — `recentAcSubmissionList` serves only the 20 most recent accepted; anything older is gone for ever |
| **WakaTime daily summaries** | **no, beyond the plan's window** — once a day falls out of what the plan serves, this database is the only copy |
| **Metric snapshots** | **no** — a daily series of "what the provider reported that day" cannot be reconstructed after the fact |
| API keys | no — hashes only; a lost key must be re-minted |

So a backup is not a convenience here. The two rows in bold are why.

No new infrastructure is involved: this is `pg_dump` and `pg_restore` over the
connection the app already uses, run by hand or by whatever scheduler the host
already has. No backup service, no object storage, no extra container.

## Taking a backup

```bash
bun run db:backup              # custom-format dump into backups/
bun run db:backup -- --plain   # also write a readable .sql alongside
```

Custom format (`-Fc`) is the default because `pg_restore` can read it
selectively — one table, schema only, data only — and it is compressed. The
plain `.sql` form is only useful for reading and diffing, since it can only be
replayed wholesale through `psql`.

The script reads `DATABASE_URL` out of `.env` without sourcing it (sourcing
would execute the file) and never prints it, because the URL contains the
database password. Prisma's `?schema=public` is stripped before the URL reaches
libpq, which rejects it.

## A dump is as sensitive as `.env`

It contains the complete personal dataset:

- private repository names, URLs, descriptions and commit messages
- hashed API keys (SHA-256, but still credential material)
- the full Codeforces and LeetCode submission history
- WakaTime project names, which routinely identify a client or an employer

Accordingly:

- `backups/`, `*.dump` and `*.sql.gz` are gitignored. (`*.sql` deliberately is
  **not** — Prisma migrations are `.sql` and must stay tracked.)
- dumps are created `0600` and the directory `0700`, and the file is created
  empty with those permissions *before* `pg_dump` writes into it, so the
  contents are never briefly world-readable
- do not put one in a synced or shared folder, and do not attach one to an
  issue or a chat

## Restoring — always into a separate database

```bash
bun run db:restore -- --file=backups/meapi-20261210T142745Z.dump \
                      --database=meapi_restore_check
```

The script **refuses** to restore over the development database or the test
database: it compares the target name against `DATABASE_URL` and
`TEST_DATABASE_URL` and aborts on a match. It also refuses a target that
already exists, creating the database itself instead — a "verification" that
can overwrite something real is worse than no verification.

It then prints row counts per table and drops the scratch database again. Pass
`--keep` to inspect it instead.

Verified on 2026-12-10 against the real development database:

```
         table          | count
------------------------+-------
 activity_events        |   215
 api_keys               |     9
 coding_day_summaries   |     3
 contest_participations |    19
 github_commits         |    49
 github_repositories    |    55
 integrations           |     4
 problem_submissions    |   232
 problems               |   148
```

Those match the development database exactly, and both guard paths were
exercised: `--database=meapi` and `--database=meapi_test` are refused by name.

## Real disaster recovery

The guard above is for *verifying* a backup, which is the common case. Actually
restoring after a loss is deliberately not scripted — it is rare, irreversible,
and should be done deliberately:

```bash
# 1. Confirm the dump is good, in a scratch database.
bun run db:restore -- --file=<dump> --database=meapi_recovery --keep

# 2. Look at it. Row counts, newest coding day, newest submission.
psql "$ADMIN_URL/meapi_recovery" -c "SELECT max(date) FROM coding_day_summaries"

# 3. Only then promote it, by renaming rather than overwriting, so the
#    damaged database is still there if step 2 missed something.
psql "$ADMIN_URL/postgres" -c 'ALTER DATABASE meapi RENAME TO meapi_damaged'
psql "$ADMIN_URL/postgres" -c 'ALTER DATABASE meapi_recovery RENAME TO meapi'

# 4. Confirm the schema matches the code before trusting it.
bun run db:status
```

Renaming rather than dropping means a mistake at step 3 is recoverable.

## What a backup does not cover

- **`.env`.** Credentials are not in the database and are not in the dump.
  Back them up separately, by hand, somewhere private.
- **Point-in-time recovery.** A dump restores to the moment it was taken.
  Anything synced since is lost, and for the two unrecoverable categories
  above that loss is permanent. Take a dump before anything destructive — a
  migration with a data step, a schema change, a bulk delete.
- **Off-machine copies.** The dump lands next to the database it came from. A
  disk failure takes both. Copying `backups/` somewhere else is a manual step
  this project does not automate, because automating it would mean choosing a
  destination and adding infrastructure.
