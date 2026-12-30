/** `true`: every new message waits for the running turn. `'others'`: only a
 * message from someone other than the running turn's sender waits; the sender's
 * own follow-ups keep the ordinary busy-input behavior. */
export type GroupSerialInput = boolean | 'others';

/** API/UI projection for an optional per-group mode. */
export function groupSerialInputOrOff(value: GroupSerialInput | null | undefined): GroupSerialInput {
  return value ?? false;
}

const isMode = (value: unknown): value is GroupSerialInput => typeof value === 'boolean' || value === 'others';

/** Only explicit modes on valid group IDs can enable serial input. */
export function normalizeGroupSerialInput(raw: unknown): Record<string, GroupSerialInput> {
  const groups: Record<string, GroupSerialInput> = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return groups;
  for (const [chatId, enabled] of Object.entries(raw)) {
    if (/^oc_[a-zA-Z0-9_-]+$/.test(chatId) && isMode(enabled)) groups[chatId] = enabled;
  }
  return groups;
}

export function parseGroupSerialInput(raw: unknown): GroupSerialInput {
  const enabled = raw && typeof raw === 'object' && !Array.isArray(raw)
    ? (raw as { enabled?: unknown }).enabled : undefined;
  if (!isMode(enabled)) throw new Error('enabled_must_be_boolean_or_others');
  return enabled;
}
