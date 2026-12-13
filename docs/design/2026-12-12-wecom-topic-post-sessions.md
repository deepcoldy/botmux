# 企微频道（帖子 = 会话）接入设计

## 背景

企业微信 5.0.12 起推出「频道」（由「邮件-话题」升级而来，灰度中）。智能机器人被加入频道后，企微通过长连接推送 `aibot_topic_event_callback`，覆盖：

- 频道内被 @（`topic_at_bot`）
- 帖子新建 / 更新 / 删除（`topic_event`，`type` 1/2/3）
- 回复新建 / 更新 / 删除（`topic_reply_event`，`type` 1/2/3）
- 机器人加入 / 移出（`topic_bot_join_leave`）
- 频道成员 / 频道信息 / 用户反馈变更

与普通群最大的差别：**频道会推送未 @ 机器人的帖子和回复**。普通群只推 @，未 @ 的消息只能靠客服号旁听（需企业客服号，本项目不接）。

频道内容另有两组 HTTP 接口（`aibot/get_token` 签名换 token）：

- 读：`aibot/topic/get_post_list`、`get_reply_list`（`type=0` 指定 ID，`type=1` 分页全量，支持 `begin_time`/`end_time`/`sort_type`/`cursor`/`limit≤50`）
- 写：`aibot/topic/send_post`、`send_reply`
- 频道与成员：`get_topic_list`、`get_topic_member_list`（不支持创建频道、加成员）

已实测（2026-12-12，测试频道）：认证、未 @ 新帖实时推送、分页全量读取、发帖、回复、回读全部通过。

## 目标

让 botmux 的企微适配接入频道，并采用 **帖子 = 会话** 的粒度：

- 一条新帖 = 一个新任务 / 新 CLI 会话
- 帖子下的回复 = 续接该会话
- 同一频道内多个帖子互不共享上下文
- @ 机器人视为对该帖子（或该回复所在帖子）的直接点名，仍落入同一会话

## 非目标

- 不实现频道创建、成员增删（平台未开放）
- 不接入客服号（未开通）
- 不实现频道内按人分会话（一个帖子一个会话，多人共享）
- 不做跨频道的会话迁移

## 事件映射

`WecomTransport` 新增 `onTopicEvent` 回调，解析 `aibot_topic_event_callback`：

| `event.eventtype` | 子类型 | 处理 |
|---|---|---|
| `topic_event` | `type=1` | 拉帖子正文 → 入站消息（新任务） |
| `topic_event` | `type=2` / `type=3` | 忽略（记一行日志） |
| `topic_reply_event` | `type=1` | 拉回复正文 → 入站消息（续接帖子会话） |
| `topic_reply_event` | `type=2` / `type=3` | 忽略 |
| `topic_at_bot` | — | 拉帖子或回复正文 → 入站消息（同会话，标记点名） |
| `topic_bot_join_leave` | — | 只更新状态，不建会话 |

拉取正文失败、字段缺失、事件类型未知：记录错误日志并丢弃该事件，不重试、不阻塞后续事件。

## 数据结构

```ts
// 入站消息扩展（protocol/types.ts）
interface WecomInboundMessage {
  chatType: 'single' | 'group' | 'topic';
  conversationId: string;        // topic_id（频道 ID）
  topicPostId?: string;          // 帖子 ID
  topicReplyId?: string;         // 回复 ID（回复事件 / @ 在回复里）
  topicMentioned?: boolean;      // 来自 topic_at_bot
  forwardedChatRecord?: boolean; // 正文是展开后的转发聊天记录
  replyContext: {
    requestId: string;           // 群 / 私聊的回调流；频道为空串
    topic?: { topicId: string; postId: string; replyId?: string };
  };
}
```

对外接口（`peer.ts`、`native-ask.ts`、受理统计、轮次提示）仍只认 `'single' | 'group'`：
频道在这些地方按**群语义**处理（多人可见、非私聊）。

## 会话路由

`wecomRouteForMessage` 增加频道分支：

```
topic: [ 'topic', topic_id, post_id ]
```

- 会话键只含 `topic_id` + `post_id`，**不含 userId**：一个帖子是一个任务，帖子内多人共享上下文
- 权限仍按事件里的 `from.userid` 走 `allowedUsers`
- 回复事件与 `topic_at_bot` 都归入同一个 `post_id` 会话
- `routeForMessage` 的「沿用活动任务的 route」（防止配置切换把一个会话拆成两个）
  按**容器**收窄：频道里容器是帖子，不是整个频道 —— 否则一个帖子在跑，新帖会被
  并进它的会话，回「当前任务仍在处理」

