import { dirname, join, resolve } from 'node:path';
import { resolveLocalSandboxMode } from '../adapters/backend/sandbox.js';
import { botHomePath, shouldRedirectCliData } from '../adapters/cli/read-isolation.js';
import { assistantUserHome, isValidAssistantOpenId, type NextForkLaunchFacts } from '../core/assistant-mode.js';
import type { DaemonSession } from '../core/types.js';
export {
  buildUntrustedChainForIsolatedDir,
  isSafeUntrustedDirChain,
} from './isolated-dir-chain.js';

type MojoSandboxConfig = { cloud?: boolean; localDaemon?: boolean; wrapperCli?: string };

/**
 * Whether this AtomCode launch redirects its data root to BOT_HOME. Shared by
 * the import/local-resume paths and the opening-prompt skill delivery decision
 * so a global-mode bot cannot install skills in one home and advertise another.
 */
export function atomcodeCliDataRedirectedForLaunch(input: {
  cliId?: string;
  backendType?: string;
  mojoConfig?: MojoSandboxConfig;
  sandbox?: unknown;
  readIsolation?: boolean;
  /** Personal-assistant launches always require the oncall isolated home. */
  assistantMode?: boolean;
  wrapperCli?: string;
  sessionDataDir?: string;
  envSandbox?: string;
}): boolean {
  if (input.cliId !== 'atomcode') return false;
  const sandboxMode = resolveLocalSandboxMode({
    backendType: input.backendType ?? 'pty',
    mojoConfig: input.backendType === 'mojo' ? input.mojoConfig : undefined,
    configSandbox: input.sandbox,
    readIsolation: input.readIsolation === true || input.assistantMode === true,
    envValue: input.envSandbox ?? process.env.BOTMUX_SANDBOX,
  });
  // scratch deliberately keeps the native home inside its COW view; there is
  // no host BOT_HOME/atomcode to preflight, export or reconfigure skills for.
  if (sandboxMode === 'scratch') return false;
  return shouldRedirectCliData({
    sandboxRequested: sandboxMode !== 'off',
    supportsReadIsolation: true,
    wrapperCli: input.wrapperCli,
    sessionDataDir: input.sessionDataDir,
  });
}

/**
 * Return the AtomCode data root the worker would use for this session's next
 * local spawn, or undefined when the session keeps its native host data root.
 * The persisted Session carries the frozen decision; initConfig supplies the
 * rest of the actual launch facts.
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
  /** Authoritative next-fork fields for `/adopt` preflight; absent keeps local-resume semantics. */
  launchFacts?: NextForkLaunchFacts;
  /** Test seam for the machine-wide BOTMUX_SANDBOX override. */
  envSandbox?: string;
}): string | undefined {
  const { session, initConfig } = input;
  const cliId = session.cliId ?? initConfig?.cliId ?? input.cliId;
  if (cliId !== 'atomcode') return undefined;

  const binding = session.cliInstanceBinding ?? initConfig?.cliInstanceBinding;
  if (binding && binding.source !== 'legacy') return undefined;

  const assistantOwner = input.launchFacts
    ? input.launchFacts.assistantOwnerOpenId
    : session.assistantOwnerOpenId ?? initConfig?.assistantOwnerOpenId;
  if (assistantOwner !== undefined && !isValidAssistantOpenId(assistantOwner)) return undefined;

  const backendType = initConfig?.backendType ?? session.backendType ?? 'pty';
  const configSandbox = initConfig?.sandbox
    ?? (session.sandbox === true || session.sandbox === 'scratch' ? session.sandbox : undefined);
  const wrapperCli = input.launchFacts
    ? input.launchFacts.wrapperCli
    : initConfig?.wrapperCli ?? session.wrapperCli ?? input.botWrapperCli;
  const effectiveReadIsolation = input.launchFacts
    ? input.launchFacts.readIsolation
    : initConfig?.readIsolation === true || input.botReadIsolation === true;
  if (!atomcodeCliDataRedirectedForLaunch({
    cliId,
    backendType,
    mojoConfig: backendType === 'mojo'
      ? initConfig?.backendConfig as MojoSandboxConfig | undefined
      : undefined,
    sandbox: configSandbox,
    readIsolation: effectiveReadIsolation,
    assistantMode: assistantOwner !== undefined,
    wrapperCli,
    sessionDataDir: input.sessionDataDir,
    envSandbox: input.envSandbox,
  })) return undefined;

  // Construction failures (notably an unsafe hand-edited app id) must not be
  // collapsed into "not redirected": the /adopt preflight treats undefined as
  // permission to continue, so preserve the existing throw-before-mutation
  // behavior instead of silently skipping the isolated-target guard.
  const botHome = botHomePath(dirname(resolve(input.sessionDataDir!)), input.larkAppId);
  const isolationHome = assistantOwner
    ? assistantUserHome(botHome, assistantOwner)
    : botHome;
  return join(isolationHome, 'atomcode');
}
