# Durable Peer Endpoint Discovery and Drain-Aware Trigger Forwarding

## Problem

Multi-replica Botmux deployments (`BOTMUX_COORDINATION_MODE=primary`) already support:

- durable replica pool liveness, capacity/skew gates, and operator drain/resume (`durable-replica-pool.ts`),
- cross-replica terminal session routing (`durable-terminal-route.ts`), and
- drain-aware readiness probes (`/__ready`) and cluster observability (`/api/cluster/*`).

However, inbound `POST /api/trigger` requests still execute strictly on whichever replica received the HTTP connection. Even with `/__ready` returning `503` while draining, load balancers keep sticky connections alive during propagation delays, direct callers can still hit a draining or saturated replica, and follow-up triggers carrying `target.sessionId` can land on a replica that does not own the live session worker.

## Goals

1. **Peer Endpoint Discovery**: Each replica in `primary` mode publishes its literal-IP peer endpoint into the durable coordination store under its own auxiliary namespace (`auxiliary::replica-pool::peer::<replicaId>`), refreshed by heartbeat and retired with an explicit offline tombstone on graceful shutdown.
2. **Authenticated Single-Hop Peer Transport**: A dedicated internal endpoint (`POST /__peer/trigger`) accepts forwarded trigger requests authenticated with an explicit shared secret (`BOTMUX_PEER_FORWARD_SECRET`), HMAC-SHA256 domain-separated signatures, target replica binding, timestamp window checks, bounded nonce replay protection, and a strict single-hop guard (`x-botmux-peer-forward-hop: 1`).
3. **Drain-, Load-, and Session-Aware Trigger Routing**:
   - Follow-up triggers targeting an existing `target.sessionId` not hosted locally resolve the live owner via `durable-terminal-route` and forward directly to that owner replica.
   - New triggers landing on a replica that is shutting down, draining, missing the target bot daemon, at `capacity_full`, or paused for `load_skew` select the least-loaded serving peer via `selectTargetReplica` and forward over literal IP (`requestLiteralIp`).
   - Draining or shutting-down replicas fail closed (`503 replica_draining_no_peer`) if no healthy reachable serving peer is available, rather than admitting new work.
   - Healthy, non-draining replicas running the target bot execute locally on the fast path with zero peer hops.
4. **At-Most-Once Transport Safety**: Post-dispatch transport failures (timeouts, mid-flight socket resets, truncated or oversized responses) return `504 peer_forward_timeout` / `502 peer_forward_failed` without retrying locally or on another peer, preventing duplicate execution.
5. **Provider-Neutral & Opt-In**: Zero external drivers, zero private hostnames, zero changes to single-replica defaults. Without `BOTMUX_COORDINATION_MODE=primary` and `BOTMUX_PEER_FORWARD_SECRET`, `/__peer/trigger` stays disabled (`404`) and `POST /api/trigger` keeps its existing local path.

## Architecture

### 1. Peer Endpoint Registry (`src/services/durable-peer-endpoint.ts`)

- Keyspace: `auxiliary::replica-pool::peer::<replicaId>` (lease-fenced CAS writes via `DurableCoordinationStore`).
- Payload (`version: 1`, `type: 'botmux.replica-pool.peer'`):
  - `replicaId`: normalized replica identifier (`normalizeReplicaId`)
  - `host`: literal IPv4/IPv6 address validated via `net.isIP(host) !== 0` on both write and read (prevents DNS-rebinding SSRF)
  - `port`: integer TCP port `1..65535`
  - `status`: `'online' | 'offline'`
  - `heartbeatAt`, `expiresAt`: epoch milliseconds
- Environment configuration:
  - `BOTMUX_PEER_FORWARD_SECRET`: explicit shared secret (16–512 non-whitespace characters). Required to enable peer forwarding client and `POST /__peer/trigger` receiver.
  - `BOTMUX_PEER_FORWARD_HOST` (falls back to `BOTMUX_TERMINAL_ROUTE_HOST`): literal IP advertised to peers.
  - `BOTMUX_PEER_FORWARD_PORT` (falls back to `BOTMUX_TERMINAL_ROUTE_PORT`, then `BOTMUX_DASHBOARD_PORT`): TCP port advertised to peers.
- Lifecycle: `startDurablePeerEndpointHeartbeat` publishes immediately, refreshes on `replicaPoolConfig.heartbeatMs`, and publishes an explicit `status: 'offline'` tombstone on graceful `shutdown()`.

### 2. Signed Single-Hop Peer Transport (`src/services/durable-peer-forward.ts`)

- Internal route `POST /__peer/trigger` mounted before browser cookie/CSRF middleware (mirroring `/__daemon/*`).
- Request headers:
  - `x-botmux-peer-version: 1`
  - `x-botmux-peer-source: <sourceReplicaId>`
  - `x-botmux-peer-target: <targetReplicaId>`
  - `x-botmux-peer-ts: <epochMs>`
  - `x-botmux-peer-nonce: <random-nonce>`
  - `x-botmux-peer-forward-hop: 1`
  - `x-botmux-peer-sig: <base64url HMAC-SHA256>`
