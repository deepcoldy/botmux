/**
 * claude-model-catalog.ts
 *
 * Claude Code 的「用户能用哪些模型」有三个可读来源：
 *
 *   1. **bot 实际指向的 Anthropic 兼容端点**（`ANTHROPIC_BASE_URL` + token）。
 *      走网关 / 代理（coding-plan、GLM 等）的 bot，可选集合只有网关知道，
 *      `GET /v1/models` 是唯一权威来源 —— 官方目录里那些 id 在这类 bot 上根本跑不到。
 *   2. **有效配置根下 `settings.json` 中的 `modelPicker` 与 `env.CLAUDE_CODE_MODEL_CAPABILITIES`**。
 *      本地 bridge / 自定义模型列表场景常在这里声明本机 Claude Code 的 `/model` 候选项：
 *      当 `modelPicker.replaceBuiltInOptions === true` 且 `options` 非空（且无显式 bot 端点
 *      覆盖）时，它就是权威可用模型列表；未开启替换时，`modelPicker.options` 与端点/官方
 *      缓存目录保序合并去重；当 `modelPicker.options` 缺失或为空且端点探测不可用时，兜底
 *      解析 `env.CLAUDE_CODE_MODEL_CAPABILITIES`（分号分隔的 `model=caps` 条目）。
 *   3. **CLI 自己缓存的签名模型目录**
 *      `<CLAUDE_CONFIG_DIR>/cache/model-catalog/published-*.json`。官方账户没有
 *      base override，`/model` 选择器就是按这份目录渲染的，与用户本机 `claude` 一致。
 *
 * 都不可用才由调用方回退 `CLI_MODEL_CHOICES` 的静态快照（项目维护，不取自任何一台机器）。
 *
 * 目录里的 `document` 形如：
 *   { surfaces: { cc: { model_selector_config: [{ models: [{ id, name, section }] }] } } }
 * `section` 为 `main` / `overflow`；同一 surface 内已按选择器顺序排好，直接保序。
 *
 * 完全 fail-soft：文件缺失、JSON 损坏、网络/鉴权失败都返回 null，绝不抛异常。
 * 目录刻意不校验 `expires_at`：缓存过期只影响 CLI 的发网刷新，不代表列表失效，
 * 而过期列表仍比静态快照更贴近本机。
 */
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { expandHomePath } from '../../utils/working-dir.js';
import { CLI_MODEL_CHOICES } from './model-choices.js';

/** 缓存相对 CLI 数据根（`~/.claude` 或 `CLAUDE_CONFIG_DIR`）的目录。 */
const CATALOG_SUBDIR = join('cache', 'model-catalog');
/** Claude Code 本体在目录里的 surface id（另有 ccd/ccr/chat/cowork）。 */
const CLAUDE_CODE_SURFACE = 'cc';
/** 端点探测的超时：模型下拉是同步等待的，宁可回退也不能挂住请求。 */
const ENDPOINT_TIMEOUT_MS = 3_000;
/** 端点响应的累计上限，防止异常端点把内存打满。 */
const ENDPOINT_MAX_BYTES = 1_000_000;
/** 多页目录也必须是有界操作；游标重复会更快失败。 */
const ENDPOINT_MAX_PAGES = 20;

type FetchImpl = typeof fetch;

/**
 * 标记返回列表是「picker 自定义项 + 项目维护的静态内置表」的离线回退结果
 * （端点与磁盘签名目录都不可用），并非成功的 live 探测。服务层据此不缓存
 * 该结果，使端点恢复后的下一次请求重新探测，而不是在 TTL 内一直返回旧静态表。
 * 标记以不可枚举属性附加，不影响数组相等断言与序列化。
 */
