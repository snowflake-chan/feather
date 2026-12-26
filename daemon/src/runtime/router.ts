import http from 'node:http';
import { Duplex } from 'node:stream';
import { MessageChannel, MessagePort, Worker } from 'node:worker_threads';
import { once } from 'node:events';

// One port per HTTP exchange or upgraded connection. Acknowledging only after
// push/read gives both directions stream backpressure across the thread boundary.
export class PortSocket extends Duplex {
  // Thread-local maximum across connections, in bytes, sampled at dispatch.
  static peakWriteBytes = 0;
  private pending?: (error?: Error | null) => void;
  private blocked = false;
  constructor(
    private readonly port: MessagePort,
    readonly remoteAddress?: string,
  ) {
    super();
    port.on('message', (data) => {
      this.timer?.refresh();
      if (data === 'ack') {
        const cb = this.pending;
        this.pending = undefined;
        cb?.();
      } else if (data === null) this.push(null);
      else if (this.push(Buffer.from(data.buffer, data.byteOffset, data.byteLength)))
        port.postMessage('ack');
      else this.blocked = true;
    });
    port.once('close', () => this.destroy());
  }
  _read() {
    if (this.blocked) {
      this.blocked = false;
      this.port.postMessage('ack');
    }
  }
  _write(data: Buffer, _: string, cb: (error?: Error | null) => void) {
    PortSocket.peakWriteBytes = Math.max(PortSocket.peakWriteBytes, this.writableLength);
    if (this.writableLength > 16 * 1024 * 1024) {
      cb(Error('Connection output queue exceeded 16 MiB'));
      return;
    }
    this.pending = cb;
    this.timer?.refresh();
    const bytes = new Uint8Array(data);
    this.port.postMessage(bytes, [bytes.buffer]);
  }
  _final(cb: () => void) {
    this.port.postMessage(null);
    cb();
  }
  _destroy(error: Error | null, cb: (err: Error | null) => void) {
    clearTimeout(this.timer);
    this.port.close();
    this.pending?.(error || new Error('connection closed'));
    cb(error);
  }
  private timer?: NodeJS.Timeout;
  setTimeout(ms: number, cb?: () => void) {
    clearTimeout(this.timer);
    if (cb) this.once('timeout', cb);
    if (ms > 0) this.timer = setTimeout(() => this.emit('timeout'), ms).unref();
    return this;
  }
  setNoDelay() {
    return this;
  }
  setKeepAlive() {
    return this;
  }
  ref() {
    this.port.ref();
    return this;
  }
  unref() {
    this.port.unref();
    return this;
  }
}

export class GameRouter {
  port = 0;
  private readonly server = http.createServer();
  constructor(resolve: (id: string) => Worker | undefined) {
    const connect = (req: http.IncomingMessage) => {
      const match = /^\/instances\/([\w.-]+)(?=\/|\?|$)/.exec(req.url || '');
      const worker = match && resolve(match[1]);
      if (!worker) return;
      const path = req.url!.slice(match![0].length);
      const { port1, port2 } = new MessageChannel();
      worker.postMessage({ type: 'connection', port: port2, address: req.socket.remoteAddress }, [
        port2,
      ]);
      return { socket: new PortSocket(port1), path: path.startsWith('/') ? path : '/' + path };
    };
    this.server.on('request', (req, res) => {
      const link = connect(req);
      if (!link) {
        res.writeHead(404).end('Instance not running');
        return;
      }
      const upstream = http.request(
        {
          method: req.method,
          path: link.path,
          headers: { ...req.headers, connection: 'close' },
          createConnection: () => link.socket,
        },
        (reply) => {
          delete reply.headers.connection;
          res.writeHead(reply.statusCode!, reply.headers);
          reply.on('error', () => res.destroy()).pipe(res);
        },
      );
      upstream.on('error', () => {
        if (!res.headersSent) res.writeHead(502);
        res.end();
      });
      res.once('close', () => upstream.destroy());
      req.pipe(upstream);
    });
    this.server.on('upgrade', (req, client, head) => {
      const link = connect(req);
      if (!link) {
        client.end('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
        return;
      }
      const { socket, path } = link;
      client.on('error', () => socket.destroy()).once('close', () => socket.destroy());
      socket.on('error', () => client.destroy()).once('close', () => client.destroy());
      let headers = req.method + ' ' + path + ' HTTP/1.1\r\n';
      for (let i = 0; i < req.rawHeaders.length; i += 2)
        headers += req.rawHeaders[i] + ': ' + req.rawHeaders[i + 1] + '\r\n';
      socket.write(headers + '\r\n', 'latin1');
      if (head.length) socket.write(head);
      client.pipe(socket).pipe(client);
    });
  }
  async open(port: number) {
    this.server.listen(port, '127.0.0.1');
    await once(this.server, 'listening');
    this.port = (this.server.address() as import('net').AddressInfo).port;
  }
  close() {
    this.server.close();
    this.server.closeAllConnections();
  }
}
