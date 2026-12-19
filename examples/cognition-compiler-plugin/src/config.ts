import { existsSync } from 'node:fs';
import { dirname, extname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  assertLoopbackBindHost,
  ENV_VAR_NAME_RE,
  isPathInsideRoot,
  isPlainRecord,
  readBoundedFileNoFollow,
  readTokenFileStrict,
  resolveCanonicalWithAncestor,
  safeJsonParse,
  sanitizeSingleLine,
  SecurityError,
  tryLstat,
  validateSafeFilenameId,
} from './security.js';
import {
  DEFAULT_HOST,
  DEFAULT_PORT,
  TRACE_MODES,
  TRUST_LEVELS,
  type AttentionBudgetPolicy,
  type BusinessRepoConfig,
  type CompilerConfig,
  type PluginAuthConfig,
  type PluginConfig,
  type ResolvedTokens,
  type TokenSourceConfig,
  type TraceMode,
  type TrustLevel,
  type WikiConfig,
  type WikiTemplateId,
} from './types.js';

const MAX_CONFIG_BYTES = 1024 * 1024;
const VALID_TEMPLATES = new Set<WikiTemplateId>(['team', 'personal', 'research']);
const VALID_DRIVERS = new Set<CompilerConfig['driver']>(['heuristic', 'http-llm', 'mock']);
const VALID_TRACE_MODES = new Set<string>(TRACE_MODES);

export function defaultBudgetPolicy(): AttentionBudgetPolicy {
  return {
    trustLevel: 'L0',
    dailyNudgeCap: 1,
    maxItemsPerDigest: 3,
    quietHoursStart: 22,
    quietHoursEnd: 9,
    timezone: 'Asia/Shanghai',
    cooldownMinutes: 120,
    snoozeMinutes: 240,
    noisyDowngradeThreshold: 3,
  };
}

function parsePort(value: unknown, fallback: number): number {
  if (value === undefined) return fallback;
  const num = typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : value;
  if (typeof num !== 'number' || !Number.isInteger(num) || num < 0 || num > 65535) {
    throw new SecurityError('invalid_port', 'Port must be an integer between 0 and 65535', 400);
  }
  return num;
}

function parseIntInRange(value: unknown, fallback: number, min: number, max: number, field: string): number {
  if (value === undefined) return fallback;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
    throw new SecurityError(`invalid_${field}`, `${field} must be an integer in ${min}..${max}`, 400);
  }
  return value;
}

function resolveRelativeToBase(raw: string, baseDir: string): string {
  const trimmed = raw.trim();
  if (!trimmed || /[\x00-\x1f\x7f]/.test(trimmed)) {
    throw new SecurityError('invalid_path', 'Configured path contains invalid characters', 400);
  }
  return isAbsolute(trimmed) ? resolve(trimmed) : resolve(baseDir, trimmed);
}

function parseTrustLevel(raw: unknown, fallback: TrustLevel): TrustLevel {
  if (raw === undefined) return fallback;
  if (typeof raw === 'string' && (TRUST_LEVELS as readonly string[]).includes(raw)) {
    return raw as TrustLevel;
  }
  throw new SecurityError('invalid_trust_level', 'trustLevel must be L0, L1, L2, or L3', 400);
}

function parseBudget(raw: unknown): AttentionBudgetPolicy {
  const base = defaultBudgetPolicy();
  if (!isPlainRecord(raw)) return base;
  const hasUtcHours = raw.quietHoursStartUtc !== undefined || raw.quietHoursEndUtc !== undefined;
  return {
    trustLevel: parseTrustLevel(raw.trustLevel, base.trustLevel),
    dailyNudgeCap: parseIntInRange(raw.dailyNudgeCap, base.dailyNudgeCap, 0, 50, 'dailyNudgeCap'),
    maxItemsPerDigest: parseIntInRange(raw.maxItemsPerDigest, base.maxItemsPerDigest, 1, 3, 'maxItemsPerDigest'),
    quietHoursStart: parseIntInRange(
      raw.quietHoursStart ?? raw.quietHoursStartUtc,
      base.quietHoursStart,
      0,
      23,
      'quietHoursStart',
    ),
    quietHoursEnd: parseIntInRange(
      raw.quietHoursEnd ?? raw.quietHoursEndUtc,
      base.quietHoursEnd,
      0,
      23,
      'quietHoursEnd',
    ),
    timezone: typeof raw.timezone === 'string' && raw.timezone.trim()
      ? sanitizeSingleLine(raw.timezone, 64)
      : hasUtcHours
        ? 'UTC'
        : base.timezone,
    cooldownMinutes: parseIntInRange(raw.cooldownMinutes, base.cooldownMinutes, 0, 10080, 'cooldownMinutes'),
    snoozeMinutes: parseIntInRange(raw.snoozeMinutes, base.snoozeMinutes, 5, 10080, 'snoozeMinutes'),
    noisyDowngradeThreshold: parseIntInRange(
      raw.noisyDowngradeThreshold,
      base.noisyDowngradeThreshold,
      1,
      20,
      'noisyDowngradeThreshold',
    ),
  };
}

