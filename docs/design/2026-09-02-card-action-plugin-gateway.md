# Card Action Plugin Gateway

Botmux 统一持有每个飞书应用的长连接、回调 ACK、传输去重和超时后的卡片更新。插件不建立飞书连接，而是用静态 contribution 声明自己消费的动作，再由 Botmux 把已验证的回调转发到插件的本机服务。

这是一项通用插件能力。Botmux 不理解接入方的表单结构、存储模型、业务幂等或后续任务。

## 插件声明

插件必须同时提供以下三项：

- manifest 中的 `botmux.service`；
- `dist/service/index.js` 服务入口；
- `dist/card-actions/index.json` 静态动作声明。

`card-actions/index.json` 示例：

```json
{
  "schemaVersion": 1,
  "actions": ["example.review.submit"],
  "actionPrefixes": ["example.review."],
  "endpoint": "/botmux/card-actions/v1"
}
```

`actions` 和 `actionPrefixes` 都可省略，但至少需要声明一个非空 selector 数组，或显式开启 `"microFeedback": true`。selector 必须是最长 256 字符的静态安全字符串，同一数组内不能重复，也不能与 Botmux 内置 action、其保留前缀或 `botmux.micro_feedback.` 命名空间重叠。`endpoint` 只能是以 `/` 开头的相对 HTTP path，不能包含 scheme、host、query、hash、反斜杠或 `..` 路径段。

安装时 scanner 会拒绝缺少 service、schema 错误或路径不安全的声明。registry 和 materialized marker 只记录 `actions`、`actionPrefixes`、`microFeedback`（仅 `true`）和 `endpoint`，不记录回调正文或鉴权信息。

### 路由优先级

路由只查看当前 `larkAppId` 的 global + Bot 级有效插件，并在每次回调时重新读取持久化配置。Botmux 内置 action 先于插件路由处理；即使旧版本写入或本机篡改的 registry 含有冲突 selector，也不能覆盖内置 handler。其余插件 action 按以下规则解析：

1. 精确 `actions` 命中优先于所有 prefix；
2. 没有精确命中时，选择最长的 `actionPrefixes`；
3. 同一作用域内有多个插件声明相同精确 action，或者相同且最终命中的 prefix，当前动作 fail closed；
4. 没有插件命中时，调用 Botmux 既有卡片 handler；插件已经认领的非内置动作即使服务不可用，也不会回退到内建 handler。

因此，启用范围不会跨 Bot 泄漏，窄 namespace 可以确定性覆盖宽 namespace，安装顺序不能抢占动作。

## 服务与私有鉴权

声明 card action 的 service definition 必须提供固定的整数 `port`（1–65535）。Botmux 启动服务时会在插件自定义 env 合并完成后覆盖注入：

```text
PORT=<service definition port>
BOTMUX_PLUGIN_CARD_ACTION_ENDPOINT=<declared endpoint>
BOTMUX_PLUGIN_CARD_ACTION_TOKEN=<generated token>
```

插件配置不能覆盖这三个值。服务只应监听 `127.0.0.1`，并对 endpoint 上的每个请求验证 `Authorization: Bearer <token>`。

token 是每插件独立的 32-byte 随机值，保存在：

```text
~/.botmux/plugins/<pluginId>/private/card-actions.token
```

private 目录权限为 `0700`，token 文件为非 symlink 的普通 `0600` 文件。普通 restart 和插件更新复用原 token；卸载插件时 token 随插件 home 删除。token 不进入公共 registry、materialized marker、service report、URL 或日志。

Botmux 始终从校验后的 service state 读取 port，并自行构造字面量 `http://127.0.0.1:<port><endpoint>`。请求使用专门的 `loopbackFetch`，不会受代理环境变量影响；不接受插件提供 host 或完整 URL。

## HTTP 协议 v1

请求为一次、不重试的 JSON POST：

```http
POST /botmux/card-actions/v1
Authorization: Bearer <per-plugin-token>
Content-Type: application/json
```

```json
{
  "schemaVersion": 1,
  "eventId": "evt_xxx",
  "larkAppId": "cli_xxx",
  "operator": {
    "open_id": "ou_xxx",
    "union_id": "on_xxx"
  },
  "context": {
    "open_message_id": "om_xxx"
  },
  "actionName": "example.review.submit",
  "action": {
    "name": "submit",
    "value": {
      "action": "example.review.submit"
    },
    "option": null,
    "formValue": {}
  }
}
```

