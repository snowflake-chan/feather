import { MessageChannel, parentPort, workerData } from 'node:worker_threads';
import { installSharedContentArena } from 'feather-engine/content-arena';
import { getConfig } from 'feather-engine/config';
import { setTeleportAllocator, startServer } from 'feather-engine/entry';
import { createScriptServer } from 'feather-engine/ivm';
import { buildMapConfig, resolveMapPaths } from './config';
import { collectStats } from './stats';
import { closeMap, type ShutdownHandle } from './map-shutdown';
import { PortSocket } from './router';
import type { EngineInput } from './worker-runtime';

const port = parentPort!;
const { spec, dataRoot, contentArena }: EngineInput = workerData;
async function main() {
  if (contentArena) installSharedContentArena(contentArena);
  const config = buildMapConfig(await getConfig(), spec, dataRoot);
  setTeleportAllocator((mapId, serverId) => new Promise((resolve, reject) => {
    const { port1, port2 } = new MessageChannel();
    port1.once('message', reply => {
      port1.close();
      if (reply.error) reject(Error(reply.error));
      else resolve(reply.value);
    });
    port1.once('close', () => reject(Error('Teleport channel closed')));
    port.postMessage({ type: 'teleport', mapId, serverId, port: port2 }, [port2]);
  }));
  const scriptServer = createScriptServer(
    config.SCRIPT_MEMORY_LIMIT ?? 128,
    config.scriptTimeout ?? 5000,
  );
  const result = await startServer(config, {
    scriptServer,
    paths: resolveMapPaths(dataRoot, spec),
  });
  const handle: ShutdownHandle = { result };
  const { game, httpServer } = result;
  const startedAt = Date.now();
  let sample = {
    previousTime: startedAt,
    previousTick: game.state.clock.tick,
    previousTickTimeSum: game.state.perf.avgTickTime,
    previousTickCounter: game.state.perf.tickCounter,
  };
  const timer = setInterval(() => {
    const { stats, ...next } = collectStats({ game, startedAt, ...sample });
    sample = next;
    port.postMessage({
      type: 'stats',
      stats: { ...stats, ...game.tickMetrics(), peakWriteBytes: PortSocket.peakWriteBytes },
    });
  }, 1000);
  port.on('message', async (message) => {
    const { type, requestId } = message;
    if (type === 'connection') {
      if (handle.closing) message.port.close();
      else httpServer.emit('connection', new PortSocket(message.port, message.address));
      return;
    }
    try {
      let value;
      if (type === 'dispose') {
        clearInterval(timer);
        process.exitCode = 1;
        scriptServer.disposeScripts();
        // Let libuv drain outstanding native completions on this thread.
        // The parent still enforces the deadline if any handle stays live.
        port.close();
        await closeMap(handle);
        return;
      } else if (type === 'stop') {
        clearInterval(timer);
        await closeMap(handle);
      } else if (type === 'eval' && !handle.closing) {
        value = await game.script.scriptEval(message.command);
      } else throw Error('instance is stopping');
      port.postMessage({ type: 'reply', requestId, value });
      // Let the worker drain native IVM completion callbacks before Node teardown.
      if (type === 'stop') port.close();
    } catch (error) {
      port.postMessage({ type: 'reply', requestId, error: String(error) });
    }
  });
  port.postMessage({ type: 'ready' });
}
main().catch((error) => {
  throw error;
});
