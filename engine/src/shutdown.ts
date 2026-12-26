import type http from 'http';
import type https from 'https';
import type { Socket } from 'net';

export interface CloseStep {
  name: string;
  close: () => void | Promise<void>;
  timeoutMs?: number;
}

/** A deadline stops waiting, never claims to cancel the underlying operation. */
export function withCloseDeadline<T>(task: Promise<T>, ms: number, name: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${name} timed out after ${ms}ms`)), ms);
    task.then(value => { clearTimeout(timer); resolve(value); }, error => {
      clearTimeout(timer);
      reject(error);
    });
  });
}

/** Preserve ordering, attempt every resource, and report all incomplete cleanup. */
export async function closeSteps(steps: CloseStep[]): Promise<void> {
  const errors: string[] = [];
  for (const step of steps) {
    try {
      await withCloseDeadline(Promise.resolve().then(step.close), step.timeoutMs ?? 1000, step.name);
    } catch (error) {
      errors.push(`${step.name}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  if (errors.length) throw new Error(`Cleanup incomplete: ${errors.join('; ')}`);
}

type HttpServer = http.Server | https.Server;
const connections = new WeakMap<HttpServer, Set<Socket>>();

/** Install before listen(): upgraded WebSockets remain in this owned socket set. */
export function trackHttpConnections(server: HttpServer): void {
  if (connections.has(server)) return;
  const sockets = new Set<Socket>();
  connections.set(server, sockets);
  server.on('connection', (socket: Socket) => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
  });
}

export async function closeHttpConnections(server: HttpServer): Promise<void> {
  const sockets = connections.get(server);
  if (!sockets) throw new Error('HTTP connections were not tracked before listen');
  const closed = new Promise<void>((resolve, reject) => {
    server.close(error => {
      if (error && (error as NodeJS.ErrnoException).code !== 'ERR_SERVER_NOT_RUNNING') reject(error);
      else resolve();
    });
  });
  const socketClosures = Array.from(sockets, socket => new Promise<void>(resolve => {
    socket.once('close', () => resolve());
    socket.destroy();
  }));
  await Promise.all([closed, ...socketClosures]);
}
