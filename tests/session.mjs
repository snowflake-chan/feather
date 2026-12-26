import { createRequire } from 'node:module';
import assert from 'node:assert/strict';
const WebSocket = createRequire(new URL('../engine/package.json', import.meta.url))('ws');

export async function authorize(base) {
  const res = await fetch(base + 'api/session', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ reqUrl: base, fingerPrint: 'local-test' }),
  });
  assert.equal(res.status, 200);
  const { config } = await res.json();
  assert.ok(config?.sessionProof);
  assert.equal(config.socketServerUrl, base.slice(0, -1).replace(/^http/, 'ws'));
  return config;
}

export async function session(base, config, reliable = true) {
  config ??= await authorize(base);
  const ws = new WebSocket(
    base.slice(0, -1).replace(/^http/, 'ws') + '/?sid=' + encodeURIComponent(config.sessionId),
    ['box3-game', 'box3-proof.' + config.sessionProof],
  );
  const [msg] = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      ws.terminate();
      reject(Error('timeout'));
    }, 5000);
    ws.once('message', (data) => {
      clearTimeout(timer);
      resolve([data]);
    });
    ws.once('error', (e) => {
      clearTimeout(timer);
      reject(e);
    });
    ws.once('close', () => {
      clearTimeout(timer);
      reject(Error('session rejected'));
    });
  });
  assert.equal(JSON.parse(msg).reliable, reliable);
  return ws;
}
