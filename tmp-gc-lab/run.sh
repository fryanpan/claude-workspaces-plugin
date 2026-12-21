#!/usr/bin/env bash
# Temporary.
set -uo pipefail
cd "$(dirname "$0")"
for target in 700 1200; do
  for method in gc-true fullGC; do
    bun pause.ts "$target" garbage "$method" 20 || echo "failed $target $method"
  done
done
