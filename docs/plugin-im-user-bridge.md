# 插件扩展点：`imUserBridge` 协议规范

`imUserBridge` 通过本机回环 HTTP 接口提供用户身份的 IM 能力。Dashboard 可使用发送插件在「会话历史」中发言。Daemon 可使用独立收件插件接收[个人分身](personal-substitute.md)请求，并通过平台授权以本人身份回复。

botmux 主仓只定义本通用协议，不绑定也不包含任何具体外部客户端实现。未安装或未启用任何 `imUserBridge` 插件时，Dashboard 行为与既有版本完全一致。

---

## 1. 目录约定与清单 Schema

声明 `imUserBridge` 的插件**必须同时声明 `service`**（`package.json` 的 `botmux.service` 与 `dist/service/index.js`），并在 `dist/service/index.js` 中配置**固定 TCP 端口**（`port: <1..65535>`）；未配置固定端口时宿主会拒绝启动该服务（`plugin_im_user_bridge_fixed_port_required:<pluginId>`）。

清单路径：`dist/im-user-bridge/index.json`

```json
{
  "schemaVersion": 1,
  "platforms": ["lark"],
  "capabilities": ["status", "send", "react"],
  "endpoints": {
    "status": "/botmux/im-user-bridge/status",
    "send": "/botmux/im-user-bridge/send",
    "react": "/botmux/im-user-bridge/react"
  }
}
```

### 字段校验规则

| 字段 | 类型 | 必填 | 校验规则 |
| --- | --- | --- | --- |
| `schemaVersion` | `1` | 是 | 固定为数字 `1` |
| `platforms` | `string[]` | 是 | 非空数组，最多 16 项；每项必须匹配 `^[a-z0-9][a-z0-9_-]{0,31}$`（小写、无首尾空白），扫描时按首次出现顺序去重 |
| `capabilities` | `string[]` | 是 | 必须含 `status`，且至少包含 `send`、`inbound` 之一，另可声明 `react` |
| `endpoints.status` | `string` | 是 | 严格 HTTP 路径（见下） |
| `endpoints.send` | `string` | 声明 `send` 时必填 | 严格 HTTP 路径（见下） |
| `endpoints.inboundPoll` | `string` | 声明 `inbound` 时必填 | 严格 HTTP 路径。纯收件桥只声明 `["status","inbound"]`，不会参与发送候选选择。 |
| `endpoints.react` | `string` | 当 `capabilities` 含 `"react"` 时必填 | 严格 HTTP 路径（见下）；即使未声明 `react` 能力，只要出现该字段也必须合法 |

**严格 HTTP 路径规则（`validateStrictPluginHttpPath`）**：
- 必须以 `/` 开头，不能为根路径 `/` 且不能以 `/` 结尾，最长 256 字节；
- 仅允许可见 ASCII（`0x21..0x7e`），禁止控制字符与空白；
- 禁止 `//`、`\`、`?`、`#`、非法百分号编码、编码后的 `/`（`%2f`）或 `\`（`%5c`），以及原始或解码后的 `.` / `..` 路径段。

**配置页入口（可选）**：
- 若插件提供 `dist/dashboard/index.js`（扫描生成 `route: "#/plugins/<pluginId>"`），当插件未就绪/未登录时，Dashboard「会话历史」底部提示条的「前往插件配置」将直达该路由；
- 若插件未提供 Dashboard 页面入口，前端自动回退跳转至 `#/plugins` 插件管理列表页，避免产生 404。

---

## 2. 鉴权与安全边界

`imUserBridge` 与 `cardActions` / `commands` / `webhooks` 采用同构的宿主回调隔离模型：

1. **独立 per-plugin 令牌**：
   - 宿主在 `~/.botmux/plugins/<pluginId>/private/im-user-bridge.token` 生成并维护独立的 32 字节 base64url 随机令牌（目录 `0700`，文件 `0600`，拒绝符号链接）。
   - 该令牌与 `card-actions.token`、`webhooks.token` 完全隔离。
   - 启动插件 service 时，宿主通过环境变量 **`BOTMUX_PLUGIN_IM_USER_BRIDGE_TOKEN`** 注入该令牌，并在 `publicDefinitionEnv` / `urls()` 中显式删除，防止 manifest 伪造或经公开 URL 泄露。