export const CLAUDE_STATIC_FALLBACK_MARKER = '__claudeStaticFallback';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseJsonRecord(text: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(text);
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/** `document` 在缓存里是对象；个别版本落盘成字符串，两种都接。 */
function decodeDocumentString(text: string): Record<string, unknown> | null {
  const direct = parseJsonRecord(text);
  if (direct) return direct;
  try {
    return parseJsonRecord(Buffer.from(text, 'base64').toString('utf8'));
  } catch {
    return null;
  }
}

/** 剥掉 `{ version, etag, document }` 缓存外壳，得到目录文档本身。 */
function unwrapDocument(input: unknown): Record<string, unknown> | null {
  if (!isRecord(input)) return null;
  const nested = input.document;
  if (isRecord(nested)) return nested;
  if (typeof nested === 'string') {
    const parsed = decodeDocumentString(nested);
    if (parsed) return parsed;
  }
  return 'surfaces' in input ? input : null;
}

/**
 * 从模型目录文档里取出某个 surface 的模型 id 列表（保序、去重）。
 * surface 不存在时退回所有 surface 的并集；没有任何 id 时返回 null。
 */
export function parseClaudeModelCatalog(
  input: unknown,
  surface: string = CLAUDE_CODE_SURFACE,
): readonly string[] | null {
  const document = unwrapDocument(input);
  if (!document) return null;
  const surfaces = document.surfaces;
  if (!isRecord(surfaces)) return null;

  const preferred = surfaces[surface];
  const chosen = isRecord(preferred)
    ? [preferred]
    : Object.values(surfaces).filter(isRecord);

  const models: string[] = [];
  const seen = new Set<string>();
  for (const entry of chosen) {
    const configs = entry.model_selector_config;
    if (!Array.isArray(configs)) continue;
    for (const config of configs) {
      if (!isRecord(config) || !Array.isArray(config.models)) continue;
      for (const model of config.models) {
        if (!isRecord(model)) continue;
        const id = model.id;
        if (typeof id !== 'string') continue;
        const slug = id.trim();
        if (slug === '' || seen.has(slug)) continue;
        seen.add(slug);
        models.push(slug);
      }
    }
  }
  return models.length > 0 ? models : null;
}

/**
 * 选择唯一的 CLI 数据根：显式 `configDir` 独占，否则才看 `CLAUDE_CONFIG_DIR`。
 *
 * 指定了 profile 目录时**不再**追加 env 根或 `~/.claude`：那是另一个账户的
 * 数据根，拿它兜底会把别的账户的模型列到当前 bot 上。dispatch 还可禁用
 * 隐式宿主根，避免把调用方会话的 settings/cache 当成目标身份。
 */
function catalogRoots(options: {
  env?: NodeJS.ProcessEnv;
  configDir?: string;
  allowImplicitConfigRoot?: boolean;
}): string[] {
  // configDir is an account boundary, not merely a first search suggestion:
  // never fall through to a second env root when the explicit profile is empty.
  const configured = options.configDir?.trim() || options.env?.CLAUDE_CONFIG_DIR?.trim();
  if (configured) return [resolve(expandHomePath(configured))];
  return options.allowImplicitConfigRoot === false ? [] : [join(homedir(), '.claude')];
}

/** 读一个数据根下 mtime 最新的 `published-*.json`；没有可用文件时返回 null。 */
export function readClaudeModelCatalogFromRoot(root: string): readonly string[] | null {
  const dir = join(root, CATALOG_SUBDIR);
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return null;
  }
  let newestPath: string | null = null;
  let newestMtime = Number.NEGATIVE_INFINITY;
  for (const name of names) {
    if (!name.startsWith('published-') || !name.endsWith('.json')) continue;
    const path = join(dir, name);
    try {
      const stat = statSync(path);
      if (!stat.isFile() || stat.mtimeMs <= newestMtime) continue;
      newestPath = path;
      newestMtime = stat.mtimeMs;
    } catch {
      continue;
    }
  }
  if (!newestPath) return null;
  try {
    return parseClaudeModelCatalog(parseJsonRecord(readFileSync(newestPath, 'utf8')));
  } catch {
    return null;
  }
}

