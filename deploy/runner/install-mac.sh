#!/usr/bin/env bash
# Installs, updates or removes the Alfred runner on the owner's Mac, as the owner's
# LaunchAgent. Run it as the owner, without root, from a checkout; running it again
# updates the program and the image and restarts the agent.
#
#   install-mac.sh --node <Node 24 binary> [--config-stdin]
#   install-mac.sh --uninstall [--purge]
#
# --config-stdin reads the pairing JSON (`pair --computer --json`) from standard input
# and writes the config (mode 0600, in a directory of mode 0700); the token appears
# nowhere else, and the config's `folders` are kept. Without it an existing config is
# kept; with neither, the program and the image are installed and the agent is not
# started. docs/computers.md and runner/README.md say what the runner enforces.

set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO="$(cd "$HERE/../.." && pwd)"

APP="$HOME/Library/Application Support/Alfred Runner"
CONFIG_FILE="$APP/config.json"
LOG_FILE="$HOME/Library/Logs/alfred-runner.log"
AGENT_DIR="$HOME/Library/LaunchAgents"
LABEL=io.damao.alfred.runner
PLIST="$AGENT_DIR/$LABEL.plist"
# The job image's tag: runner/mac/executor.ts (JOB_IMAGE) names the same one.
IMAGE=alfred-runner-job:1

die() {
  echo "install-mac.sh: $*" >&2
  exit 1
}

usage() {
  echo "usage: install-mac.sh --node <path to a Node 24 binary> [--config-stdin]" >&2
  echo "       install-mac.sh --uninstall [--purge]" >&2
  exit 2
}

node=""
config_stdin=0
uninstall=0
purge=0
while [ $# -gt 0 ]; do
  case "$1" in
    --node)
      [ $# -ge 2 ] || usage
      node="$2"
      shift 2
      ;;
    --config-stdin) config_stdin=1; shift ;;
    --uninstall) uninstall=1; shift ;;
    --purge) purge=1; shift ;;
    *) usage ;;
  esac
done
if [ "$uninstall" = 1 ]; then
  [ -z "$node" ] && [ "$config_stdin" = 0 ] || usage
else
  [ "$purge" = 0 ] && [ -n "$node" ] || usage
fi

# --- Checks: nothing is changed unless all pass ---------------------------------

