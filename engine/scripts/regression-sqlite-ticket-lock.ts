import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { DatabaseSync } from 'node:sqlite';
import { SqliteDataStorage } from '../src/storage/sqlite-data-storage';
// Load shell source at runtime: engine's TypeScript rootDir excludes shell.
const { StorageScriptDB } = require('../../shell/src/shell/storage/storage-db-script');

const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
function open(file: string, projectNamespace: string, lockTimeoutMs = 3000) {
  return new SqliteDataStorage({
    path: file, projectNamespace, groupNamespace: 'shared', mode: 'play',
    lockTimeoutMs, logger: { log() {}, warn() {} } as any,
  });
}

// Exercise the real shell update and JSON request/result boundaries against the
// real adapter. This bridge does not start a daemon or a full game runtime.
function shell(storage: SqliteDataStorage) {
  const db = new StorageScriptDB('group', 'test', {
    server: { message: { dbFetch(request) {
      queueMicrotask(async () => {
        const p = JSON.parse(request.params);
        try {
          let result;
          switch (request.type) {
            case 'createTable': await storage.createTable('group', 'test'); break;
            case 'get': result = await storage.get('group', 'test', p.key, p.version, p.ticket); break;
            case 'set': await storage.set('group', 'test', p.key, p.value, p.ticket); break;
            default: throw new Error('unexpected request');
          }
          db.fetchDone(request.handle, JSON.stringify(result));
        } catch (error) {
          db.fetchError(request.handle, JSON.stringify({ status: 'SERVER_FETCH_ERROR', msg: String(error) }));
        }
      });
    } } },
  } as any, console as any, (event) => event());
  return db;
}

async function worker() {
  const storage = open(process.argv[3], 'child');
  await storage.connect();
  process.send!('waiting');
  const value = await storage.get('group', 'test', 'process', undefined, 'child-ticket');
  process.send!({ value: value?.value });
  await once(process, 'message');
  await storage.set('group', 'test', 'process', Number(value?.value) + 1, 'child-ticket');
  await storage.close();
  process.disconnect!();
}

