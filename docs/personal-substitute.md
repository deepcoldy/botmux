# 个人替身（以本人身份代答）

个人替身把「谁可以承接本人身份代答」提升为机器级配置：**一台机器最多选择一个目标 Bot**。功能默认关闭；未配置 `personalSubstitute` 时，现有 Bot 的触发、工具和回复身份均不改变。

## 快速配置

在 Dashboard「全局设置 → AI 分身」选择目标 Bot、发送通道和收件来源，再配置触发规则。此入口只负责**以本人身份代答**。默认由插件收发，需要一个已认证、就绪且同时支持 `send` 和 `inbound` 的 `imUserBridge`。未就绪时可以保存关闭态配置。

团队公共 Bot，或平台未绑定、未开通 `im:message.send_as_user` 时，可改用目标 Bot 的「Bot 配置 → 群内代答（以 Bot 身份）」。将 Bot 拉入群后，它以自己的身份回复，不需要 `send_as_user`。平台探测提示区提供直达该 Bot「群内代答」区块的按钮；尚未选择目标 Bot 时链接落到 Bot 配置页。此跳转不会自动修改配置，也不会把运行中的本人身份代答降级为 Bot 身份。

「自动跟随主人进新群」位于「高级选项」。它只是可选的实时接收覆盖增强；无 Bot 群可在完成群聊增量授权后自动补充轮询，不再要求为每个新群手动拉 Bot。

### 插件统一收件，平台以本人身份回复

