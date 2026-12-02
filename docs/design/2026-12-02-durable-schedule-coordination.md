# Durable Schedule Coordination: Cross-Replica Deduplication & Drain-Aware Firing

## 背景

`BOTMUX_COORDINATION_MODE=primary` 与 Durable Replica Pool（#4177）已解决飞书入站消息的跨副本幂等、分区串行、容量门控与远程排空，但本地定时任务循环 `src/core/scheduler.ts` 在多副本下仍各自独立触发：

1. 同一 `larkAppId` 的多个副本加载同一份定时任务时，到达 `nextRunAt` 会同时触发 N 份重复执行；
2. 已被标记为 `draining`、达到容量上限或停机中的副本仍会继续触发新的定时任务，而不是让健康空闲副本接管。

本设计完全复用现有 provider-neutral `DurableCoordinationStore` 合同（`acquireSessionLease` / `releaseSessionLease` / `readAuxiliaryState` / `writeAuxiliaryState`），不引入任何外部数据库驱动或平台依赖；默认单机模式（`disabled`/`shadow`）下零行为变化。

## 键空间与精确一次语义

- **Key**：`auxiliary::schedule-fire::<larkAppId>::<taskId>::<occurrenceKey>`
- **确定性 `occurrenceKey`**（不依赖各副本的本地 tick 墙钟毫秒或既有相位偏差）：
  - `untilDone` 截止收尾轮：`deadline:<epochSec>`（重试轮次按 `finalFailures` 派生 `deadline:<epochSec>:retry:<n>`）
  - 一次性任务（`once`）：`once:<epochSec>`（基于 `nextRunAt` 或 `parsed.runAt`）
  - 固定间隔任务（`interval`）：`interval:<minutes>:<slot>`（基于 `createdAt` 锚点按周期 `minutes * 60_000` 归整的确定性网格槽位，天然容忍启动期既有相位差与跨秒边界抖动）
  - Cron 任务（`cron`）：`due:<epochSec>`（基于 `nextRunAt` 归整到秒级整数）
- **记录信封（`botmux.schedule-fire` v1）**：
  - 认领字段：`version: 1`、`type: 'botmux.schedule-fire'`、`larkAppId`、`taskId`、`occurrenceKey`、`ownerReplicaId`、`runId`、`claimedAt`、`expiresAt`、`plannedNextRunAt?`（赢家实际落库的下一周期 ISO 精确字符串）。
  - 可选 `settlement`：`outcome / settledAt`，以及按需携带的 `repeat: { completed, exhausted }` 或去除 run-local `finalRunId` 的 `untilDone` 状态。认领与结算是两个可重试的持久化阶段。

## 触发判定与状态机

`scheduler.ts` 的 `tick()` 在单飞锁（`tickInFlight`）保护下，对每个到期且非人工强制（`!task.manualRunRequested`）的自动任务执行门控：

1. **副本池让渡（`yielded`）**：若 `shouldYield()` 返回 `true`（本副本处于 `operator_drain`、`capacity_full`、`load_skew`、启动对账未完成或 `shuttingDown`），本次 tick 不认领、不推进本地 `nextRunAt`，让健康同行接管。
2. **原子抢占（`claimOccurrence`）**：
   - 持 key 短租约读取记录：
     - 已存在有效记录 → 返回 `{ kind: 'already_claimed', record }`：本副本**不执行**：
       - 普通周期/一次性任务：直接逐字节采用赢家记录中的 `plannedNextRunAt`（旧记录缺省时回退 `computeNextRun`），保证赢家与落选副本毫秒级完全同相，不因 `T0`/`T1` 跨秒而发生 key 分裂；
       - 有限 `repeat`：未结算时保留原 occurrence 等待；已结算后采用共享 `repeat.completed` 与 `plannedNextRunAt`，达到 `times` 时同步本地终态。恢复副本逐条重放保留期内的结算，不能 fast-forward 漏算同行轮次；错过且无人认领的 occurrence 只记 missed，不迟到执行。calendar / precondition skip 的共享计数保持不变；
       - `untilDone` 截止收尾轮：未结算时停在原 `deadline:` occurrence，不 latch 远端 `runId`、不推进常规 cadence。共享 open + `finalRetryAt/finalFailures` 后，所有副本采用同一重试窗口并在到点时竞争对应 `retry:<n>` key；共享 done/expired 后才同步本地终态。操作员释放且没有 retryAt 时，同一 key 可通过 revision CAS 重新认领。
     - 不存在记录 → 以 `expectedRevision: null` 严格首写 CAS 写入本副本记录（含 `plannedNextRunAt`）：
       - `written` → 返回 `{ kind: 'claimed' }`，仅赢家进入本地 `claimRun` 与执行分发；
       - `conflict` → 读回赢家记录按 `already_claimed` 处理；
       - `occupied` / `stale_lease` / 存储异常 → **fail-closed** 返回 `unavailable`，不执行也不推进 `nextRunAt`，下一 tick 重试。
3. **原子结算（`settleOccurrence`）**：生命周期赢家在本地终态写入后，以原 occurrence key（重启时按 runId 分页找回）、同 key 短租约、`expectedRevision=已读 revision` 发布结算；记录 runId 不匹配时拒绝覆盖。本地写成功而共享写失败会保留 pending，下个 tick 重试，daemon 关闭前执行 best-effort flush；重启对最近终态做幂等补发。只有存储明确写成功才清除 pending。
4. **人工强制触发（`manualRunRequested`）**：保留在收到请求的宿主本地执行语义，不与自动周期键冲突。
5. **低频过期记录清理**：记录自带 `expiresAt`（默认 7 天保留期）；当协调存储提供可选 `deleteAuxiliaryState`（与 #4316 衔接）时，`claimOccurrence` 按 `gcIntervalMs`（默认 1 小时）机会式触发一次由 `auxiliary::schedule-fire::gc-lease` 串行保护的后台 `pruneExpiredClaims`，边扫描边按租约 + 重读 revision CAS 安全回收过期 claim。

## 已知边界

- interval 启用门控时若既有相位差跨过 createdAt 网格槽边界，首轮仍可能各自认领；下一周期通过已共享的相邻槽记录与 `plannedNextRunAt` 收敛，不持续分裂。
- 当前 GC 回收 auxiliary state；`durable_session_leases` 的 occurrence 行仍由通用租约实现保留（release 只过期、不删除），需要 provider 层的租约 GC 配套治理。
