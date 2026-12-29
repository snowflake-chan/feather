const fs = require('node:fs')
const path = require('node:path')
const { createRequire } = require('node:module')
const { version, engines } = require('../package.json')
const out = process.argv[2]
const dependencies = {}
const workspace = /require(?:\.resolve)?\((['"])((?:@box\/|@feather\/|feather-engine)[^'"]*)\1\)/g

// Resolve through pnpm's workspace links before flattening into a single npm package.
function copy(file) {
  const dst = path.join(out, file)
  fs.mkdirSync(path.dirname(dst), { recursive: true })
  if (!file.endsWith('.js')) return fs.copyFileSync(file, dst)
  const req = createRequire(path.resolve(file))
  const code = fs.readFileSync(file, 'utf8').replace(workspace, (match, quote, id) => {
    const target = req.resolve(id)
    if (!target.startsWith(process.cwd() + '/') || target.includes('/node_modules/')) {
      throw Error('Unexpected workspace target: ' + target)
    }
    return match.replace(id, './' + path.relative(path.dirname(file), target))
  }).replace(/^\/\/# sourceMappingURL=.*$/gm, '')
  fs.writeFileSync(dst, code)
}

function walk(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name.startsWith('.') || ['node_modules', 'example', 'test', 'tests', 'scripts'].includes(entry.name)) continue
    const file = path.join(dir, entry.name)
    if (entry.isDirectory()) walk(file)
    else if (entry.isFile() && !entry.name.startsWith('check-') &&
      (/\.(js|wasm)$|LICENSE|\/default-avatar\.json$|^daemon\/resources\/Qm/.test(file))) copy(file)
  }
}

const vendors = fs.readdirSync('vendor').filter(d => !d.startsWith('.') && d !== 'vb').map(d => 'vendor/' + d)
for (const dir of ['daemon', 'engine', 'builder', ...vendors]) {
  const pkg = JSON.parse(fs.readFileSync(dir + '/package.json'))
  for (const [name, spec] of Object.entries(pkg.dependencies || {})) {
    if (!spec.startsWith('workspace:') && !name.startsWith('@types/')) dependencies[name] = spec
  }
  if (fs.existsSync(dir + '/LICENSE.md')) copy(dir + '/LICENSE.md')
}
for (const dir of ['daemon/dist', 'daemon/resources', 'engine/dist', 'builder/src', ...vendors]) walk(dir)
copy('LICENSE.md')
fs.mkdirSync(out + '/bin')
fs.writeFileSync(out + '/bin/featherd.js', '#!/usr/bin/env -S node --no-node-snapshot\nrequire("../daemon/dist/main.js")\n', { mode: 0o755 })
fs.writeFileSync(out + '/package.json', JSON.stringify({
  name: '@snowflake-chan/feather', version, engines,
  description: 'Feather local Play world daemon', license: '(MIT AND ISC)',
  bin: { featherd: 'bin/featherd.js' }, main: 'daemon/dist/index.js', dependencies
}, null, 2))
fs.writeFileSync(out + '/README.md', `# Feather

Requires Node.js 22.22+ (22.x), tar and Unix sockets. Use trusted maps only.

    npm install @snowflake-chan/feather
    npx featherd --data-root "$PWD/.maps" --socket "$PWD/.maps/d.sock" --port 0

Includes the daemon, engine and builder. The Go CLI and Play client are separate.
`)
