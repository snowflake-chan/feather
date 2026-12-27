import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { once } from 'node:events';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import assert from 'node:assert/strict';
import http from 'node:http';
import { authorize, session } from './session.mjs';
const root = await mkdtemp(join(tmpdir(), 'ft-'));
const socketPath = join(root, 'd.sock');
const env = { ...process.env, FEATHER_SOCKET: socketPath, FEATHERD_BIN: resolve('bin/featherd') };
async function cli(...args) {
  const { stdout } = await promisify(execFile)('bin/feather', ['--json', ...args], {
    env,
    timeout: 45000,
  });
  return JSON.parse(stdout).data;
}
function api(path, method = 'GET') {
  return new Promise((resolve, reject) =>
    http
      .get({ socketPath, method, path: '/v1/' + path }, (res) => {
        let body = '';
        res.on('data', (s) => (body += s)).on('end', () => resolve(JSON.parse(body)));
      })
      .on('error', reject),
  );
}
let d;
async function start() {
  d = spawn('bin/featherd', ['--data-root', root, '--port', '0', '--enable-eval'], {
    env,
    stdio: 'inherit',
  });
  for (let i = 0; i < 100; i++) {
    if (d.exitCode !== null) throw Error('daemon failed');
    try {
      await api('version');
      return;
    } catch {
      await delay(100);
    }
  }
  throw Error('startup timed out');
}
async function close() {
  if (d.exitCode !== null) return;
  const exited = once(d, 'exit');
  d.kill();
  const timer = setTimeout(() => d.kill('SIGKILL'), 10000);
  const [code] = await exited;
  clearTimeout(timer);
  assert.equal(code, 0);
}
try {
  await start();
  await cli('load', 'test-fixtures/roundtrip.fmap');
  await cli('create', 'dummy', '--name', 'a');
  assert.equal((await api('instances/a')).state, 'stopped');
  await cli('start', 'a');
  await cli('run', 'dummy', '--name', 'b');
  const [a, b] = await cli('ps');
  assert.equal(a.port, b.port);
  assert.notEqual(a.workerId, b.workerId);
  const health = (url) => fetch(url + 'api/health-check').then((r) => r.status);
  assert.equal(await health(a.url), 200);
  const ticket = await authorize(a.url);
  const denied = /session rejected|Unexpected server response: 40[13]/;
  await assert.rejects(session(b.url, ticket), denied);
  const ws = await session(a.url, ticket);
  const secondary = await session(a.url, ticket, false);
  console.log('connected', a.url);
  await delay(1200);
  const stats = (id) => api('instances/' + id + '/stats');
  const before = await stats('a');
  console.log('players', before.players);
  assert.equal(before.players, 1);
  secondary.terminate();
  ws.terminate();
  await delay(1500);
  const idle = await stats('a');
  const evaluate = async (id, expr) =>
    (
      await promisify(execFile)('bin/feather', ['eval', id, expr], { env, timeout: 15000 })
    ).stdout.trim();
  for (const id of ['a', 'b']) {
    await evaluate(id, 'globalThis.steps=0;setInterval(()=>globalThis.steps++,250)');
  }
  const startTicks = { a: idle.tick, b: (await stats('b')).tick };
  assert.equal(idle.players, 0);
  const ms = Number(process.env.FEATHER_IDLE_TEST_MS || 1500);
  console.log('idle start', idle.tick, ms);
  await delay(ms);
  for (const inst of [a, b]) {
    const after = await stats(inst.id);
    assert.equal(after.workerId, inst.workerId);
    assert.ok(after.tick - startTicks[inst.id] > (ms / 1000) * 5);
    assert.equal(after.players, 0);
    assert.ok(Number(await evaluate(inst.id, 'globalThis.steps')) >= ms / 1000);
    console.log('idle end', inst.id, after.tick, after.tickRate);
  }
  assert.equal(await evaluate('a', '6*7'), '42');
  await evaluate('a', 'storage.getDataStorage("probe").set("id",123)');
  await delay(600);
  await stat(join(root, 'volumes/a.db'));
  await evaluate('a', 'console.log("feather-log-marker")');
  await delay(300);
  const logs = (await promisify(execFile)('bin/feather', ['logs', 'a', '--raw'], { env })).stdout;
  assert.match(logs, /feather-log-marker/);
  await cli('up', 'test-fixtures/roundtrip.fmap', '--name', 'a');
  assert.equal((await api('instances/a')).workerId, a.workerId);
  const previousTicket = await authorize(a.url);
  await cli('stop', 'a');
  assert.equal(await health(a.url), 404);
  assert.equal(await health(b.url), 200);
  assert.equal((await api('instances/a')).state, 'stopped');
  await cli('start', 'a');
  assert.notEqual((await api('instances/a')).workerId, a.workerId);
  await assert.rejects(session(a.url, previousTicket), denied);
  const rejoined = await session(a.url);
  rejoined.terminate();
  await evaluate(
    'a',
    'storage.getDataStorage("probe").get("id").then(x=>globalThis.probeValue=x.value)',
  );
  await delay(600);
  assert.equal(await evaluate('a', 'globalThis.probeValue'), '123');
  await cli('restart', 'b');
  await close();
  // Local login shares a single account. Test admins get independent identities.
  env.LOGIN = 'admin';
  await start();
  await cli('start', 'a');
  const waitFor = async (expr, expected) => {
    for (let i = 0; i < 60; i++) {
      if (await evaluate('a', expr) === expected) return;
      await delay(50);
    }
    assert.equal(await evaluate('a', expr), expected);
  };
  for (const mode of ['window', 'stop', 'SIGTERM', 'shutdown']) {
    const url = (await api('instances/a')).url;
    await evaluate('a', `
      globalThis.leaves = [];
      world.onPlayerLeave(async ({entity}) => {
        const id = entity.player.name;
        const index = leaves.push(id);
        await sleep(150);
        await storage.getDataStorage("leaves").set("${mode}" + index, id);
      }); 1`);
    const clients = [];
    for (let i = 1; i <= 2; i++) {
      const socket = await session(url);
      clients.push(socket);
      socket.send(Buffer.from([7])); // MuDB Net.join
      await waitFor('world.querySelectorAll("player").length', String(i));
    }
    const ids = await evaluate('a', 'world.querySelectorAll("player").map(e=>e.player.name).sort().join(",")');
    if (mode === 'window') clients.forEach(socket => socket.terminate());
    if (mode === 'SIGTERM' || mode === 'shutdown') {
      if (mode === 'SIGTERM') await close();
      else {
        const exited = once(d, 'exit', { signal: AbortSignal.timeout(15000) });
        await api('shutdown', 'POST');
        assert.equal((await exited)[0], 0);
      }
      await start();
    } else await cli('stop', 'a');
    await cli('start', 'a');
    const returning = await session((await api('instances/a')).url);
    returning.send(Buffer.from([7]));
    await waitFor('world.querySelectorAll("player").length', '1');
    await evaluate('a', `
      Promise.all([1,2,3].map(i => storage.getDataStorage("leaves").get("${mode}" + i)))
        .then(rows => globalThis.saved = rows.map(r=>r?.value).filter(v=>v!=null).sort().join(",")); 1`);
    await waitFor('globalThis.saved', ids);
    await evaluate('a', 'world.nextPlayerLeave().then(()=>globalThis.returnedLeft=true); 1');
    returning.terminate();
    await waitFor('globalThis.returnedLeft', 'true');
    console.log(mode, 'leave saves OK', ids);
  }
  await close();
  await start();
  assert.ok((await cli('ps')).every((i) => i.state === 'stopped'));
  await cli('rm', 'a', 'b');
  await cli('rmi', 'dummy');
  console.log('runtime OK');
} finally {
  await close();
  await rm(root, { recursive: true, force: true });
}