- Canonical signing material:
  ```text
  botmux.peer.v1\nPOST\n/__peer/trigger\n<source>\n<target>\n<ts>\n<nonce>\n1\n<sha256Hex(rawBody)>
  ```
- Verification invariants:
  - Mutual request + response HMAC-SHA256 (`botmux.peer.v1` request + `botmux.peer.res.v1` response in `x-botmux-peer-res-sig` binding request nonce, route, source/target replica, HTTP status, and raw response body hash); unsigned or tampered responses (including forged `503 replica_draining`) are treated as `ambiguous` and NEVER trigger failover
  - Constant-time HMAC comparison (`timingSafeEqual`)
  - `target === localReplicaId` (prevents cross-replica replay)
  - `source !== localReplicaId` (prevents self-forwarding loops)
  - `|now - ts| <= 30_000 ms`
  - Bounded in-memory nonce replay cache (`120_000 ms` TTL, capped at `10_000` entries)
  - Body read once with hard size cap (`512 KiB`)
  - Public `POST /api/trigger` ignores any client-supplied `x-botmux-peer-forward-hop` header
  - `BOTMUX_PEER_FORWARD_*` is loaded strictly by Dashboard `.env` (`isDashboardEnvKey`) and stripped from every non-Dashboard process (`REDACTED_CHILD_ENV_KEYS`, `redactChildEnv`, `scrubExternalMemberEnv`, daemon/supervisor/topic-indexer/maintenance/wecom boundaries)
  - Async `GET /api/sessions/:id/trigger-result` routes cross-replica via mutually signed `POST /__peer/trigger-result`
  - Durable result-owner evidence uses a 30-day base TTL. Expiry marks the evidence stale rather than proving result absence: a successful owner query revalidates and renews it only through an owner+revision-fenced CAS, so a late response cannot overwrite a newer committed owner. A known owner whose peer is unavailable returns a retryable 503 instead of falling back to `unknown_session`
  - Dashboard-reachable package managers, plugin install/init, GitHub CLI auth, update/version probes, topic-search workers, and scope helpers construct child environments through `redactChildEnv`; detached restart continues through its own scrubbed `detachedRestartEnv` channel. The gh child retains only its own GH_TOKEN/GITHUB_TOKEN consumer channel
  - Default sync `waitForFinalOutput` forward timeout is `135s` (`120s` daemon default + `15s` headroom)
  - Live remote session owner unreachable/missing fails closed (`503 peer_forward_failed`) rather than resuming a local dormant worker
  - Defense-in-depth re-validation of `allowOwnerActor` and `validateTriggerRequest`
  - Receiver checks local shutdown/drain state before dispatching:
    - If shutting down -> `503 replica_draining`
    - If draining AND request is NOT targeting an already-live local session -> `503 replica_draining`
    - If draining AND request targets an already-live local session (`hasLocalLiveSession(sessionId)`) -> allowed so active sessions finish cleanly during rolling drains
  - Receiver always dispatches locally (`dispatchTriggerRequest`) and never re-forwards.
- Dialer invariants:
  - Dials exclusively via `requestLiteralIp` (no DNS lookups).
  - Propagates client-disconnect `AbortSignal` (`req.on('aborted')` + `res.on('close')` before `res.writableEnded`) to destroy the upstream `ClientRequest` immediately.
  - Enforces bounded response size (`2 MiB`) and request timeout (`max(35s, options.timeoutMs + 10s)`, capped at `330s`).
  - Separates pre-dispatch `unreachable` (`ECONNREFUSED`/`EHOSTUNREACH`/`ENETUNREACH` before write completes) and explicit `503 replica_draining` refusals from post-dispatch `ambiguous` failures (`peer_forward_timeout` / `peer_forward_failed`).

### 3. Trigger Peer Router (`src/dashboard/trigger-peer-routing.ts`)

- Fast path: when local replica is serving, has the bot daemon, and is not `capacity_full` or `load_skew`, executes locally with zero peer hops.
- Cached cluster snapshot (`2s` TTL, invalidated immediately on local `/api/replicas/:id/drain|resume` and `shutdown()`) avoids redundant store scans on healthy hot paths.
- Existing-session routing: if `target.sessionId` is present and not live locally, resolves remote owner via `terminalRouteRegistry.resolveSession` and matches it to a verified live `DurablePeerEndpoint`.
- Pre-dispatch failover: if a selected candidate returns `unreachable` before dispatch or `503 replica_draining`, excludes that replica and tries at most one additional serving candidate (max 2 pre-dispatch attempts). Never retries after an `ambiguous` outcome.
- Response diagnostic headers on forwarded calls: `x-botmux-executed-replica` and `x-botmux-peer-forwarded: 1`. Audit logs (`appendTriggerLog`) are written once on the executing replica.
