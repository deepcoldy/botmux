# 内部多 Agent 执行：单 PR 交付与验收清单

PR #5067 的最终范围是内部协作所需的**全部 BotMux 源码能力**，不再是接收与对账基础包。以下未完成项仍属于本 PR 的合入阻断，不转交后续 BotMux PR。允许分阶段提交，不允许分阶段降低最终标准。

当前状态：**开发中，不可合入、不可替换正式版本、不可据组件测试启用真实业务写入。** 已批准的整体设计与 P0–P7 依赖保持不变；本文件记录实现、调用链和证据，不另起一轮方案审批。

## 基线与保留行为

- 本地实现接续 `46b209c0d086302df66a7038c4312e8fb0f8ca61`，已保留同一 PR 后续的 `e80ca352ce9a071f31952c60297b0836db7d47b8` 、`8d54cd287ffc983aafcfc79dd0c8af19cc91e845` 和 `5cfabd87c12eb30760e24ca4455cfa4a638c46c5`：配置解析、daemon 生效时机、收件箱 claim epoch 交叠恢复、坏 epoch 隔离、epoch 围栏事务化、失败 sweep 退避及空原型账本修复。
- 原 `assign`、`dispatch`、外部协作、owner/admin 权限、普通 Bot 防循环、普通用户准入和业务授权不全局放开。
- 内部任务配置独立，默认不启用。内部用户入口只接受宿主已受理的精确当前执行，不把会话 owner、正文身份或本机账号当发起人。
- 当前正式 BotMux 未被本分支替换；未进行共享 daemon 重启、正式配置变更或真实业务写入。

## 端到端调用链

```text
原私聊／群／话题的已受理真人请求
  → 主助手按能力索引决定直做或拆分
  → botmux internal-task（不调用 assign run）
  → CLI ancestor → protected loopback → 当前 socket/process/turn 宿主证明
  → InternalTaskControl（原发起人、原位置、计划修订、业务 operationKey）
  → InternalAgentRegistry（专业／工具／环境／权限硬匹配在先）
  → runtime 持久 state + execution facts + outbox
  → 程序 outbox → 固定群独立话题 → 原文保真的真实 @ OFFER
  → 对端 provider 身份核验 → durable inbox → 后台 control consumer
  → 独立 session 原子出生／领取 → 宿主 authority → 实际 forkWorker
  → native input receipt → STARTED；结构化 RESULT → 原任务话题
  → 父 runtime 归并、依赖推进、汇合／异常决策
  → 原生 park/terminal 责任接续 → 稳定 wake input → 主助手验收
  → 原应用、原入口、原话题 final 正文与附件实际送达
```

这是一条合入验收链，不是“当前全链已通过”的声明。源码中的回调、原生接收回执、业务权限执行和最终送达须分别验证；不能把 outbox intent、fork admission 或 tool JSON 当成后面的完成证明。

## 限制、改动与验收矩阵

状态：**组件**表示有实现及定向测试，但不代表真实联调通过；**接线中**表示生产连接尚须补齐／复核；**待验**表示没有实际环境证据。所有状态最终都要在本 PR 关闭。

