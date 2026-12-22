import { lstatSync, realpathSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { resolveLocalSandboxMode } from '../adapters/backend/sandbox.js';
import { botHomePath, shouldRedirectCliData } from '../adapters/cli/read-isolation.js';
import { config } from '../config.js';
import { assistantUserHome, isValidAssistantOpenId, type NextForkLaunchFacts } from '../core/assistant-mode.js';
import type { DaemonSession } from '../core/types.js';
import { atomcodeDataDir } from './atomcode-models.js';
import { findAtomcodeSessionIndexPath, normalizeAtomcodeNativeSessionId } from './atomcode-usage.js';
import {
  buildUntrustedChainForIsolatedDir,
  isSafeUntrustedDirChain,
} from './isolated-dir-chain.js';
import { persistedScratchMappings } from './scratch-host-view.js';
import { getSession } from './session-store.js';

type MojoSandboxConfig = { cloud?: boolean; localDaemon?: boolean; wrapperCli?: string };

function stripTrailingSlashes(pathValue: string): string {
  if (pathValue === '/') return '/';
  const stripped = pathValue.replace(/\/+$/, '');
  return stripped || '/';
}

function canonicalizeDeepestExistingPath(pathValue: string): string {
  const abs = resolve(pathValue);
  const tail: string[] = [];
  let current = abs;
  while (true) {
    try {
      const canonical = realpathSync(current);
      return stripTrailingSlashes(tail.length > 0 ? join(canonical, ...tail) : canonical);
    } catch {
      const parent = dirname(current);
      if (parent === current) return stripTrailingSlashes(abs);
      tail.unshift(basename(current));
      current = parent;
    }
  }
}

function defaultAtomcodeDataDir(baseEnv: NodeJS.ProcessEnv): string {
  return atomcodeDataDir({ ...baseEnv, ATOMCODE_HOME: undefined });
}

function isDefaultHostAtomcodeDir(dir: string, baseEnv: NodeJS.ProcessEnv): boolean {
  const defaultDir = defaultAtomcodeDataDir(baseEnv);
  if (resolve(dir) === resolve(defaultDir)) return true;
  return canonicalizeDeepestExistingPath(dir) === canonicalizeDeepestExistingPath(defaultDir);
}

function isDirectoryNoFollow(path: string): boolean {
  try {
    const st = lstatSync(path);
    return !st.isSymbolicLink() && st.isDirectory();
  } catch {
    return false;
  }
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

function botHomeAtomcodeDir(
  larkAppId: string | undefined,
  sessionDataDir: string | undefined,
): string | null {
  if (!larkAppId || !sessionDataDir?.trim()) return null;
  try {
    const botHome = botHomePath(dirname(resolve(sessionDataDir)), larkAppId);
    const atomDir = join(botHome, 'atomcode');
    if (
      !isDirectoryNoFollow(botHome)
      || !isDirectoryNoFollow(atomDir)
      || !isDirectoryNoFollow(join(atomDir, 'sessions'))
    ) {
      return null;
    }
    return atomDir;
  } catch {
    return null;
  }
}

function assistantBotHomeAtomcodeDir(
  larkAppId: string | undefined,
  assistantOwnerOpenId: string | undefined,
  sessionDataDir: string | undefined,
): string | null {
  if (!larkAppId || !isValidAssistantOpenId(assistantOwnerOpenId) || !sessionDataDir?.trim()) return null;
  try {
    const botHome = botHomePath(dirname(resolve(sessionDataDir)), larkAppId);
    const usersDir = join(botHome, 'users');
    const userHome = assistantUserHome(botHome, assistantOwnerOpenId);
    const atomDir = join(userHome, 'atomcode');
    if (
      !isDirectoryNoFollow(botHome)
      || !isDirectoryNoFollow(usersDir)
      || !isDirectoryNoFollow(userHome)
      || !isDirectoryNoFollow(atomDir)
      || !isDirectoryNoFollow(join(atomDir, 'sessions'))
    ) {
      return null;
    }
    return atomDir;
  } catch {
    return null;
  }
}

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
    backendType: input.backendType ?? 'tmux',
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

  const backendType = initConfig?.backendType ?? session.backendType ?? 'tmux';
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

export interface AtomcodeLocalResumeHomeInput {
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
   * Explicit native/wire session id for root selection/probes (e.g. the
   * adopt-aware id the resume command actually uses). Defaults to
   * `session.cliSessionId`.
   */
  cliSessionIdOverride?: string;
  /**
   * Explicit working directory for root selection/probes (e.g. the live cwd
   * the terminal `cd`s into). Defaults to `session.workingDir`.
   */
  workingDirOverride?: string;
}

/**
 * Resolve the actual AtomCode data home a local/copy-paste `atomcode resume`
 * must use.
 *
 * Three-state contract shared by all three local-resume surfaces (closed-session
 * card, local terminal opener, macOS local CLI opener):
 *
 * - `undefined`: this launch is not redirected by frozen/live launch facts
 *   (including scratch COW sessions) and disk discovery found no non-default
 *   override root; callers retain the adapter's ordinary ambient/per-bot env
 *   behavior (`ATOMCODE_HOME` / `envUnset` / portable default).
 * - `string`: a verified resume root to inject as `ATOMCODE_HOME`. For a
 *   redirected session the isolated `<BOT_HOME>/atomcode` (or
 *   `<BOT_HOME>/users/<owner>/atomcode`) root is authoritative once its
 *   untrusted directory chain passes no-follow validation. For non-redirected
 *   rows, bounded disk discovery + mtime arbitration may select a
 *   `<BOT_HOME>/atomcode` or explicit non-default host copy.
 * - `null`: a redirected session's isolated root cannot be constructed safely
 *   or its untrusted path chain (`<BOT_HOME> → [users → users/<owner> →]
 *   atomcode → sessions`) contains a symlink or non-directory, or the session
 *   id is invalid. Callers MUST suppress the exact-resume command (card omits
 *   it / terminal falls back to launch UX / macOS opener returns an explicit
 *   error) rather than follow the symlink or fall back to host `~/.atomcode`.
 */
export function atomcodeLocalResumeHomeForSession(
  input: AtomcodeLocalResumeHomeInput,
): string | null | undefined {
  const { session, initConfig } = input;
  const rawSessionId = (input.cliSessionIdOverride ?? session.cliSessionId)?.trim();
  const nativeId = normalizeAtomcodeNativeSessionId(rawSessionId);
  const probeWorkingDir = input.workingDirOverride ?? session.workingDir;
  const baseEnv = input.baseEnv ?? process.env;
  const effectiveEnv = buildEffectiveProbeEnv(baseEnv, input.env, input.envUnset);
  const sessionDataDir = input.sessionDataDir ?? process.env.SESSION_DATA_DIR ?? config.session.dataDir;
  const assistantOwner = session.assistantOwnerOpenId ?? initConfig?.assistantOwnerOpenId;

  let isolatedHome: string | undefined;
  try {
    isolatedHome = isolatedAtomcodeHomeForSession({
      larkAppId: input.larkAppId,
      session,
      initConfig,
      cliId: input.cliId,
      botReadIsolation: input.botReadIsolation,
      botWrapperCli: input.botWrapperCli,
      sessionDataDir,
      envSandbox: input.envSandbox,
    });
  } catch {
    // Redirected launch with an unsafe appId (botHomePath threw): fail closed
    // so local-resume surfaces suppress exact resume instead of falling back to
    // the host default root.
    return null;
  }

  if (isolatedHome) {
    if (!nativeId) return null;

    const resolvedIsolated = resolve(isolatedHome);
    const chain = buildUntrustedChainForIsolatedDir(
      resolvedIsolated,
      input.larkAppId,
      assistantOwner,
      sessionDataDir,
    );
    // A planted symlink or non-directory anywhere in the agent-writable chain
    // (including the `sessions` subdirectory) fails closed: never follow it and
    // never silently fall back to host ~/.atomcode.
    if (!isSafeUntrustedDirChain(chain) || !isSafeUntrustedDirChain([join(resolvedIsolated, 'sessions')])) {
      return null;
    }

    return canonicalizeDeepestExistingPath(resolvedIsolated);
  }

  // Not redirected by launch facts. Keep best-effort disk discovery for
  // persisted/legacy rows whose launch facts are unavailable or after a sandbox
  // toggle; scratch COW sessions have no portable host-side root.
  if (!nativeId) return undefined;
  if (isScratchSession(session.sessionId)) return undefined;

  if (assistantOwner !== undefined) {
    if (!isValidAssistantOpenId(assistantOwner)) return undefined;
    const ownerDir = assistantBotHomeAtomcodeDir(input.larkAppId, assistantOwner, sessionDataDir);
    if (!ownerDir) return undefined;
    const indexPath = findAtomcodeSessionIndexPath(ownerDir, nativeId, probeWorkingDir);
    return regularFileMtimeNoFollow(indexPath) !== null
      ? canonicalizeDeepestExistingPath(ownerDir)
      : undefined;
  }

  const primaryDir = atomcodeDataDir(effectiveEnv);
  const botAtomDir = botHomeAtomcodeDir(input.larkAppId, sessionDataDir);
  const botIndexPath = botAtomDir
    ? findAtomcodeSessionIndexPath(botAtomDir, nativeId, probeWorkingDir)
    : null;
  const botMtime = regularFileMtimeNoFollow(botIndexPath);

  if (botMtime !== null && botAtomDir) {
    const primaryIndexPath = findAtomcodeSessionIndexPath(primaryDir, nativeId, probeWorkingDir);
    const primaryMtime = regularFileMtimeNoFollow(primaryIndexPath);
    if (primaryMtime === null || botMtime > primaryMtime) {
      return canonicalizeDeepestExistingPath(botAtomDir);
    }
    return isDefaultHostAtomcodeDir(primaryDir, baseEnv)
      ? undefined
      : canonicalizeDeepestExistingPath(primaryDir);
  }

  if (isDefaultHostAtomcodeDir(primaryDir, baseEnv)) return undefined;
  const primaryIndexPath = findAtomcodeSessionIndexPath(primaryDir, nativeId, probeWorkingDir);
  if (regularFileMtimeNoFollow(primaryIndexPath) !== null) {
    return canonicalizeDeepestExistingPath(primaryDir);
  }
  return undefined;
}
