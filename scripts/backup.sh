#!/usr/bin/env bash
#
# Backs up the MeAPI PostgreSQL database with pg_dump.
#
#   bun run db:backup              # custom-format dump of DATABASE_URL
#   bun run db:backup -- --plain   # also write a readable .sql alongside
#
# WHY CUSTOM FORMAT (-Fc) BY DEFAULT
#   pg_restore can read it selectively (one table, schema only, data only) and
#   it is compressed. A plain .sql dump can only be replayed wholesale through
#   psql. The plain form is still useful for reading and for diffing, so
#   --plain writes one too.
#
# WHAT IS IN HERE IS PERSONAL DATA
#   A dump contains private repository names and commit messages, hashed API
#   keys, LeetCode and Codeforces submission history, and WakaTime project
#   names. Treat a backup file exactly as you treat .env:
#     - backups/ is gitignored, and this script refuses to write anywhere else
#       by default
#     - the file is created with 0600 (owner read/write only)
#     - do not put it in a synced folder you share, or attach it to an issue
#
# NO NEW INFRASTRUCTURE: this is pg_dump over the existing connection, run by
# hand or by whatever scheduler the host already has. No backup service, no
# object storage, no extra container.
set -euo pipefail

cd "$(dirname "$0")/.."

PLAIN=false
OUT_DIR="backups"
for arg in "$@"; do
  case "$arg" in
    --plain) PLAIN=true ;;
    --out=*) OUT_DIR="${arg#--out=}" ;;
    *) echo "unknown argument: $arg" >&2; exit 2 ;;
  esac
done

if [[ ! -f .env ]]; then
  echo "error: .env not found; run from the project root" >&2
  exit 1
fi

# Read DATABASE_URL without sourcing .env (which would execute it) and without
# printing it: the URL contains the database password.
DATABASE_URL="$(grep -E '^DATABASE_URL=' .env | head -1 | cut -d= -f2-)"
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

DUMP_URL="$(libpq_url "${DATABASE_URL}")"

if ! command -v pg_dump >/dev/null 2>&1; then
  echo "error: pg_dump not found on PATH." >&2
  echo "  It ships with the PostgreSQL client tools. If Postgres runs in the" >&2
  echo "  project's Docker container, use that copy instead:" >&2
  echo "    docker compose exec -T postgres pg_dump -Fc -U meapi meapi > backups/meapi.dump" >&2
  exit 1
fi

mkdir -p "${OUT_DIR}"
chmod 700 "${OUT_DIR}" 2>/dev/null || true

STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
DUMP="${OUT_DIR}/meapi-${STAMP}.dump"

# Created empty with tight permissions BEFORE pg_dump writes into it, so the
# data is never briefly world-readable.
: > "${DUMP}"
chmod 600 "${DUMP}"

echo "dumping to ${DUMP} ..."
# --no-owner / --no-privileges: restore into any local role without needing the
# original one to exist. --clean is NOT used - a restore must not be able to
# drop objects in whatever database it is pointed at.
pg_dump --dbname="${DUMP_URL}" \
  --format=custom \
  --no-owner \
  --no-privileges \
  --file="${DUMP}"

SIZE="$(wc -c < "${DUMP}" | tr -d ' ')"
echo "wrote ${DUMP} (${SIZE} bytes)"

if [[ "${PLAIN}" == "true" ]]; then
  SQL="${OUT_DIR}/meapi-${STAMP}.sql"
  : > "${SQL}"
  chmod 600 "${SQL}"
  pg_dump --dbname="${DUMP_URL}" \
    --format=plain \
    --no-owner \
    --no-privileges \
    --file="${SQL}"
  echo "wrote ${SQL} ($(wc -c < "${SQL}" | tr -d ' ') bytes)"
fi

echo
echo "restore into a SCRATCH database (never the development one):"
echo "  bun run db:restore -- --file=${DUMP} --database=meapi_restore_check"
