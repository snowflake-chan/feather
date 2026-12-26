import { createRequire } from 'node:module';
import { mkdtemp, cp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { monitorEventLoopDelay, performance } from 'node:perf_hooks';
import { session } from './session.mjs';
import assert from 'node:assert/strict';
const connected = process.env.FEATHER_BENCH_SESSION === '1';
const clients = [];
const require = createRequire(import.meta.url);
const { createDaemon } = require(resolve(process.argv[2] || '.', 'daemon/dist/daemon.js'));
const dataDir = await mkdtemp(join(tmpdir(), 'feather-bench-'));
const mem = () => Math.round(process.memoryUsage.rss() / 1048576);
const loop = monitorEventLoopDelay({ resolution: 5 });
const boot = performance.now();
const daemon = await createDaemon({ dataDir, gamePort: 0, enableExec: connected });
const daemonReadyMs = Math.round(performance.now() - boot);
try {
  await cp('daemon/resources', join(dataDir, 'blobs'), { recursive: true });
  await daemon.importArchive(resolve('test-fixtures/roundtrip.fmap'));
  // Earlier feather-old builds resolve permissionHash from the install path
  // before the first install. Prepare identical content for every comparison.
  await daemon.importArchive(resolve('test-fixtures/roundtrip.fmap'), { replace: true });
  assert.equal(
    daemon._definitionSpecs.get('dummy').projectHash,
    'QmXeqvBnQZEVX6R2z8jiPJc9zLexWwcfaABARzg2SzjR3B',
  );
  const ids = [];
  loop.enable();
  console.log(JSON.stringify({ node: process.version, baseMiB: mem(), daemonReadyMs, connected }));
  for (const instances of [1, 2, 4, 8]) {
    const startup = [];
    const scriptMs = [],
      joinedMs = [];
    while (ids.length < instances) {
      const id = 't' + ids.length;
      await daemon.createInstance('dummy', { id });
      const start = performance.now();
      await daemon.startMap(id);
      startup.push(Math.round(performance.now() - start));
      if (connected) {
        for (;;) {
          try {
            assert.equal(String(await daemon.exec(id, '6*7')), '42');
            break;
          } catch (err) {
            if (
              !process.argv[2] ||
              performance.now() - start > 10000 ||
              !/internal script error|script not running/.test(err.message)
            )
              throw err;
            await delay(50);
          }
        }
        scriptMs.push(Math.round(performance.now() - start));
        const base = (await daemon.getMap(id)).url.replace(/\/?$/, '/');
        clients.push(await session(base));
        while ((await daemon.stats(id)).players !== 1) {
          if (performance.now() - start > 10000) throw Error('join timeout');
          await delay(50);
        }
        joinedMs.push(Math.round(performance.now() - start));
      }
      ids.push(id);
    }
    await delay(5000);
    const snapshot = () => Promise.all(ids.map((id) => daemon.stats(id)));
    const before = await snapshot();
    const cpu = process.cpuUsage();
    const start = performance.now();
    loop.reset();
    const samples = [],
      children = [];
    for (let i = 0; i < 30; i++) {
      await delay(500);
      samples.push(mem());
      if (process.env.FEATHER_BENCH_IVMP === '1' && i % 5 === 0) {
        const rss = require('node:child_process')
          .execFileSync('ps', ['-axo', 'ppid=,rss=,comm='], { encoding: 'utf8' })
          .trim()
          .split('\n')
          .map((s) => s.trim().split(/\s+/))
          .filter((r) => Number(r[0]) === process.pid && r[2].endsWith('node'));
        assert.equal(rss.length, instances);
        children.push(Math.round(rss.reduce((v, r) => v + Number(r[1]), 0) / 1024));
      }
    }
    samples.sort((a, b) => a - b);
    const elapsed = performance.now() - start;
    const delta = process.cpuUsage(cpu);
    const after = await snapshot();
    if (connected) {
      for (const sample of [...before, ...after]) assert.equal(sample.players, 1);
      for (const client of clients) assert.equal(client.readyState, 1);
    }
    const ticks = after.map(
      (x, i) => ((x.tick - before[i].tick) * 1000) / (x.uptime - before[i].uptime),
    );
    const max = (key) => Math.max(...after.map((x) => x[key])) || undefined;
    const skips = after.reduce((sum, x, i) => sum + x.frameSkip - before[i].frameSkip, 0);
    const heaps = new Map(
      after.map((x) => [x.workerId ?? x.shardId, (x.worker ?? x.shard)?.heapUsedBytes]),
    );
    const engineHeapsMiB = Math.round([...heaps.values()].reduce((a, b) => a + b, 0) / 1048576);
    console.log(
      JSON.stringify({
        instances,
        childRSS: children.length ? children : undefined,
        startup,
        scriptMs,
        joinedMs,
        threads: heaps.size,
        engineHeapsMiB,
        heapMiB: [...heaps.values()].map((n) => Math.round(n / 1048576)),
        medianRSS: samples[15],
        peakRSS: Math.round(process.resourceUsage().maxRSS / 1024),
        cpuPercent: Math.round((delta.user + delta.system) / elapsed / 10),
        minTPS: +Math.min(...ticks).toFixed(2),
        maxTPS: +Math.max(...ticks).toFixed(2),
        p95: max('tickP95'),
        p99: max('tickP99'),
        peakWriteBytes: max('peakWriteBytes'),
        skips,
        mainLoopP99: loop.percentile(99) / 1e6,
      }),
    );
  }
  for (const client of clients) client.terminate();
  for (const id of ids) await daemon.stopMap(id);
  await delay(3000);
  console.log(JSON.stringify({ stoppedMiB: mem() }));
} finally {
  for (const client of clients) client.terminate();
  loop.disable();
  await daemon.close();
  await rm(dataDir, { recursive: true, force: true });
}