## 同一会话里的连续消息（私聊 / 群 / 帖子通用）

此前同一 route 上已有任务时，网关直接回「当前任务仍在处理，请等待结果，或使用
/stop。」并**丢掉**这条消息。频道里在同一帖子下连发两条是常态，这个行为不可接受；
飞书在同一话题里也不会丢：后一条照常派发，由 CLI 折进当前轮或排在其后。

现在对所有会话类型一致：

1. **照常受理**（`inbound.ts`）：不再因忙碌拒绝。
2. **加入同一个会话**（`tick.ts` `joinRouteSession`）：受理时冻结的请求只认当时
   的会话。新开的帖子 / 私聊里快速连发两条，两条受理时都还没有会话，各自派发会
   建出两个 CLI 会话（后一个覆盖 `routes`，前一个成孤儿）。所以派发前：前面还有
   同 route 的任务没拿到会话 → 本条先等；route 已有会话而本条目标不是它 → 改投
   过去（请求重建、工作目录跟随会话，存盘后再发）。已经尝试过派发的任务按原请求
   重放，不改目标。会话失效重开（`renewSession`）时，若别的任务已替 route 开了
   新会话，也是加入它而不是再开一个。
3. **best-effort 折入**（`turn-request.ts`）：已有会话时带 `options.steer: true`。
   CLI 支持时折进当前轮，不支持时 core 降级为排在其后，受理不会因此失败。
4. **不重复答复**（`tick.ts` + core `withAbsorption`）：core 在 trigger-result 里给出
   `absorbedIntoTurnId`；网关对**已完成**的被吸收轮不再单独投递（关掉它自己的
   流式卡片、贴 DONE）。被停止 / 失败的被吸收轮照常投递终态，发消息的人要看到。
5. **停止**（`/stop`）：停掉发送者自己在该 route 上的全部未完成任务（排在后面的
   也停，否则当前这条一停后面那条接着就跑）；别人的不动。同一帖子里排在后面的人
   也能停自己的任务。
6. **撤销**（`revoke`）：只有 route 上没有别人的未完成任务时才释放 route。

折入的实际效果取决于 CLI：`src/core/wait-dispatch.ts` 的 `STEER_DELIVERY_CLI_IDS`
（`claude-code`、`seed`、`relay`、`genius`、`codex`、`codex-app`、`grok`、`dsh-tui`）
能折入；其余（如 `codebuddy`：忙时输入挂在 CLI 自己的面板里、不写 transcript，
botmux 观察不到折入）表现为排队 —— 两条消息各自一轮、各自一条答复。

## 发送

模型最终答复通过 `transport.reply()` 投递，按 `replyContext` 分支：

| 场景 | 接口 |
|---|---|
| 帖子下的回复（默认，含 `replyId` 或触发来源是回复） | `aibot/topic/send_reply` |
| 帖子本身触发、无回复上下文 | `aibot/topic/send_reply`（回复到该帖） |

统一回复到帖子下而**不主动发新帖**：新帖会再次触发 `topic_event`，容易形成回环，且不符合"模型回答用户问题"的语义。
（模型显式发新帖走 `botmux send --topic-post`，见 Super-Agent 设计。）

**频道任务不走流式**：频道回复不能原地更新，流式卡片的每一帧都会变成帖子下的
一条独立回复。所以频道任务不开「正在处理…」占位（`admissionNotice: 'none'`）、
不写进度帧、不发运行中卡片；答复只回一次。投递失败转「主动发送」时也回到帖子下
（`bridge.sendToTask`），而不是拿频道 ID 当会话 ID 直发（那条路在频道里发不出去，
会每个 tick 失败重试）。

### 表情反馈

收到与完成用表情表示，不发文字占位（`aibot/topic/post_emoji`）：

| 时机 | 帖子 | 回复 |
|---|---|---|
| 收到 | `42` [好的] | `69` [收到] |
| 完成 | —（帖子是容器，不随单次任务结束） | `3` [DONE] |

表情是体验增强：贴失败只记日志，不影响受理与投递。

### 转发的聊天记录

把群聊记录合并转发到频道时，帖子正文只有占位符 `${inline_chat_record:…}`，
需要再调 `aibot/topic/get_chat_record` 展开（HTTP 版字段在顶层，长连接版包在
`body` 里，两种都认；`status=1` 表示还有文件在处理，间隔 3 秒最多重试 3 次，
之后用已拿到的部分）。展开后逐条渲染成 `发送者: 内容`，外层包
`<forwarded_chat_record>`；说明文字不进用户正文，由 `<botmux_task>` 的文案键
`wecom.task.forwarded_chat` 注入（可在 Dashboard 自定义）。

