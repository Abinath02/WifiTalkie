#!/usr/bin/env bash
# Runs a command. When it fails, its error lines become an annotation on the GitHub run, which
# (unlike the log) can be read without signing in.
# Usage: annotate.sh "title" command args...
set -uo pipefail
title="$1"
shift
log="$(mktemp)"
"$@" 2>&1 | tee "$log"
code="${PIPESTATUS[0]}"
if [ "$code" -ne 0 ]; then
  found="$(grep -E 'error:|Error:|\[!\]|npm error|Undefined symbol|ld: |failed' "$log" | sort -u | head -n 60)"
  text="$(printf '%s\n--- last lines\n%s' "$found" "$(tail -n 25 "$log")" | cut -c1-400 | head -c 30000)"
  text="${text//'%'/%25}"
  text="${text//$'\r'/}"
  text="${text//$'\n'/%0A}"
  echo "::error title=$title failed ($code)::$text"
fi
exit "$code"
