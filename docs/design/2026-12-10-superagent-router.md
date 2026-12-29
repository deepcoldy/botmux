# Super-Agent（全局单入口路由 + 订阅直通 + Handback）设计

日期：2026-12-10
参考架构：DeepSeek Harness《Exploring Super-agent Design: Towards a More Autonomous Agent System》（`dsh-superagent`）

## 1. 背景与目标

传统单会话模式在并行任务超过 3–5 个时会迅速击穿人类注意力。本设计在 botmux 内实现「**单全局 Agent 入口 → 隔离的子订阅 Agent Thread**」双层架构：

- **控制面（Global Router）**：用户只需持续与同一个全局 Bot 对话（DM 或配置的全局入口群），由全局 Router 维护全局任务表、语义分派新任务或追问，不在全局会话里堆叠长耗时执行上下文。
- **执行面（Worker Thread）**：每个独立业务任务（`Ticket`，编号 `T-1, T-2, …`）拥有隔离的飞书子 Thread 与独立 CLI 会话（同 Bot 或跨 Bot 均可），生命周期与底层 CLI Session 解耦。
- **快慢双路径**：
  - **Fast Path（Pass-Through，0 Router 模型成本）**：引用全局回执/进展卡（`anchor_msg`）、带 `#T-N` 显式标签、命中已订阅的外部 Thread，或显式开启的单活跃工单粘性窗口，由 daemon 直接投递到对应子 Thread，不唤醒全局 Router。
  - **Slow Path（Router Eval）**：无确定性命中时进入全局 Router 会话，按 Inline vs Spill 原则仅注入最近活跃 Ticket 摘要表，由 Router 决定 `route --new`、`route --ticket` 或直接答复。
  - **双向闭环**：子 Worker 通过 `botmux superagent relay` 回传全局入口并自动登记新消息为 `anchor_msg`（用户引用即续接 Fast Path）；越界消息通过 `botmux superagent handback` 退回全局 Router 重路由（带单消息退回上限防死循环）。

## 2. 配置与开启方式

默认关闭（`superAgent` 缺省或 `enabled !== true` 时零行为变化、不创建 SQLite 文件）。可通过 `/botconfig set superAgent` 热更新：

```text
@机器人 /botconfig set superAgent {"enabled":true,"includeDm":true,"defaultWorkerChatId":"oc_xxx"}
```

常用字段：
- `enabled`：总开关（默认关）
- `globalScope`：`allowlist`（默认，仅私聊 + `globalChatIds`）或 `all_chats`（任意群均支持接入全局 Router；非白名单外部群**严格仅对 Bot Owner 生效**，非 Owner 发言不直通、不注入私有工单表、不允许调用管理 CLI）
- `includeDm`：私聊是否作为全局 Router 入口（开启时默认 `true`）
- `globalChatIds`：显式配置的全局 Router 群列表（`oc_...`）
- `excludedChatIds`：显式排除的群列表（`oc_...`），即使 `all_chats` 模式下也不进入全局 Router
- `finalOnlyOriginChats`：只交付最终结果的来源会话列表（`oc_...`，默认不配置）。命中时该来源会话不再发送路由回执卡、显式/自动/较早回合 relay 卡片或直通回执；Worker 的完成结果改为结构化内部完成事件注入 Router 会话，由 Router 汇总后只向来源会话交付最终结果与必要的关键状态/阻碍说明。内部完成事件与失败通知持久化到 SQLite，注入失败后台重试，发送前拦截 stale、工单已关闭或被新回合覆盖的结果
- `defaultWorkerChatId`：子 Agent Thread 的默认承载群（未配时落在当前群/入口）
- `defaultWorkerAppId`：默认执行 Worker Bot（未配时用本 Bot 隔离 thread 会话；配为其他 Bot 时走本机 host HMAC IPC，绝不跨应用复制 `ou_`）
- `maxInlineTickets`：注入 Router 上下文的活跃工单上限（1–50，默认 12）
- `maxHandbacksPerMessage`：单条消息最大 Handback 次数（1–5，默认 2）
- `stickySingleActiveWindowMs`：可选单活跃工单粘性直通窗口毫秒数（默认 0 关闭）
- `routerPrompt`：追加或替换内置路由提示（最多 4000 字符）
- `routerPromptMode`：`append`（默认，追加为「用户附加路由规则」）或 `replace`（用 `routerPrompt` 替换内置静态路由提示；动态工单表、默认承载群与 finalOnly 提醒仍保留，replace 时必须配置 `routerPrompt`）

## 3. 核心模块与持久状态