| 包／事项 | 原限制或风险 | 解决方式与代码位置 | 调用链与回归证据 | 当前验收 |
|---|---|---|---|---|
| P0 版本与配置生效 | 配置对象的 TypeScript 字段不保证 loader 保留；旧 `internalTaskIngress` 曾被白名单丢弃 | `bot-registry.ts`、`services/bot-config-store.ts` 显式解析／登记；保留非法 ingress 到 daemon 告警 | `parseBotConfigsFromText` → daemon 初始化；`bot-registry-config-parse.test.ts` | 组件；实际新版本配置启停待验 |
| P1 非管理员入口 | `core/task-routing/authority.ts` 限 owner/admin/steward；`service.ts` 全局 taskRouting 默认关闭 | 独立 `cli/internal-task-command.ts`、`core/internal-task-control.ts`、`dashboard-ipc-server.ts`；不复用 assign 权限 | CLI → live peer attestation → host-frozen requester／reply context → control | 组件；真实非管理员三入口待验 |
| P1 能力注册与筛选 | 旧 `probe.ts` 主要探本地 daemon；selector 先负载／成本，单候选 | `services/internal-agent-registry.ts`：领域、职责、模型、工具、Skill、任务类型、契约、host 与权限能力；环境和专业硬匹配先于负载 | control plan → registry.match；`internal-task-control*.test.ts` | 组件；可信 PRESENCE 已接宿主分钟级负载与 TTL，真实跨机发现待验 |
| P1 同机认定 | 配置自称同 host 不能授予原用户权限 | 配置 hostId 与宿主实际本地 app 注册共同判断；remote 永不继承原用户 authority | registry → authority issuer；伪造本机 app 反例 | 组件；真实工具验证待验 |
| P1 自动拆分接口 | assign 选一个 Bot，不能表达完整 DAG | control 接收结构化串并行 plan、revision、依赖、验收、输入、稳定业务操作标识；简单任务仍由主助手直做 | control → reducer → durable outbox；无额外裁判模型调用 | 组件；主助手自动规划 Skill 联调待验 |
| P1 计划修改 | 全量取消和弱依赖复用导致独立分支丢失／旧结果越用 | `core/internal-task-state.ts` 按实际变更及传递依赖失效；保存 executionRevision、真实依赖结果标识；control 不因负载波动重选未改分支 | plan → reducer；`internal-task-state/result-safety/operation-adversarial` | 组件 |
| P2 固定群与跨群限制 | legacy assign 默认建群；dispatch/project group 约束不适用内部执行 | `services/internal-task-transport.ts` 只使用配置固定群，不走 legacy assign/project/card 路径 | outbox → provider create topic/reply；真实 SDK adapter | 组件；真实跨群及 @ 待验 |
| P2 异机独立 | `dispatch --bot-app` 依赖本机 Bot 注册；report 可能无登记回群顶层 | 对端配置独立 app/open_id 映射；envelope 持有执行 chat/root；回复前核对实际群话题，禁止顶层兜底 | transport.sendEnvelope → Lark reply；remote 不读取源机器 DB/文件 | 组件；物理隔离双机待验 |
| P2 接收与防循环 | 6 次／30 分钟普通 Bot 限制会耗尽结果额度 | `im/lark/event-dispatcher.ts` 先核验可信内部来源并程序消费；普通 Bot 原规则不变 | provider → admit → durable inbox → async consumer；100 progress 无 wake intent | 组件；真实模型请求计数待验 |
| P2 原文／附件 | 普通 mention 清理会删 JSON 正文；跨应用文件键不保证可读 | 独立寻址头解析；provider 不走普通正文改写；附件发布到同 topic，接收 Bot 读取，不借 user token | transport artifact APIs、dispatcher trusted artifact hook；`internal-task-transport/event-dispatcher` | 组件；OFFER/RESULT 大正文自动文件化、原附件重传、native attachment 和产物校验已接线；真实权限待验 |
| P2 接单／取消竞态 | CANCEL 先于 OFFER、重复领取、启动后回执丢失 | `InternalTaskWorkerInbox` durable tombstone／lease／确定性 sessionId；`session-store` 原子出生；`session-manager.launchInternalTaskSession` 独立入口 | OFFER → claim → authority → commitStart → dispatch marker → fork；重复／过期 claim 测试 | 组件；daemon pump、native receipt、deferred fork 取消和失联 unknown 回报已接线，真实恢复待验 |
| P2 会话隔离 | 普通 chat-scope 会把不同任务折叠 | 专用 task topic + 确定性独立 session；不走普通 chat merge／ownerbatch；无横幅、whiteboard 或标题生成 | internal launch → actual forkWorker；generic restore 不自动重播内部 prompt | 组件；重启后的专门恢复待完整验收 |
| P3 收件箱 | 永久异常／暂态异常同 pending，100 消息产生 5050 次处理；绑定路由不恢复 | `internal-task-inbox-store/consumer` 隔离、退避、有限重试、持久 readyEpoch；落库后异步消费 | route bind/startup → ready → claims；永久异常现为每条处理一次 | 组件 |
| P3 结果／副作用 | 类型强转、冲突结果覆盖、迟到结果丢失，可能重复实际写入 | runtime append-only facts、严格结果契约／必要证据、operation barrier；旧／取消／冲突回报保留并冻结 | RESULT → validator → facts → reducer；原失败及独立对抗回归 | 组件；平台实际写入对账待验 |
| P3 跨计划业务幂等 | taskId／Bot／父任务改变可能绕开单 parent 账本 | control 按原主体＋业务 operationKey 生成稳定 ID；runtime 在 OFFER 前建立跨 parent operation claim，不允许换任务绕过 | outbox → claimOperation → frozen payload → provider send | 组件；跨 parent 抢占会触发原屏障及新 parent 对账，不静默挂起；实际业务 operationKey 适配待验 |
| P3 发送未知／重试 | 每次重试重新签发 payload 会与稳定 eventId 冲突 | runtime 在首次外部发送前持久冻结 OFFER payload；transport 使用稳定 UUID，超过平台去重安全窗阻断对账 | prepare → freeze → send → receipt；`internal-task-outbox-adversarial` 从失败到通过 | 组件；durable RECEIPT + 有界物理重投已接线，逻辑 event/attempt 不变；超窗未知发送不换 UUID 重做 |
| P3 原生休眠 | tool 返回 park JSON 会再调一次大上下文模型；中断不等于停止成功 | `core/internal-parent-wait.ts`、`internal-parent-park-control.ts`；`worker.ts`、`codex-rpc-engine.ts` 精确 native interrupt，等对应 native terminal | durable delivery obligation → exact stop → confirmed waiting；支持 busy／未知接受不重投 | 源码已接 CLI/IPC/native exact stop；30 分钟／2 小时真实零调用待验 |
| P3 汇合与唤醒 | 普通进度逐条唤醒；busy／重启可能丢唤醒 | durable wake intent、稳定 wake turnId、write-ahead issuance、input receipt 对账；复用现有宿主投递，不要求完整 Workflow | runtime join → wait coordinator → exact source session → actual input acceptance | 源码已接 stable wake 与 native receipt；五分支真实汇合待验 |
| P3 超时／异常 | 消息丢失、worker 离线、卡死、恢复和任务取消不能依赖模型轮询 | 程序 timer、心跳、deadline、重试／reconcile 状态；失败语义与业务副作用分离 | consumer/outbox/wait program loop；正常事件不调用模型 | 组件；程序 heartbeat、失联超时、准备阶段停滞、unknown effect 对账、取消交付责任已接线，真实故障演练待验 |
| P4 原发起人可信证明 | bot 自动触发可能落 owner/preferred_reader；triggerUserAuth=false；local open_id 不跨应用通用 | `services/internal-task-authority.ts`：host-private signed binding，来源 app/user/session/turn 与 executor/task/revision/attempt/generation 分离；缺失／过期／冲突 fail closed | authority store → `current-internal-task-authority` peer IPC → worker/Gateway | 组件；生产 child issuer、parent wake authority、worker init/reattach 及自主 replan 已接线 |
| P4 工具／认证域 | 单改 lark/bytedcli 不覆盖 Git/Vimo/MCP；执行 app≠原 OAuth app | 独立 authority 查询、MCP host-owned metadata、每次 dispatch 前重新校验；显式 origin auth app；不伪装新的真人消息 | `cli/current-execution.ts`、`core/plugins/mcp/{gateway,host}.ts`、`core/internal-task-tool-identity.ts`、worker identity provider 与 strict ByteCloud broker | BotMux 受管 Lark/ByteCloud/Codebase/Bits provider 与原 OAuth 域已接；Vimo/Git 外围消费和实际读写未验 |
| P4 异机权限 | 不能依赖本机原用户 credential／共享状态 | independent_remote 上下文不含原用户 authority，使用目标自己的合法环境权限 | remote OFFER → own worker → own tool auth → original execution topic RESULT | 组件；物理隔离环境待验 |
| P4 授权后恢复／重启 | auth 回调可能回子 Bot、原人证明丢失或 owner fallback | task/attempt/generation/liveness 与原交互路线贯穿；原用户缺认证仍由小助手原流程请求、精确恢复 | authority purpose=authentication／execute 分离；access-manager 原合同接入 | 接线中；所有工具实际读写与 Git 必须联调 |
| P5 空回复／补偿 | durableImReplies、empty reply、自动 final 会误把 park 当失败 | `worker-pool.ts`、`im-delivery-recovery.ts`、`session-controller.ts` 用持久 wait ownership 跳过补偿／recap／title／compact；不伪造 final receipt | native terminal → wait guard → original pending responsibility | 组件；全部隐藏模型入口待实测 |
| P5 原入口完整交付 | accepted/completed/reviewed/delivered 混为一谈；附件缺失仍报完结 | 等待责任独立保存原 route；只有原入口真实 provider receipt 结束责任；业务验收与执行完成分开 | main wake → review → botmux final → delivery journal | 组件；实际 wake session/attempt、正文 final 与 ReplyDeliveryStore 每份附件回执共同结清；重复 park 的原责任接续已覆盖，真实 E2E 待验 |
| P5 用户追加／取消 | 新旧 plan_revision 与用户输入、旧 attempt、延迟启动竞态 | 同用户同源 session 控制，严格 revision，受影响子图失效，旧事实保留，取消 tombstone | 原入口请求 → control revision/cancel → outbox → worker | 组件；整单取消进入 cancelled_waiting_delivery，释放旧 wait guard 但不伪称 final；原入口真实多用户并发待验 |
| P6 Skill／角色 | 主助手派单前加载全部专业知识会放大 Token；外部咨询约束误套内部 | BotMux 独立 capabilities/control/report/park 接口；外围主助手轻量索引、子 Agent 定向 Skill | 不改 agent-collaboration 定位；简单任务直做 | 外围适配待做，依赖的 BotMux 接口必须本 PR 完成 |
| P7 整体费用与效果 | 等待窗口内无调用不证明规划／进入等待／恢复总消耗下降 | `internal-task usage` 导出 parent/child/attempt/native session 与阶段时间线，复用 usage-analytics；请求级覆盖和真实 request/usage/cache/cost 另验 | 同题单 Agent vs 混合 Agent；包含重试、标题、摘要及补偿 | 未实测，不声称节省比例或零 Token 达标 |

