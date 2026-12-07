#!/usr/bin/env bash
# Refresh the DEV database from PRODUCTION — a full, writable copy ("identical as of
# the last run"). Run on the droplet, by hand or nightly from cron:
#
#   bash /opt/shabat_clock-dev/deploy/refresh-dev-db.sh
#   # cron (every night 03:10):
#   10 3 * * * bash /opt/shabat_clock-dev/deploy/refresh-dev-db.sh >> /var/log/refresh-dev-db.log 2>&1
#
# What it does
#   1. dumps the production database (read-only for production: one consistent snapshot)
#   2. stops the dev server, EMPTIES the dev database and loads the dump into it
#   3. stamps the copy (setting sandbox.copy_of_prod) — the dev server reads the stamp
#      at startup and goes into sandbox mode: email / calls / WhatsApp / device commands
#      only to the allow-lists in the dev .env (see src/config/sandbox.js)
#   4. starts the dev server again; it applies dev's own pending migrations on startup
#
# Everything done on dev since the previous run is thrown away — EXCEPT the demo line's
# own recordings (settings ivr.audio_dev.* / ivr.audio_text_dev.* / ivr.audio_voice_dev.*):
# they exist only on dev, the audio they point at lives on the phone system, and losing
# them every night undid the admin's work on the recordings page. They are saved before
# the wipe and put back after the load; dev is the authority for them (production's own
# stale copies of such rows are dropped from the copy). Production is only read.
#
# One-time setup (before the first run)
#   a. DigitalOcean panel → the MySQL cluster → "Users & Databases": add a database
#      (e.g. shabat_clock_dev) and a user for it (e.g. dev_app).
#   b. Give that user rights on the dev database ONLY (run once as doadmin):
#        GRANT ALL PRIVILEGES ON shabat_clock_dev.* TO 'dev_app'@'%';
#   c. In /opt/shabat_clock-dev/.env point DATABASE_URL at it and fill the allow-lists:
#        DATABASE_URL=mysql://dev_app:<password>@<cluster-host>:25060/shabat_clock_dev?ssl={"rejectUnauthorized":true}
#        SANDBOX_EMAILS=...   SANDBOX_PHONES=...   SANDBOX_DEVICES=...
#   d. apt-get install -y default-mysql-client   (mysqldump + mysql; skip if present)
#
# Safety: refuses to run unless the two databases are different AND the target's name
# contains "dev" — it can never empty production.
set -euo pipefail

PROD_DIR="${PROD_DIR:-/opt/shabat_clock}"
DEV_DIR="${DEV_DIR:-/opt/shabat_clock-dev}"
PM2_NAME="${PM2_NAME:-shabat-clock-dev}"
MARKER="sandbox.copy_of_prod"

command -v mysqldump >/dev/null || { echo "!! mysqldump not found — apt-get install -y default-mysql-client"; exit 1; }
command -v mysql >/dev/null || { echo "!! mysql client not found — apt-get install -y default-mysql-client"; exit 1; }

WORK="$(mktemp -d)"
chmod 700 "$WORK"
trap 'rm -rf "$WORK"' EXIT

