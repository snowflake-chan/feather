import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { readSharedArenaUsage, type SharedArenaSpec } from 'feather-engine/content-arena';

import type {
  CreateDaemonOptions,
  DaemonEvent,
  DaemonHandle,
  DaemonInfo,
  DestroyOptions,
  LogEntry,
  LogOptions,
  MapDefinition,
  MapSpec,
  MapStats,
  InstanceStatus,
  MapLimits,
  MapStatus,
  Operation,
  StopOptions,
} from './contract';
import { createContentArenaSpec } from './runtime/content-arena';

import { WorkerRuntime } from './runtime/worker-runtime';
import { GameRouter } from './runtime/router';
import { projectHash, prepareImport, type ImportOptions, type ImportResult } from './import';

export const VERSION: string = require('../../package.json').version;
const API_VERSION = 'v1';
const MAX_LOG_LINES = 2000;
const MAX_EVENTS = 2000;
/** 连续自动重启上限；超过就放弃，把错误留在 status 里等人处理 */
const MAX_RESTART_ATTEMPTS = 5;
/** 跑够这么久才算「站住了」，下一次崩溃才重新计数（防止起完就崩的毒图无限循环） */
const STABLE_RUN_MS = 60_000;
/** 退避上限 */
const MAX_RESTART_DELAY_MS = 30_000;

interface MapRecord {
  spec: MapSpec;
  status: MapStatus;
  stats?: MapStats;
  workerId?: string;
  busy?: boolean;
  removing?: boolean;
}

function now() {
  return new Date().toISOString();
}

function makeOperation(kind: Operation['kind'], mapId: string): Operation {
  return {
    id: crypto.randomUUID(),
    mapId,
    kind,
    state: 'running',
    createdAt: now(),
  };
}

export class Daemon implements DaemonHandle {
  private readonly _startedAt = Date.now();
  private readonly _records = new Map<string, MapRecord>();
  private readonly _definitions = new Map<string, MapDefinition>();
  private readonly _definitionSpecs = new Map<string, MapSpec>();
  private readonly _workers = new Map<string, WorkerRuntime>();
  readonly router = new GameRouter((id) => {
    const record = this._records.get(id);
    if (record?.status.state === 'running' && record.workerId)
      return this._workers.get(record.workerId)?.worker;
  });
  private readonly _operations = new Map<string, Operation>();
  private readonly _events: DaemonEvent[] = [];
  private readonly _workerLogs = new Map<string, LogEntry[]>();
  private readonly _stateFile: string;
  private _workerSeq = 0;
  private _closed = false;
  /** 懒创建：没有图要跑就不必占这块地址空间 */
  private _contentArena?: SharedArenaSpec;
  private _contentArenaResolved = false;
  /** 崩溃后的重启退避定时器；按 map id 去重，手动操作会取消 */
  private readonly _restartTimers = new Map<string, NodeJS.Timeout>();
  /** 连续重启次数；成功跑起来一次就清零，用来给毒图兜底 */
  private readonly _restartAttempts = new Map<string, number>();
  /** 正在由退避定时器拉起图的 id；用来区分「手动 start」和「自动重启」 */
  private readonly _restarting = new Set<string>();

  constructor(private readonly _options: CreateDaemonOptions) {
    this._options.dataDir = path.resolve(_options.dataDir || path.join(os.homedir(), '.feather'));
    fs.mkdirSync(this._options.dataDir, { recursive: true });
    fs.mkdirSync(path.join(this._options.dataDir, 'logs'), { recursive: true });
    fs.mkdirSync(path.join(this._options.dataDir, 'sqlite'), { recursive: true });
    this._stateFile = path.join(this._options.dataDir, 'state.json');
    const blobs = path.join(this._options.dataDir, 'blobs');
    fs.mkdirSync(blobs, { recursive: true });
    const resources = path.resolve(__dirname, '../resources');
    for (const file of fs.readdirSync(resources)) {
      const dest = path.join(blobs, file);
      if (!fs.existsSync(dest))
        fs.copyFileSync(path.join(resources, file), dest, fs.constants.COPYFILE_EXCL);
    }
    this._loadState();
  }

