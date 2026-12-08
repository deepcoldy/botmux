/**
 * A worker whose live runtime binding the daemon retired
 * (`runtime_contract_assigned` with `mayExecute=false`) can never run anything
 * again: its transcript bridge and CLI backend are closed, and the close fence
 * it raises makes every later spawn — an in-worker restart included — abort as
 * superseded. Left alive, it only queues each new message as "CLI backend is
 * restarting" with no way out.
 *
 * So once no lifecycle operation (close / suspend / transfer) takes it over, the
 * worker hands its unwritten inputs to the session's next worker and ends its
 * generation with this exit code. The daemon then handles it like a deliberate
 * worker retirement: an input the worker never committed gets the honest
 * "unconfirmed" notice and the session goes dormant; if the worker handed over
 * inputs, a successor starts at once and types them, otherwise the next message
 * starts one.
 */
export const WORKER_EXIT_RUNTIME_RETIRED = 79;

/**
 * The worker's bounded shared-cache start gate expired with an incompatible
 * occupant still alive. Unlike retirement (79), this MUST NOT auto-start a
 * successor for the handed-over inputs: doing so would re-hit the same blocker
 * and turn the hang into a restart storm. The inputs stay in the successor
 * journal; only the next user message (or a released occupant) starts a worker.
 */
export const WORKER_EXIT_TRAEX_RUNTIME_BLOCKED = 78;

/**
 * The RPC app-server had already received the fresh opening turn, but the
 * remote viewer could not join the frozen runtime before its bounded peer wait
 * expired. This is deliberately separate from 78: the opening prompt must NOT
 * enter the successor journal. RPC teardown owns its exact ambiguous/terminal
 * outcome; only later, still-unwritten inputs are journaled.
 */
export const WORKER_EXIT_TRAEX_RPC_VIEWER_BLOCKED = 77;

/** How long the retired worker waits for the lifecycle operation that
 *  superseded its runtime. Close, suspend and transfer reach it in the same
 *  daemon flow as the retirement notice; this only bridges that IPC gap so
 *  their own teardown, not this exit, ends the worker. */
export const RETIRED_RUNTIME_EXIT_GRACE_MS = 5_000;

/** A successor started for handed-over inputs is not started again for the
 *  same session within this window: should it be retired too, its inputs wait
 *  for the next message instead of looping. */
export const RETIRED_RUNTIME_SUCCESSOR_COOLDOWN_MS = 60_000;