1. 群聊插件收件需给目标 Bot 启用一个已登录且支持 `inbound` 的插件，并在插件侧允许接收所需群聊；平台模式的原生群聊/私聊不依赖此插件。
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
    "readOnlyTools": true,
    "customPrompt": "回答简洁；不确定时明确说明，不替本人作承诺。"
  }
}
```

开启时必须显式选择 `targetBotAppId`。只有该 Bot 能以本人身份回复；其它 Bot 上遗留的 `substituteMode.replyAsOwner` 自动失效并记录日志，其「以 Bot 自身身份代答」仍可继续使用。已冻结但尚未投递的非目标 owner 回合会明确失败，不会换成 Bot 身份，也不会改投到新目标。

### 从旧配置迁移

如果某些 Bot 仍开启旧的 `replyAsOwner`，全局卡片与对应 Bot 页面会显示迁移提示。点击「一键迁移到全局个人替身」后：

1. 先写入全局唯一目标，立即建立跨 Bot 互斥；
2. 显式复制所选 Bot 的代答目标、回复方式、签名与人员过滤等保留规则；
3. 再逐个清除旧 Bot 的 `replyAsOwner`，保留其它 per-bot 字段。

清理或在线重载失败会列出对应 Bot；可直接重试。即使发生部分失败，全局互斥仍然有效。已启用全局配置时，迁移入口不会静默切换到另一个目标。

## 访客工具权限

目标 Bot 的「Bot 配置 → 权限与安全 → 访客工具权限」提供三档：**关闭（不限制）**、**按需审批**与**只读工具**，普通 Bot 和 AI 分身共用，完整说明见[访客工具权限](./guest-tool-policy.md)。AI 分身页只展示目标 Bot 的生效策略、只读支持状态和跳转入口，不另设一套工具权限开关。

- **关闭（不限制）**：已核验的内部访客可使用普通工具权限。将只读改为关闭、启用不受限的分身目标，或把该策略切换到另一个 Bot，都必须显式确认。
- **按需审批**：只读操作直接执行，其余操作先私聊机主审批。外部会话或内外部属性未知时，`gh`、飞书查询、公网网页和已登记的 MCP 工具也需要审批。对外仍以机主身份回复，不会在群里提示正在等待审批。
- **只读工具**：复用既有六类硬只读约束、独立会话冻结准入与 output-delivery-journal 幂等发送。只有具备认证身份的内部 owner 本人可以豁免；显示名、转发、引用和正文不能证明本人身份。**机主在同事单聊中用显式前缀触发的回合不适用这个豁免**：回复对同事可见，因此按访客处理——目标 Bot 选了按需审批时逐项审批，否则（包括“关闭”）强制进入只读车道。支持范围见[本人身份代答与只读工具](./substitute-owner-read-only.md)。

省略 Bot 的 `guestToolPolicy` 时，旧全局 `tieredAccessEnabled: true`、旧版默认私聊分权规则，以及缺省/true 的 `readOnlyTools` 都按只读生效，绝不静默降级为“关闭”。读取旧 `bots.json` 中的 `guestToolPolicy: "tiered"` 也会 fail-closed 归一化为 `readonly`，不会导致启动失败；新 API 写入该旧值会被明确拒绝。旧全局键在下次保存全局配置时移除；Bot 或全局旧分权配置的唯一 owner 约束统一以 `legacyUniqueOwnerRequired` 兼容标记保留，只用于收紧 owner 豁免，不会启用审批流程。显式保存 Bot 策略后，`guestToolPolicy` 成为唯一权威。

`enableDm` 只控制是否接收真人私聊，不改变工具权限。开启私聊会扩大分身受众，即使访客仍为只读，也需要显式确认。外部群、外部联系人或内外部属性未知的回合始终受限：目标 Bot 选了按需审批时逐项审批，否则使用裁剪后的硬只读边界；`allowExternal=false` 时则直接拒绝。

## 场景与回复方式

- `enableGroup`：普通群与话题群，默认 `true`。
- `enableDm` 控制真人私聊，默认 `true`，需要可用的真人私聊收件源。开启后覆盖已核验的本人自聊和内部同事私聊；外部联系人仍由 `allowExternal` 单独控制。Bot 自身的私聊独立处理。
- `activeHours` 可按北京时间限制生效时段，支持主时间段、额外时间段与周末全天；关闭或省略时段限制时全天生效。
- 话题群与已有活跃会话的话题续聊始终开启。
- `replyMode` 可选 `thread` 或 `quote`，默认 `quote`。修改 `replyMode` 或 `dmReplyMode` 只影响之后的提问，正在生成的回答仍按提问时的形式发出。
- `dmReplyMode` 单独控制私聊，可选直接发送（`plain`）、引用原消息（`quote`）或发起话题（`thread`）。省略时保留旧行为。已有真实话题沿用话题根，普通引用不会据此升级为话题。
- `ownerDmStreamingCard`：目标 Bot 不在源会话（无 Bot 群聊、通用 bridge）或源会话为私聊时，是否向「目标 Bot ↔ 机主私聊」推送实时流式进度卡，默认 `true`。目标 Bot 已在群内的新回合，实时进度卡优先发在群内并遵循普通群聊流式卡开关，不受此机主私聊开关控制。Dashboard 只显示这一个正向开关；旧配置 `disableControlCard: true` 同样表示关闭。关闭新开关会同时停用旧静态控制卡，不会再退回旧卡片。
- `disableControlCard`：旧版负向兼容字段。读取时与 `ownerDmStreamingCard: false` 等效；在 Dashboard 切换新开关会同步更新这两个字段，不会出现两个互相冲突的开关。

## 有 Bot 群实时接收与无 Bot 群增量轮询

平台发送通道下，启用全局分身与群聊、且未显式固定 `inboundTransport: "plugin"` 时，原生群聊链路自动生效，不需要再选择一种“群聊模式”：

- 目标 Bot 已在群：由实时 WebSocket 接收。`PersonalSubstituteNativeGroupMembership` 以权威 Bot 群名单和 WebSocket 进退群事件维护成员状态。
- 目标 Bot 不在群：由私有 Bot 使用机主用户态令牌增量读取群消息。Bot 后续入群/退群会切换接收路径，跨入口共用 `PersonalSubstituteMessageDedupLedger`，不会因路径交叠重复回复。**无 Bot 群始终必须带有效触发前缀且前缀后有正文**；`groupRequirePrefix: false`、`trustedSenderOpenIds` 均不能豁免，前缀列表显式留空时直接不触发。由合法带前缀消息开启的话题，其后续追问也必须逐条带有效前缀，裸消息不会开启新会话或续投。无法证明目标 Bot 在群内的插件桥接群聊遵循同一边界；只有 Bot WebSocket 入站可按下方开关免前缀。
- 无 Bot 群里，「群聊必须 @匹配对象」（`requireMention`）同样只约束其他群成员：开启时他们要同时 @匹配对象并带前缀；关闭后，直接发 `/bot 问题` 即可触发。机主本人带前缀就能触发，不用 @ 自己，见下方「触发规则」。所有人都必须带前缀。`inboundTransport: "auto"` 下原生轮询的规则相同。
- 是否原生轮询只看 Bot 在不在群里，与群里有没有普通 Botmux 会话无关：Bot 退群后，即使之前的会话还没关闭，轮询也会接手。分身回答使用独立会话，不会写进原来的普通会话；Bot 被移出群时会关闭普通会话，分身会话保留。Bot 进群后改由 Bot 接收，它断线期间漏掉的消息也由 Bot 补收，即使分身会话还开着：@Bot 的消息最多补 24 小时，问分身的消息和轮询一样只补 30 分钟内的。轮询已经接手回答的消息不会重复回答。
- 轮询只回答 30 分钟内的消息。daemon 重启或短暂断网期间漏掉的提问会补答；更早的消息算历史，不再回答，首次读到某个群时也一样。已经开始处理、被重启打断的消息不受这个时限影响。某条提问持续处理失败时，约 5 分钟后跳过它，继续回答同一会话里后面的提问；本机时钟比实际快 30 分钟以上时，所有提问都会被当成过期。
- 在旧的顶层消息下新开话题、或继续一个沉寂的话题，也能触发。飞书的群消息列表不返回话题回复，因此轮询会定期回看最近 50 条顶层消息，找出有新回复的话题：群排名上升时很快回看，排在最前的群约每 30 秒一次，其余群的间隔更长。回看请求平均每秒不超过 1 次，群和旧话题很多时，找到一条回复可能要几分钟，极端情况下二十多分钟。话题里早于回看起点的历史消息不会补处理；起点会落盘，重启、或群因数量上限被移出后再回来都不丢；话题的根消息不在最近 50 条顶层消息里时，这种回看发现不了它。已经纳入调度、但尚未完成探测的话题不会因根消息滚出而立即丢弃，而是继续保留一个 30 分钟补答窗口；未完成的续页链独立保留，失败重试仍受原有上限约束。长话题已有续页链时，重启后也会保持快节奏续读，避免新回复在逐页恢复期间过期。
- 下方「私有 Bot 群聊读取权限」的一键增量授权共请求 4 项零审批权限：`im:chat:read`、`im:message.p2p_msg:get_as_user`、`im:message.group_msg:get_as_user`、`im:message.reactions:write_only`，**不申请** `im:message.send_as_user`；最终回复仍复用中心平台的本人发送授权。缺少读取授权时不启动相应轮询，缺少发送授权时投递 fail-closed。
- 「自动跟随主人进新群」已收进「高级选项」。它只增加 Bot 实时接收的覆盖范围，不是无 Bot 群轮询的前置条件。

### 收不到消息或没能回答时的通知

目标 Bot 会私聊它的主人：

- **收不到消息**：无 Bot 群、原生私聊、插件三种来源分别计算，连续 5 分钟读不到，或 10 分钟完全没有进展，就发一次通知并说明原因，例如授权失效、凭证续期失败、代发不可用、插件掉线、插件登录了别人的账号。恢复并稳定 5 分钟后再通知一次。短暂中断不通知，故障期间重启 daemon 也不重复通知；同一次故障里原因变了并持续 5 分钟，会再通知一次新的原因。故障期间连通知也发不出去时，恢复后补发一条，说明中断了多久。单个会话读不到只影响它自己；该来源的会话全都读不到，才算中断。
- **没能回答**：一条提问反复处理失败后会被跳过，避免挡住后面的提问：无 Bot 群和私聊约 5 分钟，插件约 1 分钟（插件的所有会话共用一个队列）。CLI 启动时报错或主机内存不足，也按这个时限重试。工作目录不存在时不重试，立即放弃；CLI 接下提问后才退出、反复崩溃、卡死或报错，崩溃重启后没有接着答，一直等不到并发名额，或排队期间分身被关掉、提问人被屏蔽、外部提问或当前活跃时段被关闭，也立即放弃，不自动重发，以免回答两次；放弃后的恢复日志即使删除失败，也不会把这些提问重新交给 CLI。源会话里没有 Bot，不会在那里发提示，CLI 要人处理的提示（例如需要登录、看着像卡死）也改为私聊主人；修好后，下一条提问会重新启动 CLI。通知里写明条数，以及最近一条所在的会话和原因。两次通知至少间隔 5 分钟，期间跳过的提问合并到下一次，通知没发出去或 daemon 重启也不会丢。只是处理得太慢的提问，跳过后仍可能得到回答。处理持续失败超过 30 分钟时，同一会话里排在后面、已过补答时限的提问也不再回答，这部分不单独通知。

凭证被拒绝或续期失败后会自动重试，间隔从 5 秒逐渐拉长到 5 分钟，不需要重新授权才能恢复；如果授权确实已被撤销，仍需重新授权。插件收件不保存读取位置，daemon 重启期间插件收到的消息不会补答。

以下真实浏览器截图使用虚构 Bot、身份与权限数据，展示精简主面板、平台不支持 `send_as_user` 时的配置期回落入口，以及单 Bot「群内代答」的亮/暗色布局：

| 场景 | 浅色 | 深色 |
| --- | --- | --- |
| AI 分身主面板（四段紧凑布局） | ![AI 分身主面板（浅色）](./screenshots/ai-twin-main-light.png) | ![AI 分身主面板（深色）](./screenshots/ai-twin-main-dark.png) |
| 空前缀时的群聊规则提示 | ![空前缀群聊规则（浅色）](./assets/personal-substitute-group-prefix/empty-prefixes-light.png) | ![空前缀群聊规则（深色）](./assets/personal-substitute-group-prefix/empty-prefixes-dark.png) |
| 高级设置（代答对象、人员过滤、回复方式与提示词） | ![高级设置（浅色）](./screenshots/ai-twin-advanced-light.png) | ![高级设置（深色）](./screenshots/ai-twin-advanced-dark.png) |
| 不支持 send_as_user 时的群内代答引导 | ![群内代答回落引导（浅色）](./assets/ai-twin-config-ia/ai-twin-send-unsupported-light.png) | ![群内代答回落引导（深色）](./assets/ai-twin-config-ia/ai-twin-send-unsupported-dark.png) |
| 单 Bot 群内代答与旧配置迁移提示 | ![单 Bot 群内代答（浅色）](./assets/ai-twin-config-ia/bot-group-auto-reply-light.png) | ![单 Bot 群内代答（深色）](./assets/ai-twin-config-ia/bot-group-auto-reply-dark.png) |

390px 窄屏下各段自然堆叠为单列，高级弹窗在内部滚动：

| 主页面 | 高级设置 |
| --- | --- |
| ![AI 分身主面板（390px）](./screenshots/ai-twin-main-mobile-light.png) | ![高级设置（390px）](./screenshots/ai-twin-advanced-mobile-light.png) |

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
    "nativeP2pReactionEmoji": "Get",
    "nativeP2pDoneReactionEmoji": "DONE"
  }
}
```

