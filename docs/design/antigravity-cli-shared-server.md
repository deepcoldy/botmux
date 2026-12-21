# Antigravity CLI Shared Server Attachment

Allow an `antigravity` bot (`agy >= 1.6.0`) to attach to an already-running
local Antigravity shared CLI server (`agy server start` or
`agy remote-control start`), mirroring the Codex `existingAppServer` design
(`docs/design/codex-app-shared-new-topics.md`). This unifies Lark (BotMux),
native SSH `agy --server`, `agy agentview`, and the `antigravity.google.com`
Remote Control Web UI against the same live conversation without tmux attach or
forking. Related desktop App issue: #4545.

## Non-goals and Scope

- **PR 1 (this document + attach)**: discriminated `existingAppServer` schema,
  `cli-server.json` discovery and attestation, Connect HTTP+JSON
  `ConversationService` client (`ListConversations` / `GetConversation`),
  `/adopt` selection & card picker, single-binding anti-collision guard,
  `agy --server --conversation <id>` thin-client launch, shared-dir transcript
  anchoring, and shared-adopt lifecycle protection (`/detach`, auto-rotation
  exclusion, fail-closed exclusions).
- **PR 2 (`newTopics: "create"`)**: extends `existingAppServer` for
  `cliId: "antigravity"` with `newTopics: "create"`, adds `createConversation`
  to `SharedConversationServer` / `AgyCliServerClient`, implements three-checkpoint
  durable opening (`src/core/shared-antigravity-opening.ts`) aligned with
  semantic-CAS binding transitions, frozen effective `HOME`, default `serverFile`
  enforcement, and worker-start admission tri-state, and snapshots initial
  model/effort defaults (omitting `--effort` for `-thinking` and parenthesized
  tier labels such as `Gemini 4 Hydrogen (Low)`).
- Out of scope for Phase 1: Dashboard form UI, shared fork, schedules,
  workflows, `agy --hub` (runs an independent server writing `hub_<port>.json`,
  not `cli-server.json`), `agy acp` (ignores `--server` and boots an embedded
  language server), and custom `modelProvider` / API-key profiles (`agy server`
  requires Google OAuth saved CLI credentials).

## Configuration Schema

Reuse the top-level `existingAppServer` key so existing lifecycle semantics
(`isSharedAdoptSession`, `/detach`, model-pin suspension, `agy-accounts`
auto-rotation exclusion) stay unified, discriminated by `cliId`:

```json
{
  "cliId": "antigravity",
  "existingAppServer": {
    "serverFile": "~/.gemini/antigravity-cli/daemon/cli-server.json"
  }
}
```

- `codex` / `codex-app` keep `{ "endpoint": "unix://..." | "ws://127.0.0.1:<port>", "newTopics"?: "create" }` unchanged.
- `antigravity` uses `serverFile` (optional; defaults to
  `~/.gemini/antigravity-cli/daemon/cli-server.json`) and optional
  `newTopics: "create"`. `endpoint` is rejected for `antigravity`.
  Because agy 1.6.x `--server` has no discovery-file override, a configured path
  must resolve to that exact default beneath the session's effective HOME;
  other paths are rejected before binding instead of listing one server and
  attaching another.
- The binding stores both `serverFile` and the absolute effective `HOME` used by
  the lookup. Worker discovery, transcript paths and the real CLI child all pin
  that HOME, so later global/bot env edits cannot redirect an existing session.
  A result returned by an async List/Get is committed only if this source
  descriptor still matches inside the turn-mutation lock.
- Dynamic `port` and `csrfToken` are **never** configured or persisted; they
  are resolved fresh from `serverFile` on each discovery / RPC call. The CSRF
  token is never logged; the non-secret loopback port may appear in redacted
  diagnostics.
- Mutually exclusive (fail-closed) with `AGY_BOTMUX_TRANSPORT=acp`,
  `wrapperCli`, `sandbox`, and `readIsolation`.

## Discovery & Security Invariants

