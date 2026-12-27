/** Shared by the Dashboard, bot registry, and final reply renderer. */
export const mermaidLimits = {
  replyCardMermaidMaxDiagrams: { min: 1, max: 32, initial: 4 },
  replyCardMermaidTimeoutSeconds: { min: 1, max: 60, initial: 10 },
  replyCardMermaidCacheHours: { min: 0, max: 720, initial: 168 },
  replyCardMermaidMaxWidth: { min: 278, max: 580, initial: 360 },
} as const;
export type MermaidLimit = keyof typeof mermaidLimits;
export const mermaidLimitKeys = Object.keys(mermaidLimits) as MermaidLimit[];
export type MermaidSettings = Record<MermaidLimit, number> & { replyCardMermaid: boolean };
export type MermaidInput = Partial<Record<keyof MermaidSettings, unknown>>;

export function validMermaidLimit(key: MermaidLimit, value: unknown): value is number {
  if (key === 'replyCardMermaidMaxWidth' && value === 0) return true;
  const { min, max } = mermaidLimits[key];
  return typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max;
}

/** Settings read from disk use defaults for missing or invalid fields. */
export function mermaidSettings(input: MermaidInput = {}): MermaidSettings {
  const number = (key: MermaidLimit) => {
    const value = input[key];
    return validMermaidLimit(key, value) ? value : mermaidLimits[key].initial;
  };
  return {
    replyCardMermaid: input.replyCardMermaid === true,
    replyCardMermaidMaxDiagrams: number('replyCardMermaidMaxDiagrams'),
    replyCardMermaidTimeoutSeconds: number('replyCardMermaidTimeoutSeconds'),
    replyCardMermaidCacheHours: number('replyCardMermaidCacheHours'),
    replyCardMermaidMaxWidth: number('replyCardMermaidMaxWidth'),
  };
}

/** Reject an invalid edit as a whole. Never copy unrelated request properties. */
export function mermaidPatch(input: MermaidInput): Partial<MermaidSettings> | null {
  const patch: Partial<MermaidSettings> = {};
  if (input.replyCardMermaid !== undefined) {
    if (typeof input.replyCardMermaid !== 'boolean') return null;
    patch.replyCardMermaid = input.replyCardMermaid;
  }
  for (const key of mermaidLimitKeys) {
    const value = input[key];
    if (value === undefined) continue;
    if (!validMermaidLimit(key, value)) return null;
    patch[key] = value;
  }
  return patch;
}
