# 执行中会话容量控制

执行中会话容量控制是默认关闭的、基于 Bot 自有 SQLite 会话存储的执行准入机制。它不把 `Session.status=active` 或常驻 worker 当作执行名额。

## 配置

`config.json` 的全局默认与 `bots.json` 单个 Bot 的配置都使用 `executionConcurrency`。Bot 配置按字段覆盖全局默认；`perInitiator` 中同一键的 Bot 覆盖优先。指定发起方阈值优先于默认每发起方阈值，总上限是另一个独立闸门。

```json
{
  "executionConcurrency": {
    "enabled": true,
    "defaultPerInitiator": 3,
    "perInitiator": { "ou_example_creator": 1 },
    "totalPerBot": 12,
    "maxQueuedSessions": 200,
    "maxWaitMs": 1800000,
    "maxInputsPerSession": 128,
    "maxInputBytes": 1048576,
    "queueStrategy": "fair_round_robin",
    "warmContinuationWindowMs": 1200000,
    "releaseOnDeliveredFinal": true,
    "postTerminalIdleGraceMs": 5000,
    "postTerminalStaleMs": 600000,
    "idleUnsettledStaleMs": 120000,
    "reservedStaleMs": 180000,
    "usageLimitReleaseMs": 120000,
    "reconciliationStaleMs": 300000,
    "executionStaleMs": 1800000,
    "staleExecutionRelease": false,
    "maxColdStartsPerDrain": "unlimited",
    "coldStartSpacingMs": 1000
  }
}
```

- 两层均未配置，或最终 `enabled` 不是 `true`：不启用新容量闸门，保持原来的入口行为。
- 阈值字段未配置：继承；两层都没有该阈值时，该闸门不限额。
- `null` 或 `"unlimited"`：明确取消该阈值，不影响另一道闸门。
- `0`：禁止取得新的执行名额，不强杀已经持额的任务；同会话的追加消息仍不重复占额。
- 队列默认最多 1000 个等待会话、最多等待 30 分钟。每会话最多保留 128 个未结输入，每个输入最多 1 MiB；这些界限不是宿主总内存预算。
- 降低阈值阻止新增名额，提高阈值由每秒重新检查的队列唤醒。全局配置读缓存另有两秒 TTL。
- 非法的显式容量配置拒绝启动，不静默变成不限额。
- `queueStrategy` 默认 `fair_round_robin`，保持跨发起方轮转、新输入不插队的已发布语义。`fifo` 是显式全局到达顺序；`continuous_delivery` 只有显式配置后才启用，温窗由 `warmContinuationWindowMs` 控制（默认 20 分钟，`0` 关闭，`unlimited` 不限窗），温轮连续次数不设上限，冷等待仍受 `maxWaitMs` 拒绝边界约束。
- `releaseOnDeliveredFinal` 默认开启：主轮 `completed` 且精确 `(turnId, dispatchAttempt)` final 已投递即可释放前台名额；剩余后台任务转为 `detachedBackgroundTasks` 观测。设为 `false` 可恢复必须等待后台任务归零的旧释放方式。
- 水平巡检阈值均可按全局/Bot 两层覆盖；`staleExecutionRelease` 默认只告警，只有显式 `true` 才把静默执行隔离并释放，且不会重放不确定输入。
- `maxColdStartsPerDrain` 默认不限；配置为有限值后，ordinary 与 v3 的新冷启动都先进入持久队列，按每波数量和 `coldStartSpacingMs` 出队，存活 worker 的跟进输入与恢复的既有 lease 不消耗冷启动预算。
- Dashboard 全局/Bot 容量编辑器覆盖上述全部字段；留空表示继承/内置默认，显式 `false`、`0`、`unlimited` 与策略选择在读取后再保存时都必须保留。

### 全局配置的严格读取与便利读取

首次遇到坏 JSON、不可读文件或非法显式容量字段时，严格读取必须报错，不能回退成默认不限额；即使单 Bot 关闭容量或使用 `null` 覆盖，也不绕过首次严格读取。正常热读仍按文件保留最后一份完整有效快照；daemon startup 总是使用新鲜严格读取。容量准入、v3、权限/安全、worker 资源保护、startup、writer 与 merge 都使用严格读取语义。

