# 外部看门狗的受控失败恢复

Botmux 提供失败恢复原语，外部管理员进程负责错误分类、轮询和退避。接口不自行安装或启用看门狗，也不改变普通对话、手动 `/retry` 或已有定时任务。

## 接口与身份

`controlled_failure_recovery_v1` 声明本构建包含这组能力；实际 daemon 是否可用仍须查询接口。以下接口仅接受既有宿主 IPC 鉴权，Worker capability、会话 Owner 和客户端自报的用户身份均不能授权恢复。

- `GET /api/sessions/:sessionId/failure-recovery`：返回最近失败的 `turnId`、`failedAt`、`originalTurnId`、`actorBound` 和恢复回执。不会返回任务正文、用户身份或凭据。
- `POST /api/sessions/:sessionId/failure-recovery`：请求必须恰好包含 `turnId`、`failedAt`、`requestId`、`mode`。`mode=retry` 使用原会话的准确输入；`mode=fresh` 确认旧进程关闭后，在原群和话题建立新的原生上下文，并重新装配 Runtime 输入。

```json
{"turnId":"om_example","failedAt":"2026-10-16T00:00:00.000Z","requestId":"watchdog-example","mode":"fresh"}
```

容量失败的 GET 响应通过 `capacityReplayVersion: 1` 声明统一重放能力。看门狗可对任何来源提交
同样的失败轮次引用。daemon 只重放有准确输入、原会话和原回复位置的容量失败。
原轮具有个人身份时，继续按既有权限重新校验；原轮无个人身份时，继续按原 Bot 会话运行，
也不会通过回复根另取委派。定时容量恢复使用 `mode=retry`。准入时核对原期次、冻结的授权定义与当前权限，
取消时撤销尚未派发的续跑许可。
对于有原始飞书消息的容量补跑，本地 stdio MCP 还会收到 daemon 提供的
`failedTurnOrigin`，包括原消息和群 ID。插件可据此核对原话题和业务记录。当前执行、
发送回执和权限检查继续使用补跑轮次，远程 MCP 头不传此字段。
旧记录只有原身份且能核验时才沿用
既有恢复方式。历史上未保存准确输入或原位置的轮次继续走人工处理。

两种容量恢复模式都会核对原轮送达。已确认最终答复、部分发布或发布结果未知会阻止模型重跑。
定时私聊的接收人路由或回执读不到时，保留送达未知状态。带准确回执指纹的限流提示可随原有发送流程完成。新的特权入口沿用请求 ID 去重、
原逻辑轮次和并发栅栏。外部工具仍负责其业务写入的幂等及回执；派发去重不会把第三方系统上的
任意业务动作变成恰好一次。

原生 `limited` 帧只产生带 `limitedSnapshot` 的临时观察，不等于失败终态。CLI 离开限流状态或同一轮次成功完成后，未被认领的观察会失效；恢复接口在派发前还会重新检查实际限流状态，防止没有后续屏幕帧的自行恢复被重放。已经持久化恢复回执的记录保留，迟到的成功／失败终态不能抹掉派发栅栏；真实失败终态也不会因屏幕状态改变而被清除。

原轮次显式绑定到其他应用的身份会被拒绝，不能退回回复目标元数据来改写 App ID。回复目标的真人证据只有在原会话行归属与当前 Bot 一致时才可使用。

恢复派发使用独立 turn；同一逻辑任务的 `originalTurnId` 不变。看门狗应据此限制整个任务的恢复次数，而非按新 session 重新计数。新生 turn 的授权来源明确标记为恢复或定时创建者，不能借此取得要求刚发生真人操作的管理能力。

恢复轮次的回复位置和发起人保存在按 turn 索引的 `replyTargets` 中。只有群级会话使用可移动的 `currentReplyTarget`；话题会话不写入该游标。任务输入与准确派发的 `lastCliInputTurnId` 同次保存和恢复，失败终态及限流观察只读取完全匹配的输入快照。新的真人或定时输入替换该快照后，迟到终态不能把新输入绑定到旧身份；没有准确轮次的输入不获得自动恢复资格。

