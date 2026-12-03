# Cluster Observability, Prometheus Metrics & Drain-Aware Readiness Probe

## 背景

`BOTMUX_COORDINATION_MODE=primary` 已具备多副本资源池注册与排空控制（#4177）、跨副本终端路由（#2062）、配置双 SHA CAS 与跨副本定时任务防重（#4326），但在多实例生产运维与流量接入上仍缺少两类纯只读、provider-neutral 的基础设施能力：

1. **排空感知就绪探针（`GET/HEAD /__ready`）**：现有 `/__health` 仅表达进程存活（liveness），始终返回 `200`。当运维通过 `botmux replicas drain` 或 Dashboard 排空某个副本、或进程进入优雅停机时，负载均衡器（Kubernetes / SLB / 反向代理）仍会把新 HTTP 流量打到该副本。
2. **跨副本只读聚合观测（`/api/cluster/overview`、`/api/cluster/metrics`、`/api/cluster/schedule-claims`）**：运维控制台、监控采集器（Prometheus）与值班排障需要从任意副本一次读取全集群只读视图——汇总副本池健康与聚合 CPU/内存容量、共享持久化会话分布（按 `larkAppId` 与状态计数）以及跨副本定时任务认领分布与最近记录，而无需跨 Pod 网格转发或暴露敏感会话正文。

本设计完全复用既有 `DurableCoordinationStore` 只读合同（`readAuxiliaryState`、`listAuxiliaryStates`、`listSessions`），**不引入任何具体数据库驱动、云厂商或容器平台依赖**，且在默认单机模式（`disabled` / `shadow`）下提供零协调依赖的本地只读回退。

## 排空感知就绪探针：`GET / HEAD /__ready`

- **鉴权与最小信息暴露**：与 `/__health` 一致位于认证门禁前以支持基础设施探活；仅允许 `GET` / `HEAD`（其它方法返回 `405`），设置 `Cache-Control: no-store`；响应体仅返回：
  ```json
  { "ok": true, "ready": true, "mode": "primary", "status": "serving" }
  ```
  绝不暴露 `replicaId`、宿主机名、拓扑详情或底层错误字符串。
- **状态判定与 fail-closed 不变量**：
  1. 进程已进入优雅停机（`isShuttingDown() === true`）：**立即绕过缓存**返回 `503`（`status: "shutting_down"`）；
  2. `disabled` / `shadow` 模式：零存储调用，返回 `200`（`status: "serving"`）；
  3. `primary` 模式：读取本副本 `auxiliary::replica-pool::control::<localReplicaId>`：
     - 缺省记录或 `mode === 'serving'` → `200`（`ready: true, status: "serving"`）；
     - `mode === 'draining'` → `503`（`ready: false, status: "draining"`）；
     - 存储不可用、超时（默认 `1500ms` 上限）或控制信封损坏 → **fail-closed** 返回 `503`（`ready: false, status: "unavailable"`）。
- **防探针惊群**：内置短 TTL 缓存（默认 `2000ms`，异常态上限 `1000ms`）与单飞去重（single-flight），高并发探针共享同一次读取，不向共享协调存储放大负载。

## 只读集群聚合接口（需完整 Dashboard 鉴权）

以下接口均不在 `PUBLIC_READ_PATHS` 白名单与 Workbench H5 作用域内，仅允许已通过完整 Dashboard 认证的 `GET` 请求访问：

1. **`GET /api/cluster/overview[?larkAppId=<appId>]`**
   - 返回三个独立可降级只读分节与统一 `scope`（`{ kind: "cluster" }` 或 `{ kind: "app", larkAppId }`）；任一分节失败或超分页上限均记入 `degradedSections`（区分 `reason: "failed" | "truncated"`），全部分节失败时返回 `503`；整体请求受端到端超时上限（默认 `10s`）与客户端断连 `AbortSignal` 约束，超时或断连立即停止后续分页：
     - `replicas`：副本池聚合快照与在线副本聚合 `resources`（仅在所有上报内存的在线副本都携带正数上限时输出 `totalMemoryLimitBytes` 与 `memoryUtilizationRatio`）。指定 `larkAppId` 时，`scopeReplicaClusterToApp` 同步把副本行、`bots`、`summary`、`resources` 与 `recommendedTarget` 收窄为同一应用口径（单机 fallback 亦同）。
     - `sessions`：流式有界扫描 `listSessions({ omitHistory: true })`（默认上限 64 页 × 250 = 16,000 条，超限标记 `truncated: true` 并记入 `degradedSections`）；复用 `parseDurablePrimarySessionRecord` 严格校验 primary 信封、admission 与路由锚点，历史 `botmux.session.shadow` 残留按合同跳过不计隔离，仅损坏 primary 或非法行计 `quarantined`，客户端侧二次按 `larkAppId` 复核过滤，零 prompt/PII。
     - `schedules`：流式有界扫描 `auxiliary::schedule-fire::`（跳过 `gc-lease`，严格校验 key 与信封一致性，默认上限 32 页 × 250 = 8,000 条），通过 `classifyScheduleFireClaim` 与协调器/GC 语义对齐为四态：`live_fence`（活跃防重栅栏，含超留存期仍未结算且已 admit 的 lifecycle 记录）、`reclaimable`（已释放的 open until-done 收尾轮或超未准入时限的 lifecycle 记录）、`settled_retained`（已结算并在留存观察窗内）、`gc_eligible`（可被 GC 回收）。`recentClaims`、`byReplica`、`byApp` 仅统计 `live_fence`。
2. **`GET /api/cluster/metrics[?format=prometheus|json][&larkAppId=<appId>]`**
   - 默认或 `?format=json` 返回结构化 JSON 指标；`?format=prometheus` 或 `Accept` 明确请求 `text/plain` / `application/openmetrics-text` 时返回标准 Prometheus 0.0.4 文本格式（严格转义标签值、过滤非有限数、按序列上限截断防高基数膨胀）。
   - 始终输出 `botmux_cluster_section_degraded{section}` 与 `botmux_cluster_section_truncated{section}`；若 `replicas` 失败则省略全部副本/容量派生序列（绝不合成 0 值），若 `sessions` 或 `schedules` 失败/分页截断则省略对应不完整计数序列。
3. **`GET /api/cluster/schedule-claims[?larkAppId=<appId>&taskId=<taskId>&state=all|live_fence|reclaimable|settled_retained|gc_eligible&includeSettled=1&includeExpired=1&limit=50]`**
   - 只读查询跨副本定时任务认领记录，默认返回 `live_fence` 活跃栅栏，可通过 `state` 或 `includeSettled`/`includeExpired` 扩展查询；传 `taskId` 时必须同时传 `larkAppId` 以收窄前缀扫描；单机模式返回 `supported: false` 与空列表。

## 兼容边界与隔离

- 与进行中的副本池 GC（#4316）、副本池 CLI/UI（#4317）等在途副本协调改动文件隔离：本 PR 不修改 `durable-replica-pool.ts`、`durable-replica-pool-runtime.ts`、`replica-pool-api.ts`，只调用这些模块已导出的只读聚合与信封解析合同。
- 所有新增服务与 API 测试均兼容 Vitest 与 Bun 双引擎，不依赖 `vi.mock`。
