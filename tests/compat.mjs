import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { execFileSync } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { createDaemon } from '../daemon/dist/daemon.js';
import { session } from './session.mjs';

const root = await mkdtemp(join(tmpdir(), 'ft-compat-'));
const daemon = await createDaemon({ dataDir: join(root, 'data'), gamePort: 0 });
const evaluate = code => daemon.eval('a', code);
async function check(code, expected) {
  for (let i = 0; i < 100; i++) {
    if (await evaluate(code) === expected) return;
    await delay(50);
  }
  assert.equal(await evaluate(code), expected);
}
async function run(code, expected) {
  await evaluate('globalThis.result="pending"; (async()=>{' + code +
    '})().then(x=>globalThis.result=x,e=>globalThis.result=String(e)); 1');
  await check('globalThis.result', expected);
}
try {
  const archive = resolve('test-fixtures/roundtrip.fmap');
  await daemon.importArchive(archive);
  execFileSync('tar', ['xzf', archive], { cwd: root });
  const manifest = join(root, 'feather.json');
  await writeFile(manifest, (await readFile(manifest, 'utf8')).replaceAll('"dummy"', '"target"'));
  execFileSync('tar', ['czf', 'target.fmap', 'feather.json', 'content'], { cwd: root });
  await daemon.importArchive(join(root, 'target.fmap'));
  await daemon.createInstance('dummy', { id: 'a' });
  await daemon.startMap('a');
  await run('await db.sql`CREATE TABLE scores(name TEXT, n INTEGER)`; await db.sql`INSERT INTO scores VALUES (${"O\'Brien"}, ${42})`; return "ok"', 'ok');
  await daemon.stopMap('a');
  await daemon.startMap('a');
  await run('return (await db.sql`SELECT n FROM scores WHERE name=${"O\'Brien"}`)[0].n', '42');
  await run('let n=0; for await (const row of db.sql`WITH RECURSIVE seq(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM seq WHERE n<2100) SELECT n FROM seq`) { n=row.n; if(n===1200) break } return n', '1200');
  await run('try { await db.sql`SELECT * FROM missing` } catch { return "rejected" }', 'rejected');
  const socket = await session((await daemon.getMap('a')).url);
  const packets = [];
  socket.on('message', data => packets.push(data));
  socket.send(Buffer.from([7]));
  await check('world.querySelectorAll("player").length', '1');
  await run('return (await world.teleport("target",world.querySelectorAll("player"))).serverId', 'target');
  assert.ok(packets.some(packet => packet.includes('/instances/target/')));
  assert.equal((await daemon.getMap('target')).state, 'running');
  const target = await daemon.getMap('target');
  const destination = await session(target.url);
  destination.terminate();
  await run('return (await world.teleport("target",world.querySelectorAll("player"),"target")).serverId', 'target');
  assert.equal((await daemon.getMap('target')).workerId, target.workerId);
  await run('try { await world.teleport("target",world.querySelectorAll("player"),"a") } catch { return "rejected" }', 'rejected');
  await daemon.stopMap('target');
  await run('return (await world.teleport("target",world.querySelectorAll("player"))).serverId', 'target');
  assert.notEqual((await daemon.getMap('target')).workerId, target.workerId);
  socket.terminate();
  await daemon.createInstance('dummy', { id: 'shared', volume: 'a' });
  await daemon.startMap('shared');
  await daemon.eval('shared', '(async()=>globalThis.score=(await db.sql`SELECT n FROM scores`)[0].n)(); 1');
  await delay(500);
  assert.equal(await daemon.eval('shared', 'globalThis.score'), '42');
  console.log('SQL persistence and cross-map teleport passed');
} finally {
  await daemon.close();
  await rm(root, { recursive: true, force: true });
}
