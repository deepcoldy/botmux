# Durable Sessions Retention & Capacity Governance (#2024)

## Problem

Under `BOTMUX_COORDINATION_MODE=primary`, external durable coordination providers enforce a hard row cap (10,240 rows by default) on `durable_sessions`. Without retention cleanup and capacity observability, closed sessions, pre-migration residual shadow rows, and corrupt/quarantined rows accumulate indefinitely until new durable sessions fail to write.

## Retention Policy Matrix

Every row in `durable_sessions` is classified by `classifyDurableSessionForRetention()` in `src/services/durable-session-retention.ts`:

| Row category | Classification criteria | Deletion condition | Default retention | Env knob |
| --- | --- | --- | --- | --- |
| `active` | Valid `botmux.session.primary` with `session.status === 'active'` | **Never deleted** | Infinite | — |
| `closed` | Valid `botmux.session.primary` with `session.status === 'closed'` | `max(closedAt, row.updatedAt) + retention <= now` | 30 days | `BOTMUX_DURABLE_SESSION_CLOSED_RETENTION_DAYS` (`1..3650`) |
| `residual_shadow` | `raw.type === 'botmux.session.shadow'` left from shadow mode | `row.updatedAt + retention <= now` | 7 days | `BOTMUX_DURABLE_SESSION_SHADOW_RETENTION_DAYS` (`1..365`) |
| `quarantined` | Corrupt / non-object / invalid primary envelope | `row.updatedAt + retention <= now` (never trusts payload timestamps) | 7 days | `BOTMUX_DURABLE_SESSION_CORRUPT_RETENTION_DAYS` (`1..365`) |

## Safe Deletion Contract (`deleteSession`)

Mirrors `#4316`'s `deleteAuxiliaryState` contract:

- **Store contract** (`src/services/durable-coordination.ts`): optional `deleteSession({ lease, expectedRevision })` returning `'deleted' | 'not_found' | 'conflict' | 'stale_lease'`.
- **ABA prevention**: Providers implementing `deleteSession` must preserve a monotonic revision floor (`durable_session_revision_floor` in SQLite) so a deleted `sessionKey` recreated later always receives a strictly higher revision than any deleted incarnation.
- **External provider negotiation** (`src/services/durable-coordination-provider-protocol.ts`, `src/services/external-durable-coordination-store.ts`): External providers advertise `'deleteSession'` in `hello.capabilities`. Providers without `'deleteSession'` remain 100% compatible; retention GC skips cleanly with `supported: false` while capacity observability still works.

## Concurrency, Crash-Safety & Capacity Governance

1. **Cluster-wide mutual exclusion**: One replica acquires `auxiliary::session-gc::lease` (`30s` lease, renewed midway through long passes). Loss of the cluster lease aborts the sweep before any further deletes or checkpoint writes.
2. **Per-session key lease + re-read + CAS delete**: Before deleting any eligible row, GC acquires the row's own `sessionKey` lease (`10s`), re-reads `store.readSession(sessionKey)`, re-classifies (skipping if concurrently resumed to `active` or refreshed), and deletes with `expectedRevision: fresh.revision`. Active daemons/workers holding a session lease are never interrupted. The SQLite `deleteSession` samples its clock **inside** the write transaction after `BEGIN IMMEDIATE` acquires the lock, so a busy-lock wait that crosses the lease TTL cannot make an expired lease look current.
3. **Store-clock authority (fail closed)**: Rows' `updatedAt` is stamped by the store clock, so retention eligibility is judged against `store.readStoreTime()` (the same clock). If the store exposes no readable clock — legacy provider without `readStoreTime`, or a transient read failure — a real sweep returns `skippedReason: 'clock_unavailable'` and deletes nothing rather than trusting the dashboard-local clock, which could be ahead of the store clock and prune early. Dry-run may preview with the local clock because it deletes nothing. A `deleteSession`-capable provider is therefore expected to also expose `readStoreTime` (an existing coordination capability); the shipped SQLite store always does. Capability reporting distinguishes the two cases: a permanently absent `readStoreTime` makes `retentionGc.supported`/sweep `supported:false` (`skippedReason:'unsupported'`), while a present-but-failing read stays `supported:true` with `clock_unavailable` for that pass.
   - Cluster-lease fencing never uses a fallback local clock for its freshness arithmetic: when the store clock is unreadable it calls `renewSessionLease` authoritatively, so a lease a competitor took over returns `stale` → `lease_lost` abort.
   - A throwing per-row `acquireSessionLease` is contained to that row (counted + warned + skipped); the cursor has already advanced, so one persistently failing row cannot reject the whole sweep and starve later rows (it is retried on wrap).
   - Abort signals during the GC-telemetry read propagate into the observability degraded path instead of being swallowed into a healthy empty capacity result.
