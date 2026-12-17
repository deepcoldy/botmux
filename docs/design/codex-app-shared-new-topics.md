# New Topics on an Existing Codex App Server

`existingAppServer` normally requires `/adopt` to select an existing thread.
Setting `newTopics: "create"` also lets ordinary Feishu topics create a new
thread on that same server. Existing threads and `/adopt` keep their current
behavior; forks, HTTP launches, schedules and workflows are not enrolled.

```json
{
  "cliId": "codex",
  "existingAppServer": {
    "endpoint": "unix:///tmp/codex-app-server.sock",
    "newTopics": "create"
  }
}
```

Before creating a new thread, BotMux resolves execution settings through the
same Agent/Bot launch resolver used by ordinary workers. Agent templates are
materialized into Bot configuration through the existing per-field API; this
path uses that configuration rather than reading `agents.json` at runtime.
The resolved model and reasoning effort, including group defaults and per-turn
overrides, are captured once for both thread creation and the first remote TUI
resume. Omitting them on resume lets the TUI reset the thread to server defaults.
The creation receipt keeps these values until the worker confirms a prompt for
that thread and the daemon persists their removal. If an unconfirmed forced-ready
edge wins first, the first later evidence-bearing prompt re-entry sends a
dedicated attach receipt without replaying readiness or turn settlement. Later
ready re-entries retry until a matching-generation ACK; only that ACK discards
the worker's snapshot, and duplicate receipts are ACKed idempotently. Launch
failures can retry with the same values. Later restarts resume without
reapplying them, preserving terminal model changes.
Each configured field overrides the server default independently;
unset fields inherit the server configuration. Different bots can therefore
use different defaults on the same server. Forks and already-created threads
retain their existing selection during binding and retries.

Workspace routing supplies the thread's working directory. Backend selection,
startup commands and prompt-injection mode continue through worker launch.
The shared-server path retains its existing restrictions on file sandboxing,
read isolation and wrappers; provider credentials and process environment
belong to the already-running server.

The existing server remains responsible for provider configuration and thread
ownership. BotMux does not start, stop or replace it. After binding, BotMux
uses the existing remote TUI worker, bridge and shared-adopt cleanup behavior.

The first input is persisted in the existing activation journal before any
creation request. New messages use the same FIFO, and the journal is cleared
by the existing worker submission acknowledgement, not by thread creation.

Creation has three durable checkpoints: unrequested, creating, and a received
thread ID. The binding fields are committed together. Preparation failures
retry the received ID without creating another thread; no persistent owner
token survives a daemon restart. A received ID is saved even if the worker
generation changes. Closing or changing the route prevents the stale runtime
from launching. A final worker-admission rejection after binding releases only
the runtime route claim: the activation journal remains authoritative and the
next inbound turn replays its old head.

If a closed row is reactivated while its previous creation is still in flight,
the sessionId single-flight lock is retained and the replacement runtime gets a
generation-, route-, activation- and claim-fenced handoff when that attempt
settles. It then resumes a committed binding or retries a received ID. An
attempt still stuck at `creating` remains an unknown creation result: no second
`thread/start` is issued and the replacement receives the reconciliation error.

If the server disconnects before returning a creation receipt, the result is
unknown: input remains queued and automatic creation is not repeated. The
protocol has no proven idempotent creation key. A timeout cannot establish that
the server did not create a thread. The failure is reported to the topic;
reconciling that case requires an authoritative thread ID.

`thread/name/set` persists the initial rollout before the remote TUI resumes
the thread. A name already returned by `thread/read` is left unchanged.
The API has no compare-and-set name operation: a concurrent manual rename
between that read and the initial set can be overwritten.
The bootstrap client never submits a model turn or grants approval requests.

This change extends the existing shared-adopt behavior introduced by #974 and
#978. It does not add shared-thread fork support or change provider routing.

Local verification includes a real Codex App Server and remote TUI worker
against a deterministic Responses provider. Set `BOTMUX_TEST_REAL_CODEX_BIN`
and run `vitest run test/shared-thread-real-server.e2e.ts` to opt in. This does
not exercise the Feishu service or Codex Desktop UI.
