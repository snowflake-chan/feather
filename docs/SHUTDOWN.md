# Map shutdown

`GameServer.close()` 是单进程多图的地基：停图必须释放 worker、socket、SQLite、timer 和状态引用。

## 顺序

```
GameServer.close()
  ├── clear tick interval
  ├── run registered disposers（player revocation poller 等）
  ├── ScriptHost.close()
  │     ├── stop scripts
  │     ├── scriptServer.close() -> terminate workers
  │     ├── muServer.destroy()
  │     └── StorageController.close() -> dbServer.close()
  ├── BackendSocket.close()
  ├── MuServer.destroy()
  ├── unsub event buses
  └── host drops the GameServer reference
```

## 所有权

| 资源 | 归属 | 关闭者 |
|---|---|---|
| tick loop | GameServer | `GameServer.close()` |
| MuServer / WebSocket | GameServer | `GameServer.close()` |
| script + worker | ScriptHost | `ScriptHost.close()` |
| SQLite / PG | StorageController | `StorageController.close()` |
| BackendSocket | GameServer | `GameServer.close()` |
| player revocation poller | GameServer disposer | `GameServer.close()` |
| content / build / brpc / redis / session / HTTP | HostContext | host |

共享服务不要在 `GameServer.close()` 里关。

## 测试

```bash
cd engine
pnpm check:game-close
pnpm check:two-games
pnpm check:shutdown
# 无需地图资源的协议、socket、worker 故障测试
pnpm --filter @feather/daemon check:shutdown
```

两图测试会：

1. 同进程起两个 GameServer
2. 停 A，确认 B 仍 healthy
3. 停 B，确认退出
4. 打印 heap（加 `--expose-gc` 时会更接近实际回收）

## GC 验证

```bash
cd engine
pnpm check:gc
```

`check:gc` 会 close、丢掉 game/http 引用、保留 `scriptServer` 引用，然后跑 major GC + heap snapshot。

结果：

```
GameServer instances: []
heap ~73MB（engine/content 基线）
```

说明 close 后没有强引用链；GC 能收掉整个 GameServer 图。`close()` 本身不触发 GC，线上靠 V8 自动回收。

### 曾经的真实 root（已修）

- `process.on('uncaughtException'/'unhandledRejection')` 在 `startServer` 作用域内，process root 会保住整个 context（含 `/createSession` 路由和 GameServer）→ 移到 host/`launch.ts`
- `setTimeout(() => clearMemoryPool(), 1000)` 是 per-map、捕获 `startServer` context → 移到 host，且不再用闭包
- `ScriptHost` 的 `onConsoleLog/onConsoleClear/onException/onScriptCrash` 订阅 → close 时 `unsubAll()`
- `MuServer.destroy()` 不清 `protocols`/`_protocolSpecs`，`GameAdminServer` 会反向持有 game → close 时清空

## 已知限制

- 当前 `check:two-games` 用两次 `startServer`，每个实例仍会创建自己的 content/build/HTTP；它是 **生命周期 prototype**，不是最终共享 HostContext。
- worker 是硬 `terminate()`，没有优雅退出协议；脚本有未落盘状态时需要 host 先 `stop` + flush。
- `GameServerState` 的 MuStruct 没有 `free`；目前依赖 host 丢弃引用 + GC。`clearMemoryPool()` 是全局的，只能所有图都停后调用。
- RSS 不一定立刻下降；看 `heapUsed` / active handles，不要只看 RSS。
- 如果外部还持有 `GameServer`/`PlayServer`/`httpRoutes`，GC 不会收；host 必须丢引用。`scriptServer` 可以保留（protocols 已清）。

## 停图确认与失败恢复

- `GameServer.close()`、`ScriptHost.close()`、`StorageController.close()` 保存关闭 Promise；重复调用等待同一次清理，包括同一次失败。
- 清理按资源有界执行，前一步抛错或挂起仍会尝试后续步骤，所有错误最终向调用方传播。通用步骤默认等待 1 秒；脚本 storage 为 3 秒，game 的 script host 为 6 秒。超时不取消原操作，因此超时结果始终按失败处理。
- shard 开始关闭时同时停止 tick 和 HTTP 接入。HTTP server 在 listen 前登记真实 socket，包含升级后的 WebSocket；关闭时销毁并等待连接退出。脚本 Worker 终止也等待退出确认。
- shard 的 game 关闭等待上限为 8 秒。任一关键清理步骤失败发送 `mapStopFailed`，保留 handle；只有完整成功才删除 handle 并发送 `mapStopped`。不会超时后继续假报成功。
- daemon 等待确认超时或收到失败时，将实例标为 `error`，保留 `cleanupPending` 记录并拒绝 `start` / `restart`；同 shard 的其他地图继续运行，但不再向该 shard 放置新地图。
- 停图请求带 requestId，过期确认不能完成后续停图请求。若仅 daemon 等待超时、shard 随后实际关闭成功，可再次 `stop` 获取确认；真实清理失败的关闭 Promise 保持失败，需要回收所在 shard。
- 本阶段不自动重建 shard。无法完成回收时可重启 daemon；这会影响该 daemon 上的其他实例。shard 退出后旧所有权被清除，之后允许重新启动。不能把无法回收的单图伪装成已强制释放。

`engine check:shutdown` 注入 disposer、script stop、storage callback 故障，验证清理继续、错误聚合与重复关闭。`daemon check:shutdown` 覆盖正常/抛错/挂起、升级连接销毁、同 shard 服务可用、失败记录与重启阻断、迟到确认、脚本 Worker 退出，以及事件循环卡死时由父线程超时终止 shard。
