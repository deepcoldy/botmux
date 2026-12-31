import type { GuestToolCall } from './tool-policy.js';
import { shellCall } from './tool-policy.js';

/** What the owner is shown before approving a call. */
export interface GuestToolView {
  /** `command` is exactly what would run; `content` may be cut for display. */
  kind: 'command' | 'content';
  tool: string;
  text: string;
  /** Characters left out of `text`. */
  omitted: number;
  /** Directory the call runs in. */
  cwd?: string;
}

/** A command the owner cannot read in full must not be approved. */
export const MAX_COMMAND_VIEW = 6_000;
const MAX_CONTENT_VIEW = 2_500;

/** Characters that could make text look different from what it is. */
const DECEPTIVE = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u00ad\u061c\u115f\u1160\u17b4\u17b5\u180e\u200b-\u200f\u2028-\u202e\u2060-\u2069\u206a-\u206f\u3164\ufe00-\ufe0f\ufeff\uffa0\ufff9-\ufffb]|[\u{e0000}-\u{e0fff}]/gu;

export function visibleText(text: string): string {
  return text.replace(DECEPTIVE, char => `⟨U+${char.codePointAt(0)!.toString(16).toUpperCase().padStart(4, '0')}⟩`);
}

export function guestToolView(call: GuestToolCall): GuestToolView {
  const command = shellCall(call.input)?.source;
  if (command !== undefined && !isPatch(command)) {
    const text = visibleText(command);
    return { kind: 'command', tool: call.name, text: text.slice(0, MAX_COMMAND_VIEW), omitted: Math.max(0, text.length - MAX_COMMAND_VIEW) };
  }
  const text = visibleText(describeInput(call.input));
  return { kind: 'content', tool: call.name, text: text.slice(0, MAX_CONTENT_VIEW), omitted: Math.max(0, text.length - MAX_CONTENT_VIEW) };
}

function isPatch(text: string): boolean {
  return text.startsWith('*** Begin Patch');
}

/** `key: value` lines; long values are easier to judge unescaped than as JSON. */
function describeInput(input: Record<string, unknown>): string {
  const entries = Object.entries(input).filter(([, value]) => value !== undefined && value !== null && value !== '');
  if (entries.length === 1 && typeof entries[0]![1] === 'string') return entries[0]![1];
  return entries.map(([key, value]) => {
    const text = typeof value === 'string' ? value : JSON.stringify(value, null, 1) ?? String(value);
    return text.includes('\n') ? `${key}:\n${text}` : `${key}: ${text}`;
  }).join('\n');
}
