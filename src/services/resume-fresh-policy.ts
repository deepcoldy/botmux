import { createCliAdapterSync, resolveEffectiveCliId } from '../adapters/cli/registry.js';
import { resolveTraexResumeSessionId } from './traex-transcript.js';

/**
 * The session fields that decide whether a resume lands on the same CLI-native
 * conversation. `dshRuntime` is the LIVE bot toggle: a `dsh` session carries no
 * runtime in its persisted row, yet the worker spawns the `dsh-tui` adapter
 * when the bot has `dshRuntime:'tui'` — the display layer must resolve the same
 * effective adapter or it describes a different CLI than the one that runs
 * (dsh-tui can only resume a precise native id, which it never records).
 */
export interface ResumeFreshSession {
  cliId?: string;
  cliSessionId?: string;
  sessionId?: string;
  workingDir?: string;
  dshRuntime?: 'official' | 'tui';
  /**
   * The effective environment the next CLI spawn (and the worker's tier-1
   * resume probe) runs with — the session-composed bot env overlay. Adapters
   * whose native session store moves with an env var (Kimi `KIMI_CODE_HOME`,
   * OpenCode `XDG_DATA_HOME`, …) must probe with it; otherwise the daemon-side
   * receipt looks in the daemon process's default home and can report a fresh
   * start while the worker resumes the custom-location session.
   */
  env?: NodeJS.ProcessEnv;
}

/**
 * True when resuming this session will start a FRESH CLI instead of restoring
 * its history: the adapter can only resume a precise `cliSessionId` (no
 * `--continue` / "latest" fallback — those risk loading a SIBLING botmux
 * session's conversation) and no id was persisted.
 *
 * Upper layers use this to distinguish "logical route reactivated" from "CLI
 * history restored" in user-facing copy (closed-session card, resume receipt),
 * so users are never told history is back when the next spawn is actually a
 * blank session. The worker independently demotes resume→fresh (with its
 * existing fresh-demotion report) via the same adapter capability flag, or, for
 * an adapter that finds its own session (`resumeFindsOwnSession`), via the same
 * `checkResumeTargetExists` probe consulted here.
 */
export function resumeStartsFresh(session: ResumeFreshSession): boolean {
  if (!session.cliId || session.cliSessionId) return false;
  try {
    const cliId = resolveEffectiveCliId(session.cliId, session.dshRuntime);
    const adapter = createCliAdapterSync(cliId);
    if (adapter.resumeRequiresCliSessionId === true) {
      return !(cliId === 'traex' && resolveTraexResumeSessionId(session.sessionId, session.cliSessionId));
    }
    // The adapter finds its own session (Kimi): the same probe the
    // worker runs before resuming decides, so the copy matches the launch.
    // Forward the composed effective env so a bot-configured session-home
    // relocation (e.g. KIMI_CODE_HOME) is visible to the daemon-side receipt.
    if (adapter.resumeFindsOwnSession === true && session.sessionId) {
      return adapter.checkResumeTargetExists?.({
        sessionId: session.sessionId,
        workingDir: session.workingDir,
        env: session.env,
      }) === false;
    }
    return false;
  } catch {
    return false;
  }
}