人工 `/retry`、限流重试卡和失败重试卡只继承原轮次的回复位置，不继承发起人身份。派发与路由暂存处于同一个同步事务：拒绝或抛错时恢复两个路由索引及裁剪水位，并重新持久化，包含 fork 前置写入已落盘的情况；容量满载和连续拒绝不能驱逐真实轮次。只有真实准入后才更新输入归属、冷却和卡片状态。

人工冷启动按 `onAdmission` 的实际结果判断，不能把 `forkWorker` 的“已处理”布尔值当作接单成功。设备冻结及内存不足时不留下异步试探性重入，直接保留人工重试机会；已有 transfer／activation 队列接管的 deferred 输入仍保留其路由。`/quote` 冷启动与热 worker 使用同一个准确 turnId，派发拒绝时不记录为新输入。

## 并发与回执

同一 Bot 的原生 mutation gate 串行化生命周期变更。新 IM 在等待 gate、关闭旧进程和准备工具身份期间到达时，会取消过期恢复；已有新输入、排队输入、运行中的任务或原生恢复同样拒绝重投。仅在最终同步检查通过后接受 Worker 输入。

在关闭或发送前先持久化 `attempting`。同一失败只接受一个请求；相同 `requestId` 重取回执，不重复派发。不同请求 ID、变化的失败引用或 mode 不可覆盖已有请求。关闭残留、崩溃或 IPC 结果不确定时保留 `dispatch_unknown`／`attempting`，不能通过换 ID 重试。

- `accepted`：Runtime 接受了恢复派发，不证明模型完成、工具成功或飞书最终回复。
- `cancelled`：新输入取消了旧恢复，不再提交原任务。
- `attempting`、`dispatch_unknown`：需要核对真实执行，禁止盲目重投。

远程 backend、adopt、退休工作区及专用 principal lane 不通过这个会重建本地生命周期的入口；普通会话的既有机制不变。新上下文保留原话题、工作区、冻结配置和任务输入，不复用损坏的 CLI resume ID。旧会话及回执保留供审计。

干净恢复的新会话会落盘原 Bot 的应用归属和话题路由，并与正常 fork 复用同一套启动配置继承：CLI 配置目录、模型后端变体、沙箱存储／路径／网络决策和工作区准入约束均保留；可变配置对象独立复制。既有 Owner 元数据和原任务发起人各自保留，不把 Owner 当成本轮工具使用者。

Codex CLI 恢复后的启动判断只使用底部空输入框及原生已初始化状态栏。自定义 `status_line` 省略目录和 Context 时，完整且唯一的 `thread-id` 也可证明初始化完成；截断、路径内或含歧义的 UUID、loading、容量等待和后续对话框不作为这项证据。这只解除启动等待，不构造新任务或任务完成事件，也不补造原始发起人身份。

## 验证边界

定向测试覆盖宿主 HTTP 鉴权、客户端身份注入拒绝、双用户／Owner 区分、限流快照、输入竞态、权限撤销、并发、重启后的回执和关闭残留。测试与构建不等于已经部署；真实模型、受保护工具和消息回执仍需在目标 Runtime 验收。

## 发布中断后的普通任务续跑

本地 tmux 的普通 Codex TUI 任务在原生会话确认收到了当前真人输入后，保存 `Session.deploymentContinuation`。记录只包含原 turn、原生会话 ID、发起人和 worker generation，不保存或重放原任务正文。输入必须具有明确的普通交互分类；durable-primary、带 attempt／at-most-once 的输入、adopt、RPC、专用 principal lane、共享工作区准入与其他持久任务所有者保持各自恢复协议。

重启时，仅当后端明确不存在、记录不超过一天、会话仍有效且原发起人仍有对话权限，才先持久化 `claimed` 再启动 worker。后端存活时只重连；探测不确定时不提交续跑。worker 必须恢复相同的原生会话，并从对应 transcript 确认仍有未完成工作，才发送现有的检查点续跑指令。身份使用原发起人，来源标记为 `failed_turn_recovery`；它不代表一条新的真人管理指令。已完成或原生中止的任务不再次执行，fresh fallback 不携带旧恢复指令。

检查点及人工取消使用同一执行身份：新的准入回合阻止旧执行回执；首个空闲提示撤销准入标记后，使用当前 worker 重新发布的 `managedTurnOrigin`，并尊重其中显式缺失的身份。冷恢复尚未发布实时身份时，仅允许匹配持久 `claimed` 的回复目标及原发起人。普通历史回复目标、仅含策略权限的 origin 都不能建立恢复权，话题首轮也不要求存在回复根。

