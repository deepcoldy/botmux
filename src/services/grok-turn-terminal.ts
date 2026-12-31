import type { CodexBridgeEvent } from './codex-transcript.js';

/** Map Grok's native stop reason to the durable terminal contract shared by
 *  legacy ACP updates and unified agent-host turn projections. */
export function grokTerminalOutcome(
  stopReason: unknown,
  cancelTrigger = '',
): Pick<CodexBridgeEvent, 'terminalStatus' | 'terminalErrorCode' | 'terminalErrorSummary'> {
  const raw = typeof stopReason === 'string' ? stopReason.trim().toLowerCase() : '';
  if (raw === 'end_turn') return { terminalStatus: 'completed' };
  if (raw === 'cancelled' || raw === 'canceled') {
    if (cancelTrigger === 'send_now') {
      return { terminalStatus: 'ambiguous', terminalErrorCode: 'grok_turn_cancelled' };
    }
    return {
      terminalStatus: 'failed',
      terminalErrorCode: 'grok_turn_cancelled',
      terminalErrorSummary: 'turn cancelled',
    };
  }
  if (raw === 'error') {
    return {
      terminalStatus: 'failed',
      terminalErrorCode: 'grok_turn_error',
      terminalErrorSummary: 'turn error',
    };
  }
  const normalized = raw.replace(/[^a-z0-9_.-]+/g, '_').slice(0, 80) || 'missing';
  return {
    terminalStatus: 'failed',
    terminalErrorCode: `grok_stop_reason:${normalized}`,
    terminalErrorSummary: `stop reason: ${normalized}`,
  };
}
