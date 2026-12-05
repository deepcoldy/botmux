# Unified Retention Garbage Collection for Durable Auxiliary Namespaces

## Problem

Multi-replica Botmux deployments store ephemeral coordination records across multiple `DurableCoordinationStore` auxiliary namespaces:

- `auxiliary::terminal-route::session::` (session terminal routing records)
- `auxiliary::replica-pool::peer::` (peer endpoint advertisements & offline tombstones)
- `auxiliary::replica-pool::trigger-session::` (cross-replica trigger-session ownership records, 30m TTL)
- `auxiliary::dashboard-session::tok::` & `auxiliary::dashboard-session::sid::` (shared Dashboard sessions & revocation tombstones)
- `auxiliary::webhook-idempotency::` (cross-replica webhook deduplication entries; producer lands with the corresponding cross-replica idempotency work)

While each reader ignores expired records logically, long-running multi-replica clusters need bounded physical retention so expired tombstones and historical route/session rows do not grow storage indefinitely.

## Goals

1. **Zero Storage Bloat**: Periodically prune expired records across auxiliary namespaces using a single cluster-wide GC lease (`auxiliary::cluster-gc::lease`) so only one replica executes a sweep pass at a time.
2. **Strict Safety Invariants**:
   - Never delete any live record (`expiresAt + retentionGraceMs > now`, or a valid online peer endpoint with a future `expiresAt`).
   - Never delete active or revoked Dashboard session tombstones before `expiresAt + retentionGraceMs`, preserving cluster-wide revocation guarantees across replica cache windows.
   - Protect rolling upgrades and corruption: every record is validated against the full producer envelope contract (required fields, enums, IP/port, time ordering). A record the canonical parser would reject is retained for `corruptRetentionMs` (`24h`) from the store row's `updatedAt` before deletion; a well-formed record is classified solely by its expiry rule.
   - Re-verify expiry and exact revision under a per-key lease immediately before deleting each row (`latest.revision === rec.revision && isExpired(latest, now)`), then call the provider's CAS `deleteAuxiliaryState({ lease, expectedRevision })`, preventing races with concurrent refreshes.
3. **Fair Bounded Work with Complete Coverage**: Cap pages and deletions per sweep pass (`maxPagesPerNamespace`, `maxDeletesPerPass`) with per-namespace budget sharing so one high-churn namespace cannot starve others. Each namespace keeps a persisted page-boundary resume cursor (`auxiliary::cluster-gc::cursor::<namespace>`): a pass that stops at the page cap resumes at the next page boundary on the next pass (across restarts and lease moves), a pass interrupted inside a page by the deletion budget restarts that page from its start cursor so transient occupied/conflict skips are retried, and a fully scanned prefix wraps its cursor to the start. This prevents tail records beyond the per-pass page window from being starved forever.
4. **Lease Safety for Long Passes**: The 30s cluster GC lease is renewed around its half-TTL mark while paging. If renewal returns `stale` (another owner took over after expiry), the sweep stops starting new pages/work and reports `skippedReason: 'lease_lost'`; per-key leases and CAS remain the data-safety bottom line. Lease release is owner+epoch scoped in the store, so a stale owner's release cannot clear the new owner's lease.
5. **Clean Lifecycle**: The runtime serializes overlapping ticks (concurrent `runNow` shares one in-flight sweep), unrefs its timers, warns on sweep failure without unhandled rejections, and `stop()` clears timers and bounded-waits (5s) for an in-flight sweep; Dashboard `shutdown()` awaits it before the coordination provider/store is closed.
6. **Provider-Neutral Compatibility**: Uses the same optional `deleteAuxiliaryState` capability check already established in `durable-schedule-coordinator.ts`; on providers that do not implement deletion yet, sweeps return `{ supported: false }` cleanly without acquiring the GC lease or deleting anything.

## Retention windows

| Namespace | Grace past `expiresAt` | Notes |
| --- | --- | --- |
| terminal-route | 10m | Producer TTL 45s with periodic refresh; dead owners stop refreshing. |
| replica-pool/peer | 10m | `retire()` writes `offline` with `heartbeatAt = expiresAt = now`; crashed replicas leave an `online` record whose `expiresAt` is the last heartbeat + TTL. |
| replica-pool/trigger-session | 10m | Producer TTL 30m; ownership fence for cross-replica trigger forwarding. |
| dashboard-session tok/sid | 15m | Revocation tombstones carry `expiresAt = max(now + 60s, original expiry, now + 1h)`; grace far exceeds the seconds-scale freshness/poll caches. |
| webhook-idempotency | 10m | Reserved policy until the durable producer lands. |
| Any invalid/corrupt envelope | 24h from store `updatedAt` | Rolling-upgrade and corruption protection. |

## Coexistence with other GC passes

The schedule-fire coordinator (`auxiliary::schedule-fire::*`, lease `auxiliary::schedule-fire::gc-lease`) and the replica-pool registry GC in the coordination provider work (`auxiliary::replica-pool::node::*` / `control::*`, lease `auxiliary::replica-pool::gc-lease`) cover disjoint prefixes with independent leases. This runtime covers the five/six auxiliary families listed above and its own `auxiliary::cluster-gc::*` lease/cursor keys; no prefix is swept by two GC implementations.
