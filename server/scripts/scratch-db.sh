#!/usr/bin/env bash
# A throwaway Neon database for the checks that write (check-access, check-auth,
# check-trash). One branch at a time, made schema-only from main, deleted when
# you are done. Every branch `up` makes also expires on its own after
# SCRATCH_TTL_HOURS, so a forgotten one (and, with --with-data, its copy of
# main's rows) deletes itself; `down` still deletes it at once.
#
#   scratch-db.sh up              create scratch-<date>, record its endpoint,
#                                 write its settings to ~/clipwise-eval/scratch/,
#                                 prove the guard, make one admin
#   scratch-db.sh up --with-data  the same, but a copy of main's rows too
#                                 (scratch-data-<date>). No account or admin is
#                                 made: main's are there. For trying a schema
#                                 push on real data; `run` allows only
#                                 check-unique-index on it
#   scratch-db.sh push            drizzle-kit push against the scratch endpoint,
#                                 stdin closed: it shows the plan, and exits 1 if
#                                 the push did not apply (drizzle-kit stops at its
#                                 `strict` confirmation and still exits 0)
#   scratch-db.sh push --apply    the same, then, if the plan holds no data-loss
#                                 line (a drop, truncate or remove, or the "Do you
#                                 still want to push changes?" prompt), the push
#                                 again with --force. Otherwise exit 1, unforced
#   scratch-db.sh push --apply --allow-drop <name>[,<name>]
#                                 the same, except that a plan line dropping a
#                                 CHECK or index by one of these exact names
#                                 (`ALTER TABLE "t" DROP CONSTRAINT "<name>";` or
#                                 `DROP INDEX "<name>";`) is not a data-loss
#                                 line. Any other drop, truncate, remove or prompt
#                                 still refuses
#   scratch-db.sh push-check [--apply] <file>
#                                 the same decision on saved drizzle-kit output;
#                                 touches nothing (for showing the matching)
#   scratch-db.sh run <check>     check-access | check-auth | check-trash, or any
#                                 other src/**/check-*.ts by its file name
#   CLIPWISE_REPLAY_DIR=<dir> scratch-db.sh run <check>
#                                 the same, and the check is given
#                                 CLIPWISE_REPLAY_DIR (a replay's inputs, SAA-405).
#                                 Refused unless <dir> exists, is a folder
#                                 outside this checkout and outside any git
#                                 working tree, and has mode 700
#   scratch-db.sh serve           the server (src/index.ts) on the scratch branch,
#                                 at http://localhost:3000, after the guard, with
#                                 VOYAGE_API_KEY from ~/.config/clipwise/dev.env
#                                 so its worker can write transcript windows.
#                                 Password sign-in is on; Google
#                                 sign-in is on too when dev.env has both
#                                 GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET,
#                                 and calendar connect when it also has both
#                                 GOOGLE_OAUTH_REDIRECT_URI and
#                                 CALENDAR_TOKEN_ENCRYPTION_KEY
#   scratch-db.sh cli <args>      src/auth/cli.ts <args> on the scratch branch,
#                                 after the guard
#   scratch-db.sh auth-plan       src/auth/migrate.ts --plan on the scratch branch,
#                                 after the guard: Better Auth's own migration plan
#                                 (tables, columns, indexes to add); applies nothing
#   scratch-db.sh jobs <args>     src/jobs/cli.ts <args> (list, retry,
#                                 match-backlog) on the scratch branch, after
#                                 the guard
#   scratch-db.sh sql < file      psql on the scratch branch after the guard, the
#                                 statements from stdin inside BEGIN READ ONLY
#                                 ... ROLLBACK
#   scratch-db.sh backfill [--apply]
#                                 src/db/encrypt-call-text.ts (SAA-277) after the
#                                 guard: a dry run, or --apply to encrypt the plain
#                                 call text with the branch's test key. Runs on a
#                                 --with-data branch too (the rehearsal for main)
#   scratch-db.sh down            delete the branch and its files, then read back
#
# Exit codes: 0 ok, 1 a step failed (the branch is left up), 2 refused before
# doing anything, 3 the guard refused a host.
#
# Secrets stay in the settings file (mode 600). Nothing here prints the
# connection string, the admin password, the auth secret, the branch's test
# CALL_TEXT_KEY, VOYAGE_API_KEY or GOOGLE_CLIENT_SECRET, and
# none of them goes on a command line (where `ps` would show it). The test key's
# id is printed; it is not secret.
#
# Every check runs from a cleaned environment: only the variables it needs, and
# DOTENV_CONFIG_PATH pointing at an empty file so nothing from server/.env loads
# (src/db/index.ts imports dotenv/config; dotenv honours DOTENV_CONFIG_PATH,
# node_modules/dotenv/lib/env-options.js:8-9).

set -u
set -o pipefail

ORG_ID="${NEON_ORG_ID:-org-fragrant-grass-38449154}"
PROJECT_ID="${NEON_PROJECT_ID:-noisy-river-62261917}"
DB_NAME="${NEON_DATABASE_NAME:-neondb}"
ROLE_NAME="${NEON_ROLE_NAME:-neondb_owner}"
MAIN_BRANCH="main"
ADMIN_EMAIL="scratch-admin@clipwise.test"
# Any origin will do: the checks mount Better Auth in-process on a loopback port.
AUTH_ORIGIN="http://localhost:3000"
# Neon deletes the branch, its data and its compute at expires_at (branch
# expiration, neon.com/docs/guides/branch-expiration: at most 30 days ahead; not
# allowed on the default branch, a protected one, or one with children).
SCRATCH_TTL_HOURS=24

SERVER_DIR="$(cd "$(dirname "$0")/.." && pwd)"
SCRATCH_DIR="$HOME/clipwise-eval/scratch"

say() { printf '%s\n' "$*"; }
refuse() { say "scratch-db: refused: $*" >&2; exit 2; }
fail() { say "scratch-db: failed: $*" >&2; exit 1; }

# Whatever a tool says on a failure goes through this first.
# Line-buffered (BSD sed -l): without it, serve's own lines sat in sed's buffer
# while the server ran, and were lost when it was stopped (SAA-198 step 5).
scrub() { sed -l -E 's#postgres(ql)?://[^[:space:]"]+#<url>#g; s#npg_[A-Za-z0-9]+#<secret>#g; s#sk-ant-[A-Za-z0-9_-]+#<secret>#g; s#GOCSPX-[A-Za-z0-9_-]+#<secret>#g'; }

neon() { neonctl "$@" --project-id "$PROJECT_ID" 2>&1; }

# ---- Node: the version in server/.nvmrc, from Homebrew's keg, for checks only ----

