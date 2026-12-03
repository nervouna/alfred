#!/usr/bin/env bash
# Installs, updates or removes the Alfred runner on a Linux machine with systemd.
# Run as root on the machine; running it again updates the files and restarts.
#
#   install.sh --node <Node 24 binary> [--config-stdin] [--browser <absolute path>|none]
#   install.sh --uninstall [--purge]
#
# --config-stdin reads the pairing JSON (`pair --computer --json`) from standard
# input and writes /etc/alfred-runner/config.json; the token appears nowhere
# else. Without it an existing config is kept; with neither, the units are
# installed and the service is not started. docs/computers.md and runner/README.md
# say what the units enforce.
#
# --browser names the headless browser that alfred-browse runs (the distribution's
# chromium-headless-shell, for one); the script installs no package. It must be an
# executable that answers --version. Without the flag the browser of an earlier run
# is kept; `--browser none` forgets it, and alfred-browse then says that no browser
# is installed (exit 4).

set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO="$(cd "$HERE/../.." && pwd)"

INSTALL_DIR=/opt/alfred-runner
CONFIG_DIR=/etc/alfred-runner
CONFIG_FILE=$CONFIG_DIR/config.json
STATE_DIR=/var/lib/alfred-runner
WORK_ROOT=/var/lib/alfred-work
UNIT_DIR=/etc/systemd/system
RUNNER_USER=alfred-runner
JOB_USER=alfred-observe
UNITS=(alfred-runner.service alfred-job-observe.socket alfred-job-observe@.service alfred-jobs.slice)

die() {
  echo "install.sh: $*" >&2
  exit 1
}

usage() {
  echo "usage: install.sh --node <path to a Node 24 binary> [--config-stdin] [--browser <absolute path>|none]" >&2
  echo "       install.sh --uninstall [--purge]" >&2
  exit 2
}

node=""
browser=""
browser_given=0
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
    --browser)
      [ $# -ge 2 ] || usage
      browser="$2"
      browser_given=1
      shift 2
      ;;
    --config-stdin) config_stdin=1; shift ;;
    --uninstall) uninstall=1; shift ;;
    --purge) purge=1; shift ;;
    *) usage ;;
  esac
done
if [ "$uninstall" = 1 ]; then
  [ -z "$node" ] && [ "$config_stdin" = 0 ] && [ "$browser_given" = 0 ] || usage
else
  [ "$purge" = 0 ] && [ -n "$node" ] || usage
fi

# --- Checks: nothing is changed unless all pass ---------------------------------

[ "$(id -u)" = 0 ] || die "run as root"
command -v systemctl > /dev/null || die "systemd is required"
systemd_version="$(systemctl --version | awk 'NR==1 { print $2 }')"
[ "${systemd_version:-0}" -ge 252 ] 2> /dev/null || die "systemd 252 or later is required (found ${systemd_version:-none})"
[ "$(stat -fc %T /sys/fs/cgroup)" = cgroup2fs ] || die "cgroup v2 is required"

