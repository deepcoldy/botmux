# Durable Replica Pool: Multi-Instance Registry, Capacity-Aware Claim Governance & Unified Drain Control

## 背景

`BOTMUX_COORDINATION_MODE=primary` 已提供跨副本的入站幂等、分区有序消费、Session lease/epoch fencing、配置双 SHA CAS 与跨副本终端路由，但多实例集群仍缺少两块面向运维与算力均衡的通用控制面能力：

1. **多实例统一视图与远程排空**：Dashboard 与 CI/CD 无法从共享协调存储统一查看集群内全部副本的实时健康度、活跃会话/在途轮次、资源容量与版本，也无法从任意 Dashboard 节点向指定副本下发持久化 `drain` / `resume` 指令并确认该副本已真正生效且排空。
2. **容量感知准入与负载分摊**：各副本目前独立轮询 `claimNextInbox`，在某个副本接近容量上限或明显热于健康同行副本时不会主动让渡新分区认领；外层网关或后续跨副本转发模块也缺少统一的最小负载选点原语。

本设计完全复用现有 provider-neutral `DurableCoordinationStore` 合同（`readAuxiliaryState`、`listAuxiliaryStates`、`writeAuxiliaryState`、`acquireSessionLease` / `releaseSessionLease`），**不引入任何具体数据库驱动、云厂商或容器平台依赖**，且在默认单机模式（`BOTMUX_COORDINATION_MODE=disabled`）下零行为变更。

## 键空间与读写分离

所有记录写入 `DurableAuxiliaryStateStore`，采用严格的**上报态 / 控制态分离**，避免心跳写与运维排空写互相覆盖：

- **副本组件上报态（Reported State）**
  - Key：`auxiliary::replica-pool::node::<replicaId>::bot::<larkAppId>`（由对应 Bot daemon 写入）
  - Key：`auxiliary::replica-pool::node::<replicaId>::host`（由对应副本 Dashboard 可选写入，上报宿主机 CPU / 内存与版本）
  - 写入边界：每个 key 仅由对应进程持有同名短租约写入，单 Pod 多 Bot 场景下各 daemon 互不争锁。
  - 字段：`version`、`type`、`replicaId`、`component`（`bot` | `host`）、`larkAppId?`、`status`（`serving` | `draining` | `offline`）、`claimPausedReason`（`none` | `operator_drain` | `capacity_full` | `load_skew` | `shutdown`）、`activeSessions`、`activeTurns`、`maxSessions?`、`cpuPercent?`、`memoryUsedBytes?`、`memoryLimitBytes?`、`versionTag?`、`startedAt`、`heartbeatAt`、`expiresAt`、`appliedControlGeneration`。
- **副本运维控制态（Desired Control State）**
  - Key：`auxiliary::replica-pool::control::<replicaId>`
  - 写入边界：由管理员经 Dashboard API 持同名短租约 + `expectedRevision` CAS 写入，单调递增 `generation`。
  - 字段：`version`、`type`、`replicaId`、`mode`（`serving` | `draining`）、`generation`、`reason?`、`requestedBy?`、`requestedAt`。

### 状态机与不变量

1. **无写冲突**：daemon 心跳只写 `node::`，运维排空/恢复只写 `control::`；二者永不竞争同一记录。
2. **排空确认证明**：副本每次心跳对账 `control::<replicaId>`，进入 `draining` 并暂停 `inbox.pauseClaims()` 后把 `appliedControlGeneration` 回写到 `node::`。只有副本内全部存活 Bot 组件都满足 `appliedControlGeneration >= control.generation`，聚合视图才标记 `drainConfirmed: true`；同时满足 `activeTurns === 0`（可选要求 `activeSessions === 0`）才标记 `drained: true`。
3. **故障与优雅下线**：优雅停机时尽力写入 `status: 'offline'` 且 `expiresAt: now` 的墓碑；进程硬崩后由 `expiresAt <= now` 自动过期为 `offline`，不参与选点也不阻塞同行。
4. **损坏记录隔离**：分页遍历 `listAuxiliaryStates` 校验游标严格单调递增与页数上限；损坏或非法信封按 `quarantined` 计数跳过，不击穿整群查询。

## 容量感知认领门控与最小负载选点

### 1. `evaluateReplicaClaimGate`（多实例资源均衡）

daemon 在每次心跳周期评估本副本是否应继续认领新 inbox 分区：

