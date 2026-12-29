![feather](docs/profile.png)

`feather` 是 [`box3-local-engine`](https://github.com/box3lab/box3-local-engine) 的轻量化、本地架构优先重构。

## 快速开始

### 安装 Feather

Apple Silicon Mac 或使用 systemd 的 Linux：

```sh
curl -fsSL https://fe.createbetter.fun/install.sh | sh
```

### 导入并启动世界

支持 Feather 地图格式 `.fmap` ，神岛原生地图格式 `.boxplay` 或 `.boxproject`。

```
feather up /path/to/file
feather ps
```

启动后，将符合神岛 MuDB 协议的任意客户端接入 `feather ps` 返回的链接，即可进入地图。

## 术语定义

Feather 对如下容易混淆的概念作出区分：

- 地图（Map）是游戏资产、打包代码的一个不可变版本。地图以文件形式存储在 Feather 内部文件夹，**请注意，你的工作区、地图包、实例都不是 Feather 语义上的地图。**一个地图可以创建多个实例，这些实例会指向同一个磁盘上存储的地图。
- 实例（Instance）是基于一个地图创建的实际游戏。实例的运行时状态是易失性的，即关闭实例后储存在内存中的所有改动都会消失，再次打开时仍旧继承原地图的状态。如果需要持久化实例的状态变化，请使用存储卷。
- 地图包（Map Package）是地图打包、压缩、分发的文件。Feather 支持自研的 `.fmap` 格式，以及转换神岛的 `.boxplay` 和 `.boxproject` 格式。

注意，以下概念不属于 Feather 引入的概念，而是概念混淆或延续自神岛的表达：

- 地图组。在 `box3-local-engine` 中，地图可以被编组并打包，其中一组地图可以共享地图组数据空间；但 `feather` 倡导让独立地图以共用存储卷的形式编组。这种方法提供了更灵活的管理方式，例如弹性扩容和 UGC 数据存储。
- 任何超出元数据概念的“地图”。在 Feather 中，任何“地图”指的都是 Feather 内部管理的元数据及其内容，**你的工作区、地图包、实例都不是 Feather 语义上的地图。**

以 Docker 的设计哲学类比：

| Feather     | Docker        |
| ----------- | ------------- |
| Map         | Image         |
| Instance    | Container     |
| Volume      | Volume        |
| Map Package | Image Archive |

## 架构设计

作为需要 UGC 隔离、弹性扩容的生产级平台，神奇代码岛采用了云原生架构；而 `box3-local-engine` 则是神岛引擎的保守迁移。即使已经移除了 Kubernetes 等重量级隔离方案，`box3-local-engine` 仍保留了很多云原生妥协，如通过独立进程实现地图实例的操作系统级隔离，启动 PostgreSQL 数据库服务器处理游戏数据，而这些方案各自都有其轻量解。

`feather` 则将 `box3-local-engine` 的架构妥协用更适合本地架构的替代品重构，如使用同进程 `isolated-vm` 和 Node.js Worker 隔离游戏服务器和脚本容器；使用嵌入式数据库 SQLite 代替 PostgreSQL；移除数个不同的管理面板，通过 CLI 管理地图，等等。

下图可以清晰看出 `feather` 对比 `box3-local-engine` 的内存优势。图中蓝色实线框代表一个操作系统进程：`box3-local-engine` 为每个地图派生两个独立进程，而作为对比，`feather` 则在同一个进程中利用更轻的隔离方案。需要注意，经过测试，每个独立 Node.js 进程都有约 60MB 运行时基线开销，以及约 40MB Arena.js 引擎初始化开销。因此 `feather` 的单进程方案有效减少独立进程数量、复用进程级资源及共享部分地图资源，降低了多实例运行时的冗余内存开销。

```mermaid
flowchart LR
    subgraph BLE["box3-local-engine"]
        direction TB
        L["Launcher"]

        subgraph A["Instance A"]
            direction TB
            G1["GameServer"] <--> S1["IVMP"]
        end

        subgraph B["Instance B"]
            direction TB
            G2["GameServer"] <--> S2["IVMP"]
        end

        L --> G1 & G2
        PG[("PostgreSQL")]
        G1 & G2 --> PG
    end

    subgraph Feather["feather"]
        direction TB

        subgraph P["Daemon Process"]
            direction TB
            D["Daemon"]
            W1["Worker A<br/>GameServer + IVM"]
            W2["Worker B<br/>GameServer + IVM"]
            D --> W1 & W2
        end

        DB[("SQLite")]
        W1 & W2 --> DB
    end

    classDef process fill:#dbeafe,stroke:#2563eb,stroke-width:2px,color:#1e3a5f
    classDef logical fill:#eff6ff,stroke:#2563eb,stroke-dasharray:4 4,color:#1e3a5f
    classDef internal fill:transparent,stroke:none

    class L,G1,G2,S1,S2,PG process
    class W1,W2 logical
    class D internal

    style P fill:#dbeafe,stroke:#2563eb,stroke-width:2px,color:#1e3a5f
    style A fill:transparent,stroke:#888,stroke-dasharray:4 4
    style B fill:transparent,stroke:#888,stroke-dasharray:4 4
```

也是因为这些取舍，`feather` 对比 `box3-local-engine` 的依赖更少，也更适合跨平台和 embed。

| 组件         | `box3-local-engine` | `feather`      |
| ------------ | ------------------- | -------------- |
| 容器运行环境 | Docker              | 无             |
| 持久化数据库 | PostgreSQL          | SQLite         |
| 缓存服务     | Redis（可选）       | 进程内实现     |
| 服务器管理   | 独立管理服务        | Daemon         |
| 管理接口     | Web 管理面板        | CLI / SDK      |
| 游戏网络入口 | 按服务配置          | 单一 HTTP 端口 |

## 可编程性

`box3-local-engine` 的 Web 管理面板确实为服主提供了直观的交互式管理体验，然而却并没有留下足够的接口供 Coding Agent 或调度脚本调用。`feather` 则通过 CLI 为 shell 等经典管理工具提供了可供外部程序调用的管理接口。例如启动 8 个起床战争实例的 shell 示例代码：

```shell
for i in $(seq 1 8); do
    feather run bedwars --name "bedwars-$i"
done

feather ps
```

同时，`feather` 还有基于 Go 语言的 SDK。例如查询运行中实例的实时统计信息，并停止无人在线的起床战争实例：

```go
package main

import (
    "context"
    "log"
    "os"

    "feather/sdk"
)

func main() {
    ctx := context.Background()
    client := feather.New(os.Getenv("FEATHER_SOCKET"))
    defer client.Close()

    instances, err := client.Instances(ctx)
    if err != nil {
        log.Fatal(err)
    }

    for _, instance := range instances {
        if instance.MapID != "bedwars" || instance.State != "running" {
            continue
        }

        stats, err := client.Stats(ctx, instance.ID)
        if err != nil {
            log.Print(err)
            continue
        }

        if stats.Players == 0 {
            if _, err := client.Stop(ctx, instance.ID); err != nil {
                log.Print(err)
            }
        }
    }
}
```

## Feather Hub

使用 `box3-local-engine` 的服主有如下几个常见痛点：

1. 不同私服的账号系统不互通导致的重复治理成本，例如：
   - 玩家每进入一个私服都需要重新注册账号，极大限制了私服之间玩家迁移的便捷性；
   - 同时，跨私服的风险识别更加困难，例如 10 月某 L 字开头神秘黑客针对神岛私服发动的大规模袭击；
   - 私服账号的安全性也受到配置多样性的负面影响，例如真实案例中此 L 字开头黑客通过构造虚假的 `X-Forwarded-For` 绕过配置 `TRUSTED_PROXY=true` 的私服 IP 封禁；
2. 聊天系统缺失。`box3-local-engine` 没有保留原版神岛的聊天系统，而大部分神岛地图使用了 `world.onChat` 钩子通过聊天消息触发命令，这使得采用这种机制的地图功能受限。而自主实现这些功能则需要手动对齐很多代码接线，而且难以实现跨私服行为风控；
3. 用户获取和留存困难。独立运营的私服需要自行承担宣传和获客成本，而用户黏性又高度依赖于私服所提供的特定游戏内容。当玩家对现有玩法失去兴趣时，这部分用户往往直接流失，而非转向其他私服。

我们希望通过把单个私服难以独自解决的问题整合起来，建设中心化的：

1. 账号治理和风控体系；
2. 聊天系统和社交网络；
3. 平台推广和持续留存；

因此，我们在 `feather` 中预设了 Feather Hub 接口，服主可以自行将服务器注册进 Feather 生态，并在 Feather 生态项目中获得支持和推广。当然，`feather` 仍然是去中心化项目，并不强制接入中心 Feather Hub；我们将在未来版本支持服主自行设置替代 Hub 服务，敬请期待。

## 兼容与开放

`feather` 的脚本运行时沿袭 `box3-local-engine` 的运行时，因此绝大多数在 `box3-local-engine` 正常工作的地图不需要任何改动也可以在 `feather` 运行。同时，`feather` 支持导入 `box3-local-engine` 导出的地图。

由于 `feather` 部分修改了鉴权流程，`box3-local-engine` 提供的原生客户端无法登入基于 `feather` 的服务器；然而，`feather` 完整保留了 `box3-local-engine` 的 MuDB 协议，即任何支持 Feather 鉴权协议且满足神奇代码岛 MuDB 通信协议的客户端均可登入 `feather` 服务器。

Feather Hub 为 Feather 官方提供的公共服务，我们并不强制服主接入 Feather Hub。

使用 `feather` 并不意味着您会被 Feather 生态绑定。您可以随时迁出，地图及游戏持久化数据均存储在您的设备上；或更换由自己控制的客户端实现以及 Hub 实现。


## Benchmark

![Benchmark 结果](docs/benchmark.png)

| 实例数 | Feather RSS | BLE 全栈 RSS | RSS 降幅 |
|---:|---:|---:|---:|
| 0 | 134 MiB | 517 MiB | 74% |
| 1 | 357 MiB | 856 MiB | 58% |
| 2 | 567 MiB | 1,131 MiB | 50% |
| 4 | 815 MiB | 1,720 MiB | 53% |
| 8 | 1,460 MiB | 2,929 MiB | 50% |

## 地图脚本兼容性

```js
// dungeon 是已通过 feather load 导入的地图 ID，player 是玩家实体。
const { serverId } = await world.teleport("dungeon", [player])
```

Feather 优先复用目标地图的运行中实例，其次启动已停止的实例。如果还没有实例，Feather 会创建并启动默认实例。第三个参数可指定目标地图已有的实例 ID。传送成功表示服务端已发出跳转消息。客户端需要按 `playHash` 中的同源路径 `/instances/<serverId>/` 重新申请会话并连接。

```js
await db.sql`CREATE TABLE IF NOT EXISTS scores (name TEXT PRIMARY KEY, score INTEGER)`
await db.sql`INSERT OR REPLACE INTO scores VALUES (${name}, ${score})`
const rows = await db.sql`SELECT score FROM scores WHERE name = ${name}`
```

`db.sql` 使用原生 SQLite，支持参数绑定、`await` 和 `for await`。每次调用执行一条语句，不支持 `ATTACH`、`DETACH`、`VACUUM` 和 `PRAGMA`。共享 Volume 的实例共享 SQL 表。停服备份时请同时保留 `volumes/<volume>.db`（数据空间）和 `volumes/<volume>.db.sql`（脚本 SQL）。
