import { composerTextKey } from './composer-text-key.js';

/**
 * Character rewrites observed in Codex-family native rename input. Keep this
 * deliberately narrow: it is evidence about botmux's own command, not a general
 * Unicode confusable matcher that could equate a person's edited draft with it.
 */
function canonicalNativeRenameInput(text: string): string {
  return text.replaceAll('、', '/');
}

/**
 * Historical receipts still have to name the requested title. Normalize only
 * the known input rewrites and whitespace runs. In particular, a prefix is not
 * a match: without a live append baseline, accepting truncation could mistake
 * an older, shorter title for this rename.
 */
export function nativeSessionRenameTitleMatches(recorded: string, wanted: string): boolean {
  const normalize = (text: string): string => canonicalNativeRenameInput(text)
    .replaceAll('＠', '@').replace(/\s+/gu, ' ').trim();
  const actual = normalize(recorded);
  return actual.length > 0 && actual === normalize(wanted);
}

/**
 * A composer wraps text and can lose the terminal-unreadable sequence handled
 * by composerTextKey. Apply only the known `、` rewrite on top. A literal `@`
 * and a full-width `＠` are NOT equivalent here: TRAE deliberately receives the
 * latter to avoid opening a file picker, so a person's edit back to `@` must
 * stay blocked rather than receive the recovery Enter.
 */
export function nativeSessionRenameCommandMatches(draft: string, command: string): boolean {
  return canonicalNativeRenameInput(composerTextKey(draft))
    === canonicalNativeRenameInput(composerTextKey(command));
}
