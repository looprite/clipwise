#!/bin/bash
# No check names the installed app's identity (SAA-264 R1).
#
# A check or test run never uses the installed app's identity: not its app name,
# not its keychain item, not its support folder (project CLAUDE.md). This scans
# every check-* file beside it for the installed app's keychain items, its
# support folder and its bundle path, and fails on any hit not listed below.
# It reads only those files.
#
# Usage: recorder/app/check-test-identity.sh
#
# Exit 0 when there is no unlisted hit and every listed exception still matches
# a line; 1 otherwise. Every hit is printed with file:line.

set -uo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
SELF="$(basename "$0")"

# What names the installed identity: fixed strings, matched without regard to case.
PATTERNS=(
    "clipwise-recorder Safe Storage"
    "Clipwise Safe Storage"
    "Application Support/Clipwise"
    "Application Support', 'Clipwise"
    "/Applications/Clipwise.app"
)

# Allowed hits, one per line: file|a fixed part of the line|why. A hit is
# allowed only when its line contains that part exactly.
EXCEPTIONS=(
    "check-consent.js|const INSTALLED_APP = '/Applications/Clipwise.app';|a match against main.js's source text; nothing is opened"
    "check-consent.js|the installed build-info is read from /Applications/Clipwise.app|a case's title; nothing is opened"
    "check-consent.js|appPath: '/Applications/Clipwise.app'|an argument to the pure setup.updateBlocker/noteAt; nothing is opened"
    "check-consent.js|this account can't replace /Applications/Clipwise.app\"|the tray text noteAt is expected to return; nothing is opened"
    "check-consent.js|nw.body === \"/Applications/Clipwise.app|the body noteAt is expected to return; nothing is opened"
    "check-autostop.js|const BIN = '/Applications/Clipwise.app/Contents/Resources/bin/';|builds made-up ps lines for the parser; nothing is opened"
    "check-update-gate.js|const RES = '/Applications/Clipwise.app/Contents/Resources';|builds made-up ps text for pipelineProcesses; nothing is opened"
    "check-update-gate.js|const EXEC = '/Applications/Clipwise.app/Contents/MacOS/Clipwise';|builds made-up ps text for pipelineProcesses; nothing is opened"
    "check-update-gate.js|const OUTDIR = '/Users/x/Library/Application Support/clipwise/recordings';|an invented home in made-up ps text; nothing is opened"
    "check-silence-reminder.js|const INSTALLED_SUPPORT = path.join(os.homedir(), 'Library', 'Application Support', 'clipwise')|the folder CLIPWISE_REPLAY_DIR is refused inside; never read"
)

GREP_ARGS=()
for p in "${PATTERNS[@]}"; do GREP_ARGS+=(-e "$p"); done

used=()
for i in "${!EXCEPTIONS[@]}"; do used[$i]=0; done

scanned=0
allowed=0
fails=0
for f in "$HERE"/check-*; do
    name="$(basename "$f")"
    [ "$name" = "$SELF" ] && continue
    [ -f "$f" ] || continue
    scanned=$((scanned + 1))
    out="$(grep -n -i -F "${GREP_ARGS[@]}" "$f")"
    rc=$?
    if [ "$rc" -gt 1 ]; then
        echo "ERROR    $name: grep exit $rc"
        fails=$((fails + 1))
        continue
    fi
    [ -n "$out" ] || continue
    while IFS= read -r hit; do
        num="${hit%%:*}"
        text="${hit#*:}"
        ok=""
        for i in "${!EXCEPTIONS[@]}"; do
            e="${EXCEPTIONS[$i]}"
            efile="${e%%|*}"
            rest="${e#*|}"
            epart="${rest%%|*}"
            ewhy="${rest#*|}"
            if [ "$efile" = "$name" ]; then
                case "$text" in
                    *"$epart"*) ok="$ewhy"; used[$i]=1 ;;
                esac
            fi
            [ -n "$ok" ] && break
        done
        if [ -n "$ok" ]; then
            echo "ALLOWED  $name:$num — $ok"
            allowed=$((allowed + 1))
        else
            echo "HIT      $name:$num:$text"
            fails=$((fails + 1))
        fi
    done <<< "$out"
done

for i in "${!EXCEPTIONS[@]}"; do
    if [ "${used[$i]}" -eq 0 ]; then
        e="${EXCEPTIONS[$i]}"
        echo "STALE    exception for ${e%%|*} matches no line: ${e##*|}"
        fails=$((fails + 1))
    fi
done

if [ "$scanned" -eq 0 ]; then
    echo "ERROR    no check-* files found beside $SELF"
    fails=$((fails + 1))
fi

echo
echo "scanned $scanned check file(s): $allowed allowed, $fails not allowed"
if [ "$fails" -eq 0 ]; then echo "check-test-identity: passed"; else echo "check-test-identity: FAILED"; fi
[ "$fails" -eq 0 ]
