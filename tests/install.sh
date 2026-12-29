#!/bin/sh
set -eu
version=$(awk -F '"' '/"version":/ {print $4; exit}' "$(dirname "$0")/../package.json")
test -n "$version"
cd "${1:?pass the generated release directory}"
export HOME=$(mktemp -d /tmp/feather.XXXXXXXX)
export FEATHER_AUTOSTART=0
export SHELL=/bin/bash
unset ZDOTDIR XDG_CONFIG_HOME
export FEATHER_RELEASE_BASE="file://$PWD"
export FEATHER_PREFIX="$HOME/local install"

unset FEATHER_SOCKET FEATHER_DATA_ROOT FEATHER_DATA_DIR
echo "Test HOME: $HOME"
sh install.sh
. "$HOME/.bashrc"
test "$(command -v feather)" = "$FEATHER_PREFIX/bin/feather"
test "$(feather --version)" = "feather $version"
test "$(featherd --version)" = "featherd $version"
featherd --port 0 >"$HOME/server.log" 2>&1 &
pid=$!
trap 'kill -TERM "$pid"; wait "$pid"' EXIT
for i in $(seq 1 100); do
 if feather ps >/dev/null 2>&1; then break; fi
 sleep 0.1
done
feather up "$FEATHER_PREFIX/bin/demo.fmap" --name demo
feather ps
url=$(feather --json ps | node -pe 'JSON.parse(require("fs").readFileSync(0,"utf8")).data[0].url')
check() {
 test "$(curl -fsS -o /dev/null -w '%{http_code}' "${url%/}/api/health-check")" = 200
}
check
old=$(readlink "$FEATHER_PREFIX/bin")
curl -fsSL "$FEATHER_RELEASE_BASE/install.sh" | sh
test "$(grep -c '^# >>> Feather PATH >>>' "$HOME/.bashrc")" = 1
cp SHA256SUMS "$HOME/"
for cli in feather-*; do echo bad >"$HOME/$cli"; done
if FEATHER_RELEASE_BASE="file://$HOME" sh install.sh; then exit 1; fi
test "$old" = "$(readlink "$FEATHER_PREFIX/bin")"
test "$(find "$FEATHER_PREFIX" -type d -name 'release.????????' | wc -l)" -eq 1
check
feather stop demo
feather load --replace "$FEATHER_PREFIX/bin/demo.fmap"
feather maps
