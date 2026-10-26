# SQLite 共享存储的一致性

多个地图或 shard 打开同一个本机 SQLite 文件、访问相同 group namespace 时，
`update(key, handler)` 通过 `get(ticket)` → handler → `set(ticket)` 更新。
SQLite 适配层使用 `storage_key_locks` 表协调 key 锁，锁身份包括存储类型、namespace、
mode、表名和 key。普通 `set`、`increment`、`remove` 也遵守同一把锁。

后续更新必须等前一个 ticket 释放锁后才能读取，因此每次 `update` 的 handler
只调用一次，不做 CAS 冲突重试。这与 PostgreSQL 的先锁定再读取流程保持一致。
普通 `get` 和 `list` 不等待 ticket，可以读取最近一次已提交的值。

获取锁使用原子 SQL 语句，等待使用异步定时器。两次 RPC 之间不保持 SQLite 写事务；
其他 key 和其他 namespace 可继续操作。SQLite 的短暂 BUSY/LOCKED 也异步重试，
避免同步 busy timeout 阻塞整个 shard。

锁有唯一 owner 和过期时间，使用现有的 `dataStorageLockTimeoutMs`（最少 1000ms）。
等待超时会报错。关闭存储会释放 ticket；进程异常退出或回调抛错未提交时，租约到期后
其他实例可以继续。写入在同一个 `BEGIN IMMEDIATE` 事务内校验 owner 和有效期，
过期 ticket 即使恢复运行也不能覆盖后续更新。超时失败不会重新调用 handler；
handler 的外部副作用仍不具备事务回滚保证。

适配层连接时自动创建锁表，无需迁移现有业务数据。共享文件的所有实例都应升级到
包含本修复的版本：旧适配层不读取锁表，混合版本运行不提供此一致性保证。
SQLite 共享文件仅用于同机实例，不应放在网络文件系统上。

运行 `pnpm --filter feather-engine check:sqlite-storage` 验证基本存储行为和并发回归。
回归覆盖真实 shell `update` 的 JSON 请求/响应流程、共享 group 的多对象和独立进程、
其他写操作的互斥、其他 key 的可用性、过期 owner 拒写、异常读取清理和租约恢复。
测试中的 shell 桥接不启动完整 daemon 或地图运行时。