轮询与投递语义：

- 会话发现使用 `GET /open-apis/im/v1/chats`（用户态、`types=p2p`、活跃时间倒序），消息增量使用 `GET /open-apis/im/v1/messages`（`container_id_type=chat`、创建时间升序）。只接受明确标记为 `chat_mode=p2p` 且可确认内外部属性的会话；群聊绝不进入该链路。
- 首次获授权轮询时记录机主的起始水位，之后才发现的会话也从这个水位或更近的归档水位起算。daemon 重启沿用游标，但只补答 30 分钟内的消息，更早的不再回答；已经开始处理、被重启打断的消息不受这个时限影响。关闭后重新启用则从新水位开始。启用、显式关闭 `enableDm`、切换 Bot 或机主时，服务端递增 `nativeP2pEpoch`，浏览器不能回退它。读取配置失败只暂停轮询，同一代的退避仍然有效。权限为 `0600` 的 JSON 文件保存标识、会话元数据、时间戳和分页状态，不保存消息正文或访问令牌。
- 消息进入 daemon 前先标为 pending。原生回合接单时，Session、FIFO 或 opening 的写入与 `native_p2p_admissions` 在同一 SQLite 事务中提交。已有 worker 的输入先冻结并写入 `queuedActivationTail`，再串行发给 worker。即使 worker 在 IPC 或提交回执前退出，已有 FIFO 也能恢复已接单的输入。
- 轮询器把已确定的处理结果（包括策略拒绝）写入 SQLite 的 `native_p2p_settlements`，然后更新 JSON 游标。恢复时若发现接单或结算记录，只补游标。两者均不存在才可重投，查询失败时停止处理。重启后旧投递才完成时，保留结算记录，旧轮次不会把消息 ID 或续页标记写入新游标。
- 当前只执行 `text` / `post` 文本回合；图片、文件、媒体及含这些附件的消息显式结算为不支持，不构造空 prompt。附件仍会经过回声抑制与发送人门禁观察。原生链路只让出同一范围内、符合触发条件的 Bot WebSocket 私聊候选，避免同一轮执行两次；未命中个人前缀的直接 Bot 私聊仍走原普通路由。原生私聊只响应带有效前缀的请求。轮询器用飞书的 `p2p_target_type`、`p2p_target_id` 和 `external` 核对内部用户身份。自聊要求对端、发送人和机主一致；同事对方发言要求发送人就是对端。机主在内部同事单聊中的普通发言仍只观察，只有发送人 `open_id` 已核验为本机唯一机主、对端为不同的内部真人、没有转发/前导提及/附件，且命中非空私聊触发前缀时才执行；该路径不受 `dmRequirePrefix=false`、受信发送人豁免或「访客工具不限制」影响，始终使用独立只读会话车道。清空前缀即关闭此入口；外部会话、机器人、缺少对端证明以及已签名/已知机主回声全部拒绝。
- 原生私聊引用上下文由机主用户态读取：带 `parent_id` 或 `root_id` 的消息先经过轻量候选预筛，外部、普通无前缀发言、转发、附件及已知回声不会消耗详情查询，但仍走原有投递、准入与 presence 观察。候选消息优先从当前消息页取同会话的 `text` / `post` 正文摘要，页内未命中时最多做一次精确消息查询；每轮所有单聊与话题共享有限的详情预算，预算耗尽只省略摘要，不延迟或丢弃原始问题。只有返回的消息 ID 与 `chat_id` 都和源消息完全匹配才会附上摘要；跨会话、撤回、不支持的类型或资源局部读取失败均静默省略。话题路由 ID 归一化不会覆盖原始可见引用 ID。全局限流、撤权、网络错误或 provider 5xx 都会让当前消息先无摘要完成持久接单/结算，再停止当前读取并进入既有退避，该 chat/thread 的后续消息不再继续发起详情请求；限流与撤权仍按原规则结束整轮。daemon 把摘要作为不可信引用上下文直接交给模型，不再提示模型用 Bot token 执行 `botmux quoted`，因此 Bot 不在真人单聊中不会产生 230002 噪音查询。
- 原生私聊优先使用 `dmReplyMode`。选 `thread` 时，首条回复在触发消息下开话题，后续追问按同一根消息续聊。不同话题和私聊主线各自隔离。选 `quote` 或 `plain` 时，顶层消息分别用引用或直接回复，按私聊续聊。旧配置未设置该项时，群聊 `replyMode=thread` 对应直接回复，其余对应引用回复。普通引用不会被当成已有话题。
- 已有话题中的请求始终回到原根，包括回复话题里某条具体消息的提问。收件、排队复核和发送共用同一套判断，根消息缺失或与话题不符时停止代答。原有只读限制和非受限策略仍然生效。
- 发送成功的回执和私聊列表里的话题根都可登记话题。回执缺少话题 ID 时，最多补查一次根消息。每位机主保留至多 64 个活跃话题，闲置 7 天后过期。常规私聊读取结束后，每轮轮转至多 4 个话题，每个只看最新 50 条回复，按话题位置排序，并用消息 ID 和持久记录去重。两次轮询之间超过 50 条的突发回复可能漏读。
- 在较早的私聊消息下新开话题、或继续一个已过期或被淘汰的话题，也能触发：轮询会定期回看每个单聊最近 50 条顶层消息，找出有新回复的话题，规则和限速与无 Bot 群相同。话题的根消息不在最近 50 条里时发现不了。分身在某个话题里第一次被提问时，会同时拿到话题根消息的正文（仅限文本，按上面的引用规则读取），后续追问不再重复附带。
- 私聊主线的消息分页会保存续页标记并固定原始 `start_time`。标记失效时只重置续页进度，保留 pending 和已结算的消息 ID。查询末尾的重叠秒按消息 ID 去重，跨入口复用 `PersonalSubstituteMessageDedupLedger`。每位机主通常保留 200 个 JSON 游标，未完成的工作和当前活跃窗口可临时超出上限。淘汰前先在 SQLite 归档会话水位和剩余的结算 ID。
- 每轮从活跃度最高的会话首页开始，符合条件的单聊不足 20 个时最多补一页。每轮串行读取最多 20 个单聊，每个单聊最多两页消息。仍在候选中的会话等到实际尝试读取才离开等候队列。单个会话退避时不占名额。恢复中断任务时，若遇到全局限流，或同一轮里第二个会话的网络请求重试耗尽，本轮立即结束；只有一个会话这样失败时，仅该会话退避。下次有可读的普通活跃会话时先读一个。同一份配置暂时读不到时，保留未读次序和这次优先机会。
- 正常轮询间隔默认为 1–15 秒，空闲时逐渐拉长。限流、服务端错误和网络故障使用带抖动的指数退避，默认上限 60 秒。普通单聊请求失败或入站失败只影响该会话。全局限流、撤权、配置异常和停止会中止本轮，关闭时取消定时器和在途请求。
- 缺少私有 Bot 的读取/表情权限时不解析 token、不请求 OpenAPI；平台模式缺少中心平台 `send_as_user` 授权时，最终发送同样 fail-closed。供应商明确拒绝或撤权后暂停供应商轮询，按 5 秒到 5 分钟的退避间隔重试，本机授权更新后立即恢复；只被拒绝读取某个会话时，仅该会话退避。不会静默形成重试风暴，也不会退化为 Bot 或其他用户身份。
- 复用只读策略与独立会话 lane。中心平台或私有 Bot 代发前都会按目标私有 Bot 的 `larkAppId`、会话、正文指纹与机主身份登记回声证据；证据无法持久化时，原生回合在任何 payload 类型下都于 provider POST 前失败，绝不带着回声回环风险继续发送。轮询器读回时在触发前拦截。
- 目标 Bot 已在群内的 Bot-WS 群聊 AI 分身回合，优先在源群发送目标 Bot 的实时流式进度卡，遵循普通群聊的流式卡配置、更新与终态收口语义；不再向机主私聊另发一张重复进度卡，也不发送旧静态替身控制卡。群内最终答复仍按 AI 分身配置的 `send_as_user` 或 Bot 回复路径正常送达。升级前已实际发往机主私聊且未撤回的在途卡除外：精确 publication 证明会继续保留其 owner-DM 渲染、回调与迟到结算，不会被当前群回合 repaint。
- 目标 Bot 不在源会话（无 Bot 群聊 nativeGroup、通用 bridge）或源会话为私聊（nativeP2p、私聊 bridge、Bot-WS 私聊）时，源会话仍不发送 Bot 流式进度卡或旧静态替身控制卡。`ownerDmStreamingCard` 默认开启时，由目标 Bot 通过 `sendUserMessage` 向已解析的唯一机主 `openId` 私聊发送一张实时流式卡，后续沿用 `updateMessage` PATCH。机主身份缺失、不是目标应用有效 `openId` 或不唯一时 fail-closed，绝不降级发往对方私聊、同事群或任何源会话。卡片标明「私聊 · 对方」或「群聊 · 群名（提问人）」与截断后的首行提问，复用实时工具/输出、状态、耗时和用量展示；停止、关闭、折叠等回调按 `sessionId + messageId + nonce` 精确路由，并再次校验操作人就是本轮机主。「🖥️ 终端」主按钮与普通群聊卡一致为一次点击直达的 URL 按钮：平台 SSO 入口可用且 frozen owner union 可校验时，直接挂无令牌 SSO 深链（`/s/<sessionId>?twinTurn=<turnId>`），proxy 会拒绝其他身份的转发访问；live 卡只有在 live worker/端口已就绪时才显示该入口，冻结/结算卡则需会话级 proxy/persisted webPort 证明存在可恢复路由。平台入口不可用、身份不可校验或无可用路由时不渲染终端入口，任何 read/write capability URL 都不进入机主卡。「更多操作」仅在 SSO 可签发时保留「获取操作链接」回调，历史旧按钮仍按相同 owner/nonce 门控兼容。compact、restart、model 和自定义命令不进入机主卡控件白名单。最终代答成功或失败后分别更新「已以本人身份回复」或「代发失败：简明原因」，终态与实际 DM 发布证明绑定，支持有界重试、pending 保留、ACK 清理和启动恢复。每轮保留实际 DM publication 证明；新轮在途不会丢弃旧轮迟到结果，恢复时按所有未 ACK 回执逐卡结算，替换终态先落盘再切换结算 attempt，recall 或终态 PATCH 确认撤回/过期时释放回执。既有分权审批流继续使用独立的机主审批卡与授权状态机，不重复加发普通流式卡。发卡/PATCH 异常只记录日志并降级，不阻断正文，也不向源会话补发卡片。
- `nativeP2pReactionReceipts !== false` 时，个人分身全入口（原生私聊/群聊、纯收件插件入站及 Bot WebSocket）统一由本机 daemon 通过私有 Bot 的本人 `user_access_token`（需授权 `im:message.reactions:write_only` 或 `im:message`，仅要求机主本人在会话内、不要求私有 Bot 在群内）贴 `nativeP2pReactionEmoji`（默认 `Get`），并在最终答复确认送达后撤回处理中表情、贴 `nativeP2pDoneReactionEmoji`（默认 `DONE`，显式设为空串 `""` 关闭完成表情；若处理中与完成表情相同且已贴出则直接保留不重复删贴）。失败、超时、取消、空回复、被拦截或 Worker 异常退出仅按精确 `reaction_id` 撤回处理中表情，绝不贴完成表情，也不退化为 Bot 身份；未授权或失败只记录调试日志，绝不阻断正文。最终答复默认按 Markdown 富文本 `post` 以本人身份引用回复，平台模式由 `owner-platform-send.ts` 发送，插件原生模式由 `owner-bot-user-send.ts` 发送。标题、表格与中文标点邻接的加粗先转换为飞书可渲染形式，配置签名时末尾附独立引用块；裸 `<at>` 文本会被中和。超出 post 限制时复用既有 text 降级，并登记与实际请求体一致的持久回声证据，不会转成当前原生链路不支持的 `reply.md` 附件。

