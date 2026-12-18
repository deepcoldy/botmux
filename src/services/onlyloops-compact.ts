import { isCompactCommandContent } from '../core/passthrough-commands.js';

/**
 * Translate a narrow `/compact [focus]` invocation into a FreeHand-style proactive
 * context-management reminder so the model manages its own editable `transcript.json`
 * directly rather than applying opaque black-box compaction.
 */
export function rewriteOnlyLoopsCompactPrompt(content: string): string {
  if (!isCompactCommandContent(content)) return content;
  const trimmed = content.trim();
  const focus = trimmed.slice('/compact'.length).trim();
  const focusLine = focus
    ? ` Preserve details relevant to this focus: ${focus}`
    : '';
  return [
    '[context-management] The user requested `/compact`.',
    'Inspect your editable transcript.json and batch-fold spent tool outputs, verbose logs, and completed intermediate turns in place to free context budget while preserving prompt cache.',
    'Keep every function_call / function_call_output pair intact and retain active decisions, file paths, and open work.' + focusLine,
    'After editing transcript.json, reply concisely with what you folded and the before/after transcript size.',
  ].join('\n');
}