  public async ping() {
    return { ok: true as const, version: VERSION };
  }

  public async version() {
    return { version: VERSION, apiVersion: API_VERSION };
  }

  public async info(): Promise<DaemonInfo> {
    const arena = this._resolveContentArena();
    return {
      version: VERSION,
      apiVersion: API_VERSION,
      runtime: 'node',
      maps: this._definitions.size,
      instances: this._records.size,
      workers: this._workers.size,
      gamePort: this.router.port,
      rssBytes: process.memoryUsage.rss(),
      cores: os.availableParallelism(),
      uptime: Date.now() - this._startedAt,
      // 只在真的启用时报，关掉 arena 时字段缺省，免得报一堆 0 让人以为坏了。
      contentArena: arena ? readSharedArenaUsage(arena) : undefined,
      dataDir: this._options.dataDir,
      socketPath: this._options.socketPath,
    };
  }

  public async listMaps(): Promise<MapStatus[]> {
    return Array.from(this._records.values()).map((record) => ({ ...record.status }));
  }

  public async getMap(id: string): Promise<MapStatus | undefined> {
    const record = this._records.get(id);
    return record ? { ...record.status } : undefined;
  }

  public async listDefinitions(): Promise<MapDefinition[]> {
    return Array.from(this._definitions.values()).map((definition) => ({
      ...definition,
      instanceCount: this._instanceCount(definition.id),
    }));
  }

  public async getDefinition(id: string): Promise<MapDefinition | undefined> {
    const definition = this._definitions.get(id);
    return definition ? { ...definition, instanceCount: this._instanceCount(id) } : undefined;
  }

  public async listInstances(): Promise<InstanceStatus[]> {
    return Array.from(this._records.values()).map((record) => ({
      ...record.status,
      mapId: record.status.mapId || record.spec.mapId || record.spec.id,
      mapContentHash:
        record.status.mapContentHash ||
        record.spec.contentHash ||
        record.spec.projectHash ||
        record.spec.mapId ||
        record.spec.id,
    }));
  }

  private _instanceCount(mapId: string): number {
    let count = 0;
    for (const record of this._records.values()) {
      if ((record.spec.mapId || record.spec.id) === mapId) count++;
    }
    return count;
  }

  private _ensureDefinition(spec: MapSpec): MapDefinition {
    const mapId = spec.mapId || spec.id;
    let definition = this._definitions.get(mapId);
    if (!definition) {
      definition = {
        id: mapId,
        name: spec.name,
        version: spec.labels?.version || undefined,
        contentHash: spec.contentHash || spec.projectHash || mapId,
        size: spec.size,
        installedAt: now(),
        defaults: {
          port: spec.port,
          volume: spec.volume || mapId,
          limits: spec.limits,
        },
        instanceCount: 0,
        labels: spec.labels,
      };
      this._definitions.set(mapId, definition);
    } else {
      // load --replace 更新 definition；已有 instance 仍 pin 旧 contentHash。
      definition.name = spec.name;
      definition.version = spec.labels?.version || definition.version;
      definition.contentHash = spec.contentHash || spec.projectHash || definition.contentHash;
      definition.size = spec.size ?? definition.size;
      definition.defaults = {
        port: spec.port,
        volume: spec.volume || mapId,
        limits: spec.limits,
      };
      definition.labels = spec.labels;
    }
    this._definitionSpecs.set(mapId, { ...spec, id: mapId, mapId: undefined });
    return definition;
  }

  public async defineMap(spec: MapSpec): Promise<MapDefinition> {
    const definition = this._ensureDefinition(spec);
    this._persist();
    this._event({ type: 'map.installed', mapId: definition.id, time: now() });
    return { ...definition, instanceCount: this._instanceCount(definition.id) };
  }

