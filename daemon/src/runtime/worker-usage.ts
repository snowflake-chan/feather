// Heap and CPU are per Worker. RSS is process-wide.
import type { WorkerUsage } from '../contract';

/** 一次 CPU 采样的原始快照（微秒，单调递增） */
export interface CpuSnapshot {
  user: number;
  system: number;
  /** 采样时刻（ms） */
  at: number;
}

/**
 * 两次 CPU 快照之间该线程的平均占用率，单位 %。
 *
 * 单核满载 = 100。一个 worker 里塞了 N 张图时可以接近 N*100，不要当"占整机百分比"看。
 *
 * 没有上一次快照（worker 刚起来）或时间窗口非正时返回 undefined —— 宁可缺字段，
 * 也不要拿"从线程启动算起"的累计值冒充瞬时值。
 */
export function deriveCpuPercent(
  previous: CpuSnapshot | undefined,
  current: CpuSnapshot,
): number | undefined {
  if (!previous) return undefined;
  const elapsedMs = current.at - previous.at;
  if (!Number.isFinite(elapsedMs) || elapsedMs <= 0) return undefined;
  const deltaUs = current.user - previous.user + (current.system - previous.system);
  // 计数倒退说明采样被并发写坏了，别报负 CPU
  if (!Number.isFinite(deltaUs) || deltaUs < 0) return undefined;
  return Math.round((deltaUs / 1000 / elapsedMs) * 1000) / 10;
}

/** 把 `worker.getHeapStatistics()` 的结果转成契约里的字节口径 */
export function toWorkerUsage(
  heap: {
    used_heap_size: number;
    total_heap_size: number;
    heap_size_limit: number;
    external_memory: number;
    malloced_memory: number;
  },
  cpuPercent: number | undefined,
  sampledAt: string,
): WorkerUsage {
  return {
    cpuPercent,
    heapUsedBytes: heap.used_heap_size,
    heapTotalBytes: heap.total_heap_size,
    heapLimitBytes: heap.heap_size_limit,
    externalBytes: heap.external_memory + heap.malloced_memory,
    sampledAt,
  };
}
