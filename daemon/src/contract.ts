import type { EngineStatus } from 'feather-engine/contract';
import type { FmapManifest } from './fmap';

export type MapState =
  | 'created'
  | 'starting'
  | 'running'
  | 'stopping'
  | 'stopped'
  | 'error'
  | 'destroyed';

export type RestartPolicy = 'no' | 'on-failure' | 'always';

export interface MapLimits {
  players?: number;
  memoryMb?: number;
}

/**
 * Cached map = Docker image = 定义层。
 * 一个 map 可以派生多个 running instance；map 内容更新不自动影响已有 instance。
 */
export interface MapDefinition {
  id: string;
  name?: string;
  version?: string;
  /** 内容身份，来自 feather.json.content.hash；instance 创建时 pin 住。 */
  contentHash: string;
  size?: number;
  installedAt: string;
  /** 安装时从 archive manifest 带下来的默认运行参数。 */
  defaults?: {
    port?: number;
    volume?: string;
    limits?: MapLimits;
  };
  instanceCount: number;
  labels?: Record<string, string>;
}

/** Instance = Docker container = map definition 的运行副本。 */
export interface InstanceSpec {
  id: string;
  mapId: string;
  /** 创建时 pin 的 map content hash；restart 不改变。 */
  mapContentHash: string;
  /** Shared game port */
  port?: number;
  publicPort?: number;
  volume?: string;
  limits?: MapLimits;
  labels?: Record<string, string>;
}

export interface InstanceStatus {
  id: string;
  mapId: string;
  mapContentHash: string;
  state: MapState;
  runtime: 'worker';
  workerId?: string;
  port?: number;
  url?: string;
  pid?: number;
  startedAt?: string;
  engine?: EngineStatus;
  error?: string;
  restartPolicy?: RestartPolicy;
  volume?: string;
  limits?: MapLimits;
  labels?: Record<string, string>;
}

/** engine 边界：由 MapDefinition + InstanceSpec 合成，尽量不改 engine contract。 */
export interface ResolvedMapSpec extends InstanceSpec {
  projectHash?: string;
  projectStatePath?: string;
  contentDir?: string;
  restartPolicy?: RestartPolicy;
  dataDir?: string;
  mode?: 'play' | 'edit';
  method?: 'local';
  databaseUrl?: string;
  dataStorageNamespace?: string;
  contentId?: number;
}

/** @deprecated 旧两层模型；迁移完成后由 ResolvedMapSpec 替代。 */
export interface MapSpec {
  id: string;
  name?: string;
  projectHash?: string;
  projectStatePath?: string;
  contentDir?: string;
  port?: number;
  /** Shared daemon listener port */
  publicPort?: number;
  limits?: MapLimits;
  restartPolicy?: RestartPolicy;
  dataDir?: string;
  mode?: 'play' | 'edit';
  method?: 'local';
  databaseUrl?: string;
  /** SQLite 逻辑卷名。默认等于 map id；显式同名会共享同一个 .db。 */
  volume?: string;
  dataStorageNamespace?: string;
  contentId?: number;
  /** instance 所属 cached map；缺省等于 id（旧兼容） */
  mapId?: string;
  /** archive content.hash；instance 创建时 pin */
  contentHash?: string;
  /** archive/size for display */
  size?: number;
  labels?: Record<string, string>;
}

export interface MapStatus {
  id: string;
  /** cached map this instance belongs to */
  mapId?: string;
  mapContentHash?: string;
  name?: string;
  state: MapState;
  runtime: 'worker';
  workerId?: string;
  port?: number;
  url?: string;
  pid?: number;
  startedAt?: string;
  engine?: EngineStatus;
  error?: string;
  restartPolicy?: RestartPolicy;
  volume?: string;
  labels?: Record<string, string>;
}

export interface WorkerUsage {
  /** 该 worker 线程的 CPU 占用，单位 %（单核满载 = 100） */
  cpuPercent?: number;
  /** 该 isolate 的 V8 堆已用量 */
  heapUsedBytes?: number;
  /** 该 isolate 的 V8 堆总量 */
  heapTotalBytes?: number;
  /** 该 isolate 的堆上限（`--max-old-space-size` 生效后的值） */
  heapLimitBytes?: number;
  /** 该 isolate 的 external + malloced 内存 */
  externalBytes?: number;
  /** 采样时刻（ISO 8601） */
  sampledAt: string;
}

export interface MapStats {
  tick: number;
  players: number;
  /** 该图已运行时长（ms） */
  uptime: number;
  /** 实测 TPS（每秒实际完成的帧数）。标称 15.625（1000/64），掉到标称以下说明已经跟不上 */
  tickRate: number;
  /**
   * 上一采样窗口内每帧的平均**计算耗时**（ms），对应 MC 的 MSPT。
   * 注意不是 `1000 / tickRate`——那是帧周期（含等待）。空闲图耗时远小于周期。
   */
  tickDuration?: number;
  peakWriteBytes?: number;
  tickP95?: number;
  tickP99?: number;
  frameSkip?: number;
  /** 启动以来最慢的一帧的计算耗时（ms） */
  maxTickDuration?: number;
  /** 该图所在 worker */
  workerId?: string;
  /** 所在 worker 的资源快照 */
  worker?: WorkerUsage;
}