非容量 UI/便利读取使用独立的 `readGlobalConfigBestEffort` 入口，仅投影视觉配置；读失败发出警告并返回本次调用的空默认值。它不更新严格 TTL/last-valid 缓存，不缓存或发布默认容量。CLI 初始 locale、品牌页脚、卡片上下文阈值及相同终端 URL 的展示 wrapper 采用这一便利面；plugin enabled/unknown 诊断和混合管理 payload 仍严格，不将不可读配置描述为已禁用。显式 `--lang` 保持优先。

## 身份、队列与执行回执

统计键是 `[Bot 应用, 不可变 creatorOpenId]`，同一 Bot 的不同群合并计数，不使用 owner 或 lastCaller。Bot 发起者按自己的 app-scoped creator ID 同样计数。缺少 creator 的旧行共用一个受限的空身份桶；可用 `perInitiator.__missing_creator__` 指定其阈值，不能静默豁免。

`waiting_for_capacity` 存放在独立的 `executionCapacity` 投影和 SQLite 准入日志中，不改变手动待办池 `queued` 的语义。手动待办不会因为队列 tick 自动启动；只有已请求执行、被容量拦住的输入参加自动出队。看板/工作台显示容量等待和执行状态待确认，等待会话不会因空闲/休眠而被隐藏。

在异步启动之前以单个 `BEGIN IMMEDIATE` 检查并持久化名额、队列顺序和输入。每个会话最多一份持额 `exact receipt`（执行回执）。等待中的补充输入保留在同一会话，包含结构化输入、附件引用、可信调用方和原回复上下文。同发起方 FIFO；默认 `fair_round_robin` 在共享 Bot 总量时保留完整发起方环进行轮转，新输入不插队。显式 `fifo` 改为全局 `order`，显式 `continuous_delivery` 则在温窗内优先同会话追问，两个车道内部仍按发起方轮转；出队都重新检查配置和权限。

主任务终态不是输入 ACK。默认释放要求主任务 `completed`、没有未结/暂存输入，并且同一 turn/attempt 的 final 已确认投递；后台任务数此时转为 detached 观测，不再阻塞前台名额。`releaseOnDeliveredFinal=false` 或未取得精确 final 证据时，仍要求后台任务数归零后才释放。空闲的常驻 worker 下一次执行重新准入。取消/关闭通过原有生命周期入口进行；容量闸不拦管理指令。关闭释放绑定原名额 token 与 worker 代次，不因 `.killed` 或 registry 删除就释放。

## 启动安全与崩溃恢复

输入进入 IPC 之前持久化 attempted 回执和 worker 的 PID/birth identity。启动失败只对能证明未投递的输入保留可重试状态。恢复先核对这些回执与已知持久后端：预投递状态可按原顺序恢复；已经 attempted、但 native ACK 未落盘的输入不自动重放。

无法证明投递结果的会话显式停在 `reconciliation_required`。已证实后端不存在时释放容量但仍保留歧义输入；可能存活或无法核实的后端继续持额，等待权威关闭/确认，而不是猜测执行已结束。

已尝试 spawn 但尚未 ACK 的存活 worker 继续持额；时间经过或后端 unknown 不是不存在证明。bootstrap 延迟投递核对 worker 身份与代次；pre-ready exit 只在 worker 已退出且 backing 确认不存在后结算。已验证 suspend 和 close 使用捕获的 token/代次，旧回执不能释放新名额。终态 SQLite 写失败按回执顺序重试，后续 idle 不越过失败终态；显示提示不结算未发送输入，未发送头输入失败不会遗弃已接收的后续输入。

## 水平巡检与活动证据

普通会话的共享 housekeeping 在事务外预采集 OS/PID/backing/Ledger 探针，并以 `(probeToken, probeRevision)` CAS 后才允许释放；SQLite `BEGIN IMMEDIATE` 内不执行外部探针。H1 补齐迟到 final，H2 修复 idle 边沿丢失，H3/T2 处理终态后后台静默，H4/T3 处理限流、空闲未结算与执行静默，H5 处理隔离态、未启动预占和 Ready 后退出。

