export const STREAMING_CARD_BUTTON_IDS = [
  'output',
  'terminal',
  'writeLink',
  'compact',
  'stop',
  'close',
  'substitute',
] as const;

export type StreamingCardButtonId = typeof STREAMING_CARD_BUTTON_IDS[number];

/** Default on, including older configs and malformed hand-edited values. */
export function resolveStreamingCardFoldedLayout(config: { streamingCardFoldedLayout?: unknown }): boolean {
  return config.streamingCardFoldedLayout !== false;
}

const BUTTON_ID_BY_LOWER = new Map<string, StreamingCardButtonId>(
  STREAMING_CARD_BUTTON_IDS.map(id => [id.toLowerCase(), id]),
);

export function isStreamingCardButtonId(value: unknown): value is StreamingCardButtonId {
  return typeof value === 'string' && BUTTON_ID_BY_LOWER.has(value.trim().toLowerCase());
}

/** Keep only known button ids, preserving the canonical order and removing duplicates. */
export function normalizeHiddenStreamingCardButtons(value: unknown): StreamingCardButtonId[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const selected = new Set<StreamingCardButtonId>();
  for (const item of value) {
    if (typeof item !== 'string') continue;
    const id = BUTTON_ID_BY_LOWER.get(item.trim().toLowerCase());
    if (id) selected.add(id);
  }
  const normalized = STREAMING_CARD_BUTTON_IDS.filter(id => selected.has(id));
  return normalized.length > 0 ? [...normalized] : undefined;
}

export function resolveHiddenStreamingCardButtons(
  config: { hiddenStreamingCardButtons?: unknown },
): StreamingCardButtonId[] {
  return normalizeHiddenStreamingCardButtons(config.hiddenStreamingCardButtons) ?? [];
}

/** `/botconfig set hiddenStreamingCardButtons output,terminal,...` parser. */
export function parseHiddenStreamingCardButtonsInput(raw: string): StreamingCardButtonId[] {
  const tokens = raw.split(/[\s,，]+/).filter(Boolean);
  if (tokens.some(token => !isStreamingCardButtonId(token))) return [];
  return normalizeHiddenStreamingCardButtons(tokens) ?? [];
}

/** Bot-configured status-card button that types one fixed CLI slash command
 *  into the live session (bots.json `streamingCardCommandButtons`). */
export interface StreamingCardCommandButton {
  label: string;
  command: string;
}

export const MAX_STREAMING_CARD_COMMAND_BUTTONS = 4;
const COMMAND_BUTTON_LABEL_MAX = 24;
const COMMAND_BUTTON_COMMAND_MAX = 200;
/** One slash command, optional single-line arguments. Never multi-line: the
 *  command is typed into the TUI as-is and a newline would submit early. */
const COMMAND_BUTTON_SHAPE = /^\/[a-z0-9][a-z0-9:_-]*(?: [^\r\n\u2028\u2029]*)?$/;
const CONTROL_CHARS = /[\u0000-\u001f\u007f\u2028\u2029]/;

function commandButtonEntry(item: unknown): StreamingCardCommandButton | 'label' | 'command' {
  const rawLabel = item && typeof item === 'object' ? (item as { label?: unknown }).label : undefined;
  const rawCommand = item && typeof item === 'object' ? (item as { command?: unknown }).command : undefined;
  const label = typeof rawLabel === 'string' ? rawLabel.trim() : '';
  const command = typeof rawCommand === 'string' ? rawCommand.trim() : '';
  if (!label || [...label].length > COMMAND_BUTTON_LABEL_MAX || CONTROL_CHARS.test(label)) return 'label';
  if (command.length > COMMAND_BUTTON_COMMAND_MAX || !COMMAND_BUTTON_SHAPE.test(command) || CONTROL_CHARS.test(command)) return 'command';
  return { label, command };
}

/** bots.json door: keep well-formed entries in config order, at most four. */
export function normalizeStreamingCardCommandButtons(value: unknown): StreamingCardCommandButton[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const buttons: StreamingCardCommandButton[] = [];
  for (const item of value) {
    const entry = commandButtonEntry(item);
    if (typeof entry === 'string') continue;
    buttons.push(entry);
    if (buttons.length >= MAX_STREAMING_CARD_COMMAND_BUTTONS) break;
  }
  return buttons.length > 0 ? buttons : undefined;
}

