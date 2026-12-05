# Durable Shared Dashboard Sessions and Cluster-Wide Revocation

## Problem

In multi-replica Botmux deployments (`BOTMUX_COORDINATION_MODE=primary`), `DashboardSessionStore` currently stores Feishu H5 authentication sessions exclusively in process-local memory. This causes three operational and security gaps when requests are load-balanced across replicas or a replica restarts:

1. **Cross-replica session misses**: A browser that completes H5 login (`POST /api/auth/feishu-h5/exchange`) on Replica A receives `401 authentication_required` as soon as a subsequent HTTP request, SSE stream, or WebSocket upgrade lands on Replica B.
2. **Cross-replica terminal capability misses**: A read-only terminal capability (`?viewToken=`) minted under an H5 `authSessionId` on Replica A fails `terminalAuthSessionLive(authSessionId)` on Replica B because Replica B has never seen that `authSessionId`.
3. **Cluster-wide revocation lag**: Logging out on Replica A, rotating the legacy Dashboard token, or revoking an API token ends live sockets and control leases only on the local process; open SSE streams, terminal WebSockets, preview WebSockets, and cached sessions on peer replicas stay alive until TTL expiry.

## Goals

1. **Zero Raw Secrets in Shared State**: Persist only SHA-256 domain-separated token digests (`hashDashboardSessionToken`) and session metadata — never raw browser cookies.
2. **Seamless Cross-Replica Login & Session Continuity**: Await durable persistence before sending `Set-Cookie` on login (fail-closed with `503 login_unavailable` if persistence fails), and lazily hydrate missing cookies on peer replicas via single-flight O(1) lookups.
3. **Monotonic, Resurrection-Safe Revocation**: Sequential active replay cannot overwrite a revoked key, and every authorization requires the paired `sid`/`tok` records to be simultaneously active, unexpired and cross-linked. A half-write or delayed cross-key write may leave one-sided storage residue, but cannot resurrect authentication or a live capability.
4. **Cluster-Wide Connection Teardown**: Combine request-time freshness checks (`freshnessTtlMs`, default `5s`), terminal proxy `revalidateAuthSession`, and a bounded background revocation poller (`pollMs`, default `5s`) that force-reads both paired records for locally active `authSessionId`s — closing SSE/WS connections, dropping control leases, and invalidating CSRF tokens across all replicas without full-table scans.
5. **Current Policy on Every Restored Session**: Full H5 sessions must still satisfy the current process's `enabled` setting and allowlist after restart. Path-scoped result/workflow sessions keep their existing outside-allowlist semantics, while disabling H5 denies all restored sessions. Cookie resolution and terminal capability liveness apply the same policy.
6. **Zero Impact on Single-Replica Mode**: Durable synchronization is only enabled when `BOTMUX_COORDINATION_MODE=primary`; standalone deployments keep the same static in-memory session policy and behavior.

## Architecture

### 1. Auxiliary Keyspaces (`src/services/durable-dashboard-session.ts`)

Uses three dedicated auxiliary namespaces on `DurableCoordinationStore` (zero conflict with replica-pool or peer-endpoint keys):

- **Token record**: `auxiliary::dashboard-session::tok::<tokenHash>`
  - Envelope (`version: 1`, `type: 'botmux.dashboard-session'`):
    `tokenHash`, `authSessionId`, `userId`, optional `unionId`, optional `resultOnly`/`workflowViewOnly`, `issuedAt`, `expiresAt`, `status: 'active' | 'revoked'`, optional `revokedAt`, `revokedReason`, `sourceReplicaId`.
- **AuthSession index / revocation tombstone**: `auxiliary::dashboard-session::sid::<authSessionId>`
  - Envelope (`version: 1`, `type: 'botmux.dashboard-session.sid'`):
    `authSessionId`, optional `tokenHash`, `status: 'active' | 'revoked'`, `expiresAt`, optional `revokedAt`, `revokedReason`, `sourceReplicaId`.
  - Enables O(1) liveness/revocation checks for `?viewToken=` capabilities (which carry `authSessionId` without a browser session cookie) and cluster-wide revocation tombstones for rotated legacy tokens and revoked API tokens.
- **Revocation outbox**: `auxiliary::dashboard-session::outbox::<authSessionId>`
  - Envelope (`version: 1`, `type: 'botmux.dashboard-session.revocation-outbox'`): `authSessionId`, optional `tokenHash`, `reason`, `status: 'pending' | 'done'`, `createdAt`, `updatedAt`, `sourceReplicaId`.
  - `pending` is itself an authoritative fail-closed revocation signal for both cookie and capability reads. The publisher persists it before local liveness changes, attempts sid/tok revocation, and only then marks it `done`. Startup recovery replays pending rows by bounded prefix pagination; peers also point-read the outbox key for each active authSessionId, so a publisher crash cannot silently drop revocation. No raw cookie or API token is stored.

### 2. Invariants

- **Key-to-payload identity binding**: Every read verifies `record.stateKey` matches the payload's `tokenHash` or `authSessionId`. Corrupt or mismatched records are quarantined and fail closed.
- **Per-key monotonicity + paired authorization**: `writeActiveSession` refuses a sequential overwrite of an existing `status === 'revoked'` record. `writeRevocation` attempts both `sid::<authSessionId>` and (when known or discovered via `sid::`) `tok::<tokenHash>`. The keys are not transactional, so storage may contain a one-sided active record after a failed or interleaved write. Authorization therefore requires both records to be active and unexpired, with `sid.tokenHash === tok.tokenHash` and `sid.authSessionId === tok.authSessionId`; any present tombstone, expiry, cross-link or pending outbox intent fails closed and applies local revocation. A cold incomplete login remains `unknown`, while a locally live session with a missing half is torn down.
- **Durable revocation outbox**: Every revocation first persists a `pending` intent and remains pending through exceptions, lease contention and publisher restart. Background polls recover pending rows and retry sid/tok publication before marking the intent `done`. Startup recovery uses bounded prefix pagination only once per process; steady-state peer checks use an O(1) outbox point read per active ID, not repeated prefix scans. Outbox enqueue failure occurs before local H5 liveness changes and returns a retryable error; token rotation/API revocation await intent persistence before acknowledging success.
- **Current-policy admission**: `DashboardSessionStore` applies the current H5 policy on cookie resolution, capability liveness and hydration. Full sessions require H5 to be enabled and their user to remain allowlisted; result/workflow scoped sessions retain their existing path-only exception to the allowlist.
- **In-memory resurrection and rekey guard**: `DashboardSessionStore` maintains a bounded `revokedIds` map; `hydrate()` refuses to re-insert any `authSessionId` that was revoked locally, and both cookie resolution and capability liveness honor that tombstone. Rehydrating an authSessionId under a new token hash removes and cancels the previous hash, so later revocation cannot leave an unreachable old cookie behind.
- **Bounded caching & single-flight deduplication**:
  - Verified tokens and `authSessionId`s are cached for `freshnessTtlMs` (`5s`) so steady-state traffic incurs zero store reads per request. Background polls force a fresh paired read even inside this window and even when the ID is locally live.
  - Unknown/invalid cookie digests are negatively cached briefly (`2s`, bounded map) to prevent unauthenticated traffic from flooding the store.
  - Concurrent cold misses on the same `tokenHash` or `authSessionId` coalesce into one flight (three O(1) point reads for a complete cookie check: tok, outbox and sid).
- **Fail-closed on login persistence failure**: In `createDashboardH5AuthController`, if `persistSession` fails during `POST /exchange`, the locally created session is immediately revoked and the endpoint returns `503 login_unavailable` without burning the one-time code.
