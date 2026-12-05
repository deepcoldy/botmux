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
   - Never delete a live record (`expiresAt + retentionGraceMs > now`; valid online peer endpoints with a future `expiresAt` are live by the same rule).
   - Never delete active or revoked Dashboard session tombstones before `expiresAt + retentionGraceMs`, preserving cluster-wide revocation guarantees across replica cache windows.
   - **Full contract + key identity validation**: every record is validated against the canonical producer contract (required fields, identifier safe-ID rules, enums, IP/port, time ordering such as Dashboard `expiresAt > issuedAt` and the 24h session lifetime) AND its `stateKey` must equal the canonical key derived from the payload identity (terminal `sessionId` via the shipped `durableTerminalRouteSessionKey`; peer/trigger `replicaId`/`sessionId` via `normalizeReplicaId` and the producer key builders; Dashboard `tokenHash`/`authSessionId`). Any value or key mismatch is treated as corrupt and retained for `corruptRetentionMs` (`24h`) from the store row's `updatedAt`.
   - Re-verify expiry and exact revision under a per-key lease immediately before deleting each row (`latest.revision === rec.revision && isExpired(latest, now)`), then call the provider's CAS `deleteAuxiliaryState({ lease, expectedRevision })`; the provider-side lease/revision checks (e.g. the coordination store's revision floor against ABA) are the data-safety bottom line.
3. **Fair Bounded Work with Complete Coverage**: Cap pages and deletion attempts per sweep pass (`maxPagesPerNamespace`, `maxDeletesPerPass`) with per-namespace budget sharing so one high-churn namespace cannot starve others. Scan progress is persisted in one cursor record whose state key is shared with the cluster GC lease; its value carries a bounded per-namespace map of high-water marks:
   - Each namespace cursor stores the last fully handled record key. A pass that stops at the page cap or the deletion budget checkpoints that high-water mark; the record that triggered the budget stop (not yet handled) lies after it and is rescanned next pass.
   - Persistent `occupied`/`conflict` head records are handled (counted and skipped) and the cursor advances past them, so a persistently failing page head cannot pin the prefix and starve the tail. Each cursor also persists a bounded `nonWrapPasses` counter: after at most four advancing checkpoints without reaching the prefix end, the next pass is guaranteed to start from the beginning. Thus a transient failure behind the high-water mark is retried within five passes even if continual tail appends prevent a natural end-of-prefix wrap; persistent failures consume at most the retry pass, not every subsequent pass.
   - The cursor row is written with the active cluster GC lease itself (the lease table and auxiliary-state table share the key, not the row). Provider-side owner+epoch validation therefore atomically rejects a delayed stale-owner checkpoint. The write also uses cursor-row CAS; if a current owner observes a CAS conflict, it reads the latest revision, revalidates its cluster lease, and performs at most three bounded attempts, merging pending namespace updates with the latest cursor state. Exhaustion is an explicit error rather than silent progress loss.
   - Cursor state survives process restarts and the GC lease moving between replicas; either checkpoint order preserves the current owner's progress.
4. **Lease Fencing at Blocking Boundaries**: The 30s cluster GC lease is renewed around its half-TTL mark before each page RPC, immediately after each page list returns, at each per-key acquire/read/delete boundary, and before each cursor checkpoint. A stale renewal sets `skippedReason: 'lease_lost'`, stops further pages/keys, and skips the cursor checkpoint. A provider write that discovers a stale lease has the same effect. Lease release is owner+epoch scoped in the store, so a stale owner's `finally` cannot release the new owner's lease.
5. **Clean Lifecycle**: The runtime serializes overlapping ticks (concurrent `runNow` shares one in-flight sweep), unrefs its timers, warns on sweep failure without unhandled rejections, and `stop()` clears timers and bounded-waits (5s) for an in-flight sweep; Dashboard `shutdown()` awaits it before the coordination provider/store is closed.
6. **Provider-Neutral Compatibility**: Uses the same optional `deleteAuxiliaryState` capability check already established in `durable-schedule-coordinator.ts`; on providers that do not implement deletion yet, sweeps return `{ supported: false }` cleanly without acquiring the GC lease, reading/writing cursors, or deleting anything.

## Retention windows

| Namespace | Grace past `expiresAt` | Notes |
| --- | --- | --- |
| terminal-route | 10m | Producer TTL 45s with periodic refresh; dead owners stop refreshing. Validation reuses the shipped terminal-route parser and key builder. |
| replica-pool/peer | 10m | `retire()` writes `offline` with `heartbeatAt = expiresAt = now`; crashed replicas leave an `online` record whose `expiresAt` is the last heartbeat + TTL. |
| replica-pool/trigger-session | 10m | Producer TTL 30m; ownership fence for cross-replica trigger forwarding. |
| dashboard-session tok/sid | 15m | Revocation tombstones carry `expiresAt = max(now + 60s, original expiry, now + 1h)`; grace far exceeds the seconds-scale freshness/poll caches. Validation mirrors the durable dashboard session parsers. |
| webhook-idempotency | 10m | Reserved policy until the durable webhook producer lands; envelope/expiry validation only until its key contract is shared. |
| Any invalid value or key identity | 24h from store `updatedAt` | Rolling-upgrade and corruption protection. |

## Coexistence with other GC passes

The schedule-fire coordinator (`auxiliary::schedule-fire::*`, lease `auxiliary::schedule-fire::gc-lease`) and the replica-pool registry GC in the coordination provider work (`auxiliary::replica-pool::node::*` / `control::*`, lease `auxiliary::replica-pool::gc-lease`) cover disjoint prefixes with independent leases. This runtime covers the auxiliary families listed above and its own `auxiliary::cluster-gc::*` lease/cursor keys; no data prefix is swept by two GC implementations.