`aibot/get_token` 在 transport 内缓存，提前 60s 过期；签名算法：

```
time = unix seconds
nonce = 8-byte hex
signature = sha256(secret + botId + time + nonce)
POST https://qyapi.weixin.qq.com/cgi-bin/aibot/get_token
     { bot_id, time, nonce, signature }
```

## 去重与自消息过滤

- `messageKey` 继续用事件 `msgid`，同一事件重复推送只处理一次
- 自己发出的帖子 / 回复也会触发 `topic_event` / `topic_reply_event`：
  拉取后若 `creator.type === 1 && creator.aibotid === 本 bot`，直接丢弃
- `topic_at_bot` 若来自自己（不应出现）同样丢弃

## 失败降级

| 失败 | 行为 |
|---|---|
| `get_post_list` / `get_reply_list` 失败 | 记日志，丢弃事件（不阻塞后续） |
| `send_reply` 失败 | 命令返回错误给模型，由模型决定是否重试 |
| token 获取失败 | 同上，记日志 |
| 事件字段缺失（无 `topic_id` / `post_id`） | 丢弃并记日志 |

## 配置

最小实现不新增配置项：机器人被加入频道即视为启用，收到事件就处理。

后续如需开关，在连接配置加 `topicMode: 'on' | 'off'`（默认 on），Dashboard 高级项展示。

## 测试

单测：

- `test/wecom-topic-events.test.ts`：事件解析（字段缺失、`type=2/3`、未知类型）、
  自消息过滤、拉取失败不阻塞、聊天记录展开、表情反馈
- `test/wecom-topic-route-isolation.test.ts`：一个帖子在跑，不影响新帖子的路由与受理
- `test/wecom-topic-queueing.test.ts`：同一会话连续消息的受理、加入同一会话、
  派发前等待、折入后不重复投递、`/stop`、撤销、会话失效重开、频道不走流式
- `test/wecom-gateway-prompt-lines.test.ts`：`wecom.task.forwarded_chat` 文案键覆盖

集成（真实频道）：

1. 频道内发一条未 @ 的新帖 → 贴「好的」，起会话并回复到该帖下
2. 在帖子下回复 → 贴「收到」，同一会话续接，完成后贴「DONE」
3. 另发一条新帖 → 新会话，上下文隔离；两帖并行互不阻塞
4. 同一帖子下连发两条 → 两条都被处理（不再回「当前任务仍在处理」）
5. 群聊记录合并转发到频道 → 机器人拿到逐条消息

## 影响面

- `src/im/wecom/`：`protocol/types.ts`、`protocol/transport.ts`、`gateway/topic.ts`、
  `gateway/bridge/`、`config/session-mode.ts`、`contract/prompt-fragments.ts`
- **群 / 私聊有一处行为变化**：同一会话忙碌时不再拒绝后续消息（见「同一会话里的
  连续消息」）。其余不变：`chatType` 判断与 `replyContext` 分支保持原样；
  `sendToTask` 对非频道会话仍是 `transport.send(conversationId)`
- `prompt-fragments.ts` 的 `CHANNEL_TAIL` 去掉了「结果由通道网关发送」：它与
  `delivery_self_send`（「你需要自己用 botmux send …」）矛盾，模型会因此只输出
  `BOTMUX_NOTHING_TO_SEND`。影响所有企微会话的提示词，方向是消除矛盾
- core：`trigger-types.ts` 的 `TriggerResponse.absorbedIntoTurnId`（可选字段，纯增量）；
  `dashboard-ipc-server.ts` 的 trigger-result 在 LIVE 会话上补这个字段。飞书路径
  不读它
- 飞书侧零影响；CLI 适配层（PTY / tmux）零影响

## 已知限制

- 频道能力仍标注「灰度中」，接口可能变更
- 不支持创建频道 / 管理成员
- 回复事件与 `topic_at_bot` 可能对同一条回复重复推送，靠 `msgid` 去重
- 吸收关系只在 core 的内存里：core 在「被吸收轮完成」与「网关读到结果」之间重启，
  网关会按未吸收处理，同一份答复可能投递两次（宁可多投，不吞真实答复）
- 被折进同一轮的消息共享这一轮的命运：宿主轮被它的发起人 `/stop`，折进去的别人
  的消息也一并停止（各自会收到「已停止」）
- 同机其他机器人转交过来的请求（`peer.ts` `acceptMention`）在会话忙碌时仍然拒绝，
  没有并入排队语义
- 派发前才发现会话已被 Dashboard 暂停的后续消息，以「会话已暂停」结束（与受理时
  发现暂停的处理一致），恢复会话后需重发
