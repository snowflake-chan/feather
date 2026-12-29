#!/bin/sh
# Uses the actual user manager and HOME. Only run on a fresh hosted runner.
set -eu
test "${RUNNER_ENVIRONMENT:-}" = github-hosted
test ! -e "$HOME/.config/systemd/user/featherd.service"
cd "$1"
export FEATHER_RELEASE_BASE="file://$PWD" FEATHER_MODIFY_PATH=0 FEATHER_AUTOSTART=1
export FEATHER_PREFIX="$RUNNER_TEMP/systemd install"
export PATH="$FEATHER_PREFIX/bin:$PATH"
trap 'systemctl --user disable --now featherd.service' EXIT
sh install.sh
systemctl --user is-enabled featherd.service
systemctl --user is-active featherd.service
systemctl --user restart featherd.service
for i in $(seq 1 100); do
  if feather ps >/dev/null 2>&1; then break; fi
  sleep 0.2
done
feather up "$FEATHER_PREFIX/bin/demo.fmap" --name demo
feather ps
feather stop demo