  public async importArchive(file: string, options: ImportOptions = {}): Promise<ImportResult> {
    const prepared = prepareImport(file, this._options.dataDir!, options);
    try {
      const conflicts = prepared.specs.filter((spec) => this._definitions.has(spec.id));
      if (conflicts.length > 0 && !options.replace) {
        throw new DaemonError(
          'MAP_CONFLICT',
          `map already exists: ${conflicts.map((map) => map.id).join(', ')}`,
        );
      }
      for (const spec of conflicts) {
        const instances = Array.from(this._records.values()).filter(
          (record) => (record.spec.mapId || record.spec.id) === spec.id,
        );
        if (
          !options.recreate &&
          instances.some((record) =>
            ['running', 'starting', 'stopping'].includes(record.status.state),
          )
        ) {
          throw new DaemonError('MAP_BUSY', `map is busy: ${spec.id}`);
        }
      }
      for (const spec of prepared.specs) {
        prepared.install(spec);
        await this.defineMap(spec);
      }
      return {
        maps: prepared.specs.map((spec) => ({ id: spec.id, state: 'created' })),
      };
    } finally {
      prepared.cleanup();
    }
  }

  public async updateMap(id: string, spec: MapSpec): Promise<MapStatus> {
    const record = this._requireMap(id);
    if (record.busy || record.removing || record.status.state === 'running' || record.status.state === 'starting') {
      throw new DaemonError('OPERATION_IN_PROGRESS', `map is busy: ${id}`);
    }
    if (spec.id !== id) {
      throw new DaemonError('INVALID_SPEC', `map id mismatch: ${spec.id} !== ${id}`);
    }
    record.spec = spec;
    record.status = {
      ...record.status,
      name: spec.name,
      state: 'created',
      error: undefined,
      restartPolicy: spec.restartPolicy,
      volume: spec.volume || spec.id,
      labels: spec.labels,
    };
    this._persist();
    this._event({ type: 'map.updated', mapId: id, time: now() });
    return { ...record.status };
  }

  private readonly teleportStarts = new Map<string, Promise<string>>();

  private async allocateTeleport(mapId: string, requested: string) {
    if (this._closed || !this._definitions.has(mapId)) throw Error('Map unavailable');
    const instances = [...this._records.values()].filter(record => record.spec.mapId === mapId);
    const target = requested
      ? instances.find(record => record.spec.id === requested)
      : instances.find(record => record.status.state === 'running') ??
        instances.find(record => this.teleportStarts.has(record.spec.id)) ??
        instances.find(record => record.status.state === 'stopped');
    if (requested && !target) throw Error('Unknown instance for target map');
    const id = target?.spec.id ?? mapId;
    let pending = this.teleportStarts.get(id);
    if (!pending) {
      pending = (async () => {
        if (!target) await this.createInstance(mapId);
        await this.startMap(id);
        return id;
      })().finally(() => this.teleportStarts.delete(id));
      this.teleportStarts.set(id, pending);
    }
    const serverId = await pending;
    const record = this._records.get(serverId);
    if (record?.spec.mapId !== mapId || record.status.state !== 'running' || record.busy)
      throw Error('Target instance unavailable');
    return { serverId, playHash: '/instances/' + serverId + '/' };
  }

  public async startMap(id: string): Promise<Operation> {
    const record = this._requireMap(id);
    if (record.removing) throw new DaemonError('OPERATION_IN_PROGRESS', `removing instance: ${id}`);
    if (this._closed) throw new DaemonError('CLOSED', 'Daemon is shutting down');
    if (record.status.state === 'running') {
      return this._doneOperation('start', id);
    }
    if (record.busy || record.workerId)
      throw new DaemonError('OPERATION_IN_PROGRESS', `instance busy: ${id}`);
    // 手动 start 清掉重启计数；自动重启不清，否则「起→崩→起」会无限循环。
    if (!this._restarting.has(id)) this._cancelRestart(id);
    record.busy = true;
    const operation = makeOperation('start', id);
    this._rememberOperation(operation);
    record.status.state = 'starting';
    record.status.error = undefined;
    this._event({ type: 'map.starting', mapId: id, time: now() });
    try {
      record.spec.publicPort = this.router.port;
      if (!record.spec.projectHash && record.spec.projectStatePath)
        record.spec.projectHash = projectHash(record.spec.projectStatePath);
      await this._createWorker(record);
      record.status.state = 'running';
      record.status.port = this.router.port;
      record.status.url = `http://127.0.0.1:${this.router.port}/instances/${id}/`;
      record.status.startedAt = now();
      this._persist();
      operation.state = 'done';
      operation.finishedAt = now();
      this._event({
        type: 'map.running',
        mapId: id,
        time: now(),
        data: { port: this.router.port },
      });
      return operation;
    } catch (error) {
      const wasRunning = record.status.state === 'running';
      record.status.state = 'error';
      if (wasRunning && record.workerId) {
        try {
          await this._workers.get(record.workerId)?.stop(5000);
        } catch (cleanup) {
          error = new Error('Start failed (' + String(error) + '), rollback incomplete (' + String(cleanup) + ')');
        }
      }
      record.status.error = error instanceof Error ? error.message : String(error);
      operation.state = 'error';
      operation.error = record.status.error;
      operation.finishedAt = now();
      this._event({ type: 'map.error', mapId: id, time: now(), data: { error: operation.error } });
      throw error;
    } finally {
      record.busy = false;
    }
  }