/** `/botconfig` door: the same entry rules, but a bad entry is an error rather
 *  than silently dropped, so the operator sees what was refused. */
export function parseStreamingCardCommandButtonsConfig(
  value: unknown,
): { ok: true; value: StreamingCardCommandButton[] } | { ok: false; reason: string } {
  if (!Array.isArray(value) || value.length === 0) return { ok: false, reason: 'expected a non-empty array of {label, command}' };
  if (value.length > MAX_STREAMING_CARD_COMMAND_BUTTONS) {
    return { ok: false, reason: `at most ${MAX_STREAMING_CARD_COMMAND_BUTTONS} buttons` };
  }
  const buttons: StreamingCardCommandButton[] = [];
  for (const [index, item] of value.entries()) {
    const entry = commandButtonEntry(item);
    if (entry === 'label') return { ok: false, reason: `#${index + 1}: label must be 1-${COMMAND_BUTTON_LABEL_MAX} characters on one line` };
    if (entry === 'command') return { ok: false, reason: `#${index + 1}: command must be one slash command on one line, at most ${COMMAND_BUTTON_COMMAND_MAX} characters` };
    buttons.push(entry);
  }
  return { ok: true, value: buttons };
}

/** Model the Advisor button passes to `/advisor` when the bot names none. */
export const CLAUDE_ADVISOR_BUTTON_DEFAULT_MODEL = 'opus';
/** One model alias or id, e.g. `fable`, `opus`, `claude-opus-5-5`, `opus[1m]`. */
const ADVISOR_MODEL_SHAPE = /^[A-Za-z0-9][A-Za-z0-9._:-]*(?:\[[A-Za-z0-9]+\])?$/;
const ADVISOR_MODEL_MAX = 64;

export function normalizeClaudeAdvisorButtonModel(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const model = value.trim();
  return model.length <= ADVISOR_MODEL_MAX && ADVISOR_MODEL_SHAPE.test(model) ? model : undefined;
}

const ADVISOR_ALIASES = new Set(['fable', 'opus', 'sonnet', 'haiku']);

/** The Advisor button (bots.json `claudeAdvisorButton`, default off): types
 *  `/advisor <claudeAdvisorButtonModel>`. Undefined when the switch is off. */
export function claudeAdvisorCommandButton(
  config: { claudeAdvisorButton?: unknown; claudeAdvisorButtonModel?: unknown },
): StreamingCardCommandButton | undefined {
  if (config.claudeAdvisorButton !== true) return undefined;
  const model = normalizeClaudeAdvisorButtonModel(config.claudeAdvisorButtonModel) ?? CLAUDE_ADVISOR_BUTTON_DEFAULT_MODEL;
  const shown = ADVISOR_ALIASES.has(model.toLowerCase()) ? model[0]!.toUpperCase() + model.slice(1).toLowerCase() : model;
  // Same label limit as a configured button; a long model id is cut short.
  const label = [...`🧠 Advisor · ${shown}`];
  return {
    label: label.length > COMMAND_BUTTON_LABEL_MAX ? `${label.slice(0, COMMAND_BUTTON_LABEL_MAX - 1).join('')}…` : label.join(''),
    command: `/advisor ${model}`,
  };
}

/** Every command button the bot offers: its configured list, then the Advisor
 *  button when switched on (outside the four-button cap). Positions are stable
 *  for the configured ones; the card's fingerprint check covers any change. */
export function resolveStreamingCardCommandButtons(
  config: { streamingCardCommandButtons?: unknown; claudeAdvisorButton?: unknown; claudeAdvisorButtonModel?: unknown },
): StreamingCardCommandButton[] {
  const advisor = claudeAdvisorCommandButton(config);
  const configured = normalizeStreamingCardCommandButtons(config.streamingCardCommandButtons) ?? [];
  return advisor ? [...configured, advisor] : configured;
}

/** Fingerprint carried on the card instead of the command itself. The click
 *  handler re-reads the command from live config by position and refuses when
 *  the fingerprint no longer matches, so an old card can never run a command
 *  the bot stopped offering there. FNV-1a: this module also ships to the
 *  dashboard bundle, so no node:crypto. */
export function streamingCardCommandDigest(button: StreamingCardCommandButton): string {
  const text = `${button.label}\n${button.command}`;
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, '0');
}
