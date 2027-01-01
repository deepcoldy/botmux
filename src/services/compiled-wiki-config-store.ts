import { closeSync, constants, existsSync, fstatSync, openSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { getBot, getLoadedConfigPath, loadBotConfigs } from '../bot-registry.js';
import { createCliAdapterSync, resolveEffectiveCliId } from '../adapters/cli/registry.js';
import { retiredCli } from '../adapters/cli/retired-cli.js';
import { config } from '../config.js';
import { resolveBotsConfigFile } from '../core/config-dir.js';
import {
  normalizeProtectedMcpCapabilities,
  protectedMcpHomePaths,
  type ProtectedMcpCapabilityConfigMap,
} from '../core/protected-mcp-capabilities.js';
import {
  normalizeCompiledWikiConfig,
  validateCompiledWikiHostRoot,
  type CompiledWikiConfig,
} from '../core/wiki/index.js';
import { collectCompiledWikiCliCredentialRoots } from '../core/wiki/cli-credential-roots.js';
import { readGlobalConfig } from '../global-config.js';
import { readBoundedFileSync } from '../utils/bounded-file.js';
import { rmwBotEntry } from './config-store.js';

const GLOBAL_COMPILED_WIKI_MAX_BYTES = 2 * 1024 * 1024;

export type GlobalCompiledWikiStatus =
  | {
      status: 'ok';
      compiledWiki?: CompiledWikiConfig;
      protectedMcpCapabilities?: ProtectedMcpCapabilityConfigMap;
    }
  | { status: 'missing'; compiledWiki?: undefined; protectedMcpCapabilities?: undefined }
  | { status: 'unreadable'; compiledWiki?: undefined; protectedMcpCapabilities?: undefined };

/**
 * Tri-state reader for the host global config (`BOTMUX_GLOBAL_CONFIG_FILE` or
 * `<homeDir>/.botmux/config.json`) distinguishing `ok`, `missing` (`ENOENT` /
 * `ENOTDIR`), and `unreadable` (invalid env path, permission error, oversized,
 * non-regular file, or malformed JSON).
 */
export function readGlobalCompiledWikiStatus(opts?: {
  homeDir?: string;
  maxBytes?: number;
}): GlobalCompiledWikiStatus {
  const configured = process.env.BOTMUX_GLOBAL_CONFIG_FILE?.trim();
  let configPath: string;
  if (configured) {
    if (!isAbsolute(configured)) return { status: 'unreadable' };
    configPath = configured;
  } else {
    configPath = join(opts?.homeDir ?? homedir(), '.botmux', 'config.json');
  }

  let fd: number;
  try {
    fd = openSync(configPath, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return { status: 'missing' };
    return { status: 'unreadable' };
  }

  let buf: Buffer | undefined;
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) return { status: 'unreadable' };
    buf = readBoundedFileSync(fd, opts?.maxBytes ?? GLOBAL_COMPILED_WIKI_MAX_BYTES);
  } catch {
    return { status: 'unreadable' };
  } finally {
    closeSync(fd);
  }
  if (!buf) return { status: 'unreadable' };

  try {
    const parsed: unknown = JSON.parse(buf.toString('utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { status: 'unreadable' };
    }
    const record = parsed as Record<string, unknown>;
    return {
      status: 'ok',
      compiledWiki: normalizeCompiledWikiConfig(record.compiledWiki),
      protectedMcpCapabilities: normalizeProtectedMcpCapabilities(record.protectedMcpCapabilities),
    };
  } catch {
    return { status: 'unreadable' };
  }
}

function isHomeOrRootOrAncestor(candidate: string, homeDir: string): boolean {
  const norm = (p: string): string => {
    try { return realpathSync(p); } catch { return resolve(p); }
  };
  const resolvedHome = resolve(homeDir);
  const canonicalHome = norm(resolvedHome);
  const abs = resolve(candidate);
  const canon = norm(abs);
  for (const target of [abs, canon]) {
    if (target === '/' || target === resolvedHome || target === canonicalHome) return true;
    for (const h of [resolvedHome, canonicalHome]) {
      if (h.startsWith(target === '/' ? '/' : `${target}/`)) return true;
    }
  }
  return false;
}

function collectProtectedMcpDenyRoots(
  homeDir: string,
  capabilities: ProtectedMcpCapabilityConfigMap | undefined,
): string[] {
  if (!capabilities) return [];
  const relativePaths: string[] = [];
  for (const capability of Object.values(capabilities)) {
    if (capability?.secret?.path) {
      relativePaths.push(capability.secret.path);
    }
    if (Array.isArray(capability?.isolation?.protectedHomePaths)) {
      relativePaths.push(...capability.isolation.protectedHomePaths);
    }
  }
  if (relativePaths.length === 0) return [];
  return protectedMcpHomePaths(homeDir, { protectedHomePaths: relativePaths });
}

/**
 * Builds host-side deny roots aligned with worker-side wiki pointer containment:
 * `~/.botmux`, `~/.local/share/bytedcli`, active session dataDir (and its parent
 * when not home/root, else `<parent>/bots`), active `bots.json` path (and its
 * parent when not home/root), global protected MCP secret/isolation paths,
 * per-bot sandbox deny lists, and any caller-provided extra deny roots.
 */
export function resolveCompiledWikiHostDenyRoots(opts?: {
  homeDir?: string;
  dataDir?: string;
  loadedBotsConfigPath?: string;
  sandboxDenyPaths?: readonly string[];
  readDenyExtraPaths?: readonly string[];
  protectedMcpCapabilities?: ProtectedMcpCapabilityConfigMap;
  extraDenyRoots?: readonly string[];
}): string[] {
  const home = opts?.homeDir ?? homedir();
  const resolvedHome = resolve(home);
  const roots = new Set<string>([
    join(resolvedHome, '.botmux'),
    join(resolvedHome, '.local', 'share', 'bytedcli'),
  ]);
  const addNonAncestorDir = (dir: string): void => {
    if (!isHomeOrRootOrAncestor(dir, home)) roots.add(dir);
  };
  if (opts?.dataDir) {
    roots.add(opts.dataDir);
    const botmuxHomeDir = dirname(opts.dataDir);
    if (!isHomeOrRootOrAncestor(botmuxHomeDir, home)) {
      roots.add(botmuxHomeDir);
    } else {
      roots.add(join(botmuxHomeDir, 'bots'));
    }
  }
  if (opts?.loadedBotsConfigPath) {
    roots.add(opts.loadedBotsConfigPath);
    addNonAncestorDir(dirname(opts.loadedBotsConfigPath));
  }
  const protectedMcpRoots = collectProtectedMcpDenyRoots(home, opts?.protectedMcpCapabilities);
  for (const list of [
    opts?.sandboxDenyPaths,
    opts?.readDenyExtraPaths,
    protectedMcpRoots,
    opts?.extraDenyRoots,
  ]) {
    if (!list) continue;
    for (const raw of list) {
      if (typeof raw === 'string' && raw.trim().length > 0) roots.add(raw.trim());
    }
  }
  return [...roots];
}

type CompiledWikiHostDenyOptions = NonNullable<Parameters<typeof resolveCompiledWikiHostDenyRoots>[0]>;

function isUnanchoredRelativeDeny(raw: string): boolean {
  const trimmed = raw.trim();
  return trimmed.length > 0 && trimmed !== '~' && !trimmed.startsWith('~/') && !isAbsolute(trimmed);
}

/**
 * Dashboard has no single session cwd. Reject relative deny entries rather than
 * silently resolving them against the Dashboard process cwd. Absolute adapter
 * and per-bot credential roots are collected from the SAME structural source as
 * the worker, across all configured CLIs so a global/per-bot wiki cannot expose
 * another CLI's custom profile.
 */
export function resolveDashboardCompiledWikiHostDenyRoots(
  opts?: CompiledWikiHostDenyOptions,
): string[] | undefined {
  const configPath = opts?.loadedBotsConfigPath ?? getLoadedConfigPath() ?? resolveBotsConfigFile();
  let bots: ReturnType<typeof loadBotConfigs>;
  try {
    bots = loadBotConfigs();
  } catch {
    // A not-yet-created config is a valid empty fleet; an unreadable/corrupt
    // existing config is inconclusive and must not drop credential boundaries.
    if (existsSync(configPath)) return undefined;
    bots = [];
  }

  const roots = resolveCompiledWikiHostDenyRoots(opts);
  const relativeLists: Array<readonly string[] | undefined> = [
    opts?.sandboxDenyPaths,
    opts?.readDenyExtraPaths,
    opts?.extraDenyRoots,
  ];
  for (const bot of bots) {
    relativeLists.push(bot.sandboxPaths?.deny, bot.readDenyExtraPaths);
  }
  if (relativeLists.some(list => list?.some(isUnanchoredRelativeDeny))) return undefined;

  try {
    for (const bot of bots) {
      // Disabled rows deliberately survive the loader as raw-slot placeholders.
      // Their removed adapters must not be constructed for credential planning.
      if (retiredCli(bot.cliId)) continue;
      const cfg = bot;
      const adapter = createCliAdapterSync(
        resolveEffectiveCliId(cfg.cliId, cfg.dshRuntime),
        cfg.cliPathOverride,
        { configDir: cfg.cliConfigDir },
      );
      const credentialRoots = collectCompiledWikiCliCredentialRoots({
        cliConfigDir: cfg.cliConfigDir,
        env: cfg.env,
        claudeDataDir: adapter.claudeDataDir,
        authPaths: adapter.authPaths,
        spawnEnv: adapter.spawnEnv,
      });
      if (credentialRoots.some(isUnanchoredRelativeDeny)) return undefined;
      roots.push(...credentialRoots);
    }
  } catch {
    return undefined;
  }
  return [...new Set(roots)];
}

export interface BotCompiledWikiChangedEvent {
  larkAppId: string;
  previous: CompiledWikiConfig | null;
  next: CompiledWikiConfig | null;
  phase: 'before' | 'after';
  homeDir: string;
  dataDir: string;
  stateDir?: string;
  lockWaitMs?: number;
  wikiLockHeld?: boolean;
  stateLockHeld?: boolean;
}

export type BotCompiledWikiChangedListener = (
  event: BotCompiledWikiChangedEvent,
) => void | Promise<void>;

export interface BotCompiledWikiTransitionContext {
  larkAppId: string;
  previous: CompiledWikiConfig | null;
  next: CompiledWikiConfig | null;
  homeDir: string;
  dataDir: string;
  stateDir?: string;
  lockWaitMs?: number;
  wikiLockHeld?: boolean;
  stateLockHeld?: boolean;
}

export type BotCompiledWikiTransitionWrapper = <T>(
  ctx: BotCompiledWikiTransitionContext,
  proceed: () => Promise<T>,
) => Promise<T>;

const botCompiledWikiChangedListeners = new Set<BotCompiledWikiChangedListener>();
const botCompiledWikiTransitionWrappers = new Set<BotCompiledWikiTransitionWrapper>();

/**
 * Registers an around-hook transaction wrapper invoked whenever a bot's
 * `compiledWiki` root changes via `updateBotCompiledWikiConfig`. Allows the
 * memory subsystem to abort in-flight compiles and hold `wikiLock(oldRoot)`
 * across the entire `rmwBotEntry` transaction without lock-order inversion.
 */
export function registerBotCompiledWikiTransitionWrapper(
  wrapper: BotCompiledWikiTransitionWrapper,
): () => void {
  botCompiledWikiTransitionWrappers.add(wrapper);
  return () => {
    botCompiledWikiTransitionWrappers.delete(wrapper);
  };
}

/**
 * Registers a listener invoked whenever a bot's `compiledWiki` binding changes
 * via `updateBotCompiledWikiConfig` (covering both `/api/bot-memory/*` and the
 * legacy `PUT /api/bot-compiled-wiki` route).
 */
export function onBotCompiledWikiChanged(listener: BotCompiledWikiChangedListener): () => void {
  botCompiledWikiChangedListeners.add(listener);
  return () => {
    botCompiledWikiChangedListeners.delete(listener);
  };
}

export async function notifyBotCompiledWikiChanged(event: BotCompiledWikiChangedEvent): Promise<void> {
  for (const listener of [...botCompiledWikiChangedListeners]) {
    await listener(event);
  }
}

async function runWithCompiledWikiTransitionWrappers<T>(
  ctx: BotCompiledWikiTransitionContext,
  proceed: () => Promise<T>,
): Promise<T> {
  const wrappers = [...botCompiledWikiTransitionWrappers];
  const invoke = (idx: number): Promise<T> => {
    if (idx >= wrappers.length) return proceed();
    return wrappers[idx]!(ctx, () => invoke(idx + 1));
  };
  return invoke(0);
}

/**
 * Dashboard-only per-bot `compiledWiki` writer. Deliberately excluded from
 * `bot-config-store.ts`'s `CONFIG_FIELDS`: remote chat `/config set` cannot
 * point a bot at arbitrary host filesystem paths.
 */
export async function updateBotCompiledWikiConfig(
  larkAppId: string,
  raw: unknown,
  opts?: {
    homeDir?: string;
    dataDir?: string;
    stateDir?: string;
    lockWaitMs?: number;
    loadedBotsConfigPath?: string;
    protectedMcpCapabilities?: ProtectedMcpCapabilityConfigMap;
    extraDenyRoots?: readonly string[];
    wikiLockHeld?: boolean;
    stateLockHeld?: boolean;
  },
): Promise<{ ok: true; compiledWiki: CompiledWikiConfig | null } | { ok: false; reason: string }> {
  let candidate: unknown;
  if (raw === null) {
    candidate = null;
  } else if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    const obj = raw as Record<string, unknown>;
    if (Object.prototype.hasOwnProperty.call(obj, 'compiledWiki')) {
      if (Object.keys(obj).length !== 1) {
        return { ok: false, reason: 'invalid_compiled_wiki' };
      }
      candidate = obj.compiledWiki;
    } else {
      candidate = obj;
    }
  } else {
    return { ok: false, reason: 'invalid_compiled_wiki' };
  }

  let normalized: CompiledWikiConfig | null = null;
  if (candidate !== null) {
    const parsed = normalizeCompiledWikiConfig(candidate, { strictBounds: true });
    if (!parsed) {
      return { ok: false, reason: 'invalid_compiled_wiki' };
    }
    normalized = parsed;
  }

  let bot: ReturnType<typeof getBot>;
  try { bot = getBot(larkAppId); }
  catch { return { ok: false, reason: 'bot_not_registered' }; }

  if (normalized) {
    const homeDir = opts?.homeDir ?? homedir();
    let globalProtectedMcp = opts?.protectedMcpCapabilities;
    if (globalProtectedMcp === undefined) {
      try {
        globalProtectedMcp = readGlobalConfig().protectedMcpCapabilities;
      } catch {
        globalProtectedMcp = undefined;
      }
    }
    const extraDenyRoots = resolveDashboardCompiledWikiHostDenyRoots({
      homeDir,
      dataDir: opts?.dataDir ?? config.session.dataDir,
      loadedBotsConfigPath: opts?.loadedBotsConfigPath ?? (getLoadedConfigPath() ?? resolveBotsConfigFile()),
      sandboxDenyPaths: bot.config.sandboxPaths?.deny,
      readDenyExtraPaths: bot.config.readDenyExtraPaths,
      protectedMcpCapabilities: globalProtectedMcp,
      extraDenyRoots: opts?.extraDenyRoots,
    });
    if (!extraDenyRoots) return { ok: false, reason: 'invalid_compiled_wiki' };
    const hostCheck = validateCompiledWikiHostRoot(normalized.root, {
      homeDir,
      extraDenyRoots,
    });
    if (!hostCheck.ok) {
      return {
        ok: false,
        reason: hostCheck.reason === 'wiki_root_denied'
          ? 'compiled_wiki_denied_root'
          : 'invalid_compiled_wiki',
      };
    }
  }

  const effectiveHomeDir = opts?.homeDir ?? homedir();
  const effectiveDataDir = opts?.dataDir ?? config.session.dataDir;

  const executeWrite = async (wrappedByHooks: boolean): Promise<
    { ok: true; compiledWiki: CompiledWikiConfig | null } | { ok: false; reason: string }
  > => {
    // R3-P1-03: Read live `previous` and evaluate `rootChanged` strictly INSIDE the lock.
    const previous = bot.config.compiledWiki ? { ...bot.config.compiledWiki } : null;
    const rootChanged = (previous?.root ?? null) !== (normalized?.root ?? null);
    const effectiveWikiLockHeld = opts?.wikiLockHeld === true || wrappedByHooks;
    const effectiveStateLockHeld = opts?.stateLockHeld === true || wrappedByHooks;

    if (rootChanged) {
      await notifyBotCompiledWikiChanged({
        larkAppId,
        previous,
        next: normalized ? { ...normalized } : null,
        phase: 'before',
        homeDir: effectiveHomeDir,
        dataDir: effectiveDataDir,
        stateDir: opts?.stateDir,
        lockWaitMs: opts?.lockWaitMs,
        wikiLockHeld: effectiveWikiLockHeld,
        stateLockHeld: effectiveStateLockHeld,
      });
    }

    const result = await rmwBotEntry(larkAppId, entry => {
      if (normalized) {
        entry.compiledWiki = normalized;
      } else {
        delete entry.compiledWiki;
      }
      return { write: true, result: undefined };
    });
    if (!result.ok) return { ok: false, reason: result.reason };

    if (normalized) {
      bot.config.compiledWiki = normalized;
    } else {
      delete bot.config.compiledWiki;
    }

    if (rootChanged) {
      await notifyBotCompiledWikiChanged({
        larkAppId,
        previous,
        next: normalized ? { ...normalized } : null,
        phase: 'after',
        homeDir: effectiveHomeDir,
        dataDir: effectiveDataDir,
        stateDir: opts?.stateDir,
        lockWaitMs: opts?.lockWaitMs,
        wikiLockHeld: effectiveWikiLockHeld,
        stateLockHeld: effectiveStateLockHeld,
      });
    }
    return { ok: true, compiledWiki: normalized };
  };

  // R3-P1-03: Unconditionally invoke registered transition wrappers whenever locks are not
  // already held, avoiding any stale pre-lock `previous` / `rootChanged` decision.
  if ((!opts?.wikiLockHeld || !opts?.stateLockHeld) && botCompiledWikiTransitionWrappers.size > 0) {
    const initialPrevious = bot.config.compiledWiki ? { ...bot.config.compiledWiki } : null;
    return runWithCompiledWikiTransitionWrappers(
      {
        larkAppId,
        previous: initialPrevious,
        next: normalized ? { ...normalized } : null,
        homeDir: effectiveHomeDir,
        dataDir: effectiveDataDir,
        stateDir: opts?.stateDir,
        lockWaitMs: opts?.lockWaitMs,
        wikiLockHeld: opts?.wikiLockHeld === true,
        stateLockHeld: opts?.stateLockHeld === true,
      },
      () => executeWrite(true),
    );
  }
  return executeWrite(false);
}
