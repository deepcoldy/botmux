# 查看任务等待原因

飞书流式卡片、Dashboard 会话表格与看板，以及 `botmux observe` 共用当前会话的等待投影。
隐藏终端输出时，等待原因和下一步提示仍然可见。

| 原因 | 用户看到的含义 | 依据 |
| --- | --- | --- |
| `host_memory` | 等待主机资源 | 当前请求的 worker 内存准入拒绝 |
| `activation` | 等待激活 | 会话处于待办池，尚未启动 |
| `previous_turn` | 等待上一轮结束（含下方三种精确投递状态） | 当前卡片绑定的请求仍在等待自己的执行轮次 |
| `cli_start` | 等待 CLI 启动 | 活 worker 的原生输入尚未就绪，运行状态为启动中 |
| `workspace` | 等待工作区准备 | 工作区创建或提交选择仍在进行 |
| `repository` | 等待选择工作目录 | 选仓流程尚未完成 |
| `model_capacity` | 等待模型容量 | 当前轮次的原生容量队列信号 |
| `model_limit` | 等待模型额度恢复 | 当前 CLI 的限流状态，尚未到可重试时间 |
| `tool` | 等待工具执行完成 | 当前轮次、当前 worker 的工具启动事件 |
| `user_input` | 等待你的选择 | 原生交互卡片仍有效 |

卡片提供对应提示；停止、打开终端、选仓和交互选择沿用现有入口。
TRAE 模型容量排队的卡片展示仍受 `dashboard.modelQueueNotify` 开关控制；状态接口保留可验证的容量等待事实。
没有可靠信号的执行阶段维持未知，不根据缺少输出、耗时或旧屏幕推断模型思考或任务失败。

## `previous_turn` 的三种精确投递状态

`previous_turn` 不再用一句笼统的「排在前一轮之后」暗示 Botmux 另设阻塞队列。投影同时读取两类、且只有展示用途的信号：
`ds.typeAheadPromptTurnIds`（worker 在**实际写入前**上报 `type_ahead_queued` 的轮次集合，继续服务 prompt-context sidecar）与
`ds.typeAheadDeliveryByTurnId`（实际写入完成且未明确失败后，worker 才上报的 `type_ahead_delivered` 回执）。
每次物理写入另有 opaque `writeId`：queue 与 delivered 必须匹配当前 token；同一 turnId 的重试、attemptless 重写或 replacement worker replay 产生新 token，
其 pre-write 观察会立即使旧回执失效，不能继承此前的 delivered。只有队列观察而没有当前 token 的完成回执时一律保持 Pending；
回执携带当次实际写入通道，不从会话冻结的 RPC 偏好推断。带 `dispatchAttempt` 的 durable attempt 还在 queued、delivered、drop 和 queue snapshot 中携带精确 attempt 身份；
无法匹配当前 attempt 的旧事件会被忽略，不能改写新 attempt 的 writeId、sidecar 或卡片状态。
整个投影不改变调度、写入、重试或持久化。

`waiting.dispatch` 为 `{ state, cliId? }`，`state` 取值：

| `state` | 飞书卡头 / Dashboard 标签（中 / 英） | 飞书正文提示（中 / 英，`{cliName}` 为实际 CLI 显示名） | 判定依据 |
| --- | --- | --- | --- |
| `pending` | 待发送（Pending） / Pending dispatch | 当前 Turn 执行中，就绪后自动发送至 {cliName}。 / Active turn in progress; will dispatch to {cliName} when ready. | 目标 turn 尚无 `type_ahead_delivered` 回执；可能仍在 Botmux 缓冲，也可能已观察 `type_ahead_queued`、正在预检或写入，但未取得完成证据 |
| `steer` | 已送达 CLI（Steer） / Sent to CLI (Steer) | 已发送至 {cliName}，将在当前 Turn 间隙 Steer 介入或顺序执行。 / Sent to {cliName}; will steer into the active turn or run next. | 队列项仍存活且已取得完成回执；实际 RPC/runner 回执 `steer: true`，或适配器写入 CLI 具备已核实的忙时 Steer/合并管线 |
| `queued` | 已送达 CLI（Queued） / Queued in CLI | 已发送至 {cliName}，将在当前 Turn 结束后执行。 / Sent to {cliName}; will run after the active turn finishes. | 队列项仍存活且已取得完成回执；实际串行 runner/RPC turn，或适配器写入 CLI 按自身轮次队列在当前 Turn 结束后排空 |

