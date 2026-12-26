import assert from 'node:assert/strict';
import { MessageChannel } from 'node:worker_threads';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { PortSocket } from '../daemon/dist/runtime/router.js';

function pair() {
  const { port1, port2 } = new MessageChannel();
  return [new PortSocket(port1), new PortSocket(port2)];
}
const [slow, paused] = pair();
const [fast, active] = pair();
try {
  const chunk = Buffer.alloc(256 * 1024);
  let sent = false;
  assert.equal(slow.write(chunk, () => { sent = true }), false);
  const read = once(active, 'data');
  fast.write('ok');
  assert.equal((await read)[0].toString(), 'ok');
  await delay(50);
  assert.equal(sent, false);
  assert.equal(paused.readableLength, chunk.length);
  const drained = once(slow, 'drain');
  paused.resume();
  await drained;
  assert.equal(sent, true);
  const error = once(slow, 'error');
  slow.write(Buffer.alloc(16 * 1024 * 1024 + 1));
  assert.match((await error)[0].message, /16 MiB/);
  console.log('PortSocket pause, independent traffic, drain and queue limit passed');
} finally {
  for (const socket of [slow, paused, fast, active]) socket.destroy();
}
