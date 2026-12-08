#!/bin/bash
# Builds and verifies a Clipwise release from one commit on main. Uploads
# nothing (SAA-264 R2, with R3 and R5 inside it).
#
# Usage: recorder/app/release/release-build.sh <full commit hash> [--checks-only]
#
# Claude Code runs this on one approval per run, as a single reviewed command,
# when its SHA-256 matches the one recorded in Linear (CLAUDE.md). Publishing is
# not this script's: Jon does it in Terminal, draft then publish, as two
# approvals.
#
# Steps (numbered as in SAA-264's 12-05 decisions):
#   2  preflight: the commit is origin/main read from the remote; the tools are
#      present; no output folder waits for this commit; the notary profile is
#      set (not needed with --checks-only)
#   3  its own detached worktree at the commit, under mktemp -d, outside the repo;
#      every later step runs there
#   4  setup: npm ci, Electron's install.js, fix-electron-signature.sh, the
#      pinned Electron version, npm ci in server, a clean worktree
#   5  checks: check-test-identity.sh, then every check of the 12-02 list under
#      the Node each needs, check-mic-split, check-prompt-panel, the server
#      checks that cover the pipeline files the app ships (check-mic-clips
#      included), and diarize's --check-mic-split, --check-clip-exclusion,
#      --check-host-print-path and --check-sidecar-embedding against the
#      diarize this worktree builds (the same
#      swift build build-app.sh runs in step 7, which then reuses it)
#   6  --checks-only stops here: "checks only, no app built (diarize compiled for
#      its checks)"
#   7  build-app.sh, build-info, the bundle against the worktree, notarize.sh,
#      stapler, codesign, spctl, the release zip unpacked, check-release-zip.sh
#   8  the zip, .dmg and ffmpeg source copied to ~/clipwise-release/<version>/,
#      with SHA256SUMS
#   9  the worktree removed (git worktree remove, never --force) once git status
#      is empty, then test -e must fail
#   10 one verification block, printed and saved, with a self-check that refuses
#      "ready to paste" while any required line is empty or missing
#
# Each step logs to its own file in the run folder and checks its own exit
# code. A check passes on exit 0 with PASS lines and no FAIL line; a SKIP is
# counted apart and is never a pass. Any failure prints
# "STOPPED at step N (<name>): exit <code>", then the step log's FAIL lines (up
# to 20, verbatim) and its last 25 lines, keeps the worktree, prints its path
# and the command that removes it, and exits non-zero.
#
# No secret is printed: no set -x and no environment dump. Of
# CLIPWISE_NOTARY_PROFILE only "set: yes" is printed; notarize.sh reads it.

set -euo pipefail
# The ERR trap also fires inside functions and command substitutions.
set -o errtrace

usage() { echo "usage: release-build.sh <full commit hash> [--checks-only]" >&2; exit 2; }