  public async stopMap(id: string, opts: StopOptions = {}): Promise<Operation> {
    const record = this._requireMap(id);
    if (record.status.state === 'stopped' || record.status.state === 'created') {
      return this._doneOperation('stop', id);
    }
    if (record.busy) throw new DaemonError('OPERATION_IN_PROGRESS', `instance busy: ${id}`);
    // 用户主动停图，就不要在后台偷偷把它重启回来
    this._cancelRestart(id);
    record.busy = true;
    const operation = makeOperation('stop', id);
    this._rememberOperation(operation);
    record.status.state = 'stopping';
    this._event({ type: 'map.stopping', mapId: id, time: now() });
    try {
      const worker = record.workerId ? this._workers.get(record.workerId) : undefined;
      await worker?.stop(opts.timeoutMs ?? 30000);
      record.status.state = 'stopped';
      record.status.port = record.status.url = record.status.startedAt = undefined;
      record.status.error = undefined;
      operation.state = 'done';
      operation.finishedAt = now();
      this._event({ type: 'map.stopped', mapId: id, time: now() });
      this._persist();
      return operation;
    } catch (error) {
      record.status.state = 'error';
      record.status.error = error instanceof Error ? error.message : String(error);
      operation.state = 'error';
      operation.error = record.status.error;
      operation.finishedAt = now();
      this._event({ type: 'map.error', mapId: id, time: now(), data: { error: operation.error } });
      throw error;
    } finally {
      record.busy = false;
    }
  }

  public async restartMap(id: string, opts: StopOptions = {}): Promise<Operation> {
    await this.stopMap(id, {
      timeoutMs: opts.timeoutMs ?? 60_000,
      force: opts.force,
    });
    return this.startMap(id);
  }

  public async destroyMap(id: string, opts: DestroyOptions = {}): Promise<void> {
    const record = this._records.get(id);
    if (!record) return;
    if (record.status.state === 'running' && !opts.force)
      throw new DaemonError('INSTANCE_CONFLICT', 'stop the instance first or pass --force');
    if (record.busy || record.removing)
      throw new DaemonError('OPERATION_IN_PROGRESS', `instance busy: ${id}`);
    // Even a stopped instance yields while awaiting stopMap. Reserve its ID
    // until deletion so a concurrent start cannot leave an orphan worker.
    record.removing = true;
    this._cancelRestart(id);
    try {
      await this.stopMap(id, { force: opts.force });
    } catch (error) {
      record.removing = false;
      throw error;
    }
    this._records.delete(id);
    this._workerLogs.delete(id);
    this._persist();
    this._event({ type: 'map.destroyed', mapId: id, time: now() });
  }

