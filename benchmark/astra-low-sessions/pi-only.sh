#!/bin/sh
# Run nine stock Pi sessions. Use a different private directory from the defaults.
set -eu
here=$(dirname "$0")
pids=""
for i in 43 44 45; do
  ( for n in "$i" "$((i + 3))" "$((i + 6))"; do
      python3 -B "$here/run.py" "$@" --first "$n" --last "$n"
    done ) &
  pids="$pids $!"
done
status=0
for pid in $pids; do wait "$pid" || status=$?; done
exit "$status"
