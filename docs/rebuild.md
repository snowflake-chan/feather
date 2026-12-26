# Feather 重建调研与首版建议

目标是让一份本地已构建的 Play 地图能由 Go 客户端管理，在同一 Node 进程中启动多个独立实例，玩家经单一游戏端口接入，停服后存档可恢复。执行范围以[重写计划](./rewrite-plan.md)为准，以下保留历史对照。

## 取证范围

对照相邻仓库 box3-local-engine 的 f8424948 与 feather-old 的 cd3c66c。两仓无须假定共享 Git 历史。原版相对 074fe309 多出的五个提交没有改变 services/game-server。原版 apps/game 有本地修改，旧版有未提交的文档和认证草案，均未当作已发布功能。以下为静态源码调查，没有启动服务。

按两个仓库 git ls-files 列出的 services/game-server/src 与 engine/src，去掉各自前缀后逐文件比较字节。原版 236，旧版 185，同路径相同 153，改写 26，仅原版 57，仅旧版 6。这里包含已跟踪的构建产物，不含 config、依赖包及其他目录。仅原版存在的文件中很多移去了别的包，不能据此认定功能删除。

## 旧版做了什么

| 领域 | 代码证据与实际变化 | 重建取舍 |
|---|---|---|
| 发行与依赖 | 从 Rush 多应用仓库抽出 game-server，改为 pnpm workspace。engine/VENDOR.md 列了 13 个 @box 包，混用源码、已有产物和预生成 API。builder/src 还保留 runtime-container-client.js 等上游部署代码 | 重新追踪 Play 构建和运行依赖，保留上游许可、版本和补丁清单。构建工具与运行包分开，不搬整个 builder 或 vendor |
| 脚本 | 最早的 5901cf5、1962447 分拆 shell 和引擎。3c7d00b 把协议、schema、bindings 抽到 protocol。3bac014 注入 ScriptServer，5326632 抽出 transport。旧版删除原生 VM 和 isolate 入口，transport/src/worker-script-server.ts 创建 NodeWorker | 用原版脚本包和 MuDB 边界，保留可注入与协议测试思路。无需移植 Worker 通信和超时杀线程逻辑 |
| 引擎托管 | 8a03211 显式传图上下文。engine/src/index.ts 增加 close 和逆序释放，shutdown.ts 管连接及分步超时。cd3c66c 处理关闭不完整。engine-contract.ts 的 CreateEngine 仍是预留接口 | 首版必须处理失败回滚与释放。按实际调用设计实例句柄 |
| 并发与资源 | daemon/src/runtime/shard-runtime.ts 创建分片 Worker，engine-shard-worker-entry.ts 在分片中托管多图并注入 WorkerScriptServer。另有核心预算、空闲回收、分片统计和 SharedArrayBuffer 内容缓存 | 每个运行实例独占一个 Worker，脚本改用 isolated-vm。首版只共享只读资源，按内容哈希缓存并限制总量 |
| 控制面 | daemon/src/api/server.ts 提供 Unix socket HTTP /v1。daemon.ts 区分地图定义、实例、操作和分片。cli/main.go 内嵌 HTTP 客户端和输出逻辑，后来拆出 feather 与 featherc 两种用途 | 借鉴资源语义，先建独立 Go SDK。沿用旧运行命令和 eval，移除封存和分片接口 |
| 运行入口 | 445f74f 在每实例前加 TCP 转发与冷启动，5a0d310 由 GameServer 触发空闲停服。client 是独立静态游戏客户端 | 由 daemon 统一监听一个游戏端口。静态客户端仅用作联调工具，首版显式启停 |
| 内容生产 | builder、daemon/src/{build,fmap,import,unpack}.ts 覆盖工作区、资源溯源、归档导入导出、数据根目录。另有自动重建、休眠实例、封存解封 | 兼容旧版导入与 up，暂缓独立创作工具 |
| 存储 | 23db59d 引入 node:sqlite，5a96433 增加卷作用域，a7ab228 处理跨实例 ticket 锁。旧版仍依赖 pg 并保留 PostgreSQL 驱动 | 优先参考一致性测试和短事务设计。新运行包只留 SQLite |

## 影响设计的三个事实

1. 原版 apps/local-engine/src/launcher.js 默认 ivmp。services/game-server/src/entry.ts 的 ivmp 分支通过 ivmp-script-socket-server.ts fork 子进程，ivm2 则直接创建 Ivm2ScriptServer。两条路径都读 ivm2-script-entry.js，宿主控制逻辑不同。先从 scripts/script-server/rollup.config.mjs 重建脚本入口，对照两条路径的初始化、消息、超时、异常、重启和释放行为。
2. 单进程也可以有多个 V8 isolate。旧版 Worker 已在同一进程内。新结构省去每个脚本 Worker 的 Node 环境。每个实例仍有独立的引擎模块与 JIT 开销。脚本堆、编译产物和 JIT 仍可能各占一份。宿主事件循环也成了公共瓶颈。原版 ivm2 有同步创建和编译调用，旧版 SQLite 用 DatabaseSync，需要测启动和写入对其他地图的影响。
3. 原版 src/storage/storage-controller.ts 有 databaseUrl 时选 PG，否则禁用数据存储。entry.ts 对 storageMode 的改写不能迁移 PG 数据。脚本 SQL 的 CommonSQL/SQLJS 是另一条路径，首版保持行为。若有存量 PG，另做离线导入，按命名空间核对数量、键值和类型后才切换，保留源库。