`actionName` 优先取 `action.value.action`，否则取平台原始 `action.name`。`context`、`action.value` 和 `action.form_value` 按回调原样传递；顶层 `open_message_id` 只在 context 缺少该字段时补入。操作者身份只来自飞书 SDK 验证后的 envelope `operator`，绝不能从 `action.value` 推导用户。`open_id` 是应用级身份，插件必须连同 `larkAppId` 解释。

请求 JSON 上限 256 KiB。插件响应上限 1 MiB，网关内部硬超时为 30 秒。一次卡片回调只发送一次 POST，Botmux 不对可能包含副作用的请求自动重试。

合法响应：

```json
{
  "schemaVersion": 1,
  "ack": {
    "toast": {
      "type": "success",
      "content": "已接收"
    },
    "card": {
      "schema": "2.0",
      "body": {}
    }
  }
}
```

`ack` 可以省略或为空。`toast.type` 仅接受 `success`、`info`、`warning`、`error`；`card` 必须是 JSON object。插件返回的新卡片若继续带 callback，只能使用该插件已经声明的 selector（以及在 `microFeedback: true` 时使用 4 个标准微反馈动作）；`key`、`root_id` 等 Botmux 内部路由字段始终禁止。重定向、非 2xx、非法 JSON/schema、越权 callback、超限响应、连接失败、离线状态和超时都会被隔离为合法空 ACK，不会让共享长连接退出。

## 结构化微反馈子协议（`botmux.micro_feedback.*`）

主动型插件可在 `dist/card-actions/index.json` 中显式声明 `"microFeedback": true`（可单独声明，也可与 `actions`/`actionPrefixes` 并存），开启 4 态标准人机微反馈：

- `botmux.micro_feedback.accepted`
- `botmux.micro_feedback.snoozed`
- `botmux.micro_feedback.dismissed_noisy`
- `botmux.micro_feedback.corrected`

`feedback_*` 仍专属于 Botmux 内置反馈系统，普通 `actions`/`actionPrefixes` 不得手动抢占 `botmux.micro_feedback.` 前缀。

### 零冲突 Provenance 路由（Fail-Closed）

同一 Bot 下多个插件可同时开启 `microFeedback: true` 而无 selector 冲突。收到 `action.value.action` 以 `botmux.micro_feedback.` 开头的回调时，网关在全局 selector 路由之前执行强 provenance 路由：

1. 动作名必须精确命中上述 4 态之一；其它子动作直接 fail-closed 返回空 ACK（绝不回退到内置 handler，也不允许经旧 `action.name` 通道投递）；
2. 根据 `open_message_id` 查询卡片发送来源（`CardActionProvenance`），必须同时满足：`provenance.larkAppId === larkAppId`、来源插件当前对该 Bot 仍处于启用态、且其有效 `cardActions` 声明包含 `microFeedback: true`；
3. 宿主严格解析并附加可选字段 `microFeedback`（保持请求 `schemaVersion: 1` 向后兼容）：
   - `schemaVersion`: `1`
   - `verdict`: `'accepted' | 'snoozed' | 'dismissed_noisy' | 'corrected'`
   - `targetId`: 来自 `action.value.targetId` / `action.value.target_id`，严格校验 `^[A-Za-z0-9._:/-]{1,128}$`
   - `snoozeMinutes`: 仅 `verdict === 'snoozed'` 时有效，严格整数分钟 `5..10080`；逐一校验全部存在通道（任一通道非法即 fail-closed），并按交互优先于静态默认值的顺序取值：`form_value` → 独立 `input` 的 `input_value` → `action.option`（单选 `select_static`）→ `action.options`（多选 `multi_select_static`，恰一个选中生效，空选视作未填，多个/畸形 fail-closed）→ `action.value`（交互字段中 `null`/空白视作未填，静态 `action.value` 显式传入 `null`/空串仍 fail-closed）
   - `correctionText`: 仅 `verdict === 'corrected'` 时提取，交互文本优先于静态默认值：`form_value` → 独立 `input` 的 `input_value` → `action.option`（单选）→ `action.options`（多选，仅恰一个选中接受；空数组 `[]` 是显式空白，与空 input 一样覆盖静态默认、归一化为无文本；`null`/缺省才视为无通道可回退；多个/畸形 fail-closed）→ 静态 `action.value`；剥离 C0/C1 控制字符并按 Unicode 码点硬截断至 `<= 1000`（扫描整个字段，请求体已有 256 KiB 上限）。`buildPluginCardActionRequest` 的原始 `action` 仅在 microFeedback 请求且通道实际存在时附加 `inputValue`/`options` 作为恢复路径；普通插件请求保持 `name/value/option/formValue` 的 legacy 信封，避免大型 `action.options` 被无条件转发后撑爆 256 KiB 请求预算
   - `idempotencyKey`: 宿主基于 `(larkAppId, openMessageId, verified operator, eventId)` 无歧义编码派生的确定性 SHA-256 十六进制串（缺少稳定 `eventId` 或已验证操作者身份时 fail-closed）
