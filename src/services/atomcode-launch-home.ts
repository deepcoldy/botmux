import { dirname, join, resolve } from 'node:path';
import { resolveLocalSandboxMode } from '../adapters/backend/sandbox.js';
import { botHomePath, shouldRedirectCliData } from '../adapters/cli/read-isolation.js';
import { assistantUserHome, isValidAssistantOpenId } from '../core/assistant-mode.js';
import type { DaemonSession } from '../core/types.js';

/**
 * Return the AtomCode data root the worker would use for this session's next
 * local spawn, or undefined when the session keeps its native host data root.
 *
 * This mirrors worker.ts's read-isolation gate instead of re-deriving a second
 * boolean policy: backend-aware sandbox resolution, scratch exclusion,
 * legacy-only home policy, wrapper exclusion and SESSION_DATA_DIR all come
 * from the same functions. The persisted Session carries the frozen decision;
 * initConfig supplies the rest of the actual launch facts.
 */
export function isolatedAtomcodeHomeForSession(input: {
  larkAppId: string;
  session: DaemonSession['session'];
  initConfig?: DaemonSession['initConfig'];
  /** Fallback for persisted rows that do not carry a CLI id themselves. */
  cliId?: string;
  /** Live bot value forwarded by forkWorker even for restored legacy rows. */
  botReadIsolation?: boolean;
  /** Live bot fallback used only when neither launch nor session froze a wrapper. */
  botWrapperCli?: string;
  sessionDataDir?: string;
  /** Test seam for the machine-wide BOTMUX_SANDBOX override. */
  envSandbox?: string;
}): string | undefined {
  const { session, initConfig } = input;
  const cliId = session.cliId ?? initConfig?.cliId ?? input.cliId;
  if (cliId !== 'atomcode') return undefined;

  const binding = session.cliInstanceBinding ?? initConfig?.cliInstanceBinding;
  if (binding && binding.source !== 'legacy') return undefined;

  const backendType = initConfig?.backendType ?? session.backendType ?? 'pty';
  const configSandbox = initConfig?.sandbox
    ?? (session.sandbox === true || session.sandbox === 'scratch' ? session.sandbox : undefined);
  const sandboxMode = resolveLocalSandboxMode({
    backendType,
    mojoConfig: backendType === 'mojo'
      ? input.initConfig?.backendConfig as { cloud?: boolean; localDaemon?: boolean; wrapperCli?: string } | undefined
      : undefined,
    configSandbox,
    readIsolation: initConfig?.readIsolation === true || input.botReadIsolation === true,
    envValue: input.envSandbox ?? process.env.BOTMUX_SANDBOX,
  });
  // scratch deliberately keeps the native home inside its COW view; there is
  // no host BOT_HOME/atomcode to preflight or export.
  if (sandboxMode === 'scratch') return undefined;

  const wrapperCli = initConfig?.wrapperCli ?? session.wrapperCli ?? input.botWrapperCli;
  if (!shouldRedirectCliData({
    sandboxRequested: sandboxMode !== 'off',
    supportsReadIsolation: true,
    wrapperCli,
    sessionDataDir: input.sessionDataDir,
  })) return undefined;

  const assistantOwner = session.assistantOwnerOpenId ?? initConfig?.assistantOwnerOpenId;
  if (assistantOwner !== undefined && !isValidAssistantOpenId(assistantOwner)) return undefined;

  const botHome = botHomePath(dirname(resolve(input.sessionDataDir!)), input.larkAppId);
  const isolationHome = assistantOwner
    ? assistantUserHome(botHome, assistantOwner)
    : botHome;
  return join(isolationHome, 'atomcode');
}