## 固定群消息展示

先升级固定群内所有参与方。新版可同时接收文本和卡片。确认接收方能读取卡片原文后，在每个发送方的 `internalTaskIngress` 中设置 `"presentation": "card"`，重启相应实例。未设置或显式设为 `"text"` 时沿用文本发送。回退时先恢复文本发送，再回退接收端。混用未升级的接收端可能导致漏收或进入普通聊天。

![固定群消息示意](../images/internal-task-card.svg)

话题展示任务说明，派发和回传展示摘要。展开面板可以看到完整协议，群成员仍可读取这些内容。任务描述和结果请勿携带密钥。摘要直接取自计划和报告，不调用模型。摘要、卡片标题及展示名称都不能作为授权或验收依据。

双方都开启卡片、在同一台机器运行、使用同一个固定群并且互相允许派发时，在线状态、执行心跳和消息回执优先由本机守护进程直接交换。首次初始化仍会创建状态话题。任务派发、接单、开始、结果、用量和停止记录仍在群里可见。异机继续走固定群，无需共享本机密钥。

本机接收端核对宿主、来源应用、当前配置和本次启动身份，写入收件箱后才签发确认。对端未升级、重启或未及时返回有效确认时，发送方用同一个事件回退到群里，接收方按原规则去重。在线状态按采样分钟起算，3 分钟后过期。执行心跳最多维持 5 分钟。延迟抵达不会重新起算，超过本机时间 1 分钟的样本也不会续期。请保持机器时钟同步。

