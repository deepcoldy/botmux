import { createHash } from 'node:crypto';

/** A marker carried in the native classic hook child's environment by the
 * engine-owned prompt.submit hook. It never authorizes an IPC request. */
export const CLAUDE_NATIVE_WAKE_MARKER = 'BOTMUX_CLAUDE_NATIVE_WAKE';
const PROMPT_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

export function isClaudeNativeWakeHook(input: {
  hook_event_name?: unknown;
  prompt_id?: unknown;
  prompt?: unknown;
  source?: unknown;
}, marker: string | undefined): boolean {
  return !!marker && input.hook_event_name === 'UserPromptSubmit'
    && (input.source === undefined || input.source === 'system')
    && typeof input.prompt_id === 'string' && PROMPT_ID.test(input.prompt_id)
    && typeof input.prompt === 'string' && input.prompt.trimStart().startsWith('<task-notification>')
    && marker === input.prompt_id + ':' + createHash('sha256').update(input.prompt).digest('hex');
}

/** The scoped environment bridge has been verified on these native releases. */
export function supportsClaudeNativeWakeMod(version: string | undefined): boolean {
  return /^2\.1\.(332|333|336|337)(?: \(Claude Code\))?$/.test(version?.trim() ?? '');
}
