# 多副本集群部署与 `botmux replicas` 运维指南

在 `BOTMUX_COORDINATION_MODE=primary` 下，多个 Botmux 副本通过统一的外置持久协调存储
（`DurableCoordinationStore`）协同运行，提供副本池注册、容量感知认领门控、排空与滚动发布、
定时任务跨副本防重、只读集群观测与 Prometheus 指标、跨副本签名 Trigger 转发、Dashboard 跨副本持久会话、
Webhook 跨副本幂等以及持久化辅助状态统一保留 GC。

`botmux replicas` 是多副本协调资源池的宿主 shell 运维入口，与 Dashboard「监控 → 多副本资源池」面板操作同一份持久化控制态。
后端存储与聚合由 `src/services/durable-replica-pool.ts` 提供，HTTP 接口由
`src/dashboard/replica-pool-api.ts` 提供。

### 相关设计文档索引

| 能力模块 | 设计文档 |
| --- | --- |
| 持久协调契约与 Provider 运行时 | [`durable-coordination-contract.md`](design/2026-10-04-durable-coordination-contract.md) · [`durable-coordination-provider-runtime.md`](design/2026-10-05-durable-coordination-provider-runtime.md) |
| 多副本资源池、容量门控与排空 | [`2026-12-01-durable-replica-pool.md`](design/2026-12-01-durable-replica-pool.md) |
| 定时任务跨副本租约防重与排空让渡 | [`2026-12-02-durable-schedule-coordination.md`](design/2026-12-02-durable-schedule-coordination.md) |
| 只读集群观测、Prometheus 与 `/__ready` | [`2026-12-03-cluster-observability-and-readiness.md`](design/2026-12-03-cluster-observability-and-readiness.md) |
| 跨副本 Peer 发现与 Trigger 双向签名转发 | [`2026-12-05-durable-peer-trigger-forwarding.md`](design/2026-12-05-durable-peer-trigger-forwarding.md) |
| Dashboard 跨副本持久会话与集群级撤销 | [`2026-12-05-durable-dashboard-sessions.md`](design/2026-12-05-durable-dashboard-sessions.md) |
| 跨副本持久化 Scoped API Token | [`2026-12-08-durable-api-tokens.md`](design/2026-12-08-durable-api-tokens.md) |
| 跨副本持久化 Webhook 幂等 | [`2026-12-05-durable-webhook-idempotency.md`](design/2026-12-05-durable-webhook-idempotency.md) |
| 持久化辅助状态统一保留 GC | [`2026-12-05-durable-auxiliary-gc.md`](design/2026-12-05-durable-auxiliary-gc.md) |

## 生效前提

命令直接复用 durable coordination 运行时，必须在**主协调副本所在主机的可信宿主 shell** 中运行：

- `BOTMUX_COORDINATION_MODE=primary`；
- `BOTMUX_COORDINATION_PROVIDER_BIN` 指向绝对路径、可执行的协调 provider
  （可选 `BOTMUX_COORDINATION_PROVIDER_ARGS_JSON` 传 JSON 字符串数组），
  环境契约见 [`docs/design/2026-10-05-durable-coordination-provider-runtime.md`](design/2026-10-05-durable-coordination-provider-runtime.md)。

在 botmux 会话内派生的 CLI 进程（环境含 `BOTMUX_SESSION_ID` 或
`BOTMUX_ORIGIN_CHANNEL_ID`，或处于隔离/沙盒 CLI 进程）执行本命令会被直接拒绝，
退出码 2：`replicas command is available only from a trusted host shell`。

单机默认模式（`BOTMUX_COORDINATION_MODE` 未设置或为 `disabled`）下没有资源池数据，
Dashboard 面板也不渲染；本命令会报 `BOTMUX_COORDINATION_MODE=primary is required`。

## 子命令

```bash
botmux replicas list [--bot <cli_AppId>] [--json]
botmux replicas drain <replicaId> [--reason <text>] [--actor <id>]
  [--wait] [--timeout <sec>] [--poll-ms <ms>] [--json]
botmux replicas resume <replicaId> [--reason <text>] [--actor <id>] [--json]
```

- `<replicaId>` 必须通过 `normalizeReplicaId` 的安全标识校验（非空、≤128 字符、
  不含 `::` 等）。
- `--reason` 最长 512 字符、`--actor` 最长 256 字符，均为单行文本（不允许换行/NUL）；
  不传 `--actor` 时默认 `cli:$USER`。