2. **宿主请求头校验**：
   - 宿主每次调用插件 loopback 接口（`http://127.0.0.1:<port><endpoint>`）都会携带：
     - `Authorization: Bearer <BOTMUX_PLUGIN_IM_USER_BRIDGE_TOKEN>`
     - `X-Botmux-Plugin-Id: <pluginId>`
   - 插件**必须**在所有 `imUserBridge` 端点上使用常量时间比较（如 `crypto.timingSafeEqual`）同时校验 `Authorization` 与 `X-Botmux-Plugin-Id`，校验失败返回 `401`。
   - 插件服务应仅监听 `127.0.0.1`（或 `::1`）。
3. **保留回调路径拦截**：
   - `imUserBridge.endpoints.{status,send,react,inboundPoll}` 全部纳入 `collectReservedPluginCallbackEndpoints`（与 `/botmux/*`、`cardActions.endpoint`、`commands.endpoint` 同级）。
   - 禁止在同插件的 `webhooks` 路由中暴露或覆盖这些端点（安装扫描与运行时双层拒绝）。
   - Dashboard 插件服务代理 `/api/plugins/<pluginId>/service/*` 会直接以 `403 plugin_internal_endpoint_forbidden` 拦截对这些端点及其大小写/百分号编码/子路径变体的浏览器访问，浏览器无法绕过宿主网关直调插件发送接口。
4. **防重定向与敏感信息脱敏**：
   - 宿主通过 `loopbackFetch` 直连回环地址（不经 `$http_proxy`），且**严禁跟随 3xx 重定向**（收到 3xx 直接中止并报错）。
   - 插件**严禁**在 `status` 响应或任何错误 `code` / `message` / `detail` / `avatarUrl` 中输出 token、Cookie、Authorization 头或其他凭据；宿主也会在返回前端及落日志前执行二次脱敏。

---

## 3. Loopback HTTP 接口契约

### 3.1 状态探测：`GET <endpoints.status>?platform=<platform>`

请求头：
- `Authorization: Bearer <token>`
- `X-Botmux-Plugin-Id: <pluginId>`
- `Accept: application/json`

**200 JSON 响应**：

```json
{
  "ok": true,
  "platform": "lark",
  "ready": true,
  "authenticated": true,
  "reason": null,
  "user": {
    "id": "u_123456",
    "name": "Alice",
    "avatarUrl": "https://example.com/avatar.png"
  },
  "capabilities": ["status", "send", "react"],
  "detail": "optional short status note"
}
```

字段说明：
- `ok`: 必须为 `true`；
- `platform`: 必须与请求 query 的 `platform` 完全一致（缺省时视为匹配，不一致将被宿主拒收）；
- `ready` / `authenticated`: 布尔值。仅当两者同时为 `true` 且运行时 `capabilities` 含 `"send"` 时，宿主才认为该插件可发送；
- `reason`（可选）: 未就绪时的简短机器/可读原因（如 `"not_logged_in"`），可为 `null`；
- `user`（可选）: 当前登录真人信息；`avatarUrl` 仅接受无凭据参数、无内嵌用户名密码的 `http:`/`https:` URL；
- `capabilities`（可选）: 运行时能力列表，宿主会与清单声明的 `capabilities` 取交集，可用于动态收窄（例如当前账号暂不支持 `react` 或只读降级）。

纯收件插件的清单示例如下。若不提供状态表情，移除 `react` 能力和对应端点即可。

```json
{
  "schemaVersion": 1,
  "platforms": ["lark"],
  "capabilities": ["status", "inbound", "react"],
  "endpoints": {
    "status": "/bridge/status",
    "inboundPoll": "/bridge/poll",
    "react": "/bridge/react"
  }
}
```

插件自行完成用户登录、会话发现和消息来源核验。宿主只选择目标 Bot 已启用、`ready` 和 `authenticated` 均为真的唯一合格收件插件。使用 `transport: "platform"` 和 `inboundTransport: "plugin"` 时只需 `inbound`，发送仍要求平台授权。插件代发则收件插件还须支持 `send`。无合格来源或有多个候选时暂停轮询。官方用户读源尚未实现，`auto` 当前也选择插件。

### 3.2 发送消息：`POST <endpoints.send>`

请求头：
- `Authorization: Bearer <token>`
- `X-Botmux-Plugin-Id: <pluginId>`
- `Content-Type: application/json`
- `Content-Length: <bytes>`
- `Accept: application/json`

