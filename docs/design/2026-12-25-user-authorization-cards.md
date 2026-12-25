# 用户授权统一为飞书交互卡

日期：2026-12-25

## 目标

将自动跟随新群、附件/语音下载、文档评论订阅、无人值守定时任务、`/login bytedcli` 与平台 legacy 入口中的个人授权提示统一为私密的一键交互卡。保留原授权协议、身份归属、取消围栏、去重和失败降级，不改变应用级租户权限错误与只读健康预警。

## 两种卡片

- **本应用 OAuth 动态卡**：复用 `deliverUserAuthorizationCard`，包含 scope 说明、`open_url` 授权按钮、loopback/重试交互、轮询与成功/失败/过期终态。签发对象是发起人或任务执行人本人。需要显式重试的场景使用 `successDetail` 覆盖“自动继续”默认提示；可恢复卡把这项非秘密说明作为可选、限长字段持久化，旧 binding 无需迁移。
- **外部直达 URL 静态卡**：复用 `authLinkButtonCard`，只生成符合 Card 2.0 的 http(s) `open_url` 按钮。适用于 ByteCloud、Meego、lark-cli 设备登录和平台 legacy 页面；不为这些协议伪造 OAuth state、轮询或持久 recovery。

`deliverAuthLink` 新增可选的 interactive 原地/ DM 传输。调用方没有提供对应传输时保持旧文本行为；群聊始终优先本人 DM，失败后才尝试仅本人可见卡，公开位置不含授权 URL。

## 分场景语义

### 自动跟随新群

- 本地 Bot 应用缺授权、平台 `scope_not_enabled` 后允许回落本应用时，签发 `FOLLOW_SCOPES` 动态卡。
- 使用 `owner-group-follow-v1` 持久 recovery。恢复/重签重新校验 owner、功能开关、`apiOnly`、brand 和完整授权策略；不保存 secret 或 client assertion。
- OAuth 完成后调用 follower 的 `wake()`：空闲时立即扫描，运行中时合并为一次 trailing 扫描，停止后不再运行。
- 平台 legacy 有同源 http(s) 地址时发静态平台按钮卡。
- 应用自身的群列表权限错误仍只给文本说明，不误发个人 OAuth 卡。

### 图片、文件与语音下载

- `downloadMessageResource` 通过当前 Bot 的 `appId + senderOpenId` 读取本应用用户 token，与 `lark-cli` 的平台凭据策略无关。因此授权卡只签当前 Bot 的 `RESOURCE_DOWNLOAD_OAUTH_SCOPES`，不能改签平台。
- 新共享入口只接受合法 `senderOpenId`，按 Bot + 用户做短窗口与并发去重，附件和语音共用。
- 私聊原地发卡；群聊只走本人 DM / 仅本人可见卡。成功卡提示重新发送原消息，不假称自动续跑。
- 无合法发起人、OAuth 未配置或卡片未投递时保留旧文本；普通下载/语音错误不触发授权。

### 文档评论订阅

- 与同文件 `/login` 共用本地 OAuth 发卡实现，携带 `DOC_COMMENT_OAUTH_SCOPES` 和文档评论/事件订阅说明。
- 复用 `local-login-v1` 恢复准入；授权后不隐式订阅文档，用户仍重发原命令。

### 无人值守定时任务

- 本应用 authorization-code 条目保留完整 `UserAuthorizationRequest`，不再只传 URL；scope fallback 同时生成并 track 精确 state。
- 动态卡包含任务上下文、原 `isCurrent` 和通知代次围栏，使用现有轮询终态，不自动续跑已经结束的后台回合。
- ByteCloud、Meego、设备登录和平台 legacy 直达 URL 使用私密静态按钮卡。
- 保留创建/运行期各自的 claim、冷却、真实 challenge 过期时间、策略键和对象身份 rollback；只有确认私密投递才保留 dedup 记录。

### `/login` 与 agent 自动触发的授权入口

- ByteCloud、Meego、lark-cli 设备登录和平台 legacy 使用静态按钮卡；保留原 challenge、完成命令和重试方式。
- `requestProviderAuth` / ByteCloud actor 的自动触发路径也复用同一按钮卡；`deliverProviderLink` 的 dedup、取消、未知写结果和 Meego delivery 确认不变，agent 只获得投递结果。
- 原完整文本仅作为兼容/平台代发兜底，不在群聊公开。
- 静态卡不混用定时任务完成提示，也不伪造本地 OAuth 轮询或 recovery。

## 安全不变量

1. OAuth/设备码 URL 不进入公开群消息；平台 relay 也只是私有投递渠道，不改变 token 签发方。
2. 发送前和 gate 重试前使用调用方 `isCurrent` / `beforeWrite`；配置、owner、身份或策略变化时取消。
3. 动态卡只允许原发起人本人操作；持久 payload 不含凭据。
4. 卡片未投递不消费永久状态；失败回滚只删除同一代 claim。
5. 应用级权限、只读健康预警不在本次主动发起个人 OAuth。

## 影响面

- 公共层：授权链接投递、动态卡成功提示、scope 中英文标签；未提供新传输的既有调用方保持文本兼容。
- CLI：不经过任何具体 CLI 适配器，不改变 worker 输入；只调整 daemon/IPC 的授权通知。
- 后端：不涉及 tmux/hc、PTY 或会话进程。
- IM：仅飞书/Lark 私有消息与 ephemeral 卡片。
- 会话类型：新话题、话题续聊、私聊、定时/后台无人值守；Super-Agent 附件若使用同一路径也复用同一资源授权入口。

## 验证

最终验证命令与结果记录在 PR 描述；重点覆盖动态卡签发与终态、恢复/重签、owner/策略取消、授权后 wake、资源 token 签发方一致、群聊无私链、并发节流、投递失败 rollback/文本降级，以及静态卡 schema 和按钮目标。
