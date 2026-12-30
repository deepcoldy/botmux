# 个人替身（以本人身份代答）

个人替身把「谁可以承接本人身份代答」提升为机器级配置：**一台机器最多选择一个目标 Bot**。功能默认关闭；未配置 `personalSubstitute` 时，现有 Bot 的触发、工具和回复身份均不改变。

## 快速配置

在 Dashboard「全局设置 → AI 分身」选择目标 Bot、发送通道和收件来源，再配置触发规则。此入口只负责**以本人身份代答**。默认由插件收发，需要一个已认证、就绪且同时支持 `send` 和 `inbound` 的 `imUserBridge`。未就绪时可以保存关闭态配置。

团队公共 Bot，或平台未绑定、未开通 `im:message.send_as_user` 时，可改用目标 Bot 的「Bot 配置 → 群内代答（以 Bot 身份）」。将 Bot 拉入群后，它以自己的身份回复，不需要 `send_as_user`。平台探测提示区提供直达该 Bot「群内代答」区块的按钮；尚未选择目标 Bot 时链接落到 Bot 配置页。此跳转不会自动修改配置，也不会把运行中的本人身份代答降级为 Bot 身份。

「自动跟随主人进新群」位于「高级选项」。它只是可选的实时接收覆盖增强；无 Bot 群可在完成群聊增量授权后自动补充轮询，不再要求为每个新群手动拉 Bot。

### 插件统一收件，平台以本人身份回复

1. 群聊插件收件需给目标 Bot 启用一个已登录且支持 `inbound` 的插件，并将允许的群聊 ID 同时填入插件和分身白名单；平台模式的原生群聊/私聊不依赖此插件。
2. 将发送通道 `transport` 设为 `platform`，绑定本人身份并确认平台的 `send_as_user` 授权。未显式固定收件来源时，平台模式自动启用原生群聊与真人私聊；未命中分身条件的直接 @Bot 和 Bot 私聊仍走原路。
3. 未显式固定收件来源时，群聊无需手动选择“有 Bot / 无 Bot”模式：Bot 所在群走实时 WebSocket，无 Bot 群由私有 Bot 增量轮询补覆盖，二者按权威 Bot 群名单自动互斥并共享消息去重。显式 `auto` 或 `plugin` 的插件收件仍需恰好一个已就绪插件，其中 `plugin` 只选择插件收件源。平台模式仍独立轮询原生私聊：带前缀的内部私聊只由原生通道处理，只有同步了当前策略的插件可以补充接收免前缀提问。显式 `platform` 会暂停插件/官方读源，但不替代 `enableDm` 的原生私聊开关。

收件来源选「跟随发送通道」会移除 `inboundTransport`，恢复默认行为。更换收件来源不会改变发送通道。平台授权或发送失败时停止投递。

也可编辑 `~/.botmux/config.json`：

```json
{
  "personalSubstitute": {
    "enabled": true,
    "targetBotAppId": "cli_target",
    "targets": [{ "openId": "ou_owner" }],
    "enableGroup": true,
    "enableDm": false,
    "requireMention": true,
    "triggerPrefixes": ["/ai", "!ai"],
    "groupRequirePrefix": true,
    "dmRequirePrefix": false,
    "ownerPresencePauseMinutes": 30,
    "readOnlyTools": true,
    "tieredAccessEnabled": false,
    "customPrompt": "回答简洁；不确定时明确说明，不替本人作承诺。"
  }
}
```

开启时必须显式选择 `targetBotAppId`。只有该 Bot 能以本人身份回复；其它 Bot 上遗留的 `substituteMode.replyAsOwner` 自动失效并记录日志，其「以 Bot 自身身份代答」仍可继续使用。已冻结但尚未投递的非目标 owner 回合会明确失败，不会换成 Bot 身份，也不会改投到新目标。

### 从旧配置迁移

如果某些 Bot 仍开启旧的 `replyAsOwner`，全局卡片与对应 Bot 页面会显示迁移提示。点击「一键迁移到全局个人替身」后：

