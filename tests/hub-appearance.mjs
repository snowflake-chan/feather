// Integration test against the isolated Hub described in README.md. Never target production.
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
async function account(index) {
  const root = 'http://127.0.0.1:18932/api/';
  const headers = {
    origin: 'http://localhost:5173',
    'Content-Type': 'application/json',
    'X-Feather-Consent': '1',
  };

  let user = 'demo' + Date.now();
  let signup = await fetch(root + 'auth/sign-up/email', {
    method: 'POST',
    headers,
    body: JSON.stringify({
      username: user,
      name: user,
      email: user + '@example.com',
      password: crypto.randomUUID(),
    }),
  });
  if (!signup.ok) throw Error(await signup.text());
  const request = async (path = '', body, status = 200, method = body ? 'POST' : 'GET') => {
    const r = await fetch(root + 'appearance' + path, { method, headers, body });
    let data = await r.json();
    assert.equal(r.status, status, JSON.stringify(data).slice(0, 100));
    return data;
  };
  await request('', undefined, 401);
  headers.cookie = signup.headers.get('set-cookie').split(';')[0];
  let a = await request();
  assert.ok(a.catalog.length >= 2);
  let skin_id = a.catalog[index].id;

  assert.equal(
    Object.keys((await request('/skin', JSON.stringify({ skin_id }))).wearing_skins).length,
    18,
  );

  const subject = (await signup.json()).user.id,
    code_verifier = 'v'.repeat(43),
    redirect_uri = 'http://127.0.0.1:18123/callback',
    client_id = 'boxie';
  const code_challenge = Buffer.from(
    await crypto.subtle.digest('SHA-256', new TextEncoder().encode(code_verifier)),
  ).toString('base64url');
  const post = async (path, p) =>
    (
      await fetch(root + 'oauth/' + path, { method: 'POST', headers, body: new URLSearchParams(p) })
    ).json();
  const grant = await post('authorize', {
    subject,
    client_id,
    redirect_uri,
    code_challenge,
    code_challenge_method: 'S256',
    response_type: 'code',
    scope: 'profile',
    state: code_verifier,
    decision: 'allow',
  });
  const code = new URL(grant.redirect).searchParams.get('code');
  const token = await post('token', {
    client_id,
    redirect_uri,
    code,
    code_verifier,
    grant_type: 'authorization_code',
  });
  const info = await (
    await fetch(root + 'oauth/userinfo', {
      headers: { Authorization: 'Bearer ' + token.access_token },
    })
  ).json();

  const join = async (audience) => {
    const response = await fetch(root + 'oauth/join', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + token.access_token },
      body: new URLSearchParams({ audience }),
    });
    assert.equal(response.status, 200);
    return (await response.json()).join_token;
  };
  const rename = async (name) => {
    const r = await fetch(root + 'auth/update-user', {
      method: 'POST',
      headers,
      body: JSON.stringify({ name }),
    });
    assert.equal(r.status, 200);
  };
  return { ...info, join, rename };
}
try {
  await start();
  await cli('load', 'test-fixtures/roundtrip.fmap');
  await cli('run', 'dummy', '--name', 'a');
  await cli('run', 'dummy', '--name', 'b');
  const [a, b] = await cli('ps');
  const serverInfo = async (server) => (await fetch(server.url + 'api/server-info')).json();
  const { audience, onlineMode } = await serverInfo(a);
  assert.equal(onlineMode, true);
  const connect = (server, ticket) =>
    fetch(server.url + 'api/session', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'X-Feather-Join': ticket },
      body: '{}',
    });
  const evaluate = async (expr) =>
    (
      await promisify(execFile)('bin/feather', ['eval', a.id, expr], { env, timeout: 15000 })
    ).stdout.trim();
  const users = [];
  let clients = [],
    seen = [[], []],
    outfits = [];
  for (let i = 0; i < 2; i++) {
    let info = await account(i);
    users.push(info);
    const ticket = await info.join(audience);
    if (!i) {
      for (const bad of ['', info.appearance_ticket, ticket.slice(0, -5) + 'AAAAA'])
        assert.equal((await connect(a, bad)).status, 401);
      assert.equal((await connect(b, ticket)).status, 401);
    }
    const [r, replay] = (await Promise.all([connect(a, ticket), connect(a, ticket)])).sort(
      (x, y) => x.status - y.status,
    );
    assert.equal(r.status, 200);
    assert.equal(replay.status, 401);
    const { config } = await r.json();
    console.log('skin', info.skin_id, config.hubSkin, r.headers.get('X-Feather-Hub-Skin'));
    assert.equal(config.hubSkin, true);
    for (const hash of Object.values(info.wearing_skins)) {
      let part = await fetch(a.url + 'avatar/m/' + hash);
      assert.equal(part.status, 200);
      assert.equal(
        createHash('sha256')
          .update(Buffer.from(await part.arrayBuffer()))
          .digest('base64url'),
        hash,
      );
    }
    outfits.push(Object.values(info.wearing_skins));
    let ws = await session(a.url, config);
    ws.on('message', (data) => seen[i].push(data));
    clients.push(ws);
    // MuDB Play join: NetLog (3 messages + raw), Model (raw), Net.join (index 2).
    ws.send(Buffer.from([7]));
    await delay(300);
  }
  await delay(1200);
  assert.equal((await api('instances/a/stats')).players, 2);
  for (const packets of seen) {
    const data = Buffer.concat(packets);
    for (const keys of outfits) assert.equal(keys.filter((h) => data.includes(h)).length, 18);
  }
  console.log('PASS two concurrent players, 36 parts');
  const identity =
    'JSON.stringify(world.querySelectorAll("player").map(e=>[e.player.userId,e.player.userKey,e.player.name]))';
  const before = await evaluate(identity);
  for (const u of users) assert.ok(before.includes('hub:' + u.sub), before);
  const stable = 'hub:' + users[0].sub;
  const player =
    'world.querySelectorAll("player").find(e=>e.player.userId===' +
    JSON.stringify(stable) +
    ').player';
  assert.equal(await evaluate(player + '.userKey'), stable);
  await evaluate('storage.getDataStorage("hub-save").set(' + player + '.userKey,731)');
  await delay(500);
  clients.forEach((c) => c.terminate());
  await delay(600);
  await users[0].rename('新昵称');
  const fresh = await connect(a, await users[0].join(audience));
  const ws = await session(a.url, (await fresh.json()).config);
  ws.send(Buffer.from([7]));
  await delay(600);
  const after = await evaluate(identity);
  assert.ok(after.includes('hub:' + users[0].sub) && after.includes('新昵称'), after);
  assert.equal(await evaluate(player + '.userKey'), stable);
  await evaluate(
    'storage.getDataStorage("hub-save").get(' +
      player +
      '.userKey).then(x=>globalThis.readBack=x.value)',
  );
  await delay(500);
  assert.equal(await evaluate('globalThis.readBack'), '731');
  ws.terminate();
  const oldTicket = await users[0].join(audience);
  await cli('restart', a.id);
  assert.notEqual((await serverInfo(a)).audience, audience);
  assert.equal((await connect(a, oldTicket)).status, 401);
  const other = await connect(b, await users[0].join((await serverInfo(b)).audience));
  const next = await session(b.url, (await other.json()).config);
  next.send(Buffer.from([7]));
  await delay(600);
  const check = await promisify(execFile)('bin/feather', ['eval', b.id, player + '.userKey'], {
    env,
  });
  assert.equal(check.stdout.trim(), stable);
  next.terminate();
  console.log('PASS rename, replay, wrong instance and invalid credentials');
} finally {
  await close();
  await rm(root, { recursive: true, force: true });
}