- `--timeout` 范围 1–86400 秒，默认 300；`--poll-ms` 范围 50–60000 毫秒，默认 1000。
- 所有子命令支持 `--json`，输出机器可读结果；不带 `--json` 时 `list` 输出对齐表格，
  变更命令输出一行结果。

### `list` 与 `--bot` 的语义

`list` 始终展示**全集群**副本的状态表与汇总（在线/接单中/排空中/已排空/离线、
会话数/上限、在途轮次、CPU、控制代次、Bot appId 列表）。

`--bot <cli_AppId>`（格式 `cli_` 加字母数字）**只影响「推荐落点」的选点范围**：
推荐目标只在该 app 对应、在线且接单中的 bot 所在副本中按最闲规则选择；
它不过滤表格行，也不改变汇总计数。不传 `--bot` 时按全集群容量选点。

### `drain` / `resume`

`drain` 向控制键写入 `mode=draining` 的持久控制态（`generation` 单调递增），
各副本心跳对账后暂停认领新会话、结算在途工作；`resume` 写入 `mode=serving` 恢复接单。

不带 `--wait` 时，命令只确认控制记录已落盘（`ok:true`，返回新的 `control` 代次），
不等待副本实际排空。

带 `--wait` 时，命令按 `--poll-ms` 轮询集群快照，直到目标副本满足以下任一终态：

- 该副本**曾上报过 node 记录**（有 bot/host 节点证据）且聚合为 `drainConfirmed && drained`
  （所有在线 bot 已上报 draining 且 `appliedControlGeneration >= controlGeneration`，
  活跃会话与在途轮次均为 0）；
- 该副本曾注册、随后离线（节点过期或离线墓碑）。

退出码：

| 退出码 | JSON `error` | 含义 |
| --- | --- | --- |
| 0 | — | 控制写入成功；`--wait` 时表示已确认排空或曾注册副本已离线 |
| 1 | `replica_control_<kind>` | 控制写入未应用（如租约占用 `occupied`、版本冲突 `conflict`） |
| 1 | `drain_superseded` | 等待期间出现更高代次且目标模式不是 draining（被 resume/serving 覆盖），立即失败 |
| 1 | `drain_timeout` | 总预算耗尽仍未确认排空：快照中仍有会话/轮次，或控制写入/某轮快照 I/O 超过剩余预算（含慢 provider）；尚未成功拉回任何快照时的超时也归此类。控制写阶段超时带 `phase:"control_write"`、`outcome:"unknown"`，须先 `list` 核查（见下） |
| 1 | `drain_target_not_registered` | 已成功拉回集群快照、但等待全程未观察到该 replicaId 的任何 node 记录：control-only 幻影（ID 拼错、副本从未注册或 node 记录缺失）不被当作排空成功 |
| 2 | — | 参数错误、会话内调用、缺少 primary/provider 环境或存储/协议异常（错误信息打到 stderr） |

`drain_target_not_registered` 是 fail-closed 保护：聚合层会把只有控制记录的 ID
投影成 `offline/drained`，但 `--wait` 不接受这种没有节点证据的终态，避免 CI/CD
滚动门禁因 ID 错误或节点未注册而误放行。

**超时不等于变更未发生。** `raceWithBudget` 只让命令停止等待，不取消底层
`setControlMode` 写入或 provider I/O：控制写阶段超时（JSON 带
`phase:"control_write"`、`outcome:"unknown"`）时，控制记录可能在命令返回后才
落盘（外部 provider 还存在「远端已提交、本地未收到响应」的窗口）。自动化遇到
`drain_timeout` 后应先执行 `botmux replicas list --json` 核查目标副本的
`control` 代次与 `desiredMode`，再决定重试 drain 还是 resume，不要把超时当作
「没有下发过排空」。超时类结果返回时，CLI 入口会直接 `terminate()` 协调
provider 子进程（不等 graceful close 的 provider 请求超时）。`--timeout`
约束的是命令的等待阶段：超时清理不再额外等待 graceful provider close；但
CLI 自身启动、provider 启动与握手发生在 deadline 之外，真实进程总耗时会比
`--timeout` 多一个固定启动开销（`--timeout 1` 的慢 provider 探针实测约
1.7–1.8 秒退出）。非超时路径仍走 graceful close。

## CI/CD 滚动发布示例

