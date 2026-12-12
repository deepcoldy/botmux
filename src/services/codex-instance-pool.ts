import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { homedir } from 'node:os';
import { createHash } from 'node:crypto';
import { selectWeighted } from '../utils/weighted-choice.js';
import type { BotConfig } from '../bot-registry.js';
import type { Session } from '../types.js';
import { resolveCliRuntime, snapshotCliRuntime, runtimePathOverride } from '../adapters/cli/runtime.js';
import { expandHomePath } from '../utils/working-dir.js';

export type SessionCreationSource = 'ordinary-feishu' | 'schedule' | 'http' | 'workflow' | 'other' | 'fork' | 'external';
export interface CodexInstanceConfig { id: string; codexHome: string; enabled?: boolean; weight?: number }
export interface CodexInstancePool {
  enabled: boolean;
  defaultInstanceId: string;
  scope: 'ordinary-feishu';
  strategy: 'random';
  instances: CodexInstanceConfig[];
}
export interface SessionCliInstanceBindingV1 {
  version: 1;
  source: 'pool' | 'legacy' | 'default' | 'goal';
  instanceId: string | null;
  cliId: 'codex';
  codexHome: string;
  authMode: 'isolated' | 'shared' | 'global';
}

function invalid(detail: string): never { throw new Error(`codexInstancePool: ${detail}`); }
function pathSyntax(path: unknown): asserts path is string {
  if (typeof path !== 'string' || !isAbsolute(path) || path !== path.trim()
      || /[\0\r\n$~]/.test(path) || path.split(sep).includes('..')) invalid('codexHome must be an explicit absolute path');
}
/** Legacy cliConfigDir/codexProfileHome values may legitimately contain literal
 *  `$` or embedded `~` (accepted by normalizeCliConfigDir); keep strict `$`/`~`
 *  rejection on explicit pool/default/goal homes while preventing migration from
 *  aborting an entire bot startup over an existing valid legacy directory. */
function legacyPathSyntax(path: unknown): asserts path is string {
  if (typeof path !== 'string' || !isAbsolute(path) || path !== path.trim()
      || /[\0\r\n]/.test(path) || path.split(sep).includes('..')) invalid('codexHome must be an explicit absolute path');
}
function overlap(a: string, b: string): boolean {
  const r = relative(a, b);
  return r === '' || (!r.startsWith(`..${sep}`) && r !== '..' && !isAbsolute(r));
}

/** Shared by config loading, config writers, management, and admission. No filesystem writes. */
export function normalizeCodexInstancePool(raw: unknown, bot: Partial<BotConfig>): CodexInstancePool | undefined {
  if (raw === undefined) return undefined;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) invalid('expected an object');
  const p = raw as CodexInstancePool;
  if (p.enabled && bot.codexProfile) invalid('random instance selection cannot be combined with codexProfile');
  if (bot.backendType === 'hc') invalid("the hc backend cannot yet prove a reused pane's instance binding before attaching; use backendType tmux");
  if (process.platform === 'win32' || bot.cliId !== 'codex' || bot.backendType !== 'tmux'
      || bot.wrapperCli || bot.sandbox || bot.readIsolation || bot.existingAppServer
      || (bot.env && Object.keys(bot.env).length)) invalid('requires local Codex + tmux, without wrapper, env, sandbox, readIsolation or external app server');
  if (typeof p.enabled !== 'boolean' || p.scope !== 'ordinary-feishu' || p.strategy !== 'random') invalid('enabled, scope=ordinary-feishu and strategy=random are required');
  if (!Array.isArray(p.instances) || !p.instances.length) invalid('instances must not be empty');
  const ids = new Set<string>();
  const paths: string[] = [];
  let total = 0;
  for (const entry of p.instances) {
    if (!entry || typeof entry.id !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(entry.id) || ids.has(entry.id)) invalid('instance IDs must be unique safe identifiers');
    ids.add(entry.id);
    pathSyntax(entry.codexHome);
    let path = resolve(entry.codexHome);
    try { path = realpathSync(path); } catch { /* management may initialize it later */ }
    if (paths.some(other => overlap(path, other) || overlap(other, path))) invalid('instance homes must be distinct and non-nested');
    paths.push(path);
    if (entry.enabled !== undefined && typeof entry.enabled !== 'boolean') invalid(`instance ${entry.id}: enabled must be boolean`);
    const weight = entry.weight === undefined ? 1 : entry.weight;
    if (!Number.isSafeInteger(weight) || weight <= 0) invalid(`instance ${entry.id}: weight must be a positive safe integer`);
    total += weight;
    if (!Number.isSafeInteger(total)) invalid('total weight exceeds safe integer range');
  }
  if (!ids.has(p.defaultInstanceId)) invalid('defaultInstanceId must reference an instance');
  return { enabled: p.enabled, defaultInstanceId: p.defaultInstanceId, scope: p.scope, strategy: p.strategy,
    instances: p.instances.map(i => ({ id: i.id, codexHome: i.codexHome, enabled: i.enabled ?? true, weight: i.weight ?? 1 })) };
}

