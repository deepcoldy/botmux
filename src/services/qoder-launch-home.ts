import { lstatSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { resolveLocalSandboxMode } from '../adapters/backend/sandbox.js';
import { botHomePath, qoderReadIsolationRedirectSupported, shouldRedirectCliData } from '../adapters/cli/read-isolation.js';
import { qoderConfigDir } from '../adapters/cli/qodercli.js';
import { config } from '../config.js';
import { assistantUserHome, isValidAssistantOpenId, type NextForkLaunchFacts } from '../core/assistant-mode.js';
import type { DaemonSession } from '../core/types.js';
import { isolatedQoderConfigDir } from './qoder-isolated-home.js';
import {
  findQoderSessionJsonlPath,
  isValidQoderSessionId,
  qoderResumeTargetExists,
} from './qoder-sessions.js';
import { persistedScratchMappings } from './scratch-host-view.js';
import { getSession } from './session-store.js';

type MojoSandboxConfig = { cloud?: boolean; localDaemon?: boolean; wrapperCli?: string };

/**
 * Canonicalize a directory path by resolving symlinks via `realpathSync` when
 * present, or canonicalizing the deepest existing ancestor and appending the
 * remaining segments (so symlinked parents like macOS `/var -> /private/var`
 * or symlinked `$HOME` canonicalize consistently even before leaf creation).
 */
function canonicalizePathDeep(dir: string): string {
  const abs = resolve(dir);
  try {
    return realpathSync(abs);
  } catch {
    const tail: string[] = [];
    let current = abs;
    while (true) {
      const parent = dirname(current);
      if (parent === current) return abs;
      tail.unshift(basename(current));
      current = parent;
      try {
        return join(realpathSync(current), ...tail);
      } catch {
        // Keep walking up until an existing ancestor is found.
      }
    }
  }
}

function defaultHostQoderDir(baseEnv: NodeJS.ProcessEnv): string {
  const home = baseEnv.HOME?.trim() || baseEnv.USERPROFILE?.trim() || homedir();
  return join(home, '.qoder');
}

function isDefaultHostQoderDir(dir: string, baseEnv: NodeJS.ProcessEnv): boolean {
  const defaultDir = defaultHostQoderDir(baseEnv);
  if (resolve(dir) === resolve(defaultDir)) return true;
  return canonicalizePathDeep(dir) === canonicalizePathDeep(defaultDir);
}

function isDirectoryNoFollow(path: string): boolean {
  try {
    const st = lstatSync(path);
    return !st.isSymbolicLink() && st.isDirectory();
  } catch {
    return false;
  }
}

/**
 * Verify that none of the untrusted (agent-writable) path components exist as a
 * symlink or non-directory. Missing (`ENOENT`) segments are allowed because a
 * session may be closed before creating its leaf directory; any existing
 * symlink or non-directory fails closed.
 *
 * Exported for the `/adopt` resume-import preflight (`isIsolatedResumeImportTargetUnavailable`),
 * which must apply the same chain gate as `qoderLocalResumeConfigDirForSession`
 * and the worker's `secureQoderHome` before accepting an isolated target.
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

function regularFileMtimeNoFollow(path: string | null): number | null {
  if (!path) return null;
  try {
    const st = lstatSync(path);
    return !st.isSymbolicLink() && st.isFile() ? st.mtimeMs : null;
  } catch {
    return null;
  }
}

function buildEffectiveProbeEnv(
  baseEnv: NodeJS.ProcessEnv,
  env?: Readonly<Record<string, string | undefined>>,
  envUnset?: readonly string[],
): NodeJS.ProcessEnv {
  const inherited: NodeJS.ProcessEnv = { ...baseEnv };
  for (const key of envUnset ?? []) delete inherited[key];
  return { ...inherited, ...env };
}

function isScratchSession(sessionId: string): boolean {
  let session: ReturnType<typeof getSession>;
  try { session = getSession(sessionId); } catch { return false; }
  if (session?.sandbox !== 'scratch') return false;
  try {
    return Boolean(persistedScratchMappings(config.session.dataDir, sessionId));
  } catch {
    return false;
  }
}

function botHomeQoderDir(
  larkAppId: string | undefined,
  sessionDataDir: string | undefined,
): string | null {
  if (!larkAppId || !sessionDataDir?.trim()) return null;
  try {
    const botHome = botHomePath(dirname(resolve(sessionDataDir)), larkAppId);
    const qoderDir = isolatedQoderConfigDir(botHome);
    if (!isDirectoryNoFollow(botHome) || !isDirectoryNoFollow(qoderDir)) return null;
    return qoderDir;
  } catch {
    return null;
  }
}

function assistantBotHomeQoderDir(
  larkAppId: string | undefined,
  assistantOwnerOpenId: string | undefined,
  sessionDataDir: string | undefined,
): string | null {
  if (!larkAppId || !isValidAssistantOpenId(assistantOwnerOpenId) || !sessionDataDir?.trim()) return null;
  try {
    const botHome = botHomePath(dirname(resolve(sessionDataDir)), larkAppId);
    const usersDir = join(botHome, 'users');
    const userHome = assistantUserHome(botHome, assistantOwnerOpenId);
    const qoderDir = isolatedQoderConfigDir(userHome);
    if (
      !isDirectoryNoFollow(botHome)
      || !isDirectoryNoFollow(usersDir)
      || !isDirectoryNoFollow(userHome)
      || !isDirectoryNoFollow(qoderDir)
    ) {
      return null;
    }
    return qoderDir;
  } catch {
    return null;
  }
}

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

/**
 * Whether this Qoder CLI launch redirects its config/session root to
 * `<BOT_HOME>/qoder` (or `<BOT_HOME>/users/<owner>/qoder`). Mirrors
 * `atomcodeCliDataRedirectedForLaunch` so local-resume surfaces stay in lockstep
 * with read-isolated launches. Qoder's provisioning anchor is Linux-only for
 * now (`qoderReadIsolationRedirectSupported`), so on Darwin this returns false
 * and local resume commands keep the native root (the worker does not redirect
 * there either).
 */
export function qoderCliDataRedirectedForLaunch(input: {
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
  // no host BOT_HOME/qoder to resume from.
  if (sandboxMode === 'scratch') return false;
  return shouldRedirectCliData({
    sandboxRequested: sandboxMode !== 'off',
    supportsReadIsolation: true,
    wrapperCli: input.wrapperCli,
    sessionDataDir: input.sessionDataDir,
  });
}

/**
 * Return the Qoder config root (`<BOT_HOME>/qoder` or
 * `<BOT_HOME>/users/<owner>/qoder`) the worker would use for this session's
 * isolated launch, or `undefined` when the session keeps its native host root.
 * The persisted Session carries the frozen decision; initConfig supplies the
 * rest of the actual launch facts.
 */
export function isolatedQoderHomeForSession(input: {
  larkAppId: string;
  session: DaemonSession['session'];
  initConfig?: DaemonSession['initConfig'];
  /** Fallback for persisted rows that do not carry a CLI id themselves. */
  cliId?: string;
  /** Live bot readIsolation fallback used when launch facts did not freeze it. */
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
  if (cliId !== 'qodercli') return undefined;

  const binding = session.cliInstanceBinding ?? initConfig?.cliInstanceBinding;
  if (binding && binding.source !== 'legacy') return undefined;

  const assistantOwner = input.launchFacts
    ? input.launchFacts.assistantOwnerOpenId
    : session.assistantOwnerOpenId ?? initConfig?.assistantOwnerOpenId;
  if (assistantOwner !== undefined && !isValidAssistantOpenId(assistantOwner)) return undefined;

  const backendType = initConfig?.backendType ?? session.backendType ?? 'pty';
  const configSandbox = initConfig?.sandbox
    ?? (session.sandbox === true || session.sandbox === 'oncall' || session.sandbox === 'scratch'
      ? session.sandbox
      : undefined);
  const wrapperCli = input.launchFacts
    ? input.launchFacts.wrapperCli
    : initConfig?.wrapperCli ?? session.wrapperCli ?? input.botWrapperCli;
  const effectiveReadIsolation = input.launchFacts
    ? input.launchFacts.readIsolation
    : initConfig?.readIsolation !== undefined
      ? initConfig.readIsolation === true
      : input.botReadIsolation === true;
  if (!qoderCliDataRedirectedForLaunch({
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

  try {
    const botHome = botHomePath(dirname(resolve(input.sessionDataDir!)), input.larkAppId);
    const isolationHome = assistantOwner
      ? assistantUserHome(botHome, assistantOwner)
      : botHome;
    return isolatedQoderConfigDir(isolationHome);
  } catch {
    return undefined;
  }
}

export interface QoderLocalResumeConfigInput {
  larkAppId: string;
  session: DaemonSession['session'];
  initConfig?: DaemonSession['initConfig'];
  /** Fallback CLI id for persisted rows that do not carry one. */
  cliId?: string;
  /** Live bot readIsolation fallback when launch facts did not freeze it. */
  botReadIsolation?: boolean;
  /** Live bot wrapper fallback. */
  botWrapperCli?: string;
  sessionDataDir?: string;
  /** Test seam for the machine-wide BOTMUX_SANDBOX override. */
  envSandbox?: string;
  /** Configured session/bot env overlay (already respecting `skipBotSet`). */
  env?: Readonly<Record<string, string | undefined>>;
  /** Env keys explicitly unset for this session/bot. */
  envUnset?: readonly string[];
  /** Host process env seam for tests (defaults to `process.env`). */
  baseEnv?: NodeJS.ProcessEnv;
  /**
   * Explicit native session id for root selection/probes (e.g. the adopt-aware
   * id the resume command actually uses). Defaults to `session.cliSessionId`.
   */
  cliSessionIdOverride?: string;
  /**
   * Explicit working directory for root selection/probes (e.g. the live cwd
   * the terminal `cd`s into). Defaults to `session.workingDir`.
   */
  workingDirOverride?: string;
}

/**
 * Resolve the actual config root a local/copy-paste Qoder resume must use.
 *
 * Three-state contract shared by all three local-resume surfaces (closed-session
 * card, local terminal opener, macOS local CLI opener):
 *
 * - `undefined`: this launch is not redirected by frozen/live launch facts
 *   (including the Linux-only isolation gate and scratch COW sessions); callers
 *   retain the adapter's ordinary ambient/per-bot env behavior. Disk discovery
 *   for legacy rows without launch facts may still return a verified root.
 * - `string`: a verified resume root to inject as `QODER_CONFIG_DIR`. For a
 *   redirected session the isolated root wins; when it is provably absent but a
 *   valid legacy host transcript exists, that host root is selected. For
 *   non-redirected legacy rows, bounded disk discovery + mtime arbitration may
 *   select a `<BOT_HOME>/qoder` copy.
 * - `null`: a redirected session has no conclusively valid target, or its
 *   untrusted path chain is unsafe (symlink/non-directory). Callers MUST
 *   suppress the exact-resume command (card omits it / terminal falls back to
 *   launch UX / macOS opener returns an explicit error) rather than fall back
 *   to the host default root. Inconclusive I/O never falls through to a stale
 *   host copy.
 */
export function qoderLocalResumeConfigDirForSession(
  input: QoderLocalResumeConfigInput,
): string | null | undefined {
  const { session, initConfig } = input;
  // The id/cwd used for root selection and every probe MUST match the id/cwd
  // the surface actually resumes with (adopt-aware id, live cwd).
  const nativeId = (input.cliSessionIdOverride ?? session.cliSessionId)?.trim();
  const probeWorkingDir = input.workingDirOverride ?? session.workingDir;
  const baseEnv = input.baseEnv ?? process.env;
  const effectiveEnv = buildEffectiveProbeEnv(baseEnv, input.env, input.envUnset);
  const sessionDataDir = input.sessionDataDir ?? process.env.SESSION_DATA_DIR ?? config.session.dataDir;
  const assistantOwner = session.assistantOwnerOpenId ?? initConfig?.assistantOwnerOpenId;

  const isolatedConfigDir = isolatedQoderHomeForSession({
    larkAppId: input.larkAppId,
    session,
    initConfig,
    cliId: input.cliId,
    botReadIsolation: input.botReadIsolation,
    botWrapperCli: input.botWrapperCli,
    sessionDataDir,
    envSandbox: input.envSandbox,
  });

  if (isolatedConfigDir) {
    // Redirected launch facts: the three-state contract is authoritative.
    if (!nativeId || !isValidQoderSessionId(nativeId)) return null;

    const resolvedIsolated = resolve(isolatedConfigDir);
    const chain = buildUntrustedChainForIsolatedDir(
      resolvedIsolated,
      input.larkAppId,
      assistantOwner,
      sessionDataDir,
    );
    // A planted symlink/non-directory in the agent-writable chain fails closed:
    // never probe through it and never silently fall back to the host root.
    if (!isSafeUntrustedDirChain(chain)) return null;

    const isolatedProbe = qoderResumeTargetExists({
      cliSessionId: nativeId,
      workingDir: probeWorkingDir,
      configDir: resolvedIsolated,
      env: effectiveEnv,
    });
    if (isolatedProbe === true) return canonicalizePathDeep(resolvedIsolated);

    const hostConfigDir = qoderConfigDir(effectiveEnv);
    if (isolatedProbe === false && resolve(hostConfigDir) !== resolvedIsolated) {
      // The isolated target is provably absent: a pre-isolation legacy session
      // may still live in the effective host/config root.
      const hostProbe = qoderResumeTargetExists({
        cliSessionId: nativeId,
        workingDir: probeWorkingDir,
        configDir: hostConfigDir,
        env: effectiveEnv,
      });
      if (hostProbe === true) return canonicalizePathDeep(hostConfigDir);
    }
    // Inconclusive probe or no valid target on either root: suppress.
    return null;
  }

  // Not redirected by launch facts. Keep best-effort disk discovery for
  // persisted/legacy rows whose launch facts are unavailable or after a sandbox
  // toggle; scratch COW sessions have no host-side root to resume from.
  if (!nativeId || !isValidQoderSessionId(nativeId)) return undefined;
  if (isScratchSession(session.sessionId)) return undefined;

  if (assistantOwner !== undefined) {
    if (!isValidAssistantOpenId(assistantOwner)) return undefined;
    const ownerDir = assistantBotHomeQoderDir(input.larkAppId, assistantOwner, sessionDataDir);
    if (!ownerDir) return undefined;
    const exists = qoderResumeTargetExists({
      cliSessionId: nativeId,
      workingDir: probeWorkingDir,
      configDir: ownerDir,
      env: effectiveEnv,
    });
    return exists === true ? canonicalizePathDeep(ownerDir) : undefined;
  }

  const primaryDir = effectiveEnv.QODER_CONFIG_DIR?.trim()
    ? qoderConfigDir(effectiveEnv)
    : defaultHostQoderDir(baseEnv);
  const botQoderDir = botHomeQoderDir(input.larkAppId, sessionDataDir);
  const botHomeExists = botQoderDir
    ? qoderResumeTargetExists({
        cliSessionId: nativeId,
        workingDir: probeWorkingDir,
        configDir: botQoderDir,
        env: effectiveEnv,
      }) === true
    : false;

  if (botHomeExists && botQoderDir) {
    const primaryExists = qoderResumeTargetExists({
      cliSessionId: nativeId,
      workingDir: probeWorkingDir,
      configDir: primaryDir,
      env: effectiveEnv,
    }) === true;
    if (!primaryExists) return canonicalizePathDeep(botQoderDir);
    // Both copies hold the transcript (e.g. a session straddled a sandbox
    // flip): pick the newer regular transcript; ties keep the primary root.
    const primaryJsonl = findQoderSessionJsonlPath(nativeId, probeWorkingDir, primaryDir, effectiveEnv);
    const botJsonl = findQoderSessionJsonlPath(nativeId, probeWorkingDir, botQoderDir, effectiveEnv);
    const primaryMtime = regularFileMtimeNoFollow(primaryJsonl);
    const botMtime = regularFileMtimeNoFollow(botJsonl);
    if (botMtime !== null && (primaryMtime === null || botMtime > primaryMtime)) {
      return canonicalizePathDeep(botQoderDir);
    }
    return isDefaultHostQoderDir(primaryDir, baseEnv) ? undefined : canonicalizePathDeep(primaryDir);
  }

  if (isDefaultHostQoderDir(primaryDir, baseEnv)) return undefined;
  if (qoderResumeTargetExists({
    cliSessionId: nativeId,
    workingDir: probeWorkingDir,
    configDir: primaryDir,
    env: effectiveEnv,
  }) === true) {
    return canonicalizePathDeep(primaryDir);
  }
  return undefined;
}
