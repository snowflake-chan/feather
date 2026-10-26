import type { Server as HttpServer } from 'node:http';
import type { Server as HttpsServer } from 'node:https';
import { closeSteps, closeHttpConnections } from 'feather-engine/shutdown';

export interface ShutdownHandle {
  result: {
    game: { close(): Promise<void> };
    httpServer: HttpServer | HttpsServer;
    scriptServer: { close(): void; waitForWorkers?(): Promise<void> };
  };
  closing?: Promise<void>;
}

/** Retain the same result on retries. A timeout cannot cancel or prove cleanup. */
export function closeMap(handle: ShutdownHandle, timeoutMs = 8000): Promise<void> {
  if (handle.closing) return handle.closing;
  handle.closing = Promise.resolve().then(async () => {
    // Stop ticks and admission together; a stuck game close must not leave its
    // HTTP listener accepting new sessions until the game deadline expires.
    const gameClose = Promise.resolve().then(() => handle.result.game.close());
    gameClose.catch(() => {});
    await closeSteps([
      { name: 'HTTP connections', close: () => closeHttpConnections(handle.result.httpServer) },
      { name: 'game', close: () => gameClose, timeoutMs },
      { name: 'script transport fallback', close: () => handle.result.scriptServer.close() },
      { name: 'script worker exit', close: () => handle.result.scriptServer.waitForWorkers?.() },
    ]);
  });
  return handle.closing;
}

/** Only acknowledge success after all resources have completed cleanup. */
export async function stopMapHandle(
  handles: Map<string, ShutdownHandle>, id: string, requestId: number | undefined,
  send: (message: unknown) => void, timeoutMs = 8000,
): Promise<void> {
  const handle = handles.get(id);
  if (!handle) {
    send({ type: 'mapStopped', id, requestId });
    return;
  }
  try {
    await closeMap(handle, timeoutMs);
    handles.delete(id);
    send({ type: 'mapStopped', id, requestId });
  } catch (error) {
    send({ type: 'mapStopFailed', id, requestId,
      error: error instanceof Error ? error.message : String(error) });
  }
}
