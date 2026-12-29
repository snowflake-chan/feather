import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createRequire } from 'node:module';
import { mkdtemp, rm, copyFile, mkdir, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
const require = createRequire(import.meta.url);
const { createDaemon } = require('../daemon/dist/daemon.js');
const { startApiServer } = require('../daemon/dist/api/server.js');
const root = await mkdtemp(join(tmpdir(), 'ft-cli-'));
const socketPath = join(root, 'api.sock');
const daemon = await createDaemon({ dataDir: join(root, 'data'), gamePort: 0 });
let api;
const run = async (...args) => {
  const { stdout, stderr } = await promisify(execFile)(
    resolve('bin/feather'),
    ['--socket', socketPath, '--json', ...args],
    { cwd: root, timeout: 35000 },
  );
  assert.equal(stderr, '');
  const response = JSON.parse(stdout);
  assert.equal(response.ok, true);
  return response.data;
};
async function fails(code, exit, ...args) {
  await assert.rejects(run(...args), (e) => {
    assert.equal(e.code, exit);
    assert.equal(JSON.parse(e.stdout).error.code, code);
    assert.equal(e.stderr, '');
    return true;
  });
}
try {
  const { version } = require('../package.json');
  assert.equal((await daemon.version()).version, version);
  for (const name of ['feather', 'featherd']) {
    const { stdout } = await promisify(execFile)(resolve('bin', name), ['--version']);
    assert.equal(stdout.trim(), name + ' ' + version);
  }
  await fails('DAEMON_NOT_RUNNING', 1, 'ps');
  for (const cmd of ['seal', 'unseal', 'init', 'build', 'unpack']) await fails('USAGE', 2, cmd);
  api = await startApiServer(daemon, { socketPath });
  await copyFile('test-fixtures/roundtrip.fmap', join(root, 'game.fmap'));
  await run('load');
  const legacy = join(root, 'data', 'maps', 'dummy', 'data');
  await mkdir(legacy, { recursive: true });
  await run('load', '--replace');
  await stat(legacy);
  await run('load', '--replace', '--purge-data');
  await assert.rejects(stat(legacy), { code: 'ENOENT' });
  assert.equal((await run('maps')).length, 1);
  assert.equal((await run('inspect', 'dummy')).id, 'dummy');
  const ids = ['rep-1', 'rep-2'];
  const created = await run('create', 'dummy', '--name', 'rep', '--replicas', '2');
  assert.deepEqual(
    created.map((x) => x.id),
    ids,
  );
  await fails('INSTANCE_CONFLICT', 1, 'create', 'dummy', '--name', 'rep-1');
  await fails('USAGE', 2, 'stop', 'rep-1', '--timeout', '-1');
  const running = await run('start', ...ids);
  assert.equal(running[0].port, running[1].port);
  await fails('INSTANCE_CONFLICT', 1, 'rm', 'rep-1');
  assert.equal((await run('eval', 'rep-1', '--', '6*7')).result, '42');
  await fails('MAP_HAS_INSTANCES', 1, 'rmi', 'dummy');
  await run('stop', ...ids, '--timeout', '5');
  await fails('MAP_NOT_RUNNING', 1, 'eval', 'rep-1', '1');
  await run('up', 'dummy', '--name', 'rep', '--scale', '2');
  const restarted = await run('restart', ...ids, '--timeout', '5');
  assert.equal(restarted.length, 2);
  await run('rm', '--force', ...ids);
  assert.deepEqual(await run('ps'), []);
  await run('rmi', 'dummy');
  console.log('CLI errors, current directory load, replicas, scale and batch actions passed');
} finally {
  await api?.close();
  await daemon.close();
  await rm(root, { recursive: true, force: true });
}