  public async createInstance(
    mapId: string,
    options: {
      id?: string;
      port?: number;
      volume?: string;
      restartPolicy?: MapSpec['restartPolicy'];
      limits?: MapLimits;
      labels?: Record<string, string>;
    } = {},
  ): Promise<InstanceStatus> {
    const definition = this._definitions.get(mapId);
    const base = this._definitionSpecs.get(mapId);
    if (!definition || !base) throw new DaemonError('MAP_NOT_FOUND', `map not found: ${mapId}`);
    const id = options.id || mapId;
    if (id === '.' || id === '..' || !/^[A-Za-z0-9._-]+$/.test(id))
      throw new DaemonError('INVALID_SPEC', `invalid instance id: ${id}`);
    if (this._records.has(id))
      throw new DaemonError('INSTANCE_CONFLICT', `instance already exists: ${id}`);
    const restartPolicy = options.restartPolicy ?? base.restartPolicy ?? 'no';
    if (!['no', 'always', 'on-failure'].includes(restartPolicy))
      throw new DaemonError('INVALID_SPEC', 'invalid restart policy');
    const volume = options.volume || (base.volume && base.volume !== mapId ? base.volume : id);
    if (volume.includes('..') || !/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/.test(volume))
      throw new DaemonError('INVALID_SPEC', 'invalid volume');
    const spec: MapSpec = {
      ...base,
      id,
      mapId,
      contentHash: definition.contentHash,
      port: 0,
      publicPort: this.router.port,
      volume,
      dataDir: path.join(this._options.dataDir!, 'instances', id, 'data'),
      databaseUrl: `sqlite:///${path.join(this._options.dataDir!, 'volumes', `${volume}.db`)}`,
      dataStorageNamespace: id,
      restartPolicy,
      limits: options.limits || base.limits,
      labels: { ...(base.labels || {}), ...(options.labels || {}) },
    };
    const status: MapStatus = {
      id,
      mapId,
      mapContentHash: definition.contentHash,
      name: spec.name,
      state: 'stopped',
      runtime: 'worker',
      restartPolicy: spec.restartPolicy,
      volume,
      labels: spec.labels,
    };
    this._records.set(id, { spec, status });
    this._persist();
    this._event({ type: 'instance.created', mapId, instanceId: id, time: now() });
    return {
      ...status,
      id,
      mapId,
      mapContentHash: definition.contentHash,
    };
  }

  public async destroyInstance(id: string, opts: DestroyOptions = {}): Promise<void> {
    await this.destroyMap(id, opts);
  }

  public async destroyDefinition(mapId: string, opts: DestroyOptions = {}): Promise<void> {
    if (!this._definitions.has(mapId))
      throw new DaemonError('MAP_NOT_FOUND', `map not found: ${mapId}`);
    const instances = Array.from(this._records.values()).filter(
      (record) => (record.spec.mapId || record.spec.id) === mapId,
    );
    if (instances.length > 0 && !opts.force) {
      throw new DaemonError('MAP_HAS_INSTANCES', `map has instances: ${mapId}`);
    }
    for (const instance of instances) await this.destroyMap(instance.spec.id, { force: true });
    this._definitions.delete(mapId);
    this._definitionSpecs.delete(mapId);
    this._persist();
    this._event({ type: 'map.removed', mapId, time: now() });
  }

  public async stats(id: string): Promise<MapStats> {
    const record = this._requireMap(id);
    const workerId = record.workerId;
    const worker = workerId ? this._workers.get(workerId) : undefined;
    const usage = worker ? await worker.sampleUsage() : undefined;

    if (this._records.get(id) !== record || record.workerId !== workerId)
      throw new DaemonError('OPERATION_IN_PROGRESS', `instance changed during sample: ${id}`);
    const base: MapStats = record.stats
      ? { ...record.stats }
      : { tick: 0, players: 0, uptime: 0, tickRate: 0 };
    return { ...base, workerId, worker: usage };
  }