// ─── settings.json 读取（modelPicker 与 env）─────────────────────────────────

export interface ClaudeModelPickerConfig {
  readonly models: readonly string[];
  readonly replaceBuiltInOptions: boolean;
}

/**
 * 从 `settings.json` 顶层对象中提取 `modelPicker.options`（非空 `model`，保序去重）
 * 与 `replaceBuiltInOptions`。缺少有效模型项时返回 null（调用方回退既有逻辑）。
 */
export function parseClaudeModelPicker(input: unknown): ClaudeModelPickerConfig | null {
  if (!isRecord(input)) return null;
  const picker = input.modelPicker;
  if (!isRecord(picker) || !Array.isArray(picker.options)) return null;

  const models: string[] = [];
  const seen = new Set<string>();
  for (const entry of picker.options) {
    if (!isRecord(entry)) continue;
    const raw = entry.model;
    if (typeof raw !== 'string') continue;
    const slug = raw.trim();
    if (slug === '' || seen.has(slug)) continue;
    seen.add(slug);
    models.push(slug);
  }
  if (models.length === 0) return null;
  return {
    models,
    replaceBuiltInOptions: picker.replaceBuiltInOptions === true,
  };
}

/**
 * 解析 `settings.json` 中 `env.CLAUDE_CODE_MODEL_CAPABILITIES`（分号分隔的
 * `model=caps` 条目），按声明顺序提取非空模型 ID 并去重。
 * 缺失、非字符串或无有效条目时返回 null。
 *
 * 上游该变量是「按当前模型匹配的能力覆盖表」：模型键支持结尾 `*` 的前缀匹配
 * （如 `claude-*=thinking`，单独 `*` 匹配全部）。这类键不是可在下拉中选择的
 * 具体模型 ID，原样收录会产出 `claude-*` 之类的假选项，因此跳过；全部条目都是
 * 通配/非法时返回 null，由调用方继续回退磁盘目录。
 */
export function parseClaudeModelCapabilities(input: unknown): readonly string[] | null {
  if (typeof input !== 'string') return null;
  const models: string[] = [];
  const seen = new Set<string>();
  for (const segment of input.split(';')) {
    const trimmed = segment.trim();
    if (!trimmed) continue;
    const eqIndex = trimmed.indexOf('=');
    if (eqIndex <= 0) continue;
    const slug = trimmed.slice(0, eqIndex).trim();
    if (slug === '' || slug.includes('*') || seen.has(slug)) continue;
    seen.add(slug);
    models.push(slug);
  }
  return models.length > 0 ? models : null;
}

/**
 * Claude 有效配置根下 `settings.json` 的缓存指纹（供上层目录缓存感知修改）。
 * 严格复用 `catalogRoots` 的隔离边界，绝不抛异常。
 */
export function claudeConfigIdentity(
  env?: NodeJS.ProcessEnv,
  configDir?: string,
  allowImplicitConfigRoot = true,
): string {
  try {
    const root = catalogRoots({ env, configDir, allowImplicitConfigRoot })[0];
    if (!root) return 'no-root';
    const settingsPath = join(root, 'settings.json');
    try {
      const stat = statSync(settingsPath);
      // 内容哈希是主身份：同长改写并恢复 mtime 的替换（保留时间戳的复制/部署
      // 工具会制造这种形态）也必须改变指纹，否则上层目录缓存会在 TTL 内继续用旧列表。
      const contentHash = createHash('sha256').update(readFileSync(settingsPath)).digest('hex');
      return `${root}:${stat.size}:${stat.mtimeMs}:${contentHash}`;
    } catch {
      return `${root}:absent`;
    }
  } catch {
    return 'error';
  }
}