1. **Local-only file validation**: `lstatSync` rejects symlinks and non-regular
   files; on POSIX, group/world permission bits (`mode & 0o077`) must be zero
   (`0600` or stricter).
2. **Protocol & mode validation**: requires `schemaVersion === 1`,
   `protocolVersion === 1`, integer `port` in `1..65535`, non-empty `csrfToken`,
   and `mode === "local" || mode === "remote-control"` (both `agy server start`
   and `agy remote-control start` publish `cli-server.json`).
3. **Liveness & PID attestation**: verifies `pid` is alive (`kill(pid, 0)`) and
   captures process start-time identity (`readProcessStartIdentity`) to detect
   stale discovery files or PID reuse; verifies server version `>= 1.6.0`.
4. **Loopback-only HTTP & secret hygiene**: Connect RPC calls use
   `loopbackFetch` strictly against `http://127.0.0.1:<port>` with header
   `x-antigravity-csrf-token`. The token is never persisted, logged, or rendered
   in cards or error messages.

## Session Persistence & Runtime Behavior

- Bound sessions store a stable descriptor
  `sharedServer: { transport: "agy-connect", serverFile, home }` alongside
  `cliSessionId` (`conversationId`). `isSharedAdoptPersistedSession` and
  `isExistingAppServerSharedAdoptPersistedSession` recognize both
  `existingAppServerEndpoint` (Codex) and `sharedServer` (Antigravity).
  Changing or clearing the binding requires an explicit semantic-CAS transition
  naming the expected binding and conversation; ordinary stale whole-row writes
  carry forward the complete launch identity instead. Worker-start admission
  distinguishes accepted / rejected / deferred, and only accepted reports
  success.
- **BotMux does not own the server**: BotMux never starts, stops, or restarts
  `agy server` / `agy remote-control`. `/detach` and close disconnect only
  BotMux's thin `agy --server` client.
- **Default app data dir**: shared-server sessions skip per-topic
  `prepareAntigravityTerminalState` (`--app_data_dir botmux-terminal/<sid>`),
  reading the shared `~/.gemini/antigravity-cli/` tree instead.
- **Explicit conversation & transcript anchor**: launches
  `agy --server --conversation <id>` (never `--continue`), verifies CLI binary
  version `>= 1.6.0`, bypasses thin-client `presence/<id>.lock` fd discovery
  (held by the shared server, not the thin client), and anchors submit
  confirmation and turn settlement on
  `brain/<id>/.system_generated/logs/transcript_full.jsonl`.
- **Multi-writer attribution**: shared transcripts use exact whole-input hashes
  and the USER_INPUT record's native UUID, not a fingerprint substring. If a new
  input arrives while its predecessor still has an open sourceTurnId (including
  a provisional, not-yet-quiet-flushed final), planner rows have no native turn
  id with which to disprove a late-final mixup: both sides close as `ambiguous`
  (`antigravity_shared_turn_overlap`) and subsequent output stays unpublished.
  The same boundary is reconstructed when a reconnect replays the full
  transcript. A pre-attach external input is re-opened only when its identity is
  unique and no unresolved predecessor exists; its future terminal then belongs
  to that open owner. Otherwise only the original input and a stable-UUID
  ambiguous terminal are surfaced, never the suspected answer text. Completed
  history is absorbed without replay.
- **Single-binding guard**: while SSH CLI, `agentview`, and Web UI may attach
  concurrently to the same conversation, one daemon/appId session store refuses
  to bind two active BotMux sessions to the same Antigravity `conversationId`.
  This is intentionally not a cross-daemon/cross-app mutex; that stronger
  topology needs a shared interprocess lease and is follow-up scope.

## Phase 2 Contract: `newTopics: "create"`

Extends `existingAppServer` for `cliId: "antigravity"` to allow creating a new
conversation on the local shared server when an ordinary Feishu topic opens:

```json
{
  "cliId": "antigravity",
  "existingAppServer": {
    "serverFile": "~/.gemini/antigravity-cli/daemon/cli-server.json",
    "newTopics": "create"
  }
}
```

