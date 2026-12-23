import { lstatSync, mkdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { CLI_MODEL_CHOICES } from './model-choices.js';
import { resolveCommandEntry } from './registry.js';
import { BOTMUX_SHELL_HINTS } from './shared-hints.js';
import { writeRunnerInput, RUNNER_INPUT_MAX_LINE_BYTES } from './runner-input.js';
import { runnerArgv0 } from '../../core/self-spawn.js';
import { resolveRunnerPath } from './runner-path.js';
import {
  normalizeAtomcodeAcpMcpServers,
  type AtomcodeAcpMcpServer,
  type AtomcodeMcpServersInput,
} from '../../services/atomcode-acp.js';
import { atomcodeDataDir, atomcodeMcpConfigPath, detectAtomcodeModelCapabilities, detectAtomcodeModels } from '../../services/atomcode-models.js';
import { atomcodeResumeTargetExists, discoverAtomcodeSessions } from '../../services/atomcode-sessions.js';
import {
  canonicalizeDeepestExistingPath,
  canonicalizeParentPreservingLeaf,
} from '../../services/qoder-paths.js';
import {
  resolveStoredSandboxPaths,
  type ProtectedRoots,
} from '../../services/sandbox-path-guard.js';
import { assertNoGlobalBotmuxSkills } from '../../skills/zero-injection.js';
import type { CliAdapter } from './types.js';

export { atomcodeDataDir } from '../../services/atomcode-models.js';

export const ATOMCODE_MCP_SERVERS_ENV = 'BOTMUX_ATOMCODE_MCP_SERVERS_JSON';

const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;

const BROAD_SYSTEM_EXACT_ROOTS: ReadonlySet<string> = new Set([
  '/',
  '/bin',
  '/sbin',
  '/usr',
  '/lib',
  '/lib64',
  '/etc',
  '/var',
  '/boot',
  '/root',
  '/opt',
  '/tmp',
  '/var/tmp',
  '/private',
  '/private/etc',
  '/private/var',
  '/private/tmp',
  '/private/var/tmp',
  '/System',
  '/Library',
  '/Applications',
  '/Volumes',
  '/cores',
]);

const FORBIDDEN_SYSTEM_SUBTREES: readonly string[] = [
  '/proc',
  '/sys',
  '/dev',
  '/run',
  '/var/run',
  '/private/var/run',
];

function stripTrailingSlashes(pathValue: string): string {
  if (pathValue === '/') return '/';
  const stripped = pathValue.replace(/\/+$/, '');
  return stripped || '/';
}

function isPathWithin(child: string, parent: string): boolean {
  const c = stripTrailingSlashes(child);
  const p = stripTrailingSlashes(parent);
  if (c === p) return true;
  if (p === '/') return c.startsWith('/');
  return c.startsWith(`${p}/`);
}

function isAbsoluteOrHomePrefixed(trimmed: string): boolean {
  return isAbsolute(trimmed)
    || trimmed === '~'
    || trimmed.startsWith('~/')
    || (process.platform === 'win32' && trimmed.startsWith('~\\'));
}

function resolveAtomcodeHome(env: NodeJS.ProcessEnv = process.env): string {
  return env.HOME?.trim() ? env.HOME : homedir();
}

function resolveAtomcodePathWithTilde(pathValue: string, nativeEnv: NodeJS.ProcessEnv): string {
  const effectiveHome = resolveAtomcodeHome(nativeEnv);
  if (pathValue === '~') return resolve(effectiveHome);
  if (pathValue.startsWith('~/') || (process.platform === 'win32' && pathValue.startsWith('~\\'))) {
    return resolve(effectiveHome, pathValue.slice(2));
  }
  return resolve(pathValue);
}

function expandPathVariants(rawPath: string, nativeEnv: NodeJS.ProcessEnv): string[] {
  const expanded = resolveAtomcodePathWithTilde(rawPath, nativeEnv);
  const lexical = stripTrailingSlashes(resolve(expanded));
  const canonical = stripTrailingSlashes(canonicalizeDeepestExistingPath(expanded));
  return canonical === lexical ? [lexical] : [lexical, canonical];
}

function extractAddDirsFromExtraArgs(extraArgs?: readonly string[]): string[] {
  const extracted: string[] = [];
  if (!extraArgs?.length) return extracted;
  for (let i = 0; i < extraArgs.length; i++) {
    const arg = extraArgs[i];
    if (typeof arg !== 'string') continue;
    if (arg === '--add-dir') {
      const next = extraArgs[i + 1];
      if (typeof next === 'string' && !next.trimStart().startsWith('-')) {
        extracted.push(next);
        i += 1;
      }
      continue;
    }
    if (arg.startsWith('--add-dir=')) {
      extracted.push(arg.slice('--add-dir='.length));
    }
  }
  return extracted;
}

export interface ResolveAtomcodeAdditionalDirsOptions {
  /** Explicitly supplied additional workspace directories. */
  additionalDirs?: readonly string[];
  /** Optional raw CLI extra args; only `--add-dir <dir>` / `--add-dir=<dir>` are consumed. */
  extraArgs?: readonly string[];
  /** Primary workspace directory (`--cwd`), excluded when redundant. */
  workingDir?: string;
  /** Active AtomCode data root for this launch (never exposed via `--add-dir`). */
  dataDir: string;
  /** Effective child environment used for `~` expansion and home/data root detection. */
  nativeEnv?: NodeJS.ProcessEnv;
  /** Sensitive roots that must never overlap an `--add-dir` target in either direction. */
  sensitiveRoots?: readonly string[];
  /** Denied subtrees that an `--add-dir` target must not equal or fall inside. */
  denyPaths?: readonly string[];
  /** When true, drop entries that do not exist as a directory on disk. */
  requireExistingDirectory?: boolean;
}

/**
 * Sanitize, expand (`~`), canonicalize, security-filter, and deduplicate
 * multi-directory workspace entries forwarded to AtomCode ACP via `--add-dir`
 * (`additionalDirectories`).
 *
 * Security invariants match `resolveQoderAdditionalDirs`:
 * - Rejects empty, control-char/NUL, flag-like (`-...`), relative, or `~other` inputs.
 * - Rejects dangling symlinks and existing non-directories (files, sockets, FIFOs).
 * - Never exposes OS system roots, `/proc`/`/sys`/`/dev`/`/run`, `HOME` (or its
 *   ancestors), host `~/.atomcode`, active `ATOMCODE_HOME`, `~/.botmux`, or any
 *   caller-supplied `sensitiveRoots` / `denyPaths`.
 * - Excludes `workingDir` itself (already passed as `--cwd`) and deduplicates by
 *   canonical path while preserving deterministic order.
 */
export function resolveAtomcodeAdditionalDirs(
  opts: ResolveAtomcodeAdditionalDirsOptions,
): string[] {
  const nativeEnv = opts.nativeEnv ?? process.env;
  const rawCandidates = [
    ...(opts.additionalDirs ?? []),
    ...extractAddDirsFromExtraArgs(opts.extraArgs),
  ];
  if (rawCandidates.length === 0) return [];

  const envHome = resolveAtomcodeHome(nativeEnv);
  const osHome = homedir();
  const homeRoots = new Set<string>([
    ...expandPathVariants(envHome, nativeEnv),
    ...expandPathVariants(osHome, nativeEnv),
  ]);

  const sensitiveRoots = new Set<string>([
    ...expandPathVariants(join(envHome, '.atomcode'), nativeEnv),
    ...expandPathVariants(join(osHome, '.atomcode'), nativeEnv),
    ...expandPathVariants(opts.dataDir, nativeEnv),
    ...expandPathVariants(join(envHome, '.botmux'), nativeEnv),
    ...expandPathVariants(join(osHome, '.botmux'), nativeEnv),
  ]);
  for (const raw of opts.sensitiveRoots ?? []) {
    if (typeof raw !== 'string') continue;
    const trimmed = raw.trim();
    if (!trimmed || CONTROL_CHAR_RE.test(raw) || !isAbsoluteOrHomePrefixed(trimmed)) continue;
    for (const variant of expandPathVariants(trimmed, nativeEnv)) {
      sensitiveRoots.add(variant);
    }
  }

  const denyRoots = new Set<string>();
  for (const raw of opts.denyPaths ?? []) {
    if (typeof raw !== 'string') continue;
    const trimmed = raw.trim();
    if (!trimmed || CONTROL_CHAR_RE.test(raw) || !isAbsoluteOrHomePrefixed(trimmed)) continue;
    for (const variant of expandPathVariants(trimmed, nativeEnv)) {
      denyRoots.add(variant);
    }
  }

  const workingDirVariants = new Set<string>();
  if (typeof opts.workingDir === 'string') {
    const trimmedWd = opts.workingDir.trim();
    if (trimmedWd && !CONTROL_CHAR_RE.test(opts.workingDir) && isAbsoluteOrHomePrefixed(trimmedWd)) {
      for (const variant of expandPathVariants(trimmedWd, nativeEnv)) {
        workingDirVariants.add(variant);
      }
    }
  }

  const seen = new Set<string>();
  const resolved: string[] = [];

  for (const raw of rawCandidates) {
    if (typeof raw !== 'string') continue;
    if (CONTROL_CHAR_RE.test(raw)) continue;
    const trimmed = raw.trim();
    if (!trimmed || trimmed.startsWith('-')) continue;
    if (!isAbsoluteOrHomePrefixed(trimmed)) continue;

    const expanded = resolveAtomcodePathWithTilde(trimmed, nativeEnv);
    if (!isAbsolute(expanded)) continue;

    // Inspect existing filesystem entries without trusting dangling symlinks or files.
    try {
      lstatSync(expanded);
      try {
        const st = statSync(expanded);
        if (!st.isDirectory()) continue;
      } catch {
        // Dangling symlink or unreadable target: fail closed.
        continue;
      }
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code !== 'ENOENT' || opts.requireExistingDirectory === true) continue;
    }

    const lexical = stripTrailingSlashes(resolve(expanded));
    const canonical = stripTrailingSlashes(canonicalizeDeepestExistingPath(expanded));
    const candidateVariants = canonical === lexical ? [lexical] : [lexical, canonical];

    if (candidateVariants.some(v => BROAD_SYSTEM_EXACT_ROOTS.has(v))) continue;
    if (candidateVariants.some(v => FORBIDDEN_SYSTEM_SUBTREES.some(root => isPathWithin(v, root)))) continue;
    if (candidateVariants.some(v => {
      for (const homeRoot of homeRoots) {
        if (isPathWithin(homeRoot, v)) return true;
      }
      return false;
    })) continue;
    if (candidateVariants.some(v => {
      for (const root of sensitiveRoots) {
        if (isPathWithin(v, root) || isPathWithin(root, v)) return true;
      }
      return false;
    })) continue;
    if (candidateVariants.some(v => {
      for (const deny of denyRoots) {
        if (isPathWithin(v, deny)) return true;
      }
      return false;
    })) continue;
    if (candidateVariants.some(v => workingDirVariants.has(v))) continue;

    if (seen.has(canonical)) continue;
    seen.add(canonical);
    resolved.push(canonical);
  }

  return resolved;
}