1. 先写入全局唯一目标，立即建立跨 Bot 互斥；
2. 显式复制所选 Bot 的目标、会话名单、关键词、回复方式与签名等规则；
3. 再逐个清除旧 Bot 的 `replyAsOwner`，保留其它 per-bot 字段。

清理或在线重载失败会列出对应 Bot；可直接重试。即使发生部分失败，全局互斥仍然有效。已启用全局配置时，迁移入口不会静默切换到另一个目标。

## 主客分权

`personalSubstitute.tieredAccessEnabled` 默认 `false`。新配置不再在「AI 分身」页编辑这个开关：请前往目标 Bot 的「Bot 配置 → 权限与安全 → 访客工具权限」，在关闭、只读工具、分级审批中选一档。AI 分身页只展示目标 Bot 的生效策略、CLI 能力提示和跳转入口。

省略 Bot 的 `guestToolPolicy` 时，旧全局 `tieredAccessEnabled: true`（含旧版 `all_internal_human` 私聊规则）仍按分级审批生效，旧 `readOnlyTools` 缺省/true 仍按只读生效；不会把旧限制静默变成“关闭”。在 Bot 页显式保存任一档后，`guestToolPolicy` 成为唯一权威，旧字段原样保留用于降级恢复。选择“关闭”或从只读切到分级审批必须显式确认；启用一个不受限的分身目标也需要确认。

1. 选择本机可独立启动的 CLI，明确指定模型和可信工作目录。只绑定一名真人，须有目标 Bot 所属应用签发的 `openId`。显示名、转发、引用和消息正文都不能证明本人身份。
2. 若选 `transport: "platform"`，还需要同一人的 `unionId`、已绑定且支持本人发送的平台和本人的有效授权。未指定收件来源时仅接收群聊。保存时检查就绪状态，分权回合发送前再次核验身份及授权，失败时停止发送。
3. 查看当前 CLI 的主客分权能力与登录提示。启用分权、切换分权 Bot 或恢复更宽松的工具权限时，Dashboard 要求再次确认，取消不会保存。唯一主人绑定、PreToolUse、敏感读取/写入合单审批与发送前复核保持原有语义。

确认是内部会话后，绑定本人使用独立的主人会话。其他已核实用户的每个问题使用新访客会话。访客可直接执行可识别的普通查询。对守卫收到的敏感读取、写入和不明操作，先暂停并回复可公开的结论，再把本轮待批项合成一张卡私发给主人。以 `/discuss` 开头的问题只讨论和做普通查询，不能申请审批。

主人可在卡片上批准一次、拒绝或取消。群聊也可在原话题回复 `/ok <任务 ID>`、`/reject <任务 ID>` 或 `/cancel <任务 ID>`。只有唯一匹配的待批任务才能省略 ID。提问人只能在原话题取消自己的请求。待批任务默认 15 分钟到期。获批后另开会话，逐项核对工具、目标、参数和工作区，每项仅限一次。扩项需重批，其他人和后续问题不继承许可。执行中断或超时且结果不确定时，请人工核对，系统不会自动重做。

### 工具覆盖与风险

| 入口 | 执行前能检查什么 |
| --- | --- |
| Codex App | 送达本地的原生审批请求和 PreToolUse 回调 |
| Codex CLI、Claude Code | 原生 PreToolUse，配合 CLI 的沙箱或权限模式 |
| Antigravity、部分插件或 ACP 入口 | 仅部分工具有回调。agy 用户 Hook 故障时可能放行 |
| Linbo 等仅靠提示词和核心审批的入口 | 依赖模型申报，无法在工具执行前强制拦截 |
| 不支持独立会话的入口 | 拒绝启用或启动，不回退到主人终端 |

**未上报的远端工具可能在审批前写入，即使开启哨兵也有此风险。** 需要硬只读时请沿用[原有只读模式](./substitute-owner-read-only.md)。分权会话通常保留宿主 `HOME`，可信业务 CLI 可自行复用本机登录。Botmux 过滤继承的环境变量，拦截直接访问凭据和会话目录的请求，不会因权限不足而换号。Linbo 使用独立的临时 `HOME` 和 XDG 目录，无法复用仅存于宿主主目录的登录。请只使用权限适当的账号和可向访客开放的目录。未配置工作目录时，每个 Bot 在 `~/.botmux-workspaces/` 下使用独立目录。

