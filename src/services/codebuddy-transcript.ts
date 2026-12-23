import type { CodexBridgeEvent } from './codex-transcript.js';
import { scanJsonlFromOffset } from './jsonl-cursor.js';

/** CodeBuddy Code session records (2.188.0) the bridge reads. The file is
 *  append-only JSONL under `<data>/projects/<project key>/<session id>.jsonl`;
 *  everything not listed (reasoning, function_call(_result), summaries, file
 *  snapshots, …) is ignored. */
interface CodebuddyRecord {
  type?: string;
  role?: string;
  status?: string;
  timestamp?: number;
  sessionId?: string;
  /** `turn-metrics` written for a background task, not for a user turn. */
  source?: string;
  content?: unknown;
  providerData?: { error?: { message?: unknown } };
}

export interface CodebuddyTranscriptState {
  /** Text of the latest assistant message since the last user message. */
  lastAssistantText?: string;
}

const INTERRUPTED_MESSAGE = 'Interrupted by user';
const ERROR_SUMMARY_MAX = 200;

function contentText(content: unknown, partType: 'input_text' | 'output_text'): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((part): part is { type: string; text: string } =>
      !!part && typeof part === 'object'
      && ((part as { type?: unknown }).type === partType || (part as { type?: unknown }).type === 'text')
      && typeof (part as { text?: unknown }).text === 'string')
    .map(part => part.text)
    .join('');
}

/**
 * One turn in the transcript:
 *
 *   message{role:user} → reasoning / function_call / function_call_result /
 *   message{role:assistant,status:completed} … → turn-metrics
 *
 * The answer is the LAST assistant message before `turn-metrics` (earlier ones
 * are "let me look at X" lines between tool calls). A turn that is interrupted
 * or ends on an error writes no `turn-metrics`; it ends with an assistant
 * message `status:"incomplete"` carrying `providerData.error` instead.
 * `turn-metrics` is only written while `showTurnDuration` is on, which the
 * adapter forces per process.
 */
export function drainCodebuddyTranscript(path: string, offset: number, previous?: CodebuddyTranscriptState) {
  const state: CodebuddyTranscriptState = { ...previous };
  const events: CodexBridgeEvent[] = [];
  const cursor = scanJsonlFromOffset(path, offset, {
    onLine(line, lineStart) {
      let record: CodebuddyRecord | undefined;
      try { record = JSON.parse(line) ?? undefined; } catch { return; }
      if (!record || typeof record !== 'object') return;
      const base = {
        uuid: `${path}:${lineStart}`,
        timestampMs: typeof record.timestamp === 'number' && Number.isFinite(record.timestamp) ? record.timestamp : Date.now(),
        ...(typeof record.sessionId === 'string' ? { sourceSessionId: record.sessionId } : {}),
      };
      if (record.type === 'message' && record.role === 'user') {
        const text = contentText(record.content, 'input_text');
        if (!text.trim()) return;
        delete state.lastAssistantText;
        events.push({ ...base, kind: 'user', text });
        return;
      }
      if (record.type === 'message' && record.role === 'assistant') {
        const error = record.providerData?.error;
        if (record.status === 'incomplete' && error) {
          delete state.lastAssistantText;
          const message = typeof error.message === 'string' ? error.message : '';
          if (message === INTERRUPTED_MESSAGE) {
            events.push({ ...base, kind: 'turn_aborted', text: '' });
          } else {
            events.push({
              ...base,
              kind: 'assistant_final',
              text: '',
              terminalStatus: 'failed',
              terminalErrorCode: 'codebuddy_turn_failed',
              ...(message ? { terminalErrorSummary: message.slice(0, ERROR_SUMMARY_MAX) } : {}),
            });
          }
          return;
        }
        const text = contentText(record.content, 'output_text');
        if (text.trim()) state.lastAssistantText = text;
        return;
      }
      if (record.type === 'turn-metrics' && record.source !== 'background-task') {
        events.push({ ...base, kind: 'assistant_final', text: state.lastAssistantText ?? '' });
        delete state.lastAssistantText;
      }
    },
  });
  return { ...(cursor ?? { newOffset: offset, pendingTail: '' }), state, events };
}