新输入、停止和准确的终态撤销旧恢复权。原生透传、命令注入和卡片自定义输入都先在 daemon 持久取消，再由 worker 清除尚未投递的恢复指令；卡片输入仍等待 IPC 回执，发送失败时释放卡片处理标记。Web 终端输入也须先取得 daemon 的持久取消回执，才转发按键。普通元数据写不能复活旧记录；恢复等待资源与 worker IPC bootstrap 后重新检查认领是否仍有效。明确未派发的拒绝／异常释放认领；IPC 已尝试而结果不确定时保留 `claimed`，不跨重启盲目再次提交。原生确认接收续跑后回到 `running`，允许后续发布继续同一任务。

这条链路由 Botmux 自身的会话恢复驱动，不依赖外部看门狗伪造 `lastFailedTurn`。旧版本没有保存的发起人／原生接收证据不能补造。验证包含 SQLite 重载、撤销与迟到回执、恢复并发、真实 worker 配合隔离假 CLI；尚不能替代目标 Runtime 上的发布中断与真实业务交付验收。

## 恢复后的执行与交付结果

新的恢复回执包含宿主创建的 `resultId`；新恢复的 POST 成功响应也直接返回该字段，旧记录缺省时保持可选。GET failure-recovery 的 `outcome` 提供同一恢复请求的执行、正文和附件状态，原有 `recovery.state=accepted` 保持 Runtime 接受派发的含义。

- `queued` / `running`：尚未取得执行终态，或原生执行已开始。
- `delivery_pending`：执行已完成，但正文或附件尚未完全确认。
- `delivered`：执行完成，且实际投递方确认整组效果已完成。
- `failed` / `cancelled`：执行失败或已取消，发送了故障通知也不会变成成功。
- `needs_review`：派发或投递结果不确定，需要核对，不能据此重跑原任务。
- `completed_suppressed`：执行结束并明确没有对外回复，与已发送区分。

正文和附件各自保存已确认的消息 ID；部分投递不会丢掉已经送达的正文或重复计算文件。正文是否发布仍不确定时，后续仅有附件的 partial 不会把正文 unknown 清除；只有对应正文证据或完整收据才能解决该不确定性。旧版本恢复没有 resultId 时返回未跟踪状态，不推断历史成功。

结果记录仅包含状态、时间和回执，不保存正文。元数据目录位于宿主保护的 `.dashboard-secret.recovery-outcomes`。它不创建新的模型/工具重试：checkpoint 续跑及有界 provider 重试沿用现有恢复机制，回复重试沿用现有发送与 outbox 路径。

显式 `botmux send --response-kind final`、隔离 CLI 收据与 transcript 投递均接入同一结果记录。显式发送先标明附件数量，并把该预期一并保存在 final ledger snapshot 供 replay 使用；附件完成后按同一 turn/messageId/responseKind 更新既有 primary marker 的整组收据，不追加竞争行，尾部附件载体仍保留独立记录。缺少附件证据的 legacy/replay marker 只记为不确定，不回退推断整组 delivered。跨群、跨话题及其它 detoured final 不结算原会话结果。临时归档写入故障会保留宿主保护的收据事件，恢复后只补写状态，不重新发送内容或重跑任务。代际变化保留已确认的消息 ID；部分或未知投递不会被后来的空输出覆盖。

既有 provider recovery continuation 沿用同一个 `resultId` 和 canonical recovery turn，并按零起点的 `recoveryAttempt` 编号接入新的精确 currentTurnId。新 continuation 的 started 会接续执行状态，旧 attempt 的迟到 terminal 不得覆盖新 attempt；续跑终态先于 started 回放时同样等待先决事件。这个过程只关联执行与交付事实，不增加任何模型或工具重试。

归档与事件日志同时不可写时，daemon 保留待落盘的元数据并周期重试，查询结果显示 `needs_review`。存储恢复后补写收据；如果在两处都未能落盘时进程丢失，无法保证收据跨进程恢复，结果保留未确认状态，不能据此重跑原任务。