```bash
# 1. 查看集群，拿到要排空的副本 ID
botmux replicas list --json

# 2. 下发排空并等待真正排空；被人工/其他流程 resume 覆盖时非零退出
botmux replicas drain "$REPLICA_ID" \
  --reason "rolling deploy $CI_COMMIT_SHA" \
  --actor "ci:$CI_JOB_ID" \
  --wait --timeout 600 --poll-ms 2000 --json

# 3. 发布完成后恢复接单
botmux replicas resume "$REPLICA_ID" \
  --reason "deploy finished" --actor "ci:$CI_JOB_ID" --json
```

`--wait` 的 `--timeout` 是覆盖整个等待过程的总墙钟预算：deadline 在
`setControlMode` 控制写入之前建立，控制写入与每轮 `listClusterSnapshot()`
都通过 `raceWithBudget` 施加剩余预算上限——慢的在途 I/O 不会把命令的等待
拖到 `--timeout` 之外（实测 2.5s 慢快照配合 `--timeout 1` 约 1s 返回）。
预算竞速不通过 AbortSignal 取消底层 I/O；超时返回后 CLI 硬终止 coordination
provider（见上「超时不等于变更未发生」），清理不再额外等待 graceful close；
进程总耗时另含 CLI 启动与 provider 握手开销，不计入 `--timeout` 预算。
轮询间隔仍由 `--poll-ms` 控制，每轮结束按剩余预算 sleep。

## Dashboard 面板

Dashboard 监控页（`#/monitoring`）的「多副本资源池」面板与本命令操作同一套集群 API：

- 仅当 `/api/replicas` 返回 `coordinationMode === 'primary'` 时渲染并拉取 `/api/cluster/overview`；
  单机默认模式下面板不出现，监控页不会发起 `/api/cluster/overview` 请求。
- 顶部展示副本在线/接单/排空状态、会话与在途轮次容量、推荐落点，以及来自 `/api/cluster/overview` 的
  持久会话数、跨副本定时任务租约与可接管数、集群均值/峰值 CPU、集群总内存和部分分区降级告警。
- 排空/恢复按钮调用 `POST /api/replicas/:replicaId/drain|resume`，
  携带页面注入的 CSRF 票据（`x-botmux-csrf`）；服务端要求管理员身份
  （`canManageHost`）与 CSRF 校验，非 primary 模式写请求返回 409。
- 操作失败在面板内以 `role="alert"` 显示服务端错误；成功后立即刷新副本池与集群概览快照，
  10 秒常规轮询继续。

## 集群观测、Prometheus 指标与 `/__ready` 探针

多副本部署可直接对接 Kubernetes / 负载均衡探针与 Prometheus 采集（设计见
[`docs/design/2026-12-03-cluster-observability-and-readiness.md`](design/2026-12-03-cluster-observability-and-readiness.md)）：

- **无鉴权就绪探针 `GET/HEAD /__ready`**：
  - `serving` 返回 `200 { ok: true, ready: true, mode, status: "serving" }`；
  - `draining` / `shutting_down` / `unavailable` 返回 `503`（不泄露 `replicaId`、主机名或存储报错细节）。
  - 配合 `botmux replicas drain --wait`，滚动发布时负载均衡会自动摘除正在排空的副本，再等待在途任务清零。
- **鉴权只读集群聚合接口**（要求 Dashboard 已鉴权会话）：
  - `GET /api/cluster/overview[?larkAppId=<appId>]`：聚合副本池、集群资源、持久会话统计、定时任务认领状态、持久协调队列健康（`queues`：Inbox 排队/认领/过期认领、Outbox 待投/预留/投递中/模糊，含租约过期的 `expiredReserved`/`expiredAttempting` 派生计数、控制操作待办/模糊与告警级别 `ok|warning|critical`，需 provider 支持 `readCoordinationQueueStats`）与 `degradedSections`。
  - `GET /api/cluster/metrics[?format=prometheus|json]`：输出 Prometheus 0.0.4 文本指标（`botmux_cluster_replicas`、`botmux_cluster_active_sessions`、`botmux_cluster_active_turns`、`botmux_cluster_schedule_claims`、`botmux_cluster_durable_inbox_rows`、`botmux_cluster_durable_outbox_rows`、`botmux_cluster_durable_outbox_expired_claims`、`botmux_cluster_durable_control_operations_rows`、`botmux_cluster_durable_queues_alert` 等）或 JSON 摘要。
  - `GET /api/cluster/schedule-claims[?larkAppId=<appId>&state=live_fence|reclaimable|settled_retained|gc_eligible|all]`：按生命周期状态分页检索定时任务认领记录。

