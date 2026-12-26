import { Worker } from 'node:worker_threads';
import { once } from 'node:events';
import assert from 'node:assert/strict';
import { WorkerRuntime } from '../daemon/dist/runtime/worker-runtime.js';

// Simulate an unresponsive engine thread without adding a debug API to featherd.
const thread = new Worker(
  `
  const {parentPort}=require('node:worker_threads');
  parentPort.postMessage('blocking');
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0);
`,
  { eval: true },
);
const logs = [];
const runtime = new WorkerRuntime({ onLog: (_, m) => logs.push(m) });
runtime._worker = thread;
try {
  await once(thread, 'message');
  const exit = once(thread, 'exit', { signal: AbortSignal.timeout(5000) });
  await runtime.stop(30);
  assert.equal((await exit)[0], 1);
  assert.match(logs[0], /Forced engine termination/);
} finally {
  await thread.terminate();
}
const stuck = { once() {}, postMessage() {}, terminate: () => new Promise(() => {}) };
runtime._worker = stuck;
await assert.rejects(runtime.terminate(20), /exit not confirmed/);
assert.equal(runtime.worker, stuck);
console.log('Blocked event loop termination and unconfirmed exit retention passed');