NODE_BIN=""
select_node() {
  local want keg
  want="$(tr -d '[:space:]' < "$SERVER_DIR/.nvmrc")"
  [ -n "$want" ] || refuse "server/.nvmrc is empty"
  keg="/opt/homebrew/opt/node@$want/bin"
  [ -x "$keg/node" ] || refuse "node@$want is not installed. Run: brew install node@$want"
  case "$("$keg/node" -v)" in
    v"$want".*) ;;
    *) refuse "$keg/node is $("$keg/node" -v), not v$want.x. Run: brew install node@$want" ;;
  esac
  NODE_BIN="$keg"
}

# ---- the settings file ----

env_file() { say "$SCRATCH_DIR/$1.env"; }
empty_file() { say "$SCRATCH_DIR/$1.dotenv-empty"; }
# Value of KEY in a settings file. Parsed, not sourced.
envval() { grep -E "^$1=" "$2" | head -n 1 | cut -d= -f2-; }

# ---- what Neon says about main ----

# Main's branch id, read from Neon each time. Fails if it cannot be read.
main_branch_id() {
  local bid
  bid="$(neonctl branches list --project-id "$PROJECT_ID" --output json 2>/dev/null \
    | jq -r --arg n "$MAIN_BRANCH" '.[] | select(.name == $n) | .id')" || return 1
  [ -n "$bid" ] || return 1
  say "$bid"
}

# Endpoint ids on main, one per line. Fails (and prints nothing) if Neon cannot
# be read, so that the guard refuses everything.
main_endpoints() {
  local bid
  bid="$(main_branch_id)" || return 1
  neonctl api "/projects/$PROJECT_ID/endpoints" 2>/dev/null \
    | jq -r --arg b "$bid" '.endpoints[] | select(.branch_id == $b) | "\(.id) \(.host)"'
}

# Waits (bounded) until the project has no operation scheduling, running or
# cancelling. Neon refuses new operations while one is in flight, and a branch
# that was just created has several.
wait_for_idle_project() {
  local i busy
  for i in $(seq 1 30); do
    busy="$(neonctl api "/projects/$PROJECT_ID/operations" -Q limit=50 2>/dev/null \
      | jq -r '[.operations[] | select(.status == "scheduling" or .status == "running" or .status == "cancelling")] | length')"
    [ "$busy" = 0 ] && return 0
    sleep 2
  done
  return 1
}

# ---- the guard ----
# Allows only the recorded scratch endpoint, by endpoint id, so the direct and
# the pooled host of any endpoint (name-pooler) are judged alike. Main's ids are
# read from Neon on every call; if they cannot be, everything is refused.
guard_host() {
  local host label ep mains line id
  host="$(printf '%s' "$1" | tr '[:upper:]' '[:lower:]')"
  [ -n "$host" ] || { say "guard: refused (no host)"; return 3; }
  [ -n "${SCRATCH_ENDPOINT_ID:-}" ] || { say "guard: refused $host (no scratch endpoint recorded)"; return 3; }
  mains="$(main_endpoints)" || mains=""
  [ -n "$mains" ] || { say "guard: refused everything: main's endpoint could not be read from Neon"; return 3; }
  label="${host%%.*}"
  ep="${label%-pooler}"
  while IFS= read -r line; do
    id="${line%% *}"
    if [ "$ep" = "$id" ]; then
      say "guard: REFUSED $label is main's endpoint ($id)"
      return 3
    fi
  done <<EOF
$mains
EOF
  if [ "$ep" != "$SCRATCH_ENDPOINT_ID" ]; then
    say "guard: REFUSED $label is not the recorded scratch endpoint ($SCRATCH_ENDPOINT_ID)"
    return 3
  fi
  say "guard: allowed $label (the recorded scratch endpoint)"
  return 0
}

host_of() { printf '%s' "$1" | sed -E 's#^[a-z]+://[^@]*@([^/:?]+).*#\1#'; }

guard_self_test() {
  local mains line id host pooled rc
  mains="$(main_endpoints)" || mains=""
  [ -n "$mains" ] || { say "guard self-test: cannot read main's endpoint from Neon"; return 1; }
  line="$(printf '%s\n' "$mains" | head -n 1)"
  id="${line%% *}"
  host="${line#* }"
  pooled="$(printf '%s' "$host" | sed -E 's/^([^.]+)\./\1-pooler./')"
  for case_ in "main direct|$host|3" "main pooled|$pooled|3" "scratch|$1|0"; do
    local name="${case_%%|*}" rest="${case_#*|}"
    local h="${rest%%|*}" want="${rest##*|}"
    local out
    out="$(guard_host "$h")"; rc=$?
    say "guard self-test: $name (${h%%.*}) -> exit $rc (expected $want): ${out#guard: }"
    [ "$rc" = "$want" ] || return 1
  done
}