Steer / Queued 的 CLI 分组以仓库内适配器的真实能力定义为准（`src/core/wait-dispatch.ts` 是唯一分类出口）：

- **Steer**：适配器写入的 `codex`（0.134+ 忙时投递为 active-turn steer，见
  `docs/design/2026-05-28-codex-type-ahead-steer-design.md`）、`codex-app`（App runner 有序 turn/steer 契约）、
  `claude-code` 及其同血统家族 `seed` / `relay` / `genius`（忙时输入可在工具调用间隙折叠进当前 Turn，
  也可顺序作为后续轮次执行；见 `src/services/claude-transcript.ts` 的 `isMidTurnAbsorbedQueuedCommand`
  与 `src/services/bridge-turn-queue.ts` 的 absorbed/独立轮次分流）；另有已核实 active-turn 合并的 `grok` 与 `dsh-tui`。
  任意 CLI 的实际 RPC / runner 回执若 `steer: true`，也归入 Steer。
- **Queued**：`antigravity`（`agy` 队列在 Turn 结束时排空）、`doubao`（Doubao 自身发送队列）、
  实际适配器写入的 `traex`（页脚 `Queued for next turn` / `Send after tool call`，即使启动时曾请求 RPC）、
  `coco`（TUI 队列出队时才写 transcript user 事件）、`pi` / `oh-my-pi`（每条消息独立轮次，不合并）；
  实际 RPC `sendTurn` 或串行 runner 回执（`steer: false`）也归入 Queued。
  其余未知或未声明 Steer 通道的适配器写入 CLI 默认归入 Queued（保守承诺「当前 Turn 结束后执行」）。

`type_ahead_queued` / `type_ahead_delivered` / `type_ahead_turn_dropped` / `type_ahead_queue_snapshot` 边沿会触发一次仅展示用的
waiting 扇出（Dashboard 补丁 + 卡片重绘），让 Pending → Steer/Queued 的切换不必等待 12 秒定时刷新；
drop、promote 与 reconcile 会同步清理对应回执；新物理写入的 token、队列项离开后的重新注册及无 token 的旧协议观察也会使旧回执失效，
迟到回执不能复活已终止或新一代写入的投影。无法确认 turn→target 归属的 promoted 不修改任何卡片目标。该扇出失败只记调试日志，不影响消息处理。

## 飞书补充消息明细

Codex App、Codex CLI、TraeX 与 Claude Code 家族（`claude-code` / `seed` / `relay` / `genius`）在任务运行时收到普通追加消息，会在原进展卡展示最近一条投递状态。更早的记录折叠显示，每个投递目标保留最近五条。序号用于辨认消息，排队总数仍取自会话队列快照。群卡只显示时间、序号和状态。私聊可额外显示最多 20 个字符的消息预览，预览取自飞书文本，与发给 Agent 的输入分开。

![私聊收起和群聊展开时的投递区域示意](assets/message-delivery-preview.png)

实际写入完成后，支持插入的通道显示「已写入 CLI，等待本轮确认」，串行通道显示「已排队，将独立执行」。Codex App 的 `/queue` 仍然独立执行。只有与本次投递精确配对的原生插入确认才显示「本轮已接纳」。批量插入会逐条关联展示结果，非末条只更新卡片，不额外发送聊天确认。明确拒绝后显示「未插入本轮，已排队」，由原队列继续处理。结果不明时请勿重复发送。接纳仅说明运行端已收到消息，无法保证先前执行的操作已停止。

Claude Code 家族没有同步的插入 RPC：transcript 以中途 `queued_command` 记录消费该输入时显示「本轮已接纳」。普通 host 由 `absorbedIntoTurnId` 标识；Monitor/后台 wake 提升分支为保持回复路由不变，改由仅用于展示的 `claudeTranscriptFoldedIntoRunningTurn` 证据标识。普通 user 记录开始独立轮次时显示「已另起一轮处理」；不会出现「正在尝试插入本轮」或「未插入本轮，已排队」。

接收端会自动重试的 durable attempt 保持非终态，并等待新 attempt 的结果；只有已确定不再自动重放的同一 attempt 退休时才显示发送失败。

仅在收到对应未提交消息的 `queued_removed` 回执时显示取消成功。卡片不提供手动插入或取消操作。视图只存在于当前 worker 代次的内存中，按会话和投递目标隔离。显示状态不影响重试、恢复、投递和原有的等待判定。