[ $# -ge 1 ] && [ $# -le 2 ] || usage
COMMIT="$1"
MODE=full
if [ $# -eq 2 ]; then
    [ "$2" = "--checks-only" ] || usage
    MODE=checks-only
fi
[[ "$COMMIT" =~ ^[0-9a-f]{40}$ ]] || usage

SCRIPT_PATH="$(cd "$(dirname "$0")" && pwd)/$(basename "$0")"
read -r SCRIPT_SHA _ < <(shasum -a 256 "$SCRIPT_PATH")
REPO="$(git -C "$(dirname "$SCRIPT_PATH")" rev-parse --show-toplevel)"
RELEASE_ROOT="$HOME/clipwise-release"
NODE22="${CLIPWISE_NODE22:-/opt/homebrew/opt/node@22/bin/node}"
REPLAY_SKIP='REPLAY SKIPPED (no CLIPWISE_REPLAY_DIR)'

STEP=1
STEP_NAME=start
LOG=""
WT=""
RUN_DIR=""

# --- stopping ---------------------------------------------------------------

stop() {
    local rc="$1"
    [ "$rc" -ne 0 ] || rc=1
    # A failure inside a command substitution: the outer shell reports it.
    if [ "$BASH_SUBSHELL" -gt 0 ]; then exit "$rc"; fi
    trap - ERR INT TERM
    echo
    echo "STOPPED at step $STEP ($STEP_NAME): exit $rc"
    if [ -n "$LOG" ] && [ -f "$LOG" ]; then
        echo "log: $LOG"
        # A check's FAIL lines can sit above the tail (a check that prints its
        # temporary folders last, for one), so they are shown on their own.
        local fails
        fails="$(awk '/^FAIL[ \t]/ { print; if (++n == 20) exit }' "$LOG")"
        if [ -n "$fails" ]; then
            echo "--- its FAIL lines (up to 20)"
            echo "$fails"
        fi
        echo "--- its last 25 lines"
        tail -n 25 "$LOG"
        echo "---"
    fi
    if [ -n "$WT" ] && [ -e "$WT" ]; then
        echo "worktree kept: $WT"
        echo "remove it with: git -C $(printf '%q' "$REPO") worktree remove $(printf '%q' "$WT")"
    fi
    if [ -n "$RUN_DIR" ]; then echo "run folder (logs): $RUN_DIR"; fi
    exit "$rc"
}
trap 'stop $?' ERR
trap 'stop 130' INT TERM

# --- helpers ----------------------------------------------------------------

# begin <step> <name>: the step's own log file.
begin() {
    STEP="$1"
    STEP_NAME="$2"
    LOG="$RUN_DIR/logs/$(printf '%02d' "$1")-$2.log"
    : > "$LOG"
    printf 'step %-3s %s\n' "$1" "$2"
}

# say <text>: to the screen and to the step's log.
say() { echo "         $*"; echo "$*" >> "$LOG"; }

# run <command...>: appended to the step's log; stops on a non-zero exit.
run() {
    local rc=0
    "$@" >> "$LOG" 2>&1 || rc=$?
    if [ "$rc" -ne 0 ]; then stop "$rc"; fi
}

# has <file> <text>: exit 0 when a line of the file contains the text.
has() { awk -v s="$2" 'index($0, s) { f = 1 } END { exit !f }' "$1"; }

# count <file> <regex>: how many lines match.
count() { awk -v r="$2" '$0 ~ r { n++ } END { print n + 0 }' "$1"; }

# lastline <file>: its last non-empty line.
lastline() { awk 'NF { l = $0 } END { print l }' "$1"; }

# json_field <file> <key>: a bool as true/false, anything else as text.
json_field() {
    /usr/bin/python3 -I -c 'import json,sys
v = json.load(open(sys.argv[1])).get(sys.argv[2])
print(json.dumps(v) if isinstance(v, bool) else ("" if v is None else v))' "$1" "$2"
}

# The verification block, as two parallel lists (bash 3.2 has no maps).
BK=()
BV=()
record() { BK+=("$1"); BV+=("$2"); }

# check <name> <skips expected> <command...>: one check, step 5. Stops on a
# non-zero exit, any FAIL line, no PASS line, or a SKIP count other than the one
# expected; an expected SKIP must say "REPLAY SKIPPED (no CLIPWISE_REPLAY_DIR)".
check() {
    local name="$1" want_skips="$2" rc=0 pass fail skip replay summary
    shift 2
    begin 5 "$name"
    "$@" > "$LOG" 2>&1 || rc=$?
    pass="$(count "$LOG" '^PASS[ \t]')"
    fail="$(count "$LOG" '^FAIL[ \t]')"
    skip="$(count "$LOG" '^SKIP[ \t]')"
    replay="$(awk -v s="$REPLAY_SKIP" '/^SKIP[ \t]/ && index($0, s) { n++ } END { print n + 0 }' "$LOG")"
    summary="$(lastline "$LOG")"
    say "exit=$rc pass=$pass fail=$fail skip=$skip | $summary"
    if [ "$rc" -ne 0 ]; then stop "$rc"; fi
    if [ "$fail" -ne 0 ]; then say "$fail FAIL line(s) with exit 0"; stop 1; fi
    if [ "$pass" -eq 0 ]; then say "no PASS line"; stop 1; fi
    if [ "$skip" -ne "$want_skips" ]; then say "$skip SKIP line(s), expected $want_skips"; stop 1; fi
    if [ "$replay" -ne "$skip" ]; then say "a SKIP line does not say: $REPLAY_SKIP"; stop 1; fi
    record "check $name" "exit=$rc pass=$pass fail=$fail skip=$skip | $summary"
}

# bundle_compare: every file in Resources/app against the worktree, byte for
# byte, except the two build-app.sh writes (build-info.json, package.json); every
# copy build-app.sh makes into Resources/app is present; and the control, the
# trimmed package.json, differs from the source's. Returns non-zero on any
# problem (run() stops on it).
bundle_compare() {
    local ra="$APP/Contents/Resources/app" f rel dest same=0 listed=0 bad=0 crc=0
    while IFS= read -r -d '' f; do
        rel="${f#"$ra"/}"
        case "$rel" in
            build-info.json|package.json) echo "written by build-app.sh  $rel"; continue ;;
        esac
        if [ ! -f "$APPDIR/$rel" ]; then
            echo "NO SOURCE  $rel"; bad=$((bad + 1))
        elif cmp -s "$f" "$APPDIR/$rel"; then
            echo "same       $rel"; same=$((same + 1))
        else
            echo "DIFFERS    $rel"; bad=$((bad + 1))
        fi
    done < <(find "$ra" -type f -print0)
    while IFS= read -r dest; do
        listed=$((listed + 1))
        if [ ! -e "$ra/$dest" ]; then echo "MISSING    $dest (copied by build-app.sh)"; bad=$((bad + 1)); fi
    done < <(sed -n 's|^cp \(-R \)\{0,1\}"\$APP_SRC/[^"]*" "\$C/Resources/app/\([^"]*\)"$|\2|p' "$APPDIR/build-app.sh")
    cmp -s "$ra/package.json" "$APPDIR/package.json" || crc=$?
    if [ "$crc" -eq 1 ]; then
        echo "control    package.json differs from the source's (cmp exit 1), as the trimmed one must"
    else
        echo "CONTROL FAILED: cmp exit $crc on package.json (1 expected)"; bad=$((bad + 1))
    fi
    BUNDLE_LINE="$same file(s) identical to the worktree; $listed build-app.sh copies present"
    BUNDLE_CONTROL="package.json differs from the source's (cmp exit $crc)"
    echo "$BUNDLE_LINE; $bad problem(s)"
    [ "$bad" -eq 0 ] && [ "$same" -gt 0 ] && [ "$listed" -gt 0 ]
}

# --- run folder ---------------------------------------------------------------

TMP="${TMPDIR:-/tmp}"
RUN_DIR="$(mktemp -d "${TMP%/}/clipwise-release.XXXXXX")"
mkdir "$RUN_DIR/logs"
case "$RUN_DIR/" in "$REPO"/*) echo "run folder $RUN_DIR is inside the repo" >&2; exit 1 ;; esac
echo "release-build: $MODE run of $COMMIT"
echo "script sha256: $SCRIPT_SHA"
echo "run folder: $RUN_DIR"

record "mode" "$MODE"
record "commit" "$COMMIT"
record "script" "recorder/app/release/release-build.sh"
record "script sha256" "$SCRIPT_SHA"

# --- 2. preflight -------------------------------------------------------------

begin 2 preflight
REMOTE_MAIN_LINE="$(git -C "$REPO" ls-remote origin refs/heads/main 2>> "$LOG")"
REMOTE_MAIN="${REMOTE_MAIN_LINE%%[[:space:]]*}"
say "origin refs/heads/main: $REMOTE_MAIN"
if [ "$REMOTE_MAIN" != "$COMMIT" ]; then say "the commit is not origin/main"; stop 1; fi
record "origin/main (ls-remote)" "$REMOTE_MAIN"

for t in xcrun gh meson ninja git node npm shasum cmp ditto ffmpeg; do
    if ! command -v "$t" > /dev/null; then say "missing tool: $t"; stop 1; fi
done
record "tools" "xcrun gh meson ninja present; ffmpeg (check-mic-clips test tones): $(command -v ffmpeg)"

if [ ! -x "$NODE22" ]; then say "no Node 22 at $NODE22 (server engines: node >=22 <23)"; stop 1; fi
NODE22_VERSION="$("$NODE22" --version)"
case "$NODE22_VERSION" in v22.*) ;; *) say "$NODE22 is $NODE22_VERSION, not Node 22"; stop 1 ;; esac
NODE_VERSION="$(node --version)"
say "node (plain): $NODE_VERSION; node (server checks): $NODE22_VERSION"

# The version is set by build-app.sh at build time (the UTC minute), so here no
# folder may wait for this commit; step 7 refuses a folder for the version.
shopt -s nullglob
for f in "$RELEASE_ROOT"/*/verification-build.txt; do
    if has "$f" "commit: $COMMIT"; then say "an output folder already waits for this commit: $(dirname "$f")"; stop 1; fi
done
shopt -u nullglob
say "no output folder in $RELEASE_ROOT waits for this commit"

if [ "$MODE" = full ]; then
    if [ -z "${CLIPWISE_NOTARY_PROFILE:-}" ]; then say "CLIPWISE_NOTARY_PROFILE is not set"; stop 1; fi
    say "CLIPWISE_NOTARY_PROFILE set: yes"
    record "CLIPWISE_NOTARY_PROFILE set" "yes"
else
    say "CLIPWISE_NOTARY_PROFILE: not needed (--checks-only)"
    record "CLIPWISE_NOTARY_PROFILE" "not needed (--checks-only)"
fi

if ! git -C "$REPO" cat-file -e "$COMMIT^{commit}" 2>> "$LOG"; then
    say "the commit is not here yet: fetching origin main"
    run git -C "$REPO" fetch origin main
    run git -C "$REPO" cat-file -e "$COMMIT^{commit}"
fi

# --- 3. worktree --------------------------------------------------------------

begin 3 worktree
WT="$RUN_DIR/clipwise-${COMMIT:0:12}"
run git -C "$REPO" worktree add --detach "$WT" "$COMMIT"
WT_HEAD="$(git -C "$WT" rev-parse HEAD)"
if [ "$WT_HEAD" != "$COMMIT" ]; then say "worktree HEAD is $WT_HEAD"; stop 1; fi
say "worktree: $WT at $WT_HEAD"
record "worktree" "$WT (detached at the commit)"
APPDIR="$WT/recorder/app"
SERVER="$WT/server"
ELECTRON="$APPDIR/node_modules/electron/dist/Electron.app/Contents/MacOS/Electron"

# --- 4. setup -----------------------------------------------------------------

cd "$APPDIR"
begin 4 npm-ci-recorder
run npm ci
begin 4 electron-install
run node node_modules/electron/install.js
begin 4 fix-electron-signature
run ./fix-electron-signature.sh
begin 4 electron-version
ELECTRON_PINNED="$(/usr/bin/python3 -I -c 'import json,sys; print(json.load(open(sys.argv[1]))["packages"]["node_modules/electron"]["version"])' package-lock.json)"
ELECTRON_INSTALLED="$(cat node_modules/electron/dist/version)"
say "pinned $ELECTRON_PINNED (package-lock.json), installed $ELECTRON_INSTALLED"
if [ -z "$ELECTRON_PINNED" ] || [ "$ELECTRON_PINNED" != "$ELECTRON_INSTALLED" ]; then stop 1; fi
ELECTRON_NODE="$(ELECTRON_RUN_AS_NODE=1 "$ELECTRON" --version)"
record "electron" "pinned $ELECTRON_PINNED, installed $ELECTRON_INSTALLED, its Node $ELECTRON_NODE"
record "node (plain)" "$NODE_VERSION"
record "node (server checks)" "$NODE22_VERSION"
cd "$SERVER"
begin 4 npm-ci-server
run npm ci
begin 4 worktree-clean
PORCELAIN="$(git -C "$WT" status --porcelain)"
if [ -n "$PORCELAIN" ]; then say "git status after setup is not empty:"; say "$PORCELAIN"; stop 1; fi
say "git status --porcelain: empty"
record "setup" "npm ci (recorder/app), install.js, fix-electron-signature.sh, npm ci (server): exit 0 each; git status empty"

# --- 5. checks ----------------------------------------------------------------

cd "$APPDIR"
begin 5 check-test-identity
TI_RC=0
./check-test-identity.sh > "$LOG" 2>&1 || TI_RC=$?
TI_LAST="$(lastline "$LOG")"
say "exit=$TI_RC | $TI_LAST"
if [ "$TI_RC" -ne 0 ]; then stop "$TI_RC"; fi
if [ "$TI_LAST" != "check-test-identity: passed" ]; then stop 1; fi
record "check check-test-identity" "exit=$TI_RC | $(awk '/^scanned /' "$LOG") | $TI_LAST"

for c in autostop calendar-prefill capture-files capture-payload consent day-logs filevault log-lines meetings mic-split naming-decision prompt-flow; do
    check "check-$c" 0 node "check-$c.js"
done
check check-silence-reminder 4 env -u CLIPWISE_REPLAY_DIR node check-silence-reminder.js
for c in start-gate update-gate voice-match voice-prints; do
    check "check-$c" 0 node "check-$c.js"
done
check check-detect-answer-electron 0 env ELECTRON_RUN_AS_NODE=1 "$ELECTRON" check-detect-answer.js
check check-detect-answer-node 0 node check-detect-answer.js
# Under Electron's Node only (decision 6); its plain-Node failures are listed below.
check check-capture-sign-in-electron 0 env ELECTRON_RUN_AS_NODE=1 "$ELECTRON" check-capture-sign-in.js
check check-identity-window 0 node check-identity-window.js
check check-prompt-panel 0 node check-prompt-panel.js

# The server files the app ships (build-app.sh: capture-cli, capture-recover,
# classify-capture, voice-clips, trash-marker). check-assign-voice imports
# voice-clips.ts; check-early-sidecar reads capture-cli.ts and voice-clips.ts;
# check-mic-only runs capture-cli.ts's runMicOnly (SAA-405 P2); check-mic-clips
# runs mic-clips.ts, which capture-cli.ts imports (SAA-405 P5 R2a), with test
# tones made by the ffmpeg on PATH;
# check-identity-window above runs capture-recover.ts's unfinishedCaptures. No
# database: DATABASE_URL is unset for each.
cd "$SERVER"
check server-check-assign-voice 0 env -u DATABASE_URL "$NODE22" node_modules/.bin/tsx src/pipeline/check-assign-voice.ts
check server-check-early-sidecar 0 env -u DATABASE_URL "$NODE22" node_modules/.bin/tsx src/pipeline/check-early-sidecar.ts
check server-check-mic-only 0 env -u DATABASE_URL "$NODE22" node_modules/.bin/tsx src/pipeline/check-mic-only.ts
check server-check-mic-clips 0 env -u DATABASE_URL -u FFMPEG_BIN "$NODE22" node_modules/.bin/tsx src/pipeline/check-mic-clips.ts
cd "$APPDIR"

# The diarize binary the app ships (SAA-405 P1): built here with build-app.sh's
# own command, so the binary checked is the one step 7 bundles (build-app.sh's
# swift build finds it up to date). None of its checks needs models or audio.
begin 5 diarize-build
run swift build -c release --package-path "$WT/recorder/diarize"
DIARIZE_BIN="$WT/recorder/diarize/.build/release/diarize"
if [ ! -x "$DIARIZE_BIN" ]; then say "no diarize binary at $DIARIZE_BIN"; stop 1; fi
say "built: $DIARIZE_BIN"
record "diarize build" "swift build -c release --package-path recorder/diarize: exit 0"
check diarize-check-mic-split 0 "$DIARIZE_BIN" --check-mic-split
check diarize-check-clip-exclusion 0 "$DIARIZE_BIN" --check-clip-exclusion
check diarize-check-host-print-path 0 "$DIARIZE_BIN" --check-host-print-path
check diarize-check-sidecar-embedding 0 "$DIARIZE_BIN" --check-sidecar-embedding

record "known, not run" "check-capture-sign-in under plain Node 26.11.1 fails 2 cases (decision 6): 'two matching GETs on two connections opened together: onCode runs once, and both replies are 200'; 'two-connection repeat: onRepeat runs exactly once, given nothing'"
record "not run (need a database)" "server check-trash (lib/trash-marker.ts) and check-access (classify-capture.ts, capture routes) write rows to a database"

# --- 6. --checks-only ---------------------------------------------------------

if [ "$MODE" = checks-only ]; then
    echo "checks only, no app built (diarize compiled for its checks)"
    record "build" "none: checks only, no app built (diarize compiled for its checks)"
    BLOCK_FILE="$RUN_DIR/verification-build.txt"
else

# --- 7. build and verify ------------------------------------------------------

    begin 7 build-app
    run ./build-app.sh

    begin 7 build-info
    APP="$APPDIR/dist/Clipwise.app"
    INFO="$APP/Contents/Resources/app/build-info.json"
    BI_COMMIT="$(json_field "$INFO" commit)"
    BI_DIRTY="$(json_field "$INFO" dirty)"
    VERSION="$(json_field "$INFO" version)"
    BI_ELECTRON="$(json_field "$INFO" electron_version)"
    say "commit=$BI_COMMIT dirty=$BI_DIRTY version=$VERSION electron_version=$BI_ELECTRON"
    if [ "$BI_COMMIT" != "$COMMIT" ] || [ "$BI_DIRTY" != false ] || [ -z "$VERSION" ]; then stop 1; fi
    OUT="$RELEASE_ROOT/$VERSION"
    if [ -e "$OUT" ]; then say "$OUT already exists"; stop 1; fi
    record "build-info" "commit=$BI_COMMIT dirty=$BI_DIRTY version=$VERSION electron_version=$BI_ELECTRON"

    begin 7 bundle-compare
    BUNDLE_LINE=""
    BUNDLE_CONTROL=""
    run bundle_compare
    say "$BUNDLE_LINE"
    say "control: $BUNDLE_CONTROL"
    record "bundle compare" "$BUNDLE_LINE"
    record "bundle control" "$BUNDLE_CONTROL"

    begin 7 notarize
    run ./notarize.sh
    NOTARY_APP="$(awk '/^notarytool: Clipwise-notarize\.zip id=[^ ]+ status=Accepted$/' "$LOG")"
    NOTARY_DMG="$(awk '/^notarytool: Clipwise\.dmg id=[^ ]+ status=Accepted$/' "$LOG")"
    NOTARY_ALL="$(count "$LOG" '^notarytool: ')"
    say "app: $NOTARY_APP"
    say "dmg: $NOTARY_DMG"
    if [ -z "$NOTARY_APP" ] || [ -z "$NOTARY_DMG" ] || [ "$NOTARY_ALL" -ne 2 ]; then say "expected one Accepted line each for the app and the .dmg, and no other"; stop 1; fi
    record "notarization app" "${NOTARY_APP#notarytool: }"
    record "notarization dmg" "${NOTARY_DMG#notarytool: }"

    DMG="$APPDIR/dist/Clipwise.dmg"
    ZIP="$APPDIR/dist/Clipwise-darwin-arm64-$VERSION.zip"
    shopt -s nullglob
    FFMPEG_SRC=("$APPDIR"/dist/ffmpeg-*.tar.xz)
    shopt -u nullglob
    if [ "${#FFMPEG_SRC[@]}" -ne 1 ]; then say "expected one ffmpeg-*.tar.xz in dist, found ${#FFMPEG_SRC[@]}"; stop 1; fi
    FFMPEG_TAR="${FFMPEG_SRC[0]}"
    if [ ! -f "$ZIP" ] || [ ! -f "$DMG" ]; then say "missing $ZIP or $DMG"; stop 1; fi

    begin 7 stapler-app
    run xcrun stapler validate "$APP"
    begin 7 stapler-dmg
    run xcrun stapler validate "$DMG"
    record "stapler" "app exit=0, dmg exit=0"

    begin 7 codesign-app
    run codesign --verify --deep --strict --verbose=2 "$APP"
    begin 7 codesign-dmg
    run codesign --verify --strict --verbose=2 "$DMG"
    record "codesign" "app --deep --strict exit=0, dmg --strict exit=0"

    begin 7 spctl-app
    run spctl --assess --type execute --verbose=2 "$APP"
    if ! has "$LOG" "source=Notarized Developer ID"; then say "no source=Notarized Developer ID"; stop 1; fi
    begin 7 spctl-dmg
    run spctl --assess --type open --context context:primary-signature --verbose=2 "$DMG"
    if ! has "$LOG" "source=Notarized Developer ID"; then say "no source=Notarized Developer ID"; stop 1; fi
    record "spctl" "app source=Notarized Developer ID, dmg source=Notarized Developer ID"

    begin 7 zip-unpacked
    ZT="$RUN_DIR/unzipped"
    mkdir "$ZT"
    run ditto -x -k "$ZIP" "$ZT"
    ZAPP="$ZT/Clipwise.app"
    Z_COMMIT="$(json_field "$ZAPP/Contents/Resources/app/build-info.json" commit)"
    Z_DIRTY="$(json_field "$ZAPP/Contents/Resources/app/build-info.json" dirty)"
    Z_VERSION="$(/usr/libexec/PlistBuddy -c 'Print :CFBundleShortVersionString' "$ZAPP/Contents/Info.plist")"
    say "commit=$Z_COMMIT dirty=$Z_DIRTY CFBundleShortVersionString=$Z_VERSION"
    if [ "$Z_COMMIT" != "$COMMIT" ] || [ "$Z_DIRTY" != false ] || [ "$Z_VERSION" != "$VERSION" ]; then stop 1; fi
    run xcrun stapler validate "$ZAPP"
    run codesign --verify --deep --strict "$ZAPP"
    rm -rf "$ZT"
    record "zip unpacked" "commit=$Z_COMMIT dirty=$Z_DIRTY CFBundleShortVersionString=$Z_VERSION; stapler exit=0; codesign exit=0"

    begin 7 check-release-zip
    ZS="$RUN_DIR/release-zip-scratch"
    run ./check-release-zip.sh "$APP" "$ZS"
    RZ_LAST="$(lastline "$LOG")"
    RZ_PASS="$(count "$LOG" '^PASS[ \t]')"
    RZ_FAIL="$(count "$LOG" '^FAIL[ \t]')"
    say "pass=$RZ_PASS fail=$RZ_FAIL | $RZ_LAST"
    if [ "$RZ_LAST" != "all cases as expected" ] || [ "$RZ_FAIL" -ne 0 ] || [ "$RZ_PASS" -eq 0 ]; then stop 1; fi
    rm -rf "$ZS"
    record "check-release-zip" "exit=0 pass=$RZ_PASS fail=$RZ_FAIL | $RZ_LAST"

# --- 8. assets ----------------------------------------------------------------

    begin 8 assets
    mkdir -p "$RELEASE_ROOT"
    run mkdir "$OUT"
    for a in "$ZIP" "$DMG" "$FFMPEG_TAR"; do
        run cp "$a" "$OUT/"
        run cmp "$a" "$OUT/$(basename "$a")"
    done
    cd "$OUT"
    shasum -a 256 "$(basename "$ZIP")" "$(basename "$DMG")" "$(basename "$FFMPEG_TAR")" > SHA256SUMS
    run shasum -a 256 -c SHA256SUMS
    while read -r sum name; do
        record "asset $name" "$(stat -f %z "$name") bytes, sha256 $sum"
    done < SHA256SUMS
    record "assets folder" "$OUT (SHA256SUMS: shasum -c exit=0)"
    cd "$APPDIR"
    BLOCK_FILE="$OUT/verification-build.txt"
fi

# --- 9. worktree removal ------------------------------------------------------

cd "$RUN_DIR"
begin 9 worktree-remove
PORCELAIN="$(git -C "$WT" status --porcelain)"
if [ -n "$PORCELAIN" ]; then
    say "the worktree is not clean, so it is not removed. git status --porcelain:"
    say "$PORCELAIN"
    stop 1
fi
run git -C "$REPO" worktree remove "$WT"
TE_RC=0
test -e "$WT" || TE_RC=$?
say "test -e $WT: exit=$TE_RC"
if [ "$TE_RC" -ne 1 ]; then stop 1; fi
record "worktree removed" "$WT (test -e exit=$TE_RC)"
WT=""

# --- 10. verification block ---------------------------------------------------

begin 10 verification-block
REQUIRED=(
    "mode" "commit" "script sha256" "origin/main (ls-remote)" "tools"
    "electron" "node (plain)" "node (server checks)" "setup"
    "check check-test-identity"
    "check check-autostop" "check check-calendar-prefill" "check check-capture-files"
    "check check-capture-payload" "check check-consent" "check check-day-logs"
    "check check-filevault" "check check-log-lines" "check check-meetings"
    "check check-mic-split" "check check-naming-decision" "check check-prompt-flow" "check check-silence-reminder"
    "check check-start-gate" "check check-update-gate" "check check-voice-match"
    "check check-voice-prints" "check check-detect-answer-electron"
    "check check-detect-answer-node" "check check-capture-sign-in-electron"
    "check check-identity-window" "check check-prompt-panel"
    "check server-check-assign-voice" "check server-check-early-sidecar"
    "check server-check-mic-only" "check server-check-mic-clips"
    "diarize build" "check diarize-check-mic-split" "check diarize-check-clip-exclusion"
    "check diarize-check-host-print-path" "check diarize-check-sidecar-embedding"
    "known, not run" "worktree removed"
)
if [ "$MODE" = full ]; then
    REQUIRED+=(
        "CLIPWISE_NOTARY_PROFILE set" "build-info" "bundle compare" "bundle control"
        "notarization app" "notarization dmg" "stapler" "codesign" "spctl"
        "zip unpacked" "check-release-zip" "assets folder"
    )
else
    REQUIRED+=("CLIPWISE_NOTARY_PROFILE" "build")
fi

DRAFT="$RUN_DIR/verification-build.draft"
{
    echo "===== Clipwise release-build verification ====="
    for i in "${!BK[@]}"; do echo "${BK[$i]}: ${BV[$i]}"; done
    echo "===== end ====="
} > "$DRAFT"

MISSING=""
for k in "${REQUIRED[@]}"; do
    found=""
    for i in "${!BK[@]}"; do
        if [ "${BK[$i]}" = "$k" ] && [ -n "${BV[$i]}" ]; then found=1; fi
    done
    if [ -z "$found" ]; then MISSING="$MISSING${MISSING:+, }$k"; fi
done
for i in "${!BK[@]}"; do
    if [ -z "${BV[$i]}" ]; then MISSING="$MISSING${MISSING:+, }${BK[$i]} (empty)"; fi
done

echo
cat "$DRAFT"
if [ -n "$MISSING" ]; then
    say "NOT ready to paste: empty or missing: $MISSING"
    stop 1
fi
mv "$DRAFT" "$BLOCK_FILE"
read -r BLOCK_SHA _ < <(shasum -a 256 "$BLOCK_FILE")
echo
echo "ready to paste: saved as $BLOCK_FILE (sha256 $BLOCK_SHA)"
echo "logs: $RUN_DIR/logs"
