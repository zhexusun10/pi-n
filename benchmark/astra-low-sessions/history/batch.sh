#!/bin/sh
set -eu
here=$(dirname "$0")
# One clean process for each harness per round.
for first in 1 4 7; do
  pids=""
  for n in "$first" "$((first+1))" "$((first+2))"; do
    python3 -B "$here/../run.py" "$@" --first "$n" --last "$n" &
    pids="$pids $!"
  done
  status=0
  for pid in $pids; do wait "$pid" || status=$?; done
  [ "$status" -eq 0 ] || exit "$status"
done
