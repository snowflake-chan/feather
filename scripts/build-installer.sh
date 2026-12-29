#!/bin/sh
# Run from the repository root with the matching Boxie feed directory.
set -eu
version=$(node -p "require('./package.json').version")
feed=$(cd "${1:?expected directory containing feather.tgz and pnpm-lock.yaml}" && pwd)
mkdir -p "${2:?expected output directory}"
out=$(cd "$2" && pwd)
[ "$(pnpm -v)" = 10.15.0 ]
work=$(mktemp -d "$out/.build.XXXXXX")
trap 'rm -rf "$work"' EXIT
cp "$feed/feather.tgz" "$feed/pnpm-lock.yaml" "$work/"
cp test-fixtures/roundtrip.fmap "$work/demo.fmap"
(
 cd "$work"
 # The original Boxie lock has stale version metadata but the correct integrity.
 tar -xOzf feather.tgz package/package.json > manifest.json
 node - "$version" <<'JS'
const fs = require('fs'), crypto = require('crypto'), pkg = require('./manifest.json')
const version = process.argv[2]
const integrity = crypto.createHash('sha512').update(fs.readFileSync('feather.tgz')).digest('base64')
const lock = fs.readFileSync('pnpm-lock.yaml','utf8')
if (pkg.name !== '@snowflake-chan/feather' || pkg.version !== version ||
    !lock.includes('sha512-'+integrity+', tarball: file:feather.tgz')) throw Error('runtime/lock mismatch')
fs.writeFileSync('pnpm-lock.yaml', lock.replace(/(tarball: file:feather\.tgz}\n    version: )0\.1\.1\n/, '$1'+version+'\n'))
JS
 echo '{"private":true,"dependencies":{"@snowflake-chan/feather":"file:feather.tgz"},"pnpm":{"supportedArchitectures":{"os":["darwin","linux"],"cpu":["arm64","x64"],"libc":["glibc"]}}}' >package.json
 pnpm install --store-dir "$work/store" --ignore-workspace --frozen-lockfile --ignore-scripts --package-import-method=copy
 node - "$version" <<'JS'
const fs = require('fs')
const root = 'node_modules/@snowflake-chan/feather/'
// Older feeds shipped stale literals. Current builds read the package manifest directly.
if (fs.readFileSync(root+'daemon/dist/main.js','utf8').includes('featherd 0.1.1')) {
  for (const [file,old] of [['daemon/dist/main.js','featherd 0.1.1'],['daemon/dist/daemon.js',"const VERSION = '0.1.1'"],['engine/dist/src/createServer.js',"BOX_ENGINE_VERSION || '0.1.1'"]]) {
    const src = fs.readFileSync(root+file,'utf8')
    if (!src.includes(old)) throw Error('unexpected version in '+file)
    fs.writeFileSync(root+file,src.replace(old,old.replace('0.1.1',process.argv[2])))
  }
}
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
 shasum -a 256 runtime.tgz feather-* > SHA256SUMS
)
sed "s/@SUMS@/$(shasum -a 256 "$work/SHA256SUMS" | cut -d' ' -f1)/;s/@VERSION@/$version/g" scripts/install.sh.in > "$work/install.sh"
mv "$work"/feather-* "$work/runtime.tgz" "$work/SHA256SUMS" "$work/install.sh" "$out/"
