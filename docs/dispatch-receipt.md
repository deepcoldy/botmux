# dispatch 话题标识回执

`botmux dispatch` 在原有 JSON 回执上新增 `threadId: string | null`，供调用方构造话题跳转链接。`seedMessageId`、`threadRootId`、派发/接单状态及其他旧字段的值与省略规则不变。`threadRootId` 仍是 `om_...` 消息 ID，继续用于 `--into`、路由和回报绑定；`threadId` 是 `omt_...` 话题 ID，二者不可互换。

## 数据来源

- [获取指定消息的内容](https://open.feishu.cn/document/server-docs/im-v1/message/get)：`data.items[].thread_id` 是消息所属话题 ID，未返回表示该消息不是话题消息。
- [回复消息](https://open.feishu.cn/document/server-docs/im-v1/message/reply)：`reply_in_thread=true` 表示以话题形式回复；已有话题默认在话题内回复。响应也提供 `thread_id`。
- 仓库锁定的 `@larksuiteoapi/node-sdk` 1.73.0 在 `types/index.d.ts` 的 `im.v1.message.get` 返回类型中声明了 `data.items[].thread_id`，`reply` 也声明了 `reply_in_thread` 与响应 `thread_id`。
- 现有 `src/im/lark/client.ts` 的 `replyMessage` 只返回消息 ID。此次不改它的公共返回类型，而复用同文件 `getMessageThreadId`：通过不带请求体的 GET 读取根消息详情。`src/cli.ts` 的 `resolveDispatchThreadId` 在回复成功后执行这次查询。

普通群的顶层种子不一定已经有话题 ID，因此不能只在发送种子时读取，也不能把 `om_` 前缀替换成 `omt_`。查询结果必须是有效的 `omt_...` 字符串才返回。

## 各模式行为

| 模式 | 已有消息行为（不变） | 新字段的读取时机 |
| --- | --- | --- |
| 新建派发 | 发种子，然后以 `reply_in_thread=true` 发送简报；有 `--repo` 时先发送目录预设 | 回复与原有回执处理完成后读取种子根消息 |
| `--standby --repo` | 发种子和话题内 `/repo` 预设，不发简报，`taskSent=false` | `/repo` 回复后读取种子根消息，仍可获得话题 ID |
| `--into <om_根消息ID>` | 不建新种子，向给定根消息发送话题内追加简报；不新增 `seedMessageId` | 追加回复后读取给定根消息，返回已有话题的 ID |
| `--into <om_根消息ID> --bot <open_id> --repo <目录> --standby` | 不建种子、不发简报、不改原 dispatch 的生命周期与项目卡；向给定根消息发话题内 `/repo` 预设（与新话题 `--standby` 同一条文本），由目标 bot 关掉该话题正在跑的会话并在该目录起全新会话。`mode=into-standby`、`taskSent=false`，回执带 `primeMessageId` 与 `freshSession`（只证明命令已发出；新会话 id 由目标 daemon 分配，需事后用 `botmux observe` 按 `rootMessageId` + `closed=false` 确认）。根消息不在目标群时拒绝且不发送 | 预设回复后读取给定根消息 |

以上行为对普通群（`normal`）和话题群（`topic`）一致，不依赖群类型缓存。普通群支持话题回复时，原有回复操作即可形成话题；不支持话题回复的群仍按原有发送错误处理，本次不改建群能力或群类型。

查询只用于补充回执，每次派发最多查询一次，网络请求带 2 秒超时与取消信号。权限不足、网络失败、超时、空值、非法格式或话题暂未可读时，JSON 中显式返回 `threadId: null`，不改变已有 `success`、`taskSent`、`errorCode`、接单状态或退出码，也不重复发消息。接单超时但消息已发送的回执仍可带有效 `threadId`。发送失败的结构化错误回执为 `threadId: null`，不额外查询；发送前校验错误保持原输出形态。

`null` 仅表示本次没有拿到可用标识，不证明话题不存在。调用方可稍后只读查询 `threadRootId`，不要为了取 ID 再次 dispatch。通过沙盒 relay 调用时，JSON 由宿主 CLI 产生并透传；宿主 CLI 未更新时仍可能没有新字段。

## Worker launch spec

新话题、单 Worker 派发可附带 `--model <catalog-id>` 和
`--reasoning-effort <low|medium|high|xhigh|max|ultra>`。目标必须由唯一的
`--bot-app` 指定。新话题 `--repo <绝对目录>` 可单独使用，也可与模型/强度覆盖组合：
该形态走同机认证 IPC，由目标 daemon 校验来源 Bot 的 `/repo` 权限、目录范围，并在
`prepare` 与 `start` 阶段核验目录，不再向话题发送 `/repo` 文本。多目标、兼容 `--bot`
链路和已有话题 `--into --start-in` 仍复用原有 `/repo` 预设与 operate 授权路径。
普通 `--into` 不能携带 launch spec；`--into --start-in` 的首轮启动除外。

Botmux 在创建 seed 前尝试用目标 Bot 的实际 CLI 读取实时 model catalog，并复用既有
launch-model 与 reasoning compatibility 校验。catalog 不可读、模型不存在、强度不兼容、
目标不唯一时均拒绝且不会创建 topic、授权或发送消息。Claude wrapper、凭据隔离等场景
主动返回 `unprobed` 时，模型授权交给目标 daemon 的 `dispatchLaunchPolicy.allowedModels`；
静态回退、探测异常和 live catalog 未命中仍 fail-closed。

成功回执会按路径暴露不同层级的 launch 信息。兼容 `--bot` 的经典 `--repo` 路径在发送
seed 时由来源 daemon 登记绑定；该登记 API 当前从来源 daemon 进程的 `getAllBots()`
读取目标 Bot 的 `dispatchLaunchPolicy`，因此要求参与同一机器/部署的 source 与 target
使用一致的 `bots.json`。新话题单 `--bot-app --repo` 与直连 IPC launch 路径不依赖这个前提：
policy 与目录权限由目标 daemon 自己在 `prepare/start` 阶段求值。

经典 `--repo` 路径的 CLI 回执包含请求值和启动前冻结的有效值：

```json
{
  "requestedLaunch": { "model": "gpt-6-astra", "reasoningEffort": "high" },
  "effectiveRuntime": { "model": "gpt-6-astra", "reasoningEffort": "high" }
}
```

直连 IPC 路径的 CLI 回执在 `awaiting_proof`（目标 daemon 已创建会话并启动 Worker）
时只包含请求值和 operation 标识，不包含 `effectiveRuntime`：

```json
{
  "dispatchId": "dl_0123456789abcdef0123456789abcdef",
  "state": "awaiting_proof",
  "requestedLaunch": { "model": "gpt-6-astra", "reasoningEffort": "high" }
}
```

`requestedLaunch` 是调用方在派发时请求的规格。经典 `--repo` 回执中的
`effectiveRuntime` 是目标 policy 校验后冻结、随 session 持久化并会真实喂给 Worker
启动参数的最终值；它仍是启动前意图，不是运行时观测。直连 IPC 的即时回执不会合成这个
字段，因为 CLI 在 `start` 后立即返回，不会再轮询目标 Worker。

要确认 Worker 真正在跑的 model/effort，需要向目标 daemon 的
`GET /api/sessions/:sessionId`（或 sessions 只读列表）二次查询。该接口只有在 Worker
上报真实观测后才会返回带 `workerGeneration` / `observedAt` 的 `effectiveRuntime`
（未观测时该字段直接缺省，不再回退成 requested 的镜像）。当前运行态观测依赖
Worker 的 `active_runtime` IPC 事件；生产中只有 Codex 与 TraEx 的结构化 bridge 会发出
该事件。当前受管 launch 覆盖支持独立进程的 Codex、Antigravity 与 Claude Code；
`codex-app`、`existingAppServer` 和 `codexRpcInput` 模式仍被拒绝。运行态观测仍只依赖
Codex 与 TraEx 的结构化 bridge；Antigravity/Claude Code 若缺少对应 `active_runtime`
上报，`effectiveRuntime` 会保持缺省，启动参数本身仍由目标 daemon 的身份与策略校验冻结。

绑定键是 exact `targetLarkAppId + chatId + rootMessageId`，有 10 分钟首次消费窗口；
重复登记同一规格幂等，不同规格冲突，绑定一旦归属 session 后不能被另一 session 消费。
带 `policyDigest` 的绑定会在目标 Bot 消费前重新比对当前 policy；新登记还记录来源 App，
并冻结 `launchIdentityDigest`（harness、可执行文件、包装器、后端与关键 Bot 配置），
消费前一并校验发送方 App 与身份摘要。policy、来源 App 或 launch identity 漂移时拒绝应用、
关闭预建会话并在话题中明确提示，不静默回退到目标 Bot 默认模型。为兼容升级窗口，缺少
`sourceLarkAppId` / `launchIdentityDigest` 的旧绑定仍按 `policyDigest` 与当前 harness 边界校验。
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

`test/dispatch-thread-id.test.ts` 执行真实 `cmdDispatch` 与消息详情查询函数，替换外部网络、存储和 daemon IPC；覆盖 normal/topic、新建/待命/追加、旧字段完整对比、异常与空值、请求超时取消、发送失败及接单超时。它不是线上群聊或客户端链接点击验证。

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