/** Strict read-only preflight. Error text never contains credential contents. */
export function validateCodexInstanceHome(path: string, options: { requireAuth?: boolean } = {}): string {
  pathSyntax(path);
  try {
    const stat = lstatSync(path);
    if (!stat.isDirectory() || stat.isSymbolicLink() || (stat.mode & 0o077)
        || (process.getuid && stat.uid !== process.getuid())) invalid('home must be an owned private directory (0700)');
    const canonical = realpathSync(path);
    for (const name of ['auth.json', 'config.toml']) {
      const file = join(canonical, name);
      let s;
      try { s = lstatSync(file); }
      catch (error) {
        if (name === 'auth.json' && options.requireAuth === false && (error as NodeJS.ErrnoException).code === 'ENOENT') continue;
        throw error;
      }
      if (!s.isFile() || s.isSymbolicLink() || s.nlink !== 1 || (s.mode & 0o077)
          || (process.getuid && s.uid !== process.getuid())) invalid(`${name} must be an owned private regular file (0600)`);
    }
    const config = readFileSync(join(canonical, 'config.toml'), 'utf8');
    // The setting belongs to TOML's root table. Requiring the explicit root
    // setting avoids shared OS keychain credentials and implicit fallback.
    const root = config.split(/^\s*\[/m, 1)[0];
    if (!/^\s*cli_auth_credentials_store\s*=\s*["']file["']\s*(?:#.*)?$/m.test(root)) invalid('config.toml must set root cli_auth_credentials_store = "file"');
    if (options.requireAuth !== false) {
      const auth = JSON.parse(readFileSync(join(canonical, 'auth.json'), 'utf8')) as { tokens?: { access_token?: unknown }; OPENAI_API_KEY?: unknown };
      const nonemptyString = (value: unknown) => typeof value === 'string' && value.trim().length > 0;
      if (!auth || (!nonemptyString(auth.tokens?.access_token) && !nonemptyString(auth.OPENAI_API_KEY))) invalid('auth.json has no credential structure');
    }
    return canonical;
  } catch (error) {
    if (error instanceof Error && error.message.startsWith('codexInstancePool:')) throw error;
    invalid('home/config/credential is missing, unreadable or malformed');
  }
}

/**
 * Read-only admission for an explicit `botmux goal run --codex-home`.
 *
 * Goal homes are prepared outside Botmux and may intentionally share one
 * mode-0600 auth file through a symlink.  Keep that exception narrower than
 * the ordinary instance-pool contract: the home itself and config must remain
 * owned private objects, and the resolved auth target must be an owned private
 * regular file.  No file is created or copied here.
 */
export function validateCodexGoalHome(path: string): string {
  pathSyntax(path);
  try {
    const stat = lstatSync(path);
    if (!stat.isDirectory() || stat.isSymbolicLink() || (stat.mode & 0o077)
        || (process.getuid && stat.uid !== process.getuid())) invalid('goal home must be an owned private directory (0700)');
    const canonical = realpathSync(path);
    const configPath = join(canonical, 'config.toml');
    const config = lstatSync(configPath);
    if (!config.isFile() || config.isSymbolicLink() || config.nlink !== 1 || (config.mode & 0o077)
        || (process.getuid && config.uid !== process.getuid())) invalid('goal config.toml must be an owned private regular file (0600)');
    const authPath = join(canonical, 'auth.json');
    const authLink = lstatSync(authPath);
    const authTargetPath = authLink.isSymbolicLink() ? realpathSync(authPath) : authPath;
    const auth = lstatSync(authTargetPath);
    if (!auth.isFile() || auth.isSymbolicLink() || auth.nlink !== 1 || (auth.mode & 0o077)
        || (process.getuid && auth.uid !== process.getuid())) invalid('goal auth.json target must be an owned private regular file (0600)');
    const parsed = JSON.parse(readFileSync(authTargetPath, 'utf8')) as { tokens?: { access_token?: unknown }; OPENAI_API_KEY?: unknown };
    const nonempty = (value: unknown): boolean => typeof value === 'string' && value.trim().length > 0;
    if (!parsed || (!nonempty(parsed.tokens?.access_token) && !nonempty(parsed.OPENAI_API_KEY))) {
      invalid('goal auth.json has no credential structure');
    }
    return canonical;
  } catch (error) {
    if (error instanceof Error && error.message.startsWith('codexInstancePool:')) throw error;
    invalid('goal home/config/credential is missing, unreadable or malformed');
  }
}

export function selectWeightedCodexInstance<T extends { weight?: number }>(instances: readonly T[], rng = Math.random): T {
  if (!instances.length) invalid('no eligible random instances');
  return selectWeighted(instances, rng, 'codexInstancePool');
}

const configuredBots = new Map<string, BotConfig>();
export function registerCodexInstanceBot(bot: BotConfig): void {
  normalizeCodexInstancePool(bot.codexInstancePool, bot);
  configuredBots.set(bot.larkAppId, bot);
}
export function configuredCodexInstanceBot(appId?: string): BotConfig | undefined { return appId ? configuredBots.get(appId) : undefined; }
export function clearCodexInstanceBots(): void { configuredBots.clear(); }

export function validateCodexInstanceRoster(bots: readonly Partial<BotConfig>[]): void {
  const homes: Array<{ appId?: string; path: string }> = [];
  for (const bot of bots) {
    const pool = normalizeCodexInstancePool(bot.codexInstancePool, bot);
    for (const instance of pool?.instances ?? []) {
      let path = resolve(instance.codexHome);
      try { path = realpathSync(path); } catch { /* explicit init can follow */ }
      if (homes.some(other => other.appId !== bot.larkAppId && (overlap(path, other.path) || overlap(other.path, path)))) invalid('different bots must not share or nest instance homes');
      homes.push({ appId: bot.larkAppId, path });
    }
  }
}

/** Called synchronously while the daemon owns the routing-key creation lock. */
export function newSessionCodexInstanceState(bot: BotConfig, source: SessionCreationSource, rng = Math.random): Partial<Session> {
  const pool = normalizeCodexInstancePool(bot.codexInstancePool, bot);
  if (!pool || source === 'external') return {};
  const random = pool.enabled && source === 'ordinary-feishu';
  const candidates = random ? pool.instances.filter(i => i.enabled !== false) : pool.instances.filter(i => i.id === pool.defaultInstanceId);
  const ready: Array<CodexInstanceConfig & { canonical: string }> = [];
  const failures: string[] = [];
  for (const entry of candidates) {
    try { ready.push({ ...entry, canonical: validateCodexInstanceHome(entry.codexHome) }); }
    catch { failures.push(entry.id); }
  }
  if (!ready.length) invalid(`no eligible ${random ? 'random' : 'default'} instance; failed IDs: ${failures.join(', ') || '(none enabled)'}`);
  if (ready.some((a, n) => ready.slice(n + 1).some(b => overlap(a.canonical, b.canonical) || overlap(b.canonical, a.canonical)))) invalid('canonical homes overlap');
  const chosen = random ? selectWeightedCodexInstance(ready, rng) : ready[0]!;
  const runtime = resolveCliRuntime({ cliId: 'codex', cliRuntime: bot.cliRuntime, cliPathOverride: bot.cliPathOverride, context: 'Codex instance runtime' });
  return {
    cliInstanceBinding: { version: 1, source: random ? 'pool' : 'default', instanceId: chosen.id, cliId: 'codex', codexHome: chosen.canonical, authMode: 'isolated' },
    creationSource: source, cliId: 'codex', cliRuntime: snapshotCliRuntime(runtime), cliPathOverride: runtimePathOverride(runtime),
    agentFrozen: true, reasoningEffort: bot.reasoningEffort, backendType: 'tmux', sandbox: false, larkAppId: bot.larkAppId,
  };
}

export interface FrozenCodexHomeCarrier {
  cliConfigDir?: string;
  codexProfileHome?: string;
  adoptedFrom?: unknown;
  adoptMode?: boolean;
}

/**
 * Resolve the frozen custom Codex home carried by a legacy session or worker
 * init payload (`cliConfigDir` first, then `codexProfileHome`). Adopted
 * sessions wrap an external CLI on its own root and never consume these fields.
 */
export function resolveSessionFrozenCodexHome(carrier?: FrozenCodexHomeCarrier): string | undefined {
  if (!carrier || carrier.adoptedFrom || carrier.adoptMode) return undefined;
  const rawDir = typeof carrier.cliConfigDir === 'string' ? carrier.cliConfigDir.trim() : '';
  const rawProfile = typeof carrier.codexProfileHome === 'string' ? carrier.codexProfileHome.trim() : '';
  const raw = rawDir || rawProfile;
  // NUL/CR/LF cannot be safely carried in CODEX_HOME or a log line. A frozen
  // dir containing an embedded newline is not a usable routing target: return
  // undefined so callers keep the binding/default resolution instead of
  // throwing and aborting the whole store migration over one malformed row.
  if (!raw || /[\0\r\n]/.test(raw)) return undefined;
  if (!(raw.startsWith('/') || raw === '~' || raw.startsWith('~/'))) return undefined;
  return resolve(expandHomePath(raw));
}

/**
 * Resolve the effective Codex instance binding for runtime consumers.
 * Explicit pool/default/goal bindings retain durable authority; `legacy`
 * migration bindings yield to the session's explicitly frozen `cliConfigDir`
 * or `codexProfileHome`, even if an already-persisted legacy row still carries
 * an older synthesized bot default home.
 */
export function effectiveCodexInstanceBinding(
  binding: SessionCliInstanceBindingV1 | undefined,
  carrier?: FrozenCodexHomeCarrier,
): SessionCliInstanceBindingV1 | undefined {
  if (!binding || binding.source !== 'legacy') return binding;
  const frozenHome = resolveSessionFrozenCodexHome(carrier);
  if (!frozenHome) return binding;
  if (binding.codexHome === frozenHome && binding.authMode === 'global') return binding;
  return { ...binding, codexHome: frozenHome, authMode: 'global' };
}

/**
 * Repair an already-persisted `legacy` migration binding whose synthesized
 * default/isolated home drifted from the session's real frozen `cliConfigDir`
 * or `codexProfileHome`. Safe to run even after a bot removes `codexInstancePool`.
 */
export function repairLegacyCodexInstanceBinding(session: Session): SessionCliInstanceBindingV1 | undefined {
  const existing = session.cliInstanceBinding;
  if (!existing || existing.source !== 'legacy' || existing.cliId !== 'codex') return undefined;
  if (session.creationSource === 'external' || session.cliLaunchSnapshot || session.adoptedFrom) return undefined;
  if (session.cliId && session.cliId !== 'codex') return undefined;
  const frozenHome = resolveSessionFrozenCodexHome(session);
  if (!frozenHome) return undefined;
  legacyPathSyntax(frozenHome);
  if (existing.codexHome === frozenHome && existing.authMode === 'global') return undefined;
  return { ...existing, codexHome: frozenHome, authMode: 'global' };
}

export function legacyCodexInstanceBinding(session: Session, bot: BotConfig, botHome: string): SessionCliInstanceBindingV1 | undefined {
  if (session.creationSource === 'external' || session.cliLaunchSnapshot || session.adoptedFrom || (session.cliId ?? bot.cliId) !== 'codex') return undefined;
  if (session.cliInstanceBinding) {
    return repairLegacyCodexInstanceBinding(session);
  }
  if (session.wrapperCli || bot.wrapperCli || bot.env?.CODEX_HOME) invalid(`legacy session ${session.sessionId}: home is ambiguous`);
  const frozenHome = resolveSessionFrozenCodexHome(session);
  if (frozenHome) {
    legacyPathSyntax(frozenHome);
    return { version: 1, source: 'legacy', instanceId: null, cliId: 'codex', codexHome: frozenHome, authMode: 'global' };
  }
  const isolated = bot.codexAuthSync === 'isolated' || (session.sandbox === true || session.sandbox === 'oncall' || session.sandbox === 'scratch');
  const home = isolated ? join(botHome, 'codex') : join(homedir(), '.codex');
  return { version: 1, source: 'legacy', instanceId: null, cliId: 'codex', codexHome: home,
    authMode: isolated ? (bot.codexAuthSync === 'isolated' ? 'isolated' : 'shared') : 'global' };
}

/** Merge this LAST, after all configurable environment sources. Never mutates the parent. */
export function codexInstanceEnv(
  env: NodeJS.ProcessEnv,
  binding?: SessionCliInstanceBindingV1,
  carrier?: FrozenCodexHomeCarrier,
): NodeJS.ProcessEnv {
  const resolved = effectiveCodexInstanceBinding(binding, carrier);
  if (!resolved) return { ...env };
  if (resolved.version !== 1 || resolved.cliId !== 'codex') invalid('unsupported binding');
  const home = resolved.source === 'legacy'
    ? resolved.codexHome
    : resolved.source === 'goal'
      ? validateCodexGoalHome(resolved.codexHome)
      : validateCodexInstanceHome(resolved.codexHome);
  if (resolved.source !== 'legacy' && home !== resolved.codexHome) invalid('frozen instance home no longer resolves to its original directory');
  if (resolved.source === 'legacy') legacyPathSyntax(home);
  else pathSyntax(home);
  const result: NodeJS.ProcessEnv = { ...env, CODEX_HOME: home };
  if (resolved.source !== 'legacy') {
    for (const key of ['OPENAI_API_KEY', 'CODEX_API_KEY', 'OPENAI_BASE_URL']) delete result[key];
  }
  return result;
}

export function applyCodexInstanceEnv(
  env: NodeJS.ProcessEnv,
  binding?: SessionCliInstanceBindingV1,
  carrier?: FrozenCodexHomeCarrier,
): void {
  const resolved = effectiveCodexInstanceBinding(binding, carrier);
  if (!resolved) return;
  const effective = codexInstanceEnv(env, resolved);
  if (resolved.source !== 'legacy') {
    for (const key of ['OPENAI_API_KEY', 'CODEX_API_KEY', 'OPENAI_BASE_URL']) delete env[key];
  }
  Object.assign(env, effective);
}

export function codexInstanceIdentity(binding: SessionCliInstanceBindingV1, runtime: unknown): string {
  return createHash('sha256').update(JSON.stringify({ binding, runtime })).digest('hex');
}