function mergeUniqueModels(...lists: readonly (readonly string[] | null | undefined)[]): readonly string[] | null {
  const models: string[] = [];
  const seen = new Set<string>();
  for (const list of lists) {
    if (!list) continue;
    for (const item of list) {
      if (seen.has(item)) continue;
      seen.add(item);
      models.push(item);
    }
  }
  return models.length > 0 ? models : null;
}

// ─── 端点探测（bot 实际指向的 Anthropic 兼容网关）─────────────────────────────

/**
 * 一次探测内对 `<root>/settings.json` 的不可变快照：picker 配置、env 块与
 * 缓存身份都派生自同一次文件读取，避免两次读取之间文件被替换而拼出新旧混合
 * 的结果，也保证上层缓存键身份与 adapter 实际使用的配置代际同源。
 */
export interface ClaudeSettingsSnapshot {
  readonly picker: ClaudeModelPickerConfig | null;
  readonly env: Record<string, string>;
  /** 与本次快照同一次读取得到的缓存身份（root:size:mtimeMs:sha256）。 */
  readonly identity: string;
}

export function readClaudeSettingsSnapshot(root: string): ClaudeSettingsSnapshot {
  const settingsPath = join(root, 'settings.json');
  let raw: string | null = null;
  let stat: ReturnType<typeof statSync> | null = null;
  try {
    raw = readFileSync(settingsPath, 'utf8');
    stat = statSync(settingsPath);
  } catch {
    raw = null;
    stat = null;
  }
  const parsed = raw === null ? null : parseJsonRecord(raw);
  const env: Record<string, string> = {};
  const rawEnv = parsed?.env;
  if (isRecord(rawEnv)) {
    for (const [key, value] of Object.entries(rawEnv)) {
      if (typeof value === 'string') env[key] = value;
    }
  }
  const identity = stat && raw !== null
    ? `${root}:${stat.size}:${stat.mtimeMs}:${createHash('sha256').update(raw).digest('hex')}`
    : `${root}:absent`;
  return { picker: parseClaudeModelPicker(parsed), env, identity };
}

/**
 * 供上层缓存层在一次探测内同源取得配置身份与 settings 快照；
 * 配置根无法解析或发生意外错误时返回 null（调用方回退到独立身份计算）。
 */
export function readClaudeProbeSnapshot(
  env?: NodeJS.ProcessEnv,
  configDir?: string,
  allowImplicitConfigRoot = true,
): ClaudeSettingsSnapshot | null {
  try {
    const root = catalogRoots({ env, configDir, allowImplicitConfigRoot })[0];
    return root ? readClaudeSettingsSnapshot(root) : null;
  } catch {
    return null;
  }
}

/**
 * 写路径专用的轻量 replace 严格目录判定：只对当前 `settings.json` 做一次
 * 同步快照读取（读 + 哈希），**不**做端点 `/v1/models` 探测、磁盘签名目录
 * 扫描或适配器构造——卡片同步 ACK 上限约 2.5s，而端点探测超时为 3s，写前
 * 完整 live 探测会让离线网关下的保存/清除在 ACK 侧超时。
 *
 * 账户边界与 {@link detectClaudeModels} 完全同源：
 *  - `env`/`settingsEnv` 中存在显式 `ANTHROPIC_BASE_URL`（Bot 网关或
 *    botmux overlay）时禁用 modelPicker——网关目录是唯一权威，不能用宿主/
 *    profile settings 的 replace 列表限制保存；
 *  - 调用方应只在共享 probe 上下文 `canProbe` 为真时调用（readIsolation/
 *    oncall/凭据源重定向会把 Claude 数据根移到探针无法重建的 BOT_HOME），
 *    并传入该上下文解析出的 `configDir`/`probeEnv`/`probeSettingsEnv`。
 *
 * 仅当 `modelPicker.replaceBuiltInOptions === true` 且声明了有效 options
 * 时返回声明模型（与 `detectClaudeModels` replace 短路返回的列表同源）与
 * 该 settings 代际身份（root:size:mtime:sha256）；其余情况返回 null。
 * 绝不抛异常。
 */
