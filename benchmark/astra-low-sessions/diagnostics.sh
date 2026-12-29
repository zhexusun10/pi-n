#!/bin/sh
set -eu
here=$(dirname "$0")
# Optional follow-up cells only, after the initial comparison.
python3 "$here/run.py" "$@" --first 28 --last 42
