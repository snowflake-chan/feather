import { createRequire } from 'node:module';
import { mkdtemp, appendFile, writeFile, mkdir, cp, rm, rename } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { execFileSync } from 'node:child_process';
import assert from 'node:assert/strict';
const require = createRequire(import.meta.url);
const { createDaemon } = require('../daemon/dist/daemon.js');
const { startApiServer } = require('../daemon/dist/api/server.js');
const { buildCommand } = require('../daemon/dist/build.js');
const { unpackCommand } = require('../daemon/dist/unpack.js');
const { promisify } = require('node:util');
const { execFile } = require('node:child_process');
const root = await mkdtemp(join(tmpdir(), 'ft-archive-'));
const socketPath = join(root, 'daemon.sock');
const daemon = await createDaemon({ dataDir: join(root, 'data'), gamePort: 0 });
const api = await startApiServer(daemon, { socketPath });
const run = async (...args) =>
  promisify(execFile)('bin/feather', args, {
    timeout: 35000,
    env: { ...process.env, FEATHER_SOCKET: socketPath },
  });
try {
  const archive = resolve('test-fixtures/roundtrip.fmap');
  const dir = join(root, 'workspace');
  await unpackCommand({ archive, dir });
  await assert.rejects(run('up'), { code: 2 });
  await assert.rejects(run('up', dir), /workspace builds are temporarily disabled/);
  await run('up', archive, '--name', 'demo');
  const first = await daemon.getMap('demo');
  assert.equal(first.state, 'running');
  await run('up', 'dummy', '--name', 'demo');
  assert.equal((await daemon.getMap('demo')).workerId, first.workerId);
  await run('up', 'dummy', '--name', 'demo', '--recreate');
  assert.notEqual((await daemon.getMap('demo')).workerId, first.workerId);
  await run('create', 'dummy', '--name', 'pinned');
  const previous = await daemon.getMap('demo');
  await appendFile(
    join(dir, 'scripts', 'index.js'),
    '\nconsole.log("revision-991");globalThis.revisionMarker = 991;\n',
  );
  const updatedArchive = join(root, 'updated.fmap');
  await buildCommand({ root: dir, output: updatedArchive });
  await run('up', updatedArchive, '--name', 'demo');
  const updated = await daemon.getMap('demo');
  assert.notEqual(updated.mapContentHash, previous.mapContentHash);
  assert.notEqual(updated.workerId, previous.workerId);
  await run('start', 'pinned');
  const pinned = await daemon.getMap('pinned');
  assert.equal(pinned.mapContentHash, previous.mapContentHash);
  assert.equal(await daemon.eval('demo', 'globalThis.revisionMarker'), '991');
  assert.equal(await daemon.eval('pinned', 'typeof globalThis.revisionMarker'), 'undefined');
  assert.equal((await fetch(pinned.url + 'api/health-check')).status, 200);
  await run('stop', 'demo', 'pinned');
  const bundle = join(root, 'bundle');
  await mkdir(join(bundle, 'worlds', 'alpha'), { recursive: true });
  execFileSync('tar', ['-xzf', archive, '-C', bundle, 'content']);
  await rename(join(bundle, 'content'), join(bundle, 'worlds', 'alpha', 'data'));
  await cp(join(bundle, 'worlds', 'alpha'), join(bundle, 'worlds', 'beta'), { recursive: true });
  await writeFile(
    join(bundle, 'bundle.json'),
    JSON.stringify({ mapGroupId: 'shared', members: [{ id: 'alpha' }, { id: 'beta' }] }),
  );
  const play = join(root, 'worlds.boxplay');
  execFileSync('tar', ['-czf', play, '-C', bundle, 'bundle.json', 'worlds']);
  await run('load', play);
  for (const id of ['alpha', 'beta']) {
    await run('run', id);
    const instance = await daemon.getMap(id);
    assert.equal(instance.volume, 'shared');
    assert.equal((await fetch(instance.url + 'api/health-check')).status, 200);
  }
  console.log('archive up, recreate, boxplay multi-map and shared volume passed');
} finally {
  await api.close();
  await daemon.close();
  await rm(root, { recursive: true, force: true });
}
