# Durable Schedule Coordination: Cross-Replica Deduplication & Drain-Aware Firing

## 背景

`BOTMUX_COORDINATION_MODE=primary` 与 Durable Replica Pool（#4177）已解决飞书入站消息的跨副本幂等、分区串行、容量门控与远程排空，但本地定时任务循环 `src/core/scheduler.ts` 在多副本下仍各自独立触发：

1. 同一 `larkAppId` 的多个副本加载同一份定时任务时，到达 `nextRunAt` 会同时触发 N 份重复执行；
2. 已被标记为 `draining`、达到容量上限或停机中的副本仍会继续触发新的定时任务，而不是让健康空闲副本接管。

本设计完全复用现有 provider-neutral `DurableCoordinationStore` 合同（`acquireSessionLease` / `releaseSessionLease` / `readAuxiliaryState` / `writeAuxiliaryState`），不引入任何外部数据库驱动或平台依赖；默认单机模式（`disabled`/`shadow`）下零行为变化。

## 键空间与精确一次语义

- **Key**：`auxiliary::schedule-fire::<larkAppId>::<taskId>::<occurrenceKey>`
- **确定性 `occurrenceKey`**（不依赖各副本的本地 tick 墙钟毫秒）：
  - `untilDone` 截止收尾轮：`deadline:<epochSec>`（基于 `untilDone.deadline`）
  - 一次性任务（`once`）：`once:<epochSec>`（基于 `nextRunAt` 或 `parsed.runAt`）
  - 周期/Cron 任务（`cron` / `interval`）：`due:<epochSec>`（基于 `nextRunAt` 归整到秒级整数）
- **记录信封（`botmux.schedule-fire` v1）**：
  - `version: 1`、`type: 'botmux.schedule-fire'`、`larkAppId`、`taskId`、`occurrenceKey`、`ownerReplicaId`、`runId`、`claimedAt`、`expiresAt`。

## 触发判定与状态机

`scheduler.ts` 的 `tick()` 在单飞锁（`tickInFlight`）保护下，对每个到期且非人工强制（`!task.manualRunRequested`）的自动任务执行门控：

1. **副本池让渡（`yielded`）**：若 `shouldYield()` 返回 `true`（本副本处于 `operator_drain`、`capacity_full`、`load_skew`、启动对账未完成或 `shuttingDown`），本次 tick 不认领、不推进本地 `nextRunAt`，让健康同行接管。
2. **原子抢占（`claimOccurrence`）**：
   - 持 key 短租约读取记录：
     - 已存在有效记录 → 返回 `{ kind: 'already_claimed', record }`：本副本**不执行**，并将本地 `lastRunAt` / `nextRunAt` 对齐推进到赢家 `claimedAt` 之后的下一周期（`once` 任务自然收敛为不再触发，`interval` 任务保持相位对齐）。
     - 不存在记录 → 以 `expectedRevision: null` 严格首写 CAS 写入本副本记录：
       - `written` → 返回 `{ kind: 'claimed' }`，仅赢家进入本地 `claimRun` 与执行分发；
       - `conflict` → 读回赢家记录按 `already_claimed` 处理；
       - `occupied` / `stale_lease` / 存储异常 → **fail-closed** 返回 `unavailable`，不执行也不推进 `nextRunAt`，下一 tick 重试。
3. **人工强制触发（`manualRunRequested`）**：保留在收到请求的宿主本地执行语义，不与自动周期键冲突。
4. **过期记录清理**：记录自带 `expiresAt`（默认 7 天保留期）；协调存储支持可选 `deleteAuxiliaryState` 时可通过 `pruneExpiredClaims` 按租约 + revision CAS 安全清理。