  public async *logs(id: string, opts: LogOptions = {}): AsyncIterable<LogEntry> {
    const record = this._requireMap(id);
    const workerId = record.workerId;
    const mapId = record.spec.mapId || record.spec.id;
    const decorate = (entry: LogEntry): LogEntry => ({
      ...entry,
      level: entry.level || (entry.stream === 'stderr' ? 'error' : 'info'),
      source:
        entry.source ||
        (entry.stream === 'engine' ? 'engine' : entry.stream === 'script' ? 'script' : 'process'),
      instanceId: entry.instanceId || id,
      mapId,
      workerId: entry.workerId ?? workerId,
    });
    const store = this._workerLogs.get(id)?.slice() || [];
    const tail = opts.tail && opts.tail > 0 ? store.slice(-opts.tail) : store;
    for (const entry of tail) {
      if (entry.instanceId && entry.instanceId !== id) continue;
      yield decorate(entry);
    }
    if (!opts.follow) return;
    let last = store[store.length - 1];
    while (!this._closed && !opts.signal?.aborted && this._records.get(id) === record) {
      await new Promise((resolve) => setTimeout(resolve, 200));
      if (opts.signal?.aborted || this._records.get(id) !== record) break;
      const current = this._workerLogs.get(id) || [];
      const cursor = last ? current.lastIndexOf(last) + 1 : 0;
      for (const entry of current.slice(cursor)) {
        last = entry;
        if (entry.instanceId && entry.instanceId !== id) continue;
        yield decorate(entry);
      }
    }
  }

  public async *events(opts: { since?: string } = {}): AsyncIterable<DaemonEvent> {
    const since = opts.since ? Date.parse(opts.since) : 0;
    const initial = this._events.filter((event) => Date.parse(event.time) > since);
    for (const event of initial) yield { ...event };
  }

  public getOperation(id: string): Operation | undefined {
    return this._operations.get(id);
  }

  public async eval(id: string, command: string): Promise<unknown> {
    const record = this._requireMap(id);
    if (record.status.state !== 'running') {
      throw new DaemonError('MAP_NOT_RUNNING', `map is not running: ${id}`);
    }
    const worker = record.status.workerId ? this._workers.get(record.status.workerId) : undefined;
    if (!worker) {
      throw new DaemonError('WORKER_NOT_FOUND', `worker not found for map: ${id}`);
    }
    return worker.eval(command);
  }

  public async close(): Promise<void> {
    if (this._closed) return;
    this._closed = true;
    this.router.close();
    for (const timer of this._restartTimers.values()) clearTimeout(timer);
    this._restartTimers.clear();
    this._restartAttempts.clear();
    for (const record of this._records.values()) {
      if (record.status.state === 'running') {
        try {
          await this.stopMap(record.spec.id, { timeoutMs: 5_000, force: true });
        } catch {
          // Best effort during shutdown.
        }
      }
    }
    for (const worker of this._workers.values()) {
      try {
        await worker.stop();
      } catch {
        // Best effort.
      }
    }
    // Unconfirmed exits remain registered until onExit fires.
    this._persist();
    this._event({ type: 'daemon.shutdown', time: now() });
  }

  /**
   * worker 崩溃后按 `restartPolicy` 拉起图。
   *
   * 之前这个字段只被写进 status，没有任何地方读它——worker 一崩，图就永久停在
   * error。而 worker 是进程内线程，崩的概率并不低（一次未捕获异常就够）。
   *
   * 退避是必须的：坏包 / 坏脚本会「起→崩→起」循环，没有退避就是 CPU 打满。
   * 计数在两种情况下清零：跑够 `STABLE_RUN_MS` 之后又崩，或用户手动 start/stop。
   */
  private _scheduleRestart(id: string, exitCode: number) {
    if (this._closed) return;
    const record = this._records.get(id);
    if (!record) return;
    const policy = record.spec.restartPolicy ?? 'no';
    if (policy === 'no') return;
    // on-failure 只对非零退出码生效；always 无论如何都重启
    if (policy === 'on-failure' && exitCode === 0) return;

    const startedAt = record.status.startedAt ? Date.parse(record.status.startedAt) : 0;
    if (startedAt > 0 && Date.now() - startedAt >= STABLE_RUN_MS) {
      this._restartAttempts.delete(id);
    }

    const attempts = (this._restartAttempts.get(id) ?? 0) + 1;
    this._restartAttempts.set(id, attempts);
    if (attempts > MAX_RESTART_ATTEMPTS) {
      record.status.error = `worker exited ${exitCode}; gave up after ${MAX_RESTART_ATTEMPTS} restart attempts`;
      this._event({
        type: 'map.error',
        mapId: id,
        time: now(),
        data: { error: record.status.error, attempt: attempts },
      });
      return;
    }

    const delay = Math.min(1000 * 2 ** (attempts - 1), MAX_RESTART_DELAY_MS);
    const timer = setTimeout(() => {
      this._restartTimers.delete(id);
      if (this._closed) return;
      const current = this._records.get(id);
      // 退避期间用户可能已经手动 start / stop / destroy 过了
      if (!current || current.status.state !== 'error' || current.busy) return;
      this._restarting.add(id);
      void this.startMap(id)
        .catch(() => {
          // startMap 已经把错误写进 status，这里只负责别让 rejection 漏出去
        })
        .finally(() => this._restarting.delete(id));
    }, delay);
    timer.unref();
    this._restartTimers.set(id, timer);
    this._event({
      type: 'map.error',
      mapId: id,
      time: now(),
      data: { error: record.status.error, restartInMs: delay, attempt: attempts },
    });
  }

