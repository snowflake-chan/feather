import { Worker, isMainThread, parentPort } from 'node:worker_threads';
import { once } from 'node:events';
import { createRequire } from 'node:module';
import assert from 'node:assert/strict';
if (!isMainThread) {
  const ivm = createRequire(new URL('../engine/package.json', import.meta.url))('isolated-vm');
  const isolate = new ivm.Isolate({ memoryLimit: 32 });
  const context = await isolate.createContext();
  parentPort.on('message', async (input) => {
    if (input === 'close') {
      isolate.dispose();
      parentPort.close();
      return;
    }
    try {
      parentPort.postMessage(await context.eval(input, { timeout: 100 }));
    } catch (err) {
      parentPort.postMessage(err.message);
    }
  });
  parentPort.postMessage('ready');
} else {
  async function start() {
    const worker = new Worker(new URL(import.meta.url));
    assert.equal((await once(worker, 'message'))[0], 'ready');
    return worker;
  }
  async function run(worker, source) {
    worker.postMessage(source);
    return (await once(worker, 'message'))[0];
  }
  const [a, b] = await Promise.all([start(), start()]);
  const [err, value] = await Promise.all([run(a, 'while(true){}'), run(b, 'globalThis.x=42')]);
  assert.match(err, /timed out/);
  assert.equal(value, 42);
  await a.terminate();
  const c = await start();
  assert.equal(await run(c, 'typeof x'), 'undefined');
  assert.equal(await run(b, 'x'), 42);
  for (const w of [b, c]) {
    w.postMessage('close');
    assert.equal((await once(w, 'exit'))[0], 0);
  }
  console.log('ivm: concurrent workers, timeout, termination and recreation passed');
}
