#!/usr/bin/env bash
#
# Restores a MeAPI dump into a SEPARATE database with pg_restore.
#
#   bun run db:restore -- --file=backups/meapi-....dump --database=meapi_restore_check
#
# THIS SCRIPT REFUSES TO TOUCH THE DEVELOPMENT DATABASE.
#   A restore is the one operation that can destroy the thing it is meant to
#   protect. The target name is compared against the database in DATABASE_URL
#   and against TEST_DATABASE_URL, and a match aborts. Verifying a backup must
#   never be able to overwrite the data being backed up - and the only way to
#   be sure a dump is good is to restore it somewhere harmless and look.
#
# The target database is CREATED by this script and must not already exist,
# so a restore can never merge into something that has data in it.
set -euo pipefail

cd "$(dirname "$0")/.."

FILE=""
TARGET=""
KEEP=false
for arg in "$@"; do
  case "$arg" in
    --file=*) FILE="${arg#--file=}" ;;
    --database=*) TARGET="${arg#--database=}" ;;
    --keep) KEEP=true ;;
    *) echo "unknown argument: $arg" >&2; exit 2 ;;
  esac
done

if [[ -z "${FILE}" || -z "${TARGET}" ]]; then
  echo "usage: --file=<dump> --database=<new database name> [--keep]" >&2
  exit 2
fi
if [[ ! -f "${FILE}" ]]; then
  echo "error: no such dump: ${FILE}" >&2
  exit 1
fi

DATABASE_URL="$(grep -E '^DATABASE_URL=' .env | head -1 | cut -d= -f2-)"
TEST_DATABASE_URL="$(grep -E '^TEST_DATABASE_URL=' .env | head -1 | cut -d= -f2- || true)"
if [[ -z "${DATABASE_URL}" ]]; then
  echo "error: DATABASE_URL is not set in .env" >&2
  exit 1
fi

# Prisma's DATABASE_URL carries driver-specific query parameters that libpq
# does not understand - `?schema=public` makes pg_dump 18 fail with
# "invalid URI query parameter". Strip the ones that belong to Prisma and keep
# anything libpq genuinely uses (sslmode, connect_timeout, ...).
libpq_url() {
  local url="$1"
  local base="${url%%\?*}"
  local query=""
  if [[ "$url" == *"?"* ]]; then query="${url#*\?}"; fi
  local kept=""
  local IFS='&'
  for pair in ${query}; do
    [[ -z "$pair" ]] && continue
    case "${pair%%=*}" in
      schema|connection_limit|pool_timeout|pgbouncer|socket_timeout|statement_cache_size)
        continue ;;
      *) kept="${kept:+${kept}&}${pair}" ;;
    esac
  done
  printf '%s' "${base}${kept:+?${kept}}"
}

# Last path segment of the URL, minus any query string.
db_name_of() {
  local url="$1"
  local path="${url##*/}"
  echo "${path%%\?*}"
}
DEV_DB="$(db_name_of "${DATABASE_URL}")"
TEST_DB="$(db_name_of "${TEST_DATABASE_URL:-}")"

if [[ "${TARGET}" == "${DEV_DB}" ]]; then
  echo "REFUSING: --database=${TARGET} is the development database from DATABASE_URL." >&2
  echo "  Restore into a scratch name such as ${DEV_DB}_restore_check instead." >&2
  exit 1
fi
if [[ -n "${TEST_DB}" && "${TARGET}" == "${TEST_DB}" ]]; then
  echo "REFUSING: --database=${TARGET} is the test database from TEST_DATABASE_URL." >&2
  exit 1
fi

for tool in pg_restore psql; do
  if ! command -v "${tool}" >/dev/null 2>&1; then
    echo "error: ${tool} not found on PATH (ships with the PostgreSQL client tools)." >&2
    exit 1
  fi
done

# Admin connection: the same server, but the maintenance database, so CREATE
# DATABASE does not run inside the database being created.
CLEAN_URL="$(libpq_url "${DATABASE_URL}")"
BASE="${CLEAN_URL%%\?*}"
QUERY=""
if [[ "${CLEAN_URL}" == *"?"* ]]; then QUERY="?${CLEAN_URL#*\?}"; fi
ADMIN_URL="${BASE%/*}/postgres${QUERY}"
TARGET_URL="${BASE%/*}/${TARGET}${QUERY}"

EXISTS="$(psql "${ADMIN_URL}" -tAc \
  "SELECT 1 FROM pg_database WHERE datname = '${TARGET}'" || true)"
if [[ "${EXISTS}" == "1" ]]; then
  echo "error: database ${TARGET} already exists." >&2
  echo "  Drop it first, or pick another name. This script will not restore" >&2
  echo "  into an existing database - that is how a 'verification' overwrites" >&2
  echo "  something real." >&2
  exit 1
fi

echo "creating ${TARGET} ..."
psql "${ADMIN_URL}" -q -c "CREATE DATABASE \"${TARGET}\""

echo "restoring ${FILE} into ${TARGET} ..."
# --exit-on-error so a partial restore is a failure, not a quiet success.
pg_restore --dbname="${TARGET_URL}" --no-owner --no-privileges --exit-on-error "${FILE}"

echo
echo "verification:"
psql "${TARGET_URL}" -q -c "
  SELECT 'coding_day_summaries' AS table, count(*) FROM coding_day_summaries
  UNION ALL SELECT 'github_repositories', count(*) FROM github_repositories
  UNION ALL SELECT 'github_commits', count(*) FROM github_commits
  UNION ALL SELECT 'problem_submissions', count(*) FROM problem_submissions
  UNION ALL SELECT 'problems', count(*) FROM problems
  UNION ALL SELECT 'contest_participations', count(*) FROM contest_participations
  UNION ALL SELECT 'activity_events', count(*) FROM activity_events
  UNION ALL SELECT 'integrations', count(*) FROM integrations
  UNION ALL SELECT 'api_keys', count(*) FROM api_keys
  ORDER BY 1"

if [[ "${KEEP}" == "true" ]]; then
  echo "kept ${TARGET} (--keep). Drop it with:"
  echo "  psql \"\${ADMIN_URL}\" -c 'DROP DATABASE \"${TARGET}\"'"
else
  echo "dropping ${TARGET} (pass --keep to inspect it instead) ..."
  psql "${ADMIN_URL}" -q -c "DROP DATABASE \"${TARGET}\""
  echo "done - the dump restores cleanly."
fi
