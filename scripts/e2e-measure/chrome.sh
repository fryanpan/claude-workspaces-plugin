#!/usr/bin/env bash
# Temporary measurement: Chrome with its --disable-features merged, plus the arm's flags. Removed before merge.
features=$E2E_FEATURES
args=()
for a in "$@"; do
  case "$a" in
    --disable-features=*) features="$features,${a#*=}" ;;
    --headless=new) if [ -n "$E2E_SHELL" ]; then args+=(--headless --no-sandbox $E2E_SITES); else args+=("$a"); fi ;;
    *) args+=("$a") ;;
  esac
done
[ -n "$E2E_JS" ] && args=("--js-flags=$E2E_JS" "${args[@]}")
exec "${E2E_SHELL:-/usr/bin/google-chrome-stable}" "--disable-features=$features" "${args[@]}"