function parseWikis(raw: unknown, baseDir: string): WikiConfig[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: WikiConfig[] = [];
  for (const item of raw) {
    if (!isPlainRecord(item)) continue;
    const id = validateSafeFilenameId(item.id, 'wiki_id');
    if (seen.has(id)) {
      throw new SecurityError('duplicate_wiki_id', `Duplicate wiki id: ${id}`, 400);
    }
    seen.add(id);
    if (typeof item.root !== 'string' || !item.root.trim()) {
      throw new SecurityError('invalid_wiki_root', `Wiki ${id} requires root path`, 400);
    }
    const templateRaw = typeof item.template === 'string' ? item.template : 'team';
    const template: WikiTemplateId = VALID_TEMPLATES.has(templateRaw as WikiTemplateId)
      ? (templateRaw as WikiTemplateId)
      : 'team';
    let traceModes: TraceMode[] | undefined;
    if (item.traceModes !== undefined) {
      if (!Array.isArray(item.traceModes) || item.traceModes.length === 0) {
        throw new SecurityError(
          'invalid_trace_modes',
          `Wiki ${id} traceModes must be a non-empty array of "oncall" | "general" | "unknown"`,
          400,
        );
      }
      const modeSet = new Set<TraceMode>();
      for (const m of item.traceModes) {
        if (typeof m !== 'string' || !VALID_TRACE_MODES.has(m)) {
          throw new SecurityError('invalid_trace_modes', `Wiki ${id} has invalid traceMode: ${String(m)}`, 400);
        }
        modeSet.add(m as TraceMode);
      }
      traceModes = [...modeSet];
    }
    const allowedBusinessRepos: string[] = [];
    if (item.allowedBusinessRepos !== undefined) {
      if (!Array.isArray(item.allowedBusinessRepos)) {
        throw new SecurityError(
          'invalid_allowed_business_repos',
          `Wiki ${id} allowedBusinessRepos must be an array of repository names`,
          400,
        );
      }
      const repoSet = new Set<string>();
      for (const r of item.allowedBusinessRepos) {
        const repoName = validateSafeFilenameId(r, 'repo_name');
        if (!repoSet.has(repoName)) {
          repoSet.add(repoName);
          allowedBusinessRepos.push(repoName);
        }
      }
    }
    out.push({
      id,
      label: sanitizeSingleLine(item.label, 128) || id,
      root: resolveRelativeToBase(item.root, baseDir),
      template,
      strictPrivacy: item.strictPrivacy !== false,
      indexMaxLines: parseIntInRange(item.indexMaxLines, 200, 10, 200, 'indexMaxLines'),
      ...(traceModes ? { traceModes } : {}),
      allowedBusinessRepos,
    });
  }
  return out;
}

function parseBusinessRepos(raw: unknown, baseDir: string): BusinessRepoConfig[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: BusinessRepoConfig[] = [];
  for (const item of raw) {
    if (!isPlainRecord(item)) continue;
    const name = validateSafeFilenameId(item.name, 'repo_name');
    if (seen.has(name)) {
      throw new SecurityError('duplicate_repo_name', `Duplicate business repo: ${name}`, 400);
    }
    seen.add(name);
    if (typeof item.root !== 'string' || !item.root.trim()) {
      throw new SecurityError('invalid_repo_root', `Business repo ${name} requires root path`, 400);
    }
    const skillGlobs = Array.isArray(item.skillGlobs)
      ? item.skillGlobs.filter((g): g is string => typeof g === 'string' && g.trim().length > 0)
      : ['**/SKILL.md'];
    const knowledgeGlobs = Array.isArray(item.knowledgeGlobs)
      ? item.knowledgeGlobs.filter((g): g is string => typeof g === 'string' && g.trim().length > 0)
      : ['docs/**/*.md'];
    out.push({
      name,
      root: resolveRelativeToBase(item.root, baseDir),
      skillGlobs,
      knowledgeGlobs,
    });
  }
  return out;
}