[ "$(uname -s)" = Darwin ] || die "this installer is for macOS"
uid="$(id -u)"
[ "$uid" != 0 ] || die "run it as the owner, not as root: the runner is the owner's LaunchAgent"
case "$HOME" in /*) ;; *) die "HOME is not an absolute path" ;; esac
[ -d "$HOME" ] || die "HOME does not exist"

if [ "$uninstall" = 0 ]; then
  [ -f "$node" ] && [ -x "$node" ] || die "--node must be an executable file"
  case "$node" in /*) ;; *) die "--node must be an absolute path" ;; esac
  node_major="$("$node" -p 'process.versions.node.split(".")[0]' 2> /dev/null)" || die "--node does not run"
  [ "$node_major" = 24 ] || die "--node must be Node 24 (found ${node_major})"
  [ -d "$REPO/runner/mac" ] && [ -f "$HERE/install-mac.sh" ] || die "run it from a checkout that has runner/ and deploy/runner/"
  command -v container > /dev/null || die "the container program is not installed (Apple's container, https://github.com/apple/container)"
  container system status > /dev/null 2>&1 || die "the container system service is not running; start it first with: container system start"
fi

agent_stopped() {
  # `bootout` returns before the agent has gone, and the agent is given 30 s (ExitTimeOut) to stop its jobs: wait until launchd no longer knows it.
  local waited=0
  while launchctl print "gui/$uid/$LABEL" > /dev/null 2>&1 && [ "$waited" -lt 450 ]; do
    sleep 0.1
    waited=$((waited + 1))
  done
}

stop_agent() {
  launchctl bootout "gui/$uid/$LABEL" > /dev/null 2>&1 || true
  agent_stopped
}

# --- Uninstall --------------------------------------------------------------------

if [ "$uninstall" = 1 ]; then
  stop_agent
  rm -f "$PLIST"
  rm -rf "$APP/runner" "$APP/work"
  if command -v container > /dev/null && container system status > /dev/null 2>&1; then
    # The containers of any runner of this Mac: the names the runner gives its jobs.
    container list --all --quiet 2> /dev/null | grep -E '^alfred-[0-9a-f]{12}-[0-9a-f]{16}$' | while IFS= read -r name; do
      container delete --force "$name" > /dev/null 2>&1 || echo "install-mac.sh: could not remove the container $name" >&2
    done || true
    container image delete "$IMAGE" > /dev/null 2>&1 || true
  else
    echo "install-mac.sh: the container system service is not running, so the image $IMAGE and any job containers were not removed; start it and run --uninstall again" >&2
  fi
  if [ "$purge" = 1 ]; then
    rm -rf "$APP"
    rm -f "$LOG_FILE"
    echo "install-mac.sh: removed the runner, its config and its log"
  else
    echo "install-mac.sh: removed the runner; kept $APP/config.json and the log (--purge removes them)"
  fi
  exit 0
fi

# --- Install or update ------------------------------------------------------------

app_is_new=0
[ -d "$APP" ] || app_is_new=1
install -d -m 0700 "$APP" "$APP/work"

if [ "$config_stdin" = 1 ]; then
  # The pairing JSON travels on standard input only; one that does not validate stops the script before anything else changes.
  if ! "$node" "$REPO/runner/mac/write-config.ts" "$CONFIG_FILE" "$APP/work" "$APP"; then
    if [ "$app_is_new" = 1 ]; then rmdir "$APP/work" "$APP" 2> /dev/null || true; fi
    exit 1
  fi
  chmod 0600 "$CONFIG_FILE"
fi

mkdir -p "$HOME/Library/Logs" "$AGENT_DIR"

# The image first: a build that fails leaves the installed program as it was.
container build --tag "$IMAGE" --file "$REPO/runner/mac/Containerfile" "$REPO/runner" || die "the job image could not be built"
# What the image holds: the browser's version as the image reports it. A failure to ask is not a failed install: it says unknown.
browser_version="$(container run --rm --entrypoint /usr/bin/chromium-headless-shell "$IMAGE" --version < /dev/null 2> /dev/null)" || browser_version=""
browser_version="${browser_version%%$'\n'*}"
echo "install-mac.sh: the job image's browser is ${browser_version:-unknown}"

# The program is replaced as a whole: a stale file of an older version does not stay.
staged="$(mktemp -d "$APP/.stage.XXXXXX")"
trap 'rm -rf "$staged"' EXIT
(cd "$REPO/runner" && find . -type f -name '*.ts' ! -name '*.test.ts' -print0 | while IFS= read -r -d '' file; do
  mkdir -p "$staged/runner/$(dirname "$file")"
  cp "$file" "$staged/runner/$file"
done)
stop_agent
rm -rf "$APP/runner.old"
if [ -d "$APP/runner" ]; then mv "$APP/runner" "$APP/runner.old"; fi
mv "$staged/runner" "$APP/runner"
rm -rf "$APP/runner.old"

"$node" "$REPO/runner/mac/print-agent-plist.ts" "$node" "$APP" "$LOG_FILE" > "$PLIST.new"
[ -s "$PLIST.new" ] || { rm -f "$PLIST.new"; die "the agent's property list came out empty"; }
mv "$PLIST.new" "$PLIST"

if [ -f "$CONFIG_FILE" ]; then
  launchctl bootstrap "gui/$uid" "$PLIST"
  echo "install-mac.sh: installed; the runner is running (log: $LOG_FILE)"
else
  echo "install-mac.sh: installed; the runner is not started, because $CONFIG_FILE does not exist (run again with --config-stdin)"
fi
