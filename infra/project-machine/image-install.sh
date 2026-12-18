#!/bin/sh
# The image build's `bun install`, with a time limit and two more tries.
#
# It normally takes under 30 seconds. On 18 Dec it hung in all four projects'
# builds at once (they share one Depot builder), until the jobs' 30-minute
# limit cancelled them and no machine got the image. Why it hung is not known.
#
# A killed install can leave half-written packages that the next one would take
# as installed, so each retry starts without them.
set -eu

LIMIT=${IMAGE_INSTALL_SECONDS:-180}

for try in 1 2 3; do
  code=0
  timeout -k 10 "$LIMIT" bun install --frozen-lockfile || code=$?
  [ "$code" -eq 0 ] && exit 0
  # 124 is a timeout, 137 one that had to be killed. Anything else, such as a
  # lockfile that does not match, fails the same way every time.
  case $code in 124 | 137) ;; *) exit "$code" ;; esac
  echo "bun install did not finish in ${LIMIT}s (try $try of 3)" >&2
  find . -name node_modules -type d -prune -exec rm -rf {} +
done
exit 1
