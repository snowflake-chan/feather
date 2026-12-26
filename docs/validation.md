# 首版验证记录

环境为 macOS arm64，Node 22.23.2，pnpm 10.15.0，Go 1.26.5。使用 Node 内置 SQLite 和 isolated-vm 6.2.0。参见 [GHSA-864f-rcv7-6rh4](https://github.com/laverdet/isolated-vm/security/advisories/GHSA-864f-rcv7-6rh4)。启动入口传入 --no-node-snapshot。Node 22 仍会提示 SQLite 实验性警告。

## 从源码复验

在没有 node_modules、dist 和 Go 可执行文件的目录，用本地 pnpm 缓存运行 `pnpm install --frozen-lockfile --offline`。无缓存的环境去掉 --offline。接着执行 `pnpm build`、`pnpm test`、`pnpm test:idle`。长测需要独立构建目录，运行期间不要替换 dist 下的文件，后续 Worker 会重新读取它们。

| 测试 | 验证范围 |
|---|---|
| tests/ivm.mjs、sqljs.mjs | 双 Worker 同时运行、脚本超时与重建、SQLJS 参数化查询。SQLJS 使用本地 WASM，不依赖 fetch 文件路径 |
| engine 的 check:sqlite-storage、check:shutdown | SQLite 跨进程并发、回调次数、失效 ticket、恢复和关闭 |
| sdk/daemon_test.go、tests/cli.mjs | Go SDK 连接真实 TS 服务，检查 /v1 版本、409 冲突、脚本求值、重启和删除。CLI 测试覆盖 14 个运行命令、当前目录归档、停服错误、退出码、JSON、扩容、批量操作、拒绝已删除命令 |
| tests/import.mjs | 从 roundtrip.fmap 还原工作区，按 ID 复用、显式重建、编辑脚本后按内容重建。新实例读取标记 991，同时运行的旧实例读取 undefined。两成员 .boxplay 验证共享卷 |
| tests/runtime.mjs | 同图双副本共用端口，WebSocket 主通道与辅助通道、跨实例拒绝、旧会话重启失效、重新加入、日志和存档。手动停止后请求返回 404，daemon 重启后恢复为停止态 |
| tests/backpressure.mjs、blocked.mjs | 暂停一条连接时另一条可用，恢复后 drain，单次超限写触发错误。Atomics.wait 阻塞测试线程，确认强停兜底。模拟原生清理不返回，确认超时保留引用 |
| tests/lifecycle.mjs、recovery.mjs | A 带客户端八轮启停、脚本死循环、异常退出时 B 仍可用。并发删除冲突、启动写盘失败回滚、日志与统计隔离、异常重启策略、取消重启、三实例并发操作和 daemon 关闭 |

### 20 分钟常驻测试

修复项目哈希后，在独立干净目录中重新运行 `pnpm test:idle`，退出码 0。A 有一名玩家加入后离开，B 从启动起无人。20 分钟后仍是原来的两个 Worker，均为 0 人，tick 分别达到 18790、18770，两个脚本的 250 ms 定时器均通过持续执行断言。约第 11 分钟抽查时计时器分别执行 2621、2620 次，累计跳帧分别为 9、13 次，同机并行运行过构建和基准。随后验证旧会话失效、重新加入、SQLite 数据读取、daemon 重启后保持停止和删除操作，最终输出 runtime OK。

长测构建与最终源码之间增加了队列峰值统计、启动写盘失败回滚和旧版数据目录清理修正。最终源码另在工作目录和干净目录完整运行 `pnpm test`，均通过。八轮客户端启停后各轮活动 MessagePort 均为 2，主线程堆在 8–12 MiB 之间。

### 调试中发现的问题

首次导入曾在安装前读取目标目录的 permissionHash，可能误载默认地图。现在从临时归档读取，缺少有效哈希会拒绝导入。工作区重建重新计算本地脚本的哈希和长度。基准对比两端都重复安装同一归档，并断言实际项目哈希，本文不采用修复前的采样。

直接同时终止多个带活动 IVM 回调的线程曾触发原生异常和清理等待。正常关闭会等 Worker 自行退出。强停先请求释放脚本并让原生回调排空，最多等待 500 ms，再调用 terminate。额外等待 5 秒仍未收到退出事件时报告错误，保留 Worker 引用并禁止复用实例 ID。调整后并发恢复测试连续通过五轮。原生崩溃或进程 OOM 仍可能影响全部实例。阻塞测试与 IVM 死循环测试分别覆盖两条路径，无法保证每种原生故障都能恢复。

### 浏览器验证

启用 --enable-eval，导入并运行 ../test/dist/test.fmap 及 test-fixtures/roundtrip.fmap。使用旧版 Play 静态客户端和 Chrome，两个独立客户端分别进入 test 与 dummy。每个客户端使用三条 WebSocket，共用 127.0.0.1:58646。lsof 仅见一个游戏 TCP 监听，检查 daemon 直接子进程数为 0。

| 从浏览器导航开始 | 脚本可见玩家 | 脚本确认输入 |
|---|---:|---:|
| test 单独启动客户端 | 1022 ms | 1470 ms |
| test 双客户端并发 | 4633 ms | 5692 ms |
| dummy 双客户端并发 | 1724 ms | 3059 ms |

使用 world.onPress 验证鼠标及键盘输入到达。计时含浏览器渲染、轮询和 CLI 调用，服务端已提前启动。实例资源没有 HTTP 错误，控制台另有 404 提示，未定位来源。复验时需要 Chrome、Playwright 和旧版 config.json 的默认服务地址。

```sh
PLAYWRIGHT_PATH=/path/to/playwright CLIENT_DIST=/path/to/client/dist \
  node tests/browser.cjs http://127.0.0.1:3000/instances/test test
```

## 资源采样

基准使用同一 roundtrip.fmap，逐个增加至 1、2、4、8 实例。每档预热 5 秒，每 500 ms 采集一次，共 30 次。进程峰值为启动至该档的历史最高 RSS。CPU 按单核 100% 计算。堆是各引擎 Worker 的 heapUsed 合计，不含独立脚本堆。tick 耗时取各图近期窗口分位数中的最大值，单位 ms。主线程监视器分辨率 5 ms。

在线测试每图一个 WebSocket 会话，采样前后均检查玩家数和连接状态。它测量空闲在线连接，未模拟持续游戏输入。脚本就绪通过成功求值 6*7 判断。玩家加入采用每秒刷新一次的服务端统计，浏览器可操作时间单独测量。

```sh
pnpm bench
export FEATHER_BENCH_SESSION=1
pnpm bench
node --no-node-snapshot tests/bench.mjs ../feather-old
ref=$(node tests/ivmp-reference.cjs)
FEATHER_BENCH_IVMP=1 node --no-node-snapshot tests/bench.mjs "$ref"
FEATHER_CONTENT_ARENA=off pnpm bench
```

旧版对照需要已构建的同级仓库。ivmp 对照在 .cache 下单独编译 box3-local-engine 的 ivmp 子进程脚本层，复用新版引擎、脚本包和已修补的原生模块。该测试仅比较脚本运行架构，未启动原版完整服务栈。ivmp 子进程 RSS 由 ps 独立采集，直接相加会重复计入共享页。

### 结果

[原始采样汇总](benchmark.json) 包含每次启动的分段耗时、各线程堆、进程 RSS、CPU、跳帧及事件循环延迟。empty 为空服，online 为每图一个在线连接，old 为 feather-old，ivmp 为替换脚本层的参考构建，nocache 为关闭共享内容缓存的新版。

| 实例 | 空服 RSS 中位 / 峰值 MiB | 在线 RSS 中位 / 峰值 MiB | 在线引擎堆 MiB | 在线 CPU % | 在线 tick p95 / p99 ms | 在线主线程延迟 p99 ms |
|---:|---:|---:|---:|---:|---:|---:|
| 1 | 178 / 244 | 116 / 255 | 59 | 4 | 1.32 / 8.00 | 6.59 |
| 2 | 142 / 307 | 147 / 313 | 118 | 5 | 1.00 / 4.28 | 6.54 |
| 4 | 246 / 480 | 183 / 414 | 235 | 10 | 1.24 / 6.92 | 8.99 |
| 8 | 303 / 671 | 395 / 684 | 470 | 17 | 0.89 / 2.02 | 6.59 |

在线组启动前 62 MiB，8 图相对增加 333 MiB，全部停服 3 秒后 118 MiB。daemon 创建至游戏端口监听 89 ms，不含 Node 启动和导入模块。各图从 startMap 调用至返回为 975–2196 ms，至首次成功求值为 1060–2213 ms，至服务端统计确认加入为 1982–3202 ms。在线组最低 15.59 tick/s，无跳帧。各 Worker 的单连接写队列在发送时观察到的最高值为 3237 字节，未统计内核缓冲区。

| 每图一个连接 | 新版 RSS 中位 MiB | 旧 Feather | 新版关闭共享缓存 | ivmp 主进程 | ivmp 子进程合计范围 |
|---:|---:|---:|---:|---:|---:|
| 1 | 116 | 123 | 141 | 143 | 70–96 |
| 2 | 147 | 195 | 164 | 197 | 133–139 |
| 4 | 183 | 324 | 274 | 277 | 256–304 |
| 8 | 395 | 541 | 545 | 395 | 462–592 |

保留共享只读内容缓存，默认上限 64 MiB、16384 个槽位。关闭缓存的 8 图组记录到 2 次跳帧。旧版未提供同口径 tick 分位数和跳帧计数。ivmp 的 CPU 数字仅统计父进程。以上是单机单轮样本，其间存在编译和其他测试负载，macOS RSS 还会受内存压缩影响，无法将差异全部归因于缓存或线程模型。不能据此给出生产环境容量上限。
