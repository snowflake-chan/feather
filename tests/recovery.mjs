import { createRequire } from 'node:module';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import assert from 'node:assert/strict';
const { createDaemon } = createRequire(import.meta.url)('../daemon/dist/daemon.js');
const dataDir = await mkdtemp(join(tmpdir(), 'ft-recover-'));
const daemon = await createDaemon({ dataDir, gamePort: 0, enableExec: true });
const status = (id) => daemon.getMap(id);
const workers = async () => (await daemon.info()).workers;
const ids = ['a', 'b', 'c'];
const all = (fn) => Promise.all(ids.map(fn));
try {
  await daemon.importArchive(resolve('test-fixtures/roundtrip.fmap'));
  await assert.rejects(daemon.createInstance('dummy', { restartPolicy: 'invalid' }), {
    code: 'INVALID_SPEC',
  });
  await daemon.createInstance('dummy', { id: 'a' });
  const persist = daemon._persist;
  daemon._persist = () => {
    throw Error('simulated persistence failure');
  };
  try {
    await assert.rejects(daemon.startMap('a'), /persistence failure/);
    assert.equal(await workers(), 0);
    assert.equal((await status('a')).state, 'error');
  } finally {
    daemon._persist = persist;
  }
  await daemon.stopMap('a');
  await daemon.destroyInstance('a');
  await daemon.createInstance('dummy', { id: 'a' });
  const oldStream = daemon.logs('a', { follow: true })[Symbol.asyncIterator]();
  const waiting = oldStream.next();
  const deleting = daemon.destroyInstance('a');
  await assert.rejects(daemon.startMap('a'), { code: 'OPERATION_IN_PROGRESS' });
  await deleting;
  assert.equal(await workers(), 0);
  await all((id) =>
    daemon.createInstance('dummy', {
      id,
      restartPolicy: { a: 'on-failure', b: 'always', c: 'no' }[id],
    }),
  );
  daemon._appendWorkerLog('a', 'stdout', 'replacement');
  assert.equal((await waiting).done, true);
  await all((id) => daemon.startMap(id));
  const before = await all(status);
  const previous = daemon._workers.get(before[0].workerId);
  console.log(
    'terminating',
    before.map((x) => x.workerId),
  );
  await Promise.all(before.map((x) => daemon._workers.get(x.workerId).terminate()));
  console.log('terminated');
  await daemon.stopMap('b');
  for (let i = 0; i < 150 && (await status('a')).state !== 'running'; i++) await delay(100);
  assert.equal((await status('a')).state, 'running');
  assert.notEqual((await status('a')).workerId, before[0].workerId);
  assert.equal((await status('b')).state, 'stopped');
  assert.equal((await status('c')).state, 'error');
  assert.equal(await workers(), 1);
  previous.options.onLog('stdout', 'stale message');
  previous.options.onStats({ tick: -1 });
  assert.notEqual((await daemon.stats('a')).tick, -1);
  for await (const entry of daemon.logs('a')) assert.notEqual(entry.message, 'stale message');
  for (let i = 0; i < 3; i++) {
    console.log('cycle', i);
    await all((id) => daemon.restartMap(id));
    assert.equal(await workers(), 3);
    await all(async (id) => assert.equal(await daemon.exec(id, '6*7'), '42'));
    await all((id) => daemon.stopMap(id));
    assert.equal(await workers(), 0);
  }
  await delay(1200);
  assert.equal(await workers(), 0);
  await all((id) => daemon.startMap(id));
  await daemon.close();
  assert.equal(await workers(), 0);
  console.log('Concurrent removal, restart policies, parallel restarts and shutdown passed');
} finally {
  await daemon.close();
  await rm(dataDir, { recursive: true, force: true });
}