**请求体 JSON（由宿主权威构造，不信任前端覆盖目标字段）**：

```json
{
  "platform": "lark",
  "sessionId": "sess_01...",
  "chatId": "oc_...",
  "scope": "thread",
  "rootMessageId": "om_...",
  "rootMessageAnchor": {
    "createTimeMs": 1795980000000,
    "senderName": "TopicStarter",
    "textSnippet": "原始话题首条消息摘录"
  },
  "replyToMessageId": "om_...",
  "replyToAnchor": {
    "createTimeMs": 1795980005000,
    "senderName": "Alice",
    "textSnippet": "被引用消息摘录"
  },
  "text": "要发送的正文内容",
  "mentionBot": {
    "enabled": true,
    "botName": "CoderBot",
    "botOpenId": "ou_...",
    "appId": "cli_..."
  },
  "clientRequestId": "ub_m3x9k2_abcd1234"
}
```

字段说明：
- `scope`: `"thread"`（回复进 `rootMessageId` 所在话题）或 `"chat"`（直接发送到 `chatId` 群/私聊）；
- `rootMessageId` / `rootMessageAnchor`: 仅在 `scope === "thread"` 时提供；`rootMessageAnchor` 为宿主尽力补齐的定位锚点（获取失败或总预算紧张时可能省略，插件应仅将其作为辅助定位信息，权威锚点始终是 `rootMessageId`）；
- `replyToMessageId` / `replyToAnchor`: 可选；若存在 `replyToMessageId`，宿主在调用插件前已通过 `message.get` 做 fail-closed 校验，确保该消息归属当前会话的 `chatId`（且 `scope === "thread"` 时，除目标即 `rootMessageId` 本身外，严格校验目标 `item.thread_id` 与会话根消息解析出的 `omt_` 话题 ID 一致，拒绝仅带 `root_id` 的普通引用气泡与跨话题消息）；
- `mentionBot`: 当 `enabled === true` 时，插件应优先按 `botOpenId`（或兼容 `botName`/`appId`）在消息中原生 `@` 目标 Bot；
- `clientRequestId`: 可选请求幂等键（详见第 5 节）。

**200 JSON 响应**：

```json
{
  "ok": true,
  "platform": "lark",
  "messageId": "om_sent_...",
  "openMessageId": "om_sent_...",
  "senderName": "Alice",
  "sentAt": 1795980010000
}
```

- `ok`: 必须为 `true`；
- `platform`: 必须与请求 `platform` 一致；
- `messageId`: 必填，发送成功后的平台消息 ID；
- `openMessageId` / `senderName` / `sentAt`（毫秒时间戳）：可选。

### 3.3 表情回应（可选）：`POST <endpoints.react>`

仅当 `capabilities` 包含 `"react"` 且声明了 `endpoints.react` 时启用。

**请求体 JSON**：

```json
{
  "platform": "lark",
  "chatId": "oc_...",
  "messageId": "om_...",
  "messageAnchor": {
    "createTimeMs": 1795980005000,
    "senderName": "Alice",
    "textSnippet": "..."
  },
  "emojiType": "THUMBSUP"
}
```

**200 JSON 响应**：

```json
{
  "ok": true
}
```

---

#### 分身原消息的状态表情

插件需在状态响应中同时声明 `capabilities` 含 `react` 和 `features.react: true`。宿主的 `gateway.react` 锁定本轮收件插件，用同一 `turnKey` 关联下列操作。表情请求独立于消息发送，失败不会触发重发。

```json
{
  "platform": "lark", "chatId": "oc_group_1", "messageId": "om_msg_1",
  "action": "add", "emojiType": "OnIt", "turnKey": "turn_example_1"
}
```

插件对同一会话、消息、`turnKey`、动作和表情做幂等处理。新增成功时返回 `{"ok":true,"reactionId":"rx_example_1"}`。仅当本轮确实创建了该表情时才返回其句柄。撤回时宿主携带同一组字段、`action: "remove"` 和本轮的 `reactionId`。插件需核对归属，不得按消息或表情类型批量删除。缺少句柄或结果不明时宿主跳过撤回。

受理后添加 `OnIt`。等待审批、取消和失败时仅清理本轮 `OnIt`。终稿收到平台回执后才添加一次 `DONE`，包括获批后续跑的终稿。进度提醒和审批卡均不算终稿。旧版 Dashboard 的单次添加仍可省略 `action`。