- 空 `inFlight` 不是终态证明：seed/adopt 的活 worker 可以没有重建后的 accepted-input 记录。仍在 `working` 的 worker 不得进入 H3/post-terminal 释放；只有精确终态或明确的非 working（idle/limited）证据才进入这些检查。历史 `lastCompletedTurn` 只覆盖终态后的背景工作；复用卡片路径的 post-terminal live-work episode 判定，新 turn、同 turn 的新 dispatchAttempt、以及无 turnId 的 directSubmit 活动 episode 都会 veto H1/H2/H3/H4。`apiOnly` 等抑制 card episode 的传输形态另由事件级 turnId/workerGeneration 冲突检查兜底；episode/冲突解除后同 turn 的 final/超时恢复仍可用。
- `reserved + spawnAttempted` 且已绑定 PID/进程出生串的记录必须参加死亡复检，避免漏 exit 后永久占槽。**没有 PID 的 unbound spawn intent 永远是 UNKNOWN，不能推断 `workerPidGone=true`**；只有实际 exit 或精确绑定/后端证据才能解除 fencing。
- 屏幕活动签名使用完整内容 SHA-256，不使用长度或固定尾部。默认 `staleExecutionRelease=false` 时静默只告警；显式开启后也只隔离并释放，不重放 attempted/submitted 输入。
- `detachedBackgroundTasks` 是提前释放后的观测计数，不再代表前台占额；其随后台完成递减的投影收敛属于后续增强，不得反向重新占用名额。

有限 `maxColdStartsPerDrain` 对直接准入与既有等待者使用同一个 drain 预算，ordinary 新 worker 与 v3 新 attempt 都按波次放行；活 worker follow-up 和恢复既有 lease 不受阻。这样空槽时的同步新话题突发也不能绕过冷启动削峰。旧会话仍持额但 worker 已消失的冷替代同样排队；出队时替换该会话自己的 lease，不额外计一份 Bot/发起人容量，attempted/submitted 未决输入不得借此替换。每波时间同时写入接收 Bot 的持久 `lastColdStartAt`，resume 取持久值与内存值的较新者，重启不能把等待间隔重置为零；`enabled=false` 不启用该 pacing 闸。

跨进程接收端通过 capacity IPC 提供接收权威，v3 run-birth 引用与普通会话共用持久结算责任。本地 adapter 只能使用已选择的 owned Bot store，不能通过 init 切换 Bot 绕过。

## 管理员恢复与观测

已有 `POST /api/sessions/:sessionId/close` 接受可信宿主签名下的 `executionCapacityRecovery: { token }`。它复用权威 close 和有界退出屏障，不增加 kill 路径或整桶清零。成功仅释放 exact receipt 并请求一次出队；超时、失败、backing 不确定或写入失败保留名额，在 `capacityRecovery.occupied` 返回 token、发起方与已观测占用时长。重复/过期回执不停止另一执行；死会话泄漏也通过同一 close 路径验证不存在后恢复。此管理员适配明确不支持 primary coordination mode，未新增 UI/命令。

`GET /api/execution-capacity` 在既有可信宿主 IPC 上查询任意主体的时长、类别和持额原因，不暴露输入。排队通知经既有原生 text 适配一次发送，未知发送结果不重试。

## 出生授权与创建者归因

接收端通过 resolve/seal/verify 出生凭据、四类独立键和 SQLite 单次 nonce 消费建立创建者归因；普通话题与 topic-reply、Listener、Dashboard/HTTP/headless、scheduled 路径共用这套接线。旧运行记录迁移到未归因出生，不丢 token、不重排正在执行的 worker。计划 v3 attempt 与普通会话使用同一账本/出队器，预占在 acquire 前，绑定 token/epoch 后才 spawn；native send 前记意图，无 ACK 不盲重放。`exemptScheduledPerCreator` 默认 `false`，仅豁免 scheduler/system 的每创建者检查及占用计数，绝不豁免 Bot total。

v3 的新出生只从接收 daemon 的实际授权事件取发送者，不从请求中的历史 turn、owner、admin、email 或共享宿主 HMAC 借身份。CLI 的 ad-hoc / Saved Workflow 使用真实请求 socket → 当前执行进程/代次 → 实际接收事件 → 既有 run/definition 操作守卫；直接原生 Saved Workflow 携带内部事件 issuer，并在物化前只生成一次最终 runId。没有 Session 的原生事件显式绑定 null Session，不建立伪 Session。