export function readClaudeReplaceCatalogue(inputs: {
  configDir?: string;
  env?: NodeJS.ProcessEnv;
  settingsEnv?: NodeJS.ProcessEnv;
} = {}): { readonly models: readonly string[]; readonly identity: string } | null {
  try {
    const env = inputs.env ?? process.env;
    const hasExplicitBaseOverride = Boolean(
      env?.ANTHROPIC_BASE_URL?.trim()
      || inputs.settingsEnv?.ANTHROPIC_BASE_URL?.trim(),
    );
    if (hasExplicitBaseOverride) return null;
    const snapshot = readClaudeProbeSnapshot(env, inputs.configDir);
    if (snapshot?.picker?.replaceBuiltInOptions) {
      return { models: snapshot.picker.models, identity: snapshot.identity };
    }
    return null;
  } catch {
    return null;
  }
}

/** 从 bot 环境里取探测目标；没有 base override 或没有凭据时返回 null。 */
export function endpointTarget(env: NodeJS.ProcessEnv | undefined): { base: string; token: string } | null {
  const rawBase = env?.ANTHROPIC_BASE_URL?.trim();
  if (!rawBase) return null;
  let parsed: URL;
  try {
    parsed = new URL(rawBase);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  const token = (env?.ANTHROPIC_AUTH_TOKEN ?? env?.ANTHROPIC_API_KEY ?? '').trim();
  if (token === '') return null;
  return { base: rawBase.replace(/\/+$/, ''), token };
}

/**
 * `GET <base>/v1/models` 的响应 → 模型 id 列表。
 * 同时兼容 OpenAI / Anthropic 的 `{ data: [{ id }] }` 与裸 `{ models: [...] }`。
 */
export function parseEndpointModelsJson(body: unknown): readonly string[] | null {
  if (!isRecord(body)) return null;
  const list = Array.isArray(body.data) ? body.data : Array.isArray(body.models) ? body.models : null;
  if (!list) return null;
  const models: string[] = [];
  const seen = new Set<string>();
  for (const entry of list) {
    const raw = isRecord(entry) ? entry.id : entry;
    if (typeof raw !== 'string') continue;
    const slug = raw.trim();
    if (slug === '' || seen.has(slug)) continue;
    seen.add(slug);
    models.push(slug);
  }
  return models.length > 0 ? models : null;
}

/**
 * 读取响应体并在超过上限时立刻放弃。
 *
 * 不能先 `text()` 再比长度：那已经把整个响应读进内存了，上限只是事后否决。
 * 有流就按块累加、超限 cancel；测试里的假 response 没有流，退回整读后按
 * **字节数**（不是 UTF-16 码元数）判定。
 */
async function readCappedBody(response: Response, limit: number): Promise<{ text: string; bytes: number } | null> {
  const declared = Number(response.headers?.get?.('content-length') ?? Number.NaN);
  if (Number.isFinite(declared) && declared > limit) return null;
  const stream = (response as { body?: ReadableStream<Uint8Array> | null }).body;
  const reader = stream?.getReader?.();
  if (!reader) {
    const text = await response.text();
    const bytes = Buffer.byteLength(text, 'utf8');
    return bytes > limit ? null : { text, bytes };
  }
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > limit) {
        await reader.cancel().catch(() => undefined);
        return null;
      }
      chunks.push(value);
    }
  } finally {
    try { reader.releaseLock(); } catch { /* 已取消/已释放 */ }
  }
  return {
    text: Buffer.concat(chunks.map(chunk => Buffer.from(chunk))).toString('utf8'),
    bytes: total,
  };
}

