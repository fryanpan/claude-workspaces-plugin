#!/bin/sh
# The image build's browser bundles, each with a time limit and two more tries,
# as image-install.sh does for the install.
#
# A bundle normally takes seconds. On 18 Dec, with four projects' builds on the
# one shared builder, a bundle that followed a finished install never ended and
# held three of the jobs until their 30-minute limit. Each build script starts by
# deleting its own output folder, so a second try needs no cleanup.
#
# Usage: image-bundle.sh <build script>...
set -eu

LIMIT=${IMAGE_BUNDLE_SECONDS:-180}

for script in "$@"; do
  for try in 1 2 3; do
    code=0
    timeout -k 10 "$LIMIT" bun run "$script" || code=$?
    [ "$code" -eq 0 ] && continue 2
    # 124 is a timeout, 137 one that had to be killed. Any other failure is the
    # script's own and would repeat.
    case $code in 124 | 137) ;; *) exit "$code" ;; esac
    echo "$script did not finish in ${LIMIT}s (try $try of 3)" >&2
  done
  exit 1
done
