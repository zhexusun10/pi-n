#!/bin/sh
# Each consecutive triple uses the same task once per harness. Run up to
# three independent tasks concurrently. No attempt is rerun on a failed check.
set -eu
here=$(dirname "$0")
for trio in "1" "4 7 10" "13 16 19" "22 25"; do
  pids=""
  for first in $trio; do
    python3 "$here/run.py" "$@" --first "$first" --last "$((first+2))" &
    pids="$pids $!"
  done
  status=0
  for pid in $pids; do wait "$pid" || status=$?; done
  [ "$status" -eq 0 ] || exit "$status"
done