接收方用飞书事件和已配置的对端身份核对消息。占位卡按原消息 ID 取回完整内容，校验消息、群、话题和发送者。只有保留的折叠字段可以进入原有协议入口。大段任务或结果按序列化后的请求大小转为同话题文件。升级前已冻结的超限文本重传仍使用文本，保留原事件指纹。

## 合入门禁

以下全部通过，且对应同一个最终提交构建，才可标记 ready：

- [ ] 全部生产接口实际可达，CLI／IPC／daemon／worker／session／消息／认证／交付没有未接回调或功能占位。
- [ ] 所有现有用户入口可用；非管理员不需要新的 assign 管理权限。
- [ ] 固定内部群真实 Bot @、独立话题、普通群模式隔离、长文本／代码／图片／文件跨应用往返。
- [ ] 同机和异机混合协作；异机进程无法读取源 devbox 文件、DB、进程或凭据。
- [ ] 同机原用户真实工具读取、写入、Git 和认证恢复；两位用户并发无串号。缺证明不借 owner／机器账号。
- [ ] 串并行、动态修订、无关分支继续、依赖产物失效、汇合、冲突验收、自动补查／接管。
- [ ] 取消先到、启动竞态、旧 attempt／旧 plan 结果、宿主重启、消息重复／乱序／丢失、写成功丢回执均完成行为验收。
- [ ] 30 分钟和 2 小时等待主模型请求数为 0；100 条普通进度不唤醒；5 分支正常完成集中唤醒一次。
- [ ] 规划、派单、park 进入、等待、恢复、验收和交付逐段 usage 可核对，包含隐藏调用；完整总量与单 Agent 对照。
- [ ] 原入口没有子 Bot 身份、内部树卡、协作群链接或额外派单审批；必要用户授权与正常业务进度保持原流程。
- [ ] 原入口正文、附件、链接实际完整交付；任务等待／取消／用户主动关闭的交付责任正确收口。
- [ ] 最终代码 Review、定向与兼容回归、构建和真实联调无未解决高风险项；配置关闭回退原单 Agent 行为。

