import type { CliId } from '../adapters/cli/types.js';
import type { WaitDispatchState } from './session-wait-state.js';

/**
 * Pure presentation projection for the `previous_turn` wait.
 *
 * The daemon already records every worker-reported `type_ahead_queued` turn in
 * `ds.typeAheadPromptTurnIds` (see `type-ahead-prompt-queue.ts`). Membership is
 * the exact boundary between "still in Botmux's dispatch buffer" and "the prompt
 * has crossed into the CLI delivery path". This module only classifies the
 * latter by the CLI's verified busy-turn input shape; it never touches
 * admission, scheduling, writes or retries.
 *
 * Classification basis (repo-verified adapter/design notes):
 *
 * - `codex` — Codex 0.134+ delivers a busy follow-up as an active-turn steer
 *   (`pending_steers` → `steer_input`, may merge into one final); both the
 *   transcript-bridge PTY path and the JSON-RPC engine implement it
 *   (`docs/design/2026-05-28-codex-type-ahead-steer-design.md`,
 *   `adapters/cli/types.ts` `supportsTypeAhead` doc, `codex-rpc-engine.ts`).
 * - `codex-app` — the Codex App runner has an explicit ordered turn/steer
 *   contract (`codexAppSteerable`, `codex-app-runner.ts` `tryAdmitSteer`).
 * - `traex` — Codex-family hybrid RPC input mode steers via JSON-RPC
 *   `turn/start` + `steerTurn` (`services/codex-rpc-input-policy.ts`
 *   `RPC_CAPABLE_CLIS`, `worker.ts` RPC write branch). Plain PTY mode instead
 *   shows "Queued for next turn" / "Send after tool call" and drains at turn
 *   end (`adapters/cli/traex-footer.ts`).
 * - `claude-code` / `seed` / `relay` / `genius` — the Claude Code family
 *   (seed/relay share `createClaudeFamilyAdapter`; genius is a Claude-lineage
 *   fork with the same TUI/JSONL layout). Their busy input is accepted into
 *   the CLI's native input pipeline immediately and ordered as a follow-up
 *   turn; the Steer hint's "steer … or run next" wording covers that shape.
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
 * Every other/unknown CLI defaults to `queued`: a per-turn queue is the safe
 * generic promise, and a steer channel is the special verified capability.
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

/**
 * Delivery class for a turn the worker has already reported as queued into the
 * CLI. `rpcInput` is the session-frozen effective RPC preference
 * (`ds.initConfig?.codexRpcInput === true`); it only changes traex's class.
 */
export function cliWaitDeliveryKind(
  cliId: string | undefined,
  opts: { rpcInput?: boolean } = {},
): Exclude<WaitDispatchState, 'pending'> {
  if (cliId === 'traex') return opts.rpcInput === true ? 'steer' : 'queued';
  if (cliId && STEER_DELIVERY_CLI_IDS.has(cliId as CliId)) return 'steer';
  return 'queued';
}

/**
 * Classify the precise previous_turn dispatch state for the card-bound target
 * turn. Membership in `queuedTurnIds` is the worker's `type_ahead_queued`
 * evidence (`ds.typeAheadPromptTurnIds`).
 */
export function classifyPreviousTurnDispatch(input: {
  targetTurnId?: string;
  queuedTurnIds?: readonly string[] | null;
  cliId?: string | null;
  rpcInput?: boolean;
}): WaitDispatchState {
  const { targetTurnId, queuedTurnIds, cliId, rpcInput } = input;
  const delivered = !!targetTurnId
    && Array.isArray(queuedTurnIds)
    && queuedTurnIds.includes(targetTurnId);
  if (!delivered) return 'pending';
  return cliWaitDeliveryKind(cliId ?? undefined, { rpcInput });
}