### 可选的 daemon 环境变量

| 变量 | 默认值和用途 |
| --- | --- |
| `BOTMUX_GUEST_SENTINEL_MODULE` | 未设置时关闭。指定[可选哨兵](../plugins/guest-sentinel/README.md)的 `sentinel.mjs` 绝对路径，导出 `guard`，只能收紧核心判定 |
| `BOTMUX_GUEST_TOOLS_MODULE` | 未设置时不加载额外连接器。可指定导出 `createGuestTools` 的受信模块绝对路径。原生查询无需配置此项 |
| `BOTMUX_GUEST_PUBLIC_WORKSPACE` | 未设置时不提供公开快照。可指定受保护的 JSON 文件绝对路径，按 `appId` 和 `chatIds` 限定 `files` 中的公开文本，键为 `仓库名/相对路径` |
| `BOTMUX_GUEST_AGY_PRINT_TIMEOUT_SECONDS` | agy 单轮打印超时，默认和上限均为 360 秒。仅接受 1 至 360 的整数，其他值使用默认值 |

模块以 daemon 权限运行，只能由管理员从可信目录加载。文件须归当前用户或 root 所有，禁止软链接、组写和其他用户写。更换模块或快照后重启 daemon，重新发起受影响的申请。

## 场景与会话范围

- `enableGroup`：普通群与话题群，默认 `true`。
- `enableDm` 控制真人私聊，默认 `true`，需要可用的真人私聊收件源。开启后覆盖已核验的本人自聊和内部同事私聊；外部联系人仍由 `allowExternal` 单独控制。Bot 自身的私聊独立处理。
- `chatScope` 可选 `all`（默认）、`allowlist` 或 `blocklist`，群聊与私聊统一应用。配置文件也接受 `whitelist`，读取时归一化为 `allowlist`。
- `chats`：`allowlist` 对群聊和私聊共用的会话 ID 白名单。
- `excludedChats`：群聊和私聊共用的硬黑名单，**永远优先于白名单**，也不能被单群 `/substitute on`、自定义恢复口令或值守模式绕过。
- 话题群与已有活跃会话的话题续聊始终开启。
- `replyMode` 可选 `thread` 或 `quote`，默认 `quote`。
- `dmReplyMode` 单独控制私聊，可选直接发送（`plain`）、引用原消息（`quote`）或发起话题（`thread`）。省略时保留旧行为。已有真实话题沿用话题根，普通引用不会据此升级为话题。
- `disableControlCard`：是否关闭既有替身控制卡。

## 有 Bot 群实时接收与无 Bot 群增量轮询

平台发送通道下，启用全局分身与群聊、且未显式固定 `inboundTransport: "plugin"` 时，原生群聊链路自动生效，不需要再选择一种“群聊模式”：

- 目标 Bot 已在群：由实时 WebSocket 接收。`PersonalSubstituteNativeGroupMembership` 以权威 Bot 群名单和 WebSocket 进退群事件维护成员状态。
- 目标 Bot 不在群：由私有 Bot 使用机主用户态令牌增量读取群消息。Bot 后续入群/退群会切换接收路径，跨入口共用 `PersonalSubstituteMessageDedupLedger`，不会因路径交叠重复回复。
- 下方「私有 Bot 群聊读取权限」的一键增量授权共请求 4 项零审批权限：`im:chat:read`、`im:message.p2p_msg:get_as_user`、`im:message.group_msg:get_as_user`、`im:message.reactions:write_only`，**不申请** `im:message.send_as_user`；最终回复仍复用中心平台的本人发送授权。缺少读取授权时不启动相应轮询，缺少发送授权时投递 fail-closed。
- 「自动跟随主人进新群」已收进「高级选项」。它只增加 Bot 实时接收的覆盖范围，不是无 Bot 群轮询的前置条件。

以下真实浏览器截图使用虚构 Bot、身份与权限数据，展示精简主面板、平台不支持 `send_as_user` 时的配置期回落入口，以及单 Bot「群内代答」的亮/暗色布局：

