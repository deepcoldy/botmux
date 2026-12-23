# External actor authorization

BotMux can optionally ask a deployment-owned authorizer whether the person who initiated a turn has the credentials required to run it. The feature is designed for a bot shared by multiple people. It is **off by default**: an unconfigured bot starts no authorizer, opens no authorization database, creates no polling timer, and sends no additional requests.

![Private authorization card states](assets/external-authorization-card.svg)

*The image is a structural preview of the private waiting, opening, and completed cards, not a live-client screenshot.*

## Configuration

Set an absolute executable path on each bot that opts in:

```json
{
  "externalActorAuthorization": {
    "enabled": true,
    "command": "/absolute/path/to/actor-authorizer",
    "beginTimeoutMs": 15000,
    "checkTimeoutMs": 5000,
    "pollIntervalMs": 5000,
    "waitTimeoutMs": 86400000
  }
}
```

`command` is required when the feature is enabled. It is persisted identically for daemon, setup, doctor, and restart validation; no environment-variable fallback can make those doors disagree. An explicitly enabled but invalid command is a configuration error; BotMux does not silently disable the check.

Embedders can instead register an `ExternalActorAuthorizer` for one app with `registerExternalActorAuthorizer`. Registration itself is opt-in and can be scoped to tests or a single bot.

## Authorizer protocol

The executable receives only daemon-authenticated identity and operation flags:

```text
actor-authorizer --app-id <app-id> --open-id <open-id> [--check-only]
```

It writes one NDJSON object (at most 8 KiB) to stdout:

```json
{"schema":"botmux.external-actor-authorization.v1","status":"pending","verificationUrl":"https://auth.example.com/one-time-flow","expiresIn":600}
```

Supported statuses are:

- `pending`: a new authorization flow. `verificationUrl` must be HTTPS and must not contain URL user-info. `expiresIn` is optional and defaults to 600 seconds.
- `success`: authorization is already valid, or a check succeeded.
- `complete`: accepted as a successful `--check-only` response.
- `not_authorized`: the actor still needs authorization.
- `expired`: a previous flow expired.
- `failed`: the authorizer could not start or complete the flow.

Timeout, malformed output, an unknown status, or an unavailable authorizer is **inconclusive**, never approval. The executable owns all accounts, tokens, provider APIs, and credential storage. BotMux receives only an authorization URL and a validity verdict; neither is exported to the CLI.

## Paused inbound turns

For a CLI-bound human message, the dispatcher calls the authorizer before ordinary session admission. Built-in daemon commands that never enter a CLI are exempt.

When authorization is missing:

1. BotMux sends a private interactive card to the requesting actor. Authorization URLs never appear in group messages or Runner events.
2. The complete original event is stored with a 24-hour bound, a ten-message per-actor bound, and a 64 KiB per-message bound.
3. The card starts an authorization flow only when its owner clicks it. The callback uses Lark's verified operator identity plus the server-side card record; `action.value` contains only a random generation.
4. A successful check persists the shared card generation as done and refreshes every private card copy for that actor.
5. Fresh held events re-enter the normal dispatcher, including its permission, quota, routing, and session-admission checks. Expired events receive a resend notice and are not executed.

Held messages use claim/replay/ACK persistence. A claim does not delete the payload. A replay failure leaves the payload recoverable, and a replay that is paused again invalidates the old ACK.

## Remote Runner continuation

A Remote Runner can advertise the optional `external_actor_authorization` capability and emit:

```json
{"type":"external_actor_authorization_requested","turnId":"..."}
```

Only the current accepted turn can emit this event. The protocol carries no link, account, token, or scope. Other CLI backends and providers that do not advertise the capability are unchanged.

After private-card delivery, BotMux stores a per-session wait containing the actor, card generation, up to eight blocked turn ids, and a deadline. One actor completion wakes every matching session. A continuation is allowed only when the session is active, locally owned, Remote Runner-backed, not transferring, not busy, and every turn still has the same authenticated human caller.

Continuation uses a new `bmx-authorized-<uuid>:<original-turn>` id and inherits the original reply target, trusted caller, silent-schedule state, and document-comment destination. Submission is two-phase:

1. Persist preparation and compare-and-set `dispatch: {status:"reserved", turnId}`.
2. Call Worker IPC with `atMostOnce:true`.
3. Record `submitted` only after the synchronous handoff succeeds.

An explicit pre-IPC rejection can be retried. A surviving `reserved` row without exact acceptance evidence, or a throw after possible IPC acceptance, becomes `dispatch_unknown`; it is **not blindly resubmitted**. A `submitted` row or exact active/recovered/terminal evidence settles as submitted.

The original reply footer shows a waiting state while authorization is pending, an authorized state after continuation is submitted, and its ordinary terminal state after expiry or abandonment.

## Durability and lifecycle

Durable-primary deployments use the existing shared auxiliary-state and session-lease store. Single-replica deployments use an opt-in SQLite database under the session data directory. Card state, held events, wait generations, reply-card ids, and dispatch reservations survive restart. Timers and in-flight authorizer processes do not.

While a session has a live continuation deadline, BotMux excludes it from local idle cap/TTL reclamation, strict age suspension, Remote Runner release/retirement, and unmaterialized deferred-schedule close. Topic materialization still takes precedence. Once the deadline expires, normal lifecycle policies resume.

## Impact boundary

- Unconfigured bots: no new process, network request, card, timer, database, or configuration migration.
- Ordinary PTY/tmux and other CLI sessions: only the optional pre-admission gate applies; mid-turn Runner events are not synthesized.
- Remote Runner: the new event is optional and capability-gated.
- Scheduled and document sessions: continuation preserves their existing routing state and lifecycle holds.
- Lark cards: only the new `external_actor_authorization_*` actions enter the new handler; existing grant cards keep their separate semantics.