export interface ResolveAtomcodeLaunchAdditionalDirsOptions {
  sandboxPaths?: { readWrite?: string[]; readOnly?: string[]; deny?: string[] };
  scratchRequested?: boolean;
  home?: string;
  protectedRoots?: ProtectedRoots;
  workingDir?: string;
  dataDir: string;
  nativeEnv?: NodeJS.ProcessEnv;
  sensitiveRoots?: readonly string[];
  denyPaths?: readonly string[];
}

/**
 * Derive validated existing extra workspace directories for an AtomCode worker launch
 * from `sandboxPaths` (combining `readWrite` and `readOnly` while honoring
 * `resolveStoredSandboxPaths`, `deny`, `sensitiveRoots`, and scratch isolation).
 */
export function resolveAtomcodeLaunchAdditionalDirs(
  opts: ResolveAtomcodeLaunchAdditionalDirsOptions,
): string[] {
  if (opts.scratchRequested === true) return [];
  if (!opts.sandboxPaths) return [];
  const home = opts.home ?? resolveAtomcodeHome(opts.nativeEnv ?? process.env);
  const stored = resolveStoredSandboxPaths(opts.sandboxPaths, {
    ...(opts.protectedRoots ? { roots: opts.protectedRoots } : {}),
    home,
  });
  const candidates = [
    ...(stored.lists?.readWrite ?? []),
    ...(stored.lists?.readOnly ?? []),
  ];
  if (candidates.length === 0) return [];

  const denyPaths = [
    ...(opts.sandboxPaths.deny ?? []),
    ...(opts.denyPaths ?? []),
  ];
  const sensitiveRoots = [
    ...(opts.protectedRoots?.botmuxHomes ?? []),
    ...(opts.sensitiveRoots ?? []),
  ];
  return resolveAtomcodeAdditionalDirs({
    additionalDirs: candidates,
    workingDir: opts.workingDir,
    dataDir: opts.dataDir,
    nativeEnv: opts.nativeEnv,
    sensitiveRoots,
    denyPaths,
    requireExistingDirectory: true,
  });
}