function parseCompiler(raw: unknown): CompilerConfig {
  if (!isPlainRecord(raw)) {
    return { driver: 'heuristic' };
  }
  const driverRaw = typeof raw.driver === 'string' ? raw.driver : 'heuristic';
  if (!VALID_DRIVERS.has(driverRaw as CompilerConfig['driver'])) {
    throw new SecurityError('invalid_compiler_driver', `Unsupported compiler driver: ${driverRaw}`, 400);
  }
  const driver = driverRaw as CompilerConfig['driver'];
  let schedule: CompilerConfig['schedule'];
  if (isPlainRecord(raw.schedule)) {
    schedule = {
      enabled: raw.schedule.enabled === true,
      intervalMinutes: parseIntInRange(raw.schedule.intervalMinutes, 60, 5, 10080, 'intervalMinutes'),
    };
  }
  let llm: CompilerConfig['llm'];
  if (isPlainRecord(raw.llm)) {
    const baseUrl = typeof raw.llm.baseUrl === 'string' ? raw.llm.baseUrl.trim() : '';
    const model = sanitizeSingleLine(raw.llm.model, 128);
    const apiKeyEnv = typeof raw.llm.apiKeyEnv === 'string' ? raw.llm.apiKeyEnv.trim() : '';
    if (baseUrl || model || apiKeyEnv) {
      if (apiKeyEnv && !ENV_VAR_NAME_RE.test(apiKeyEnv)) {
        throw new SecurityError('invalid_api_key_env', 'llm.apiKeyEnv must be a valid environment variable name', 400);
      }
      const timeoutMs = raw.llm.timeoutMs !== undefined
        ? parseIntInRange(raw.llm.timeoutMs, 60_000, 100, 600_000, 'llm.timeoutMs')
        : undefined;
      const maxResponseBytes = raw.llm.maxResponseBytes !== undefined
        ? parseIntInRange(raw.llm.maxResponseBytes, 2 * 1024 * 1024, 1024, 16 * 1024 * 1024, 'llm.maxResponseBytes')
        : undefined;
      llm = {
        baseUrl,
        model,
        apiKeyEnv,
        ...(timeoutMs !== undefined ? { timeoutMs } : {}),
        ...(maxResponseBytes !== undefined ? { maxResponseBytes } : {}),
      };
    }
  }
  return {
    driver,
    ...(schedule ? { schedule } : {}),
    ...(llm ? { llm } : {}),
  };
}

function parseTokens(raw: unknown, baseDir: string): TokenSourceConfig {
  if (!isPlainRecord(raw)) return {};
  const optStr = (v: unknown): string | undefined =>
    typeof v === 'string' && v.trim() ? v.trim() : undefined;
  const optPath = (v: unknown): string | undefined =>
    typeof v === 'string' && v.trim() ? resolveRelativeToBase(v, baseDir) : undefined;
  return {
    consoleToken: optStr(raw.consoleToken),
    consoleTokenFile: optPath(raw.consoleTokenFile),
    observationsToken: optStr(raw.observationsToken),
    observationsTokenFile: optPath(raw.observationsTokenFile),
    cardActionToken: optStr(raw.cardActionToken),
    cardActionTokenFile: optPath(raw.cardActionTokenFile),
    telemetryToken: optStr(raw.telemetryToken),
    telemetryTokenFile: optPath(raw.telemetryTokenFile),
  };
}

function pathsOverlap(a: string, b: string): boolean {
  return a === b || isPathInsideRoot(a, b) || isPathInsideRoot(b, a);
}