| 场景 | 浅色 | 深色 |
| --- | --- | --- |
| AI 分身主面板（自动跟群已收进高级选项） | ![AI 分身主面板（浅色）](./assets/ai-twin-config-ia/ai-twin-main-light.png) | ![AI 分身主面板（深色）](./assets/ai-twin-config-ia/ai-twin-main-dark.png) |
| 不支持 send_as_user 时的群内代答引导 | ![群内代答回落引导（浅色）](./assets/ai-twin-config-ia/ai-twin-send-unsupported-light.png) | ![群内代答回落引导（深色）](./assets/ai-twin-config-ia/ai-twin-send-unsupported-dark.png) |
| 单 Bot 群内代答与旧配置迁移提示 | ![单 Bot 群内代答（浅色）](./assets/ai-twin-config-ia/bot-group-auto-reply-light.png) | ![单 Bot 群内代答（深色）](./assets/ai-twin-config-ia/bot-group-auto-reply-dark.png) |

## 私有 Bot 原生私聊

原生私聊把「读取与表情回执」和「最终回复代发」解耦。本机 daemon 始终使用机主在私有 Bot 上的 `user_access_token` 读取私聊、贴/撤处理中表情；最终回复按当前出站模式选择中心平台或私有 Bot，绝不因权限不足退化为 Bot 身份。

中心化平台模式（`transport: "platform"`）下，打开「启用私聊」即自动启用原生收件，不再需要第二个 `nativeP2pEnabled` 开关：

- 全局 `enabled=true`、选中当前 `targetBotAppId`、`enableDm !== false`，并且只有一个具备目标应用有效 `openId` 的真人机主；多人或身份不完整时 fail-closed；
- 私有 Bot 只申请 3 项零审批权限：`im:chat:read`、`im:message.p2p_msg:get_as_user`、`im:message.reactions:write_only`，**不申请** `im:message.send_as_user`；
- 最终回复复用上方中心化平台已审批、已授权的 `im:message.send_as_user`。平台尚未授权时会明确失败，不会改用私有 Bot 或 Bot 身份发送。发送通道、目标 Bot 或机主有未保存修改时，需先保存再检查/发起私有 Bot 授权，避免使用旧权限包。

插件模式（`transport: "plugin"`）默认仍由插件桥接私聊；只有显式打开 `nativeP2pEnabled=true` 才切换到原生收件。此时没有平台代发，私有 Bot 需要完整 4 项权限（上述 3 项加 `im:message.send_as_user`），并通过 `owner-bot-user-send.ts` 直接回复。两种授权入口都只对主机管理员开放，均不改变普通 `/login` 或默认 `lark-scopes.json` 的权限集。

```json
{
  "personalSubstitute": {
    "enabled": true,
    "transport": "platform",
    "targetBotAppId": "cli_target",
    "targets": [{ "openId": "ou_owner", "unionId": "on_owner" }],
    "enableGroup": true,
    "enableDm": true,
    "groupTriggerPrefixes": ["/group-ai"],
    "dmTriggerPrefixes": ["/dm-ai"],
    "groupRequirePrefix": true,
    "dmRequirePrefix": false,
    "nativeP2pReactionReceipts": true,
    "nativeP2pReactionEmoji": "Get"
  }
}
```

轮询与投递语义：