接收端私有 SQLite authority 在一个 `BEGIN IMMEDIATE` 内验证完整 run/app/session/实际 turn、source/action、规范聊天绑定、代次/dispatch digest，消费单次授权 nonce，并冻结 birth/ref。反序列化的对象或仅 nonce 字符串不具有 issuer 权限。同一完整动作重试沿用原 nonce/ref；同一真实事件的不同动作有独立 nonce。分配时从实际加载、完整性校验后的不可变 envelope 校验同一来源和绑定，而不是相信 `prepared.snapshot`。旧未关联 person 行不能通过 prior-row 捷径获得新授权；不改旧出生、不释放既有 token。

person 只表示实际出生事件的已认证 user；app-bot 和真正认证的 connector/service 保持独立类别，委派的真人工具 actor 不升级它们。只有共享宿主认证或缺少来源的入口保留动作权限但产生明确告警的 unattributed，并仍计入 Bot total。仅接收端 scheduler 事件可适用已配置的每创建者 cron 豁免，总上限不豁免。消费后的 birth 到期不是执行停止/释放证明。

Dashboard draft/后台 launch 没有新增身份桥，配置 owner 和共享 HMAC actor header 不生成 person。Listener run-preview 的历史消息发送者也不是这次 UI 预览动作的创建者：它只作为不可信消息内容，不用于新会话出生的 person 证明；预览仍可执行并进入告警的 unattributed/total 桶。原生当前人类入口仍按真实 sender 计入 person。

lifecycle loop/managed route、direct 无结算 owner 预占前拒绝、boot-aware settlement 和 schedule lazy goal-path capacity hook 都使用上述同一接收端授权与账本边界。

## v3 准入、唤醒与当前执行权威

- v3 待准入是独立的调度 readiness，不是第二套执行计数器，也不占 attempt lease 或工作流执行 slot。主循环继续调度其它 ready 节点，并观察取消、修订、提案和其它 journal 控制事件。取得 grant 后在当前 tick 重检并 claim 当前 run/node/instance/attempt，才执行 create/bind/启动。初次 `#001` 在 dispatch 前可以尚未物化，不能把这种状态误当作已撤销。
- 撤销 pending admission 后记录 `nodeCapacityAdmissionWithdrawn`，仅消费旧的不可变 preparation 的 attempt 编号，防止新目标覆盖 `attempts/001`。它不是 worker dispatch、executor-stop 或 quota-release 证明；名额仍仅由原接收端账本和 exact receipt 结算负责。journal 写后重新读取 tick snapshot，不借旧 action 继续启动。
- ordinary 与 v3 等待者共用接收 Bot 的 1s housekeeping timer。v3 用现有 subject-driver 接收 grant/rejection，不再为每个等待者设 50ms drain。相同事件循环中的 wake 请求合并为一个 microtask；真实 spawn/bind/IPC/terminal/settlement/finalize 持久屏障仍独立立即执行，不因 batching 延后。
- v3 结算/取消显式请求合并 wake；ordinary 的原运行时观察/关闭路径保留其出队通知。仅直接调用 ledger release 原语不自带外部调度，未显式通知时最多等下一共享 tick（1s，配置读 TTL 另计）。管理员权威强制恢复在 exact release 成功后仍立即执行一次出队，不被共享 batching 吞掉。

接收端 create/bind/spawn/init/input ACK 证明其原 token/owner 操作已提交，不证明等待期间本地 scheduler 决策仍有效。capacity-managed 的 `RunNodeRequest` 可选携带同步、进程内的 `isExecutionCurrent()` 查询；字段缺失保持原执行路径及 first-await。查询只读现有 journal 与原 attempt/instance 身份；不铸造 person、授权、token、epoch 或第二套计数器。失效时只请求既有原 controller drain，不在远端 I/O 上持新异步锁。