4. **Reentrant monotonic cursor + natural wrap**: Progress (`afterSessionKey`, `lastSweep`, and a 12-sample rolling capacity ring) is persisted under `auxiliary::session-gc::lease` fenced by the active cluster lease. The cursor resumes strictly after the last visited key and advances to the end across passes; only a natural full scan (no `nextSessionKey`) resets it to null, after which the head is revisited. There is deliberately **no time/pass-based forced wrap**: resetting to the head before reaching the tail would confine progress to a fixed window (4 passes × page budget) and leave rows beyond it permanently unreachable in a very large table. If budget is exhausted mid-page, the cursor stops *before* the unprocessed eligible row so the next pass resumes without skipping it. A pass that ends `budget_exhausted` arms the high-water delete budget on the next pass (a dense eligible backlog can exhaust the budget before a full scan records `totalRowsObserved`, so capacity alone would never arm the expansion).
   - **Per-boot owner identity**: the cluster-lease `ownerId` is `session-retention-dashboard:<replicaId>:<pid>:<random 96-bit nonce>` via `createDurableSessionRetentionOwnerId()`. `replicaId + pid` alone can collide across container restarts (same replica id, PID 1); the lease store reuses the epoch for an identical owner while the old lease is live, which would share a fencing epoch between overlapping boots. The random nonce makes each boot a distinct owner, so an overlapping boot observes `occupied` until the prior lease expires.
5. **High-water capacity acceleration**: Against `BOTMUX_DURABLE_SESSION_CAPACITY_LIMIT` (default `10240`), crossing `80%` (`warning`) or `90%` (`critical`) logs structured warnings, updates alert metrics, and expands per-pass delete budget from `128` to `512` (without ever relaxing retention windows or touching active sessions). The expansion also arms after a prior `budget_exhausted` pass.
6. **Truncation honesty**: If the unfiltered observability scan hits its page budget before the last row, `totalRows`/capacity are only a lower bound. The API marks `capacity.truncated: true` and clamps a nominal `ok` level to `warning`; Prometheus suppresses the partial session/capacity series for that section and emits `botmux_cluster_section_truncated{section="sessions"} 1` (plus `section_degraded`) instead of a falsely healthy ratio.

## Observability & Alerts

`GET /api/cluster/overview` and `GET /api/cluster/metrics?format=prometheus` expose (for unfiltered cluster scans):

- `sessions.totalRows`, `sessions.residualShadow`, `sessions.oldestUpdatedAt`, `sessions.oldestClosedAt`
- `sessions.capacity`: `{ totalRows, limit, utilizationRatio, warningRatio, criticalRatio, alertLevel }`
- `sessions.retentionGc`: `{ supported, lastSweepAt, lastDeleted, lastErrors, growthRowsPerHour }`
- Prometheus gauges:
  - `botmux_cluster_durable_sessions{status="active|closed|residual_shadow|quarantined"}`
  - `botmux_cluster_durable_sessions_rows`
  - `botmux_cluster_durable_sessions_capacity_limit`
  - `botmux_cluster_durable_sessions_capacity_ratio`
  - `botmux_cluster_durable_sessions_capacity_alert` (`0=ok`, `1=warning`, `2=critical`)
  - `botmux_cluster_durable_sessions_oldest_age_seconds`
  - `botmux_cluster_durable_sessions_growth_rows_per_hour`
  - `botmux_cluster_durable_session_gc_last_deleted`
  - `botmux_cluster_durable_session_gc_last_sweep_timestamp_seconds`

## Migration & Rollback for Existing Deployments

### Migration
1. **Upgrade Botmux replicas first**: Older external providers that do not advertise `deleteSession` continue working seamlessly; `/api/cluster/overview` and Prometheus immediately start reporting row counts, oldest row age, and capacity alert signals (`retentionGc.supported: false`).
2. **Deploy external provider with `deleteSession` capability**: Implement transactional lease-fenced CAS delete + monotonic revision floor and advertise `"deleteSession"` in `hello.capabilities`.
3. **Optional dry-run / conservative rollout**: Start with a wider retention window (e.g. `BOTMUX_DURABLE_SESSION_CLOSED_RETENTION_DAYS=90`) or inspect `botmux_cluster_durable_sessions_capacity_ratio` before tightening to 30 days.

### Rollback
- **Immediate kill switch (no binary rollback required)**: Set `BOTMUX_DURABLE_SESSION_GC_ENABLED=false` in Dashboard env and restart Dashboard replicas. Background sweeps stop immediately; capacity observability metrics remain active.
- **Provider capability rollback**: Remove `"deleteSession"` from the external provider's `hello.capabilities`; Dashboard replicas automatically treat GC as unsupported without errors.
- **SQLite schema compatibility**: `durable_session_revision_floor` is purely additive (`CREATE TABLE IF NOT EXISTS`); older Botmux binaries ignore the table cleanly.