- 会话发现使用 `GET /open-apis/im/v1/chats`（用户态、`types=p2p`、活跃时间倒序），消息增量使用 `GET /open-apis/im/v1/messages`（`container_id_type=chat`、创建时间升序）。只接受明确标记为 `chat_mode=p2p` 且可确认内外部属性的会话；群聊绝不进入该链路。
- 首次获授权轮询时记录机主的起始水位，之后才发现的会话也从这个水位或更近的归档水位起算。daemon 重启沿用游标，关闭后重新启用则从新水位开始。启用、显式关闭 `enableDm`、切换 Bot 或机主时，服务端递增 `nativeP2pEpoch`，浏览器不能回退它。读取配置失败只暂停轮询，同一代的退避仍然有效。权限为 `0600` 的 JSON 文件保存标识、会话元数据、时间戳和分页状态，不保存消息正文或访问令牌。
- 消息进入 daemon 前先标为 pending。原生回合接单时，Session、FIFO 或 opening 的写入与 `native_p2p_admissions` 在同一 SQLite 事务中提交。已有 worker 的输入先冻结并写入 `queuedActivationTail`，再串行发给 worker。即使 worker 在 IPC 或提交回执前退出，已有 FIFO 也能恢复已接单的输入。
- 轮询器把已确定的处理结果（包括策略拒绝）写入 SQLite 的 `native_p2p_settlements`，然后更新 JSON 游标。恢复时若发现接单或结算记录，只补游标。两者均不存在才可重投，查询失败时停止处理。重启后旧投递才完成时，保留结算记录，旧轮次不会把消息 ID 或续页标记写入新游标。
- 当前只执行 `text` / `post` 文本回合；图片、文件、媒体及含这些附件的消息显式结算为不支持，不构造空 prompt。附件仍会经过回声抑制、owner presence、暂停与发送人门禁观察，本人发附件也会形成既有避让窗口。原生链路只让出同一范围内、符合触发条件的 Bot WebSocket 私聊候选，避免同一轮执行两次；未命中个人前缀的直接 Bot 私聊仍走原普通路由。原生私聊要求本人和同事都带有效前缀，避免将普通聊天误作提问。
- 原生 direct-P2P 沿用 legacy `replyMode`，其中 `thread` 按 `plain` 处理；`dmReplyMode` 只用于普通桥接私聊，不能覆盖原生选择。直达私聊始终以 `chatId` 作为会话锚点：不带 root 的普通追问以及带引用/回复标记的追问都续用同一 chat 会话，daemon 重启后也一样；只有明确的 `chatMode=topic` 才按话题根隔离。只读/主客分权仍使用各自 lane，不改变直达私聊的续聊范围。首次准入与 daemon 二次重验共用同一 reply planner。
- 消息分页会保存续页标记并固定原始 `start_time`。标记失效时只重置续页进度，保留 pending 和已结算的消息 ID。查询末尾的重叠秒按消息 ID 去重，跨入口复用 `PersonalSubstituteMessageDedupLedger`。每位机主通常保留 200 个 JSON 游标，未完成的工作和当前活跃窗口可临时超出上限。淘汰前先在 SQLite 归档会话水位和剩余的结算 ID。
- 每轮从活跃度最高的会话首页开始，符合条件的单聊不足 20 个时最多补一页。每轮串行读取最多 20 个单聊，每个单聊最多两页消息。仍在候选中的会话等到实际尝试读取才离开等候队列。单个会话退避时不占名额。恢复中断任务时，若遇到全局限流或网络请求重试耗尽，本轮立即结束。下次有可读的普通活跃会话时先读一个。同一份配置暂时读不到时，保留未读次序和这次优先机会。
- 正常轮询间隔默认为 1–15 秒，空闲时逐渐拉长。限流、服务端错误和网络故障使用带抖动的指数退避，默认上限 60 秒。普通单聊请求失败或入站失败只影响该会话。全局限流、撤权、配置异常和停止会中止本轮，关闭时取消定时器和在途请求。
- 缺少私有 Bot 的读取/表情权限时不解析 token、不请求 OpenAPI；平台模式缺少中心平台 `send_as_user` 授权时，最终发送同样 fail-closed。供应商明确拒绝或撤权后停止供应商轮询，直到本机授权状态变化。不会静默形成重试风暴，也不会退化为 Bot 或其他用户身份。
- 复用 `ownerPresencePauseMinutes`、手动暂停、只读/主客分权与独立会话 lane。中心平台或私有 Bot 代发前都会按目标私有 Bot 的 `larkAppId`、会话、正文指纹与机主身份登记回声证据；证据无法持久化时，原生回合在任何 payload 类型下都于 provider POST 前失败，绝不带着回声回环风险继续发送。轮询器读回时在触发前拦截，本人亲自发言仍按原规则形成避让窗口。
- 不发送 Bot 流式卡、进度状态卡或替身控制卡。`nativeP2pReactionReceipts !== false` 时，开始处理会继续使用私有 Bot 的本人 token 贴 `nativeP2pReactionEmoji`（默认 `Get`），完成后仅撤掉处理中表情；即使最终答复改走平台也不会误用插件反应网关。贴/撤失败只记录日志，不阻断正文。最终答复默认按 Markdown 富文本 `post` 以本人身份引用回复，平台模式由 `owner-platform-send.ts` 发送，插件原生模式由 `owner-bot-user-send.ts` 发送。标题、表格与中文标点邻接的加粗先转换为飞书可渲染形式，配置签名时末尾附独立引用块；裸 `<at>` 文本会被中和。超出 post 限制时复用既有 text 降级，并登记与实际请求体一致的持久回声证据，不会转成当前原生链路不支持的 `reply.md` 附件。

