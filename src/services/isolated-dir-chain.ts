import { lstatSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { botHomePath } from '../adapters/cli/read-isolation.js';
import { assistantUserHome, isValidAssistantOpenId } from '../core/assistant-mode.js';

/**
 * Verify that none of the untrusted (agent-writable) path components exist as a
 * symlink or non-directory. Missing (`ENOENT`) segments are allowed because a
 * session may be closed before creating its leaf directory; any existing
 * symlink or non-directory fails closed.
 *
 * Shared by local-resume surfaces (`qoderLocalResumeConfigDirForSession`,
 * `atomcodeLocalResumeHomeForSession`) and the `/adopt` resume-import preflight
 * (`isIsolatedResumeImportTargetUnavailable`) so both AtomCode and Qoder apply
 * the same no-follow chain gate as the worker's `secureAtomcodeHome` /
 * `secureQoderHome` before accepting an isolated target.
 */
export function isSafeUntrustedDirChain(paths: readonly string[]): boolean {
  for (const p of paths) {
    try {
      const st = lstatSync(p);
      if (st.isSymbolicLink() || !st.isDirectory()) return false;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') continue;
      return false;
    }
  }
  return true;
}

/**
 * Build the ordered list of untrusted directory segments leading to an isolated
 * CLI home (`<BOT_HOME> → <cli>` or `<BOT_HOME> → users → users/<owner> → <cli>`)
 * for no-follow chain validation via {@link isSafeUntrustedDirChain}.
 */
export function buildUntrustedChainForIsolatedDir(
  resolvedIsolated: string,
  larkAppId: string | undefined,
  assistantOwnerOpenId: string | undefined,
  sessionDataDir: string | undefined,
): string[] {
  if (larkAppId && sessionDataDir?.trim()) {
    try {
      const botHome = botHomePath(dirname(resolve(sessionDataDir)), larkAppId);
      if (assistantOwnerOpenId && isValidAssistantOpenId(assistantOwnerOpenId)) {
        const usersDir = join(botHome, 'users');
        const userHome = assistantUserHome(botHome, assistantOwnerOpenId);
        return [botHome, usersDir, userHome, resolvedIsolated];
      }
      return [botHome, resolvedIsolated];
    } catch {
      // Fall back to direct parent + leaf check below.
    }
  }
  return [dirname(resolvedIsolated), resolvedIsolated];
}