1. **优先级 1 — 运维排空（`operator_drain`）**：`control.mode === 'draining'` → 立即 `pauseClaims()`。
2. **优先级 2 — 容量封顶（`capacity_full`）**：若配置 `BOTMUX_REPLICA_MAX_SESSIONS` 且本副本活跃会话数 `>= maxSessions` → `pauseClaims()`，让有余量的健康同行承接新会话。
3. **优先级 3 — 负载偏斜让渡（`load_skew`）**：若显式配置 `BOTMUX_REPLICA_LOAD_SKEW_THRESHOLD`（正整数 `K`），且集群中存在至少一个**未过期、非 draining、未达容量上限**的同行副本满足 `peer.activeSessions + K <= self.activeSessions` → 暂时 `pauseClaims()` 让更空闲的副本抢占新分区。
   - **防死锁不变量**：由于条件要求存在严格更轻的健康同行（`<` 严格偏序），全集群负载相等、同行离线或同行均在排空/满载时，`load_skew` 永远不会触发，不可能出现全员互相谦让的活锁。
4. 停机期间（`shuttingDown === true`）始终冻结认领；若停机被拒绝回退，恢复认领前重新按当前门控判定，不会把正在 `draining` 的副本错误恢复接单。

### 2. `selectTargetReplica`（最小负载选点原语）

面向统一网关、Dashboard 及后续跨副本转发模块（1C），从集群快照中过滤出 `liveness === 'online'`、`effectiveStatus === 'serving'` 且具备容量余量的副本，按以下确定性全序选出最佳目标：

1. 若配置了 `maxSessions`，优先比较利用率 `activeSessions / maxSessions`（无上限副本与有上限副本并存时按有效负载比较）；
2. 活跃在途轮次 `activeTurns` 更少者优先；
3. 活跃会话数 `activeSessions` 更少者优先；
4. 已上报的 `cpuPercent` 更低者优先；
5. 稳定字典序 `replicaId` 打破平局。

## 配置项（全 provider-neutral，默认零侵入）

| 环境变量 | 默认值 | 说明 |
| --- | --- | --- |
| `BOTMUX_REPLICA_ID` | `MY_POD_NAME \|\| HOSTNAME \|\| ...` | 副本唯一稳定标识 |
| `BOTMUX_REPLICA_POOL_ENABLED` | `primary` 下默认启用，`0` 关闭 | 是否启用副本池心跳与排空对账（`disabled`/`shadow` 下永不激活） |
| `BOTMUX_REPLICA_HEARTBEAT_MS` | `10000` | 心跳与控制面对账周期（ms，范围 `1000–60000`） |
| `BOTMUX_REPLICA_TTL_MS` | `35000` | 节点心跳 TTL（ms，范围 `5000–300000`，且须 `> heartbeatMs`） |
| `BOTMUX_REPLICA_MAX_SESSIONS` | 未设置（不封顶） | 单副本活跃会话软上限，达到后暂停认领新 inbox |
| `BOTMUX_REPLICA_LOAD_SKEW_THRESHOLD` | 未设置（关闭偏斜让渡） | 比最闲健康同行多出至少 `K` 个活跃会话时主动让渡新认领 |

## Dashboard 统一管理接口

挂在 Dashboard 认证门禁之后（单机模式返回只读单节点摘要，写接口返回 `409 coordination_not_primary`）：

- `GET /api/replicas`：返回 `coordinationMode`、`localReplicaId`、`summary`、`replicas[]`、`recommendedTarget`、`quarantinedCount`。
- `POST /api/replicas/:replicaId/drain`（仅本机管理身份 + 控制类 CSRF 门禁）：下发 `draining` 控制指令，支持 `{ reason?: string }`。
- `POST /api/replicas/:replicaId/resume`（仅本机管理身份 + 控制类 CSRF 门禁）：下发 `serving` 恢复指令，支持 `{ reason?: string }`。

## 兼容边界与验证

- 与并行轨道完全隔离：不改动 `remote-runner-*`、`durable-remote-*`、`durable-terminal-*`、`terminal-*`、`worker.ts` 及 1C 预留模块。
- 单机默认模式（`disabled`）零额外定时器、零存储写入。
- 测试覆盖：
  - `test/durable-replica-pool.test.ts`：真实 SQLite 协调存储上的读写分离、租约 fencing、CAS 冲突、多 Bot 聚合、过期判定、损坏隔离、分页、最小负载选点与偏斜防死锁。
  - `test/durable-replica-pool-runtime.test.ts`：多副本心跳对账、远程 drain/resume 联动 `pauseClaims`/`resumeClaims`、容量封顶、负载均衡让渡、停机墓碑与存储瞬时异常容错。
  - `test/replica-pool-api.test.ts`：Dashboard HTTP 路由鉴权、CSRF 校验、单机降级、跨副本排空与错误码。