- `src/core/superagent/model.ts`：纯配置校验、`#T-N` 标签解析、入口面判定。
- `src/core/superagent/store.ts`：`<dataDir>/superagent.sqlite`（WAL 模式，按 `router_app_id` 分区），含 `sa_ticket_seq`、`sa_tickets`、`sa_subscriptions`（N:M）、`sa_routing_events`（幂等去重 + Handback 计数）、`sa_external_turns`（外部请求投递/结果状态）、`sa_internal_completions`（finalOnly 内部完成事件持久重试）与 `sa_failure_notices`（finalOnly 失败通知队列）。
- `src/core/superagent/router.ts`：纯路由判定引擎（F1 标签 / F2 引用锚点 / F3 外部订阅线程 / F4 可选粘性 / Slow Path）与 `<botmux_superagent_router>` / `<botmux_superagent_worker>` 上下文渲染。
- `src/core/superagent/service.ts`：入站直通编排、CLI 执行器、同机跨 Bot 投递（`/api/superagent/worker-deliver`）与回传（`/api/superagent/router-callback`）。
- `src/cli/superagent-command.ts` + `src/cli.ts`：`botmux superagent route|relay|handback|subscribe|unsubscribe|list|show|close|status|guide`。

## 4. 影响面评估

- **默认关闭零回归**：`superAgent.enabled !== true` 时，入站路径、DM `p2pMode` 路由、提示注入、`superagent.sqlite` 落盘全部跳过。
- **跨应用身份隔离**：跨 Bot 投递不传递来源应用的 `open_id`，遵循 botmux 身份边界铁律；会话内 CLI 走 `sessionCliIpcAuth` 轮换 capability 鉴权，沙箱会话同样可用。
- **与斜杠命令、配额、多端兼容性**：入站直通位于斜杠命令分类与 `enforceMessageQuotaForCliInput` 之后，绝不绕过鉴权/配额或劫持管理命令；复用的 `deliverOwnerBatchTurn` 同时兼容 PtyBackend / TmuxBackend 及各类 CLI。

## 5. 投递恢复、防环与身份不变量

- **入站事件租约**：`sa_routing_events` 在认领时保存完整恢复载荷，交接成功后清除。daemon 启动立即回收上一轮 `admitted`，运行中只回收到期租约；没有恢复载荷的历史行安全落 `failed`，不盲目重放。`leaseOwner + leaseAttempt` 标识持久所有权，原在途 daemon 在每次 `await` 返回后、镜像/回执/settle 前必须重新确认，失去租约后不得再产生用户可见副作用。任何下游已接受输入后的记账异常都保持 `handled`，不得回落普通管线形成第二个用户回合。
- **稳定回合幂等**：所有 Super-Agent 投递使用稳定 `sa-* turnId` 并加入现有 ordinary-turn Worker 去重协议；`deliverOwnerBatchTurn` 在进程内去重，并仅把 Worker 的持久 commit 收据作为跨重启的已交接证明，崩溃重投不得重复注入。无话题根的 chat-scope adopt 使用独立 `sessionId + turnId + workerGeneration` 收据，不回退到陈旧 Lark root。多目标直通逐工单记录已交接集合，部分失败只补投剩余目标。
- **Handback 两阶段结算**：先原子预留单消息与同工单预算，Router 接受后再结算；失败或启动清扫释放预留。省略/伪造 `sourceMessageId` 不能绕过同工单硬顶，跨工单重路由通过 `originMessageId` 继承同一原始消息链路。
- **外部请求分相与隔离**：`dispatching` 只恢复投递崩溃窗口，`accepted` 表示已交接并等待结果；后者超时落 `failed`，不自动重复执行。存储键按 `routerAppId` 命名空间化，调用方同号 `requestId` 不串答；relay 只结算其精确 `workerTurnId` 对应请求，关单立即失败挂起请求，迟到的真实结果仍可结算已超时但已交接的请求。`sa_relay_receipts` 持久化 `sessionId + turnId`，配合稳定飞书 UUID，显式/自动 relay 跨重启不重复发卡。
- **身份与归属**：管理命令只在已认证 Router 入口面执行，Owner 判定使用精确回合 caller，不回填可变 `lastCallerOpenId` 或 session Owner。relay/handback 只接受精确 Worker thread/session 绑定；跨 Bot 同号 `T-N` 以绑定中的 `routerAppId` 为准，接收端再次校验。adopt 在单个 SQLite 事务内校验 session/thread 唯一绑定，同 Router 换 session 复用原工单，其他 Router 的活跃绑定 fail closed；通过 `resumeClosedSessionId` 恢复原会话，禁止按锚点新建替代会话。
