# 内部多 Agent 实施交接

## 当前边界

继续同一 PR [#5067](https://github.com/deepcoldy/botmux/pull/5067)，分支 `feat/internal-agent-runtime-20261211`。开发已按请求停止；本交接不构成合入、部署或真实业务写入批准。正式实例未替换，未重启。

必须保留单 PR 完整范围：BotMux 所需的源码能力在此 PR 完成，不把执行链拆到后续 PR，也不沿用旧 receive-only 头的评审批准。整体矩阵在 [实施与验收计划](plans/2026-12-11-internal-task-foundation.md)。

## 已保存的实现

- 主干 `f2fc5a6c0`、PR 上游 `428e3ebdd` 和 `2cea29d6b` 已整合，保留原始事件归属、失败终态、pending 隔离和全执行无副作用恢复。
- 修订输入及附件后的 completed/none 任务可重新计算；同任务历史 operationKey 不可随意换键，未知或已有写入仍受保护。
- parent 级唤醒所有权、稳定 intent claim journal 与交付责任继承；wait 投影丢失不等于未发送，坏 parent 不阻断其他 parent。
- source-host 批次与跨父任务容量预留、排队、负载均衡；target-host 事务化 admission；STOPPED 与业务副作用分离。
- 等待改为事件驱动和低频恢复；无变化不重写容量文件，同父任务读取在事务内复用。
- 原生取消复用现有 close/readback 的接线已保存，但存在下述安全阻断，不能启用。

## 首要待修：远端停止证明误判

**已证实，未修。** `test/internal-task-native-close-adversarial.test.ts` 最后一项调用真实 `worker-pool.closeSession`：持久行已 closed，但仍有 remoteSessionId；本机 supervisor PID 已不存在。新增 `onExecutionStopped` 回调触发1次，正确值应为0。

涉及：
- `src/core/worker-pool.ts` 的 `settleClosedCapacity` 与新增 `onExecutionStopped`。
- `prepareRemoteRunnerExplicitClose` 对 closed 行的早返回。
- `src/services/internal-task-worker-runtime.ts` 的取消对账与 slot 释放。

本地 closed、dead PID 和无本地 backing 不能证明远端 native 工作已停止。必须取得原远端执行的有效关闭/读回凭证，或明确保持对账状态。**不得删除该红测试、放松 STOPPED 校验或通过扩大超时掩盖。**

还未完成的相关审查：
1. live remote prepare/commit 的停止回调正反路径及其他远端 backend 的冷恢复。
2. 并发加入已有 close 请求时，后来的回调是否可靠接续。
3. 回调到 durable stop proof 写入之间崩溃后，如何从独立执行凭证恢复。

## 验证事实与缺口

- 较早整合快照：81文件、2273项定向回归通过；不是最终冻结快照的结论。
- parent ownership 的两项独立失败已修复，原断言通过；撤回守卫会实际重复派发2次。
- 容量独立4项通过；错误代 stop 不能释放槽，SQLite 半写回滚，STOPPED 出站失败可恢复。
- `2cea29d6b` 原5项加容量交叠独立5项：10项通过，覆盖迟到none、取消、容量阻挡、I/O失败与重启。
- native-close 独立检查当前3通过、1失败；失败即上面的远端误判。此前新增真实 close 组件与 target capacity 30项通过不能抵消该失败。
- 原 execution-capacity-admin 的5项失败在干净 `6b0c4d2eb` 基线同环境也复现；夹具显式声明 fake backing 缺失后18项通过，exists/unknown 负向未放松。
- 远端 CI 曾因新增测试漏登记 Vitest 分区而失败；相关登记及 Bun scope 参数化修复已提交，不能将旧 CI 结论套给新提交。
- 本地 Bun 为1.4.2，CI要求1.4.4；隔离下载尝试在收尾时已停止，没有安装或替换共享运行时。

最终冻结快照：84个文件中83个通过、1个失败；2300项测试通过、1项失败，唯一失败即远端 native-close 误判。`bun run build` 与 `git diff --check` 通过。完整日志在本地 `tmp/full-runtime-review/handoff-{suite,build}.log`。失败用例原样保留；该提交是待修交接版本，不是发布候选。

## 实际环境尚未验收

没有取得可用的完整隔离测试资源，之前的资源询问收到的是继续开发要求，不是测试群/实例或部署批准。不得把空输入当成同意，不借正式 Bot 充当测试资源。

仍需同一最终提交构建配合外围适配，完成：非管理员私聊/群/话题、固定群真实 @ 与跨应用附件、同异机混合、原用户实际 CLI/Git/业务读写及授权恢复、取消和故障恢复、原入口正文与附件交付。

请求级 recorder 已提供，但没有真实模型30分钟/2小时等待或同题单 Agent 对照数据。`modelCalls`、`requestCoverage`、`zeroWaitTokenProof` 在缺证据时继续为 unknown；不得用空账本、fake timer 或 HTTP fixture 声称零消耗。

## 本机恢复入口

工作区位于 `~/code/worktrees/botmux-internal-agent-20261211`。日志和只供测试的快照在该工作区的 `tmp/full-runtime-review/`、`tmp/protocol-validation/`、`tmp/wake-owner-mutation/`。同步前后 patch/tgz 和 stash 均保留，不能在确认源码全部可从提交恢复前清理。

恢复时先 fetch 并核验 PR 真实 head，避免覆盖维护者同期提交；随后优先修已确认红用例，再按同一 SHA 重跑构建、Bun/Vitest 和真实端到端。没有任何已登记的后续后台开发或自动部署任务。
