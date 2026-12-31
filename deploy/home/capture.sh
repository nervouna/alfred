#!/usr/bin/env bash
set -euo pipefail
umask 077

if [[ $# -lt 2 || $# -gt 3 || ( $# -eq 3 && $3 != --home ) ]]; then
  echo "Expected a stopped source, a new restore directory and optionally --home." >&2
  exit 2
fi
script="$(cd "$(dirname "$0")" && pwd -P)"
reader="$script/../../src/home/cutover/snapshot.ts"
source_root="$(realpath -e -- "$1")"
target="$(realpath -m -- "$2")"
[[ -n "${RESTIC_REPOSITORY:-}" && -n "${RESTIC_PASSWORD_FILE:-}" ]]
[[ "$source_root" == "$1" && "$target" == "$2" && "$source_root" != / ]]
[[ ! -e "$target" && ! -L "$target" && "$target" != "$source_root/"* ]]
members=(state workspace workbench-app)
scope=()
if [[ $# -eq 3 ]]; then
  members+=(home)
  scope+=(--home)
fi

inspect() {
  env -i PATH="$PATH" node "$reader" "$@"
}

before="$(inspect inspect "$source_root" "${scope[@]}")"
mkdir -m 700 -- "$target"
snapshot="$(
  cd "$source_root"
  restic backup --json --quiet -- "${members[@]}" 2>/dev/null |
    env -i PATH="$PATH" node --input-type=module -e '
      import { createInterface } from "node:readline";
      const ids = [];
      for await (const line of createInterface({ input: process.stdin })) {
        const record = JSON.parse(line);
        if (record.message_type === "summary") ids.push(record.snapshot_id);
      }
      if (ids.length !== 1 || !/^[0-9a-f]{64}$/.test(ids[0])) process.exit(1);
      console.log(ids[0]);
    '
)" || { echo "The complete snapshot was not confirmed." >&2; exit 1; }
restic check --read-data >/dev/null 2>&1 || { echo "Backup verification failed." >&2; exit 1; }
restic restore "$snapshot" --verify --target "$target" >/dev/null 2>&1 || { echo "Restore failed." >&2; exit 1; }
after="$(inspect compare "$source_root" "$target" "${scope[@]}")"
[[ "$before" == "$after" ]] || { echo "The source changed." >&2; exit 1; }
printf '{"snapshot":"%s","verified":%s}\n' "$snapshot" "$after"
