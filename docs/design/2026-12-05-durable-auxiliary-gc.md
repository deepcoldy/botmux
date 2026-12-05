# Unified Retention Garbage Collection for Durable Auxiliary Namespaces

## Problem

Multi-replica Botmux deployments store ephemeral coordination records across multiple `DurableCoordinationStore` auxiliary namespaces:

- `auxiliary::terminal-route::session::` (session terminal routing records)
- `auxiliary::replica-pool::peer::` (peer endpoint advertisements & offline tombstones)
- `auxiliary::dashboard-session::tok::` & `auxiliary::dashboard-session::sid::` (shared Dashboard sessions & revocation tombstones)
- `auxiliary::webhook-idempotency::` (cross-replica webhook deduplication entries)

While each reader ignores expired records logically, long-running multi-replica clusters need bounded physical retention so expired tombstones and historical route/session rows do not grow storage indefinitely.

## Goals

1. **Zero Storage Bloat**: Periodically prune expired records across auxiliary namespaces using a single cluster-wide GC lease (`auxiliary::cluster-gc::lease`) so only one replica executes a sweep pass at a time.
2. **Strict Safety Invariants**:
   - Never delete any live record (`expiresAt + retentionGraceMs > now`, or online peer endpoints).
   - Never delete active or revoked Dashboard session tombstones before `expiresAt + retentionGraceMs`, preserving cluster-wide revocation guarantees across replica cache windows.
   - Protect rolling upgrades: unparseable or unrecognized future-version records are retained for `corruptRetentionMs` (`24h`) based on `record.updatedAt` before deletion.
   - Re-verify under per-key lease + CAS (`latest.revision === rec.revision && isExpired(latest, now)`) immediately before calling `deleteAuxiliaryState`, preventing races with concurrent refreshes.
3. **Fair Bounded Work**: Cap pages and deletions per sweep pass (`maxPagesPerNamespace`, `maxDeletesPerPass`) with per-namespace budget sharing so one high-churn namespace cannot starve cleanup of other namespaces.
4. **Provider-Neutral Compatibility**: Uses the same optional `deleteAuxiliaryState` capability check already established in `durable-schedule-coordinator.ts`; on providers that do not implement deletion yet, sweeps return `{ supported: false }` cleanly without error.
