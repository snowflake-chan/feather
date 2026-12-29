#!/bin/sh
# Run from the repository root.
set -eu
version=$(node -p "require('./package.json').version")
mkdir -p "${1:?expected output directory}"
out=$(cd "$1" && pwd)
[ "$(pnpm -v)" = 10.15.0 ]
work=$(mktemp -d "$out/.build.XXXXXX")
trap 'rm -rf "$work"' EXIT
pnpm build
node scripts/pack-runtime.cjs "$work/package"
(cd "$work/package" && npm pack --ignore-scripts --silent --pack-destination "$work")
mv "$work/snowflake-chan-feather-$version.tgz" "$work/feather.tgz"
# Seed pnpm with locked resolutions, excluding workspace importers and their links.
awk '/^importers:/ { skip=1 } /^packages:/ { skip=0 } !skip' pnpm-lock.yaml > "$work/pnpm-lock.yaml"
cp test-fixtures/roundtrip.fmap "$work/demo.fmap"
(
 cd "$work"
 echo '{"private":true,"dependencies":{"@snowflake-chan/feather":"file:feather.tgz"},"pnpm":{"supportedArchitectures":{"os":["darwin","linux"],"cpu":["arm64","x64"],"libc":["glibc"]}}}' >package.json
 pnpm install --ignore-workspace --lockfile-only --no-frozen-lockfile --ignore-scripts
 pnpm install --ignore-workspace --frozen-lockfile --ignore-scripts --package-import-method=copy
 node <<'JS'
const fs = require('fs')
const integrity = require('crypto').createHash('sha512').update(fs.readFileSync('feather.tgz')).digest('base64')
if (!fs.readFileSync('pnpm-lock.yaml', 'utf8').includes('sha512-'+integrity+', tarball: file:feather.tgz'))
  throw Error('runtime/lock mismatch')
for (const target of ['darwin-arm64','linux-arm64','linux-x64']) {
  const req = require('module').createRequire(require.resolve('@snowflake-chan/feather'))
  const dir = require('path').dirname(req.resolve('isolated-vm'))
  fs.accessSync(dir+'/prebuilds/'+target+'/isolated-vm.abi127.'+(target.startsWith('linux')?'glibc.':'')+'node')
  for (const name of ['sharp-', 'sharp-libvips-'])
    fs.accessSync('node_modules/.pnpm/sharp@0.35.5/node_modules/@img/'+name+target+'/package.json')
}
JS
 COPYFILE_DISABLE=1 tar -czf runtime.tgz --exclude=.modules.yaml --exclude=.pnpm-workspace-state-v1.json node_modules demo.fmap
)
for target in darwin-arm64 linux-arm64 linux-amd64; do
 (cd cli && CGO_ENABLED=0 GOOS=${target%-*} GOARCH=${target#*-} go build -trimpath -ldflags "-s -w -X main.version=$version" -o "$work/feather-$target" .)
done
(
 cd "$work"
 shasum -a 256 runtime.tgz feather.tgz pnpm-lock.yaml feather-* > SHA256SUMS
)
sed "s/@SUMS@/$(shasum -a 256 "$work/SHA256SUMS" | cut -d' ' -f1)/;s/@VERSION@/$version/g" scripts/install.sh.in > "$work/install.sh"
mv "$work/feather.tgz" "$work/pnpm-lock.yaml" "$work"/feather-* "$work/runtime.tgz" "$work/SHA256SUMS" "$work/install.sh" "$out/"