# ---- running node things with a cleaned environment ----
# usage: clean_exec <settings-file> <vars...> -- <command...>
# The variables are read from the settings file (or fixed, below) into this
# subshell's environment and nowhere else; the command inherits only those and
# PATH, HOME, TMPDIR. Nothing goes on a command line.
clean_exec() {
  local f="$1" b
  shift
  b="$(basename "$f" .env)"
  local vars=()
  while [ $# -gt 0 ] && [ "$1" != "--" ]; do vars+=("$1"); shift; done
  shift
  (
    local n v
    for n in $(compgen -e); do
      case "$n" in PATH|HOME|TMPDIR) ;; *) unset "$n" 2>/dev/null ;; esac
    done
    export PATH="$NODE_BIN:$PATH"
    export DOTENV_CONFIG_PATH
    DOTENV_CONFIG_PATH="$(empty_file "$b")"
    # ${vars[@]+...}: an empty array is an unset variable to bash 3.2 under set -u
    for v in ${vars[@]+"${vars[@]}"}; do
      case "$v" in
        CLIPWISE_CHECK_SCRATCH_DB) export CLIPWISE_CHECK_SCRATCH_DB=1 ;;
        # A check's control mode (check-access, check-pool-close), taken from the
        # caller's environment before it was cleaned (see cmd_run).
        CLIPWISE_CHECK_CONTROL) export CLIPWISE_CHECK_CONTROL="$CHECK_CONTROL_VALUE" ;;
        # A password for `cli ... --password-env CLIPWISE_CLI_PASSWORD`, taken from
        # the caller's environment (see cmd_cli); left unset when not given.
        CLIPWISE_CLI_PASSWORD) [ -z "${CLI_PASSWORD_VALUE:-}" ] || export CLIPWISE_CLI_PASSWORD="$CLI_PASSWORD_VALUE" ;;
        # A replay's input folder for `run` (SAA-405), checked in cmd_run; left
        # unset when not given.
        CLIPWISE_REPLAY_DIR) [ -z "${REPLAY_DIR_VALUE:-}" ] || export CLIPWISE_REPLAY_DIR="$REPLAY_DIR_VALUE" ;;
        AUTH_PASSWORD_ENABLED) export AUTH_PASSWORD_ENABLED=true ;;
        # As on hosted (fly.toml): only looprite.ai emails become users, and Google is asked for that domain (hd).
        AUTH_ALLOWED_EMAIL_DOMAIN) export AUTH_ALLOWED_EMAIL_DOMAIN=looprite.ai ;;
        # http://localhost:3000 against a Neon scratch branch: auth.ts refuses an
        # http:// origin on a remote database unless told it is a scratch one.
        # Set here, with the pin, and nowhere else.
        BETTER_AUTH_URL) export BETTER_AUTH_URL="$AUTH_ORIGIN" AUTH_ALLOW_HTTP_ORIGIN=true ;;
        VOYAGE_API_KEY) export VOYAGE_API_KEY="$VOYAGE_VALUE" ;;
        # Optional: left unset when dev.env does not have it (see cmd_serve).
        GOOGLE_CLIENT_ID) [ -z "${GOOGLE_ID_VALUE:-}" ] || export GOOGLE_CLIENT_ID="$GOOGLE_ID_VALUE" ;;
        GOOGLE_CLIENT_SECRET) [ -z "${GOOGLE_SECRET_VALUE:-}" ] || export GOOGLE_CLIENT_SECRET="$GOOGLE_SECRET_VALUE" ;;
        GOOGLE_OAUTH_REDIRECT_URI) [ -z "${GOOGLE_REDIRECT_VALUE:-}" ] || export GOOGLE_OAUTH_REDIRECT_URI="$GOOGLE_REDIRECT_VALUE" ;;
        CALENDAR_TOKEN_ENCRYPTION_KEY) [ -z "${CALENDAR_KEY_VALUE:-}" ] || export CALENDAR_TOKEN_ENCRYPTION_KEY="$CALENDAR_KEY_VALUE" ;;
        PROBE_HOST) export PROBE_HOST="$PROBE_HOST_VALUE" ;;
        # The branch's test key's id, worked out from the settings file (see cmd_backfill).
        CALL_TEXT_KEY_ID) export CALL_TEXT_KEY_ID="$TEST_KEY_ID_VALUE" ;;
        *) export "$v=$(envval "$v" "$f")" ;;
      esac
    done
    cd "$SERVER_DIR" || exit 1
    exec "$@"
  )
}

# ---- the call-text key (SAA-277) ----
# Each scratch branch gets its own test key, made by `up` into the settings file
# and nowhere else. It must not be production's: production's key id (an id, not
# the key) is CALL_TEXT_KEY_ID in fly.toml's [env], and a test key with that id is
# refused. dev.env must hold no CALL_TEXT_KEY at all: the production key is kept
# as a host secret with one backup outside the host, and never on disk here.
FLY_TOML="$SERVER_DIR/fly.toml"
key_id_of_file() { envval CALL_TEXT_KEY "$1" | tr -d '\n' | base64 -d 2>/dev/null | shasum -a 256 | cut -c1-8; }
production_key_id() { sed -nE 's/^[[:space:]]*CALL_TEXT_KEY_ID[[:space:]]*=[[:space:]]*"([0-9a-f]{8})".*$/\1/p' "$FLY_TOML" | head -n 1; }
test_key_apart() {
  local f="$1" id prod
  [ -n "$(envval CALL_TEXT_KEY "$f")" ] || { say "call-text key: $f has no CALL_TEXT_KEY (made before SAA-277). Run: scratch-db.sh down, then up"; return 1; }
  if [ -f "$DEV_ENV" ] && grep -qE '^[[:space:]]*(export[[:space:]]+)?CALL_TEXT_KEY=' "$DEV_ENV"; then
    say "call-text key: $DEV_ENV holds a CALL_TEXT_KEY line; the call-text key is never kept there. Remove that line"
    return 1
  fi
  id="$(key_id_of_file "$f")"
  printf '%s' "$id" | grep -qE '^[0-9a-f]{8}$' || { say "call-text key: the test key's id could not be computed"; return 1; }
  prod="$(production_key_id)"
  if [ -z "$prod" ]; then
    say "call-text key: test key $id; fly.toml records no production key id yet"
    return 0
  fi
  [ "$id" != "$prod" ] || { say "call-text key: REFUSED: the test key has production's id ($prod)"; return 1; }
  say "call-text key: test key $id, not production's ($prod)"
}

# ---- the scratch password must not open main ----
# Connects (no query) to main's endpoint with the scratch branch's credentials
# and expects Postgres to refuse the password. Prints only the error class.
PROBE_JS='
(async () => {
  const { parse } = require("pg-connection-string");
  const { Client } = require("pg");
  const cfg = parse(process.env.DATABASE_URL);
  cfg.host = process.env.PROBE_HOST;
  const c = new Client({ ...cfg, connectionTimeoutMillis: 15000 });
  try {
    await c.connect();
    await c.end();
    process.stdout.write("probe: CONNECTED to main with the scratch password\n");
    process.exit(1);
  } catch (e) {
    process.stdout.write(`probe: refused, error class code=${e.code} name=${e.name}\n`);
    process.exit(e.code === "28P01" ? 0 : 1);
  }
})();
'
password_isolation_test() {
  local f="$1" line host
  line="$(main_endpoints | head -n 1)"
  host="${line#* }"
  [ -n "$host" ] || { say "probe: cannot read main's host from Neon"; return 1; }
  PROBE_HOST_VALUE="$host"
  clean_exec "$f" DATABASE_URL PROBE_HOST -- node -e "$PROBE_JS" 2>&1 | scrub
  return "${PIPESTATUS[0]}"
}

# ---- who am I: through src/db/index.ts's own pool ----
WHOAMI_JS='
(async () => {
  const { pool, db, schema } = await import("./src/db/index.js");
  const { sql } = await import("drizzle-orm");
  const r = await pool.query("select current_setting($1, true) as ep, current_database() as db", ["neon.endpoint_id"]);
  const a = await db.select({ n: sql`count(*)::int` }).from(schema.accounts);
  const m = await db.select({ n: sql`count(*)::int` }).from(schema.accountMembers);
  const ep = r.rows[0].ep;
  process.stdout.write(`who am I: endpoint=${ep} database=${r.rows[0].db} accounts=${a[0].n} members=${m[0].n}\n`);
  await pool.end();
  if (ep !== process.env.SCRATCH_ENDPOINT_ID) {
    process.stderr.write(`who am I: the endpoint reached is not the recorded scratch endpoint (${process.env.SCRATCH_ENDPOINT_ID})\n`);
    process.exit(3);
  }
})().catch((e) => {
  process.stderr.write(`who am I: failed: ${String(e && e.message).replace(/postgres(ql)?:\/\/\S+/g, "<url>")}\n`);
  process.exit(1);
});
'

