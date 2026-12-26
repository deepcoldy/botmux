/**
 * model-catalog.ts
 *
 * Dashboard 模型选择器的后端目录服务：把「某个 CLI 选择键能用哪些模型」拆成两层——
 *   - static：与适配器共用的模型元数据（或 ttadk 网关的建议列表），shell-free、
 *     同步读取，不构造适配器（部分构造器会同步解析 CLI 路径）；
 *   - live：适配器可选的 detectModels()/detectModelCapabilities() 按需探测
 *     （如 `traex debug models`），单进程短超时、fail-soft，成功结果按选择键、
 *     Bot runtime/env 与可执行文件指纹缓存 10 分钟；live 成功时只使用 live
 *     目录，失败时才回退 static。
 *
 * 只探测「当前选中的单个 CLI」，绝不做全量扫描（20+ CLI 各自 shell out 会让
 * 打开表单卡到不可用）。所有公开函数都 fail-soft：任何异常都回退到静态候选，
 * 绝不向调用方抛错。
 */
import {
  lookupCliSelection,
  lookupCliSelectionForBotShape,
  isTtadkWrapper,
  ttadkAcceptsModel,
  TTADK_MODEL_SUGGESTIONS,
} from '../setup/cli-selection.js';
import { createCliAdapterSync, rawCliExecutable, resolveCommand } from '../adapters/cli/registry.js';
import { CLI_MODEL_CHOICES } from '../adapters/cli/model-choices.js';
import { parseDebugModelCapabilitiesJson, type DebugModelCapabilities } from '../adapters/cli/model-catalog-json.js';
import type { CliAdapter, CliId, CliModelDetectionOptions } from '../adapters/cli/types.js';
import { detectAidenCodexModels } from './aiden-model-catalog.js';
import { detectTtadkModels, ttadkToolForWrapper, type TtadkDetectedCatalog } from './ttadk-model-catalog.js';
import { atomcodeConfigIdentity } from './atomcode-models.js';
import { codexConfigIdentity } from './codex-service-tier-catalog.js';
import { grokConfigIdentity } from './grok-paths.js';
import { traeConfigPath } from './traex-paths.js';
import { claudeConfigIdentity, readClaudeProbeSnapshot, CLAUDE_STATIC_FALLBACK_MARKER } from '../adapters/cli/claude-model-catalog.js';
import { QODER_STATIC_FALLBACK_MARKER } from './qoder-model-catalog.js';
import { qoderConfigDir } from './qoder-models.js';
import { createHash } from 'node:crypto';
import { readFileSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import {
  catalogReasoningEffortsForModel,
  isCodexReasoningCliId,
  isCodexReasoningEffort,
  reasoningEffortsForCliModel,
} from './codex-reasoning-effort.js';

export type ModelSource = 'static' | 'live';

/** live 探测成功结果的缓存时长（毫秒）。导出供测试断言 TTL 行为。 */
export const MODEL_DETECT_TTL_MS = 10 * 60 * 1000;

/** detectModels 的可选注入依赖（生产代码不传，测试用 fake 验证缓存/去重）。 */
export interface DetectModelsOptions {
  readonly dshProfile?: string;
  /** A probe through the saved local launcher, rather than the native binary. */
  readonly capabilitiesDetector?: () => Promise<readonly DebugModelCapabilities[] | null>;
  /** Never substitute native static guesses for a custom launcher's catalogue. */
  readonly requireRuntimeCatalog?: boolean;
  /** 时钟注入（TTL 判定用），默认 Date.now。 */
  readonly now?: () => number;
  /** 适配器工厂注入，默认 createCliAdapterSync。 */
  readonly adapterFactory?: (cliId: CliId, pathOverride?: string) => CliAdapter | Promise<CliAdapter>;
  /** Optional shell-free native-adapter capability preflight (skipped by gateway
   * probes such as TTADK / Aiden that do not construct the underlying adapter).
   * Returning false prevents adapter construction and executable resolution. */
  readonly supportsModelDiscovery?: (cliId: CliId) => boolean;
  /** Whether the requested selection may run an external probe in this Bot/launch
   * shape. Unlike supportsModelDiscovery, this is a safety veto that also applies
   * to gateway detectors which do not construct a native CLI adapter. */
  readonly canProbe?: boolean;
  /** Aiden AIPROXY 探测器注入，默认调用 `aiden x models --codex --json`。 */
  readonly aidenCodexDetector?: (env?: NodeJS.ProcessEnv) => Promise<readonly string[] | null>;
  readonly ttadkModelsDetector?: (tool: string, env?: NodeJS.ProcessEnv) => Promise<TtadkDetectedCatalog | null>;
  /** Bot-specific runtime identity; never returned to clients. */
  readonly runtimeContext?: string;
  /** Bot-specific environment for a capability probe. */
  readonly probeEnv?: NodeJS.ProcessEnv;
  /** Botmux-owned global/Bot overlay, kept separate from inherited probeEnv. */
  readonly probeSettingsEnv?: NodeJS.ProcessEnv;
  /** Per-bot CLI config directory (e.g. Claude `cliConfigDir`) for config-file cache identity. */
  readonly probeConfigDir?: string;
  /**
   * `probeEnv` belongs to a separately launched core (the WeCom managed core),
   * not to this process: every probe must run in it and inherit nothing from
   * here. Without it, adapters keep their established behaviour — coco /
   * opencode / zcode / Aiden probe in this process's environment, as they
   * always have for Feishu bots.
   */
  readonly isolatedProbeEnv?: boolean;
  /** Trusted executable selected from the target Bot's persisted native runtime. */
  readonly runtimeExecutable?: string;
  /** Fail-closed launch-shape veto: return static or deployment-provided
   * metadata without invoking any host CLI or gateway probe. */
  readonly skipRuntimeProbe?: boolean;
  /** Command resolver injection for deterministic cache-identity tests. */
  readonly resolveExecutable?: (command: string) => string | Promise<string>;
}

export interface DetectedModelCatalog {
  readonly models: readonly string[];
  readonly defaultModel?: string;
  readonly modelCapabilities?: readonly DebugModelCapabilities[];
  /**
   * Claude settings `modelPicker.replaceBuiltInOptions === true` 的同源标记：
   * 此时 `models` 就是声明的权威 options（探测器已短路，不合并静态/端点目录），
   * 消费方不得再把 configured/active/pinned/静态内置回灌为可选项。
   * 标记与 models 来自同一次 settings 快照与同一条缓存条目，不会跨代际错配。
   */
  readonly claudePickerReplace?: boolean;
  /**
   * True when the adapter returned a degraded offline static fallback rather
   * than a confirmed live catalog (e.g. Claude endpoint/cache unavailable or
   * Qoder `--list-models` failed/timed out). Such entries are never cached.
   */
  readonly staticFallback?: boolean;
}

export interface PersistedBotRuntimeSelection {
  readonly cliId: CliId;
  readonly cliRuntime?: { readonly executable: string } | null;
  readonly cliPathOverride?: string | null;
  readonly wrapperCli?: string | null;
  readonly cliLaunchMode?: import('../core/cli-launch-mode.js').CliLaunchMode | null;
}

/** Return a persisted executable only for an exactly registered native shape. */
export function runtimeExecutableForBotSelection(
  key: string,
  bot: PersistedBotRuntimeSelection | null | undefined,
): string | undefined {
  if (!bot) return undefined;
  const requested = lookupCliSelection(key);
  const persisted = lookupCliSelectionForBotShape(bot.cliId, bot.wrapperCli, bot.cliLaunchMode);
  if (!requested || !persisted || persisted.key !== requested.key) return undefined;
  if (persisted.wrapperCli || persisted.cliLaunchMode) return undefined;
  return bot.cliRuntime?.executable ?? bot.cliPathOverride ?? undefined;
}

// ─── 静态候选 ────────────────────────────────────────────────────────────────

/**
 * 按 CLI 选择键取静态模型候选（shell-free，同步，绝不抛异常）。
 * key 来自 CLI_SELECT_OPTIONS（普通 cliId 或 'ttadk-x-claude' 这类网关键）。
 *  - ttadk 网关项：ttadkAcceptsModel(wrapperCli) 为真 → [...TTADK_MODEL_SUGGESTIONS]，否则 []
 *  - 其它：读取 CLI_MODEL_CHOICES 元数据（无候选 → []）
 *  - 未知 key → []
 */
export function staticModelChoices(key: string): readonly string[] {
  try {
    const opt = lookupCliSelection(key);
    if (!opt) return [];
    // ttadk 网关项的模型由网关建议列表承载（账号不同会变），不读底层适配器；
    // CoCo 等不接受 -m 的子命令 → []（前端不渲染模型下拉）。
    if (isTtadkWrapper(opt.wrapperCli)) {
      return ttadkAcceptsModel(opt.wrapperCli) ? [...TTADK_MODEL_SUGGESTIONS] : [];
    }
    // Aiden 的可用模型由登录账号和 AIPROXY 动态决定，不能回退到原生 Codex 快照。
    if (opt.key === 'aiden-x-codex') return [];
    return [...(CLI_MODEL_CHOICES[opt.cliId] ?? [])];
  } catch {
    return [];
  }
}

// ─── live 探测（on-demand，带 TTL 缓存 + in-flight 去重）─────────────────────

interface DetectCacheEntry {
  /** 探测完成时刻（epoch millis）。 */
  readonly at: number;
  readonly models: readonly string[];
  readonly defaultModel?: string;
  readonly modelCapabilities?: readonly DebugModelCapabilities[];
  readonly claudePickerReplace?: boolean;
}

function isStaticFallbackCatalog(value: unknown): boolean {
  if (!Array.isArray(value)) return false;
  const record = value as unknown as Record<string, unknown>;
  return record[CLAUDE_STATIC_FALLBACK_MARKER] === true
    || record[QODER_STATIC_FALLBACK_MARKER] === true;
}

function qoderConfigIdentity(env: NodeJS.ProcessEnv): string {
  const dir = qoderConfigDir(env);
  try {
    const stat = statSync(join(dir, 'settings.json'));
    return `${dir}:${stat.size}:${stat.mtimeMs}`;
  } catch {
    return `${dir}:absent`;
  }
}

function traexConfigIdentity(env: NodeJS.ProcessEnv): string {
  const path = traeConfigPath(env);
  try {
    const stat = statSync(path, { bigint: true });
    return `${path}:${stat.dev}:${stat.ino}:${stat.mtimeNs}:${stat.ctimeNs}:${stat.size}`;
  } catch {
    return `${path}:absent`;
  }
}

function linboConfigIdentity(env: NodeJS.ProcessEnv): string {
  const home = env.HOME?.trim() || homedir();
  const authPath = join(home, '.linbo', 'auth.json');
  try {
    const stat = statSync(authPath, { bigint: true });
    return `${authPath}:${stat.dev}:${stat.ino}:${stat.mtimeNs}:${stat.ctimeNs}:${stat.size}`;
  } catch {
    return `${authPath}:absent`;
  }
}

async function runtimeCacheIdentity(
  executable: string | undefined,
  resolveExecutable: (command: string) => string | Promise<string>,
): Promise<string> {
  if (!executable) return 'default';
  try {
    const resolved = realpathSync(await resolveExecutable(executable));
    const stat = statSync(resolved);
    return `${resolved}:${stat.size}:${stat.mtimeMs}`;
  } catch {
    return executable;
  }
}

/**
 * On-demand live 目录探测的核心实现，缓存表由调用方持有——模块级单例给生产用，
 * {@link createModelCatalog} 给需要隔离缓存的测试用。
 * 绝不抛异常：未知 key / 无目录探测能力 / 任何异常 → null。
 */
async function detectModelCatalogWith(
  key: string,
  opts: DetectModelsOptions | undefined,
  cache: Map<string, DetectCacheEntry>,
  inFlight: Map<string, Promise<DetectedModelCatalog | null>>,
): Promise<DetectedModelCatalog | null> {
  const now = opts?.now ?? (() => Date.now());
  if (opts?.skipRuntimeProbe) return null;
  const factory = opts?.adapterFactory
    ?? ((cliId: CliId, pathOverride?: string) => createCliAdapterSync(cliId, pathOverride));
  try {
    const opt = lookupCliSelection(key);
    if (!opt) return null;
    // A persisted launch-shape mismatch is a safety veto, not an adapter
    // capability answer. Apply it before any gateway/native probe or config read.
    if (opts?.canProbe === false) return null;
    const isTtadk = isTtadkWrapper(opt.wrapperCli);
    const ttadkTool = isTtadk ? ttadkToolForWrapper(opt.wrapperCli) : null;
    if (isTtadk && !ttadkTool) return null;
    const isAidenCodex = opt.key === 'aiden-x-codex';
    const gatewayIdentity = ttadkTool ? `ttadk:${ttadkTool}` : isAidenCodex ? 'aiden' : undefined;
    // Claude 网关 wrapper（aiden-x-claude、cjadk-x-claude）的模型集合由网关定义。
    // 原生 claude-code 探测器没有 Bot 时会退到宿主机的官方账户目录，给出的列表
    // 与网关无关，因此这类 wrapper 一律回退静态候选（与 ClaudeFamilyVariant 的
    // 注释一致；cli dispatch 侧有同一条守卫）。
    if (opt.cliId === 'claude-code' && opt.wrapperCli && !ttadkTool) return null;

    // Pi reads local configuration in the effective environment, including
    // ambient HOME/agent-dir when no Bot-specific probe env was supplied.
    const probeEnv = opts?.probeEnv ?? (opt.cliId === 'pi' ? process.env : undefined);
    const envKey = probeEnv
      ? createHash('sha256').update(JSON.stringify(
        Object.keys(probeEnv).sort().map(key => [key, probeEnv[key]]),
      )).digest('hex')
      : '';
    const linboEnvBin = opt.cliId === 'linbo' && !opts?.runtimeExecutable
      ? (probeEnv ?? process.env).LINBO_BIN?.trim() || undefined
      : undefined;
    const effectiveRuntimeExecutable = opts?.runtimeExecutable ?? linboEnvBin;
    const executable = gatewayIdentity ? undefined : effectiveRuntimeExecutable ?? rawCliExecutable(opt.cliId);
    const isolated = opts?.isolatedProbeEnv === true;
    // Discovery preflight 必须先于任何配置文件读取：调用方判定该选择不可探测
    // （如 read-isolation/oncall/credential-source 重定向的 Claude 数据根、未知
    // wrapper）时 fail-closed 直接返回，不触碰目标账户的 settings/config。
    // 该提前返回不建立探测 operation——没有实际探测需要去重。
    if (!gatewayIdentity && opts?.supportsModelDiscovery?.(opt.cliId) === false) {
      return null;
    }
    // Claude：建立 operation 前同源读取一次 settings 快照——缓存身份取快照自带
    // 的 identity，快照经 adapterProbeOptions 传给探测器复用，保证缓存键与
    // adapter 实际使用的配置代际一致（配置回滚时不会把 A 代际结果缓存到 B 键）。
    const claudeSnapshot = !ttadkTool && opt.cliId === 'claude-code'
      ? readClaudeProbeSnapshot(probeEnv, opts?.probeConfigDir)
      : null;
    // 配置文件身份：TraeX/Codex/atomcode/qodercli/grok 在探测前一刻计算（并在写缓存前复核旋转）；
    // Claude 用 operation 前同源快照身份（快照注入 adapter，探测期间不变）。
    const readConfigIdentity = (): string => (
      ttadkTool ? '' : isCodexReasoningCliId(opt.cliId)
        ? codexConfigIdentity(probeEnv ?? process.env)
        : opt.cliId === 'traex'
          ? traexConfigIdentity(probeEnv ?? process.env)
          : opt.cliId === 'atomcode'
            ? atomcodeConfigIdentity(probeEnv ?? process.env)
            : opt.cliId === 'grok'
              ? grokConfigIdentity(probeEnv)
              : opt.cliId === 'qodercli'
                ? qoderConfigIdentity(probeEnv ?? process.env)
                : opt.cliId === 'linbo'
                  ? linboConfigIdentity(probeEnv ?? process.env)
                  : claudeSnapshot
                    ? claudeSnapshot.identity
                    : opt.cliId === 'claude-code'
                      ? claudeConfigIdentity(probeEnv, opts?.probeConfigDir)
                      : ''
    );
    const configIdentity = opt.cliId === 'dsh' ? opts?.dshProfile?.trim() || 'botmux' : readConfigIdentity();
    // 与 detectClaudeModels 的 replace 短路条件逐字对齐：显式 bot/overlay
    // ANTHROPIC_BASE_URL（网关场景）会禁用 picker；只有同源快照里
    // replaceBuiltInOptions=true 时，返回的 models 才是独占的声明目录。
    const claudePickerReplace = opt.cliId === 'claude-code'
      && Boolean(claudeSnapshot?.picker?.replaceBuiltInOptions)
      && !Boolean(opts?.probeEnv?.ANTHROPIC_BASE_URL?.trim()
        || opts?.probeSettingsEnv?.ANTHROPIC_BASE_URL?.trim());
    const operationKey = `operation:${opt.key}\0${opts?.runtimeContext ?? ''}\0${envKey}\0${gatewayIdentity ?? executable ?? ''}\0cfg:${configIdentity}${isolated ? '\0isolated' : ''}`;
    const pendingOperation = inFlight.get(operationKey);
    if (pendingOperation) return pendingOperation;

    // Register the raw operation before the first await. A second request must
    // share a failed probe even when its own executable lookup is slower.
    const operation = Promise.resolve().then(async (): Promise<DetectedModelCatalog | null> => {
      try {
        if (!gatewayIdentity && opts?.supportsModelDiscovery?.(opt.cliId) === false) return null;
        const adapter = gatewayIdentity || opts?.capabilitiesDetector
          ? undefined
          : await factory(opt.cliId, effectiveRuntimeExecutable);
        // Keep the adapter-level check for callers without a static preflight.
        if (!gatewayIdentity
          && !opts?.capabilitiesDetector
          && !adapter?.detectModelCapabilities
          && !adapter?.detectModels) return null;

        const runtimeIdentity = gatewayIdentity ?? await runtimeCacheIdentity(
              executable,
              opts?.resolveExecutable ?? resolveCommand,
            );
        const cacheKey = `${opt.key}\0${opts?.runtimeContext ?? ''}\0${envKey}\0${runtimeIdentity}\0${configIdentity}${isolated ? '\0isolated' : ''}`;
        const cached = cache.get(cacheKey);
        if (cached && now() - cached.at < MODEL_DETECT_TTL_MS) {
          return {
            models: cached.models,
            ...(cached.defaultModel ? { defaultModel: cached.defaultModel } : {}),
            ...(cached.modelCapabilities ? { modelCapabilities: cached.modelCapabilities } : {}),
            ...(cached.claudePickerReplace ? { claudePickerReplace: true as const } : {}),
          };
        }

        // Aliases that resolve to the same executable still share the final
        // identity-keyed probe, while the operation key closes the setup race.
        const identityKey = `identity:${cacheKey}`;
        const pendingIdentity = inFlight.get(identityKey);
        if (pendingIdentity) return await pendingIdentity;

        const promise = (async (): Promise<DetectedModelCatalog | null> => {
          try {
            if (ttadkTool) {
              const ttadkDetector = opts?.ttadkModelsDetector ?? detectTtadkModels;
              const catalog = await ttadkDetector(ttadkTool, opts?.probeEnv);
              if (!catalog?.models.length) return null;
              const detected = {
                models: [...catalog.models],
                ...(catalog.defaultModel ? { defaultModel: catalog.defaultModel } : {}),
                ...(catalog.modelCapabilities?.length ? { modelCapabilities: catalog.modelCapabilities } : {}),
              };
              cache.set(cacheKey, { at: now(), ...detected });
              return detected;
            }
            const capabilities = opts?.capabilitiesDetector
              ? await opts.capabilitiesDetector()
              : adapter?.detectModelCapabilities
                ? await adapter.detectModelCapabilities({ env: opts?.probeEnv })
                : undefined;
            const aidenDetector = opts?.aidenCodexDetector ?? detectAidenCodexModels;
            const adapterProbeOptions: CliModelDetectionOptions = {
              env: probeEnv,
              ...(opts?.dshProfile ? { dshProfile: opts.dshProfile } : {}),
              ...(opts?.probeSettingsEnv && Object.keys(opts.probeSettingsEnv).length > 0
                ? { settingsEnv: opts.probeSettingsEnv }
                : {}),
              ...(isolated ? { isolatedEnv: true } : {}),
              ...(claudeSnapshot ? { claudeSettingsSnapshot: claudeSnapshot } : {}),
            };
            const models = isAidenCodex
              ? await (isolated && opts?.probeEnv ? aidenDetector(opts.probeEnv) : aidenDetector())
              : opts?.capabilitiesDetector || adapter?.detectModelCapabilities
                ? capabilities?.map(model => model.slug) ?? null
                : await adapter?.detectModels?.(adapterProbeOptions) ?? null;
            // 只缓存非空成功结果；失败（null/空数组/异常）不缓存，下次调用重试。
            if (models === null) return null;
            if (models.length === 0) return { models: [] };
            // Claude append 与 Qoder 离线内置回退带不可枚举标记：它们不是
            // 成功 live 目录，不写 TTL 缓存，端点/CLI 恢复后下次请求会重新探测。
            const staticFallback = isStaticFallbackCatalog(models) || isStaticFallbackCatalog(capabilities);
            const detected: DetectedModelCatalog = {
              models: [...models],
              // A wrapper can remap models or credentials. Until its probe runs
              // through the real launcher, expose only the legacy slug list.
              ...((!opt.wrapperCli || opts?.capabilitiesDetector) && capabilities && capabilities.length > 0
                ? { modelCapabilities: capabilities }
                : {}),
              ...(claudePickerReplace ? { claudePickerReplace: true as const } : {}),
              ...(staticFallback ? { staticFallback: true as const } : {}),
            };
            // R20：离线静态回退（带标记）不是成功 live 目录，不缓存；
            // 上游旋转守卫：探测期间 Codex/atomcode/qodercli 配置身份变化时，不把新读
            // 结果存到旧身份键下。两者任一命中即跳过缓存写入。
            // DSH composes multiple patch files. Re-read on the next request after a provider sync.
            const configRotated = Boolean(configIdentity) && readConfigIdentity() !== configIdentity;
            if (opt.cliId !== 'dsh' && !staticFallback && !configRotated) {
              cache.set(cacheKey, { at: now(), ...detected });
            }
            return detected;
          } catch {
            return null;
          } finally {
            inFlight.delete(identityKey);
          }
        })();

        inFlight.set(identityKey, promise);
        return await promise;
      } catch {
        return null;
      } finally {
        inFlight.delete(operationKey);
      }
    });
    inFlight.set(operationKey, operation);
    return operation;
  } catch {
    return null;
  }
}

/** 进程级单例的缓存表（生产路径共用）。 */
const singletonCache = new Map<string, DetectCacheEntry>();
const singletonInFlight = new Map<string, Promise<DetectedModelCatalog | null>>();

/**
 * On-demand live 探测（异步，fail-soft，绝不抛异常）。
 *  - 未知 key / 无目录探测能力 → null
 *  - 调用 adapter 的 richer capabilities 或 slug-only 探测，任何异常 → null
 *  - 同一 runtime/env/executable 身份的并发调用去重（in-flight Promise 复用）
 *  - 成功结果按选择键、Bot runtime/env 与可执行文件指纹缓存 10 分钟；失败不缓存
 */
export function detectModels(
  key: string,
  opts?: DetectModelsOptions,
): Promise<readonly string[] | null> {
  return detectModelCatalogWith(key, opts, singletonCache, singletonInFlight).then(detected => detected?.models ?? null);
}

/**
 * 与 {@link detectModels} 共用进程级单例缓存与 in-flight 去重，但返回完整目录
 * 元数据（目前用于 Claude `modelPicker.replaceBuiltInOptions` 严格标记）。
 */
export function detectModelCatalog(
  key: string,
  opts?: DetectModelsOptions,
): Promise<DetectedModelCatalog | null> {
  return detectModelCatalogWith(key, opts, singletonCache, singletonInFlight);
}

/**
 * 独立缓存实例：测试用它隔离 TTL/in-flight 状态，避免污染模块级单例。
 * （staticModelChoices 无状态，故不在此重复。）
 */
export interface ModelCatalog {
  detectModels(key: string, opts?: DetectModelsOptions): Promise<readonly string[] | null>;
  detectModelCatalog(key: string, opts?: DetectModelsOptions): Promise<DetectedModelCatalog | null>;
}

export function createModelCatalog(): ModelCatalog {
  const cache = new Map<string, DetectCacheEntry>();
  const inFlight = new Map<string, Promise<DetectedModelCatalog | null>>();
  return {
    detectModels: (key, opts) => detectModelCatalogWith(key, opts, cache, inFlight).then(detected => detected?.models ?? null),
    detectModelCatalog: (key, opts) => detectModelCatalogWith(key, opts, cache, inFlight),
  };
}

// ─── 合并 ────────────────────────────────────────────────────────────────────

/**
 * live 非空时视为当前 runtime 的权威目录；只有探测不可用时才回退静态候选。
 */
export function mergeModelChoices(
  staticChoices: readonly string[],
  live: readonly string[] | null,
): { models: string[]; source: ModelSource } {
  const candidates = live && live.length > 0 ? live : staticChoices;
  const models: string[] = [];
  const seen = new Set<string>();
  for (const m of candidates) {
    if (!seen.has(m)) {
      seen.add(m);
      models.push(m);
    }
  }
  return { models, source: live && live.length > 0 ? 'live' : 'static' };
}

// ─── dashboard 端点辅助 ──────────────────────────────────────────────────────

/** 选择键是否已知（GET /api/cli-options/models 的 400 分支判定）。 */
export function isKnownSelectionKey(key: string): boolean {
  return lookupCliSelection(key) !== undefined;
}

/** GET /api/cli-options/models 的 200 响应体：live 成功时只用 live，否则回退静态；
 *  detectedAt 为目录决策完成时刻（epoch millis）。fail-soft 语义同上游三个函数。 */
export interface ModelChoicesResponse {
  readonly models: string[];
  readonly source: ModelSource;
  readonly detectedAt: number;
  readonly defaultModel?: string;
  readonly modelCapabilities?: readonly DebugModelCapabilities[];
  readonly reasoningEffortsByModel?: Readonly<Record<string, readonly string[]>>;
  /** Per-model backend variants and supported reasoning efforts from a Remote Runner catalog. */
  readonly backendVariantsByModel?: Readonly<Record<string, {
    readonly standard?: readonly string[];
    readonly max?: readonly string[];
  }>>;
  /** Whether model capabilities came from a confirmed runtime launcher probe (#4033). */
  readonly capabilityStatus?: 'confirmed' | 'unconfirmed';
  /**
   * Claude settings `modelPicker.replaceBuiltInOptions` 同源标记：true 时
   * `models` 是声明的独占目录，Dashboard 选择器不得把当前/配置值回灌为选项。
   */
  readonly claudePickerReplace?: boolean;
}

/**
 * Deployment-provided model catalog for Remote Runner bots. Because the remote
 * CLI runs outside this host, deployments may mount a JSON catalog matching the
 * `debug models` schema and point this env variable at it. Missing or malformed
 * files fail soft to null.
 */
export const REMOTE_RUNNER_MODEL_CATALOG_ENV = 'BOTMUX_REMOTE_RUNNER_MODEL_CATALOG';

export function readRemoteRunnerModelCatalog(
  env: NodeJS.ProcessEnv = process.env,
): readonly DebugModelCapabilities[] | null {
  const path = env[REMOTE_RUNNER_MODEL_CATALOG_ENV]?.trim();
  if (!path) return null;
  try {
    const capabilities = parseDebugModelCapabilitiesJson(readFileSync(path, 'utf8'));
    return capabilities.length > 0 ? capabilities : null;
  } catch {
    return null;
  }
}

export async function buildModelChoicesResponse(
  key: string,
  opts?: DetectModelsOptions,
): Promise<ModelChoicesResponse> {
  const now = opts?.now ?? (() => Date.now());
  // #4033: a custom local launcher's runtime catalogue must not be substituted
  // by native static guesses. PR #4050's Remote Runner catalog branch below
  // takes precedence for remote-runner selections.
  const staticChoices = opts?.requireRuntimeCatalog ? [] : staticModelChoices(key);
  const selectedCliId = lookupCliSelection(key)?.cliId;
  const remoteCatalog = selectedCliId === 'remote-runner' ? readRemoteRunnerModelCatalog() : null;
  const live = remoteCatalog
    ? { models: remoteCatalog.map(entry => entry.slug), modelCapabilities: remoteCatalog }
    : opts?.skipRuntimeProbe ? null : await detectModelCatalogWith(key, opts, singletonCache, singletonInFlight);
  const merged = mergeModelChoices(staticChoices, live?.models ?? null);
  const models = merged.models;
  const source: ModelSource = live?.staticFallback ? 'static' : merged.source;
  const reasoningEffortsByModel = Object.fromEntries(
    (live?.modelCapabilities ?? [])
      .map(entry => {
        // Codex: the same catalogue-first judgment as save validation and the
        // worker's launch check, so every level offered here survives them.
        if (isCodexReasoningCliId(selectedCliId)) {
          return catalogReasoningEffortsForModel(entry.slug, live?.modelCapabilities)
            ? [entry.slug, [...reasoningEffortsForCliModel(selectedCliId, entry.slug, live?.modelCapabilities)]] as const
            : null;
        }
        if (selectedCliId === 'qodercli') {
          if (!catalogReasoningEffortsForModel(entry.slug, live?.modelCapabilities)) return null;
          const enforced = reasoningEffortsForCliModel(selectedCliId, entry.slug, live?.modelCapabilities);
          return enforced.length > 0 ? [entry.slug, [...enforced]] as const : null;
        }
        if (selectedCliId === 'doubao') {
          // Doubao 2.41.1+ advertises per-model subsets; only emit a map entry
          // when the live catalogue speaks for the model, so the Dashboard
          // narrows choices instead of offering the static full five levels.
          if (!catalogReasoningEffortsForModel(entry.slug, live?.modelCapabilities)) return null;
          const enforced = reasoningEffortsForCliModel(selectedCliId, entry.slug, live?.modelCapabilities);
          return enforced.length > 0 ? [entry.slug, [...enforced]] as const : null;
        }
        if (selectedCliId === 'linbo') {
          // Linbo `chat models --json` explicitly declares supported levels per
          // model, including `[]` for local models that do not support effort.
          if (!Array.isArray(entry.reasoningEfforts)) return null;
          const enforced = reasoningEffortsForCliModel(selectedCliId, entry.slug, live?.modelCapabilities);
          return [entry.slug, [...enforced]] as const;
        }
        const detected = (entry.reasoningEfforts ?? []).filter(isCodexReasoningEffort);
        const enforced = reasoningEffortsForCliModel(selectedCliId, entry.slug);
        if (remoteCatalog) {
          const allowed = detected.filter(effort => enforced.includes(effort));
          return allowed.length > 0 ? [entry.slug, allowed] as const : null;
        }
        return detected.length > 0
          && detected.length === enforced.length
          && detected.every((effort, index) => effort === enforced[index])
          ? [entry.slug, detected] as const
          : null;
      })
      .filter((entry): entry is readonly [string, import('./codex-reasoning-effort.js').CodexReasoningEffort[]] => entry !== null),
  );
  const browserCapabilities = live?.modelCapabilities?.map(entry => ({
    slug: entry.slug,
    ...(entry.displayName ? { displayName: entry.displayName } : {}),
    ...(entry.aliases?.length ? { aliases: entry.aliases } : {}),
    ...(entry.nameAliasesComplete === false ? { nameAliasesComplete: false } : {}),
    serviceTiers: entry.serviceTiers,
    ...(selectedCliId === 'traex' ? {
      ...(entry.reasoningEfforts ? { reasoningEfforts: entry.reasoningEfforts } : {}),
      ...(entry.contextWindow ? { contextWindow: entry.contextWindow } : {}),
      ...(entry.contextVariants ? { contextVariants: entry.contextVariants } : {}),
    } : selectedCliId === 'atomcode' ? {
      ...(entry.reasoningEfforts ? { reasoningEfforts: entry.reasoningEfforts } : {}),
      ...(entry.contextWindow ? { contextWindow: entry.contextWindow } : {}),
    } : {}),
  }));
  const backendVariantsByModel = remoteCatalog
    ? Object.fromEntries(remoteCatalog.flatMap(entry => {
      if (!entry.backendVariants) return [];
      const allowed = reasoningEffortsForCliModel(selectedCliId, entry.slug);
      const efforts = (levels: readonly string[]) => levels.filter(level => (allowed as readonly string[]).includes(level));
      return [[entry.slug, {
        ...(entry.backendVariants.standard ? { standard: efforts(entry.backendVariants.standard.reasoningEfforts) } : {}),
        ...(entry.backendVariants.max ? { max: efforts(entry.backendVariants.max.reasoningEfforts) } : {}),
      }]];
    }))
    : {};
  return {
    models,
    source,
    detectedAt: now(),
    ...(live?.defaultModel ? { defaultModel: live.defaultModel } : {}),
    ...(opts?.requireRuntimeCatalog ? { capabilityStatus: live?.modelCapabilities?.length ? 'confirmed' as const : 'unconfirmed' as const } : {}),
    ...(live?.claudePickerReplace ? { claudePickerReplace: true as const } : {}),
    ...(browserCapabilities && browserCapabilities.length > 0 ? { modelCapabilities: browserCapabilities } : {}),
    ...(Object.keys(reasoningEffortsByModel).length > 0 ? { reasoningEffortsByModel } : {}),
    ...(Object.keys(backendVariantsByModel).length > 0 ? { backendVariantsByModel } : {}),
  };
}
