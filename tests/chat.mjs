// Integration test against the isolated Hub described in docs/chat-local.md. Never target production.
import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import assert from 'node:assert/strict';
import http from 'node:http';
import { session } from './session.mjs';
const root = await mkdtemp(join(tmpdir(), 'ft-'));
const socketPath = join(root, 'd.sock');
const env = {
  ...process.env,
  FEATHER_HUB_URL: 'http://127.0.0.1:18932',
  FEATHER_ONLINE_MODE: '1',
  FEATHER_SOCKET: socketPath,
  FEATHERD_BIN: resolve('bin/featherd'),
};
async function cli(...args) {
  const { stdout } = await promisify(execFile)('bin/feather', ['--json', ...args], {
    env,
    timeout: 45000,
  });
  return JSON.parse(stdout).data;
}
function api(path) {
  return new Promise((resolve, reject) =>
    http
      .get({ socketPath, path: '/v1/' + path }, (res) => {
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
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
const WebSocket = createRequire(new URL('../engine/package.json', import.meta.url))('ws');
const hub = env.FEATHER_HUB_URL + '/api/oauth/';
const accounts = {};
const auth = (id) => ({ Authorization: 'Bearer ' + (accounts[id]?.token ?? id.repeat(43)) });
async function register() {
  const username = 'chat' + crypto.randomUUID().slice(0, 12);
  const origin = 'http://localhost:5173';
  const signup = await fetch(env.FEATHER_HUB_URL + '/api/auth/sign-up/email', {
    method: 'POST',
    headers: { origin, 'content-type': 'application/json' },
    body: JSON.stringify({
      username,
      name: username,
      email: username + '@example.com',
      password: crypto.randomUUID(),
    }),
  });
  assert.equal(signup.status, 200);
  const subject = (await signup.json()).user.id;
  const cookie = signup.headers.get('set-cookie').split(';')[0];
  const code_verifier = 'v'.repeat(43);
  const client_id = 'boxie',
    redirect_uri = 'http://127.0.0.1:18123/callback';
  const grant = await fetch(hub + 'authorize', {
    method: 'POST',
    headers: { origin, cookie, 'X-Feather-Consent': '1' },
    body: new URLSearchParams({
      subject,
      client_id,
      redirect_uri,
      code_challenge: createHash('sha256').update(code_verifier).digest('base64url'),
      code_challenge_method: 'S256',
      response_type: 'code',
      scope: 'profile game:join',
      state: code_verifier,
      decision: 'allow',
    }),
  });
  assert.equal(grant.status, 200);
  const code = new URL((await grant.json()).redirect).searchParams.get('code');
  const r = await fetch(hub + 'token', {
    method: 'POST',
    body: new URLSearchParams({
      client_id,
      redirect_uri,
      code,
      code_verifier,
      grant_type: 'authorization_code',
    }),
  });
  assert.equal(r.status, 200);
  return { subject, token: (await r.json()).access_token };
}
const sockets = [];
async function post(user, path, data) {
  const r = await fetch(hub + path, {
    method: 'POST',
    headers: auth(user),
    body: new URLSearchParams(data),
  });
  const json = await r.json();
  assert.ok(r.ok, JSON.stringify(json));
  return json;
}
async function live(user, audience = '') {
  const s = new WebSocket(hub.replace('http', 'ws') + 'chat/live?audience=' + audience, {
    headers: auth(user),
  });
  sockets.push(s);
  s.events = [];
  s.on('message', (m) => s.events.push(JSON.parse(m)));
  await once(s, 'open');
  return s;
}
async function enter(server, user, audience) {
  const { join_token } = user ? await post(user, 'join', { audience }) : { join_token: '' };
  const r = await fetch(server.url + 'api/session', {
    method: 'POST',
    headers: { 'X-Feather-Join': join_token, 'content-type': 'application/json' },
    body: '{}',
  });
  assert.equal(r.status, 200);
  const key = r.headers.get('x-chat-key');
  assert.ok(key);
  const ws = await session(server.url, (await r.json()).config);
  sockets.push(ws);
  ws.send(Buffer.from([7]));
  return async (text, id = crypto.randomUUID()) => {
    const res = await fetch(server.url + 'api/chat', {
      method: 'POST',
      headers: { 'X-Chat-Key': key, 'content-type': 'application/json' },
      body: JSON.stringify(text ? { text, id } : { list: true }),
    });
    return res.json();
  };
}
const evaluate = async (server, expr) =>
  (
    await promisify(execFile)('bin/feather', ['eval', server.id, expr], { env, timeout: 15000 })
  ).stdout.trim();
if (process.argv.includes('--seed')) {
  for (const id of ['a', 'b', 'c']) {
    const hash = createHash('sha256').update(id.repeat(43)).digest('base64url');
    const expiry = Date.now() + 3600000;
    console.log(`INSERT INTO user(id,name,email,updated_at) VALUES ('${id}','${id}','${id}@example.com',1);
INSERT INTO session(id,user_id,expires_at,token,updated_at) VALUES ('${id}','${id}',${expiry},'${id}',1);
INSERT INTO desktop_grant(digest,session_id,redirect_uri,expires_at,scope) VALUES ('${hash}','${id}','http://localhost',${expiry},'game:join');`);
  }
  console.log("INSERT INTO chat_mute VALUES ('c'," + (Date.now() + 3600000) + ');');
  await rm(root, { recursive: true, force: true });
  process.exit(0);
}
try {
  await start();
  accounts.a = await register();
  accounts.b = await register();
  const catalog = await post('a', 'discover/list', { q: '草原' });
  const publication = { catalog: catalog.maps[0].id, package: catalog.maps[0].sha256 };
  await cli('load', 'test-fixtures/roundtrip.fmap');
  for (const name of ['a', 'b']) await cli('run', 'dummy', '--name', name);
  const [a, b] = await cli('ps');
  const info = async (s) => (await (await fetch(s.url + 'api/server-info')).json()).audience;
  const aa = await info(a),
    bb = await info(b);
  const { room } = await post('a', 'lobby/create', {
    world: 'demo-a',
    audience: aa,
    ...publication,
  });
  await assert.rejects(live('b', aa), /403/);
  const { id } = await post('b', 'lobby/request', { room });
  await post('a', 'lobby/answer', { room, id, offer: 'BX1-' + 'x'.repeat(54) });
  await post('b', 'lobby/receive', { id });
  await post('b', 'lobby/create', { world: 'demo-b', audience: bb, ...publication });
  const ma = await live('a', aa),
    mb = await live('b', bb),
    wa = await live('a'),
    wb = await live('b');
  const muted = await live('c');
  muted.send(JSON.stringify({ id: crypto.randomUUID(), text: '不可送达' }));
  await delay(250);
  assert.match(muted.events[0].error, /禁言/);
  const revoked = await live('b', aa);
  const sendA = await enter(a, 'a', aa),
    sendB = await enter(a, 'b', aa),
    other = await enter(b, 'b', bb);
  await delay(1100);
  assert.equal((await sendA()).players.length, 2);
  for (const s of [a, b])
    await evaluate(
      s,
      'globalThis.chats=[];world.onChat(e=>globalThis.chats.push([e.entity.player.userId,e.message,e.tick]));true',
    );
  const key = crypto.randomUUID();
  const result = await Promise.all([sendA('地图 A', key), sendA('地图 A', key)]);
  assert.equal(result[0].text, '地图 A', JSON.stringify(result));
  assert.deepEqual(result[0], result[1]);
  assert.match((await sendB('去死')).error, /违禁/);
  assert.equal((await sendB('你好')).text, '你好');
  assert.match((await sendB('你好')).error, /刷屏/);
  await post('a', 'lobby/disconnect', { room, subject: accounts.b.subject });
  await assert.rejects(live('b', aa), /403/);
  await delay(800);
  assert.equal((await other('另一个房间')).text, '另一个房间');
  wa.send(JSON.stringify({ id: crypto.randomUUID(), text: '世界', sub: 'b' }));
  await delay(600);
  assert.deepEqual(
    revoked.events.map((e) => e.text),
    ['地图 A', '你好'],
  );
  for (const ws of [ma, mb])
    assert.deepEqual(
      ws.events.map((e) => e.text),
      ['地图 A', '你好', '另一个房间'],
    );
  for (const ws of [wa, wb])
    assert.deepEqual(
      ws.events.map((e) => [e.sub, e.text]),
      [[accounts.a.subject, '世界']],
    );
  for (const [s, expected] of [
    [
      a,
      [
        ['hub:' + accounts.a.subject, '地图 A'],
        ['hub:' + accounts.b.subject, '你好'],
      ],
    ],
    [b, [['hub:' + accounts.b.subject, '另一个房间']]],
  ]) {
    const events = JSON.parse(await evaluate(s, 'JSON.stringify(globalThis.chats)'));
    assert.deepEqual(
      events.map((e) => e.slice(0, 2)),
      expected,
    );
    assert.ok(events.every((e) => e[2] > 0));
  }
  console.log(
    'PASS authenticated chat, membership, moderation, rate limit, channels, native events',
  );
  sockets.splice(0).forEach((s) => s.terminate());
  await close();
  env.FEATHER_ONLINE_MODE = '0';
  env.FEATHER_HUB_URL = 'http://127.0.0.1:1';
  await start();
  await cli('run', 'dummy', '--name', 'offline');
  const offline = (await cli('ps')).find((s) => s.id === 'offline');
  const local = await enter(offline);
  await delay(800);
  await evaluate(
    offline,
    'globalThis.localEvents=[];world.onChat(e=>localEvents.push(["world",e.message,e.tick]));world.querySelectorAll("player")[0].player.onChat(e=>localEvents.push(["player",e.message,e.tick]));true',
  );
  const onceId = crypto.randomUUID();
  await Promise.all([local('离线聊天', onceId), local('离线聊天', onceId)]);
  await delay(400);
  const events = JSON.parse(await evaluate(offline, 'JSON.stringify(localEvents)'));
  assert.deepEqual(
    events.map((e) => e.slice(0, 2)),
    [
      ['world', '离线聊天'],
      ['player', '离线聊天'],
    ],
  );
  assert.equal(events[0][2], events[1][2]);
  console.log('PASS offline world and player callbacks without Hub');
} finally {
  sockets.forEach((s) => s.terminate());
  await close();
  await rm(root, { recursive: true, force: true });
}
