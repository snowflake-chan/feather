// Run from the Feather checkout with built engine, daemon, CLI and sibling repos.
import { spawn, execFileSync } from 'node:child_process';
import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { once } from 'node:events';
import { resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import net from 'node:net';
const feather = process.cwd(),
  api = resolve('../feather-hub/apps/api'),
  boxie = resolve('../boxie');
const dir = mkdtempSync('/tmp/feather-social-');
const wrangler = resolve(api, 'node_modules/.bin/wrangler');
const children = [];
const run = (cwd, cmd, args, env = process.env) =>
  execFileSync(cmd, args, { cwd, env, stdio: 'inherit' });
function serve(cmd, args) {
  const child = spawn(cmd, args, {
    cwd: api,
    stdio: ['ignore', 'ignore', 'inherit'],
    detached: true,
  });
  children.push(child);
}
async function wait(url) {
  for (let i = 0; i < 100; i++) {
    if (children.some((p) => p.exitCode !== null)) throw Error('Local service exited');
    try {
      const r = await fetch(url);
      await r.arrayBuffer();
      if (r.ok) return;
    } catch {}
    await delay(150);
  }
  throw Error('Startup timeout ' + url);
}
try {
  for (const port of [18932, 18933]) {
    const probe = net.createServer().listen(port, '127.0.0.1');
    await once(probe, 'listening');
    probe.close();
  }
  const vars = dir + '/dev.env';
  const key = generateKeyPairSync('ed25519').privateKey.export({ format: 'jwk' });
  writeFileSync(
    vars,
    [
      'BETTER_AUTH_URL=http://127.0.0.1:18932',
      'WEB_ORIGIN=http://localhost:5173',
      'BETTER_AUTH_SECRET=' + randomUUID(),
      'JOIN_SIGNING_JWK=' + Buffer.from(JSON.stringify(key)).toString('base64'),
    ].join('\n'),
    { mode: 0o600 },
  );
  const local = ['--local', '--persist-to', dir + '/data'];
  const sql = [resolve('tests/chat.mjs'), resolve(api, 'tests/discover-live.mjs')]
    .map((f) => execFileSync(process.execPath, [f, '--seed'], { encoding: 'utf8' }))
    .join('\n');
  writeFileSync(dir + '/fixtures.sql', sql);
  run(api, wrangler, ['d1', 'migrations', 'apply', 'feather-hub', ...local]);
  run(api, wrangler, ['d1', 'execute', 'feather-hub', ...local, '--file', dir + '/fixtures.sql']);
  serve(wrangler, ['dev', ...local, '--ip', '127.0.0.1', '--port', '18932', '--env-file', vars]);
  serve(process.execPath, ['tests/discover-live.mjs', '--serve']);
  await wait('http://127.0.0.1:18932/api/health');
  await wait('http://127.0.0.1:18933/roundtrip.fmap');
  run(feather, process.execPath, ['tests/chat.mjs']);
  run(api, process.execPath, ['tests/friends-live.mjs']);
  run(api, process.execPath, ['tests/discover-live.mjs']);
  run(
    boxie,
    'go',
    ['test', '-count=1', '-v', '-run', 'TestChatPlay|TestFriendsNavigation|TestDiscover'],
    {
      ...process.env,
      BOXIE_CHAT_TEST: '1',
      BOXIE_DISCOVER_TEST: '1',
      PLAYWRIGHT_PATH: process.env.PLAYWRIGHT_PATH || resolve('../box4/node_modules/playwright'),
    },
  );
} finally {
  for (const child of children)
    if (child.exitCode === null && child.pid)
      try {
        process.kill(-child.pid, 'SIGTERM');
      } catch {}
  await delay(600);
  rmSync(dir, { recursive: true, force: true });
}