以下实测图使用完全虚构的 Bot、身份和授权数据，分别展示浅色/深色、桌面/窄屏与权限就绪/待授权状态：

| 浅色 | 深色 |
| --- | --- |
| ![原生私聊已授权（浅色）](./images/personal-substitute-native-p2p-ready-light.png) | ![原生私聊已授权（深色）](./images/personal-substitute-native-p2p-ready-dark.png) |
| ![原生私聊待授权（窄屏浅色）](./images/personal-substitute-native-p2p-unauthorized-light.png) | ![原生私聊待授权（窄屏深色）](./images/personal-substitute-native-p2p-unauthorized-dark.png) |

## 回复格式与状态表情

平台以本人身份回复时，以下设置适用于原生收件和已核验的插件提问，包括按策略允许的免前缀请求。本人自聊直接回答，发送前会清理多余的代答前缀和裸提及标签，按配置统一署名。

默认回复格式在浅色与深色主题下的实际渲染：

| 浅色 | 深色 |
| --- | --- |
| ![默认 Markdown 富文本（浅色）](./images/personal-substitute-reply-format-default-light.png) | ![默认 Markdown 富文本（深色）](./images/personal-substitute-reply-format-default-dark.png) |

- `replyFormat` 省略时默认使用 Markdown 富文本 `post`；显式选择 `legacy` 仍沿用原有字面正文格式，也可选静态卡片 `card`。`post` 支持加粗、斜体、删除线、行内/围栏代码、列表、引用、链接和分隔线；标题与表格先转成紧凑可读形式。带显式或已解析内联 `@` 时，仅对应行使用受控 `at` / `text` / `a` 节点，其它段落继续使用独立 Markdown 段，绝不把 `md` 与这些节点混在同一段。卡片先展示结论，将可识别的明细段落默认收起。窄表格原生展示，宽表格按行列出字段。发包前检查完整请求的 30,000 字节、200 个元素和 4 个原生表格的上限，必要时依次尝试富文本和纯文本。这种换格式只在发包前进行，发包后的重试始终发送同一份内容。
- 个人分身状态表情统一由 BotMux 通过私有 Bot 的本人 `user_access_token` 维护，不再依赖收件插件声明 `react` 能力（纯 `["status", "inbound"]` 收件插件也可正常生效）。受理时贴 `nativeP2pReactionEmoji`（默认 `Get`），仅凭本轮收到的精确表情 ID 撤回它；终稿确认送达后贴 `nativeP2pDoneReactionEmoji`（默认 `DONE`，显式 `""` 关闭），失败或取消都不会标记完成。