### 3.4 入站长轮询 `POST <endpoints.inboundPoll>`

**策略同步**。支持同步的插件在 `GET <endpoints.status>?platform=lark` 的成功响应里给出 `policy`。只报告范围和数量，避免在状态页暴露会话名单。

```json
{
  "ok": true, "platform": "lark", "ready": true, "authenticated": true,
  "capabilities": ["status", "inbound", "react"], "features": {"react": true},
  "policy": {
    "groupScope": "allowlist", "dmScope": "all_internal_human",
    "hasSelfChat": true, "excludedCount": 0, "triggerPrefixes": ["ask"]
  }
}
```

宿主识别有效的 `policy` 后，在轮询中附上版本化的 `effectivePolicy`。旧插件省略 `policy` 即可继续使用原请求结构。下面是一次初始请求。

```json
{
  "platform": "lark", "sessionId": "personal-substitute:cli_example",
  "since": "now", "waitSec": 20, "limit": 100,
  "effectivePolicy": {
    "version": 1, "groupScope": "allowlist", "dmScope": "all_internal_human",
    "allowChatIds": [], "excludeChatIds": [],
    "triggerPrefixes": ["ask"],
    "groupTriggerPrefixes": ["ask"], "dmTriggerPrefixes": [],
    "groupRequirePrefix": true, "dmRequirePrefix": false
  }
}
```

| 字段 | 插件上报的 `policy` | 宿主下发的 `effectivePolicy` v1 |
| --- | --- | --- |
| `groupScope` | `allowlist`、`all_internal` | 另有 `disabled` |
| `dmScope` | `allowlist`、`owner_self_only`、`all_internal_human` | 另有 `disabled`、`inherit`（仅兼容旧对端；当前宿主下发值见下） |
| 会话限制 | `hasSelfChat`、`excludedCount` | `allowChatIds`（必填数组）、`excludeChatIds`，使用当前应用的会话 ID |
| `triggerPrefixes` | 插件允许的前缀，空列表表示插件不额外限制 | 已启用场景的有效前缀并集，供旧插件取交集 |
| `groupTriggerPrefixes` / `dmTriggerPrefixes` | — | 任一场景配置独立列表时同时下发，未配置的一侧继承共有前缀，显式空列表保持为空 |
| `groupRequirePrefix` / `dmRequirePrefix` | — | 该场景有有效前缀且未关闭强制开关时为 `true` |

v1 保留表中的私聊范围枚举仅用于协议兼容。当前宿主只下发 `all_internal_human` 或 `disabled`，不再从已删除的宿主私聊范围配置生成 `inherit`、`allowlist` 或 `owner_self_only`。插件上报的旧值只描述插件自身可见范围，不会恢复宿主旧语义。群聊与私聊统一由宿主按当前 `chatScope` / `chats` / `excludedChats` 准入；为避免 v1 误收窄私聊，仅在 `enableDm=false` 且群聊使用 `allowlist` 时填充 `allowChatIds`，其余情况传空数组。

旧版插件只使用共有前缀。支持新字段的插件应按场景匹配，保留各自的可见范围和排除项。历史配置中的审批命令不会进入下发的前缀列表。宿主在插件收件、平台代发时，仅为已认证轮询中与当前策略逐字段相符的内部消息授予免前缀资格。群聊必须在开头真实提及本人，同事私聊必须提供对端身份证明，自聊必须已绑定且使用固定单行签名。转发、附件和身份不符一律拒绝。

插件在自身可见范围内取交集，排除项优先。未知版本不得扩大范围。配置变更会中断旧轮询。宿主在准入和发送前仍会核验当前权限，插件上报的状态不能替代消息证据。

`allowExternal: true` 时 v1 无法表达“包含外部群”的范围，宿主省略 `effectivePolicy`，不让插件用 `all_internal` 提前误滤已授权消息；此时仍由宿主在准入与发送边界逐项执行完整策略。

**响应与游标**。首次用 `now` 跳过历史。返回非空、不透明的 `cursor` 和经登录确认的 `self`，无新消息时也要返回游标和空数组。宿主处理完一批后才推进游标。插件应允许从原游标重读，重放时保持事件和消息 ID 稳定。游标只适用于同一收件插件和主人，进程冷启动从 `now` 开始。