export interface ResolveAtomcodeDynamicMcpServersOptions {
  /** Effective environment consulted for `BOTMUX_ATOMCODE_MCP_SERVERS_JSON` and HTTP gateway URL/token. */
  env?: NodeJS.ProcessEnv;
  /** Optional explicit HTTP MCP gateway URL (takes precedence over env). */
  gatewayUrl?: string;
  /** Optional explicit Bearer token for the HTTP MCP gateway (takes precedence over env). */
  gatewayToken?: string;
  /** Optional server name for the injected BotMux HTTP gateway entry (defaults to `'botmux'`). */
  gatewayServerName?: string;
  /** Optional additional dynamic MCP server descriptors to normalize and merge. */
  extraServers?: AtomcodeMcpServersInput;
}

/**
 * Resolve normalized dynamic ACP `mcpServers` for AtomCode (`http` and `stdio`;
 * `sse` strictly rejected). When an HTTP BotMux MCP gateway URL (and optional
 * Bearer token) is provided via options or env (`BOTMUX_MCP_GATEWAY_HTTP_URL` /
 * `BOTMUX_MCP_GATEWAY_URL` + `BOTMUX_MCP_GATEWAY_HTTP_TOKEN` / `BOTMUX_MCP_GATEWAY_TOKEN`),
 * synthesizes the `botmux` HTTP MCP server entry while keeping `<ATOMCODE_HOME>/mcp.json`
 * preseed intact as fallback.
 */
