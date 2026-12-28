# Boxie 聊天本地验收

在 Feather 根目录运行 `node tests/social-local.mjs`。本机已构建 engine、daemon 和 CLI，并已安装 Boxie、Play、Chrome 与 Wrangler。脚本默认从相邻 box4 的 node_modules 加载 Playwright，也可设置 PLAYWRIGHT_PATH。

脚本占用回环端口 18932 和 18933，生成临时密钥，在独立临时目录启动 Wrangler、D1 和 SQLite Durable Objects。它运行本地迁移、导入测试账号和地图目录、验证三个阶段，最后关闭服务并删除临时库。测试授权只用于临时库。

## 已验证

- 两名玩家在本地注册，通过 OAuth PKCE 换票，进入两个真实 Feather 实例。两个房间对应同一已授权公开地图，地图发言可跨房接收。本房列表只显示当前实例玩家。
- 用真实脚本读取 world.onChat 的 entity.player.userId、message 和 tick。两次并发相同请求只产生一次回调。另一房间的同账号发言和世界发言均不会触发本房脚本。未授权订阅、禁言、违禁内容、重复发言和移除成员后的接收权限都有断言。
- Boxie 的 TestChatPlay 通过本机 yamux 管道和两个实际 Chrome Play 页面测试 390px 抽屉、两人列表、访客发言、禁词反馈、世界发言、关闭抽屉及脚本回调。聊天按钮或 T 打开，Esc 关闭。参考 docs/dao3-chat.md 的公开前端样式，未登录原站逐像素比对。
- 地图聊天只看是否开启联机。单人游玩时，任何地图都由 Feather 直接广播，抽屉只消费原生 ChatClient 回传的玩家发言。TestDiscoverPlay 验证从目录导入的地图单人运行时没有建立 Hub 地图连接。
- 开启联机后，任何地图都通过 Hub 审核和广播。TestChatPlay 验证私人导入地图的房主与访客都连接地图频道，双向发言各显示一次。即使房间暂时只有房主也使用 Hub。
- 地图来源只影响联机频道的范围。普通私人世界按房主与世界 ID 隔离，公开目录地图经 Hub 校验后可跨房共享。世界频道始终使用 Hub。

## 边界

同一存活会话内去重 120 秒。仅联机地图聊天需要等待 Hub 确认，丢失确认时以同一消息 ID 最多尝试三次。进程崩溃、玩家离开或持续丢失确认时无法保证跨系统恰好一次。未验证生产休眠唤醒、大规模广播、实际公网中继和原生 WebView 中的键盘行为。

补充回归中将 FEATHER_HUB_URL 指向不可用的本机端口，重启为离线模式。同一请求并发发送两次，world.onChat 和 entity.player.onChat 分别收到一次相同消息，tick 一致。