```json
{
  "ok": true, "platform": "lark", "cursor": "next_1",
  "self": {"openId": "ou_owner_1"},
  "messages": [{
    "eventId": "event_1", "providerMessageId": "om_msg_1", "openMessageId": "om_msg_1",
    "chatId": "oc_self_1", "providerChatId": "oc_self_1", "openChatId": "oc_self_1",
    "chatType": "p2p", "chatMode": "direct", "isExternal": false,
    "sender": {"senderType": "user", "openId": "ou_owner_1", "isSelf": true},
    "ownerSelfChat": {"chatId": "oc_self_1", "peerOpenId": "ou_owner_1"},
    "p2pPeer": {"chatId": "oc_self_1", "peerOpenId": "ou_owner_1", "isOwnerSelfChat": true, "isExternal": false},
    "text": "ask 查询任务进度", "mentions": [], "hasAttachments": false, "createdAtMs": 1795980005000
  }]
}
```

- `chatType: "group"` 对应 `chatMode: "group"` 或 `"topic"`，`p2p` 对应 `direct`。仅在平台证明确有话题时提供 `threadId` 和 `rootMessageId`，普通引用可携带 `parentMessageId`。转发须标记 `forwarded: true`。保留完整原文供去重、签名和命令分类，交给模型时才截断。
- 自聊必须同时证明发送者和对端都是登录本人。内部同事主动私聊时省略 `ownerSelfChat`，提供 `p2pPeer`，令 `peerOpenId` 等于同事的 `sender.openId`，`isOwnerSelfChat` 和 `sender.isSelf` 均为 `false`。会话各 ID 必须一致。主人发给同事的消息、外部联系人和身份不明的消息均不可冒充同事入站。
- `mentions` 携带真实消息中的 `key`、身份 ID、`name` 和 `isSelf`。仅当平台提及位置紧随前缀时才标记 `afterPrefix: true`，供自聊去掉可选的本人提及。不得仅凭正文里的显示名推断身份。
- 尽可能使用与 Bot WS 一致的 `eventId`、`openMessageId` 和 `openChatId`，保留提供方 ID。宿主在领取消息前按本人发送回执及内容指纹拦截回显，随后按消息别名与事件去重。本人富文本可附原始 `postContent` 供比对。插件也应过滤自动回复，保留本人直接发出的显式请求。普通 @Bot 和 Bot 私聊由 Bot 自身处理。

## 4. 超时、体积限制与端到端预算

| 限制项 | 默认上限 | 说明 |
| --- | --- | --- |
| `status` 探测超时 | `3,000 ms` | 多插件并发探测，单插件超时/异常仅降级该插件，不阻塞整体响应 |
| `send` 宿主网关总 deadline | `18,000 ms` | 严格低于 Dashboard 的 `20,000 ms` 代理超时；校验、anchor 补齐与插件发送共享该预算，剩余预算 ≤ `3,000 ms` 时自动跳过展示性 `rootMessageAnchor` 补齐，总超时或客户端断连后中止下游请求且不再采信迟到响应 |
| `send` 单次 loopback 上限 | `15,000 ms` | 实际取 `min(15_000 ms, 剩余总预算)` |
| `react` 单次 loopback 上限 | `10,000 ms` | 实际取 `min(10_000 ms, 剩余总预算)` |
| Dashboard 入口 JSON 请求体 | `32 KiB` | 超限返回 `413 body_too_large` |
| 宿主 → 插件 JSON 请求体 | `128 KiB` | 超限返回 `413 plugin_im_user_bridge_request_too_large` |
| 常规插件 → 宿主 JSON 响应体 | `64 KiB` | 超限截断并取消流，返回 `plugin_im_user_bridge_response_too_large` |
| 入站轮询 | 每批最多 100 条、响应最多 1 MiB | `waitSec` 最长 60 秒，宿主另留 10 秒传输时间。单条格式错误隔离并计入 `droppedCount` |
| 发送文本 `text` 长度 | `8,000` 字符 | 去除首尾空白后非空、禁止 NUL（`\u0000`） |

---

## 5. 幂等性约定（`clientRequestId`）

网络超时、代理中断或前端重试场景下，同一笔发送请求可能携带相同的 `clientRequestId` 重放。因此**插件侧应当基于 `clientRequestId` 实现幂等**：

