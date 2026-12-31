import { createHash } from 'node:crypto';
import { PEER_SCAN_BUDGET_MS } from '../core/loopback-peer-budget.js';

/** A marker carried in the native classic hook child's environment by the
 * engine-owned prompt.submit hook. It never authorizes an IPC request. */
export const CLAUDE_NATIVE_WAKE_MARKER = 'BOTMUX_CLAUDE_NATIVE_WAKE';

/** One synchronous IPC request waits this long for the current wake attempt. */
export const NATIVE_WAKE_SYNC_WAIT_MS = 700;
/** A wake that reached its worker may await one ACK for this long. */
export const NATIVE_WAKE_ATTEMPT_WINDOW_MS = 3_000;
/** Worker budget for one hook invocation. Two full worker ACK windows plus two
 * response windows cover a third wake after two maximally slow predecessors.
 * The same absolute deadline goes to the daemon on every retry; each queued run
 * gets the smaller of one ACK window and the budget remaining at actual send. */
export const NATIVE_WAKE_CLAIM_RETRY_MS = 2 * NATIVE_WAKE_ATTEMPT_WINDOW_MS
  + 2 * NATIVE_WAKE_SYNC_WAIT_MS;

// Only an isolated wake without a live turn needs a socket-holder scan.
// Keep the worker budget separate so a fast proof cannot extend queue lifetime.
export const NATIVE_WAKE_PEER_CLAIM_MS = PEER_SCAN_BUDGET_MS + NATIVE_WAKE_CLAIM_RETRY_MS;
export const PROMPT_HOOK_STDIN_MS = 5_000;
/** The external hook timer also includes process startup, stdin and IPC setup. */
export const CLAUDE_PROMPT_HOOK_TIMEOUT_SECONDS = Math.ceil(
  (NATIVE_WAKE_PEER_CLAIM_MS + PROMPT_HOOK_STDIN_MS + 2_000) / 1_000,
);

const PROMPT_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

export function isClaudeNativeWakeHook(input: {
  hook_event_name?: unknown;
  prompt_id?: unknown;
  prompt?: unknown;
  source?: unknown;
}, marker: string | undefined): boolean {
  return !!marker && input.hook_event_name === 'UserPromptSubmit'
    && (input.source === undefined || input.source === 'system')
    && typeof input.prompt_id === 'string' && PROMPT_ID.test(input.prompt_id)
    && typeof input.prompt === 'string' && input.prompt.trimStart().startsWith('<task-notification>')
    && marker === input.prompt_id + ':' + createHash('sha256').update(input.prompt).digest('hex');
}

/**
 * The scoped environment bridge was introduced in the verified 2.1.332 line.
 * Patch releases keep the Mod API contract; a new minor/major still requires a
 * real compatibility check. Missing/changed Mod APIs produce no marker, so the
 * classic hook and worker retain their ordinary fail-closed wake path.
 */
export function supportsClaudeNativeWakeMod(version: string | undefined): boolean {
  const match = /^2\.1\.(0|[1-9]\d*)(?: \(Claude Code\))?$/.exec(version?.trim() ?? '');
  if (!match) return false;
  const patch = Number(match[1]);
  return Number.isSafeInteger(patch) && patch >= 332;
}
