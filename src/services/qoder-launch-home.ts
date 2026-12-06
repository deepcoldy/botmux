import { lstatSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { resolveLocalSandboxMode } from '../adapters/backend/sandbox.js';
import { botHomePath, shouldRedirectCliData } from '../adapters/cli/read-isolation.js';
import { config } from '../config.js';
import { assistantUserHome, isValidAssistantOpenId } from '../core/assistant-mode.js';
import type { DaemonSession } from '../core/types.js';
import { hostQoderConfigDir, isolatedQoderConfigDir } from './qoder-isolated-home.js';
import {
  findQoderSessionJsonlPath,
  isValidQoderSessionId,
  qoderResumeTargetExists,
  resolveQoderConfigDir,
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
  return hostQoderConfigDir(home);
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
 */
function isSafeUntrustedDirChain(paths: readonly string[]): boolean {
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

/**
 * Whether this Qoder CLI launch redirects its config/session root to
 * `<BOT_HOME>/qoder` (or `<BOT_HOME>/users/<owner>/qoder`). Mirrors
 * `atomcodeCliDataRedirectedForLaunch` so local-resume surfaces stay in lockstep
 * with read-isolated launches.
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
    ?? (session.sandbox === true || session.sandbox === 'oncall' || session.sandbox === 'scratch'
      ? session.sandbox
      : undefined);
  const wrapperCli = initConfig?.wrapperCli ?? session.wrapperCli ?? input.botWrapperCli;
  // Respect an explicit `readIsolation: false` on initConfig over live bot config.
  const effectiveReadIsolation = initConfig?.readIsolation !== undefined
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

export interface ResolveQoderConfigDirForLocalResumeInput {
  cliId?: string;
  sessionId: string;
  cliSessionId?: string;
  cwd?: string;
  larkAppId?: string;
  /** Authoritative isolated Qoder home when launch facts indicate readIsolation. */
  isolatedConfigDir?: string;
  /** Configured session/bot env overlay (already respecting `skipBotSet`). */
  env?: Readonly<Record<string, string | undefined>>;
  /** Env keys explicitly unset for this session/bot. */
  envUnset?: readonly string[];
  /** Assistant owner open_id when known (never falls back to host `~/.qoder`). */
  assistantOwnerOpenId?: string;
  /** Override for `SESSION_DATA_DIR` (defaults to `process.env.SESSION_DATA_DIR ?? config.session.dataDir`). */
  sessionDataDir?: string;
  /** Host process env seam for tests (defaults to `process.env`). */
  baseEnv?: NodeJS.ProcessEnv;
}

/**
 * Resolve the `QODER_CONFIG_DIR` a local `qodercli --resume` command must inject,
 * or `null` when the session lives in the default `~/.qoder` (so no redundant
 * `QODER_CONFIG_DIR` prefix is emitted) or when resolution should fall through
 * to adapter env/envUnset handling.
 *
 * Resolution order & security invariants:
 * 1. Frozen/authoritative `isolatedConfigDir` (`<BOT_HOME>/qoder` or
 *    `<BOT_HOME>/users/<owner>/qoder` when `readIsolation` / `sandbox` /
 *    `assistantOwnerOpenId` was active): fails closed on symlinked untrusted
 *    directories; a stale/newer host copy never pulls an isolated session out
 *    of `BOT_HOME`.
 * 2. Explicit `QODER_CONFIG_DIR` in configured `env` (unless omitted/cleared by
 *    `skipBotSet`): validated with `qoderResumeTargetExists` when present on
 *    disk, skipping default `~/.qoder`.
 * 3. Disk fallback via `qoderResumeTargetExists` for persisted sessions without
 *    frozen launch facts: probes assistant owner dir (never host `~/.qoder`) or
 *    compares `<BOT_HOME>/qoder` against the primary host root, skipping
 *    `QODER_CONFIG_DIR` when the session resides in default `~/.qoder`.
 */
export function resolveQoderConfigDirForLocalResume(
  input: ResolveQoderConfigDirForLocalResumeInput,
): string | null {
  if (input.cliId !== 'qodercli') return null;
  const candidateId = input.cliSessionId?.trim();
  if (!candidateId || !isValidQoderSessionId(candidateId)) return null;

  const baseEnv = input.baseEnv ?? process.env;
  const effectiveEnv = buildEffectiveProbeEnv(baseEnv, input.env, input.envUnset);
  const sessionDataDir = input.sessionDataDir ?? process.env.SESSION_DATA_DIR ?? config.session.dataDir;

  // 1. Authoritative isolated home from frozen launch facts (`readIsolation` /
  //    `sandbox` / `assistantOwnerOpenId`).
  if (input.isolatedConfigDir) {
    const resolvedIsolated = resolve(input.isolatedConfigDir);
    const untrustedChain = buildUntrustedChainForIsolatedDir(
      resolvedIsolated,
      input.larkAppId,
      input.assistantOwnerOpenId,
      sessionDataDir,
    );
    if (!isSafeUntrustedDirChain(untrustedChain)) return null;
    const canonical = canonicalizePathDeep(resolvedIsolated);
    return isDefaultHostQoderDir(canonical, baseEnv) ? null : canonical;
  }

  // Scratch sessions live inside their per-session COW overlay — never resolve
  // a host-side BOT_HOME copy for them.
  if (isScratchSession(input.sessionId)) return null;

  // 2. Explicit `QODER_CONFIG_DIR` in configured session/bot env (not ambient).
  //    Note: `envUnset` drops inherited env BEFORE explicit `env` overlays,
  //    matching `qodercli.ts` (`effectiveQoderEnv`) and child-process semantics.
  const explicitConfigured = input.env?.QODER_CONFIG_DIR?.trim();
  if (explicitConfigured) {
    const explicitDir = resolveQoderConfigDir({ ...baseEnv, QODER_CONFIG_DIR: explicitConfigured });
    if (isDefaultHostQoderDir(explicitDir, baseEnv)) return null;
    if (qoderResumeTargetExists({
      cliSessionId: candidateId,
      workingDir: input.cwd,
      configDir: explicitDir,
      env: effectiveEnv,
    }) === true) {
      return canonicalizePathDeep(explicitDir);
    }
    // Let `adapter.buildResumeCommandEnv(envOpts)` emit the explicit configured
    // path without probing unrelated BOT_HOME directories.
    return null;
  }

  // 3. Disk fallback via `qoderResumeTargetExists` for persisted/restored rows
  //    whose launch facts are unavailable or after a sandbox toggle.
  let assistantOwner = input.assistantOwnerOpenId;
  if (assistantOwner === undefined) {
    let stored: ReturnType<typeof getSession>;
    try { stored = getSession(input.sessionId); } catch { stored = undefined; }
    if (stored?.assistantOwnerOpenId && (!input.larkAppId || input.larkAppId === stored.larkAppId)) {
      assistantOwner = stored.assistantOwnerOpenId;
    }
  }
  if (assistantOwner !== undefined) {
    const ownerDir = assistantBotHomeQoderDir(input.larkAppId, assistantOwner, sessionDataDir);
    if (!ownerDir) return null;
    const exists = qoderResumeTargetExists({
      cliSessionId: candidateId,
      workingDir: input.cwd,
      configDir: ownerDir,
      env: effectiveEnv,
    });
    if (exists === true) {
      const canonical = canonicalizePathDeep(ownerDir);
      return isDefaultHostQoderDir(canonical, baseEnv) ? null : canonical;
    }
    // Personal assistant sessions can never legally reside in host `~/.qoder`.
    return null;
  }

  const primaryDir = effectiveEnv.QODER_CONFIG_DIR?.trim()
    ? resolveQoderConfigDir(effectiveEnv)
    : defaultHostQoderDir(baseEnv);

  const botQoderDir = botHomeQoderDir(input.larkAppId, sessionDataDir);
  const botHomeExists = botQoderDir
    ? qoderResumeTargetExists({
        cliSessionId: candidateId,
        workingDir: input.cwd,
        configDir: botQoderDir,
        env: effectiveEnv,
      }) === true
    : false;

  if (botHomeExists && botQoderDir) {
    const primaryExists = qoderResumeTargetExists({
      cliSessionId: candidateId,
      workingDir: input.cwd,
      configDir: primaryDir,
      env: effectiveEnv,
    }) === true;
    if (!primaryExists) {
      const canonical = canonicalizePathDeep(botQoderDir);
      return isDefaultHostQoderDir(canonical, baseEnv) ? null : canonical;
    }
    // Both copies exist (e.g. session straddled a sandbox flip): pick the newer
    // regular transcript file; ties keep primary.
    const primaryJsonl = findQoderSessionJsonlPath(candidateId, input.cwd, primaryDir, effectiveEnv);
    const botJsonl = findQoderSessionJsonlPath(candidateId, input.cwd, botQoderDir, effectiveEnv);
    const primaryMtime = regularFileMtimeNoFollow(primaryJsonl);
    const botMtime = regularFileMtimeNoFollow(botJsonl);
    if (botMtime !== null && (primaryMtime === null || botMtime > primaryMtime)) {
      const canonical = canonicalizePathDeep(botQoderDir);
      return isDefaultHostQoderDir(canonical, baseEnv) ? null : canonical;
    }
    return isDefaultHostQoderDir(primaryDir, baseEnv) ? null : canonicalizePathDeep(primaryDir);
  }

  // Session lives in default `~/.qoder` (or absent): skip injecting `QODER_CONFIG_DIR`.
  if (isDefaultHostQoderDir(primaryDir, baseEnv)) return null;

  if (qoderResumeTargetExists({
    cliSessionId: candidateId,
    workingDir: input.cwd,
    configDir: primaryDir,
    env: effectiveEnv,
  }) === true) {
    return canonicalizePathDeep(primaryDir);
  }

  return null;
}

function buildUntrustedChainForIsolatedDir(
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
