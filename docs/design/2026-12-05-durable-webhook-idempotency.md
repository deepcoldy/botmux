# Cross-Replica Durable Webhook Idempotency

## Problem

Botmux's inbound webhook edge (`POST /webhook/<connectorId>`) deduplicates at-least-once upstream retries using an in-memory map (`src/services/webhook-idempotency.ts`). In a multi-replica deployment (`BOTMUX_COORDINATION_MODE=primary`), retries from the same upstream sender can land on different replicas:

- Delivery #1 arrives on Replica A (reserved in Replica A's process memory).
- Retry #2 arrives on Replica B (in-flight or shortly after completion). Replica B has never seen the key and dispatches a duplicate turn.

## Goals

1. **Cross-Replica Duplicate Suppression**: Share webhook idempotency reservations and settled outcomes across replicas via `DurableCoordinationStore` under `auxiliary::webhook-idempotency::<keyHash>`.
2. **Preserve Exact Edge Semantics**:
   - **Privacy**: Persist only SHA-256 hashes of `(connectorId, key)`, `rawBody`, and optional `userEmail` — never raw caller idempotency keys or raw emails.
   - **Fail-open on body conflict**: Same key + different `bodyHash` returns `'conflict'` and still dispatches so distinct production alerts are never silently dropped.
   - **Cross-replica in-flight singleflight**: Concurrent duplicates arriving on Replica B while Replica A is still dispatching wait (`join(signal?)`) with bounded polling and client-disconnect cancellation, folding onto `{ kind: 'ran', triggerId }` if Replica A succeeds or re-inspecting if Replica A releases/crashes.
   - **ABA protection**: Each reservation carries a random `reservationToken`; a stale owner whose in-flight lease expired and was reclaimed cannot clobber or release the new owner's slot.
   - **User-email isolation**: `firstTriggerId` is echoed only when the duplicate's `userEmailHash` matches the original delivery.
   - **Fail-open store resilience**: If the coordination store is transiently unavailable during `inspect`, falls back transparently to local in-memory `webhook-idempotency.ts` so webhook delivery is never blocked.
3. **Bounded Storage**: Records carry `version: 1`, `type: 'botmux.webhook-idempotency'`, and `expiresAt`, matching the unified retention GC namespace (`auxiliary::webhook-idempotency::`).