who_am_i() {
  local f="$1" tries=0 rc
  while [ "$tries" -lt 4 ]; do
    clean_exec "$f" DATABASE_URL SCRATCH_ENDPOINT_ID -- npx --no-install tsx -e "$WHOAMI_JS" 2>&1 | scrub
    rc=${PIPESTATUS[0]}
    # 0 ok; 3 the wrong endpoint (never retry that)
    [ "$rc" = 0 ] || [ "$rc" = 3 ] && return "$rc"
    tries=$((tries + 1))
    sleep 3
  done
  return 1
}

# ---- commands ----

list_scratch_branches() {
  neonctl branches list --project-id "$PROJECT_ID" --output json 2>/dev/null \
    | jq -r '.[] | select(.name | startswith("scratch-")) | .name'
}

cmd_up() {
  local with_data=0
  case "${1:-}" in
    "") ;;
    --with-data) with_data=1 ;;
    *) refuse "usage: scratch-db.sh up [--with-data]" ;;
  esac
  command -v neonctl >/dev/null || refuse "neonctl is not installed"
  command -v jq >/dev/null || refuse "jq is not installed"
  command -v openssl >/dev/null || refuse "openssl is not installed"
  select_node
  [ -d "$SERVER_DIR/node_modules" ] || refuse "server/node_modules is missing. Run: (cd server && PATH=$NODE_BIN:\$PATH npm ci)"

  local existing
  existing="$(list_scratch_branches)" || fail "could not list branches"
  if [ -n "$existing" ]; then
    refuse "a scratch branch already exists: $(printf '%s' "$existing" | tr '\n' ' ')- run: scratch-db.sh down"
  fi
  main_endpoints >/dev/null || refuse "main's endpoint cannot be read from Neon"

  local branch f e out bid ep suspend mainbid ops op i st expires expires_read
  if [ "$with_data" = 1 ]; then
    branch="scratch-data-$(date +%Y-%m-%d)"
  else
    branch="scratch-$(date +%Y-%m-%d)"
  fi
  f="$(env_file "$branch")"
  e="$(empty_file "$branch")"

  mkdir -p -m 700 "$SCRATCH_DIR" && chmod 700 "$SCRATCH_DIR" || fail "cannot make $SCRATCH_DIR"
  umask 077

  local only=(--schema-only) kind="schema-only"
  if [ "$with_data" = 1 ]; then only=(); kind="with main's data"; fi
  # UTC, RFC 3339 to the second, as Neon requires (BSD date: -v adjusts).
  expires="$(date -u -v+"${SCRATCH_TTL_HOURS}"H +%Y-%m-%dT%H:%M:%SZ)" || fail "could not compute the expiry time"
  say "up: creating $branch ($kind from $MAIN_BRANCH, suspend after 3600 s, expires $expires, ${SCRATCH_TTL_HOURS} h from now)"
  out="$(neonctl branches create --project-id "$PROJECT_ID" --name "$branch" --parent "$MAIN_BRANCH" \
    ${only[@]+"${only[@]}"} --suspend-timeout=3600 --expires-at "$expires" --output json 2>&1)" \
    || { say "$out" | scrub >&2; fail "branch create failed"; }
  bid="$(printf '%s' "$out" | jq -r '.branch.id')"
  out=""
  [ -n "$bid" ] && [ "$bid" != null ] || fail "branch created but its id could not be read; check Neon for $branch"
  # Read back, not trusted from the create call: a branch with no expiry would
  # outlive a forgotten `down`.
  expires_read="$(neonctl api "/projects/$PROJECT_ID/branches/$bid" 2>/dev/null | jq -r '.branch.expires_at // empty')"
  say "up: read back from Neon: branch $bid expires_at=${expires_read:-none}"
  [ -n "$expires_read" ] || fail "Neon shows no expiry on $branch; the branch is left up, run: scratch-db.sh down"

  ep="$(neonctl api "/projects/$PROJECT_ID/endpoints" 2>/dev/null \
    | jq -r --arg b "$bid" '.endpoints[] | select(.branch_id == $b and .type == "read_write") | .id')"
  [ -n "$ep" ] || fail "no read-write endpoint on $branch ($bid); the branch is left up"
  say "up: scratch endpoint $ep, branch $bid"

  # The scratch branch gets its own password for the role. Roles are branch-scoped
  # in Neon, so this resets it on this branch only; main's stays as it was.
  mainbid="$(main_branch_id)" || refuse "main's branch id cannot be read from Neon; the branch $branch is left up"
  [ "$bid" != "$mainbid" ] || refuse "the scratch branch id equals main's; not resetting any password"
  wait_for_idle_project || fail "the project still has running operations after 60 s; the branch is left up"
  # A conflicting operation can still start between the wait and the call, so
  # retry on that error (5 attempts, 5 s apart) and on nothing else.
  local attempt=0
  while :; do
    attempt=$((attempt + 1))
    out="$(neonctl api -X POST "/projects/$PROJECT_ID/branches/$bid/roles/$ROLE_NAME/reset_password" 2>&1)" && break
    case "$out" in
      *"conflicting operations"*)
        [ "$attempt" -lt 5 ] || { say "$out" | scrub >&2; fail "password reset still conflicting after $attempt attempts; the branch is left up"; }
        say "up: reset refused (conflicting operations), attempt $attempt of 5; waiting"
        sleep 5
        wait_for_idle_project || true
        ;;
      *) say "$out" | scrub >&2; fail "password reset failed; the branch is left up" ;;
    esac
  done
  say "up: password reset accepted on attempt $attempt"
  ops="$(printf '%s' "$out" | jq -r '.operations[]?.id')"
  out=""
  for op in $ops; do
    st=""
    for i in $(seq 1 30); do
      st="$(neonctl api "/projects/$PROJECT_ID/operations/$op" 2>/dev/null | jq -r '.operation.status')"
      [ "$st" = finished ] && break
      sleep 2
    done
    [ "$st" = finished ] || fail "password reset operation $op is $st; the branch is left up"
  done
  say "up: $ROLE_NAME's password reset on branch $bid only (main is $mainbid)"

  suspend="$(neonctl api "/projects/$PROJECT_ID/endpoints/$ep" 2>/dev/null | jq -r '.endpoint.suspend_timeout_seconds')"
  say "up: read back from Neon: endpoint $ep suspend_timeout_seconds=$suspend"
  [ "$suspend" = "3600" ] || fail "the endpoint's suspend timeout is not 3600; the branch is left up"

  : > "$e"
  printf 'DATABASE_URL=' > "$f"
  neonctl connection-string "$branch" --project-id "$PROJECT_ID" --database-name "$DB_NAME" \
    --role-name "$ROLE_NAME" --ssl verify-full >> "$f" 2>/dev/null \
    || fail "could not write the connection string; the branch is left up"
  {
    printf 'SCRATCH_BRANCH=%s\n' "$branch"
    printf 'SCRATCH_BRANCH_ID=%s\n' "$bid"
    printf 'SCRATCH_ENDPOINT_ID=%s\n' "$ep"
    printf 'SCRATCH_MODE=%s\n' "$([ "$with_data" = 1 ] && echo data || echo schema)"
    printf 'BETTER_AUTH_SECRET=%s\n' "$(openssl rand -base64 48 | tr -dc 'A-Za-z0-9')"
    printf 'SCRATCH_ADMIN_EMAIL=%s\n' "$ADMIN_EMAIL"
    printf 'SCRATCH_ADMIN_PASSWORD=%s\n' "$(openssl rand -base64 24 | tr -dc 'A-Za-z0-9')"
    # This branch's own call-text key (SAA-277): made here, kept here, gone with `down`.
    printf 'CALL_TEXT_KEY=%s\n' "$(openssl rand -base64 32)"
  } >> "$f"
  chmod 600 "$f" "$e"
  say "up: settings written to $f (mode $(stat -f %Lp "$f"), folder mode $(stat -f %Lp "$SCRATCH_DIR")); sslmode=verify-full lines: $(grep -c 'sslmode=verify-full' "$f")"
  test_key_apart "$f" || fail "the test call-text key was refused; the branch is left up"

  SCRATCH_ENDPOINT_ID="$ep"
  local url host
  url="$(envval DATABASE_URL "$f")"
  host="$(host_of "$url")"
  url=""
  guard_self_test "$host" || fail "the guard self-test did not pass; the branch is left up"
  say "up: control: the scratch password against main's endpoint (connect only, no query)"
  password_isolation_test "$f" || fail "the scratch password was not refused by main; the branch is left up"

  who_am_i "$f" || fail "who am I failed; the branch is left up"
  if [ "$with_data" = 1 ]; then
    say "up: done (with main's data; no account or admin made). Next: scratch-db.sh push | run check-unique-index | down"
    return 0
  fi
  say "up: expected from the code: init-account makes the one account, bootstrap-admin adds one member and its login"
  # CALL_TEXT_KEY: adding a member seeds its demo calls (src/demo/seed.ts), which
  # are call text and so need the branch's key; without it the seed fails and the
  # member is added with no demo (SAA-277).
  clean_exec "$f" DATABASE_URL BETTER_AUTH_SECRET BETTER_AUTH_URL AUTH_PASSWORD_ENABLED SCRATCH_ADMIN_PASSWORD CALL_TEXT_KEY -- \
    npx --no-install tsx src/auth/cli.ts init-account --name Scratch 2>&1 | scrub
  [ "${PIPESTATUS[0]}" = 0 ] || fail "init-account failed; the branch is left up"
  clean_exec "$f" DATABASE_URL BETTER_AUTH_SECRET BETTER_AUTH_URL AUTH_PASSWORD_ENABLED SCRATCH_ADMIN_PASSWORD CALL_TEXT_KEY -- \
    npx --no-install tsx src/auth/cli.ts bootstrap-admin --email "$ADMIN_EMAIL" --name "Scratch admin" \
    --password-env SCRATCH_ADMIN_PASSWORD 2>&1 | scrub
  [ "${PIPESTATUS[0]}" = 0 ] || fail "bootstrap-admin failed; the branch is left up"
  who_am_i "$f" || fail "who am I failed; the branch is left up"
  say "up: done. Next: scratch-db.sh run check-access | check-auth | check-trash (or push)"
}

