# Durable Shared Dashboard Sessions and Cluster-Wide Revocation

## Problem

In multi-replica Botmux deployments (`BOTMUX_COORDINATION_MODE=primary`), `DashboardSessionStore` currently stores Feishu H5 authentication sessions exclusively in process-local memory. This causes three operational and security gaps when requests are load-balanced across replicas or a replica restarts:

1. **Cross-replica session misses**: A browser that completes H5 login (`POST /api/auth/feishu-h5/exchange`) on Replica A receives `401 authentication_required` as soon as a subsequent HTTP request, SSE stream, or WebSocket upgrade lands on Replica B.
2. **Cross-replica terminal capability misses**: A read-only terminal capability (`?viewToken=`) minted under an H5 `authSessionId` on Replica A fails `terminalAuthSessionLive(authSessionId)` on Replica B because Replica B has never seen that `authSessionId`.
3. **Cluster-wide revocation lag**: Logging out on Replica A, rotating the legacy Dashboard token, or revoking an API token ends live sockets and control leases only on the local process; open SSE streams, terminal WebSockets, preview WebSockets, and cached sessions on peer replicas stay alive until TTL expiry.

## Goals

1. **Zero Raw Secrets in Shared State**: Persist only SHA-256 domain-separated token digests (`hashDashboardSessionToken`) and session metadata — never raw browser cookies.
2. **Seamless Cross-Replica Login & Session Continuity**: Await durable persistence before sending `Set-Cookie` on login (fail-closed with `503 login_unavailable` if persistence fails), and lazily hydrate missing cookies on peer replicas via single-flight O(1) lookups.
3. **Monotonic Irreversible Revocation**: Once a session or `authSessionId` transitions to `status: 'revoked'`, delayed writes or concurrent hydrations can never resurrect it back to `active`.
4. **Cluster-Wide Connection Teardown**: Combine request-time freshness checks (`freshnessTtlMs`, default `5s`), terminal proxy `revalidateAuthSession`, and a bounded background revocation poller (`pollMs`, default `5s`) that checks only locally active `authSessionId`s — closing SSE/WS connections, dropping control leases, and invalidating CSRF tokens across all replicas without full-table scans.
5. **Zero Impact on Single-Replica Mode**: Only enabled when `BOTMUX_COORDINATION_MODE=primary`; standalone deployments keep pure in-memory `DashboardSessionStore` behavior unchanged.

## Architecture

### 1. Auxiliary Keyspaces (`src/services/durable-dashboard-session.ts`)

Uses two dedicated auxiliary namespaces on `DurableCoordinationStore` (zero conflict with replica-pool or peer-endpoint keys):

- **Token record**: `auxiliary::dashboard-session::tok::<tokenHash>`
  - Envelope (`version: 1`, `type: 'botmux.dashboard-session'`):
    `tokenHash`, `authSessionId`, `userId`, optional `unionId`, optional `resultOnly`/`workflowViewOnly`, `issuedAt`, `expiresAt`, `status: 'active' | 'revoked'`, optional `revokedAt`, `revokedReason`, `sourceReplicaId`.
- **AuthSession index / revocation tombstone**: `auxiliary::dashboard-session::sid::<authSessionId>`
  - Envelope (`version: 1`, `type: 'botmux.dashboard-session.sid'`):
    `authSessionId`, optional `tokenHash`, `status: 'active' | 'revoked'`, `expiresAt`, optional `revokedAt`, `revokedReason`, `sourceReplicaId`.
  - Enables O(1) liveness/revocation checks for `?viewToken=` capabilities (which carry `authSessionId` without a browser session cookie) and cluster-wide revocation tombstones for rotated legacy tokens and revoked API tokens.

### 2. Invariants

- **Key-to-payload identity binding**: Every read verifies `record.stateKey` matches the payload's `tokenHash` or `authSessionId`. Corrupt or mismatched records are quarantined and fail closed.
- **Monotonic revocation**: `writeActiveSession` refuses to overwrite an existing `status === 'revoked'` record. `writeRevocation` always transitions `sid::<authSessionId>` and (when known or discovered via `sid::`) `tok::<tokenHash>` to `status: 'revoked'`.
- **In-memory resurrection guard**: `DashboardSessionStore` maintains a bounded `revokedIds` map; `hydrate()` refuses to re-insert any `authSessionId` that was revoked locally, eliminating read-then-logout races.
- **Bounded caching & single-flight deduplication**:
  - Verified tokens and `authSessionId`s are cached for `freshnessTtlMs` (`5s`) so steady-state traffic incurs zero store reads per request.
  - Unknown/invalid cookie digests are negatively cached briefly (`2s`, bounded map) to prevent unauthenticated traffic from flooding the store.
  - Concurrent cold misses on the same `tokenHash` or `authSessionId` coalesce into a single store read.
- **Fail-closed on login persistence failure**: In `createDashboardH5AuthController`, if `persistSession` fails during `POST /exchange`, the locally created session is immediately revoked and the endpoint returns `503 login_unavailable` without burning the one-time code.