## 触发规则

群聊里，其他成员默认要「明确 @本人 + 触发前缀」。例如：

```text
@本人 /ai 这个问题怎么回答？
```

交给模型的正文为 `这个问题怎么回答？`，不包含 `/ai`。前缀按完整首 token 匹配，`/ai` 不会匹配 `/aix` 或 `/ai-pause`。剥离只发生在模型输入车道；`/ai /stop` 不会变成管理命令。

**机主本人不用 @ 自己**：在允许的普通群和话题群里直接发 `/ai 问题` 就会触发，@ 自己也可以，不受 `requireMention` 影响。Bot WebSocket、无 Bot 群轮询、插件和 `auto` 收件的规则相同。以下情况不适用：

- 没有触发前缀，或前缀后没有正文。关闭 `groupRequirePrefix`、把机主加进 `trustedSenderOpenIds` 都不能代替前缀。
- 消息开头 @ 了别人：这是在对那个人说话，后面又 @ 了自己也一样。@ 所有人时看它后面 @ 的是谁，没有再 @ 自己就不触发。
- 只 @ 了目标 Bot，没有 @ 自己：这是在问 Bot。例外是 Bot WebSocket 收件且关闭了 `requireMention`：带前缀的仍由分身回答，和其他成员一样。
- 转发来的消息。
- 无法确认是机主本人：发送人的 `open_id`、`user_id`、`union_id` 有一项与匹配对象不一致，匹配对象没有 `open_id`，或不是唯一一个人。
- 机主被设为永不回答：在 `ignoredSenderOpenIds` 里，或开启了 `ignoreMentionsBetweenTargets`。