export function validateConfiguredDirectories(input: {
  stateDir: string;
  traceHubDir: string;
  evalDir: string;
  wikis: readonly WikiConfig[];
  businessRepos: readonly BusinessRepoConfig[];
}): void {
  const state = resolveCanonicalWithAncestor(input.stateDir);
  const hub = resolveCanonicalWithAncestor(input.traceHubDir);
  const evalD = resolveCanonicalWithAncestor(input.evalDir);
  const wikiEntries = input.wikis.map((w) => ({ label: `wiki "${w.id}"`, path: resolveCanonicalWithAncestor(w.root) }));
  const repoEntries = input.businessRepos.map((r) => ({ label: `businessRepo "${r.name}"`, path: resolveCanonicalWithAncestor(r.root) }));

  const reject = (a: string, b: string) => {
    throw new SecurityError('overlapping_directory', `Configured directories must not overlap: ${a} and ${b}`, 400);
  };

  for (let i = 0; i < wikiEntries.length; i += 1) {
    const w = wikiEntries[i]!;
    for (let j = i + 1; j < wikiEntries.length; j += 1) {
      if (pathsOverlap(w.path, wikiEntries[j]!.path)) reject(w.label, wikiEntries[j]!.label);
    }
    if (pathsOverlap(w.path, state)) reject(w.label, 'stateDir');
    if (pathsOverlap(w.path, hub)) reject(w.label, 'traceHubDir');
    for (const r of repoEntries) {
      if (pathsOverlap(w.path, r.path)) reject(w.label, r.label);
    }
  }

  for (const r of repoEntries) {
    if (pathsOverlap(r.path, state)) reject(r.label, 'stateDir');
    if (pathsOverlap(r.path, hub)) reject(r.label, 'traceHubDir');
  }

  // Allow default traceHubDir strictly inside stateDir (e.g. stateDir/trace-hub),
  // but reject identical paths, stateDir nested inside traceHubDir, or overlap with reserved state subdirectories.
  if (hub === state || isPathInsideRoot(state, hub)) {
    reject('stateDir', 'traceHubDir');
  }
  const reserved = ['staging', 'backups', 'patches', 'locks', 'consumed-inbox'];
  for (const sub of reserved) {
    if (pathsOverlap(hub, join(state, sub))) reject('traceHubDir', `stateDir/${sub}`);
  }
  if (pathsOverlap(hub, evalD)) {
    reject('traceHubDir', 'evalDir');
  }
}

export function validateEvalModulePath(
  rawPath: string,
  allowedRoots: readonly string[],
): string {
  if (typeof rawPath !== 'string' || !rawPath.trim() || /[\x00-\x1f\x7f]/.test(rawPath)) {
    throw new SecurityError('invalid_eval_module_path', 'evalModulePath contains invalid characters', 400);
  }
  if (!isAbsolute(rawPath.trim())) {
    throw new SecurityError('invalid_eval_module_path', 'evalModulePath must be an absolute path', 400);
  }
  const ext = extname(rawPath.trim()).toLowerCase();
  if (ext !== '.js' && ext !== '.mjs') {
    throw new SecurityError('invalid_eval_module_path', 'evalModulePath must point to a .js or .mjs file', 400);
  }
  const abs = resolve(rawPath.trim());
  const st = tryLstat(abs);
  if (st && (st.isSymbolicLink() || !st.isFile())) {
    throw new SecurityError('invalid_eval_module_path', 'evalModulePath must be a regular non-symlink file', 400);
  }
  const canonical = resolveCanonicalWithAncestor(abs);
  const canonicalRoots = allowedRoots.map((r) => resolveCanonicalWithAncestor(r));
  if (!canonicalRoots.some((root) => isPathInsideRoot(canonical, root))) {
    throw new SecurityError(
      'invalid_eval_module_path',
      'evalModulePath must reside inside the plugin directory or configured stateDir',
      400,
    );
  }
  return canonical;
}

export function getPluginRootDir(): string {
  return resolve(dirname(fileURLToPath(import.meta.url)), '..');
}

