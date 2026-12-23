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
   - **Fail-open store resilience**: If the coordination store is transiently unavailable during `inspect`, falls back transparently to local in-memory `webhook-idempotency.ts` so webhook delivery is never blocked. Only a real CAS `conflict` becomes an in-flight waiter; stale/fenced writes use bounded retries before reaching this fallback.
   - **Reliable settlement**: Lease contention and stale/CAS writes use bounded reacquire/read/token-check/CAS retries. Only a confirmed write, an already-settled matching token, or an ABA token mismatch may finish without an error; exhausted retries throw so the route logs the failure. The default retry budget covers one full ordinary contender lease plus two polling intervals.
   - **Parity with the local in-flight window**: The default in-flight TTL is `WEBHOOK_IDEMPOTENCY_TTL_MS` (10 minutes), covering the public 300-second slow-webhook wait window. Shorter TTLs are explicit test/embedding options only.
   - **Authoritative store time**: Persisted timestamps and reclaim decisions require `readStoreTime`. Providers that do not advertise the capability are unsupported for durable idempotency: inspection throws and the route uses its process-local fallback rather than inferring time from lease arithmetic. Worker clocks only measure relative local wait durations and never decide whether a stored reservation expired.
3. **Bounded Storage**: Records carry `version: 1`, `type: 'botmux.webhook-idempotency'`, and `expiresAt`, matching the unified retention GC namespace (`auxiliary::webhook-idempotency::`). Physical deletion is intentionally owned by #4620 plus a provider with `deleteAuxiliaryState` support (#4316); this PR does not add a second GC implementation and must merge only after that dependency is available on the target provider path.
