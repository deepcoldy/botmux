import { safeScrubAndTruncate } from './scrub.js';
import type { SafeTextPreview } from './types.js';

function stringifyValue(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) {
    return value.map(stringifyValue).filter(Boolean).join('\n');
  }
  if (typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    if (typeof obj.text === 'string') return obj.text;
    if (typeof obj.content === 'string') return obj.content;
    try {
      return JSON.stringify(value);
    } catch {
      return String(value);
    }
  }
  return String(value);
}

function commandFromInput(input: unknown): string | undefined {
  if (typeof input === 'string') {
    // A plain shell command is not JSON and fails to parse — keep it verbatim.
    // A JSON-encoded payload is parsed and projected through the command-key
    // whitelist below. If it parses but carries no command key (e.g.
    // write_stdin's { session_id, chars } keystroke payload), return undefined
    // instead of stringifying the whole object: arbitrary fields such as
    // `chars` can contain typed secrets that no content scrubber can recognize.
    try {
      return commandFromInput(JSON.parse(input));
    } catch {
      return input;
    }
  }
  if (!input || typeof input !== 'object') return undefined;
  const obj = input as Record<string, unknown>;
  for (const key of ['command', 'cmd', 'script']) {
    if (typeof obj[key] === 'string') return obj[key] as string;
  }
  return undefined;
}

export function safeTextPreview(value: unknown, max: number): SafeTextPreview | undefined {
  const raw = stringifyValue(value)?.replace(/\r\n?/g, '\n').replace(/\p{C}/gu, ch => ch === '\n' || ch === '\t' ? ch : '').trim();
  if (!raw) return undefined;
  return safeScrubAndTruncate(raw, max);
}

export function safeCommandPreview(input: unknown): SafeTextPreview | undefined {
  return safeTextPreview(commandFromInput(input), 800);
}

export function safeOutputPreview(output: unknown): SafeTextPreview | undefined {
  return safeTextPreview(output, 2000);
}