生效时段、外部群、本群开关等其他限制照常生效；被它们拦下的提问不会改由 Bot 回答。

Bot 长连接断线期间的提问，由插件收件（含 `auto`）时都不由 Bot 补收；`transport: "plugin"` 下，只有机主没 @ 自己的提问不补收。插件可能已经答过，补收会重复回答。

插件收件并由平台回复时，Bot WebSocket 会为插件提问让路，显式 @Bot 仍按 Bot 消息处理。开放所有内部群时，其他成员默认须在开头真实 @本人并带完整前缀。**无 Bot 群与插件桥接群聊始终需要有效前缀**；免前缀群聊只适用于目标 Bot 已在群内的 Bot WebSocket 入站，仍须满足 `requireMention` 等条件。旧插件仅匹配共有前缀，按场景独立改词和私聊免前缀收件需要支持[新策略字段](plugin-im-user-bridge.md)的插件。

平台代发在发出请求前按来源消息和投递阶段记账。重放成功投递时复用已存回执。平台代发和私有 Bot 代发遇到超时、断连、限流、服务端错误或进程中断时，会在飞书的去重时限内用同一个请求 ID 和同一份内容有限次重试，不会发出第二条消息。每次重试前都重新检查功能开关、机主、授权和黑名单，任一项不再满足就停止发送。插件通道不支持这种重试。重试用尽、超过去重时限或飞书明确拒绝时停止发送，也不更换通道。无 Bot 群聊和原生私聊的失败显示在机主私聊的进度卡上；没有进度卡，或者卡片已撤回、更新不成功时，目标 Bot 私聊机主一条说明。目标 Bot 所在的群里，失败说明发到群里；提问人没有该 Bot 的对话权限时，改为私聊机主。重启后会继续发送还在去重时限内的答案，提问人已被拉黑的除外；超过时限的答案不再发出，24 小时内的私聊告知机主，短时间内有多条时只发一条说明，更早的直接结束，不打扰任何人。结果不明时请先核对原会话再决定是否补发。可选的用户状态表情由私有 Bot 以本人令牌维护，只撤回本轮持有精确回执 ID 的处理中表情，确认终稿送达后才按配置标记完成表情（默认 `DONE`，显式 `""` 关闭）。