# The one settings file there is, or a refusal.
only_env_file() {
  local files n
  files="$(ls "$SCRATCH_DIR"/scratch-*.env 2>/dev/null)"
  n="$(printf '%s' "$files" | grep -c . )"
  [ "$n" = 1 ] || refuse "expected one settings file in $SCRATCH_DIR, found $n. Run: scratch-db.sh up"
  printf '%s' "$files"
}

# The part `run` and `push` share: the one settings file, the guard on the host
# it names, Node as the child will see it, and a who-am-I through the server's own
# pool. Sets F (the settings file) and MODE (schema or data); exits 2 or 3 on a
# refusal.
scratch_ready() {
  command -v neonctl >/dev/null || refuse "neonctl is not installed"
  command -v jq >/dev/null || refuse "jq is not installed"
  select_node
  F="$(only_env_file)" || exit $?
  local b
  b="$(basename "$F" .env)"
  [ -f "$(empty_file "$b")" ] || { : > "$(empty_file "$b")"; chmod 600 "$(empty_file "$b")"; }
  MODE="$(envval SCRATCH_MODE "$F")"
  [ -n "$MODE" ] || MODE=schema

  SCRATCH_ENDPOINT_ID="$(envval SCRATCH_ENDPOINT_ID "$F")"
  local url host
  url="$(envval DATABASE_URL "$F")"
  host="$(host_of "$url")"
  url=""
  guard_host "$host" || exit 3
  test_key_apart "$F" || exit 2
  # What the child will see, not what the keg says.
  local seen want
  want="$(tr -d '[:space:]' < "$SERVER_DIR/.nvmrc")"
  seen="$(clean_exec "$F" -- node -v)"
  say "run: node -v as the child will see it: $seen"
  case "$seen" in v"$want".*) ;; *) refuse "node is $seen, not v$want.x" ;; esac
  who_am_i "$F" || exit $?
}

# check-access | check-auth | check-trash, or any other check-*.ts under src/,
# found by its file name. The name is matched against a pattern before it is
# looked up, and must name exactly one file.
check_script() {
  local name="$1" found n
  case "$name" in
    check-access) say "src/access/check-access.ts"; return 0 ;;
    check-auth) say "src/auth/check-auth.ts"; return 0 ;;
    check-trash) say "src/pipeline/check-trash.ts"; return 0 ;;
  esac
  case "$name" in
    check-[a-z0-9-]*) ;;
    *) return 1 ;;
  esac
  case "$name" in *[!a-z0-9-]*) return 1 ;; esac
  found="$(cd "$SERVER_DIR" && find src -type f -name "$name.ts" | sort)"
  n="$(printf '%s' "$found" | grep -c . )"
  [ "$n" = 1 ] || return 1
  say "$found"
}