export function loadConfig(opts: {
  configPath?: string;
  env?: NodeJS.ProcessEnv;
  cwd?: string;
} = {}): PluginConfig {
  const env = opts.env ?? process.env;
  const cwd = resolve(opts.cwd ?? process.cwd());
  const pluginHome = env.BOTMUX_PLUGIN_HOME?.trim();
  const explicitPath = opts.configPath?.trim()
    || env.BOTMUX_COGNITION_CONFIG?.trim()
    || (pluginHome ? join(pluginHome, 'config.json') : undefined);

  let raw: Record<string, unknown> = {};
  let baseDir = pluginHome ? resolve(pluginHome) : cwd;

  if (explicitPath) {
    const absPath = isAbsolute(explicitPath) ? resolve(explicitPath) : resolve(cwd, explicitPath);
    baseDir = dirname(absPath);
    if (opts.configPath?.trim() || env.BOTMUX_COGNITION_CONFIG?.trim() || existsSync(absPath)) {
      const content = readBoundedFileNoFollow(absPath, MAX_CONFIG_BYTES).toString('utf8');
      const parsed = safeJsonParse(content);
      if (!isPlainRecord(parsed)) {
        throw new SecurityError('invalid_config', 'Config root must be a JSON object', 400);
      }
      raw = parsed;
    }
  }

  const hostRaw = env.BOTMUX_COGNITION_HOST?.trim() || (typeof raw.host === 'string' ? raw.host : DEFAULT_HOST);
  const host = assertLoopbackBindHost(hostRaw);

  const port = parsePort(
    env.PORT?.trim() || env.BOTMUX_COGNITION_PORT?.trim() || raw.port,
    DEFAULT_PORT,
  );

  const stateDirRaw =
    env.BOTMUX_COGNITION_STATE_DIR?.trim()
    || (typeof raw.stateDir === 'string' ? raw.stateDir : undefined)
    || (pluginHome ? join(pluginHome, 'state') : join(baseDir, '.state'));
  const stateDir = resolveRelativeToBase(stateDirRaw, baseDir);

  const botmuxBin =
    (typeof raw.botmuxBin === 'string' && raw.botmuxBin.trim() ? raw.botmuxBin.trim() : undefined)
    || env.BOTMUX_BIN?.trim()
    || 'botmux';
  const botmuxArgs = Array.isArray(raw.botmuxArgs)
    ? raw.botmuxArgs.filter((a): a is string => typeof a === 'string')
    : [];

  const traceDirs = Array.isArray(raw.traceDirs)
    ? raw.traceDirs
      .filter((d): d is string => typeof d === 'string' && d.trim().length > 0)
      .map((d) => resolveRelativeToBase(d, baseDir))
    : [];

  const traceHubDir = resolveRelativeToBase(
    typeof raw.traceHubDir === 'string' && raw.traceHubDir.trim()
      ? raw.traceHubDir
      : join(stateDir, 'trace-hub'),
    baseDir,
  );

  const evalDir = resolveRelativeToBase(
    typeof raw.evalDir === 'string' && raw.evalDir.trim()
      ? raw.evalDir
      : join(stateDir, 'eval'),
    baseDir,
  );

  const evalModulePathRaw = typeof raw.evalModulePath === 'string' && raw.evalModulePath.trim()
    ? raw.evalModulePath.trim()
    : undefined;
  const evalModulePath = evalModulePathRaw
    ? validateEvalModulePath(
        evalModulePathRaw,
        [getPluginRootDir(), stateDir],
      )
    : undefined;

  const webDir = typeof raw.webDir === 'string' && raw.webDir.trim()
    ? resolveRelativeToBase(raw.webDir, baseDir)
    : undefined;

  const tokens = parseTokens(raw.tokens, baseDir);
  if (pluginHome) {
    const privateDir = join(resolve(pluginHome), 'private');
    if (!tokens.observationsTokenFile && existsSync(join(privateDir, 'observations.token'))) {
      tokens.observationsTokenFile = join(privateDir, 'observations.token');
    }
    if (!tokens.cardActionTokenFile && existsSync(join(privateDir, 'card-actions.token'))) {
      tokens.cardActionTokenFile = join(privateDir, 'card-actions.token');
    }
    if (!tokens.telemetryTokenFile && existsSync(join(privateDir, 'cognition-telemetry.token'))) {
      tokens.telemetryTokenFile = join(privateDir, 'cognition-telemetry.token');
    }
  }

  let evalThresholds: PluginConfig['evalThresholds'];
  if (isPlainRecord(raw.evalThresholds)) {
    evalThresholds = {};
    const numKeys = [
      'minAccuracyDelta',
      'maxReworkRateDelta',
      'maxTokenDeltaPct',
      'maxIndexLines',
      'maxSkillBloatPct',
      'maxNoisyRate',
    ] as const;
    for (const key of numKeys) {
      const v = raw.evalThresholds[key];
      if (typeof v === 'number' && Number.isFinite(v)) {
        evalThresholds[key] = v;
      }
    }
  }

  const auth: PluginAuthConfig = isPlainRecord(raw.auth)
    ? { requireForReads: raw.auth.requireForReads === true }
    : { requireForReads: false };
  const requireRedactedImport = raw.requireRedactedImport === true;

  const wikis = parseWikis(raw.wikis, baseDir);
  const businessRepos = parseBusinessRepos(raw.businessRepos, baseDir);
  validateConfiguredDirectories({ stateDir, traceHubDir, evalDir, wikis, businessRepos });

  return {
    host,
    port,
    stateDir,
    botmuxBin,
    botmuxArgs,
    wikis,
    traceDirs,
    traceHubDir,
    evalDir,
    ...(evalModulePath ? { evalModulePath } : {}),
    ...(evalThresholds ? { evalThresholds } : {}),
    ...(webDir ? { webDir } : {}),
    businessRepos,
    compiler: parseCompiler(raw.compiler),
    budget: parseBudget(raw.budget),
    tokens,
    auth,
    requireRedactedImport,
  };
}