export interface LogEntry {
  time: string;
  level?: 'error' | 'warn' | 'info' | 'debug' | 'trace';
  source?: 'daemon' | 'gateway' | 'engine' | 'script' | 'process';
  stream?: 'stdout' | 'stderr' | 'engine' | 'script';
  message: string;
  instanceId?: string;
  mapId?: string;
  workerId?: string;
  sessionId?: string;
  fields?: Record<string, unknown>;
}

export type DaemonEventType =
  | 'daemon.ready'
  | 'daemon.shutdown'
  | 'map.created'
  | 'map.updated'
  | 'map.starting'
  | 'map.running'
  | 'map.stopping'
  | 'map.stopped'
  | 'map.error'
  | 'map.destroyed'
  | 'map.installed'
  | 'map.removed'
  | 'instance.created'
  | 'instance.starting'
  | 'instance.running'
  | 'instance.stopping'
  | 'instance.stopped'
  | 'instance.error'
  | 'instance.destroyed';

export interface DaemonEvent {
  type: DaemonEventType;
  mapId?: string;
  instanceId?: string;
  time: string;
  data?: Record<string, unknown>;
}

export interface Operation {
  id: string;
  mapId: string;
  instanceId?: string;
  kind: 'start' | 'stop' | 'restart' | 'destroy';
  state: 'pending' | 'running' | 'done' | 'error';
  createdAt: string;
  finishedAt?: string;
  error?: string;
}

export interface DaemonInfo {
  version: string;
  apiVersion: string;
  runtime: string;
  maps: number;
  instances: number;
  workers: number;
  gamePort: number;
  rssBytes: number;
  cores: number;
  /** daemon 已运行时长（ms） */
  uptime: number;
  /**
   * 跨 worker 共享的内容 arena 占用。
   *
   * 这块内存在 V8 堆外，`heapUsed` / `rssBytes` 都反映不出它的构成，
   * 所以单独报一份。关掉 arena 时字段缺省。
   */
  contentArena?: ContentArenaInfo;
  dataDir?: string;
  socketPath?: string;
}

/** 共享内容 arena 的占用快照，口径是进程级（不是每 worker） */
export interface ContentArenaInfo {
  /** 已分配的 payload 字节 */
  usedBytes: number;
  /** payload 区总容量 */
  capacityBytes: number;
  /** 已发布的索引条目数 */
  entries: number;
  /** 索引表容量 */
  entryCapacity: number;
  /** 因为空间不足被拒绝缓存的次数；持续增长说明 arena 该调大了 */
  rejected: number;
}

export interface StopOptions {
  /** 优雅停止的超时；超时后可 force */
  timeoutMs?: number;
  force?: boolean;
}

export interface DestroyOptions {
  force?: boolean;
}

export interface LogOptions {
  signal?: AbortSignal;
  follow?: boolean;
  since?: string;
  tail?: number;
}

export interface EventOptions {
  since?: string;
}

/**
 * supervisor 的门面。
 * daemon 管理 MapSpec/MapStatus，不处理玩家 session。
 */
export interface DaemonHandle {
  ping(): Promise<{ ok: true; version: string }>;
  version(): Promise<{ version: string; apiVersion: string }>;
  info(): Promise<DaemonInfo>;

  listMaps(): Promise<MapStatus[]>;
  listDefinitions(): Promise<MapDefinition[]>;
  getDefinition(id: string): Promise<MapDefinition | undefined>;
  listInstances(): Promise<InstanceStatus[]>;
  createInstance(
    mapId: string,
    options?: {
      id?: string;
      port?: number;
      volume?: string;
      restartPolicy?: RestartPolicy;
      limits?: MapLimits;
      labels?: Record<string, string>;
    },
  ): Promise<InstanceStatus>;
  destroyInstance(id: string, opts?: DestroyOptions): Promise<void>;
  destroyDefinition(mapId: string, opts?: DestroyOptions): Promise<void>;
  getMap(id: string): Promise<MapStatus | undefined>;
  defineMap(spec: MapSpec): Promise<MapDefinition>;
  importArchive(
    file: string,
    options?: { replace?: boolean; purgeData?: boolean },
  ): Promise<{ maps: { id: string; state: string }[] }>;
  startMap(id: string): Promise<Operation>;
  stopMap(id: string, opts?: StopOptions): Promise<Operation>;
  restartMap(id: string): Promise<Operation>;
  destroyMap(id: string, opts?: DestroyOptions): Promise<void>;

  stats(id: string): Promise<MapStats>;

  logs(id: string, opts?: LogOptions): AsyncIterable<LogEntry>;
  events(opts?: EventOptions): AsyncIterable<DaemonEvent>;

  exec(id: string, command: string, args?: unknown): Promise<unknown>;
  close(): Promise<void>;
}

export interface CreateDaemonOptions {
  gamePort?: number;
  /** 默认 <workspace>/.feather/daemon.sock */
  socketPath?: string;
  dataDir?: string;
  /** 显式开启地图 shell 的 eval；默认关闭，属于高危能力。 */
  enableExec?: boolean;
}

/**
 * D2 实现：先单图 in-process，再演进到多图/多进程。
 * 当前只预留类型，不提供运行时。
 */
export type CreateDaemon = (options: CreateDaemonOptions) => Promise<DaemonHandle>;