cmd_run() {
  local check="${1:-}" script
  CHECK_CONTROL_VALUE="${CLIPWISE_CHECK_CONTROL:-}"
  # A replay's inputs (SAA-405 R2): real call data stays outside the checkout,
  # in a folder only its owner can open. Resolved without symlinks before the
  # checks, and passed on resolved.
  REPLAY_DIR_VALUE=""
  if [ -n "${CLIPWISE_REPLAY_DIR:-}" ]; then
    local repo replay mode
    [ -d "$CLIPWISE_REPLAY_DIR" ] || refuse "CLIPWISE_REPLAY_DIR is not an existing folder"
    replay="$(cd "$CLIPWISE_REPLAY_DIR" && pwd -P)" || refuse "CLIPWISE_REPLAY_DIR cannot be opened"
    repo="$(cd "$SERVER_DIR/.." && pwd -P)"
    case "$replay/" in "$repo"/*) refuse "CLIPWISE_REPLAY_DIR is inside this checkout ($repo)" ;; esac
    # Nor any other git working tree (another checkout, a worktree), where a
    # stray `git add` could pick it up.
    if git -C "$replay" rev-parse --is-inside-work-tree >/dev/null 2>&1; then
      refuse "CLIPWISE_REPLAY_DIR is inside a git working tree ($(git -C "$replay" rev-parse --show-toplevel 2>/dev/null))"
    fi
    mode="$(stat -f %Lp "$replay")" || refuse "CLIPWISE_REPLAY_DIR: cannot read its mode"
    [ "$mode" = 700 ] || refuse "CLIPWISE_REPLAY_DIR has mode $mode, not 700"
    REPLAY_DIR_VALUE="$replay"
  fi
  script="$(check_script "$check")" \
    || refuse "usage: scratch-db.sh run <check>: check-access | check-auth | check-trash, or the file name of one src/**/check-*.ts (got '$check')"
  scratch_ready
  if [ "$MODE" = data ]; then
    # The write checks assume the empty branch their own setup made. Two read-only
    # ones run on main's copied rows: the unique index, and the call-text totals
    # read back through the ORM after a backfill rehearsal (SAA-277).
    case "$check" in
      check-unique-index | check-call-text-lengths) ;;
      *) refuse "this scratch branch has main's data; only check-unique-index and check-call-text-lengths run on it" ;;
    esac
  fi

  say "run: $check"
  case "$check" in
    check-trash)
      # One of the two processes that get VOYAGE_API_KEY (serve is the other).
      VOYAGE_VALUE="$(real_env_value VOYAGE_API_KEY)" || exit 2
      clean_exec "$F" DATABASE_URL VOYAGE_API_KEY CALL_TEXT_KEY -- npx --no-install tsx "$script" 2>&1 | scrub
      exit "${PIPESTATUS[0]}"
      ;;
    *)
      clean_exec "$F" DATABASE_URL CLIPWISE_CHECK_SCRATCH_DB CLIPWISE_CHECK_CONTROL CLIPWISE_REPLAY_DIR BETTER_AUTH_SECRET BETTER_AUTH_URL AUTH_PASSWORD_ENABLED CALL_TEXT_KEY -- \
        npx --no-install tsx "$script" 2>&1 | scrub
      exit "${PIPESTATUS[0]}"
      ;;
  esac
}

# A value from the developer keys file, ~/.config/clipwise/dev.env, outside every
# checkout (SAA-227 part L decision 13), with its quotes taken off. Refuses when
# the file or the value is missing. Printed only into a variable, never to the
# terminal.
DEV_ENV="$HOME/.config/clipwise/dev.env"
real_env_value() {
  local real_env v
  real_env="$DEV_ENV"
  [ -f "$real_env" ] || refuse "no developer keys file to read $1 from ($real_env)"
  v="$(envval "$1" "$real_env")"
  v="${v#\"}"; v="${v%\"}"; v="${v#\'}"; v="${v%\'}"
  [ -n "$v" ] || refuse "$1 is not set in $real_env"
  printf '%s' "$v"
}

# The same read for a key that may be absent: empty output, no refusal.
optional_env_value() {
  local v
  [ -f "$DEV_ENV" ] || return 0
  v="$(envval "$1" "$DEV_ENV")"
  v="${v#\"}"; v="${v%\"}"; v="${v#\'}"; v="${v%\'}"
  printf '%s' "$v"
}

