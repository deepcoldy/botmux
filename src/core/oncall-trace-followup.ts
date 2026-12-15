/** Per-bot, opt-in collection of human replies in an Oncall thread or a flat group chat. */
export interface TraceFollowupSettings {
  enabled: boolean;
  delayHours: number;
  maxMessages: number;
  maxBytes: number;
}

export function parseTraceFollowup(raw: unknown, scope: 'thread' | 'chat' = 'thread'): TraceFollowupSettings {
  const invalid = () => new Error(`invalid_trace_${scope}_followup`);
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw invalid();
  const value = raw as Record<string, unknown>;
  if (typeof value.enabled !== 'boolean' ||
    Object.keys(value).some(key => !['enabled', 'delayHours', 'maxMessages', 'maxBytes'].includes(key))) throw invalid();
  function integer(key: string, fallback: number, min: number, max: number): number {
    const n = value[key] === undefined ? fallback : value[key];
    if (typeof n !== 'number' || !Number.isSafeInteger(n) || n < min || n > max) throw invalid();
    return n;
  }
  return {
    enabled: value.enabled,
    delayHours: integer('delayHours', 24, 1, 72),
    maxMessages: integer('maxMessages', 50, 1, 200),
    maxBytes: integer('maxBytes', 128 * 1024, 1024, 1024 * 1024),
  };
}

/** Missing or malformed hand-edited preferences never authorize a read. */
export function normalizeTraceFollowup(raw: unknown): TraceFollowupSettings | undefined {
  if (raw === undefined) return;
  try { return parseTraceFollowup(raw); }
  catch { return; }
}