  /** 取消待执行的重启，并清掉计数（调用方都是「用户主动干预」） */
  private _cancelRestart(id: string) {
    const timer = this._restartTimers.get(id);
    if (timer) {
      clearTimeout(timer);
      this._restartTimers.delete(id);
    }
    this._restartAttempts.delete(id);
  }

  /**
   * 整个 daemon 只建一个 arena，所有 worker 共用。
   *
   * 关键点：必须共享，否则每个 worker 各建一个就退回到「各存一份」，
   * 白花内存还看不出区别。`undefined` 是合法结果（被 env 关掉），
   * 所以要单独记一个 resolved 标志。
   */
  private _resolveContentArena(): SharedArenaSpec | undefined {
    if (!this._contentArenaResolved) {
      this._contentArena = createContentArenaSpec();
      this._contentArenaResolved = true;
    }
    return this._contentArena;
  }

  private async _createWorker(record: MapRecord) {
    const workerId = 'worker-' + this._workerSeq++;
    const id = record.spec.id;
    const worker = new WorkerRuntime({
      spec: record.spec,
      dataRoot: this._options.dataDir!,
      contentArena: this._resolveContentArena(),
      allocate: async (mapId, serverId) => {
        if (record.workerId !== workerId || record.status.state !== 'running')
          throw Error('Source instance unavailable');
        return this.allocateTeleport(mapId, serverId);
      },
      onStats: (stats) => {
        if (record.workerId === workerId) record.stats = stats;
      },
      onLog: (stream, message) => {
        if (record.workerId === workerId && this._records.get(id) === record)
          this._appendWorkerLog(id, stream, message);
      },
      onExit: (code) => {
        this._workers.delete(workerId);
        if (record.workerId !== workerId) return;
        record.workerId = record.status.workerId = undefined;
        record.status.url = record.status.port = undefined;
        record.stats = undefined;
        if (record.status.state === 'running') {
          record.status.state = 'error';
          record.status.error = 'Worker exited with code ' + code;
          this._event({
            type: 'map.error',
            mapId: id,
            time: now(),
            data: { error: record.status.error },
          });
          this._scheduleRestart(id, code);
        }
      },
    });
    this._workers.set(workerId, worker);
    record.workerId = record.status.workerId = workerId;
    try {
      await worker.start();
      if (this._closed || !worker.worker) throw Error('Instance stopped during startup');
    } catch (error) {
      await worker.terminate();
      this._workers.delete(workerId);
      record.workerId = record.status.workerId = undefined;
      throw error;
    }
  }