4. 仍复用既有 `127.0.0.1` 回环、`BOTMUX_PLUGIN_CARD_ACTION_TOKEN` 与 `resolvePrivileges`；返回可渲染替换卡时与显式动作一致地走两阶段 rebind：在卡片信封上挂 `provenanceRebindToken`，飞书更新成功后才把 provenance 提交到响应插件、失败则回滚，避免慢响应与并发 takeover 交叠后可见卡属主和路由属主分离；仅声明 `microFeedback: true`（无 `actions`/`actionPrefixes`）的插件不接入旧 `action.name` 通道。

发卡期策略（`botmux send --plugin-card-action`、插件斜杠命令回复卡、卡片动作替换卡）与能力快照同步识别 `microFeedback: true`，仅对启用了该能力的插件放行 4 个精确微反馈动作（含按钮、表单提交及携带 `behaviors` 回调的独立 Card 2.0 `input`/`select_static`/`multi_select_static` 控件），仍严格封禁 `key`/`root_id`、未知子动作；独立控件携带未授权顶层 `value` 时拒绝，已授权表单内控件的非 action `value` 元数据保持基线放行，但任何未授权的 `value.action` 仍由通用检查拦截。

## ACK、慢响应与幂等

飞书同步回调的 3 秒期限仍由 Botmux dispatcher 管理。每个 Bot 可通过 `/botconfig set cardActionAckTimeoutMs <毫秒>` 设置同步等待时长，合法范围 500–2500ms，默认 2500ms，`unset` 恢复默认且均为热更新；该值统一作用于该 Bot 的内置动作和所有插件，插件不能自行覆盖。处理在期限内完成时，toast/card 直接作为 ACK；超过期限时，Botmux 先返回“后台处理中”，继续等待插件，但插件请求最多 30 秒。插件随后返回 card 时，Botmux 只更新原 `open_message_id` 一次；迟到的 toast 无法再显示，只记录不含正文的状态日志。

Botmux 会用稳定 `eventId` 阻止长连接重推造成的重复投递，并在单进程内抑制同时进行的重复回调。这个传输去重不能替代业务幂等：插件仍须以 `eventId` 保护持久化写入和外部副作用。

## 生命周期与观测

- Worker 在每个真实 CLI generation 启动时注入一份只含 plugin id、selector 和相对 endpoint 的公开能力快照。`botmux send --plugin-card-action` 用它做发卡前校验，因此 macOS read isolation 和 Riff/Mojo 远程会话不需要读取宿主的 `bots.json`、plugin registry 或 service state；独立运行且不受管的 CLI 才保留宿主文件 fallback。能力快照不是回调权限，daemon 收到点击后仍按实时 Bot 绑定、registry、service state 和私有 token 重新校验；
- enable/disable 在下一次回调时生效；disable 只停止能力路由，保持既有 service 生命周期语义；
- service restart 保持 token，新的 state port 会被下一次回调读取，不需要重启 daemon；
- Lark WebSocket reconnect 复用同一 dispatcher，不会注册重复 handler；
- stopped/offline service 快速返回空 ACK；connection refused 等运行态故障独立隔离；
- 日志只记录 app、plugin、action、状态、耗时和固定错误码，不记录 token、operator、表单、请求或响应正文。

插件安装属于受信本机代码边界，但回调 payload 仍是不可信输入。静态 allowlist 只能选择安装时已扫描的插件，不能从 payload 选择 endpoint、pluginId、模块或远程地址。
