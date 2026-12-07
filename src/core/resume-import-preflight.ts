import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { botHomePath } from '../adapters/cli/read-isolation.js';
import type { ResumableSession } from '../adapters/cli/types.js';
import { config } from '../config.js';
import { atomcodeResumeTargetExists } from '../services/atomcode-sessions.js';
import { isolatedAtomcodeHomeForSession } from '../services/atomcode-launch-home.js';
import {
  buildUntrustedChainForIsolatedDir,
  isSafeUntrustedDirChain,
} from '../services/isolated-dir-chain.js';
import { qoderResumeTargetExists } from '../services/qoder-sessions.js';
import { isolatedQoderHomeForSession } from '../services/qoder-launch-home.js';
import {
  assistantUserHome,
  assistantWorkDir,
  resolveNextForkLaunchFacts,
} from './assistant-mode.js';
import type { DaemonSession } from './types.js';

/**
 * Whether a `/adopt` resume-import target cannot be verified inside the
 * session's read-isolated CLI home (AtomCode `<BOT_HOME>/atomcode` or Qoder CLI
 * `<BOT_HOME>/qoder`, or their `assistantMode` owner-scoped equivalents).
 * Returns `true` when the session redirects CLI data AND the target is not
 * conclusively resumable inside that isolated root (absent, mismatched cwd, or
 * inconclusive I/O / symlink — fail closed so durable state is never mutated).
 *
 * This lives outside command-handler so the final prepared-fork boundary can
 * rebuild the same check from durable import state after a daemon restart.
 */
export function isIsolatedResumeImportTargetUnavailable(input: {
  larkAppId: string | undefined;
  session: DaemonSession['session'];
  initConfig?: DaemonSession['initConfig'];
  cliId?: string;
  botReadIsolation?: boolean;
  botAssistantMode?: boolean;
  botWrapperCli?: string;
  sessionDataDir?: string;
  envSandbox?: string;
  target: Pick<ResumableSession, 'cliSessionId' | 'cwd'>;
}): boolean {
  if (!input.larkAppId) return false;
  const sessionDataDir = input.sessionDataDir ?? process.env.SESSION_DATA_DIR ?? config.session.dataDir;
  const launchFacts = resolveNextForkLaunchFacts({
    session: input.session,
    botConfig: {
      readIsolation: input.botReadIsolation,
      assistantMode: input.botAssistantMode,
      wrapperCli: input.botWrapperCli,
    },
  });
  if (launchFacts.assistantOwnerOpenId) {
    try {
      const botHome = botHomePath(dirname(resolve(sessionDataDir)), input.larkAppId);
      const expectedWork = assistantWorkDir(assistantUserHome(botHome, launchFacts.assistantOwnerOpenId));
      const lexicalTarget = input.target.cwd.startsWith('~/')
        ? join(homedir(), input.target.cwd.slice(2))
        : input.target.cwd;
      // Match worker.ts exactly: assistant imports cannot move the session out
      // of the owner's work directory, even when the transcript exists there.
      if (lexicalTarget !== expectedWork) return true;
    } catch {
      return true;
    }
  }
  const common = {
    larkAppId: input.larkAppId,
    session: input.session,
    initConfig: input.initConfig,
    cliId: input.cliId,
    botReadIsolation: input.botReadIsolation,
    botWrapperCli: input.botWrapperCli,
    launchFacts,
    sessionDataDir,
    envSandbox: input.envSandbox,
  };
  const isolatedAtomcodeHome = isolatedAtomcodeHomeForSession(common);
  if (isolatedAtomcodeHome) {
    // Same no-follow chain gate as the Qoder branch and the worker's
    // secureAtomcodeHome: a symlink/non-directory at <BOT_HOME>/atomcode (or the
    // assistant owner chain) must fail closed instead of being followed by the
    // target probe (which only no-follows the sessions/ leaf).
    const atomChain = buildUntrustedChainForIsolatedDir(
      resolve(isolatedAtomcodeHome),
      input.larkAppId,
      launchFacts.assistantOwnerOpenId,
      sessionDataDir,
    );
    if (!isSafeUntrustedDirChain(atomChain)) {
      return true;
    }
    if (atomcodeResumeTargetExists({
      cliSessionId: input.target.cliSessionId,
      workingDir: input.target.cwd,
      dataDir: isolatedAtomcodeHome,
    }) !== true) {
      return true;
    }
  }
  const isolatedQoderHome = isolatedQoderHomeForSession(common);
  if (isolatedQoderHome) {
    // Apply the same no-follow chain gate as qoderLocalResumeConfigDirForSession
    // and the worker's secureQoderHome: a symlink or non-directory anywhere in
    // <BOT_HOME> → optional users/<owner> → <qoder> must fail closed. Otherwise
    // qoderResumeTargetExists follows a symlinked <BOT_HOME>/qoder and accepts a
    // host transcript while the worker rejects that root — durable import state
    // would be rewritten for a resume the worker cannot start.
    const assistantOwnerOpenId = launchFacts.assistantOwnerOpenId;
    const untrustedChain = buildUntrustedChainForIsolatedDir(
      resolve(isolatedQoderHome),
      input.larkAppId,
      assistantOwnerOpenId,
      sessionDataDir,
    );
    if (!isSafeUntrustedDirChain(untrustedChain)) {
      return true;
    }
    if (qoderResumeTargetExists({
      cliSessionId: input.target.cliSessionId,
      workingDir: input.target.cwd,
      configDir: isolatedQoderHome,
    }) !== true) {
      return true;
    }
  }
  return false;
}