以下实测图使用完全虚构的 Bot、身份和授权数据，分别展示浅色/深色、桌面/窄屏与权限就绪/待授权状态：

| 浅色 | 深色 |
| --- | --- |
| ![原生私聊已授权（浅色）](./images/personal-substitute-native-p2p-ready-light.png) | ![原生私聊已授权（深色）](./images/personal-substitute-native-p2p-ready-dark.png) |
| ![原生私聊待授权（窄屏浅色）](./images/personal-substitute-native-p2p-unauthorized-light.png) | ![原生私聊待授权（窄屏深色）](./images/personal-substitute-native-p2p-unauthorized-dark.png) |

## 回复格式与进度提醒

平台以本人身份回复时，以下设置适用于原生收件和已核验的插件提问，包括按策略允许的免前缀请求。本人自聊直接回答，发送前会清理多余的代答前缀和裸提及标签，按配置统一署名。

默认回复格式在浅色与深色主题下的实际渲染：

| 浅色 | 深色 |
| --- | --- |
| ![默认 Markdown 富文本（浅色）](./images/personal-substitute-reply-format-default-light.png) | ![默认 Markdown 富文本（深色）](./images/personal-substitute-reply-format-default-dark.png) |

- `replyFormat` 省略时默认使用 Markdown 富文本 `post`；显式选择 `legacy` 仍沿用原有字面正文格式，也可选静态卡片 `card`。`post` 支持加粗、斜体、删除线、行内/围栏代码、列表、引用、链接和分隔线；标题与表格先转成紧凑可读形式。带显式或已解析内联 `@` 时，仅对应行使用受控 `at` / `text` / `a` 节点，其它段落继续使用独立 Markdown 段，绝不把 `md` 与这些节点混在同一段。卡片先展示结论，将可识别的明细段落默认收起。窄表格原生展示，宽表格按行列出字段。发包前检查完整请求的 30,000 字节、200 个元素和 4 个原生表格的上限，必要时依次尝试富文本和纯文本。发包后结果不确定时停止自动重发。
- `progressReminderSec` 可填 0 到 7200 的整数，默认 0（关闭），填正数启用。仍在执行且尚无实质回复的请求最多在原位置提醒一次。待审批期间不提醒。启用提醒的访客首轮时限为 420 秒，设置更长的提醒间隔不会延长该时限。
- 收件插件可选支持 `react`。受理时加 `OnIt`，仅凭本轮收到的表情 ID 撤回它。终稿送达后加 `DONE`，进度提醒、待审批、失败或取消都不会标记完成。

## 触发规则

群聊默认要求「明确 @本人 + 触发前缀」。例如：

```text
@本人 /ai 这个问题怎么回答？
```

交给模型的正文为 `这个问题怎么回答？`，不包含 `/ai`。前缀按完整首 token 匹配，`/ai` 不会匹配 `/aix` 或 `/ai-pause`。剥离只发生在模型输入车道；`/ai /stop` 不会变成管理命令。

