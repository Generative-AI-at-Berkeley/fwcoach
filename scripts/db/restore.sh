#!/bin/sh
# Restores a backup.sh file into the empty database at DATABASE_URL.
# Usage: scripts/db/restore.sh backup.dump
# See docs/runbooks/backup-restore.md. It refuses a database that already has
# the app schema, so it cannot overwrite a live one by mistake.
set -eu

: "${DATABASE_URL:?DATABASE_URL is not set. Export the owner URL of the empty database to restore into.}"

dump="${1:?Pass the dump file to restore, for example scripts/db/restore.sh fwcoach.dump}"
if [ ! -r "$dump" ]; then
  echo "Cannot read $dump. Check the path." >&2
  exit 1
fi

q() {
  psql --no-psqlrc --no-password --quiet --tuples-only --no-align -v ON_ERROR_STOP=1 \
    --dbname="$DATABASE_URL" -c "$1"
}

if [ "$(q "select count(*) from pg_namespace where nspname = 'app'")" != 0 ]; then
  echo "The target database already has an app schema. Restore into a new, empty database." >&2
  exit 1
fi

# Roles are cluster-wide, so the dump refers to them without creating them.
for role in fwcoach_app fwcoach_rollup fwcoach_ingest fwcoach_department_share; do
  if [ "$(q "select count(*) from pg_roles where rolname = '$role'")" = 0 ]; then
    echo "Role $role does not exist on the target server. Create it first (docs/runbooks/backup-restore.md)." >&2
    exit 1
  fi
done

# One transaction: a restore either completes or leaves the database empty.
# --no-owner makes the restoring user the owner, as the migration user is in
# every environment, whatever it is called there.
pg_restore --no-password --no-owner --single-transaction --exit-on-error \
  --dbname="$DATABASE_URL" "$dump"

# --no-owner hands every object to the restoring user. The department share
# function must run as its own role (see its migration), and refuses to run
# otherwise, so give it back. A dump from before that migration has no such
# function.
q "do \$\$ begin
  if to_regprocedure('app.department_skill_share(text, date, date)') is not null then
    alter function app.department_skill_share(text, date, date) owner to fwcoach_department_share;
  end if;
end \$\$"

echo "Restored $dump. Compare it with scripts/db/compare.sh before relying on it."