# DATABASE_URL (+ CA file) of an app dir → a mysql client options file, so no password
# ever appears on a command line. Prints "host:port/database" for the checks below.
write_cnf() { # <app dir> <cnf path>
  node -e '
    const fs = require("fs"), path = require("path");
    const [dir, out] = process.argv.slice(1);
    const env = {};
    for (const line of fs.readFileSync(path.join(dir, ".env"), "utf8").split(/\r?\n/)) {
      const m = /^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/.exec(line);
      if (m) env[m[1]] = m[2].replace(/^(["\x27])(.*)\1$/, "$2");
    }
    if (!env.DATABASE_URL) { console.error("no DATABASE_URL in " + dir + "/.env"); process.exit(1); }
    const u = new URL(env.DATABASE_URL);
    const db = u.pathname.replace(/^\//, "");
    const q = (v) => "\"" + String(v).replace(/\\/g, "\\\\").replace(/"/g, "\\\"") + "\"";
    let cnf = "[client]\nhost=" + q(u.hostname) + "\nport=" + (u.port || 3306) + "\nuser=" + q(decodeURIComponent(u.username)) + "\npassword=" + q(decodeURIComponent(u.password)) + "\n";
    if (u.searchParams.get("ssl")) {
      // With the cluster CA pinned the server is verified, not merely encrypted.
      cnf += env.DB_CA_CERT_FILE ? "ssl-mode=VERIFY_CA\nssl-ca=" + q(env.DB_CA_CERT_FILE) + "\n" : "ssl-mode=REQUIRED\n";
    }
    fs.writeFileSync(out, cnf, { mode: 0o600 });
    console.log(u.hostname + ":" + (u.port || 3306) + "/" + db);
  ' "$1" "$2"
}

PROD_ID="$(write_cnf "$PROD_DIR" "$WORK/prod.cnf")"
DEV_ID="$(write_cnf "$DEV_DIR" "$WORK/dev.cnf")"
PROD_DB="${PROD_ID##*/}"
DEV_DB="${DEV_ID##*/}"

echo "==> $(date -u +%FT%TZ)  production: $PROD_ID  →  dev: $DEV_ID"
[ -n "$PROD_DB" ] && [ -n "$DEV_DB" ] || { echo "!! could not read the database names"; exit 1; }
if [ "$PROD_ID" = "$DEV_ID" ] || [ "$PROD_DB" = "$DEV_DB" ]; then
  echo "!! dev and production point at the SAME database — nothing done. Set DATABASE_URL in $DEV_DIR/.env to the dev database first."
  exit 1
fi
case "$DEV_DB" in *dev*) ;; *) echo "!! the target database '$DEV_DB' has no 'dev' in its name — refusing to empty it"; exit 1 ;; esac

# The source must be the real thing, never itself a copy.
if [ -n "$(mysql --defaults-extra-file="$WORK/prod.cnf" -N -B "$PROD_DB" -e "SELECT setting_value FROM settings WHERE setting_key='$MARKER'" 2>/dev/null)" ]; then
  echo "!! the SOURCE database carries the copy stamp — $PROD_DIR/.env is not pointing at production"; exit 1
fi

echo "==> Dumping production (consistent snapshot, no locks)"
DUMP_FLAGS=(--single-transaction --quick --routines --triggers --no-tablespaces --skip-lock-tables)
mysqldump --help 2>/dev/null | grep -q -- '--set-gtid-purged' && DUMP_FLAGS+=(--set-gtid-purged=OFF)
mysqldump --help 2>/dev/null | grep -q -- '--column-statistics' && DUMP_FLAGS+=(--column-statistics=0)
mysqldump --defaults-extra-file="$WORK/prod.cnf" "${DUMP_FLAGS[@]}" "$PROD_DB" > "$WORK/dump.sql"
# A dump that did not finish must never replace dev.
tail -n 5 "$WORK/dump.sql" | grep -q 'Dump completed' || { echo "!! the dump is incomplete — dev left untouched"; exit 1; }
echo "    $(du -h "$WORK/dump.sql" | cut -f1)"

# The demo line's recordings, as dev has them now (see the header). A dev database with
# no settings table yet (first run) simply has nothing to keep.
KEEP_WHERE="setting_key LIKE 'ivr.audio\_dev.%' OR setting_key LIKE 'ivr.audio\_text\_dev.%' OR setting_key LIKE 'ivr.audio\_voice\_dev.%'"
KEEP_FLAGS=(--no-create-info --replace --skip-triggers --no-tablespaces --skip-lock-tables --skip-comments --compact)
mysqldump --help 2>/dev/null | grep -q -- '--set-gtid-purged' && KEEP_FLAGS+=(--set-gtid-purged=OFF)
mysqldump --help 2>/dev/null | grep -q -- '--column-statistics' && KEEP_FLAGS+=(--column-statistics=0)
if mysqldump --defaults-extra-file="$WORK/dev.cnf" "${KEEP_FLAGS[@]}" --where="$KEEP_WHERE" "$DEV_DB" settings > "$WORK/keep.sql" 2>/dev/null; then
  echo "==> Keeping the demo line's recordings ($(grep -c 'REPLACE INTO' "$WORK/keep.sql" || true) statement(s))"
else
  echo "    (no dev settings to keep)"; : > "$WORK/keep.sql"
fi

echo "==> Stopping $PM2_NAME"
pm2 stop "$PM2_NAME" >/dev/null 2>&1 || echo "    (was not running)"

echo "==> Emptying $DEV_DB"
{
  echo "SET FOREIGN_KEY_CHECKS=0;"
  mysql --defaults-extra-file="$WORK/dev.cnf" -N -B "$DEV_DB" -e \
    "SELECT CONCAT('DROP ', IF(table_type='VIEW','VIEW','TABLE'), ' IF EXISTS \`', table_name, '\`;') FROM information_schema.tables WHERE table_schema = DATABASE()"
  echo "SET FOREIGN_KEY_CHECKS=1;"
} > "$WORK/drop.sql"
mysql --defaults-extra-file="$WORK/dev.cnf" "$DEV_DB" < "$WORK/drop.sql"

echo "==> Loading the copy"
mysql --defaults-extra-file="$WORK/dev.cnf" "$DEV_DB" < "$WORK/dump.sql"

echo "==> Restoring the demo line's recordings"
mysql --defaults-extra-file="$WORK/dev.cnf" "$DEV_DB" -e "DELETE FROM settings WHERE $KEEP_WHERE"
[ -s "$WORK/keep.sql" ] && mysql --defaults-extra-file="$WORK/dev.cnf" "$DEV_DB" < "$WORK/keep.sql"

echo "==> Stamping the copy ($MARKER)"
STAMP="$(date -u +%FT%TZ)"
mysql --defaults-extra-file="$WORK/dev.cnf" "$DEV_DB" -e \
  "INSERT INTO settings (setting_key, setting_value, description) VALUES ('$MARKER', '$STAMP', 'This database is a copy of production (deploy/refresh-dev-db.sh) — the server runs in sandbox mode')
   ON DUPLICATE KEY UPDATE setting_value = VALUES(setting_value)"
[ -n "$(mysql --defaults-extra-file="$WORK/dev.cnf" -N -B "$DEV_DB" -e "SELECT setting_value FROM settings WHERE setting_key='$MARKER'")" ] \
  || { echo "!! the stamp was not written — dev server left STOPPED (it would not know it is a copy)"; exit 1; }

echo "==> Starting $PM2_NAME (applies dev's pending migrations on startup)"
pm2 start "$PM2_NAME" >/dev/null
sleep 4
DEV_PORT="$(grep -E '^PORT=' "$DEV_DIR/.env" | tail -n 1 | cut -d= -f2 | tr -d '[:space:]')"
HEALTH="$(curl -fsS "http://localhost:${DEV_PORT:-3002}/healthz" || true)"
echo "    $HEALTH"
case "$HEALTH" in *'"sandbox":true'*) echo "==> Done: dev is a copy of production as of $STAMP, sandbox ON" ;;
  *) echo "!! dev did not report sandbox mode — check 'pm2 logs $PM2_NAME'"; exit 1 ;; esac
