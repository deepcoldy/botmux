# 钉钉网关核心（开发中）

本文说明 `src/im/dingtalk` 的协议与持久网关核心。CLI、身份挑战、单实例锁、
专用 core 与 Fleet 的第二阶段接线见 [CLI 接入说明](dingtalk-cli.md)；Dashboard
仍由后续变更提供。不要把离线测试通过当作真实钉钉账号、权限、发布状态
或端到端收发已经验收。

## 接入契约

组合入口为 `createDingtalkGateway`，显式提供：

- 只读配置来源：企业内部应用 `clientId`、绑定的 `corpId`、`robotCode`、
  `allowedUsers`、`admins`、群会话模式。没有通配授权或首条消息认领管理员。
- 互斥的凭据引用 `secretFile` / `secretEnv`，配置本身不保存 ClientSecret。
  文件须为当前用户持有的非软链普通文件、权限 0600、单行且不超过 8192 字节；
  环境变量名必须使用 `DINGTALK_` 前缀。
- 专用 core 的稳定存储身份与 bridge 状态文件。不同应用/企业/core 的状态不能
  混用；启动时校验绑定，损坏或不匹配则保留原文件并拒绝启动。
- 经本机启动器证明的 core boot ID、内存凭据与固定 loopback 地址。
  `DingtalkHttpCore` 使用原生网关 HTTP 契约、精确 turn ID、IPC 签名与 boot 头；
  不自动回退宿主 Dashboard 密钥，也不伪造飞书 owner。

运行层必须在持有本机应用锁且确认专用 core 就绪之后才启动 Stream，持续观察
`stream.start()` 返回的生命周期 Promise 并调度 `bridge.tick()`。组合入口的
`stop()` 先停止远端调度、排空已经收到的 callback，再等待在途 tick 落盘。
连接断开也不丢弃已排队 callback；晚到的写盘失败仍令整个 Stream 停机。
钉钉同应用多连接会分流消息，**本机锁不提供跨机器
一致性**；第一阶段只允许一个应用在一台机器运行一个网关。

## 支持范围

核心处理文字单聊与群内真正 @ 机器人的消息；群聊默认按人隔离，可显式配置
共享会话。入站校验企业、机器人、员工身份和群 @ 字段，忽略不可信/未授权消息。
平台的 `isAdmin`、昵称及文本里的身份声明不授予权限。

`/status`、`/stop`、`/restart`、`/help`（`/commands`）由网关处理。
群消息兼容带 @ 前缀和已被平台清除 @ 的命令形态；未知斜杠命令与文件路径
保持原文交给 CLI。忙时不追加普通输入，停止只作用于精确任务；共享会话中
只有发起人或已配置管理员可以控制在途任务。
`/repo`、`/grant`、`/revoke` 在第二阶段通过显式 management 能力接入；
仅使用基础核心且未注入该能力时，不把它们当作管理接口。

媒体只返回暂不支持提示，不把下载凭据或临时媒体链接注入 CLI。卡片、交互
按钮和机器人互 @ 不在本变更范围内。

## 可靠性与安全边界

- 接纳消息时同步冻结请求、幂等键与完整回复目标，持久写成功后才 ACK。
  新建与续聊分别使用 `idempotencyKey` / `turnIdempotencyKey`，丢失 core
  响应时重试同一冻结请求，不偷偷改成新会话。
- **机器人 CALLBACK 是 fire-and-forget**。官方协议说明其不因缺 ACK 保证重投；
  ACK 顺序只约束本地已接纳的消息，无法补回平台未送达或落盘前进程崩溃的消息。
- 出站发送前先写 `sending` 意图；发送确认后记录分片进度。崩溃、超时、5xx、
  无法解析的成功响应会保留 `uncertain`，重启不盲目重发。尚未发业务消息前
  获取 OAuth token 的瞬态失败是可安全重试的准备失败，不误标为投递未知。
  平台未承诺端到端
  exactly-once，本地去重也不能提供这个保证。
- 被动回复不依赖 OAuth token；仅 `errcode === 0` 确认成功。发送前已知 webhook
  缺失、非法或临近过期时走主动 API；HTTP 404/410 的明确拒绝可切主动通道。
  不把泛用错误码 `310000` 猜成会话过期，不绕过安全策略拒绝。主动接口成功
  要求返回 `processQueryKey`，不把任意 HTTP 200 当成功。
- 回复目标 URL 使用精确 HTTPS 主机白名单并拒绝重定向。Stream endpoint 仅接受
  钉钉 `wss-open-connection` 集群域名族、WSS 与默认/443 端口。
  日志错误不包含响应正文、ticket、凭据或 webhook。OAuth token 只缓存于内存。
- 状态文件含私有对话与短期 webhook 能力，目录/文件分别为 0700/0600，应纳入
  运行层沙箱保护。网关会话隔离**不是操作系统权限隔离**。
- 写盘失败即停止继续派发/投递。终态去重记录保留七天，在途、不确定及隔离任务不淘汰；
  达到一万条记录上限时拒绝继续接纳，而不是悄悄丢弃恢复日志。
- 配置读取与派发/投递前重新检查授权。撤权后的任务不可因重新授权自动恢复；
  已经成功发出的消息无法撤回，已经送入执行器且结果未知的操作仍需本机核查。
- 撤权时解绑旧路由并持久记录 `cancelling`，精确中断未确认时持续重试，不能先
  写成终态再吞掉错误。其他群成员只能开启新 session，不续接被撤权者的旧 turn。
  派发等待期间撤权的迟到结果也只用于清理，不能写回共享路由。
- `/stop` 后不会通过重放未知的 trigger 来“查找”任务（这可能重新开始已取消
  的操作）。发起人/管理员可再用 `/restart` 显式隔离未知任务并切换新会话，
  保存的 `isolated` 记录不会自动重放或淘汰；这不代表未知远端操作已被停止。
  HTTP 成功但 `ok:false` 的确定性 core 拒绝会收敛，不陷入无休止派发。

## 离线验证

定向测试为 `test/dingtalk-*.test.ts`。它们使用假凭据、显式注入的 HTTP/WS、
可控 Promise 与临时状态目录，不触碰真实 IM 或 CLI 会话，不使用模块注册表 Mock。
同一组行为在 Vitest 与逐文件 Bun runner 下验证。核心公共层唯一行为改动是
将 `DINGTALK_` 纳入原生网关保留环境变量前缀。

协议来源：

- https://github.com/open-dingtalk/developerpedia/blob/main/docs/learn/stream/protocol.md
- https://github.com/open-dingtalk/dingtalk-stream-sdk-nodejs
- https://open.dingtalk.com/document/orgapp/receive-message