插件收件并由平台回复时，在范围内的内部群里，绑定本人可以直接发送 `/ai 问题`。Bot WebSocket 会为插件提问让路，显式 @Bot 仍按 Bot 消息处理。开放所有内部群时，其他成员默认须在开头真实 @本人并带完整前缀。免前缀提问仍须在内部群开头真实 @本人。旧插件仅匹配共有前缀，按场景独立改词和免前缀收件需要支持[新策略字段](plugin-im-user-bridge.md)的插件。

平台代发在发出请求前按来源消息和投递阶段记账。重放成功投递时复用已存回执。超时、断连、服务端错误或进程中断导致结果不明时，先核对原会话，系统不会自动二发或更换通道。可选的用户状态表情只撤回本轮持有回执的 `OnIt`，确认终稿送达后才标记 `DONE`。

- `requireMention`：群聊是否必须 @本人，默认 `true`。设为 `false` 后可由前缀单独触发。
- `triggerPrefixes` 默认使用 `['/ai', '!ai']`，支持逗号或空格分隔。不得与内置命令、`/substitute`、`/ok`、`/reject`、`/cancel`、暂停或恢复口令冲突。显式保存 `[]` 会停用对应的强制前缀开关，重新填入后恢复原偏好。省略时保留默认前缀。
- `groupTriggerPrefixes` / `dmTriggerPrefixes`：分别覆盖群聊与私聊的独立前缀列表；显式 `[]` 只放宽对应场景。未填写拆分字段的旧配置逐场景回退到 `triggerPrefixes`，行为不变。
- `groupRequirePrefix`：群聊是否必须有前缀，默认 `true`。
- `dmRequirePrefix` 默认开启。插件收件、平台回复时，清空私聊前缀或关闭强制开关，允许内部同事在提供匹配的 `p2pPeer` 身份证明后直接提问。本人发给同事的普通消息不能据此触发。自聊还要求插件已绑定自聊 ID、允许本人提问，两端使用相同的固定单行签名。普通笔记也可能触发，斜杠开头的自聊文本、暂停或恢复口令、审批命令和签名回显不会触发。
- 插件免前缀提问仅限内部会话，须关闭 `allowExternal`。缺少同步策略、身份不符、转发或带附件的消息均不受理。会话范围、发送人、暂停、正文关键词和访客审批规则仍生效。关键词匹配会去掉开头的提及和触发前缀。
- `keywords`：可选的大小写不敏感关键词子串过滤，语义与既有替身关键词一致。
- `trustedSenderOpenIds` 和值班窗口允许 Bot WebSocket 路径放宽普通前缀限制，仍受提及要求、权限、只读、黑名单和外部会话限制。插件收件、平台回复时，两者均不能绕过场景强制前缀。
- `ignoredSenderOpenIds`：始终忽略这些发送者。
- `ignoreMentionsBetweenTargets`：抑制配置对象之间的互触发。

## 值守、主人发言静默与手动暂停

```json
{
  "dutyMode": {
    "enabled": true,
    "until": 1780000000000,
    "allowMentionWithoutPrefix": true,
    "allowDmWithoutPrefix": false
  },
  "ownerPresencePauseMinutes": 30,
  "explicitPrefixBypassesPresencePause": true,
  "pauseCommand": "/ai-pause",
  "resumeCommand": "/ai-resume"
}
```

- 在 Bot WebSocket 路径上，值守期间可分别允许「群里 @本人免前缀」与「私聊免前缀」。`until` 是 epoch 毫秒；到达该时刻后，下一条消息自动恢复常规门控，不需要重启。
- `ownerPresencePauseMinutes=0`（默认）关闭主人发言静默。大于 0 时，本人在某会话发言后，该会话静默指定分钟数。记录使用原事件时间，历史补扫不会制造新的静默窗口。
- `explicitPrefixBypassesPresencePause=true`（默认）允许他人在静默窗口内用明确触发（群聊为 @本人 + 前缀）唤起；它**不能**绕过手动暂停、黑名单、权限或外群规则。
- `pauseCommand` / `resumeCommand` 可选且需精确匹配。只有配置目标本人且具备既有操作权限时才生效；暂停按 Bot + 会话持久化，显式前缀也不能绕过。恢复只解除手动暂停，不清除主人发言时间或其它规则。

