/** Per-bot, opt-in collection of human replies in an Oncall thread. */
export interface TraceThreadFollowup {
  enabled: boolean;
  delayHours: number;
  maxMessages: number;
  maxBytes: number;
}

export function parseTraceThreadFollowup(raw: unknown): TraceThreadFollowup {
  const invalid = () => new Error('invalid_trace_thread_followup');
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
export function normalizeTraceThreadFollowup(raw: unknown): TraceThreadFollowup | undefined {
  if (raw === undefined) return;
  try { return parseTraceThreadFollowup(raw); }
  catch { return; }
}