cmd_serve() {
  [ $# -eq 0 ] || refuse "usage: scratch-db.sh serve"
  scratch_ready
  # The worker embeds transcript windows, so the server gets the Voyage key.
  VOYAGE_VALUE="$(real_env_value VOYAGE_API_KEY)" || exit 2
  # Google sign-in when dev.env has both; the server turns it on only with both
  # (src/auth/auth.ts). Without them it serves password sign-in only.
  GOOGLE_ID_VALUE="$(optional_env_value GOOGLE_CLIENT_ID)"
  GOOGLE_SECRET_VALUE="$(optional_env_value GOOGLE_CLIENT_SECRET)"
  local signin="password sign-in only (dev.env has not both GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET)"
  if [ -n "$GOOGLE_ID_VALUE" ] && [ -n "$GOOGLE_SECRET_VALUE" ]; then
    signin="password and Google sign-in (GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET from dev.env)"
  fi
  # Calendar connect (SAA-227 part F) when dev.env has both: its redirect address
  # (localhost:3000's callback) and the token key. The key is dev.env's, not one
  # made per run, so connections stored before a restart still decrypt after it.
  GOOGLE_REDIRECT_VALUE="$(optional_env_value GOOGLE_OAUTH_REDIRECT_URI)"
  CALENDAR_KEY_VALUE="$(optional_env_value CALENDAR_TOKEN_ENCRYPTION_KEY)"
  local calendar="no calendar connect (dev.env has not both GOOGLE_OAUTH_REDIRECT_URI and CALENDAR_TOKEN_ENCRYPTION_KEY)"
  if [ -n "$GOOGLE_REDIRECT_VALUE" ] && [ -n "$CALENDAR_KEY_VALUE" ]; then
    calendar="calendar connect (GOOGLE_OAUTH_REDIRECT_URI and CALENDAR_TOKEN_ENCRYPTION_KEY from dev.env)"
  fi
  say "serve: src/index.ts at $AUTH_ORIGIN, with VOYAGE_API_KEY; $signin; $calendar"
  clean_exec "$F" DATABASE_URL BETTER_AUTH_SECRET BETTER_AUTH_URL AUTH_PASSWORD_ENABLED AUTH_ALLOWED_EMAIL_DOMAIN VOYAGE_API_KEY GOOGLE_CLIENT_ID GOOGLE_CLIENT_SECRET GOOGLE_OAUTH_REDIRECT_URI CALENDAR_TOKEN_ENCRYPTION_KEY CALL_TEXT_KEY -- \
    npx --no-install tsx src/index.ts 2>&1 | scrub
  exit "${PIPESTATUS[0]}"
}

cmd_cli() {
  [ $# -gt 0 ] || refuse "usage: scratch-db.sh cli <command> (see src/auth/cli.ts)"
  scratch_ready
  say "cli: src/auth/cli.ts $1"
  # A login password, e.g. `read -s P; CLIPWISE_CLI_PASSWORD=$P scratch-db.sh cli
  # bootstrap-admin --email … --password-env CLIPWISE_CLI_PASSWORD`. Never printed.
  CLI_PASSWORD_VALUE="${CLIPWISE_CLI_PASSWORD:-}"
  # CALL_TEXT_KEY: add-member seeds the new member's demo calls (see cmd_up).
  clean_exec "$F" DATABASE_URL BETTER_AUTH_SECRET BETTER_AUTH_URL AUTH_PASSWORD_ENABLED CLIPWISE_CLI_PASSWORD CALL_TEXT_KEY -- \
    npx --no-install tsx src/auth/cli.ts "$@" 2>&1 | scrub
  exit "${PIPESTATUS[0]}"
}

cmd_auth_plan() {
  [ $# -eq 0 ] || refuse "usage: scratch-db.sh auth-plan"
  scratch_ready
  say "auth-plan: src/auth/migrate.ts --plan"
  clean_exec "$F" DATABASE_URL BETTER_AUTH_SECRET BETTER_AUTH_URL AUTH_PASSWORD_ENABLED CALL_TEXT_KEY -- \
    npx --no-install tsx src/auth/migrate.ts --plan 2>&1 | scrub
  exit "${PIPESTATUS[0]}"
}

# The jobs CLI (src/jobs/cli.ts: list, retry, match-backlog) on the scratch
# branch, after the guard. It needs the database and nothing else.
cmd_jobs() {
  [ $# -gt 0 ] || refuse "usage: scratch-db.sh jobs <command> (see src/jobs/cli.ts)"
  scratch_ready
  say "jobs: src/jobs/cli.ts $1"
  clean_exec "$F" DATABASE_URL CALL_TEXT_KEY -- \
    npx --no-install tsx src/jobs/cli.ts "$@" 2>&1 | scrub
  exit "${PIPESTATUS[0]}"
}

# The call-text backfill (SAA-277 step 6, src/db/encrypt-call-text.ts) on the
# scratch branch, after the guard: a dry run by default, --apply to encrypt. The
# one command besides check-unique-index allowed on a --with-data branch, where it
# is the rehearsal for main: main's rows, copied, encrypted with the branch's test
# key. It gets that key and its id as CALL_TEXT_KEY_ID (--apply requires the id),
# and the database, nothing else. It prints counts and ids only.
cmd_backfill() {
  case "${1:-}" in
    "") ;;
    --apply) [ $# -eq 1 ] || refuse "usage: scratch-db.sh backfill [--apply]" ;;
    *) refuse "usage: scratch-db.sh backfill [--apply]" ;;
  esac
  scratch_ready
  TEST_KEY_ID_VALUE="$(key_id_of_file "$F")"
  say "backfill: src/db/encrypt-call-text.ts ${1:-(dry run)} on the $MODE branch, test key $TEST_KEY_ID_VALUE"
  clean_exec "$F" DATABASE_URL CALL_TEXT_KEY CALL_TEXT_KEY_ID -- \
    npx --no-install tsx src/db/encrypt-call-text.ts ${1:+"$1"} 2>&1 | scrub
  exit "${PIPESTATUS[0]}"
}

# psql against the scratch branch, the connection given as PG* variables taken
# apart from DATABASE_URL, so the URL is on no command line.
PSQL_JS='
const u = new URL(process.env.DATABASE_URL);
const env = {
  PATH: process.env.PATH, HOME: process.env.HOME,
  PGHOST: u.hostname, PGPORT: u.port || "5432", PGDATABASE: u.pathname.slice(1),
  PGUSER: decodeURIComponent(u.username), PGPASSWORD: decodeURIComponent(u.password),
};
if (u.searchParams.get("sslmode")) env.PGSSLMODE = u.searchParams.get("sslmode");
if (u.searchParams.get("channel_binding")) env.PGCHANNELBINDING = u.searchParams.get("channel_binding");
// verify-full needs a root certificate; without one named, the system trust store.
env.PGSSLROOTCERT = u.searchParams.get("sslrootcert") || "system";
const r = require("child_process").spawnSync("psql", ["-X", "-q", "-A", "-t", "-v", "ON_ERROR_STOP=1"], { env, stdio: "inherit" });
process.exit(r.status ?? 1);
'

cmd_sql() {
  [ $# -eq 0 ] || refuse "usage: scratch-db.sh sql < statements.sql"
  scratch_ready
  say "sql: statements from stdin, inside BEGIN READ ONLY ... ROLLBACK"
  {
    printf '%s\n' "BEGIN READ ONLY;" "SELECT 'read only at start: ' || current_setting('transaction_read_only');"
    cat
    printf '\n%s\n' "SELECT 'read only at end: ' || current_setting('transaction_read_only');" "ROLLBACK;"
  } | clean_exec "$F" DATABASE_URL -- node -e "$PSQL_JS" 2>&1 | scrub
  exit "${PIPESTATUS[1]}"
}

# ---- reading what drizzle-kit said ----
# Its exit status is 0 when it stops at a confirmation (measured; it is 1 when it
# cannot connect), so whether a push applied is decided from its text: it prints
# "Changes applied" when it ran the statements and "No changes detected" when
# there was nothing to run, and an "Error:" line when it failed.
push_applied() {
  printf '%s\n' "$1" | grep -qE 'Changes applied|No changes detected' || return 1
  printf '%s\n' "$1" | grep -qE '^Error:' && return 1
  return 0
}

# Names given with push --apply --allow-drop, comma-separated; empty, none.
ALLOW_DROPS=""

# Whether a plan line ($1) is exactly the drop of a constraint or index named in
# ALLOW_DROPS: the whole line, one of the two shapes, and the name equal to one
# listed. A constraint or an index holds no rows; anything else is not let through.
allowed_drop() {
  local name
  [ -n "$ALLOW_DROPS" ] || return 1
  name="$(printf '%s\n' "$1" | sed -nE -e 's/^ALTER TABLE "[A-Za-z0-9_]+" DROP CONSTRAINT "([A-Za-z0-9_]+)";$/\1/p' -e 's/^DROP INDEX "([A-Za-z0-9_]+)";$/\1/p')"
  [ -n "$name" ] || return 1
  case ",$ALLOW_DROPS," in
    *",$name,"*) return 0 ;;
  esac
  return 1
}

# Lines that mean a push would lose data: the prompt that offers to remove or
# truncate, or any drop / truncate / remove in the plan, less the drops
# --allow-drop names. Fails closed: a word match is enough.
push_dataloss_lines() {
  local line
  printf '%s\n' "$1" | grep -iE 'Do you still want to push changes\?'
  printf '%s\n' "$1" | grep -iwE 'drop|truncate|remove' | while IFS= read -r line; do
    allowed_drop "$line" || printf '%s\n' "$line"
  done
  return 0
}

# One drizzle-kit push, stdin closed; its text, with colour codes and the
# progress frames removed. $@ are extra drizzle-kit flags.
drizzle_push() {
  clean_exec "$F" DATABASE_URL -- npx --no-install drizzle-kit push "$@" </dev/null 2>&1 \
    | scrub | sed -E 's/\x1b\[[0-9;?]*[A-Za-z]//g' | grep -v 'Pulling schema from database\|Pulling schema'
}

# What `push --apply` does with a plan (its text in $1): 0 = nothing to apply,
# 1 = refuse (data-loss line, or the plan itself failed), 2 = go ahead, force.
apply_decision() {
  local lines
  lines="$(push_dataloss_lines "$1")"
  if [ -n "$lines" ]; then
    say "push: refused: the plan holds a data-loss line, not forcing:" >&2
    printf '%s\n' "$lines" | sed 's/^/  /' >&2
    return 1
  fi
  if push_applied "$1"; then return 0; fi
  # The expected state of a plan with changes: it listed the statements and
  # stopped at the confirmation because there is no TTY. Anything else (it could
  # not connect, it failed) is not a plan to force.
  if printf '%s\n' "$1" | grep -q 'You are about to execute current statements' \
    && printf '%s\n' "$1" | grep -q 'Interactive prompts require a TTY'; then
    return 2
  fi
  say "push: failed: the plan did not reach drizzle-kit's confirmation, not forcing" >&2
  return 1
}

# drizzle-kit push against the scratch endpoint, and nothing else. stdin is
# closed, so a prompt (a data-loss warning, a truncate question, the `strict`
# confirmation) cannot be answered: it is the output that says whether one
# appeared. Progress-spinner frames are dropped from the log; every other line is
# kept. Exit 1 if the push did not apply. With --apply, see apply_decision.
cmd_push() {
  local apply=0
  while [ $# -gt 0 ]; do
    case "$1" in
      --apply) apply=1 ;;
      --allow-drop)
        shift
        printf '%s\n' "${1:-}" | grep -qE '^[A-Za-z0-9_]+(,[A-Za-z0-9_]+)*$' \
          || refuse "usage: --allow-drop <name>[,<name>] (letters, digits and _ only)"
        ALLOW_DROPS="$1"
        ;;
      *) refuse "usage: scratch-db.sh push [--apply [--allow-drop <name>[,<name>]]]" ;;
    esac
    shift
  done
  [ -z "$ALLOW_DROPS" ] || [ "$apply" = 1 ] || refuse "--allow-drop goes with --apply"
  scratch_ready
  [ -z "$ALLOW_DROPS" ] || say "push: drops allowed by name: $ALLOW_DROPS"
  say "push: drizzle-kit push ($MODE branch)"
  local out rc
  out="$(drizzle_push)"
  if [ "$apply" = 1 ]; then
    say "push: plan (no --force):"
    printf '%s\n' "$out"
    apply_decision "$out"; rc=$?
    case "$rc" in
      0) say "push: nothing to apply"; exit 0 ;;
      1) exit 1 ;;
    esac
    say "push: applying with --force (the statements above, no data-loss line${ALLOW_DROPS:+ beyond the drops allowed by name})"
    out="$(drizzle_push --force)"
    printf '%s\n' "$out"
  else
    printf '%s\n' "$out"
  fi
  push_applied "$out" || fail "push did not apply"
  say "push: applied or nothing to apply"
}