export function resolveAtomcodeDynamicMcpServers(
  opts: ResolveAtomcodeDynamicMcpServersOptions = {},
): AtomcodeAcpMcpServer[] {
  const env = opts.env ?? {};
  const serversByName = new Map<string, AtomcodeAcpMcpServer>();

  const rawEnvJson = env[ATOMCODE_MCP_SERVERS_ENV];
  if (typeof rawEnvJson === 'string' && rawEnvJson.trim() !== '') {
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawEnvJson);
    } catch {
      throw new Error('atomcode_acp_mcp_invalid_json');
    }
    if (!parsed || typeof parsed !== 'object') {
      throw new Error('atomcode_acp_mcp_invalid_input');
    }
    for (const server of normalizeAtomcodeAcpMcpServers(parsed as AtomcodeMcpServersInput)) {
      serversByName.set(server.name, server);
    }
  }

  for (const server of normalizeAtomcodeAcpMcpServers(opts.extraServers)) {
    serversByName.set(server.name, server);
  }

  const rawGatewayUrl = (
    opts.gatewayUrl
    ?? env.BOTMUX_MCP_GATEWAY_HTTP_URL
    ?? env.BOTMUX_MCP_GATEWAY_URL
  )?.trim();
  if (rawGatewayUrl) {
    const rawGatewayToken = (
      opts.gatewayToken
      ?? env.BOTMUX_MCP_GATEWAY_HTTP_TOKEN
      ?? env.BOTMUX_MCP_GATEWAY_TOKEN
    )?.trim();
    const serverName = opts.gatewayServerName?.trim() || 'botmux';
    const [gatewayServer] = normalizeAtomcodeAcpMcpServers([{
      name: serverName,
      type: 'http',
      url: rawGatewayUrl,
      headers: rawGatewayToken
        ? [{ name: 'Authorization', value: `Bearer ${rawGatewayToken}` }]
        : [],
    }]);
    if (gatewayServer) {
      serversByName.set(gatewayServer.name, gatewayServer);
    }
  }

  return [...serversByName.values()];
}

/**
 * Serialize resolved dynamic AtomCode ACP MCP servers into the runner-scrubbed
 * environment variable (`BOTMUX_ATOMCODE_MCP_SERVERS_JSON`), keeping Bearer tokens
 * and headers out of CLI argv (`ps`). Returns `undefined` when no dynamic servers apply.
 */
export function buildAtomcodeDynamicMcpServersEnv(
  opts: ResolveAtomcodeDynamicMcpServersOptions = {},
): Record<string, string> | undefined {
  const servers = resolveAtomcodeDynamicMcpServers(opts);
  if (servers.length === 0) return undefined;
  return { [ATOMCODE_MCP_SERVERS_ENV]: JSON.stringify(servers) };
}

