const fs = require('fs'),
  path = require('path');
const swc = require('../engine/node_modules/@swc/core');
fs.mkdirSync('.cache', { recursive: true });
const root = fs.mkdtempSync('.cache/ivmp-');
for (const name of ['engine', 'daemon']) {
  fs.cpSync(name + '/dist', root + '/' + name + '/dist', { recursive: true });
  fs.symlinkSync(path.resolve(name + '/node_modules'), root + '/' + name + '/node_modules');
}
fs.symlinkSync(path.resolve('daemon/resources'), root + '/daemon/resources');
const src = '../box3-local-engine/services/game-server/src/utils/script-server/ivmp';
const dest = root + '/engine/dist/src/utils/script-server/ivmp';
fs.mkdirSync(dest, { recursive: true });
for (const f of fs.readdirSync(src).filter((x) => x.endsWith('.ts'))) {
  const js = swc.transformFileSync(src + '/' + f, {
    swcrc: false,
    jsc: { parser: { syntax: 'typescript' }, target: 'es2022' },
    module: { type: 'commonjs' },
  }).code;
  fs.writeFileSync(dest + '/' + f.replace(/ts$/, 'js'), js);
}
fs.writeFileSync(
  dest + '/index.js',
  `
const {IvmpScriptSocketServer}=require('./ivmp-script-socket-server');
exports.createScriptServer=(mb,ms)=>{
 const s=new IvmpScriptSocketServer(require('pino')({level:'silent'}),'benchmark','error',ms,mb);
 s.disposeScripts=()=>s.clients.slice().forEach(c=>c.close());
 return s;
}`,
);
const p = root + '/daemon/dist/runtime/engine-worker-entry.js';
fs.writeFileSync(p, fs.readFileSync(p, 'utf8').replace('feather-engine/ivm', path.resolve(dest)));
console.log(root);