# The decision on saved output, with nothing touched: no branch, no database.
cmd_push_check() {
  local apply=0 file
  if [ "${1:-}" = --apply ]; then apply=1; shift; fi
  file="${1:-}"
  [ -f "$file" ] || refuse "usage: scratch-db.sh push-check [--apply] <file>"
  local text rc
  text="$(cat "$file")"
  if [ "$apply" = 1 ]; then
    apply_decision "$text"; rc=$?
    case "$rc" in
      0) say "push-check --apply: nothing to apply (exit 0)"; exit 0 ;;
      1) say "push-check --apply: refuse, would not force (exit 1)"; exit 1 ;;
      *) say "push-check --apply: would force (exit 0)"; exit 0 ;;
    esac
  fi
  if push_applied "$text"; then say "push-check: applied or nothing to apply (exit 0)"; exit 0; fi
  say "push-check: did not apply (exit 1)"
  exit 1
}

cmd_down() {
  command -v neonctl >/dev/null || refuse "neonctl is not installed"
  command -v jq >/dev/null || refuse "jq is not installed"
  local names n branch out
  names="$(list_scratch_branches)" || fail "could not list branches"
  n="$(printf '%s' "$names" | grep -c . )"
  [ "$n" = 1 ] || refuse "expected exactly one scratch-* branch, found $n"
  branch="$names"
  case "$branch" in scratch-*) ;; *) refuse "not a scratch branch: $branch" ;; esac

  say "down: deleting $branch"
  out="$(neonctl branches delete "$branch" --project-id "$PROJECT_ID" 2>&1)" || { say "$out" | scrub >&2; fail "branch delete failed"; }
  rm -f "$(env_file "$branch")" "$(empty_file "$branch")"

  say "down: read back (separate commands)"
  say "branches:"
  neonctl branches list --project-id "$PROJECT_ID" --output json | jq -r '.[].name'
  say "ls $SCRATCH_DIR:"
  ls -A "$SCRATCH_DIR"
  say "(end of listing)"
}

case "${1:-}" in
  up) shift; cmd_up "$@" ;;
  run) shift; cmd_run "$@" ;;
  serve) shift; cmd_serve "$@" ;;
  cli) shift; cmd_cli "$@" ;;
  auth-plan) shift; cmd_auth_plan "$@" ;;
  jobs) shift; cmd_jobs "$@" ;;
  sql) shift; cmd_sql "$@" ;;
  backfill) shift; cmd_backfill "$@" ;;
  push) shift; cmd_push "$@" ;;
  push-check) shift; cmd_push_check "$@" ;;
  down) cmd_down ;;
  *) say "usage: scratch-db.sh up [--with-data] | push [--apply] | run <check> | serve | cli <command> | jobs <command> | sql | backfill [--apply] | down" >&2; exit 2 ;;
esac
