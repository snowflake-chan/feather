import assert from 'node:assert/strict';
import { GameServer } from '../src/index';
import { ScriptHost } from '../src/script/script-host';
import { StorageController } from '../src/storage/storage-controller';
import { SQLJSDB } from '../src/storage/sqljs';

async function main() {
  const calls: string[] = [];
  const event = () => ({ unsubAll: () => { calls.push('events'); } });
  const game = Object.assign(Object.create(GameServer.prototype), {
    _closed: false,
    _disposers: [() => { throw new Error('disposer failed'); }, () => new Promise<void>(() => {})],
    scheduler: { clearInterval: () => { calls.push('tick'); } },
    script: { close: async () => { calls.push('script'); } },
    webSocket: { close: () => { calls.push('backend'); } },
    server: { destroy: () => { calls.push('network'); throw new Error('network failed'); } },
    onReady: event(), onPoll: event(), onTick: event(),
    state: { logger: { info() {} } },
  }) as GameServer;
  const closing = game.close();
  assert.equal(closing, game.close());
  await assert.rejects(closing, /timed out.*disposer failed.*network failed/);
  assert.ok(calls.includes('script'));
  assert.ok(calls.includes('backend'));
  assert.ok(calls.includes('events'));
  assert.equal((game.server as any).protocols.length, 0);
  await assert.rejects(game.start(), /closing or closed/);

  const host = Object.assign(Object.create(ScriptHost.prototype), {
    scriptServer: {
      terminateWorkers: () => { calls.push('terminate'); },
      close: () => { calls.push('transport'); },
      waitForWorkers: async () => { calls.push('exit'); },
    },
    stop: () => new Promise<void>(() => {}),
    onConsoleLog: event(), onConsoleClear: event(), onException: event(), onScriptCrash: event(),
    muServer: { destroy: () => { calls.push('script network'); } },
    storage: { close: async () => { calls.push('storage'); throw new Error('storage failed'); } },
  }) as ScriptHost;
  const hostClose = host.close();
  assert.equal(hostClose, host.close());
  await assert.rejects(hostClose, /stop script.*timed out.*storage failed/);
  for (const step of ['terminate', 'transport', 'exit', 'script network', 'storage']) {
    assert.ok(calls.includes(step), `missing cleanup: ${step}`);
  }
  await assert.rejects(host.start(), /closing or closed/);

  let storageClosed = false;
  const storage = Object.assign(Object.create(StorageController.prototype), {
    _limiters: { reset() {} },
    state: { storage: { db: { close() { /* intentionally never calls back */ } } } },
    dbServer: { close: async () => { storageClosed = true; } },
  }) as StorageController;
  const storageClose = storage.close();
  assert.equal(storageClose, storage.close());
  await assert.rejects(storageClose, /legacy database.*timed out/);
  assert.equal(storageClosed, true, 'legacy database must not block persistent storage cleanup');

  // SQLJSDB must actually settle the callback contract used by StorageController.close.
  let successes = 0;
  let failures = 0;
  new SQLJSDB({ close() {} }, null as any, 1).close({
    onSuccess: () => { successes++; }, onError: () => { failures++; },
  });
  new SQLJSDB({ close() { throw new Error('sql close failed'); } }, null as any, 1).close({
    onSuccess: () => { successes++; }, onError: () => { failures++; },
  });
  assert.equal(successes, 1);
  assert.equal(failures, 1);
  console.log('engine shutdown regression passed');
}
main().catch(error => { console.error(error); process.exitCode = 1; });