  private _appendWorkerLog(id: string, stream: 'stdout' | 'stderr', message: string) {
    let store = this._workerLogs.get(id);
    if (!store) {
      store = [];
      this._workerLogs.set(id, store);
    }
    const levelFor = (value: unknown): LogEntry['level'] => {
      const n = Number(value);
      if (n >= 60) return 'error';
      if (n >= 50) return 'error';
      if (n >= 40) return 'warn';
      if (n >= 30) return 'info';
      if (n >= 20) return 'debug';
      return 'trace';
    };
    for (const line of message.split('\n')) {
      if (!line) continue;
      let entry: LogEntry = { time: now(), stream, message: line };
      try {
        const parsed = JSON.parse(line) as {
          msg?: unknown;
          level?: unknown;
          container?: unknown;
          source?: string;
        };
        if (typeof parsed.msg === 'string') {
          entry = {
            time: now(),
            stream,
            level: levelFor(parsed.level),
            source: parsed.source === 'script' ? 'script' : 'engine',
            message: parsed.msg,
            instanceId: typeof parsed.container === 'string' ? parsed.container : undefined,
          };
        }
      } catch {
        const prefixed = line.match(/^\[([A-Za-z0-9._-]+)\] (.*)$/);
        if (prefixed) {
          entry = {
            time: now(),
            stream,
            level: stream === 'stderr' ? 'error' : 'info',
            source: 'script',
            message: prefixed[2],
            instanceId: prefixed[1],
          };
        }
      }
      entry.instanceId = id;
      entry.workerId = this._records.get(id)?.workerId;
      store.push(entry);
    }
    if (store.length > MAX_LOG_LINES) store.splice(0, store.length - MAX_LOG_LINES);
  }

  private _event(event: DaemonEvent) {
    this._events.push(event);
    if (this._events.length > MAX_EVENTS) this._events.splice(0, this._events.length - MAX_EVENTS);
  }

  private _requireMap(id: string): MapRecord {
    const record = this._records.get(id);
    if (!record) throw new DaemonError('INSTANCE_NOT_FOUND', `instance not found: ${id}`);
    return record;
  }

  private _rememberOperation(operation: Operation) {
    this._operations.set(operation.id, operation);
    if (this._operations.size > MAX_EVENTS) {
      for (const [id, op] of this._operations) {
        if (op.state !== 'running') {
          this._operations.delete(id);
          break;
        }
      }
    }
  }

  private _doneOperation(kind: Operation['kind'], mapId: string): Operation {
    const operation = makeOperation(kind, mapId);
    operation.state = 'done';
    operation.finishedAt = now();
    this._rememberOperation(operation);
    return operation;
  }

  private _loadState() {
    if (!fs.existsSync(this._stateFile)) return;
    try {
      const parsed = JSON.parse(fs.readFileSync(this._stateFile, 'utf8')) as {
        maps?: Array<{ definition?: MapDefinition; spec?: MapSpec }>;
        instances?: MapSpec[];
      };
      for (const item of parsed.maps || []) {
        if (!item.definition || !item.spec) continue;
        this._definitions.set(item.definition.id, item.definition);
        this._definitionSpecs.set(item.definition.id, item.spec);
      }
      for (const spec of parsed.instances || []) {
        this._records.set(spec.id, {
          spec,
          status: {
            id: spec.id,
            mapId: spec.mapId || spec.id,
            mapContentHash: spec.contentHash || spec.mapId || spec.id,
            name: spec.name,
            state: 'stopped',
            runtime: 'worker',
            restartPolicy: spec.restartPolicy,
            volume: spec.volume || spec.id,
            labels: spec.labels,
          },
        });
      }
    } catch (error) {
      throw new Error('Cannot restore ' + this._stateFile + ': ' + String(error));
    }
  }

  private _persist() {
    if (!this._options.dataDir) return;
    const file = this._stateFile;
    const temporary = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(
      temporary,
      `${JSON.stringify(
        {
          maps: Array.from(this._definitions.values()).map((definition) => ({
            definition,
            spec: this._definitionSpecs.get(definition.id),
          })),
          instances: Array.from(this._records.values()).map((record) => record.spec),
        },
        null,
        2,
      )}\n`,
      'utf8',
    );
    fs.renameSync(temporary, file);
  }
}

export class DaemonError extends Error {
  constructor(
    public readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

export async function createDaemon(options: CreateDaemonOptions = {}): Promise<Daemon> {
  const daemon = new Daemon(options);
  await daemon.router.open(options.gamePort ?? 0);
  return daemon;
}