function assertNotSymlinkDataDir(dirPath: string): void {
  try {
    const st = lstatSync(resolve(dirPath));
    if (st.isSymbolicLink()) throw new Error('atomcode_data_dir_symlink_refused');
    if (!st.isDirectory()) throw new Error('invalid_atomcode_data_dir');
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return;
    throw err;
  }
}

/** Resolve the effective AtomCode child env boundary:
 *  baseEnv applies envPolicy filtering; removals affect inherited values only;
 *  explicit per-session/bot `env` wins. */
function effectiveAtomcodeEnv(
  env?: NodeJS.ProcessEnv,
  envUnset?: readonly string[],
  baseEnv: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const inheritedEnv = { ...baseEnv };
  for (const key of envUnset ?? []) delete inheritedEnv[key];
  return { ...inheritedEnv, ...env };
}

function resolveAtomcodeDataDir(
  env?: NodeJS.ProcessEnv,
  envUnset?: readonly string[],
  baseEnv: NodeJS.ProcessEnv = process.env,
): string {
  return atomcodeDataDir(effectiveAtomcodeEnv(env, envUnset, baseEnv));
}

/** Long-lived framed runner reusing a session-scoped native `atomcode acp`
 *  process across turns with automatic idle lease release. Native ACP session
 *  IDs are persisted through the runner control channel and restored via
 *  `session/resume` after idle release or crash/restart. */