async function main() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'feather-ticket-'));
  const file = path.join(root, 'data.sqlite');
  const a = open(file, 'map-a');
  const b = open(file, 'map-b');
  try {
    await Promise.all([a.connect(), b.connect()]);
    const sa = shell(a);
    const sb = shell(b);
    for (const clients of [[sa, sa], [sa, sb]]) {
      await a.set('group', 'test', 'count', 0);
      let calls = 0;
      await Promise.all(clients.map((client) => client.update('count', (prev) => {
        calls++;
        return Number(prev?.value) + 1;
      })));
      assert.equal((await a.get('group', 'test', 'count'))?.value, 2);
      assert.equal(calls, 2, 'each update callback executes exactly once');
    }
    let stressCalls = 0;
    await a.set('group', 'test', 'stress', 0);
    await Promise.all(Array.from({ length: 24 }, (_, i) => (i % 2 ? sa : sb).update('stress', (prev) => {
      stressCalls++;
      return Number(prev.value) + 1;
    })));
    assert.equal(stressCalls, 24);
    assert.equal((await a.get('group', 'test', 'stress'))?.value, 24);
    await a.remove('group', 'test', 'missing');
    await Promise.all([sa, sb].map((client) => client.update('missing', (prev) => Number(prev?.value ?? 0) + 1)));
    assert.equal((await a.get('group', 'test', 'missing'))?.value, 2);
    assert.equal(Object.keys(sa.wrappers).length, 0);
    assert.equal(Object.keys(sb.wrappers).length, 0);

    // Every key writer observes the ticket, including plain set/increment/remove.
    for (const operation of ['set', 'increment', 'remove']) {
      await a.set('group', 'test', 'held', 0);
      await a.get('group', 'test', 'held', undefined, operation);
      let done = false;
      const pending = (operation === 'set' ? b.set('group', 'test', 'held', 9)
        : operation === 'increment' ? b.increment('group', 'test', 'held', 1)
        : b.remove('group', 'test', 'held')).then(() => { done = true; });
      await delay(40);
      assert.equal(done, false);
      // Waiting for one key must not block the shard or another namespace.
      await b.set('group', 'test', 'unrelated', 1);
      await b.set('project', 'test', 'held', 7);
      await a.set('group', 'test', 'held', 1, operation);
      await pending;
      assert.equal((await a.get('group', 'test', 'held'))?.value,
        operation === 'set' ? 9 : operation === 'increment' ? 2 : undefined);
    }

    // A different OS process must wait before reading, then see the committed value.
    await a.set('group', 'test', 'process', 0);
    await a.get('group', 'test', 'process', undefined, 'parent-ticket');
    const child = fork(__filename, ['worker', file], { stdio: ['ignore', 'inherit', 'inherit', 'ipc'] });
    try {
      assert.equal((await once(child, 'message'))[0], 'waiting');
      let read = false;
      const acquired = once(child, 'message').then(([message]) => { read = true; return message; });
      await delay(80);
      assert.equal(read, false);
      await a.set('group', 'test', 'process', 1, 'parent-ticket');
      assert.deepEqual(await acquired, { value: 1 });
      const exited = once(child, 'exit');
      child.send('commit');
      assert.equal((await exited)[0], 0);
      assert.equal((await a.get('group', 'test', 'process'))?.value, 2);
    } finally {
      if (child.exitCode === null) child.kill();
    }

    const impatient = open(file, 'impatient', 1000);
    await impatient.connect();
    try {
      await a.get('group', 'test', 'timeout', undefined, 'held-timeout');
      await assert.rejects(impatient.get('group', 'test', 'timeout', undefined, 'waiting-timeout'), /timed out/);
      await a.set('group', 'test', 'timeout', 1, 'held-timeout');
      await impatient.get('group', 'test', 'expires', undefined, 'expires');
      await delay(1050);
      await assert.rejects(impatient.set('group', 'test', 'expires', 99, 'expires'), /ticket/);
      await b.set('group', 'test', 'expires', 1);
    } finally {
      await impatient.close();
    }

    // Expiry/fencing with a paused owner: steal an expired database lease while
    // its in-memory timeout has not fired, then reject the old ticket's commit.
    await a.get('group', 'test', 'fenced', undefined, 'old');
    const raw = new DatabaseSync(file);
    raw.prepare('UPDATE storage_key_locks SET expires_at = 0').run();
    raw.close();
    await b.get('group', 'test', 'fenced', undefined, 'new');
    await assert.rejects(a.set('group', 'test', 'fenced', 99, 'old'), /expired|lost/);
    await b.set('group', 'test', 'fenced', 1, 'new');
    assert.equal((await a.get('group', 'test', 'fenced'))?.value, 1);

    // A real SQLite writer lock must be retried asynchronously so a timer on
    // this same thread can release it. Synchronous busy waits would deadlock.
    const busy = new DatabaseSync(file);
    busy.exec('BEGIN IMMEDIATE');
    const pendingBusy = b.increment('group', 'test', 'busy', 1);
    setTimeout(() => busy.exec('COMMIT'), 40);
    assert.equal(await pendingBusy, 1);
    busy.close();

    // Invalid reads release their ticket, instead of leaving the key blocked.
    await assert.rejects(a.get('group', 'invalid table', 'key', undefined, 'bad-read'));
    assert.equal((a as any).tickets.size, 0);
    await assert.rejects(a.get('group', 'test', 'key', undefined, 'duplicate').then(async () => {
      await a.get('group', 'test', 'key', undefined, 'duplicate');
    }), /duplicate/);
    await a.set('group', 'test', 'key', 1, 'duplicate');

    // Graceful close releases tickets. Abandoned leases recover after timeout.
    await a.get('group', 'test', 'closed', undefined, 'close');
    await a.close();
    await b.set('group', 'test', 'closed', 1);
    const abandoned = new DatabaseSync(file);
    abandoned.prepare('INSERT INTO storage_key_locks VALUES (?, ?, ?)')
      .run('group\0shared\0play\0test\0abandoned', 'dead-process', Date.now() + 50);
    abandoned.close();
    await b.set('group', 'test', 'abandoned', 1);
    assert.equal((await b.get('group', 'test', 'abandoned'))?.value, 1);
    console.log('SQLite ticket locks: callbacks once, shared objects/processes, writer exclusion, fencing and recovery passed.');
  } finally {
    await a.close();
    await b.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
}

(process.argv[2] === 'worker' ? worker() : main()).catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
