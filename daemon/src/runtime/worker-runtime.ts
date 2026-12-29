import { createInterface } from 'node:readline';
import path from 'node:path';
import { Worker } from 'node:worker_threads';

import type { SharedArenaSpec } from 'feather-engine/content-arena';

import type { MapSpec, MapStats, WorkerUsage } from '../contract';
import { ensureLocalConfig } from './local-config';
import { type CpuSnapshot, deriveCpuPercent, toWorkerUsage } from './worker-usage';

/** 两次 CPU 采样之间的最小窗口：太短的窗口会被启动抖动主导，出来一串离谱数字 */
const MIN_CPU_WINDOW_MS = 1000;

export interface EngineInput {
  spec: MapSpec;
  dataRoot: string;
  contentArena?: SharedArenaSpec;
}
interface Options extends EngineInput {
  onLog(stream: 'stdout' | 'stderr', message: string): void;
  allocate(mapId: string, serverId: string): Promise<{ serverId: string; playHash: string }>;
  onStats(stats: MapStats): void;
  onExit(code: number): void;
}

export class WorkerRuntime {
  private _worker?: Worker;
  private _cpuBaseline?: CpuSnapshot;
  private _usage?: WorkerUsage;
  private _usageAt = 0;
  private seq = 0;
  private readonly pending = new Map<number, { finish(error?: Error, value?: string): void }>();
  constructor(private readonly options: Options) {}
  get worker() {
    return this._worker;
  }

  async start() {
    const { spec, dataRoot, contentArena, onLog, onStats, onExit } = this.options;
    const worker = (this._worker = new Worker(path.join(__dirname, 'engine-worker-entry.js'), {
      workerData: { spec, dataRoot, contentArena },
      env: { ...process.env, BOX_LOCAL_CONFIG_PATH: ensureLocalConfig(dataRoot, spec.publicPort!) },
      stdout: true,
      stderr: true,
    }));
    for (const stream of ['stdout', 'stderr'] as const) {
      const lines = createInterface({ input: worker[stream], crlfDelay: Infinity });
      lines.on('line', (line) => onLog(stream, line));
    }
    worker.once('online', () => this._primeCpuBaseline());
    const ready = this.wait(0, 30000);
    worker.on('message', (msg) => {
      if (msg.type === 'teleport') {
        this.options.allocate(msg.mapId, msg.serverId).then(
          value => msg.port.postMessage({ value }),
          error => msg.port.postMessage({ error: String(error) }),
        ).finally(() => msg.port.close());
      }
      if (msg.type === 'ready') this.pending.get(0)?.finish();
      if (msg.type === 'stats') onStats(msg.stats);
      if (msg.type === 'reply')
        this.pending
          .get(msg.requestId)
          ?.finish(msg.error ? Error(msg.error) : undefined, msg.value);
    });
    worker.once('error', (error) => {
      onLog('stderr', error.stack || error.message);
      this.pending.get(0)?.finish(error);
    });
    worker.once('exit', (code) => {
      this._worker = undefined;
      for (const request of this.pending.values())
        request.finish(Error('Engine exited with code ' + code));
      onExit(code);
    });
    await ready;
  }

  private wait(id: number, ms: number) {
    return new Promise<string>((resolve, reject) => {
      const finish = (error?: Error, value = '') => {
        clearTimeout(timer);
        this.pending.delete(id);
        if (error) reject(error);
        else resolve(value);
      };
      const timer = setTimeout(
        () => finish(Error('Engine request timed out after ' + ms + ' ms')),
        ms,
      );
      this.pending.set(id, { finish });
    });
  }
  private request(type: 'eval' | 'stop', ms: number, command?: string) {
    if (!this._worker) throw Error('Instance has exited');
    const requestId = ++this.seq;
    this._worker.postMessage({ type, requestId, command });
    return this.wait(requestId, ms);
  }
  eval(command: string) {
    return this.request('eval', 10000, command);
  }
  async stop(timeoutMs = 5000) {
    if (!this._worker) return;
    try {
      const deadline = Date.now() + timeoutMs;
      await this.request('stop', timeoutMs);
      const worker = this._worker;
      if (!worker) return;
      // An acknowledgement means game cleanup completed. Native callbacks
      // can still be running. Prefer a natural exit within the same deadline.
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, Math.max(0, deadline - Date.now()));
        worker.once('exit', () => {
          clearTimeout(timer);
          resolve();
        });
      });
      if (!this._worker) return;
      this.options.onLog('stderr', 'Worker did not drain before stop deadline');
    } catch (error) {
      this.options.onLog('stderr', 'Forced engine termination: ' + String(error));
    }
    await this.terminate();
  }
  async terminate(timeoutMs = 5000) {
    const worker = this._worker;
    if (!worker) return;
    // An abrupt Node teardown can strand the native cleanup hook while
    // another isolate holds host references. Drop guests first if the
    // engine thread can still answer, even when guest JS itself is stuck.
    try {
      const exited = new Promise<void>((resolve) => worker.once('exit', () => resolve()));
      worker.postMessage({ type: 'dispose' });
      let deadline: NodeJS.Timeout | undefined;
      try {
        await Promise.race([
          exited,
          new Promise<void>((resolve) => {
            deadline = setTimeout(resolve, Math.min(timeoutMs, 500));
          }),
        ]);
      } finally {
        clearTimeout(deadline);
      }
    } catch {
      // A blocked engine still needs the hard termination path.
    }
    if (!this._worker) return;
    // Native cleanup hooks can outlive Node's termination request. Keep the
    // worker registered until its exit event, even if this operation fails.
    let timer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        worker.terminate(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(Error('Worker exit not confirmed')), timeoutMs);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  public async sampleUsage(minWindowMs = MIN_CPU_WINDOW_MS): Promise<WorkerUsage | undefined> {
    const worker = this._worker;
    if (!worker) return this._usage;
    const now = Date.now();
    if (this._usage && now - this._usageAt < minWindowMs) return this._usage;

    let heap: Awaited<ReturnType<Worker['getHeapStatistics']>>;
    let cpu: NodeJS.CpuUsage;
    try {
      [heap, cpu] = await Promise.all([worker.getHeapStatistics(), worker.cpuUsage()]);
    } catch {
      // worker 正在退出 / 已终止：给最后一次成功的样本，别抛
      return this._usage;
    }
    if (this._worker !== worker) return this._usage;

    const current: CpuSnapshot = { user: cpu.user, system: cpu.system, at: now };
    const cpuPercent = deriveCpuPercent(this._cpuBaseline, current);
    this._cpuBaseline = current;
    this._usage = toWorkerUsage(heap, cpuPercent, new Date(now).toISOString());
    // 缺 CPU 的样本（还没有基线）不进缓存，让下一次调用立刻重算，而不是把 undefined
    // 钉住一整个窗口。
    this._usageAt = cpuPercent === undefined ? 0 : now;
    return this._usage;
  }

  private _primeCpuBaseline() {
    const worker = this._worker;
    if (!worker) return;
    worker
      .cpuUsage()
      .then((usage) => {
        if (this._worker !== worker) return;
        this._cpuBaseline = { user: usage.user, system: usage.system, at: Date.now() };
      })
      .catch(() => {
        // worker 还没起来就退了，下次采样会自己补基线
      });
  }
}