if [ "$uninstall" = 0 ]; then
  [ -x /usr/bin/setpriv ] || die "setpriv (util-linux) is required at /usr/bin/setpriv"
  getent group systemd-journal > /dev/null || die "the group systemd-journal does not exist"
  [ -f "$node" ] && [ -x "$node" ] || die "--node must be an executable file"
  node_major="$("$node" -p 'process.versions.node.split(".")[0]' 2> /dev/null)" || die "--node does not run"
  [ "$node_major" = 24 ] || die "--node must be Node 24 (found ${node_major})"
  [ -d "$REPO/runner" ] && [ -f "$HERE/alfred-runner.service" ] || die "run it from a checkout that has runner/ and deploy/runner/"

  # The browser: the flag, else the one an earlier run kept, else none.
  if [ "$browser_given" = 0 ] && [ -f "$INSTALL_DIR/browser" ]; then
    browser="$(cat "$INSTALL_DIR/browser")"
  fi
  [ "$browser" != none ] || browser=""
  if [ -n "$browser" ]; then
    case "$browser" in /*) ;; *) die "--browser must be an absolute path, or none" ;; esac
    [ -f "$browser" ] && [ -x "$browser" ] || die "--browser must be an executable file ($browser)"
    browser_version="$(timeout 30 "$browser" --version 2> /dev/null)" || die "--browser does not answer --version"
    [ -n "$browser_version" ] || die "--browser does not answer --version"
  fi
fi

# --- Uninstall --------------------------------------------------------------------

if [ "$uninstall" = 1 ]; then
  systemctl disable --now alfred-runner.service alfred-job-observe.socket 2> /dev/null || true
  # Job instances still running go with their socket; stop what is left by name.
  systemctl stop 'alfred-job-observe@*.service' 2> /dev/null || true
  systemctl stop alfred-jobs.slice 2> /dev/null || true
  for unit in "${UNITS[@]}"; do rm -f "$UNIT_DIR/$unit"; done
  systemctl daemon-reload
  systemctl reset-failed 2> /dev/null || true
  rm -rf "$INSTALL_DIR" /run/alfred-runner
  if [ "$purge" = 1 ]; then
    rm -rf "$CONFIG_DIR" "$STATE_DIR" "$WORK_ROOT"
    for user in "$RUNNER_USER" "$JOB_USER"; do
      if id "$user" > /dev/null 2>&1; then userdel "$user" 2> /dev/null || true; fi
      if getent group "$user" > /dev/null; then groupdel "$user" 2> /dev/null || true; fi
    done
    echo "install.sh: removed the runner, its config, its work root and its users"
  else
    echo "install.sh: removed the runner; kept $CONFIG_DIR, $WORK_ROOT and the users (--purge removes them)"
  fi
  exit 0
fi

# --- Install or update ------------------------------------------------------------

for user in "$RUNNER_USER" "$JOB_USER"; do
  id "$user" > /dev/null 2>&1 || useradd --system --user-group --no-create-home --home-dir /nonexistent --shell /usr/sbin/nologin "$user"
done

install -d -m 0755 -o root -g root "$INSTALL_DIR" "$INSTALL_DIR/runner"
install -d -m 0700 -o "$RUNNER_USER" -g "$RUNNER_USER" "$CONFIG_DIR" "$STATE_DIR"
install -d -m 0755 -o "$RUNNER_USER" -g "$RUNNER_USER" "$WORK_ROOT"

if [ "$config_stdin" = 1 ]; then
  # The pairing JSON travels on standard input only; a pairing that does not validate stops the script before any program file changes.
  "$node" "$REPO/runner/linux/write-config.ts" "$CONFIG_FILE" "$WORK_ROOT"
  chown "$RUNNER_USER:$RUNNER_USER" "$CONFIG_FILE"
  chmod 0600 "$CONFIG_FILE"
fi

# The files are replaced as a whole: a stale file of an older version does not stay.
staged="$(mktemp -d "$INSTALL_DIR/.stage.XXXXXX")"
trap 'rm -rf "$staged"' EXIT
chmod 0755 "$staged"
(cd "$REPO/runner" && find . -type f -name '*.ts' ! -name '*.test.ts' -print0 | while IFS= read -r -d '' file; do
  install -D -m 0644 -o root -g root "$file" "$staged/runner/$file"
done)
install -m 0755 -o root -g root "$node" "$staged/node"
rm -rf "$INSTALL_DIR/runner.old"
mv "$INSTALL_DIR/runner" "$INSTALL_DIR/runner.old"
mv "$staged/runner" "$INSTALL_DIR/runner"
mv -f "$staged/node" "$INSTALL_DIR/node"
rm -rf "$INSTALL_DIR/runner.old"

# The launcher of the browser program: root's, naming the browser it runs, or saying there is none.
# The path goes in single quotes, with each quote inside it written as '\''.
install -d -m 0755 -o root -g root "$staged/bin"
{
  echo '#!/bin/sh'
  echo '# Written by install.sh; running install.sh again replaces it.'
  if [ -n "$browser" ]; then
    quote="'"
    printf "ALFRED_BROWSE_BROWSER='%s'\n" "${browser//$quote/$quote\\$quote$quote}"
    echo 'export ALFRED_BROWSE_BROWSER'
    echo "exec $INSTALL_DIR/node $INSTALL_DIR/runner/browser/main.ts \"\$@\""
  else
    echo "echo 'alfred-browse: no browser is installed on this computer' >&2"
    echo 'exit 4'
  fi
} > "$staged/bin/alfred-browse"
chmod 0755 "$staged/bin/alfred-browse"
chown root:root "$staged/bin/alfred-browse"
rm -rf "$INSTALL_DIR/bin.old"
if [ -d "$INSTALL_DIR/bin" ]; then mv "$INSTALL_DIR/bin" "$INSTALL_DIR/bin.old"; fi
mv "$staged/bin" "$INSTALL_DIR/bin"
rm -rf "$INSTALL_DIR/bin.old"
if [ -n "$browser" ]; then
  printf '%s\n' "$browser" > "$INSTALL_DIR/browser"
  chmod 0644 "$INSTALL_DIR/browser"
else
  rm -f "$INSTALL_DIR/browser"
fi

for unit in "${UNITS[@]}"; do install -m 0644 -o root -g root "$HERE/$unit" "$UNIT_DIR/$unit"; done
systemctl daemon-reload

systemctl enable alfred-job-observe.socket > /dev/null
systemctl restart alfred-job-observe.socket
if [ -f "$CONFIG_FILE" ]; then
  systemctl enable alfred-runner.service > /dev/null
  systemctl restart alfred-runner.service
  echo "install.sh: installed; the runner is running"
else
  systemctl enable alfred-runner.service > /dev/null
  echo "install.sh: installed; the runner is not started, because $CONFIG_FILE does not exist (run again with --config-stdin)"
fi
