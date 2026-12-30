# dispatch 话题标识回执

`botmux dispatch` 在原有 JSON 回执上新增 `threadId: string | null`，供调用方构造话题跳转链接。`seedMessageId`、`threadRootId`、派发/接单状态及其他旧字段的值与省略规则不变。`threadRootId` 仍是 `om_...` 消息 ID，继续用于 `--into`、路由和回报绑定；`threadId` 是 `omt_...` 话题 ID，二者不可互换。

## 数据来源

- [获取指定消息的内容](https://open.feishu.cn/document/server-docs/im-v1/message/get)：`data.items[].thread_id` 是消息所属话题 ID，未返回表示该消息不是话题消息。
- [回复消息](https://open.feishu.cn/document/server-docs/im-v1/message/reply)：`reply_in_thread=true` 表示以话题形式回复；已有话题默认在话题内回复。响应也提供 `thread_id`。
- 仓库锁定的 `@larksuiteoapi/node-sdk` 1.73.0 在 `types/index.d.ts` 的 `im.v1.message.get` 返回类型中声明了 `data.items[].thread_id`，`reply` 也声明了 `reply_in_thread` 与响应 `thread_id`。
- 现有 `src/im/lark/client.ts` 的 `replyMessage` 只返回消息 ID。CLI 通过同文件的 `getMessageThreadId` 读取根消息详情。

普通群的顶层种子不一定已经有话题 ID，因此不能只在发送种子时读取，也不能把 `om_` 前缀替换成 `omt_`。查询结果必须是有效的 `omt_...` 字符串才返回。

## 各模式行为

| 模式 | 消息与首轮任务 | `threadId` 的读取时机 |
| --- | --- | --- |
| 新话题单 `--bot-app`，带模型、推理强度或 `--repo` | 目标 daemon 建立根消息 `R`，来源登记回报绑定后，目标用 `R` 开工 | `awaiting_proof` 时使用目标 Bot 身份读取 `R`，最多一次，超时 2 秒 |
| 其它新建派发 | 发种子，然后以 `reply_in_thread=true` 发送简报。经典 `--bot --repo` 先发送目录预设 | 回复后读取种子根消息 |
| `--standby --repo` | 发种子和话题内 `/repo` 预设，不发简报，`taskSent=false` | `/repo` 回复后读取种子根消息，仍可获得话题 ID |
| `--into <om_根消息ID>` | 不建新种子，向给定根消息发送话题内追加简报；不新增 `seedMessageId` | 追加回复后读取给定根消息，返回已有话题的 ID |
| `--into <om_根消息ID> --bot <open_id> --repo <目录> --standby` | 不建种子、不发简报、不改原 dispatch 的生命周期与项目卡；向给定根消息发话题内 `/repo` 预设（与新话题 `--standby` 同一条文本），由目标 bot 关掉该话题正在跑的会话并在该目录起全新会话。`mode=into-standby`、`taskSent=false`，回执带 `primeMessageId` 与 `freshSession`（只证明命令已发出；新会话 id 由目标 daemon 分配，需事后用 `botmux observe` 按 `rootMessageId` + `closed=false` 确认）。根消息不在目标群时拒绝且不发送 | 预设回复后读取给定根消息 |

普通群（`normal`）的顶层根可能要等第一条话题回复才有 `thread_id`。直连派单通过 IPC 交付简报，飞书此时可能只有一条根消息。因此，普通群的直连回执可以同时返回 `success: true`、有效的 `threadRootId` 和 `threadId: null`。话题群（`topic`）会在根消息详情已包含 `omt_...` 时直接返回该标识。

查询只用于补充回执，每次派发最多查询一次，网络请求带 2 秒超时与取消信号。权限不足、网络失败、超时、空值、非法格式或话题暂未可读时，JSON 中显式返回 `threadId: null`，不改变已有 `success`、`taskSent`、`errorCode`、接单状态或退出码，也不重复发消息。接单超时但消息已发送的回执仍可带有效 `threadId`。发送失败的结构化错误回执为 `threadId: null`，不额外查询；发送前校验错误保持原输出形态。

`null` 仅表示本次没有拿到可用标识，不证明话题不存在。调用方可稍后只读查询 `threadRootId`，不要为了取 ID 再次 dispatch。通过沙盒 relay 调用时，JSON 由宿主 CLI 产生并透传；宿主 CLI 未更新时仍可能没有新字段。

## 新话题的三阶段直连派单

新话题使用单个 `--bot-app` 时，指定 `--model`、`--reasoning-effort` 或 `--repo` 会启用直连协议。
来源和目标 daemon 都必须声明 `dispatchDirectOrchestrationProtocol: "v1"`。任一端缺少该能力时，CLI 返回
`DISPATCH_PROTOCOL_UPGRADE_REQUIRED` 和退出码 2。升级并运行相应 daemon 后可重新派单。

1. 来源 daemon 确认当前会话与轮次，建立双方 chatGrant 并调用目标的 `prepare`。目标核验准入策略、工作目录和启动规格。
2. 目标在 `reserve-root` 阶段创建唯一的飞书根消息 `R`。来源 daemon 将 `R` 的回报绑定到父编排会话，再登记首轮协议。跨群派单的根在子群，回报目的地仍是父会话。
3. 目标收到 `start` 后核对绑定和首轮协议，使用 `R` 作为首轮 turn ID 和回复锚点并启动 Worker。目标收到的完成约定同时指定 `--dispatch-root R --dispatch-kickoff R`。零注入目标保持宿主自动回传，无需输入回报命令。

CLI 在连接中断或服务端结果不明时，使用相同的 `dispatchId` 和来源轮次重试一次，复用已登记的根与绑定。第二次仍无法确认时，错误回执保留 `dispatchId` 供对账。后续 `--into R` 在同一根下创建新的 kickoff，首轮的 `--dispatch-kickoff R` 随之过期。
现有 `--into --start-in`、`--shared-thread` 和旧 CLI 的 V1 派单继续使用各自的协议。

## Worker launch spec

新话题可为单个 `--bot-app` 指定 `--model <catalog-id>`、`--reasoning-effort <low|medium|high|xhigh|max|ultra>` 或两者。
工作目录可用绝对路径 `--repo <目录>` 指定。目标 daemon 校验来源的 `/repo` 权限和目录范围，锁定目标会话的工作目录。
单独使用 `--repo` 时，目标使用自身默认运行配置。组合 `--bot-app --repo --model` 支持同机直连，同时指定 `--bot <open_id>` 会在派单前被拒绝。

无 `--repo` 的新话题模型派单支持 `--result-delivery relay`（默认）及任务树的 `--kind`、`--task-id`、`--task-url`。
`publish`、`publish-and-relay`、`reply`、`--delegate`、`--no-delegate` 和 `--steer` 均以退出码 2 拒绝。
新话题单 `--bot-app --repo` 使用默认投递和默认任务树刷新，显式指定上述投递、委托、steer 或任务树选项会被拒绝。
经典 `--bot --repo` 仍使用话题内的 `/repo` 预设。已有话题的模型覆盖仅限 `--into` 搭配目录的首轮启动。

Botmux 在创建 seed 前尝试用目标 Bot 的实际 CLI 读取实时 model catalog，并复用既有
launch-model 与 reasoning compatibility 校验。catalog 不可读、模型不存在、强度不兼容、
目标不唯一时均拒绝且不会创建 topic、授权或发送消息。Claude wrapper、凭据隔离等场景
主动返回 `unprobed` 时，模型授权交给目标 daemon 的 `dispatchLaunchPolicy.allowedModels`；
静态回退、探测异常和 live catalog 未命中仍 fail-closed。

直连派单成功后立即返回 `awaiting_proof`、请求的启动规格、根消息和投递结果。Worker 的运行时观测和接单确认另行产生。

```json
{
  "success": true,
  "taskSent": true,
  "mode": "dispatch",
  "dispatchId": "dl_0123456789abcdef0123456789abcdef",
  "state": "awaiting_proof",
  "requestedLaunch": { "model": "gpt-6-astra", "reasoningEffort": "high" },
  "seedMessageId": "om_example",
  "threadRootId": "om_example",
  "threadId": null
}
```

单独指定 `--repo` 时回执的 `requestedLaunch` 为 `null`。`awaiting_proof` 不会产生 `accepted` 或 `effectiveRuntime`。
父会话有项目卡时，来源 daemon 在启动 Worker 前登记待办工作流。收到 `awaiting_proof` 后刷新任务树和项目卡，尚无回报的工作流进入 `in_progress`。如果子任务已经回报，刷新会保留该回报、状态和进度。
根消息预留后若 `start` 确定失败或取消，来源 daemon 将尚无回报的项目工作流结算为 `failed`；重试可补齐中断的项目写入，但不能覆盖已有回报或后继 `--into` kickoff。单独的 `delivery_unknown` 保持 `pending` 等待对账；对端已有或后来确认的确定失败优先，取消原因不被本地到期/unknown 重放改写。来源恢复不会自动重放开工：`prepared` / `root_reserved` 到期记为失败，可能已经发出 `start` 的 `starting` 到期记为 `delivery_unknown`。

要确认 Worker 真正在跑的 model/effort，需要向目标 daemon 的
`GET /api/sessions/:sessionId`（或 sessions 只读列表）二次查询。该接口只有在 Worker
上报真实观测后才会返回带 `workerGeneration` / `observedAt` 的 `effectiveRuntime`
（未观测时该字段直接缺省，不再回退成 requested 的镜像）。当前运行态观测依赖
Worker 的 `active_runtime` IPC 事件；生产中只有 Codex 与 TraEx 的结构化 bridge 会发出
该事件。当前受管 launch 覆盖支持独立进程的 Codex、Antigravity 与 Claude Code；
`codex-app`、`existingAppServer` 和 `codexRpcInput` 模式仍被拒绝。运行态观测仍只依赖
Codex 与 TraEx 的结构化 bridge；Antigravity/Claude Code 若缺少对应 `active_runtime`
上报，`effectiveRuntime` 会保持缺省，启动参数本身仍由目标 daemon 的身份与策略校验冻结。

旧 V1 的模型绑定键是 exact `targetLarkAppId + chatId + rootMessageId`，有 10 分钟首次消费窗口；
重复登记同一规格幂等，不同规格冲突，绑定一旦归属 session 后不能被另一 session 消费。
带 `policyDigest` 的绑定会在目标 Bot 消费前重新比对当前 policy；新登记还记录来源 App 与
由 `bots.json` 派生的目标配置摘要（不含源进程的 backend/RPC 全局默认值），消费前校验发送方
App、目标实时 launch identity 与配置摘要。policy、来源 App 或目标配置漂移时拒绝应用、关闭
预建会话并在话题中明确提示，不静默回退到目标 Bot 默认模型。为兼容升级窗口，缺少新字段的旧
绑定仍按 `policyDigest` 与当前 harness 边界校验。
规格随 session 行持久化，因此 daemon 重启、Worker crash/restart 和 Bot 默认变更都不会
改变已成功绑定 session 的 model/effort。

## 使用

返回示意（只列关联字段）：

```json
{
  "seedMessageId": "om_example",
  "threadRootId": "om_example",
  "threadId": "omt_d4be107c616a",
  "chatId": "oc_example"
}
```

取得非空 `threadId` 后，可用 `chatId` 和 `threadId` 构造链接；仓库内已有 `src/im/lark/lark-hosts.ts` 的 `threadAppLink`，可按飞书/Lark 品牌选择域名。本次不新增 applink 字段，避免引入重复来源。没有 `threadId` 时不要用根消息 ID 代替。

## 验证边界

`test/dispatch-thread-id.test.ts` 执行真实 `cmdDispatch` 与消息详情查询函数，替换外部网络、存储和 daemon IPC；覆盖 normal/topic、新建/待命/追加、旧字段完整对比、异常与空值、请求超时取消、发送失败及接单超时。

`test/dispatch-direct-daemons.integration.test.ts` 在共享临时数据目录中运行两个独立 daemon。它使用假飞书端和 Worker，在 `start` 回执返回前调用真实 `botmux report`，验证跨群回到父会话、项目群提前报完仍保留完成状态，并验证后续 `--into` 会使旧 kickoff 失效。

## 精确终止被后继取代的交接

已验证因果关系的调用方可通过需要认证的 IPC 端点
`POST /api/sessions/:sessionId/trigger-result/supersede` 提交
`predecessorTriggerId` 与 `successorTriggerId`。二者必须不同、属于该机器人拥有的同一会话，后继必须有完整的持久完成证据。

成功返回 `200`、`state=superseded`；重复提交返回 `alreadyTerminal=true`。
后继未完成或前驱不可替换返回 `409`。后续查询前驱会得到 `failed`，不会误报为业务成功。
带 `steerParkedBy` 的 pending 前驱返回 `409 / predecessor_steer_parked`，原记录与指针保持不变，最终结果由 steer 链解析；重启后仍可获取合并完成结果。
后来的真实 worker 完成或终止证据仍可按原有规则覆盖该标记。端点不在 core-only 的免认证列表中。

工具子进程显式收到 `BOTMUX_SESSION_ID`、`BOTMUX_CHAT_ID`、`BOTMUX_LARK_APP_ID` 和
`BOTMUX_SESSION_SCOPE`（`chat` 或 `thread`）；有话题根消息时另带 `BOTMUX_ROOT_MESSAGE_ID`，
已知群类型时另带 `BOTMUX_CHAT_TYPE`。这些是路由标识，不包含凭证，也不证明交接之间存在因果关系。
