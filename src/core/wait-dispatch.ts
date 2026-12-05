import type { CliId } from '../adapters/cli/types.js';
import type { TypeAheadDeliveryReceipt, WaitDispatchState } from './session-wait-state.js';

/**
 * Pure presentation projection for the `previous_turn` wait.
 *
 * `type_ahead_queued` is a PRE-WRITE prompt-context observation. Only a separate
 * `type_ahead_delivered` receipt proves that the actual write completed without
 * an explicit failure. The queue membership scopes the target turn; it can never
 * produce Steer/Queued by itself. Receipts also carry the transport used by that
 * exact write, so TraeX paste fallback cannot inherit an RPC-only classification.
 * This module never touches admission, scheduling, writes or retries.
 *
 * Adapter-write classification basis (repo-verified adapter/design notes):
 *
 * - `codex` — Codex 0.134+ delivers a busy follow-up as an active-turn steer
 *   (`pending_steers` → `steer_input`, may merge into one final); the PTY
 *   transcript bridge implements it. Actual RPC delivery is instead classified
 *   from the receipt's per-write `steer` bit (`codex-rpc-engine.ts`).
 * - `codex-app` — the Codex App runner has an explicit ordered turn/steer
 *   contract (`codexAppSteerable`, `codex-app-runner.ts` `tryAdmitSteer`).
 * - `traex` — an actual adapter write uses the terminal queue ("Queued for next
 *   turn" / "Send after tool call", `adapters/cli/traex-footer.ts`) regardless
 *   of the spawn-time RPC preference. Only an RPC receipt with `steer: true`
 *   maps to Steer; an acknowledged serial RPC `sendTurn` maps to Queued.
 * - `claude-code` / `seed` / `relay` / `genius` — the Claude Code family shares
 *   the busy input pipeline and JSONL layout. Its queued input can either start
 *   an ordered next turn or fold into the turn already running:
 *   `claude-transcript.ts` `isMidTurnAbsorbedQueuedCommand`,
 *   `bridge-turn-queue.ts` `handleAbsorbedInput`, and worker.ts
 *   `retireTerminatedQueuedTurn` explicitly cover the mid-turn absorbed shape.
 *   The Steer hint's "steer … or run next" wording covers both forms.
 * - `grok` — 0.2.99 transcripts can contain multiple user chunks before one
 *   `turn_completed` (active-turn merge; `adapters/cli/grok.ts`).
 * - `dsh-tui` — a mid-turn question lands on the same steer path with a merged
 *   reply (`adapters/cli/dsh-tui.ts`).
 * - `antigravity` — `agy` records the busy Enter and holds it in its queue
 *   until the turn ends (`adapters/cli/types.ts` `supportsTypeAhead` doc).
 * - `doubao` — a busy Enter is only taken into Doubao's own send queue and is
 *   sent when the running work ends (`adapters/cli/doubao.ts`
 *   `awaitDoubaoSubmitReceipt`).
 * - `coco` — parks the submit in its TUI queue and writes the transcript user
 *   event only at dequeue time (`adapters/cli/coco.ts`).
 * - `pi` / `oh-my-pi` — each Lark message keeps its own turn; no
 *   `mergeQueuedInput` (`adapters/cli/pi.ts`).
 *
 * Every other/unknown adapter-write CLI defaults to `queued`: a per-turn queue
 * is the safe generic promise, and a steer channel is the verified exception.
 */
const STEER_DELIVERY_CLI_IDS: ReadonlySet<CliId> = new Set<CliId>([
  'claude-code',
  'seed',
  'relay',
  'genius',
  'codex',
  'codex-app',
  'grok',
  'dsh-tui',
]);

/** Classify one actual completed write. Runner/RPC uses the receipt's exact
 * steer bit; adapter writes use the verified per-CLI busy-input capability. */
export function cliWaitDeliveryKind(
  cliId: string | undefined,
  delivery: TypeAheadDeliveryReceipt,
): Exclude<WaitDispatchState, 'pending'> {
  if (delivery.channel !== 'adapter-write') return delivery.steer ? 'steer' : 'queued';
  if (cliId && STEER_DELIVERY_CLI_IDS.has(cliId as CliId)) return 'steer';
  return 'queued';
}

/** Queue membership alone is pre-write. Both the live queue entry and its actual
 * completed-write receipt are required before a delivered state is projected. */
export function classifyPreviousTurnDispatch(input: {
  targetTurnId?: string;
  queuedTurnIds?: readonly string[] | null;
  delivery?: TypeAheadDeliveryReceipt | null;
  cliId?: string | null;
}): WaitDispatchState {
  const { targetTurnId, queuedTurnIds, delivery, cliId } = input;
  const queued = !!targetTurnId
    && Array.isArray(queuedTurnIds)
    && queuedTurnIds.includes(targetTurnId);
  if (!queued || !delivery) return 'pending';
  return cliWaitDeliveryKind(cliId ?? undefined, delivery);
}
