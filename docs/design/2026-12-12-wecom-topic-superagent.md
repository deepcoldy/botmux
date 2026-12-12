# 企微频道 Super-Agent 适配（Ticket = 帖子）

## 背景

botmux 已有 Super-Agent（`src/core/superagent/`）：单全局入口 + 隔离子 Thread，
Fast Path 零模型成本直通，Slow Path 交给常驻 Router LLM 裁决。但它只挂在飞书
daemon（`daemon.ts` 的 `tryDispatchSuperAgentInbound`），子容器是飞书话题 Thread。

企微这边已经接好频道（`docs/design/2026-12-12-wecom-topic-post-sessions.md`）：
帖子是任务，回复续接。这正是 Super-Agent 需要的那层容器，所以把它映射过来。

## 映射关系

| 飞书 Super-Agent | 企微频道 |
|---|---|
| 全局入口群 / 私聊 | 频道（`entryTopicIds?` 限定） |
| Ticket → 子话题 Thread | **Ticket → 帖子**（`post_id`） |
| F1 `#T-N` 显式标签 | 相同，但**仅作跨帖改派**（频道回复本身已带 `post_id`） |
| F2 引用回执卡（`parentId` 锚点） | **回复该帖**（`topic_reply_event` 带 `post_id`） |
| F3 已订阅 thread（`rootId`） | 消息就发在工单帖里 |
| F4 粘性单活跃工单 | 相同（默认关，`stickySingleActiveWindowMs`） |
| Slow Path Router 会话 | 入口频道里注入活跃工单表，由模型裁决 |
| `botmux superagent route --new` | **`botmux send --topic-post`**（发新帖 + 登记工单） |
| `relay` 回传全局入口 | `botmux send` 回复到工单帖 + 贴 DONE |
| `handback` 退回重路由 | 回复里说明越界，交回入口频道 |

**频道比飞书更确定的一点**：回复是强归属。飞书的 F2 要匹配 `parentId` 是否命中
`anchor_msg` 订阅；频道里回复事件直接带 `post_id`，命中即归属，没有歧义。

## 状态

`bridge/state.json` 新增 `topicTickets`（按频道 ID 分组）：

```ts
topicTickets?: Record<string, Array<{
  ticketId: string;      // T-1, T-2, …（与 core superagent 同一命名）
  topicId: string;
  postId: string;        // 任务容器
  title: string;
  status: 'open' | 'running' | 'waiting' | 'done' | 'closed';
  ownerUserId?: string;
  sourcePostId?: string; // 触发建单的帖子
  createdAt: number; updatedAt: number; lastRoutedAt: number;
  summary?: string;
}>>
```

工单号在**频道内唯一**（`nextTicketId` 取本频道现有最大值 +1），`#T-N` 也只在当前频道
内解析。日常用不到 —— 正常回复就是直通；只有「把话说在了别的帖子下」时才需要 `#T-N`
改派（见下文 F1）。
上限 200/频道，超出淘汰最久未活跃的 **已结束**工单（活跃的永不淘汰）。

**帖子即工单**：每条新帖（非斜杠命令）自动登记为工单，不依赖模型先显式建单 —— 否则
工单表一直是空的，`#T-N` 无从解析。工单在任务结束时回写一次状态（`done`，被停止的为
`waiting`）；之后有人在它的帖子下接着说，工单重新打开（`open`），这条按「帖内直通」
走，不会掉进入口裁决。点名了别的工单（`#T-N` 改派）的消息不触发重开。

## 路由决策

`decideWecomTopicRoute` 与 core 的 `decideSuperAgentInboundRoute` 同构：

```
命令（/ 开头）            → bypass_command（永不介入）
非入口频道                 → not_entry
F1  #T-N + 工单活跃        → passthrough(explicit_tag)
F2  回复某工单帖           → passthrough(reply_to_post)
F3  消息就在工单帖里       → passthrough(subscribed_topic)
F4  唯一活跃工单且在窗口内 → passthrough(sticky_single_active)
其余                      → router_eval（注入活跃工单表）
```

