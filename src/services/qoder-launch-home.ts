import { dirname, join, resolve } from 'node:path';
import { resolveLocalSandboxMode } from '../adapters/backend/sandbox.js';
import {
  botHomePath,
  qoderReadIsolationRedirectSupported,
  shouldRedirectCliData,
} from '../adapters/cli/read-isolation.js';
import { assistantUserHome, isValidAssistantOpenId } from '../core/assistant-mode.js';
import type { DaemonSession } from '../core/types.js';

type QoderSandboxConfig = { cloud?: boolean; localDaemon?: boolean; wrapperCli?: string };

/**
 * Whether this Qoder launch redirects its config/data root to BOT_HOME. Mirrors
 * `atomcodeCliDataRedirectedForLaunch` so the local terminal opener and the
 * closed-session resume card derive the SAME `<BOT_HOME>/qoder` root the worker
 * pins. Qoder's provisioning anchor is Linux-only for now (see
 * `qoderReadIsolationRedirectSupported`), so on Darwin this returns false and
 * local resume commands keep the native root (the worker does not redirect
 * there either).
 */
export function qoderCliDataRedirectedForLaunch(input: {
  cliId?: string;
  backendType?: string;
  mojoConfig?: QoderSandboxConfig;
  sandbox?: unknown;
  readIsolation?: boolean;
  /** Personal-assistant launches always require the oncall isolated home. */
  assistantMode?: boolean;
  wrapperCli?: string;
  sessionDataDir?: string;
  envSandbox?: string;
}): boolean {
  if (input.cliId !== 'qodercli') return false;
  if (!qoderReadIsolationRedirectSupported('qodercli', process.platform)) return false;
  const sandboxMode = resolveLocalSandboxMode({
    backendType: input.backendType ?? 'pty',
    mojoConfig: input.backendType === 'mojo' ? input.mojoConfig : undefined,
    configSandbox: input.sandbox,
    readIsolation: input.readIsolation === true || input.assistantMode === true,
    envValue: input.envSandbox ?? process.env.BOTMUX_SANDBOX,
  });
  // scratch deliberately keeps the native home inside its COW view; there is
  // no host BOT_HOME/qoder to preflight, export or reconfigure skills for.
  if (sandboxMode === 'scratch') return false;
  return shouldRedirectCliData({
    sandboxRequested: sandboxMode !== 'off',
    supportsReadIsolation: true,
    wrapperCli: input.wrapperCli,
    sessionDataDir: input.sessionDataDir,
  });
}

/**
 * Return the Qoder config root the worker would use for this session's next
 * local spawn (`<BOT_HOME>/qoder`, or `<BOT_HOME>/users/<openId>/qoder` in
 * personal-assistant mode), or undefined when the session keeps its native
 * host data root. The persisted Session carries the frozen decision;
 * initConfig supplies the rest of the actual launch facts.
 */
export function isolatedQoderHomeForSession(input: {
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
  if (cliId !== 'qodercli') return undefined;

  const binding = session.cliInstanceBinding ?? initConfig?.cliInstanceBinding;
  if (binding && binding.source !== 'legacy') return undefined;

  const assistantOwner = session.assistantOwnerOpenId ?? initConfig?.assistantOwnerOpenId;
  if (assistantOwner !== undefined && !isValidAssistantOpenId(assistantOwner)) return undefined;

  const backendType = initConfig?.backendType ?? session.backendType ?? 'pty';
  const configSandbox = initConfig?.sandbox
    ?? (session.sandbox === true || session.sandbox === 'scratch' ? session.sandbox : undefined);
  const wrapperCli = initConfig?.wrapperCli ?? session.wrapperCli ?? input.botWrapperCli;
  if (!qoderCliDataRedirectedForLaunch({
    cliId,
    backendType,
    mojoConfig: backendType === 'mojo'
      ? initConfig?.backendConfig as QoderSandboxConfig | undefined
      : undefined,
    sandbox: configSandbox,
    readIsolation: initConfig?.readIsolation === true || input.botReadIsolation === true,
    assistantMode: assistantOwner !== undefined,
    wrapperCli,
    sessionDataDir: input.sessionDataDir,
    envSandbox: input.envSandbox,
  })) return undefined;

  const botHome = botHomePath(dirname(resolve(input.sessionDataDir!)), input.larkAppId);
  const isolationHome = assistantOwner
    ? assistantUserHome(botHome, assistantOwner)
    : botHome;
  return join(isolationHome, 'qoder');
}