## 真实联调与环境边界

离线测试使用仓库 HOME/tmux/systemd 围栏。真实测试需独立固定群、同机测试 Bot、隔离异机 Bot、测试用户及可撤销的测试业务资源；不得把正式群或在途会话当试验对象。真实 bot 事件接收、附件权限、原用户业务授权、原生模型 usage 不能由 mock 代替。

当前尚没有这些联调全部通过的证据。资源不足不阻止独立源码、协议、状态机、恢复与测试继续开发，但不能跳过联调或把组件绿灯改写成整套方案 ready。

## 已知回归与证据口径

基础回归已复现并修复：数组 sideEffect 强转、failed/none 后冲突 completed/confirmed、无关分支误取消、依赖变更后旧结果复用、永久错误 5050 次扫描、早到结果未恢复、普通 mention 破坏 JSON。后续另覆盖旧 attempt 降低写屏障、后继改名绕过冻结、最后一次 settlement 丢失与坏行阻塞整批。

本轮新增反例：不可进入 wire 的 task/app ID 被计划层接受、稀疏注册数组、首次 OFFER 回执丢失后重新生成 payload 导致永久冲突。正式回归保留在 `test/internal-task-control-adversarial.test.ts` 和 `test/internal-task-outbox-adversarial.test.ts`。

测试、构建、远端检查和真实运行分别报告，不累加重复运行的测试数冒充覆盖率。当前验收清单中的“待验／接线中”都不能通过 PR 描述或测试数量抵消。

## 本轮已接线的恢复接口

- `internal-task agents/status/submit/report/usage` 使用独立受管入口，不改变管理型 assign/dispatch 权限。
- `retry` 只接收当前 exact attempt 的 failed + none 事实；重试命令重复不会增加新 attempt。未知、冲突或已经发生的写入不具备重试资格。
- `accept-result` 只允许主任务选择已持久化、与当前输入/依赖匹配的成功事实，并保存显式核验依据；不会删除冲突历史或解除业务写屏障，不能复活用户取消的任务。
- `BLOCKED/RESUMED` 为必要认证/业务确认的非终态状态，不把缺认证伪装成执行失败或 no-effect 证明。`acknowledge-block` 只记录主助手已处理该交互，不代表用户同意。
- 原请求上下文由宿主按 exact turn 冻结；恢复只携带最新完整 plan、原请求和去重后的需求变更，旧版全量输入不逐轮复制。

## 测试证据更新

本轮综合隔离回归曾在同一快照通过 45 个文件、1588 条测试；随后新增的认证 checkpoint、业务确认及计量回传改动仍需对最终 SHA 重新跑组合回归和构建。该计数不包含真实飞书、真实 OAuth、Git 写入或真实模型用量验收，不能用于勾选上述合入门禁。

新增实际失败再修复的机制包括：内部 marker 丢失导致普通身份降级；fork/reattach 未发送内部标记；坏 parent 阻塞整个 outbox；派单准备失败没有超时；跨 parent operation 冲突只记日志不醒主任务；取消后通过结果验收复活；旧 wake final 错误结清再次 park 的交付责任。

剩余工作全部保留在本 PR 的开发和合入范围内；真实测试资源尚未建立，不将普通生产 Bot、正式群或在途任务拿来替代隔离测试。


## 认证、业务确认与文件接续的实现边界

