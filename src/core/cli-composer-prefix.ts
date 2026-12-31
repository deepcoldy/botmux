import { CLAUDE_STRIPPED_INVISIBLE_RE } from '../services/claude-transcript.js';

/** Whether a CLI's input box would take `text` as a shell command (`!`) or a
 * native slash command (`/`) once the invisible characters Claude Code strips
 * and leading whitespace are gone. Untrusted chat text matching this must stay
 * inside `<user_message>`, or it could run a command directly in the composer. */
export function startsWithCliComposerPrefix(text: string): boolean {
  return /^\s*[!/]/.test(text.replace(CLAUDE_STRIPPED_INVISIBLE_RE, ''));
}
