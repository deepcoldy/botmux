# Durable Cross-Replica Scoped API Tokens

## Problem

Scoped Bearer API tokens (`bmx_tok_<id>_<secret>`, introduced in `#4591`) were previously stored only in each host's local `~/.botmux/.api-tokens.json`. Under `BOTMUX_COORDINATION_MODE=primary` with multiple Dashboard replicas that do not share host storage:

1. A token created on Replica A fails authentication (`401 api_token_invalid`) when a client hits Replica B.
2. `GET /api/tokens` and `DELETE /api/tokens/:id` only see the local replica's file, preventing cluster-wide listing or revocation from another replica.
3. Active SSE connections authenticated by an API token on Replica B need both durable revocation sync and expiry detection without relying on Replica B's local disk file.

## Design

### 1. Authoritative Per-Token Auxiliary Namespace

In `BOTMUX_COORDINATION_MODE=primary`, `src/services/durable-api-token-store.ts` persists each scoped API token as its own auxiliary state record under `DurableCoordinationStore`:

- Token record key: `auxiliary::api-token::id::<tokenId>` (`tokenId` matches `/^tok_[a-f0-9]{16}$/`)
- Creation gate lease key (outside the token prefix): `auxiliary::api-token::create-gate`
- Envelope: `version: 1`, `type: 'botmux.api-token'`, storing **only** the SHA-256 hex digest (`tokenHash`) and 6-char `tokenHint`, never the plaintext secret.

Single-host deployments (`BOTMUX_COORDINATION_MODE !== 'primary'`) continue using `~/.botmux/.api-tokens.json` unchanged.

### 2. Concurrency, Cap Enforcement & Fail-Closed Semantics

- **O(1) zero-lag verification**: `verify()` parses `tokenId` from the Bearer token and performs a single `readAuxiliaryState(key)` with constant-time SHA-256 comparison (`timingSafeEqual`). Revocations take effect immediately on all replicas with zero cache lag.
- **Create gate & pagination ceiling**: `create()` acquires `auxiliary::api-token::create-gate`, streams all pages under `auxiliary::api-token::id::` (bounded `maxPages=32`, `pageLimit=256`), fails closed (`503 token_store_unavailable`) if pagination is truncated, enforces `MAX_ACTIVE_RECORDS = 200`, and writes the new record with `expectedRevision: null` (strict create-only).
- **CAS revocation**: `revoke()` acquires the per-token lease, validates the existing record, preserves idempotency if already revoked (`alreadyRevoked: true`, original `revokedAt` preserved), and commits `revokedAt` via `expectedRevision: current.revision` with bounded CAS conflict retries.
- **Fail-closed error mapping**:
  - Durable I/O outage on request verification → `503 api_token_store_unavailable` (retryable, never falls back to local disk or ambient cookie).
  - Corrupt record envelope or key/id mismatch → fail-closed (`401 api_token_invalid` on verify, skipped with warning on `list()`, retained 24h for forensics by GC).
  - Durable I/O outage on management routes (`GET/POST/DELETE /api/tokens`) → `503 token_store_unavailable`.

### 3. Live Connection Teardown & CLI Consistency

- **Live connection mirror + polling**: `DurableApiTokenStore` maintains a bounded in-memory liveness mirror for synchronous `terminalAuthSessionLive()` checks and runs a 5s single-flight poller (`pollActiveTokens`) over active `api-token:*` SSE/long-lived connections so both revocations and natural TTL expirations tear down connections across all replicas. Transient store read errors warn and retry without dropping live connections prematurely (while locally expired tokens are still terminated immediately).
- **Cluster-wide revocation broadcast**: Both `DELETE /api/tokens/:id` and `botmux token revoke` (in `primary` mode) publish the `auxiliary::dashboard-session::sid::api-token:<id>` revocation tombstone in addition to persisting `revokedAt`, ensuring immediate peer-replica teardown via `durableDashboardSessionSync`.
- **Unified Retention GC**: `src/services/durable-auxiliary-gc.ts` registers the `api-token` namespace (`auxiliary::api-token::id::`) with a 30-day retention grace matching local `.api-tokens.json`. Active tokens (including `expiresAt: null`) are never pruned; corrupt records are retained for `corruptRetentionMs` (24h).