- `requireMention`：其他群成员是否必须 @本人，默认 `true`。设为 `false` 后可由前缀单独触发。机主本人不受此项约束。只用插件收件（`inboundTransport: "plugin"`）且未强制群聊前缀时，此项固定为开启。
- `triggerPrefixes` 默认使用 `['/ai', '!ai']`，支持逗号或空格分隔，不得与内置命令或 `/substitute` 冲突。显式保存 `[]` 会停用对应场景的可选强制前缀开关；无 Bot 群和插件桥接群聊则直接不触发。省略时保留默认前缀。
- `groupTriggerPrefixes` / `dmTriggerPrefixes`：分别覆盖群聊与私聊的独立前缀列表；显式 `[]` 只放宽允许免前缀的场景，不会放开无 Bot 群或插件桥接群聊。未填写拆分字段的旧配置逐场景回退到 `triggerPrefixes`，行为不变。
- `groupRequirePrefix`：Bot 所在群是否必须有前缀，默认 `true`。关闭后，Bot WebSocket 群聊可在满足 `requireMention` 等条件时免前缀；无 Bot 群与无法证明 Bot 在群内的插件桥接群聊不受此开关影响，始终要求有效前缀。
- `dmRequirePrefix` 默认开启。原生私聊始终需要有效前缀，清空列表也不会取消此要求。插件收件、平台回复时，清空私聊前缀或关闭强制开关，允许内部同事在提供匹配的 `p2pPeer` 身份证明后直接提问。本人发给同事的普通消息不能据此触发。自聊还要求插件已绑定自聊 ID、允许本人提问，两端使用相同的固定单行签名。普通笔记也可能触发，斜杠开头的自聊文本和签名回显不会触发。
- 插件免前缀提问仅限内部私聊，须关闭 `allowExternal`；插件群聊一律要求有效前缀。缺少同步策略、身份不符、转发或带附件的消息均不受理。发送人与访客只读规则仍生效。
- `trustedSenderOpenIds` 只允许 Bot WebSocket 路径放宽普通前缀限制，仍受提及要求、权限、只读和外部会话限制。无 Bot 群、插件桥接群聊及原生私聊均不能用它绕过强制前缀。
- `ignoredSenderOpenIds`：始终忽略这些发送者。
- `ignoreMentionsBetweenTargets`：抑制配置对象之间的互触发。