/**
 * 问 bot 自己指向的端点要模型清单。这是网关 / 代理场景的唯一权威来源：
 * 官方目录里的 id 在 coding-plan 这类网关上根本跑不到。
 *
 * 凭据只发给 bot 已配置的 base URL，不落日志；超时、非 2xx、网络错误一律
 * 返回 null（调用方继续往下一层回退）。
 */
export async function detectModelsViaEndpoint(
  env: NodeJS.ProcessEnv | undefined,
  fetchImpl: FetchImpl = fetch,
): Promise<readonly string[] | null> {
  const target = endpointTarget(env);
  if (!target) return null;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ENDPOINT_TIMEOUT_MS);
  // 探针不该让进程多活 3 秒（daemon 里这会是每个请求的尾巴）。
  (timer as { unref?: () => void }).unref?.();
  try {
    const endpoint = `${target.base}/v1/models`;
    let nextUrl: string = endpoint;
    let totalBytes = 0;
    const models: string[] = [];
    const seenModels = new Set<string>();
    const seenCursors = new Set<string>();
    for (let page = 0; page < ENDPOINT_MAX_PAGES; page++) {
      const response = await fetchImpl(nextUrl, {
        method: 'GET',
        // Fetch can retain custom headers such as x-api-key across redirects.
        redirect: 'error',
        headers: {
          authorization: `Bearer ${target.token}`,
          'x-api-key': target.token,
          'anthropic-version': '2023-06-01',
          accept: 'application/json',
        },
        signal: controller.signal,
      });
      if (!response.ok) return null;
      const body = await readCappedBody(response, ENDPOINT_MAX_BYTES - totalBytes);
      if (body === null) return null;
      totalBytes += body.bytes;
      const json = parseJsonRecord(body.text);
      const pageModels = parseEndpointModelsJson(json);
      // Never expose a partial catalogue when any page is malformed.
      if (!json || !pageModels) return null;
      for (const model of pageModels) {
        if (seenModels.has(model)) continue;
        seenModels.add(model);
        models.push(model);
      }
      if (json.has_more !== true) return models.length > 0 ? models : null;

      const cursor = typeof json.last_id === 'string' ? json.last_id.trim() : '';
      if (!cursor || seenCursors.has(cursor)) return null;
      seenCursors.add(cursor);
      const next = new URL(endpoint);
      next.searchParams.set('after_id', cursor);
      nextUrl = next.toString();
    }
    // A directory that still has more pages after the budget is not authoritative.
    return null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Claude Code 的模型探测入口：
 * - bot/调用方显式覆盖 `ANTHROPIC_BASE_URL` 时：仅探测该端点（不混入宿主配置或官方缓存）；
 * - 否则读取有效配置根下的 `settings.json`：
 *   - `modelPicker.replaceBuiltInOptions === true` 且 `options` 非空 → 直接返回自定义列表；
 *   - 存在 `modelPicker.options` → 探测端点 → 磁盘 `published-*.json`，自定义项在前保序合并去重；
 *   - 否则探测端点 → 仅当存在有效端点目标且探测失败/为空时，兜底解析 `env.CLAUDE_CODE_MODEL_CAPABILITIES`
 *     → 磁盘 `published-*.json`；没有端点目标时跳过 CAPS（它只是能力覆盖表，不能盖掉磁盘目录）；
 * - 都不可用时返回 null（调用方回退静态表）。绝不抛异常。
 */
export async function detectClaudeModels(
  options: {
    env?: NodeJS.ProcessEnv;
    /** Botmux-owned --settings overlay; env still carries the effective merge. */
    settingsEnv?: NodeJS.ProcessEnv;
    configDir?: string;
    /** False excludes an implicit ~/.claude root; explicit configDir still works. */
    allowImplicitConfigRoot?: boolean;
    fetchImpl?: FetchImpl;
    /** 上层缓存层为本次探测代际已读取的 settings 快照；提供时直接复用，
     *  不再自行读文件，保证缓存键身份与探测实际使用的配置同源。 */
    claudeSettingsSnapshot?: ClaudeSettingsSnapshot;
  } = {},
): Promise<readonly string[] | null> {
  try {
    const hasExplicitBaseOverride = Boolean(
      options.env?.ANTHROPIC_BASE_URL?.trim() || options.settingsEnv?.ANTHROPIC_BASE_URL?.trim(),
    );
    const root = catalogRoots({
      env: options.env,
      configDir: options.configDir,
      allowImplicitConfigRoot: options.allowImplicitConfigRoot,
    })[0];

    // 整个探测只读一次 settings.json：picker 与端点 env 都派生自同一不可变
    // 快照，防止两次读取之间配置被替换而混合两代模型/网关。上层缓存层注入
    // 快照时（model-catalog 的同源缓存身份）直接复用，不再读盘。
    const snapshot = options.claudeSettingsSnapshot ?? (root ? readClaudeSettingsSnapshot(root) : null);

    // bot 自己注入了 base URL，说明它指向的是网关：可选集合只有网关知道，
    // 不能让宿主 settings.json 的 modelPicker、capabilities 或官方磁盘目录污染网关 bot。
    // base URL 仅来自用户自己的 settings.json 时不设限——那正是「本机 CLI」。
    const picker = !hasExplicitBaseOverride && snapshot ? snapshot.picker : null;
    if (picker?.replaceBuiltInOptions) return picker.models;

    // 叠层顺序与 CLI 启动一致：继承 env < 用户 settings.json env < botmux --settings overlay。
    const endpointEnv: NodeJS.ProcessEnv = {
      ...(options.env ?? {}),
      ...(snapshot?.env ?? {}),
      ...(options.settingsEnv ?? {}),
    };
    const viaEndpoint = await detectModelsViaEndpoint(endpointEnv, options.fetchImpl);
    if (hasExplicitBaseOverride) return viaEndpoint;

    if (picker) {
      const discovered = viaEndpoint ?? (root ? readClaudeModelCatalogFromRoot(root) : null);
      // append 语义（replaceBuiltInOptions=false）：自定义项补充内置候选。
      // 端点与官方缓存都不可用时，以项目维护的静态内置表为基础合并，避免非空
      // 自定义 live 被上层当成完整目录而丢掉内置模型；显式 replace 已在前面短路。
      const merged = mergeUniqueModels(picker.models, discovered ?? CLI_MODEL_CHOICES['claude-code']);
      // 两端 live/磁盘来源都缺失：这是静态回退，打标让缓存层不要把它当成功 live 缓存。
      if (!discovered && merged) {
        Object.defineProperty(merged, CLAUDE_STATIC_FALLBACK_MARKER, { value: true, enumerable: false });
      }
      return merged;
    }

    if (viaEndpoint) return viaEndpoint;

    // CAPABILITIES 是「按当前模型匹配的能力覆盖表」（模型键还是前缀匹配器），
    // 不是完整可用目录。只有在有效端点目标确实存在、且 /v1/models 探测已实际
    // 发起并失败时，才把它当作网关模型的兜底；没有端点目标（官方账户/本机 CLI，
    // 探测根本不会发起，fetchCalls=0）时绝不能用它盖掉磁盘签名目录——否则用户
    // 只写一条局部能力覆盖（如 `claude-sonnet-5=-thinking`）就会让其余既有模型
    // 从下拉里消失。判定条件与 detectModelsViaEndpoint 真正发请求的前置一致
    // （合法 base + 凭据），避免把「没探测」误当成「探测失败」。
    if (endpointTarget(endpointEnv) !== null) {
      const capabilityModels = snapshot
        ? parseClaudeModelCapabilities(snapshot.env.CLAUDE_CODE_MODEL_CAPABILITIES)
        : null;
      if (capabilityModels) return capabilityModels;
    }

    return root ? readClaudeModelCatalogFromRoot(root) : null;
  } catch {
    return null;
  }
}
