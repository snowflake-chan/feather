import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import net from 'node:net';
import { EventEmitter } from 'node:events';
import { Worker } from 'node:worker_threads';
import { closeSteps, trackHttpConnections, withCloseDeadline } from 'feather-engine/shutdown';
import { WorkerScriptServer } from '@feather/transport/worker-script-server';
import { closeMap, stopMapHandle, type ShutdownHandle } from './runtime/map-shutdown';
import { ShardRuntime } from './runtime/shard-runtime';
import { Daemon } from './daemon';

const delay = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

async function makeHandle(gameClose: () => Promise<void> = async () => {}) {
  const httpServer = http.createServer((_req, res) => res.end('healthy'));
  trackHttpConnections(httpServer);
  await new Promise<void>((resolve, reject) => {
    httpServer.once('error', reject);
    httpServer.listen(0, '127.0.0.1', resolve);
  });
  let workerClosed = false;
  const handle: ShutdownHandle = { result: {
    game: { close: gameClose }, httpServer,
    scriptServer: { close: () => { workerClosed = true; }, waitForWorkers: async () => {} },
  } };
  const port = (httpServer.address() as net.AddressInfo).port;
  return { handle, port, workerClosed: () => workerClosed };
}

async function healthy(port: number) {
  return new Promise<string>((resolve, reject) => {
    const request = http.get(`http://127.0.0.1:${port}`, res => {
      let body = '';
      res.on('data', data => { body += data; });
      res.on('end', () => resolve(body));
    });
    request.on('error', reject);
  });
}