- 内部认证 checkpoint 为非终态。活工具通过受管 CLI 程序等待，不靠主模型轮询；原生子轮次已结束时复用原 native session，领取稳定的续办 turn 并更新可信身份绑定，不重播初始 OFFER。取消、worker 代次变化和未知 native 投递不自动重新执行。
- 同机原 OAuth 应用与执行 Bot 分离；原应用 `triggerUserAuth.enabled=false` 不改变原用户主体，也不回退到 owner。执行级有效策略不写入正式配置。原用户确无认证，仍走原来的认证入口。
- 平台 credential-grant 的可选 `grantedScopes` 承载该次实际 Lark OAuth 授予范围。省略表示未知，空数组表示未具备 scope，畸形内容拒绝；已有 token 不证明增量 scope 就绪。该字段的外围平台实现及真实授权完成续办仍是联调依赖，不声称当前平台已提供。无新增跨机器凭据服务。
- 必要确认使用原 Ask 的原用户、原入口、问题及实际回答回执。`bind-block-ask` 和 `acknowledge-block` 不授予业务操作权。超时、关闭、附带条件回答生成持久 `block_issue`，走既有 review 唤醒，不当成同意或拒绝。
- 非决策终态 Ask 可在同一 block 下绑定更晚送达的新卡，保留旧回执；已有 approve/deny、尚 pending 或业务主体/问题变化均不得覆盖。原始发送和可靠重投均在实际 SDK 发送前复核任务取消状态。
- 结果文件保持 canonical 群内引用，宿主给主任务附带经内容摘要核验的本地 manifest。缺失或被改写文件显式为 unavailable，不能仅凭正文 final 判定完整交付；最终正文与附件仍分别核对实际发送回执。

## 真实联调的前置条件与禁止替代项

隔离联调需要确认一套**非正式**测试实例：固定内部测试群、主 Bot 与同机子 Bot、物理独立环境上的子 Bot、可按原流程使用主 Bot 的非管理员测试用户，以及可逆的测试文档/仓库或业务资源。还需允许读取实际 native 请求与 usage 记录，以覆盖规划、派单、park 过渡、等待、恢复、验收、最终交付的完整消耗。

- 没有双机资源时仍可完成协议、持久状态、模拟 provider 与宿主接线回归；这些不是双机验收。
- 安装测试构建前须明确候选 SHA、隔离实例、端口/数据目录/包装器、正式服务不受影响及恢复路径，沿既有维护规则取得所需确认。不能直接替换正在使用的正式 3.66.0。
- 实际身份读写/Git 只作用于明确授权的可逆测试资源，不能用 owner/机器身份替代，也不能以只读分析代替验收。
- 平台 `grantedScopes` 元数据、access-manager 原用户 proof 消费、必要认证/确认后的续办要与外围对应版本一起验收。已暴露的 HTTP/IPC 合同与“外围已适配”分别报告。
- 请求级日志缺失时 usage 保持 unknown，不用 ledger 无记录推导零 Token。最终必须在相同任务和可比模型配置下统计主/子/重试/恢复总量，再比较单 Agent 基线。

接口详情：[认证续办与平台 scope 合同](../internal-task-authorization.md)、[用量观测与证据边界](../internal-task-usage.md)。

## 后续整合复核：同 PR 待验项目

本地基线已接续 `32c8426d3`，保留其 failed/none 与取消终态不因无关计划更新而复活的修复。当前新增实现继续保存在同一工作区，不以重置未提交成果的方式同步远端。