本机 Codex App 会话卡的「更多操作」可以设置普通跟进消息的默认行为。未设置的会话沿用「引导」，新消息在当前轮允许追加时尝试加入。「排队」会让忙时收到的新消息在当前轮结束后独立执行，空闲时直接开始。偏好按会话保存，已接纳或已排队的消息保持原样。启用了串行策略的群继续按群规则排队，`/queue` 仍可指定单条消息独立执行。

从「排队」切回「引导」后，新消息可以追加到符合条件的当前轮，即使这轮是在「排队」模式下开启的。对于已允许引导的普通机器人跟进消息，会话的「排队」设置同样生效。显式 `@steer` 继续遵循原有的群规则和权限检查。

替身追问默认逐条执行。可在「Bot 配置」的替身设置中为单个机器人开启「合并同一人的替身追问（Codex App）」(`codexAppSubstituteSteer`)。开启后，同一提问人在同一会话连续 @ 同一位被替身人时，若上一轮仍可接收引导，新消息会追加到该轮，合并后只对最后一条消息给出最终答复。换提问人、换被替身人或改为直接询问机器人时，分别执行。无法确认身份、会话设为排队或群启用串行输入时，替身追问也会排队。

如需在群里交替 @ 助手和被替身人，可再开启「允许助手与替身追问合并」(`codexAppMixedSubstituteSteer`，默认关闭)。同一会话中，同一提问人可以先 @ 助手再 @ 张三，也可以先 @ 张三再 @ 助手。当前轮首次提及的替身目标会保留到本轮结束，所以「@张三 → @助手 → @李四」中李四的问题另起一轮。两者同时被 @ 时沿用已有路由。独立话题、群串行和会话排队仍然生效。

## 时间和失效

`waiting` 包含 `reason`、`sinceMs`、`observedAtMs`、`elapsedSeconds`，`previous_turn` 另带可选 `dispatch`。
`sinceMs` 是本轮首次观察到当前原因的时间，界面显示「已等待 N 秒」（英文 `Waiting Ns`），不把整轮运行时间当作当前等待时间。
首次观察的一拍 `elapsedSeconds` 为 0 时，卡片与 Dashboard 只显示状态/提示文案，不拼接「已等待 0 秒」前缀。
新轮次、worker generation 或派发尝试变化会重新计时。原因变化、执行恢复和会话关闭会撤销旧等待；
`capture_identity` 推进到卡片绑定的目标轮次后，`previous_turn` 投影立即消失。
Dashboard 的已挂载等待行共享一个秒级视图时钟，没有新会话事件也会推进，最后一行卸载后停止。
飞书卡片对 usage 与 waiting 分别判断刷新资格，但共享既有 12 秒有界 PATCH 调度槽；等待专用刷新复用用量缓存，不强制读取 transcript。
这些记录仅用于展示，不写入持久 Session，不改变调度、权限、重试或恢复行为。重启后没有旧时间证据时重新观察。

跨进程兼容：`normalizeSessionWaiting` 只接受已知原因与合法时间戳；`dispatch` 为可选字段，
旧 daemon / 旧快照下发的 `previous_turn`（无 `dispatch`）仍回退到通用「等待上一轮结束」文案；
新 daemon 配旧 worker 时没有 `type_ahead_delivered` 回执，因此保守保持 Pending，不把 pre-write 观察误当送达；
新 daemon 下发的额外字段对旧 `botmux observe`（JSON 输出）无破坏。

`botmux observe --session <id>` 的 `waiting` 字段只有在 daemon 返回已知实时状态时才出现（含 `dispatch` 结构化状态）。
关闭、查询失败和无可靠等待原因时不返回旧值。Dashboard 的增量推送使用 `waiting: null` 清除此前的等待提示。

## 验证

行为用例覆盖三种投递状态（只有 pre-write 队列观察、write 未决、untouched、ambiguous 或 stale generation → Pending；
same-worker durable retry、attemptless/legacy 写入与 replacement worker replay 使用新 `writeId`，不得继承旧 delivered；
实际 RPC steer / 具备合并管线的适配器写入 → Steer；串行 RPC turn、RPC 启动失败回退后的适配器写入及其它
Queued CLI → Queued）、`elapsedSeconds` 0 与 >0 的文案拼接、capture 推进与非 working 清除、
drop/promote/reconcile 的回执清理、跨进程 normalize 对 `dispatch` 的保留与旧载荷回退、卡片中英双语渲染、
Dashboard 表格/看板与 observe 投影一致。
浏览器用例加载实际 Dashboard React 页面，使用模拟 SessionRow 验证可见等待内容；截图不包含真实会话或用户数据。
