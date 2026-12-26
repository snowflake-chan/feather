import { createRequire } from 'node:module';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { once } from 'node:events';
import assert from 'node:assert/strict';
import { session } from './session.mjs';
const { createDaemon } = createRequire(import.meta.url)('../daemon/dist/daemon.js');
const dataDir = await mkdtemp(join(tmpdir(), 'feather-life-'));
const daemon = await createDaemon({ dataDir, enableExec: true });
const get = async (id) => daemon.getMap(id);
const handles = () => process.getActiveResourcesInfo().filter((k) => k === 'MessagePort').length;
try {
  await daemon.importArchive(resolve('test-fixtures/roundtrip.fmap'));
  for (const id of ['a', 'b']) await daemon.createInstance('dummy', { id, volume: 'shared' });
  await daemon.startMap('b');
  const original = await get('b');
  const baseline = handles();
  const samples = [];
  for (let i = 0; i < 8; i++) {
    const starting = daemon.startMap('a');
    await assert.rejects(daemon.startMap('a'), { code: 'OPERATION_IN_PROGRESS' });
    await starting;
    const { url } = await get('a');
    assert.equal(await daemon.exec('a', '1+1'), '2');
    const ws = await session(url);
    const closed = once(ws, 'close', { signal: AbortSignal.timeout(12000) });
    if (i === 0) {
      // A runaway guest must not block another instance or prevent stopping.
      const runaway = daemon.exec('a', 'while(true){}').catch((e) => e.message);
      await delay(120);
      assert.equal(await daemon.exec('b', '21*2'), '42');
      await daemon.stopMap('a', { timeoutMs: 50 });
      await runaway;
    } else if (i === 1) {
      // Simulate an unexpected thread exit, without adding a production crash API.
      const worker = daemon._workers.get((await get('a')).workerId);
      await worker.terminate();
      assert.equal((await get('a')).state, 'error');
      await daemon.stopMap('a');
    } else await daemon.stopMap('a');
    await closed;
    assert.equal((await get('a')).state, 'stopped');
    assert.equal((await get('b')).workerId, original.workerId);
    assert.equal((await daemon.info()).workers, 1);
    assert.equal((await fetch(url + 'api/health-check')).status, 404);
    assert.equal((await fetch(original.url + 'api/health-check')).status, 200);
    await delay(150);
    const count = handles();
    samples.push({
      cycle: i,
      ports: count,
      heapMiB: Math.round(process.memoryUsage().heapUsed / 1048576),
      rssMiB: Math.round(process.memoryUsage.rss() / 1048576),
    });
    assert.ok(count <= baseline + 1, 'residual MessagePorts: ' + JSON.stringify(samples));
  }
  console.log(samples);
  console.log('lifecycle OK');
} finally {
  await daemon.close();
  await rm(dataDir, { recursive: true, force: true });
}
