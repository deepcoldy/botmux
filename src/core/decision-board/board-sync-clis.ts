/**
 * Pure, browser-safe registry of Agent CLIs that support `steward.boardSyncHook`.
 *
 * A CLI belongs here only when it natively supports BOTH:
 *   1. a post-shell-command hook (`PostToolUse` / `postToolUse`) with the executed command, and
 *   2. a blocking/continuing end-of-turn `Stop` hook that can request one bounded follow-up.
 *
 * Keep this module free of Node.js imports so Dashboard web bundles and backend
 * hook installers share a single source of truth.
 */
export const BOARD_SYNC_HOOK_CLI_IDS = [
  'antigravity',
  'claude-code',
  'seed',
  'relay',
  'codex',
  'codex-app',
  'cursor',
  'grok',
] as const;

export type BoardSyncHookCliId = typeof BOARD_SYNC_HOOK_CLI_IDS[number];

export type BoardSyncHookProtocol = 'antigravity' | 'claude' | 'codex' | 'cursor' | 'grok';

const BOARD_SYNC_HOOK_CLI_SET: ReadonlySet<string> = new Set(BOARD_SYNC_HOOK_CLI_IDS);

export function supportsBoardSyncHookCli(cliId: string | undefined): cliId is BoardSyncHookCliId {
  return typeof cliId === 'string' && BOARD_SYNC_HOOK_CLI_SET.has(cliId.toLowerCase());
}

export function boardSyncHookProtocolFor(cliId: string | undefined): BoardSyncHookProtocol | undefined {
  if (typeof cliId !== 'string') return undefined;
  switch (cliId.toLowerCase()) {
    case 'antigravity': return 'antigravity';
    case 'claude-code':
    case 'seed':
    case 'relay': return 'claude';
    case 'codex':
    case 'codex-app': return 'codex';
    case 'cursor': return 'cursor';
    case 'grok': return 'grok';
    default: return undefined;
  }
}
