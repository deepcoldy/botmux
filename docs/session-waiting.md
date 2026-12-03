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

`previous_turn` 不再用一句笼统的「排在前一轮之后」暗示 Botmux 另设阻塞队列。投影只读取 daemon 已有信号
`ds.typeAheadPromptTurnIds`（worker 上报 `type_ahead_queued` 的轮次集合，见 `src/core/type-ahead-prompt-queue.ts`）
与该会话冻结的 CLI 启动模式，是纯展示层投影，不改变调度、写入、重试或持久化。

`waiting.dispatch` 为 `{ state, cliId? }`，`state` 取值：

| `state` | 飞书卡头 / Dashboard 标签（中 / 英） | 飞书正文提示（中 / 英，`{cliName}` 为实际 CLI 显示名） | 判定依据 |
| --- | --- | --- | --- |
| `pending` | 待发送（Pending） / Pending dispatch | 当前 Turn 执行中，就绪后自动发送至 {cliName}。 / Active turn in progress; will dispatch to {cliName} when ready. | 卡片绑定的 `target.turnId` 尚未进入 `ds.typeAheadPromptTurnIds`：请求仍在 Botmux 待发缓冲，worker 尚未上报 `type_ahead_queued` |
| `steer` | 已送达 CLI（Steer） / Sent to CLI (Steer) | 已发送至 {cliName}，将在当前 Turn 间隙 Steer 介入或顺序执行。 / Sent to {cliName}; will steer into the active turn or run next. | 已进入 `typeAheadPromptTurnIds`，且 CLI 具备原生忙时输入/Steer 通道 |
| `queued` | 已送达 CLI（Queued） / Queued in CLI | 已发送至 {cliName}，将在当前 Turn 结束后执行。 / Sent to {cliName}; will run after the active turn finishes. | 已进入 `typeAheadPromptTurnIds`，但 CLI 按自身轮次队列在当前 Turn 结束后才排空 |

Steer / Queued 的 CLI 分组以仓库内适配器的真实能力定义为准（`src/core/wait-dispatch.ts` 是唯一分类出口）：

- **Steer**：`codex`（0.134+ 忙时投递为 active-turn steer，PTY 桥与 JSON-RPC 引擎均支持，见
  `docs/design/2026-05-28-codex-type-ahead-steer-design.md`）、`codex-app`（App runner 有序 turn/steer 契约）、
  `traex` 仅在会话冻结的 RPC 输入模式下（`ds.initConfig.codexRpcInput === true`，策略见
  `src/services/codex-rpc-input-policy.ts`）；`claude-code` 及其同血统家族 `seed` / `relay` / `genius`
  （忙时输入被 CLI 原生输入管线立即接收并按顺序作为后续轮次执行，Steer 文案的「或顺序执行」覆盖该形态）；
  另有仓库注释已核实存在 active-turn 合并的 `grok` 与 `dsh-tui`。
- **Queued**：`antigravity`（`agy` 队列在 Turn 结束时排空）、`doubao`（Doubao 自身发送队列）、
  普通 PTY 模式的 `traex`（页脚 `Queued for next turn` / `Send after tool call`）、
  `coco`（TUI 队列出队时才写 transcript user 事件）、`pi` / `oh-my-pi`（每条消息独立轮次，不合并）；
  其余未知或未声明 Steer 通道的 CLI 默认归入 Queued（保守承诺「当前 Turn 结束后执行」）。

`type_ahead_queued` / `type_ahead_turn_dropped` / `type_ahead_queue_snapshot` 边沿会触发一次仅展示用的
waiting 扇出（Dashboard 补丁 + 卡片重绘），让 Pending → Steer/Queued 的切换不必等待 12 秒定时刷新；
该扇出失败只记调试日志，不影响消息处理。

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
旧 daemon / 旧快照下发的 `previous_turn`（无 `dispatch`）仍回退到通用「等待上一轮结束」文案，
新 daemon 下发的额外字段对旧 `botmux observe`（JSON 输出）无破坏。

`botmux observe --session <id>` 的 `waiting` 字段只有在 daemon 返回已知实时状态时才出现（含 `dispatch` 结构化状态）。
关闭、查询失败和无可靠等待原因时不返回旧值。Dashboard 的增量推送使用 `waiting: null` 清除此前的等待提示。

## 验证

行为用例覆盖三种投递状态（未入 `typeAheadPromptTurnIds` → Pending；已入 + Steer CLI / RPC-traex → Steer；
已入 + Queued CLI / PTY-traex → Queued）、`elapsedSeconds` 0 与 >0 的文案拼接、capture 推进与非 working 清除、
跨进程 normalize 对 `dispatch` 的保留与旧载荷回退、卡片中英双语渲染、Dashboard 表格/看板与 observe 投影一致。
浏览器用例加载实际 Dashboard React 页面，使用模拟 SessionRow 验证可见等待内容；截图不包含真实会话或用户数据。