Kubernetes `readinessProbe` 最小示例。`httpGet.port` 必须填 Dashboard 容器内实际监听的
端口（默认 `7891`，可用 `BOTMUX_DASHBOARD_PORT` 覆盖；也可填容器 `ports[].name` 对应的
named port）。kubelet 直接探测 Pod IP 与该容器端口，不经过 Service/NodePort；即使 Service
暴露的端口与容器端口不同，探针仍须填容器监听端口，否则 readiness 会持续失败。

```yaml
readinessProbe:
  httpGet:
    path: /__ready
    port: 7891
  periodSeconds: 5
  timeoutSeconds: 2
  failureThreshold: 2
```

## 定时任务防重、跨副本会话、Webhook 幂等与统一 GC

在 `BOTMUX_COORDINATION_MODE=primary` 下，以下多副本可靠性能力由运行时自动启用，无需额外开启开关：

- **定时任务跨副本防重与排空让渡**：同一任务触发窗口（`occurrenceKey`）通过持久租约与 CAS 防重，确保多副本仅单次执行；排空中的副本主动让渡新窗口，崩溃遗留的可接管租约由健康副本接手（见 [`2026-12-02-durable-schedule-coordination.md`](design/2026-12-02-durable-schedule-coordination.md)）。
- **Dashboard 跨副本持久会话与集群级撤销**：H5 登录会话写入持久辅助存储，任意副本均可冷启动回水校验；登出或撤销写入集群撤销墓碑，由各副本后台轮询并在有界时间内断开活跃 SSE / 终端连接（见 [`2026-12-05-durable-dashboard-sessions.md`](design/2026-12-05-durable-dashboard-sessions.md)）。
- **跨副本持久化 Scoped API Token（`botmux token` 与设置页）**：在 `BOTMUX_COORDINATION_MODE=primary` 下，Scoped API Bearer Token（`bmx_tok_...`）自动切换至持久辅助存储（每 token 独立键 `auxiliary::api-token::id::<id>`，仅存 SHA-256 哈希，不存明文），跨副本零延迟校验、存储故障 fail-closed 返回 `503`（不回退本机 `.api-tokens.json` 或 cookie）：
  - **CLI 用法与前提**：在已配置 `BOTMUX_COORDINATION_MODE=primary` 与 `BOTMUX_COORDINATION_PROVIDER_BIN` 的可信宿主 shell 中执行 `botmux token create --name <名称> [--scopes ...] [--ttl ...]` / `list` / `revoke <tokenId>`，直接读写集群持久存储并在 `revoke` 时广播集群撤销墓碑（若仅撤销成功但跨副本广播失败，可幂等重试 `botmux token revoke <tokenId>` 或在设置页点「重试同步」）。
  - **滚动升级迁移**：首次切入 `primary` 时自动将本机 `.api-tokens.json` 中尚未迁入的 token 迁移至持久存储，并通过永久 `seen` 台账记录历史 ID，避免已吊销/损坏行被 30 天保留 GC 清理后再次重启时复活旧凭据（详见 [`2026-12-08-durable-api-tokens.md`](design/2026-12-08-durable-api-tokens.md)）。