优先级可概括为：**黑名单/权限/安全边界 → 手动暂停 → 主人发言静默（显式触发可按配置绕过）→ 值守/可信发送者前缀放宽 → 常规 @、前缀与关键词规则**。

## 自定义提示词、签名与只读安全

- `customPrompt`：仅在个人替身触发回合注入，用于人设、语气、回答原则与拒答边界；最多 4000 字符。换行和 Tab 可用于排版，其它控制字符会被拒绝。Dashboard「自定义中心」的「个人替身触发回合」场景使用同一生产 prompt builder 预览已保存内容。
- `ownerSendSignature`：代答末尾签名；留空继承管家签名。签名走既有幂等追加层，并冻结到精确回合。带本人代答署名的桥接消息不会再次触发自替身，也不会被记作本人主动发言；成功投递的桥接消息 ID 还会作为有界持久证据记录，因此后续修改签名也不会让旧答案重新触发。若独立证据写入失败，当前进程会先保留内存围栏，恢复时还会只读复用 output-delivery-journal 中已投递回执，不重发消息。
- `guestToolPolicy`：目标 Bot 的 `off | readonly | tiered` 三档是唯一的新配置入口。`readonly` 复用既有六类硬只读约束、owner 豁免、独立会话冻结准入与 output-delivery-journal 幂等发送。`tiered` 的审批流程只在 AI 分身回合生效；未启用 AI 分身时，普通访客会话按只读工具准入，不会在没有审批工作流时放开写入。只读能力支持范围见 [本人身份代答与只读工具](./substitute-owner-read-only.md)。普通历史会话不会被回溯降格为个人替身会话；旧 `personalSubstitute.readOnlyTools` 仅在 Bot 字段缺失时提供兼容兜底。

## 外部会话

- `allowExternal=false`（默认）：外部群、外部联系人或无法确认 `external === false` 的会话直接静默，不触发个人替身。
- `allowExternal=true` 仅在目标 Bot 未选择分级审批时允许外部会话，并强制使用裁剪后的只读工具。即使 Bot 选择“关闭”，外部会话或状态未知的 AI 分身回合仍硬只读；分级审批下，这些会话不会进入分权流程。

## 兼容与配置热生效

- 全局 `personalSubstitute.enabled !== true` 时，旧 per-bot `substituteMode.replyAsOwner` 保持原行为，便于尚未迁移的安装。
- 全局开启且目标有效时，目标 Bot 使用全局规则；其它 Bot 只失去本人身份投递能力，Bot 自身身份代答不受影响。
- 配置通过现有 global-config 快照与 BotRegistry 热重载生效。回合已经冻结的 owner 身份若不再满足全局目标，会 fail-closed，不会悄悄换身份。
- 历史 `nativeP2pEnabled`、拆分前缀与表情回执字段均可平滑读取和保存。平台模式仅以 `enabled` 与 `enableDm` 自动判断原生收件，历史 `nativeP2pEnabled: false` 不再要求用户寻找第二个开关；插件模式仍用该字段显式切换，省略时保持插件桥接。原生回合分别冻结「原生私聊来源」与最终出站通道，配置或群聊通道变化不会让旧回合改换身份或目的会话。

## 与目标 Bot 共用飞书公开上下文（可选）

在目标 Bot 的环境变量中设置 `BOTMUX_PUBLIC_CONVERSATION=1` 并重启。默认关闭。适用于启用平台代答的飞书内部群和 Codex App，普通 Bot 对话与分身代答都按当前消息读取背景。关闭方式为移除此变量并重启。已启用群上下文共享策略的群保留原有策略，不叠加读取。

- 新提问附带此前最多 20 条群主时间线消息。话题内优先保留直接引用、原始提问和最近 30 条话题消息，群聊背景截到提问之前。长文本会节选。
- 历史图片最多 3 张，单张最多 5 MiB，只用 Bot 权限下载。图片会作为附件进入模型输入。读取失败或超时仍处理当前提问。
- 只取本群公开内容，跳过撤回、限人可见消息和其他话题。两边仍有独立的执行会话、工具权限和身份。不会从另一会话复制内部提示、个人画像或工具轨迹。