| Review 项 | 源码修复及回归方向 | 验收层次 |
|---|---|---|
| 附件替换却复用旧结果 | `internal-task-plan-input.ts` 在计划持久化前核原来源与真实字节；control 的 inputDigest 包含附件引用、内容摘要、尺寸；派发再次比对冻结摘要。覆盖同名/同key字节变化、替换引用、下游失效、无关分支保留、plan→dispatch间变化 | 定向组件通过；真实跨应用附件待验 |
| stopping/issuing 恢复自证 | 休眠/唤醒恢复必须查独立 SessionContract、native acceptance 与真实发送绑定；领取与发送之间崩溃分成未执行/已执行/未知，未知要显式对账 | 已接独立 native receipt/SessionContract 对账并有崩溃窗口回归；真实重启待验 |
| 冷恢复后二次规划/park | 保留原任务主体与原入口，通过前序已接受 native execution 的持久绑定接续；不得把新的 sessionId 当新的用户权限来源 | 已接原身份 lineage 并有冷 session 二次 park 回归；真实联调待验 |
| 冲突归属 | Inbox 保留原parent；runtime 的 event→execution 覆盖 PROGRESS 等事件；冲突以原归属冻结，拒绝被后报的已有execution/parent/root劫持；冲突不按改写路由下载附件 | 已有另一execution、跨parent、PROGRESS→RESULT、改root、wrapper及半写重启回归通过 |
| 空计划/未知候选 | 空计划在持久化前拒绝；unknown/过期/offline不派单，busy只排队不占超额执行槽。未知不能冒充空闲；原已执行且未变的分支不因presence波动重选 | 定向回归；实际离线/接单超时待验 |
| 四环身份一致 | 同机可复用profile固定original_local；不支持复用的同机配置不用于内部执行；异机固定independent_remote。计划合同、OFFER、接单和每次工具调用核对同一模式 | 定向组件；真实本人CLI/Git仍待验 |
| 程序等待资源 | 事件驱动唤起活跃父任务，按到期时间/退避处理；历史完成任务退出高频扫描，低频全量用于恢复。Worker、回报和交付索引须同样覆盖 | 已接活跃索引、事件合并与退避；1000历史/半写恢复回归通过 |
| 请求级Token证据 | 独立隔离测试 recorder 在真实HTTP请求边界计数和采usage；测试实例所有推理生产者必须经过该入口，未证实覆盖不声称0。分别对齐planning/dispatch/park/wait/wake/review/delivery时段 | 请求级 recorder 与10项真实 loopback 协议测试通过；30分钟/2小时真实模型及单Agent对照未验 |

扩大验证曾出现 broker 测试失败：同一测试命令的 TMPDIR 指向符号链接，触发既有私有路径安全校验。将**测试子进程** TMPDIR 解析成 canonical path 后，原样5文件116测试通过；没有更改正式环境或放松原保护。最终全集须使用这一明确环境重跑，不能将先前局部绿灯计为最终快照通过。


### 提交前验证快照

在整合 `32c8426d3` 及本轮实现后，使用短 canonical `TMPDIR=/tmp` 的隔离综合回归 **72 文件、2213 测试通过**；`bun run build`（含 TypeScript 与构建审计）通过，`git diff --check` 通过。Bun 本地为1.4.2，仓库/CI钉1.4.4，构建给出版本差异告警；不把本地构建声称为精确CI环境。

Unix socket 测试还发现 canonical TMPDIR 路径117字节超出系统108字节限制，因此最终测试使用短系统临时路径，仅作用于测试子进程。1000历史worker fixture改用一个真实SQLite事务批量准备，避免测试准备阶段3000次独立fsync压过用例时限；1000记录和所有查询/恢复断言未减少，生产超时未调整。

推送前远端又出现 `52d20bef2`、`30a481ead`、`428e3ebdd`，涉及 intake 不可变身份、冲突在原报告提交前也必须对账、原parent调度及epoch围栏。仍按同一PR逐项合并保留，并对最终整合快照重新验证；上述72/2213是合并前快照，不替代最终验证。

### 三层完成状态

1. **组件验证**：持久存储、协议、身份、原生等待接线、附件、资源调度、用量观测的定向和兼容回归；有独立反例及隔离mutation证据。
2. **生产调用链接通**：源码已接CLI→受管IPC→daemon→worker/native→状态→原入口交付；这只是实现事实，不等于已部署或在真实平台跑通。
3. **真实环境验收**：尚未完成。非管理员三入口、真实固定群@和跨应用附件、同异机混合、本人的实际CLI/Git读写、30分钟/2小时模型请求/Token、真实重启和原入口完整交付，必须用同一最终PR构建与对应外围版本联调。

回退必须先停止新的内部计划并清点/排空或显式取消在途任务、完成原入口交付责任，再停用候选实例；不能直接关闭已有任务的恢复程序，或让不认识新持久格式的旧版本接管在途任务。本轮未启用任何正式环境。

最终整合验证（`428e3ebdd` 基线上本轮完整源码快照）：**73 个测试文件、2219 条测试全部通过**。上游 `internal-task-conflict-identity.test.ts` 的6项原断言完整保留。命令使用 `TMPDIR=/tmp`，覆盖全部 internal-task/internal-parent 用例及消息接入、防循环、原生终止、配置解析、保活、MCP、broker、认证、usage 和测试卫生兼容回归。未把该定向综合集称为全仓所有测试，也未将其称为真实平台验收。