- **Webhook 跨副本持久化幂等**：携带幂等键的 Webhook 请求在副本间共享 `in_flight / settled / released` 状态，避免重试落到另一副本导致重复触发（见 [`2026-12-05-durable-webhook-idempotency.md`](design/2026-12-05-durable-webhook-idempotency.md)）。
- **持久化辅助状态统一保留 GC**：后台由集群租约互斥执行，按公平预算与游标续扫清理过期终端路由、Peer 端点、Trigger 会话归属、Dashboard 会话、Scoped API Token（吊销或过期记录保留 30 天）、Webhook 幂等、Inbox 准入证据（`auxiliary::inbox-worker-accepted::`，按 7 天 TTL 且仅在对应 Inbox 行已 `completed` 并过完结宽限期后 fail-closed 清扫）、会话控制副作用边界围栏（`auxiliary::session-control-effect::`，按 7 天 TTL 且仅在对应控制操作已 `completed` 并过完结宽限期后 fail-closed 清扫）与副本池历史记录；活跃记录严格保留，损坏记录（含损坏的 API Token 行）保留 24 小时取证窗口，损坏/未知状态的 Inbox 准入证据与会话控制围栏行永不误删（见 [`2026-12-05-durable-auxiliary-gc.md`](design/2026-12-05-durable-auxiliary-gc.md)）。
- **终态 Inbox 保留期压缩 GC**：后台由集群租约（`auxiliary::queue-gc::lease`）互斥执行，基于权威存储时钟（`readStoreTime`）与 provider 能力协商（`pruneTerminalCoordinationRecords`）按有界批次清理超期 `durable_inbox(completed)`（连同 `durable_inbox_order`）；默认保留 30 天（`BOTMUX_DURABLE_INBOX_RETENTION_DAYS` 硬下限 7 天，支持 `BOTMUX_DURABLE_QUEUE_GC_ENABLED=false` 一键停用），绝不触碰非终态 Inbox（`queued`/`claimed`）。删除 payload 主行时必须在同一事务永久留下紧凑 tombstone（eventId、lane、partition 与完成时间）：同一稳定身份的迟到实时/历史重放只能判为 duplicate、不得再次 `inserted`，`readInboxStatus` 仍返回 completed，辅助证据可在 payload 回收后继续校验并清扫。`durable_outbox(delivered)` 与 `durable_control_operations(completed)` 是仍可重放生产者的幂等/恢复证据，本 GC 明确保留，不能按独立时间窗先行删除。最近清扫遥测经 `overview.queues.retentionGc` 与 Prometheus 指标 `botmux_cluster_durable_queue_gc_last_deleted` / `botmux_cluster_durable_queue_gc_last_sweep_timestamp_seconds` 暴露。
- **端到端混沌与交接回归套件**：仓库内置 `test/durable-cluster-chaos.test.ts`，在单进程内确定性覆盖多副本认领、排空交接、崩溃恢复、定时防重、观测指标与 GC 闭环，可通过 `bun test test/durable-cluster-chaos.test.ts` 或 `bun run vitest run test/durable-cluster-chaos.test.ts` 运行。

## 跨副本 Trigger 转发（可选）

在 `BOTMUX_COORDINATION_MODE=primary` 下，如果为各副本配置共享密钥
`BOTMUX_PEER_FORWARD_SECRET`（16–512 个非空白字符）并广告字面量 IP 端点
（`BOTMUX_PEER_FORWARD_HOST` / `BOTMUX_PEER_FORWARD_PORT`，未设时复用
`BOTMUX_TERMINAL_ROUTE_HOST` 与 `BOTMUX_TERMINAL_ROUTE_PORT` / `BOTMUX_DASHBOARD_PORT`），
Dashboard 会自动启用单跳签名跨副本转发（`POST /__peer/trigger`，设计见
[`docs/design/2026-12-05-durable-peer-trigger-forwarding.md`](design/2026-12-05-durable-peer-trigger-forwarding.md)）：

- 已有会话的后续 `POST /api/trigger`（携带 `target.sessionId`）若本地无活跃 worker，
  会按 `durable-terminal-route` 解析会话所属副本并直接转发。`GET trigger-result`
  异步轮询复用同一签名 peer 通道；结果 owner 在成功查询后以 owner+revision 栅栏续期，
  旧响应不能覆盖较新的 owner，索引过期只表示需要重新核验，不会被当成结果不存在。已知 owner 不可达时返回可重试的 503。
- peer 响应同样带域分离 HMAC。缺失签名、签名不匹配或响应状态/body/nonce 被篡改时，
  一律按模糊故障处理，绝不会进入「可安全换候选」分支。
- 处于 `draining` / `shutting_down`、缺少目标 Bot、达到 `capacity_full` 或触发 `load_skew`
  的副本会自动按 `selectTargetReplica` 将新请求单跳签名转发至最闲健康副本。
- 处于 `draining` / `shutting_down` 且无可达健康副本时，新请求 fail-closed 返回
  `503 replica_draining_no_peer`；已发出的模糊超时/断连错误返回
  `504 peer_forward_timeout` / `502 peer_forward_failed`，不自动重试以避免重复执行。
- 未配置 `BOTMUX_PEER_FORWARD_SECRET` 时，`POST /__peer/trigger` 默认关闭（返回 `404`），
  `POST /api/trigger` 保持原有本地行为不变。