function resolveSingleToken(
  envValue: string | undefined,
  filePath: string | undefined,
  inlineValue: string | undefined,
  strictFile: boolean,
): string | undefined {
  if (filePath) {
    const st = tryLstat(filePath);
    if (st || strictFile) {
      return readTokenFileStrict(filePath);
    }
  }
  if (typeof envValue === 'string' && envValue.trim()) {
    return envValue.trim();
  }
  if (typeof inlineValue === 'string' && inlineValue.trim()) {
    return inlineValue.trim();
  }
  return undefined;
}

export function resolveTokens(
  config: PluginConfig,
  env: NodeJS.ProcessEnv = process.env,
): ResolvedTokens {
  return {
    consoleToken: resolveSingleToken(
      env.BOTMUX_COGNITION_CONSOLE_TOKEN,
      config.tokens.consoleTokenFile,
      config.tokens.consoleToken,
      Boolean(config.tokens.consoleTokenFile && !env.BOTMUX_COGNITION_CONSOLE_TOKEN),
    ),
    observationsToken: resolveSingleToken(
      env.BOTMUX_PLUGIN_OBSERVATIONS_TOKEN,
      config.tokens.observationsTokenFile,
      config.tokens.observationsToken,
      false,
    ),
    cardActionToken: resolveSingleToken(
      env.BOTMUX_PLUGIN_CARD_ACTION_TOKEN,
      config.tokens.cardActionTokenFile,
      config.tokens.cardActionToken,
      false,
    ),
    telemetryToken: resolveSingleToken(
      env.BOTMUX_PLUGIN_COGNITION_TELEMETRY_TOKEN,
      config.tokens.telemetryTokenFile,
      config.tokens.telemetryToken,
      false,
    ),
  };
}

export function resolveTokenForRequest(
  kind: keyof ResolvedTokens,
  config: PluginConfig,
  cached: ResolvedTokens,
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  // Always re-read configured token file strictly if present so rotation and permission checks apply immediately.
  const fileMap: Record<keyof ResolvedTokens, string | undefined> = {
    consoleToken: config.tokens.consoleTokenFile,
    observationsToken: config.tokens.observationsTokenFile,
    cardActionToken: config.tokens.cardActionTokenFile,
    telemetryToken: config.tokens.telemetryTokenFile,
  };
  const envMap: Record<keyof ResolvedTokens, string | undefined> = {
    consoleToken: env.BOTMUX_COGNITION_CONSOLE_TOKEN,
    observationsToken: env.BOTMUX_PLUGIN_OBSERVATIONS_TOKEN,
    cardActionToken: env.BOTMUX_PLUGIN_CARD_ACTION_TOKEN,
    telemetryToken: env.BOTMUX_PLUGIN_COGNITION_TELEMETRY_TOKEN,
  };
  const filePath = fileMap[kind];
  if (filePath) {
    try {
      return readTokenFileStrict(filePath);
    } catch {
      // Fail closed if the configured token file is invalid/symlink/wrong permissions/missing.
      return undefined;
    }
  }
  const envVal = envMap[kind]?.trim();
  if (envVal) return envVal;
  return cached[kind];
}