### 追加复核：计划接续、容量与原生停止

本地与远端已保留 `428e3ebdd` 的原始事件归属、`32c8426d3` 的失败终态保护及 `2cea29d6b` 的 pending 隔离和无副作用恢复；主干整合基线为 `f2fc5a6c0`。没有改写这些上游提交或缩减本 PR 范围。

| 问题 | 本次改动与实际回归 | 尚需验证 |
|---|---|---|
| 修改计划后同一汇合重复唤醒 | `internal-parent-wait/recovery/delivery` 使用 parent 级 ownership 与 intent claim journal；稳定 native ID 不依赖 wait revision。覆盖连续修改、并发恢复、取消、时钟回拨、旧 final、wait 投影丢失及坏 parent 隔离；去掉 claim 守卫后实际 dispatch 从1变2 | 真实模型请求次数和原入口多轮接续 |
| 附件变更后 completed/none 不能重算 | `claimOperation` 允许同一父任务、同一逻辑任务的新计划在全部事实有无副作用证据时重新计算；跨任务、已写、未知和冲突仍阻断。真实 control→runtime→outbox→wire 回归覆盖依赖产物更新、迟到写入及领取后中断 | 原用户实际工具与平台写入回执 |
| 更换 operationKey 绕过同任务历史 | control 对历史 taskId 的 operationKey 保持不可变，删除后重加或重启也不能换键；新独立业务操作可用独立任务。新旧输入仍可按上条规则复算 | 业务 Skill 提供稳定、正确的资源/action/business key；不声称能从任意自然语言识别所有同义业务操作 |
| 五个任务全部投向同一 Bot | source-host 持久排队和容量预留，能力/权限硬匹配后批内、跨 parent/app 负载均衡；target-host SQLite 原子 admission 限制跨 source 的并发。覆盖两 Bot 容量各1、五任务、固定执行者、依赖、取消、重启、旧代停止回报和写盘中断 | 真实混合部署吞吐与离线替代 |
| 容量等待重新引入频繁磁盘访问 | 结果/STOPPED/presence 事件驱动继续派发，低频兜底；无变化不重写容量文件，同 parent 每事务只读一次。50子任务实测从1次写+各50次状态/事实读取降至0次写+各1次读取；另以60子任务反复读取验证 inode/mtime 不变 | 长时间真实 CPU、磁盘及任务堆积数据 |
| worker 退出被误当作 native 执行停止 | 物理执行槽不因 RESULT/CANCEL/进程退出释放；宿主 STOPPED 必须绑定确切原生 turn/generation 或证明从未启动。停止凭证先持久化，出站失败后恢复同一回报，未知业务副作用仍保留围栏 | 各实际 backend 的取消、独立停止回读及故障联调 |

远端 `c0f3697e4` 的 CI 实际发现4个新增文件未登记 Vitest 分区，Bun self-check 又发现 scope 空数组被参数行展开。修复保留全部用例及断言，登记需要 Vitest 模块替换的文件，并把 scope 数据改成对象行；本地 self-check 与关联5文件110项通过。该结果不是远端新 SHA 的 CI 结论。

`6b0c4d2eb` 基线上开发快照的综合定向回归为 **81 文件、2273 项通过**，尚须在全部修复冻结后的最终提交上重跑，并继续远端 CI。真实多 Bot、真实本人认证读写、30分钟/2小时零请求和同题单 Agent 对照仍为待验；不以 fake timer、loopback HTTP fixture 或账本无记录替代。


### 交接时仍未关闭的阻断

开发按请求停止并交接，**不代表本 PR 已完成或可合入**。新增 native-close 独立回归发现：already-closed remote-runner 仍保留 remoteSessionId 时，仅凭本机 PID 不存在和本地 backing target 为空，可能错误触发 `onExecutionStopped`。没有远端停止凭证，不能据此发送 STOPPED 或释放执行槽。该用例保持失败，不改成跳过或期望成功；具体入口和接续项见 [实施交接](../internal-task-handoff-20261211.md)。其余组件已通过的证据仍保留，但不能覆盖此已确认风险。