lease-bind ACK 后先核原 attempt/instance、run cancellation 与当前提案，再调用 executor。已取得的原 lease 只经既有 close/proof/journal/exact-token/finalize 结算；pending/unknown 保额。ephemeral pool 在 spawn ACK 后实际 fork 前、init/input ACK 后实际 send 前重查；durable cancel 尚未由轮询转成 AbortSignal 也不能续签旧 IPC。真实 outer close 仍是资源停止屏障，回调拒绝不是额度释放证明。未触及本实例的修订不凭全局 tick 版本改写原 lease 身份。

## 恢复 bound lease 与无 dispatch 前缀

接收端仅对它认证的 replay-safe preparation 返回原已绑定 lease。该 grant 不重新创建 planned intent，启动复用原 acquisition，不二次 acquire；每个启动边界仍检查原 attempt/instance 的最新 journal authority。

准入被撤销时先查询原 lease，以原 acquisition 走既有 `closeBeforeExecution` 与 qualified drain。具有真实 journal open/post-close 的原 attempt 才继续持久结算义务、exact-token release、provider finalize。无 dispatch 的 preparation 即使物理 lease 已关闭，也不具备该原生 proof 资格：保留原 token/owner epoch、prepared 输入和原 closed lease tombstone，要求 reconciliation；只写 scheduling withdrawal audit 消费准备编号，不伪造 dispatch、fence-arm 或终态，不调用 absence-only rollback 或提前 finalize。

因此，无 dispatch 撤销必须保持原 token 持额，不产生伪造 history 或 finalize。普通 restored control、零旧 executor、原 lease close、不可变输入与无二次 acquire 的行为不变。有界 scheduler crash 夹具目前能在 acquire 后到达切点，但该现场已经包含 `nodeDispatched`；无 dispatch adapter-prefix 的生产 crash 可达性尚未验证，不能据此扩大原生 proof 资格或声称该场景会自动恢复收敛。

## 支持边界

执行准入接在 store-backed 会话的 `forkWorker`、`sendWorkerInput` 与已有输入/终态处理上。其共享调用方包含普通话题、监听、Dashboard 开始、懒唤醒与恢复，但调用点清单不等于所有入口和真实部署组合都受到完整保护。

- `forkAdoptWorker` opening 已接入同一份 SQLite 准入、持久队列和原始 adopt IPC；等待期间不创建 bridge worker。既有外部 CLI 仍可能自行运行，观察式 adopt 不是暂停外部进程的机制，不能据此认为所有已存在 adopted backing 都已纳入总执行上限。
- v3 ephemeral-pool 与 shared runtime 使用同账本的 planned descriptor/预占/lease-bind/dispatch/ACK/outer-close 适配，不伪造普通 Session。接收 IPC、run-birth 与持久恢复必须由拥有 native SQLite 接收权威的 adapter 提供；不存在接收 adapter 属于安装/配置错误，不能视为容量准入已经生效。
- Listener run-preview 的历史消息或 Dashboard owner 不提供当前动作的 person 证明；HTTP bearer/HMAC 与本地 headless IPC 也只证明访问权限，不能从 body、owner 或 lastCaller 猜身份。只有实际原生事件、当前执行身份与完整动作/聊天绑定都校验成功时才保留 person；缺少关联证明的旧/共享宿主入口仍使用告警的受限桶。
- 外部 CLI/原始终端直接键入不由这份业务输入准入控制；尤其不能限制已经存在的 adopted CLI 被外部使用者启动。
- 真实生产后端、外部直接键入和未执行的 transfer/内部 CLI 重启组合不在夹具覆盖范围内。周期 housekeeping 已合并为每接收 Bot 每 tick 一个事务，但夹具耗时不能作为生产吞吐量证明。
- birth-correlation fixture 默认在实际 data fence 内创建每例临时目录，join 自有接收进程后清理；只有显式 evidence 开关才归档真实数据，默认不在 cwd 建 `probe-data`。

部署时应把上述路径视为未纳入完整容量保护，而不是根据入口清单推断所有真实调用方、外部进程和生产后端都已被覆盖。

## 测试调用

运行 unit 测试必须显式 no-claim 并通过仓库 fence，例如：

```sh
BOTMUX_NO_CLAIM=1 bun scripts/fenced-run.ts -- node node_modules/vitest/vitest.mjs run --project unit
```

定向验证时在该命令后追加具体测试文件路径。缺少 fence 标记而拒绝启动 fixture 是测试保护机制，不代表产品回归。