export function createAtomcodeAdapter(pathOverride?: string): CliAdapter {
  const rawBin = pathOverride?.trim() || 'atomcode';
  let cachedBin: string | undefined;
  let pinnedDataDir: string | undefined;
  const currentDataDir = () => pinnedDataDir ?? atomcodeDataDir();
  const nativeBin = () => (cachedBin ??= resolveCommandEntry(rawBin));

  return {
    id: 'atomcode',
    mcpGateway: {
      get configPath(): string {
        return pinnedDataDir ? join(pinnedDataDir, 'mcp.json') : atomcodeMcpConfigPath();
      },
      format: 'atomcode-json',
    },
    resolvedBin: process.execPath,
    supportsReadIsolation: true,
    get authPaths() {
      return [currentDataDir()];
    },
    get skillsDir() {
      return join(currentDataDir(), 'skills');
    },
    resolveSkillsDir({ baseEnv, env, envUnset }) {
      return join(resolveAtomcodeDataDir(env, envUnset, baseEnv), 'skills');
    },
    allowExtraArgs: false,
    sandboxExtraExecPaths() {
      const bin = nativeBin();
      return isAbsolute(bin) ? [bin] : [];
    },
    versionCommand() {
      return { bin: nativeBin(), args: ['--version'] };
    },
    buildArgs({
      resume,
      resumeSessionId,
      workingDir,
      model,
      reasoningEffort,
      disableCliBypass,
      turnTimeoutMs,
      forkSession,
      promptInjection,
      readIsolation,
      additionalDirs,
      extraArgs,
      baseEnv,
      env,
      envUnset,
    }) {
      pinnedDataDir = undefined;
      if (resume && forkSession) {
        throw new Error('AtomCode ACP does not support session forks; create a new topic instead.');
      }
      // Under read isolation, ATOMCODE_HOME is pinned to <BOT_HOME>/atomcode by the
      // worker and must not be stripped by a per-bot envUnset entry.
      const effectiveUnset = readIsolation
        ? envUnset?.filter(key => key !== 'ATOMCODE_HOME')
        : envUnset;
      // Resolve through the same env boundary as the worker child (baseEnv
      // carries envPolicy filtering; envUnset removes inherited values; an
      // explicit per-session/bot `env` entry wins). The zero-injection guard
      // runs before spawn on the effective skills dir; the resolved dir is then
      // pinned for authPaths / mcpGateway / skillsDir via pinnedDataDir.
      const nativeEnv = effectiveAtomcodeEnv(env, effectiveUnset, baseEnv);
      const nextDataDir = atomcodeDataDir(nativeEnv);
      assertNotSymlinkDataDir(nextDataDir);
      if (promptInjection === 'none') {
        assertNoGlobalBotmuxSkills(join(canonicalizeDeepestExistingPath(nextDataDir), 'skills'));
      }
      mkdirSync(nextDataDir, { recursive: true });
      assertNotSymlinkDataDir(nextDataDir);
      // Inside bwrap, authPaths are bound at their canonical realpath. Passing the
      // canonical parent + leaf ensures ATOMCODE_HOME resolves on symlinked homes
      // without following a symlinked config directory leaf.
      const dataDir = canonicalizeParentPreservingLeaf(nextDataDir);
      pinnedDataDir = dataDir;
      const args = [
        runnerArgv0('atomcode-runner', resolveRunnerPath('atomcode-runner.js', {
          testOverrideEnv: 'BOTMUX_TEST_ATOMCODE_RUNNER_PATH',
          fallback: 'dist',
        })),
        '--atomcode-bin', nativeBin(),
        '--data-dir', dataDir,
      ];
      if (workingDir) args.push('--cwd', workingDir);
      const resolvedAddDirs = resolveAtomcodeAdditionalDirs({
        additionalDirs,
        extraArgs,
        workingDir,
        dataDir,
        nativeEnv,
      });
      for (const dir of resolvedAddDirs) args.push('--add-dir', dir);
      if (resume && resumeSessionId) args.push('--native-session-id', resumeSessionId);
      if (model?.trim()) args.push('--model', model.trim());
      if (reasoningEffort) args.push('--effort', reasoningEffort);
      args.push('--permission', disableCliBypass ? 'smart' : 'full');
      if (turnTimeoutMs && turnTimeoutMs > 0) args.push('--turn-timeout-ms', String(turnTimeoutMs));
      return args;
    },
    resumeRequiresCliSessionId: true,
    checkResumeTargetExists({ cliSessionId, workingDir, dataDir: explicitDataDir, env }) {
      return atomcodeResumeTargetExists({ cliSessionId, workingDir, dataDir: explicitDataDir, env });
    },
    listResumableSessions({ limit, exclude, env, targetId }) {
      return discoverAtomcodeSessions({ limit, exclude, env, targetId });
    },
    buildResumeCommand({ cliSessionId }) {
      if (!cliSessionId) return null;
      // ACP wire IDs carry an `acp-` prefix; interactive `atomcode resume` expects the bare native ID.
      const nativeId = cliSessionId.replace(/^acp-/, '');
      return `atomcode resume '${nativeId.replace(/'/g, "'\\''")}'`;
    },
    buildResumeCommandEnv({ env, envUnset }) {
      const inheritedEnv = { ...process.env };
      for (const key of envUnset ?? []) delete inheritedEnv[key];
      const nativeEnv = { ...inheritedEnv, ...env };
      // Pin only an explicitly configured home. The default remains portable, and
      // unrelated per-bot values (which may contain credentials) never enter the command.
      if (!nativeEnv.ATOMCODE_HOME?.trim()) return undefined;
      return { ATOMCODE_HOME: atomcodeDataDir(nativeEnv) };
    },
    buildResumeCommandEnvUnset({ env, envUnset }) {
      if (env?.ATOMCODE_HOME?.trim()) return undefined;
      return envUnset?.includes('ATOMCODE_HOME') || (env && 'ATOMCODE_HOME' in env)
        ? ['ATOMCODE_HOME']
        : undefined;
    },
    writeInput(pty, content, context) {
      return writeRunnerInput(
        pty,
        '::botmux-atomcode:',
        content,
        undefined,
        context?.turnId,
        undefined,
        undefined,
        context?.dispatchAttempt,
        // Match atomcode-runner's MAX_INPUT_FRAME_BYTES so an oversized turn is
        // rejected at the write boundary with its turn identity intact.
        RUNNER_INPUT_MAX_LINE_BYTES,
      );
    },
    runnerFramedInput: true,
    reliableTurnTerminal: true,
    supportsTypeAhead: false,
    supportsProgramStatus: true,
    readyPattern: /^›\r?$/m,
    staticBusyPattern: /\[AtomCode\] running…/,
    staticBusyClearPattern: /^›\r?$/m,
    deferFirstPromptTimeoutUntilReady: true,
    systemHints: BOTMUX_SHELL_HINTS,
    altScreen: false,
    modelChoices: CLI_MODEL_CHOICES.atomcode,
    detectModelCapabilities(options) {
      return detectAtomcodeModelCapabilities(options);
    },
    detectModels(options) {
      return detectAtomcodeModels(options);
    },
  };
}