直通时消息被改写成投到**工单帖的会话**（`conversationId` + `topicPostId` +
`replyContext.topic` 全部指向那个帖子），并附 Worker 协议块；`router_eval` 留在
入口频道，附 Router 工单表。

## 发新帖（建单）

模型执行：

```bash
botmux send --topic-post --title "支付超时排查" "自包含的任务简报"
```

链路：CLI → core（`native-gateway-sends` 的 `topic_post` 种类，不占用 final）
→ 网关（`model-sends.deliverTopicPost`）→ `aibot/topic/send_post` → 登记工单
→ CLI 输出新帖 ID。同时在原帖下回一句「已开新帖跟进：T-3 · …」。

发新帖不占用本轮的 `--response-kind final`，也不受「final 之后不能发进度」限制，
因为它不是本会话的消息。

## 提示词

| 键 | 内容 |
|---|---|
| `wecom.task.forwarded_chat` | 转发聊天记录的说明（中性措辞，不预设任务） |
| Router 块（`renderWecomTopicRouterBlock`） | 固定文本 + 活跃工单表 + `botmux send --topic-post` 指令 |
| Worker 块（`renderWecomTopicWorkerBlock`） | 本工单号、标题、越界处理 |

Router / Worker 块按条件注入 `<botmux_task>`，不进用户正文。

## 配置

```json
{
  "topicAgent": {
    "enabled": true,
    "entryTopicIds": ["<入口频道 topic_id>"],
    "workerTopicId": "<工单频道 topic_id>",
    "maxInlineTickets": 12,
    "stickySingleActiveWindowMs": 0,
    "routerPrompt": "..."
  }
}
```

`enabled` 缺省或非 true：入站不改写、不注入、不落 `topicTickets`，频道行为与
接入 Super-Agent 之前**完全一致**。非法字段 fail-closed（`wecom_invalid_topic_agent`）。

## 影响面

- `src/im/wecom/**` + 两处纯增量契约（`native-gateway-contract.ts` 的
  `topic_post` 种类与 `title`/`postId` 字段、`native-gateway-sends.ts` 的入队分支，
  `topic_post` 不占用 final）
- 飞书侧零影响：core 的 `topic_post` 只在原生网关的 core 进程里可达
- 群 / 私聊零影响：`chatType !== 'topic'` 直接返回
- 关闭时零回归：`policy.topicAgent` 缺省 → `routeTopicInbound` 返回 null

## 测试

- `test/wecom-topic-agent-router.test.ts`：配置归一化、工单号、F1–F4 判定、
  已结束工单不直通、`\#T-N` 转义、Router / Worker 块渲染
- `test/wecom-topic-agent-bridge.test.ts`：帖子即工单（自动登记、幂等、补登记）、
  同帖不改写 / 跨帖才包装；端到端的工单生命周期（只回写一次、帖下继续时重开、
  命令不建工单、发新帖最多一次）
- 实机：频道里发新帖 / 回复 / `#T-N` 改派 / `botmux send --topic-post`

## 同一会话里的连续消息

与频道 Super-Agent 无关、对所有会话类型生效，见
`docs/design/2026-12-12-wecom-topic-post-sessions.md` 的「同一会话里的连续消息」。

## 已知限制

- 频道能力仍标注「灰度中」，接口可能变更
- 跨频道引用不做（企微没有跨会话引用 ID）；同频道内回复已覆盖
- Router 的「建专属跟进群」在企微无对应能力（平台不允许机器人建群/建频道）
- 工单号与 core superagent 的 Ticket 分属两套存储，未做联合查询
- 被入口裁决改投到工单帖的任务，要在工单帖里发 `/stop` 才能停（命令不参与路由，
  在入口频道发找不到它）
