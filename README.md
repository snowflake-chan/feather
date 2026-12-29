# Feather

单机运行神岛 Play 地图。一个 TypeScript daemon 管理多个 GameServer，每个运行实例独占一个 Worker，地图脚本在其中的 isolated-vm 执行。Go CLI 通过本机 Unix socket 调用管理 API。

## 从源码启动

在仓库根目录使用 Node 22.22+（22.x）、pnpm 10.15、Go 1.22+ 和 tar。isolated-vm 缺少对应平台预编译包时需要 Python、make 和 C++ 工具链。实测平台见[验证记录](docs/validation.md)。

```sh
pnpm install --frozen-lockfile
pnpm build
./bin/featherd --data-root "$PWD/.maps" --socket "$PWD/.maps/d.sock" --port 3000
```

Feather 版本统一取自根目录 `package.json` 的 `version`。修改后运行 `pnpm build`，用 `./bin/feather --version` 和 `./bin/featherd --version` 核对。直接运行 `go build` 的 CLI 显示 `dev`。安装包构建见[发布说明](scripts/README.md)。

另开终端，在同一目录运行

```sh
export FEATHER_SOCKET="$PWD/.maps/d.sock"
./bin/feather load test-fixtures/roundtrip.fmap
./bin/feather maps
./bin/feather run dummy --name demo
./bin/feather --json ps
curl http://127.0.0.1:3000/instances/demo/api/health-check
./bin/feather logs demo --raw
./bin/feather stop demo
./bin/feather start demo
```

将兼容的 Play 客户端服务端地址设为 `http://127.0.0.1:3000/instances/demo`。客户端静态页面另行提供。游戏 HTTP、资源和 WebSocket 共用该端口。传入 `--port 0` 可自动分配端口，实际 URL 见 ps。

默认数据目录为 ~/.feather，默认管理 socket 独立设为 ~/.feather/daemon.sock。运行多套 daemon 时分开指定数据目录、socket 和端口。CLI 支持全局 --socket 和 --json。使用本仓库 bin 下的入口，保留 Node 依赖和构建目录。

## 操作

- load 支持 .fmap 和 .boxplay。maps、inspect、rmi 管理地图。create 仅创建，run 创建并启动。
- up 需要传入归档路径或已加载的地图 ID。显式 --recreate 用于重建。
- ps、start、stop、restart、rm 管理实例。无人时持续运行。手动停止保留实例与 SQLite 卷，访问返回 404。daemon 重启后手动 start。
- logs 查看日志。
- `./bin/feather eval demo -- '6*7'` 在运行中的 demo 实例脚本环境执行并返回 `42`。默认可用，无需额外开关。能访问管理 socket 的用户可以执行脚本并修改地图数据，请限制 socket 访问权限。
- Go SDK 使用 `Client.Eval(ctx, id, code)`，HTTP 使用 `POST /v1/instances/:id/eval`，请求体为 `{"command":"6*7"}`。旧的 `/exec` 路由已移除。
- Go 集成参考 [SDK](sdk/client.go) 和 [CLI 模块](cli/go.mod) 的本地 replace。使用 feather.New(socketPath)，先 CheckVersion(ctx)，按需调用 Instances(ctx)、Start(ctx, id) 等，结束时 Close()。调用方负责关闭日志流。

## 限制与测试

首版用于可信本地地图。Worker 和 IVM 共用进程，原生崩溃或进程内存耗尽可能影响所有地图。停止先关闭会话和存储，超时终止 Worker，未提交写入可能丢失。已有 PostgreSQL 数据需单独迁移。无 Docker、featherc、seal/unseal 或动态休眠。

构建后运行 `pnpm test`。另用 `pnpm test:idle` 做 20 分钟实测，`pnpm bench` 测空服资源。详见[重写计划](docs/rewrite-plan.md)和[验证记录](docs/validation.md)。

## 运行细节

- `stop` 和 `restart` 的 `--timeout` 单位为秒，默认分别为 30、60。正常关闭超时后进入强停，释放脚本和确认线程退出还需要额外时间。未确认退出时，实例保留错误状态，禁止复用 ID。
- SDK 创建实例可用 `RestartPolicy` 指定 `no`、`on-failure` 或 `always`，默认 `no`。这些策略仅处理运行中 Worker 意外退出。手动停服会取消排队的重启。
- `up` 会重新计算本地脚本哈希。更换地图内容后，其他已创建实例继续引用原版本。`load --replace --purge-data` 仅清理旧版地图目录下的 data，不删除 SQLite 卷。
- 多实例共享内容缓存默认开启，可通过 `FEATHER_CONTENT_ARENA=off` 关闭。共享缓存不包含每个实例独立的脚本状态、引擎堆及 JIT 代码。

## Hub 身份与外观

默认单机模式保留原本的存档 ID，登录 Boxie 后只同步外观。未登录或无法获取外观时继续使用本地形象。
独立 Play 实例可在启动 daemon 或启动 Boxie 时设置 `FEATHER_ONLINE_MODE=1` 开启正版模式。
原 `FEATHER_HUB_MULTIPLAYER=1` 兼容为同一开关。外接 daemon 由服务端决定模式。
开启后只接受新版客户端的有效入服票，Hub 玩家按 `hub:{sub}` 隔离存档，改名不会变更身份。
旧单机存档保留在原键，切回 0 可访问，不会自动归到首个登录者名下。
与独立 Player Service 或假管理员模式不能同时启用。网络仍仅监听本机。

1. Boxie 从实例的 `GET /api/server-info` 获取 onlineMode 和本次运行的 audience。
2. 在线模式下，Boxie 用桌面授权调用 Hub 的 `POST /api/oauth/join`，随后经本机代理在
   `POST /api/session` 的 `X-Feather-Join` 中携带短期票。游戏页面不接触桌面令牌。
3. Feather 仅从配置的 `FEATHER_HUB_URL`（默认 https://fe.createbetter.fun）读取 JWKS，
   校验签名、签发方、目标实例和有效期，原子消费票号。45 秒内只能消费一次，重启实例后旧票失效。
   撤销 OAuth 授权阻止继续签发，已签发的票在剩余有效期内仍可使用。
4. 正版模式使用票内已签名的外观。单机模式通过 `X-Feather-Appearance` 获取外观，不能用它登录正版服。
   实例校验模型内容后通过 `/avatar/m/{hash}` 分发。重新进图时刷新皮肤。

双人回归测试需要先按 feather-hub/apps/api/README.md 启动独立测试 Worker 和 D1，
然后从 Feather 根目录运行 `node tests/hub-appearance.mjs`。测试创建两个临时账号、两个实例，
核对跨服、重放、重连、改名、存档与双方收到的皮肤哈希。
