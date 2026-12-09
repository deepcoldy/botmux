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

### 4. Upgrade from the local-file store (idempotent migration)

Primary deployments running the previous release already created tokens through the local `~/.botmux/.api-tokens.json` while `BOTMUX_COORDINATION_MODE=primary` was set (the durable token backend did not exist yet; the primary Dashboard still wired the local file). Switching Dashboard/CLI to the durable namespace without migration would silently invalidate every existing token on upgrade.

`migrateLocalApiTokensIntoDurable()` (`src/services/durable-api-token-store.ts`) performs a one-time, idempotent import:

- The local file stores only SHA-256 hashes and metadata, so each record is copied verbatim into the durable envelope; verification uses the same `hashApiTokenSecret` digest over the full token, so existing plaintext tokens keep working.
- Writes are create-only (`expectedRevision: null`) under the per-token lease. A durable key that already exists is never overwritten: a revocation that landed in the durable store after migration cannot be resurrected by a later migration run against the frozen local file. Racing migrators (multiple replicas starting together, or Dashboard plus CLI on one host) converge via create-only conflict counting.
- **Permanent seen ledger in a separate prefix + GC safe-delete order**: create-only protection alone only covers token rows that still exist. A revoked token row is deleted by GC 30 days after revocation (or a corrupt row after the 24h forensic window), while the frozen local file still holds its pre-revocation active record; a later migration run could otherwise re-create the token and resurrect the plaintext credential. The migration therefore maintains a permanent, GC-exempt ledger under `auxiliary::api-token::seen::id::<tokenId>` — a prefix that create/list never scan (so ledger growth cannot exhaust the token-prefix scan cap). Per local id the migration writes the token row create-only and then the seen evidence; if the seen write fails after the token commit, the record is reported failed and the next run repairs the ledger from the existing token row. The unified GC runs a `beforeDelete` hook for the api-token namespace that persists the same seen evidence for the row's id BEFORE deleting any token row (normal retention or corrupt forensic deletion); if that evidence write fails, the deletion is skipped and retried later. Thus the seen evidence always outlives the token row, closing the resurrection window across crashes, write failures and corruption. Both migration listings are complete cursor scans (stall/ceiling aborts the run with `store_unavailable`); the create/list token scans use a generous 1024-page ceiling (262k rows at the 256 page size) and fail closed on truncation.
- **Cap semantics during migration**: migration intentionally does not count imported legacy credentials against `MAX_ACTIVE_RECORDS = 200`. The goal is to preserve every credential a deployment already issued (each legacy host enforced its own 200 cap); skipping or rejecting valid legacy tokens would itself be an upgrade break. The 200 cap applies to new creates through the durable store; operators can revoke unwanted migrated tokens after upgrade.
- Each replica host runs the migration against its OWN local file at Dashboard startup (top-level await before the server serves) and in `botmux token` primary mode. In a non-shared-storage multi-replica deployment the host-local files may hold disjoint token sets; the shared durable store converges to their union.
- The local file is left in place as a backup and is never written by primary-mode code afterwards. There is deliberately NO runtime fallback from durable storage to the local file on outage: that would re-introduce split-brain authentication and revoked-token resurrection across replicas.

Rolling upgrade procedure: upgrade replicas one at a time; each new replica imports its host's local tokens at startup. Avoid creating or revoking tokens through not-yet-upgraded replicas during the window; once every replica is upgraded, all local tokens are in the shared namespace. Rolling back to a pre-PR binary after durable revocations have happened is not recommended: the frozen local file does not contain revocations made through the durable store.

### 5. Concurrency and ordering guarantees

- **Mirror revision fence, terminal fences and negative-result isolation**: the synchronous liveness mirror consumed by `terminalAuthSessionLive()` uses two in-memory structures. `liveMirror` is a bounded 1,000-entry LRU of entries for ids from authenticated verifies and bound connections; each entry carries the durable row `revision` and a sticky `revoked` bit, so an older snapshot resolving after a newer terminal observation is ignored (`observation.revision < existing.revision`) and a revoked entry never returns to live. `markRevokedLocally` is update-only on `liveMirror`, so negative verify results for attacker-chosen well-formed but unknown ids never allocate LRU entries: an unauthenticated flood of 1,001 nonexistent Bearer ids cannot evict the live/fence entries of real SSE connections. A separate bounded `terminalFences` map (4,096 entries) records terminal observations (revoked/expired/missing/corrupt) even when no `liveMirror` entry exists yet — the first in-flight verify for a fresh connection setup racing a terminal event; `isCachedTokenLive` consults it, and a stale active write whose id is fenced skips recreating a live entry. This covers both the established-connection race (revision/sticky fence on the LRU entry) and the first-in-flight empty-mirror race (terminal fence), while keeping unauthenticated negative traffic isolated from connection state. The 5s token poll and the dashboard-session tombstone poll remain independent convergence paths.
- **Create cap serialization and gate renewal**: the coordination lease is re-entrant for an unexpired lease owned by the same `ownerId` (the SQLite reference returns the same epoch), and every Dashboard request shares one owner id, so concurrent `create()` calls in one process could both pass the active-count scan. Create critical sections are chained through a per-store in-process queue; different replicas/processes use distinct owner ids and remain mutually excluded by the lease. The create-gate lease is renewed at one third of its TTL for the duration of the count-scan-and-write critical section, which substantially reduces the window where a slow provider scan (the page ceiling bounds page count, not wall time) lets the gate expire and admit a second replica past the cap. If a renewal returns `stale` or errors, the create aborts before the token write with `store_unavailable` (fail-closed retry); renewal is a risk-reduction/fencing aid rather than a strict atomic cap across all failure modes, and the cap remains a resource bound rather than a security boundary. The pagination-ceiling scan stays fail-closed.
- **List completeness and scan capacity**: `list()` and the create-cap scan use `failOnTruncated` complete cursor scans with a 1,024-page safety ceiling (256 rows/page); a stall or ceiling hit throws `store_unavailable` and the management route answers 503 instead of presenting a silently partial list. The permanent seen ledger lives under a separate prefix and is never scanned by these hot paths, so migration evidence cannot inflate their result sets or ceilings.
