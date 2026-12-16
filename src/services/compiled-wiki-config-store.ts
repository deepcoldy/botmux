import { realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { getBot, getLoadedConfigPath } from '../bot-registry.js';
import { config } from '../config.js';
import { resolveBotsConfigFile } from '../core/config-dir.js';
import {
  protectedMcpHomePaths,
  type ProtectedMcpCapabilityConfigMap,
} from '../core/protected-mcp-capabilities.js';
import {
  normalizeCompiledWikiConfig,
  validateCompiledWikiHostRoot,
  type CompiledWikiConfig,
} from '../core/wiki/index.js';
import { readGlobalConfig } from '../global-config.js';
import { rmwBotEntry } from './config-store.js';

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
    loadedBotsConfigPath?: string;
    protectedMcpCapabilities?: ProtectedMcpCapabilityConfigMap;
    extraDenyRoots?: readonly string[];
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
    const extraDenyRoots = resolveCompiledWikiHostDenyRoots({
      homeDir,
      dataDir: opts?.dataDir ?? config.session.dataDir,
      loadedBotsConfigPath: opts?.loadedBotsConfigPath ?? (getLoadedConfigPath() ?? resolveBotsConfigFile()),
      sandboxDenyPaths: bot.config.sandboxPaths?.deny,
      readDenyExtraPaths: bot.config.readDenyExtraPaths,
      protectedMcpCapabilities: globalProtectedMcp,
      extraDenyRoots: opts?.extraDenyRoots,
    });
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
  return { ok: true, compiledWiki: normalized };
}