## 自定义提示词、签名与只读安全

- `customPrompt`：仅在个人替身触发回合注入，用于人设、语气、回答原则与拒答边界；最多 4000 字符。换行和 Tab 可用于排版，其它控制字符会被拒绝。Dashboard「自定义中心」的「个人替身触发回合」场景使用同一生产 prompt builder 预览已保存内容。
- `personalSubstitute.ownerSendSignature` 决定全局个人分身的代答签名。未配置该字段时，使用内置签名「本条消息由AI回答」。在 Dashboard 清空并保存（或显式设置为 `""`）后，代答不附加签名。填写自定义签名后，代答使用该签名。全局个人分身不会继承 `steward.ownerSendSignature`。
  - 使用插件收件、平台回复且允许免前缀私聊时，需要保留不含变量的固定单行签名，以便识别自聊中的代答。
  - 签名模板按回合冻结，变量按该回合回复快照渲染；正文末尾已有相同签名时不会重复追加。带本人代答署名的桥接消息不会再次触发自替身，也不会被记作本人主动发言；成功投递的桥接消息 ID 还会作为有界持久证据记录，因此后续修改签名也不会让旧答案重新触发。若独立证据写入失败，当前进程会先保留内存围栏，恢复时还会只读复用 output-delivery-journal 中已投递回执，不重发消息。
- `guestToolPolicy`：目标 Bot 支持 `off | guarded | readonly` 三档，见[访客工具权限](./guest-tool-policy.md)。`readonly` 复用既有六类硬只读约束、owner 豁免、独立会话冻结准入与 output-delivery-journal 幂等发送。只读能力支持范围见 [本人身份代答与只读工具](./substitute-owner-read-only.md)。普通历史会话不会被回溯降格为个人替身会话；旧 `personalSubstitute.readOnlyTools` 与旧分权标记仅在 Bot 字段缺失时提供 fail-closed 兼容兜底。

## 外部会话

- `allowExternal=false`（默认）：外部群、外部联系人或无法确认 `external === false` 的会话直接静默，不触发个人替身。
- `allowExternal=true` 允许外部会话，并强制限制工具：目标 Bot 选了按需审批时逐项审批，否则使用裁剪后的只读工具。即使 Bot 选择“关闭”，外部会话或状态未知的 AI 分身回合仍硬只读；owner 身份也不能豁免这一边界。

## 兼容与配置热生效

- 全局 `personalSubstitute.enabled !== true` 时，旧 per-bot `substituteMode.replyAsOwner` 保持原行为，便于尚未迁移的安装。
- 全局开启且目标有效时，目标 Bot 使用全局规则；其它 Bot 只失去本人身份投递能力，Bot 自身身份代答不受影响。
- 配置通过现有 global-config 快照与 BotRegistry 热重载生效。回合已经冻结的 owner 身份若不再满足全局目标，会 fail-closed，不会悄悄换身份。
- 历史 `nativeP2pEnabled`、拆分前缀与表情回执字段均可平滑读取和保存。平台模式仅以 `enabled` 与 `enableDm` 自动判断原生收件，历史 `nativeP2pEnabled: false` 不再要求用户寻找第二个开关；插件模式仍用该字段显式切换，省略时保持插件桥接。原生回合分别冻结「原生私聊来源」与最终出站通道，配置或群聊通道变化不会让旧回合改换身份或目的会话。
- 读取旧 `config.json` 时，`dutyMode`、`ownerPresencePauseMinutes`、`explicitPrefixBypassesPresencePause`、`pauseCommand`、`resumeCommand`、`keywords`、`progressReminderSec`、`chatScope`、`chats`、`excludedChats` 与 `alwaysOnChats` 会被静默忽略，不影响启动；后续保存不再写回这些字段。

## 与目标 Bot 共用飞书公开上下文（可选）

在 Dashboard 的目标 Bot 配置中，找到「群内代答（以 Bot 身份）」，切换「与 AI 分身共享群聊和话题上下文」后保存。默认关闭，无需打开 Bot 身份代答。仅飞书内部群、平台代答和 Codex App 生效，已有群上下文策略优先。

仅当目标 Bot 的 `codexAppPublicConversation` 为布尔值 `true` 时启用。旧实验变量 `BOTMUX_PUBLIC_CONVERSATION` 属于保留前缀，不作为授权依据。

- 新提问附带此前最多 20 条群主时间线消息。话题内优先保留直接引用、原始提问和最近 30 条话题消息，群聊背景截到提问之前。长文本会节选。
- 历史图片最多 3 张，单张最多 5 MiB，只用 Bot 权限下载。图片会作为附件进入模型输入。读取失败或超时仍处理当前提问。
- 只取本群公开内容，跳过撤回、限人可见消息和其他话题。两边仍有独立的执行会话、工具权限和身份。不会从另一会话复制内部提示、个人画像或工具轨迹。

![默认关闭](assets/public-conversation-off.png)

![在窄屏深色模式下开启](assets/public-conversation-on.png)