- **Fail-closed pre-checks before RPC**: before writing `phase: "creating"` or
  issuing `CreateConversation`, `forkWorkerPrepared` evaluates the worker's
  actual `resolveSandboxMode` (covering `BOTMUX_SANDBOX=1|oncall|scratch` and
  invalid values on both create and recovery paths), enforces
  `readIsolation`/`wrapperCli`/`AGY_BOTMUX_TRANSPORT=acp` exclusions, resolves
  effective `HOME` via `sessionEffectiveEnvForSession`, validates that
  `serverFile` resolves to `<HOME>/.gemini/antigravity-cli/daemon/cli-server.json`,
  and runs local `preflight()` discovery against `cli-server.json`.
- **RPC creation & error classification**: extends `SharedConversationServer`
  with `createConversation` calling
  `POST http://127.0.0.1:<port>/product.v1.ConversationService/CreateConversation`
  over `loopbackFetch` with `Connect-Protocol-Version: 1` and
  `x-antigravity-csrf-token`. Retries once on `401`/`403` auth refresh, never
  auto-retries ambiguous transport errors. Only errors that prove no
  conversation was created — local `AgyServerDiscoveryError` / `preflight()`
  failures and explicit Connect JSON error responses (`{ code: "..." }`) with
  status `400`/`401`/`403`/`404`/`405` — clear `phase: "creating"` via a
  blocking SQLite write (with busy backoff retry; if cleanup still fails, the
  error is logged and surfaced explicitly as requiring reconciliation instead
  of being swallowed). Unknown `4xx` (`408`/`409`/`429`), non-JSON error
  bodies, transport resets, timeouts, and `5xx` responses keep
  `phase: "creating"` fail-closed so retries cannot spawn duplicate orphan
  conversations.
- **Three-checkpoint durable opening & cross-topic uniqueness**:
  1. **Checkpoint 1 (pre-RPC)**: persists `phase: "creating"` after preflight
     and snapshots initial `{ model, reasoningEffort }` (omitting
     `reasoningEffort` when `antigravityModelDisallowsEffortFlag(model)` holds
     for `-thinking` ids or parenthesized-tier labels such as
     `Gemini 4 Hydrogen (Low)`).
  2. **Checkpoint 2 (post-RPC)**: calls `CreateConversation({ title })` (never
     passing display labels in the RPC `model` field) and atomically persists
     `conversationId`, `phase: "created"`, and `pendingDefaults`.
  3. **Checkpoint 3 (bind)**: verifies via `GetConversation` and commits
     `cliSessionId` + `sharedServer` through `session-store` semantic-CAS while
     clearing stale topic-shell overrides. Both `findConflictingAntigravitySharedBinding`
     and `session-store` enforce a single-transaction (`BEGIN IMMEDIATE`)
     final-row active-occupancy uniqueness check covering bound
     `sharedServer + cliSessionId` rows and `antigravitySharedOpening.phase === "created"`
     rows across Checkpoint 2/3, `/adopt`, `/adopt` rollback, and closed-session
     reactivation. Ordinary whole-row writers unconditionally inherit durable
     `antigravitySharedOpening` (including `undefined` or cleared `phase`) so
     stale snapshots cannot resurrect a cleared opening; explicit
     `antigravitySharedBindingTransition` (`/adopt` and rollback) cleanly clears
     or restores non-`creating` opening state while rejecting races against
     `phase === "creating"`.
- **One-shot model/effort attach & restart preservation**: bound Antigravity
  shared-server sessions carry first-attach defaults exclusively via
  `sharedThreadDefaults` (`pendingDefaults`) until `prompt_ready` /
  `shared_thread_attached` ACK clears it; partial snapshots never mix in later
  bot default models, and subsequent restarts emit neither `--model` nor
  `--effort` so models switched in WebUI / SSH CLI stay intact.
- **Boundary preservation**: retains all Phase 1 fail-closed exclusions,
  worker-start admission tri-state (`deferred` during async opening), single-
  flight dedupe and replacement-runtime handoff, server lifecycle non-ownership,
  and `split-live` bidirectional turn forwarding.
