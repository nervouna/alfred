#!/usr/bin/env bash
# A squash merge makes the PR title the commit message, so the title must read as one:
# a plain imperative sentence ("Add …"), no type prefix such as "feat:" or "fix(app):", no trailing period.
# Reads the title from $TITLE.
set -euo pipefail
fail() { echo "::error::PR title \"$TITLE\": $1. Write a plain imperative sentence, e.g. \"Add …\"."; exit 1; }
if printf '%s' "$TITLE" | grep -Eq '^[A-Za-z]+(\([^)]*\))?!?: '; then fail "drop the type prefix"; fi
if ! printf '%s' "$TITLE" | grep -Eq '^[A-Z]'; then fail "start with a capital letter"; fi
if printf '%s' "$TITLE" | grep -Eq '\.$'; then fail "end without a period"; fi
