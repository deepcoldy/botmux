import type { CodexReasoningEffort } from './codex-reasoning-effort.js';
import { isQoderReasoningEffort, type QoderReasoningEffort } from './qoder-model-catalog.js';

export type ObservedReasoningCli = 'codex' | 'traex' | 'grok' | 'antigravity' | 'atomcode' | 'qodercli' | 'onlyloops';
export type NativeReasoningSource = 'native-settings' | 'native-footer' | 'native-summary' | 'acp-config';
interface NativeReasoningObservationBase {
  nativeSessionId: string;
  source: NativeReasoningSource;
  /** Time of the native ACK/file write or the start of its viewport capture. */
  observedAtMs?: number;
  cliSpawnGeneration?: number;
  /** Only Grok uses this field; the other CLIs retain their model observer. */
  model?: string;
  userSelection?: import('./terminal-effort-choice.js').TerminalEffortChoice;
}

/** Keep each CLI's native vocabulary inside its own observation branch. In
 * particular Qoder-only values must never become Codex launch/persistence data. */
export type NativeReasoningObservation = NativeReasoningObservationBase & (
  | { cliId: 'qodercli'; reasoningEffort: QoderReasoningEffort | null }
  | { cliId: Exclude<ObservedReasoningCli, 'qodercli'>; reasoningEffort: CodexReasoningEffort | null }
);

export function isNativeReasoningEffort(value: unknown): value is CodexReasoningEffort {
  return value === 'low' || value === 'medium' || value === 'high'
    || value === 'xhigh' || value === 'max' || value === 'ultra';
}

/** CLI-aware marker validation; the legacy Codex-only predicate above is unchanged. */
export function isNativeReasoningEffortForCli(
  cliId: ObservedReasoningCli,
  value: unknown,
): value is CodexReasoningEffort | QoderReasoningEffort {
  return cliId === 'qodercli' ? isQoderReasoningEffort(value) : isNativeReasoningEffort(value);
}

export interface AppliedReasoningSelection {
  reasoningEffort: CodexReasoningEffort | null;
  atMs: number;
  nativeSessionId?: string;
  model?: string;
}

/** A native settings ACK is a selection, not proof that an already-running
 * turn changed effort. Never harvest commands or settings quoted in messages. */
export function appliedReasoningSelectionFromRecord(obj: any): AppliedReasoningSelection | undefined {
  if (obj?.type !== 'event_msg' || obj.payload?.type !== 'thread_settings_applied') return;
  const raw = obj.payload.thread_settings;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return;
  const collaboration = raw.collaboration_mode?.settings;
  const own = Object.hasOwn(raw, 'reasoning_effort');
  const nested = collaboration && typeof collaboration === 'object'
    && Object.hasOwn(collaboration, 'reasoning_effort');
  // /fast's partial ACK must not erase the selected effort.
  if (!own && !nested && !(typeof raw.model === 'string' && raw.model.trim())) return;
  const value = own ? raw.reasoning_effort : nested ? collaboration.reasoning_effort : null;
  if (value !== null && value !== 'default' && !isNativeReasoningEffort(value)) return;
  const atMs = typeof obj.timestamp === 'string' ? Date.parse(obj.timestamp) : NaN;
  if (!Number.isFinite(atMs) || atMs <= 0) return;
  const nativeSessionId = obj.payload.thread_id;
  if (nativeSessionId !== undefined && (typeof nativeSessionId !== 'string' || !nativeSessionId)) return;
  return { reasoningEffort: isNativeReasoningEffort(value) ? value : null, atMs,
    ...(typeof raw.model === 'string' && raw.model.trim() ? { model: raw.model.trim() } : {}),
    ...(nativeSessionId ? { nativeSessionId } : {}) };
}