- 建议以 `(platform, chatId, clientRequestId)`（或全局唯一的 `clientRequestId`）为键，在内存/本地存储中维护短期幂等表（建议 TTL ≥ 5 分钟）；
- 若同一 `clientRequestId` 已成功发送：直接返回初次发送的 `{ ok: true, platform, messageId, ... }`，不得向 IM 群/话题重复发消息；
- 若同一 `clientRequestId` 仍在执行中：合并等待同一次执行结果，或返回 `409 { ok: false, code: "request_in_progress", message: "..." }`；
- 收到 HTTP 连接中止（`req.on('close')` 且尚未写入响应）时，若尚未调用外部 IM 写接口，应立即取消执行，避免在宿主已返回 `504` 后仍发出消息。

---

## 6. 错误响应格式与错误码约定

### 插件失败响应（4xx / 5xx）

```json
{
  "ok": false,
  "code": "user_session_expired",
  "message": "当前登录态已过期，请前往插件页重新扫码登录"
}
```

- `code`: 仅允许 `^[A-Za-z0-9_.:-]{1,80}$` 且不得包含任何敏感凭据；非法或含敏感串时宿主回退为 `plugin_im_user_bridge_http_status:<status>`；
- `message`: 简明中文或英文错误说明（截断至 256 字符并执行脱敏）。

### 上游状态码映射规则

| 插件返回 HTTP 状态码 | 宿主对 Dashboard 返回状态码 | 说明 |
| --- | --- | --- |
| `401` | **`503`** | 刻意重映射为 `503`（保留脱敏后的 `code`/`message`），防止 Dashboard 前端全局 401 拦截器误判为 Dashboard 自身登录失效 |
| `400` / `403` / `404` / `409` / `422` / `429` | 原样透传 | 客户端参数、权限、冲突或限流错误 |
| `503` / `504` | `503` / `504` | 服务不可用 / 上游超时 |
| 其他 `5xx` 或畸形响应 / 3xx 重定向 | `502` | 网关错误 |

### 常见宿主网关错误码

| HTTP | `code` | 含义 |
| --- | --- | --- |
| `400` | `forbidden_target_override` | 客户端试图传入 `chatId`/`scope`/`rootMessageId`/`appId`/`platform` 等宿主权威字段 |
| `400` | `reply_target_not_in_session` | 客户端传入的 `replyToMessageId` 不属于当前会话（跨群/跨话题/不存在/校验超时） |
| `400` | `empty_text` / `text_too_long` | 文本为空或超过 8,000 字符上限 |
| `403` | `admin_required` / `control_origin_forbidden` / `control_csrf_invalid` | 非管理员、跨站 Origin/Referer 或缺少有效 `X-Botmux-Csrf` |
| `404` | `session_not_found` / `unknown_session` / `bridge_plugin_not_found` | 会话不存在或指定的 `bridgePluginId` 未启用/不支持该平台 |
| `409` | `ambiguous_bridge_plugin` | 多个桥接插件同时就绪且请求未指定 `bridgePluginId`（响应附 `candidates: string[]`） |
| `422` | `no_feishu_transport` / `unsupported_chat` / `missing_root_message` / `bot_not_configured` | `apiOnly`、虚拟会话、`doc:` 会话或缺少有效根消息 |
| `503` | `no_bridge_available` / `bridge_not_ready` / `plugin_service_unavailable` | 无已启用或已就绪的桥接插件 |
| `504` | `plugin_im_user_bridge_timeout` | 端到端 deadline（18s）或插件 loopback 请求超时 |

---

## 7. Dashboard 网关接口速查

- `GET /api/im-user-bridge/status?platform=lark&sessionId=<sid>`（管理员鉴权 + 同源/Referer 校验）
  - 返回 `{ ok: true, available: boolean, bridges: [...], sessionContext?: { supported, platform, scope, chatType?, chatMode?, requireMention, botName?, canSend, reason? } }`。
- `POST /api/sessions/:sessionId/send-as-user`（管理员鉴权 + Origin + `X-Botmux-Csrf` 校验）
  - 仅接受 `{ text, mentionBot?, replyToMessageId?, replyToAnchor?, bridgePluginId?, clientRequestId? }`；
  - 返回 `{ ok: true, pluginId, platform, messageId, openMessageId?, senderName?, sentAt? }`。