async function main() {
  // A hung or throwing resource cannot skip cleanup of subsequent resources.
  const attempted: string[] = [];
  await assert.rejects(closeSteps([
    { name: 'hung', close: () => new Promise<void>(() => {}), timeoutMs: 10 },
    { name: 'broken', close: () => { throw new Error('injected failure'); } },
    { name: 'remaining', close: () => { attempted.push('remaining'); } },
  ]), /hung.*timed out.*broken.*injected failure/);
  assert.deepEqual(attempted, ['remaining']);

  const b = await makeHandle();
  try {
    for (const mode of ['normal', 'throw', 'hang']) {
      let calls = 0;
      const a = await makeHandle(async () => {
        calls++;
        if (mode === 'throw') throw new Error('injected close error');
        if (mode === 'hang') await new Promise<void>(() => {});
      });
      const messages: any[] = [];
      const handles = new Map([['a', a.handle], ['b', b.handle]]);
      // Hold an upgraded connection: HTTP closeAllConnections alone cannot reclaim it.
      a.handle.result.httpServer.on('upgrade', (_req, socket) => {
        socket.write('HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: test\r\n\r\n');
      });
      const socket = net.connect(a.port, '127.0.0.1');
      const disconnected = new Promise<void>(resolve => socket.once('close', () => resolve()));
      await new Promise<void>((resolve, reject) => {
        socket.once('error', reject);
        socket.once('data', () => resolve());
        socket.once('connect', () => socket.write('GET / HTTP/1.1\r\nHost: localhost\r\nConnection: Upgrade\r\nUpgrade: test\r\n\r\n'));
      });
      await stopMapHandle(handles, 'a', 1, m => messages.push(m), 20);
      await withCloseDeadline(disconnected, 1000, 'upgraded socket exit');
      assert.equal(messages.length, 1);
      assert.equal(messages[0].type, mode === 'normal' ? 'mapStopped' : 'mapStopFailed');
      assert.equal(handles.has('a'), mode !== 'normal');
      assert.equal(a.workerClosed(), true);
      assert.equal(await healthy(b.port), 'healthy', 'B must survive A cleanup failures');
      const first = closeMap(a.handle, 20);
      assert.equal(first, closeMap(a.handle, 20), 'retries join the original close');
      await first.catch(() => {});
      assert.equal(calls, 1);
      // Wait beyond the deadline: successful close must not produce a late failure.
      await delay(30);
      assert.equal(messages.length, 1);
    }
  } finally {
    await closeMap(b.handle);
  }

  // Exercise the real daemon-side stop protocol without loading map assets.
  const shard = new ShardRuntime({ shardId: 'test', dataRoot: os.tmpdir(), maps: [{ id: 'a' }, { id: 'b' }] });
  const internal = shard as any;
  const worker = new EventEmitter() as any;
  let requestId = 0;
  worker.postMessage = (m: any) => { requestId = m.requestId; };
  internal._worker = worker;
  let stop = shard.stopMap('a');
  internal._onMessage({ type: 'mapStopFailed', id: 'a', requestId, error: 'injected stop failure' });
  await assert.rejects(stop, /injected stop failure/);
  assert.equal(shard.maps.get('a')?.cleanupPending, true);
  assert.equal(shard.maps.has('b'), true);
  await assert.rejects(shard.addMap({ id: 'a' }), /cleanup is incomplete/);
  stop = shard.stopMap('a', 10);
  await assert.rejects(stop, /stop map timeout/);
  const expiredId = requestId;
  assert.equal(shard.maps.has('a'), true);
  stop = shard.stopMap('a');
  internal._onMessage({ type: 'mapStopped', id: 'a', requestId: expiredId });
  assert.equal(shard.maps.has('a'), true);
  internal._onMessage({ type: 'mapStopped', id: 'a', requestId });
  await stop;
  assert.equal(shard.maps.has('a'), false);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'feather-close-check-'));
  const daemon = new Daemon({ dataDir: dir });
  try {
    const d = daemon as any;
    d._records.set('a', { spec: { id: 'a' }, shardId: 'test', status: { id: 'a', state: 'error' } });
    shard.maps.set('a', { spec: { id: 'a' }, ready: false, cleanupPending: true });
    d._shards.set('test', shard);
    worker.postMessage = (m: any) => {
      setImmediate(() => internal._onMessage({
        type: 'mapStopFailed', id: m.id, requestId: m.requestId, error: 'incomplete cleanup',
      }));
    };
    await assert.rejects(daemon.stopMap('a'), /incomplete cleanup/);
    assert.equal((await daemon.getMap('a'))?.state, 'error');
    assert.equal(shard.maps.has('a'), true);
    await assert.rejects(daemon.startMap('a'), /cleanup incomplete/);
    assert.equal(d._leastLoadedShard(), undefined, 'quarantine shard from new placement');
  } finally {
    (daemon as any)._shards.clear();
    await daemon.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }

  // Real script worker termination must be observed before shutdown succeeds.
  const dirWorker = fs.mkdtempSync(path.join(os.tmpdir(), 'feather-worker-close-'));
  try {
    const entry = path.join(dirWorker, 'worker.js');
    fs.writeFileSync(entry, 'setInterval(() => {}, 1000);');
    const server = new WorkerScriptServer({ workerEntry: entry });
    await server.launch('', '');
    server.close();
    await server.waitForWorkers();
    await assert.rejects(server.launch('', ''), /script server is closed/);
    assert.equal((server as any)._workers.size, 0);
  } finally { fs.rmSync(dirWorker, { recursive: true, force: true }); }

  // An unresponsive shard is stopped by the parent deadline, not its blocked event loop.
  const stuck = new Worker('while (true) {}', { eval: true });
  try {
    await new Promise<void>(resolve => stuck.once('online', resolve));
    const runtime = new ShardRuntime({ shardId: 'stuck', dataRoot: os.tmpdir(), maps: [] });
    (runtime as any)._worker = stuck;
    await withCloseDeadline(runtime.stopAll(20), 2000, 'parent shard termination');
  } finally { await stuck.terminate(); }
  console.log('shutdown checks passed');
}

// Stop-request timers are intentionally unref'ed in production.
const keepAlive = setInterval(() => {}, 1000);
main().catch(error => { console.error(error); process.exitCode = 1; })
  .finally(() => clearInterval(keepAlive));
