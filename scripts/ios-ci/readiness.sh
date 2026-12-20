#!/bin/bash
set -euo pipefail

test "$SIMQ_DEVICE" = "$1"
test "$SIMQ_SLOT" = 1 || test "$SIMQ_SLOT" = 2
stable=0
previous=""
while ((stable < 5)); do
  before=$SECONDS
  apps=$(
    "$2" simctl listapps "$1" |
      /usr/bin/plutil -convert xml1 -o - - |
      /usr/bin/grep "<key>com[.]apple[.]" |
      /usr/bin/sort
  )
  test -n "$apps"
  elapsed=$((SECONDS - before))
  if ((elapsed > 3)); then
    stable=0
  elif [[ "$apps" != "$previous" ]]; then
    stable=1
  else
    stable=$((stable + 1))
  fi
  previous=$apps
  printf 'sample %d %d\n' "$stable" "$elapsed"
  if ((stable < 5)); then /bin/sleep 5; fi
done
printf '%s\n' "$SIMQ_SLOT"
