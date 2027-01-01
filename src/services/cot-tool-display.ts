/**
 * cot-tool-display.ts — CoT 工具名称解析、MCP 前缀精简、统一分类、标题格式化与安全脱敏裁剪。
 *
 * 零依赖纯函数模块（仅使用语言内建），供 `cot-subject.ts`（转写层 dependency-free）、
 * `task-progress-activity.ts` 与 `cot-message.ts` 共用，统一工具名清洗、分类、标题渲染与脱敏规则。
 */

/** 工具显示名称默认最大长度（单行标题内紧凑展示）。 */
export const COT_TOOL_LABEL_MAX_CHARS = 48;

/** 脱敏替换占位符。 */
export const COT_REDACTED_PLACEHOLDER = '[REDACTED]';

export type ToolDisplayCategory =
  | 'shell'
  | 'read'
  | 'write'
  | 'edit'
  | 'search_code'
  | 'find_files'
  | 'web_search'
  | 'web_fetch'
  | 'subagent'
  | 'swarm'
  | 'task'
  | 'skill'
  | 'mcp'
  | 'other';

export interface ParsedToolName {
  /** 原始输入（trim 后）。 */
  raw: string;
  /** 剥离无意义命名空间前缀（如 `default_api:`、`functions.`）后的名称。 */
  stripped: string;
  /** 是否识别为 MCP 工具。 */
  isMcp: boolean;
  /** 解析出的 MCP server 名（仅 `isMcp === true` 且存在 server 段时有值）。 */
  mcpServer?: string;
  /** 精简后的核心工具名（MCP 已移除重复 server 前缀；普通工具为剥离命名空间后的名称）。 */
  toolName: string;
  /** 统一小写下划线形式的核心名，用于跨 CLI 友好名映射与活动归类。 */
  canonicalName: string;
}

export interface ToolDisplayMeta {
  icon: string;
  labelKey: string;
  /** 面向人类的短工具名：MCP 为 `server/tool`，普通工具为剥离命名空间并安全裁剪后的名称。 */
  displayName: string;
  isMcp: boolean;
  category: ToolDisplayCategory;
}

export interface SanitizeToolSubjectOptions {
  /** 可选显示截断上限（不传则不截断）。 */
  maxChars?: number;
}

export interface FormatToolTitleInput {
  name: string;
  subject: string;
  compact?: boolean;
  meta?: ToolDisplayMeta;
  /** 由调用方接入仓库既有 `t(labelKey, { name }, locale)`，不维护平行文案表。 */
  resolveLabel: (labelKey: string, displayName: string) => string;
}

const NAMESPACE_PREFIX_RE = /^(?:default_api|functions|tools|tool|builtin)[:.]/i;

const MCP_DOUBLE_UNDERSCORE_RE = /^mcp__([^_](?:.*?[^_])?)__(.+)$/i;
const MCP_DELIMITED_RE = /^mcp([:/.])([^:/.]+)\1(.+)$/i;
const MCP_SINGLE_UNDERSCORE_RE = /^mcp_(.+)$/i;

/** 将任意风格的工具标识符规范为小写下划线形式（如 `MultiEdit` -> `multi_edit`）。 */
export function canonicalizeToolIdentifier(name: string): string {
  return name
    .trim()
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1_$2')
    .replace(/[^a-zA-Z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .toLowerCase();
}

function normalizeMatchToken(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '');
}

/** 剥离 MCP tool 名中与 server 重复的前缀（如 server=`github`, tool=`github_list_prs` -> `list_prs`）。 */
function dedupeMcpServerPrefix(server: string, rawTool: string): string {
  const serverNorm = normalizeMatchToken(server);
  if (!serverNorm) return rawTool;
  let current = rawTool.trim();
  while (current.length > 0) {
    const lower = current.toLowerCase();
    const candidates = [server.toLowerCase(), serverNorm];
    let matchedPrefixLen = 0;
    for (const prefix of candidates) {
      if (!prefix || !lower.startsWith(prefix)) continue;
      const sep = current[prefix.length];
      if (sep && /^[_.:/-]$/.test(sep) && current.length > prefix.length + 1) {
        matchedPrefixLen = Math.max(matchedPrefixLen, prefix.length + 1);
      }
    }
    if (matchedPrefixLen === 0) break;
    current = current.slice(matchedPrefixLen);
  }
  return current || rawTool.trim();
}

/** 切分单下划线形态 `mcp_<server>_<tool>`，优先识别重复前缀如 `mcp_foo_foo_bar` / `mcp_my-svc_my_svc_run`。 */
function splitSingleUnderscoreMcp(rest: string): { server?: string; tool: string } {
  const tokens = rest.split('_').filter(Boolean);
  if (tokens.length <= 1) return { tool: rest };

  // 1) 多段/单段完全重复前缀：mcp_a_b_a_b_tool 或 mcp_foo_foo_bar
  const maxHalf = Math.floor((tokens.length - 1) / 2);
  for (let k = maxHalf; k >= 1; k--) {
    const left = tokens.slice(0, k).join('_');
    const right = tokens.slice(k, 2 * k).join('_');
    if (normalizeMatchToken(left) === normalizeMatchToken(right)) {
      return { server: left, tool: tokens.slice(2 * k).join('_') };
    }
  }

  // 2) 首段含连字符且后续若干下划线 token 与之等价：mcp_agy-fast_agy_fast_search
  const firstParts = tokens[0].split('-').filter(Boolean);
  if (firstParts.length > 1 && tokens.length > firstParts.length + 1) {
    const candidate = tokens.slice(1, 1 + firstParts.length).join('_');
    if (normalizeMatchToken(tokens[0]) === normalizeMatchToken(candidate)) {
      return { server: tokens[0], tool: tokens.slice(1 + firstParts.length).join('_') };
    }
  }

  // 3) 常规单下划线：第一段为 server，其余为 tool
  return { server: tokens[0], tool: tokens.slice(1).join('_') };
}

/** 解析原始工具名：剥离命名空间前缀、拆解 MCP server/tool 并去重重复前缀。 */
export function parseToolName(rawName: string): ParsedToolName {
  const raw = rawName.trim();
  if (!raw) {
    return { raw: '', stripped: '', isMcp: false, toolName: '', canonicalName: '' };
  }

  let stripped = raw;
  while (NAMESPACE_PREFIX_RE.test(stripped)) {
    const next = stripped.replace(NAMESPACE_PREFIX_RE, '').trim();
    if (!next || next === stripped) break;
    stripped = next;
  }

  const doubleMatch = MCP_DOUBLE_UNDERSCORE_RE.exec(stripped);
  if (doubleMatch) {
    const mcpServer = doubleMatch[1].trim();
    const toolName = dedupeMcpServerPrefix(mcpServer, doubleMatch[2].trim());
    return {
      raw,
      stripped,
      isMcp: true,
      mcpServer,
      toolName,
      canonicalName: canonicalizeToolIdentifier(toolName),
    };
  }

  const delimMatch = MCP_DELIMITED_RE.exec(stripped);
  if (delimMatch) {
    const mcpServer = delimMatch[2].trim();
    const toolName = dedupeMcpServerPrefix(mcpServer, delimMatch[3].trim());
    return {
      raw,
      stripped,
      isMcp: true,
      mcpServer,
      toolName,
      canonicalName: canonicalizeToolIdentifier(toolName),
    };
  }

  const singleMatch = MCP_SINGLE_UNDERSCORE_RE.exec(stripped);
  if (singleMatch) {
    const { server, tool } = splitSingleUnderscoreMcp(singleMatch[1].trim());
    const toolName = server ? dedupeMcpServerPrefix(server, tool) : tool;
    return {
      raw,
      stripped,
      isMcp: true,
      ...(server ? { mcpServer: server } : {}),
      toolName,
      canonicalName: canonicalizeToolIdentifier(toolName),
    };
  }

  return {
    raw,
    stripped,
    isMcp: false,
    toolName: stripped,
    canonicalName: canonicalizeToolIdentifier(stripped),
  };
}

/** 使用 Map 避免命中 `Object.prototype`（如 `constructor`/`toString`/`__proto__`）。 */
const CANONICAL_CATEGORY_MAP: ReadonlyMap<string, Exclude<ToolDisplayCategory, 'mcp' | 'other'>> = new Map([
  // Shell / 命令执行
  ['bash', 'shell'],
  ['shell', 'shell'],
  ['exec', 'shell'],
  ['exec_command', 'shell'],
  ['run_command', 'shell'],
  ['run_terminal_cmd', 'shell'],
  ['terminal', 'shell'],
  ['command_status', 'shell'],
  ['send_command_input', 'shell'],

  // 读取文件
  ['read', 'read'],
  ['read_file', 'read'],
  ['view_file', 'read'],
  ['view_file_outline', 'read'],
  ['view_code_item', 'read'],
  ['open_file', 'read'],
  ['read_notebook', 'read'],
  ['notebook_read', 'read'],
  ['cat', 'read'],

  // 写入文件
  ['write', 'write'],
  ['write_file', 'write'],
  ['write_to_file', 'write'],
  ['create_file', 'write'],
  ['save_file', 'write'],

  // 编辑文件
  ['edit', 'edit'],
  ['edit_file', 'edit'],
  ['multi_edit', 'edit'],
  ['notebook_edit', 'edit'],
  ['apply_patch', 'edit'],
  ['replace_file_content', 'edit'],
  ['multi_replace_file_content', 'edit'],
  ['str_replace_editor', 'edit'],
  ['patch_file', 'edit'],
  ['update_file', 'edit'],

  // 代码/文本检索
  ['grep', 'search_code'],
  ['grep_search', 'search_code'],
  ['ripgrep', 'search_code'],
  ['rg', 'search_code'],
  ['search_code', 'search_code'],
  ['search_files', 'search_code'],
  ['find_in_files', 'search_code'],
  ['codebase_search', 'search_code'],
  ['fast_batch_search', 'search_code'],
  ['find_symbol', 'search_code'],
  ['find_referencing_symbols', 'search_code'],

  // 文件查找与目录列举
  ['glob', 'find_files'],
  ['find_by_name', 'find_files'],
  ['find_files', 'find_files'],
  ['list_dir', 'find_files'],
  ['list_files', 'find_files'],
  ['ls', 'find_files'],
  ['search_dir', 'find_files'],

  // 网络搜索
  ['web_search', 'web_search'],
  ['search_web', 'web_search'],
  ['google_search', 'web_search'],
  ['internet_search', 'web_search'],

  // 网页抓取
  ['web_fetch', 'web_fetch'],
  ['fetch_url', 'web_fetch'],
  ['read_url_content', 'web_fetch'],
  ['open_url', 'web_fetch'],
  ['http_fetch', 'web_fetch'],

  // 子代理与 Swarm 协作
  ['invoke_subagent', 'subagent'],
  ['define_subagent', 'subagent'],
  ['manage_subagents', 'subagent'],
  ['swarm', 'swarm'],

  // 任务与计划
  ['task', 'task'],
  ['task_create', 'task'],
  ['task_update', 'task'],
  ['task_get', 'task'],
  ['task_list', 'task'],
  ['agent', 'task'],
  ['todo_write', 'task'],
  ['update_plan', 'task'],

  // 技能与资源
  ['skill', 'skill'],
  ['read_resource', 'skill'],
  ['list_resources', 'skill'],
]);

const CATEGORY_META_MAP: ReadonlyMap<ToolDisplayCategory, { icon: string; labelKey: string }> = new Map([
  ['shell', { icon: 'bash', labelKey: 'cot.tool.bash' }],
  ['read', { icon: 'read', labelKey: 'cot.tool.read' }],
  ['write', { icon: 'write', labelKey: 'cot.tool.write' }],
  ['edit', { icon: 'write', labelKey: 'cot.tool.write' }],
  ['search_code', { icon: 'search', labelKey: 'cot.tool.search' }],
  ['find_files', { icon: 'search', labelKey: 'cot.tool.search' }],
  ['web_search', { icon: 'search', labelKey: 'cot.tool.search' }],
  ['web_fetch', { icon: 'search', labelKey: 'cot.tool.search' }],
  ['subagent', { icon: 'task', labelKey: 'cot.tool.subagent' }],
  ['swarm', { icon: 'task', labelKey: 'cot.tool.swarm' }],
  ['task', { icon: 'task', labelKey: 'cot.tool.task' }],
  ['skill', { icon: 'default', labelKey: 'cot.tool.skill' }],
  ['mcp', { icon: 'default', labelKey: 'cot.tool.default' }],
  ['other', { icon: 'default', labelKey: 'cot.tool.default' }],
]);

/** 归类原始工具名到统一显示类别（兼容命名空间前缀与 MCP 工具的核心名）。 */
export function classifyToolDisplayCategory(rawName: string): ToolDisplayCategory {
  const parsed = parseToolName(rawName);
  if (!parsed.canonicalName) return 'other';
  const mapped = CANONICAL_CATEGORY_MAP.get(parsed.canonicalName);
  if (mapped) return mapped;
  return parsed.isMcp ? 'mcp' : 'other';
}

/** 折叠多行空白为单行，供单行标题/摘要展示使用。 */
export function collapseDisplayWhitespace(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

/** UTF-16 代理对安全截断：超出 `maxChars` 时追加 `…`，且永不劈裂 emoji 高低代理对。 */
export function truncateDisplayText(text: string, maxChars: number): string {
  if (maxChars <= 0) return '';
  if (text.length <= maxChars) return text;
  let end = maxChars;
  const lastCode = text.charCodeAt(end - 1);
  if (lastCode >= 0xD800 && lastCode <= 0xDBFF) {
    const nextCode = text.charCodeAt(end);
    if (nextCode >= 0xDC00 && nextCode <= 0xDFFF) {
      end -= 1;
    }
  }
  return `${text.slice(0, end)}…`;
}

/** 精简 MCP 工具名为 `server/tool` 短标签（去掉重复 server 前缀并安全裁剪）；非 MCP 返回剥离命名空间后的名称。 */
export function simplifyMcpToolName(rawName: string, maxChars = COT_TOOL_LABEL_MAX_CHARS): string {
  const parsed = parseToolName(rawName);
  if (!parsed.raw) return '';
  let compact: string;
  if (parsed.isMcp) {
    if (parsed.mcpServer && parsed.toolName
      && normalizeMatchToken(parsed.mcpServer) !== normalizeMatchToken(parsed.toolName)) {
      compact = `${parsed.mcpServer}/${parsed.toolName}`;
    } else {
      compact = parsed.toolName || parsed.mcpServer || parsed.stripped;
    }
  } else {
    compact = parsed.stripped;
  }
  return truncateDisplayText(compact, maxChars);
}

/** 解析工具在飞书 CoT 气泡中的图标、i18n labelKey 与精简显示名。
 *  - 先命中精确 canonical 分类表；
 *  - 非精确命中时按核心工具名子串回退（延续原有 `toolMeta` 跨 CLI 兼容语义）；
 *  - MCP 工具保留精简后的 `server/tool` 显示名，同时沿用核心动作的语义图标。 */
export function resolveToolDisplayMeta(rawName: string, maxChars = COT_TOOL_LABEL_MAX_CHARS): ToolDisplayMeta {
  const parsed = parseToolName(rawName);
  const displayName = parsed.isMcp
    ? simplifyMcpToolName(rawName, maxChars)
    : truncateDisplayText(parsed.stripped, maxChars);
  const exactCategory = parsed.canonicalName ? CANONICAL_CATEGORY_MAP.get(parsed.canonicalName) : undefined;
  if (exactCategory) {
    const meta = CATEGORY_META_MAP.get(exactCategory)!;
    return {
      icon: meta.icon,
      labelKey: meta.labelKey,
      displayName,
      isMcp: parsed.isMcp,
      category: exactCategory,
    };
  }

  const n = parsed.toolName.toLowerCase();
  if (n.includes('bash') || n.includes('shell') || n.includes('command') || /(^|[^a-z])exec([^a-z]|$)/.test(n)) {
    return { icon: 'bash', labelKey: 'cot.tool.bash', displayName, isMcp: parsed.isMcp, category: 'shell' };
  }
  if (n.includes('write') || n.includes('edit') || n.includes('patch')) {
    return { icon: 'write', labelKey: 'cot.tool.write', displayName, isMcp: parsed.isMcp, category: 'edit' };
  }
  if (n.includes('read') || n.includes('notebook')) {
    return { icon: 'read', labelKey: 'cot.tool.read', displayName, isMcp: parsed.isMcp, category: 'read' };
  }
  if (n.includes('grep') || n.includes('glob') || n.includes('search') || n.includes('fetch')) {
    return { icon: 'search', labelKey: 'cot.tool.search', displayName, isMcp: parsed.isMcp, category: 'search_code' };
  }
  if (n.includes('subagent')) {
    return { icon: 'task', labelKey: 'cot.tool.subagent', displayName, isMcp: parsed.isMcp, category: 'subagent' };
  }
  if (n === 'swarm' || n.startsWith('swarm_') || n.endsWith('_swarm')) {
    return { icon: 'task', labelKey: 'cot.tool.swarm', displayName, isMcp: parsed.isMcp, category: 'swarm' };
  }
  if (n.includes('task') || n.includes('todo') || n.includes('plan')) {
    return { icon: 'task', labelKey: 'cot.tool.task', displayName, isMcp: parsed.isMcp, category: 'task' };
  }
  return {
    icon: 'default',
    labelKey: 'cot.tool.default',
    displayName,
    isMcp: parsed.isMcp,
    category: parsed.isMcp ? 'mcp' : 'other',
  };
}

/** 统一生成 CoT 工具节点标题（覆盖普通与 compact 分支，标签完全复用 `cot.tool.*` i18n）。
 *  - `compact` 模式下 `shell` 优先展示 subject，MCP 工具名精简为 `server/tool`，其余保留紧凑名称；
 *  - 普通模式下 MCP 工具直接以 `server/tool` 作友好前缀，非 MCP 工具由 `resolveLabel(labelKey, displayName)` 查 i18n。 */
export function formatToolDisplayTitle(input: FormatToolTitleInput): string {
  const { name, subject, compact, resolveLabel } = input;
  const meta = input.meta ?? resolveToolDisplayMeta(name);
  if (compact && name !== 'apply_patch') {
    if (name === 'shell' && subject) return subject;
    if (name !== 'shell') {
      const compactName = meta.isMcp ? meta.displayName : (meta.displayName || name);
      return subject ? `${compactName} ${subject}` : compactName;
    }
  }
  const label = meta.isMcp
    ? meta.displayName
    : resolveLabel(meta.labelKey, meta.displayName || name);
  if (!label) return subject;
  if (!subject || subject === label) return label;
  return `${label} · ${subject}`;
}

const URL_CREDENTIALS_RE = /(https?:\/\/[^\s/:@]+):([^\s/@]+)@/g;
const URL_SENSITIVE_QUERY_RE = /([?&](?:access_token|refresh_token|id_token|auth_token|token|api_key|apikey|api-key|secret|client_secret|app_secret|password|passwd|pwd|sig|signature|x-amz-signature|x-amz-credential)=)([^&#\s"']+)/gi;
const BEARER_TOKEN_RE = /(\bBearer\s+)([A-Za-z0-9._~+/-]{8,}=*)/gi;
const CLI_SENSITIVE_FLAG_RE = /(--?(?:token|access-token|api-key|apikey|secret|client-secret|app-secret|password|passwd|pwd|auth|authorization|cookie|private-key)\b(?:\s*=\s*|\s+))(?:"[^"]*"|'[^']*'|[^\s"'&;|]+)/gi;
const ENV_SENSITIVE_ASSIGN_RE = /(\b(?:[A-Z0-9_]*?(?:TOKEN|SECRET|API_KEY|APIKEY|ACCESS_KEY|PRIVATE_KEY|PASSWORD|PASSWD|AUTH_KEY|COOKIE|CREDENTIAL))=(?!\$))(?:"[^"]*"|'[^']*'|[^\s"'&;|,]+)/g;
const LOWER_SENSITIVE_ASSIGN_RE = /(\b(?:token|access_token|api_key|apikey|secret|client_secret|app_secret|password|passwd|pwd)=(?!\$))(?:"[^"]*"|'[^']*'|[^\s"'&;|,]+)/gi;
const KNOWN_SECRET_LITERAL_RE = /\b(?:sk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9]{16,}|glpat-[A-Za-z0-9_-]{12,}|xox[baprs]-[A-Za-z0-9-]{10,}|AIza[0-9A-Za-z_-]{20,}|AKIA[0-9A-Z]{16})\b/g;

const TRUNCATED_JSON_SKELETON_RE = /^\{\s*"[^"]+"\s*:\s*["{[]?$/;

/** 对主题中的敏感凭据与参数碎片进行脱敏（不影响普通命令、路径或常规 URL）。 */
export function redactSensitiveToolFragments(text: string): string {
  if (!text) return '';
  return text
    .replace(URL_CREDENTIALS_RE, `$1:${COT_REDACTED_PLACEHOLDER}@`)
    .replace(URL_SENSITIVE_QUERY_RE, `$1${COT_REDACTED_PLACEHOLDER}`)
    .replace(BEARER_TOKEN_RE, `$1${COT_REDACTED_PLACEHOLDER}`)
    .replace(CLI_SENSITIVE_FLAG_RE, `$1${COT_REDACTED_PLACEHOLDER}`)
    .replace(ENV_SENSITIVE_ASSIGN_RE, `$1${COT_REDACTED_PLACEHOLDER}`)
    .replace(LOWER_SENSITIVE_ASSIGN_RE, `$1${COT_REDACTED_PLACEHOLDER}`)
    .replace(KNOWN_SECRET_LITERAL_RE, COT_REDACTED_PLACEHOLDER);
}

/** 清洗、脱敏并按需裁剪工具主题文本：折叠空白、过滤裸截断 JSON 残片、脱敏凭据。 */
export function sanitizeToolSubject(raw: string, options: SanitizeToolSubjectOptions = {}): string {
  const { maxChars } = options;
  const collapsed = collapseDisplayWhitespace(raw);
  if (!collapsed || TRUNCATED_JSON_SKELETON_RE.test(collapsed)) return '';
  const cleaned = redactSensitiveToolFragments(collapsed);
  return maxChars !== undefined ? truncateDisplayText(cleaned, maxChars) : cleaned;
}

/** 从 shell 工具参数 JSON 中提取首条可执行命令（同时兼容 `command`、`cmd`、`CommandLine` 与 argv 数组），
 *  剥离常见 shell 包装器与无害 `cd` 前缀；非完整 JSON 或无命令时返回 `undefined`。 */
export function extractShellCommandFromArgs(args: string): string | undefined {
  let input: unknown;
  try {
    const parsed = JSON.parse(args);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined;
    const o = parsed as Record<string, unknown>;
    input = o.command ?? o.cmd ?? o.CommandLine;
  } catch {
    return undefined;
  }
  if (Array.isArray(input) && input.every(s => typeof s === 'string')) {
    input = input.join(' ');
  }
  if (typeof input !== 'string') return undefined;
  let command = input.trim();
  if (!command) return undefined;
  command = command.replace(/^(?:\S+\/)?(?:ba|z)?sh\s+-(?:l?c|c)\s+['"]?/, '');
  // 剥离前置 cd / export PATH=... 等常见无害启动壳（最多剥两层，保持首命令判定的安全语义）。
  for (let i = 0; i < 2; i++) {
    const stripped = command
      .replace(/^cd\s+[^;&|\n]+(?:&&|;)\s*/, '')
      .replace(/^export\s+[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|[^\s;&|\n]+)\s*(?:&&|;)\s*/, '');
    if (stripped === command) break;
    command = stripped;
  }
  return command || undefined;
}

/** 按「对人类读者辨识度」排序的工具主题提取字段：优先尊重显式 `toolSummary`，
 *  再依次覆盖 shell 命令、文件路径、检索/URL 与兜底描述，并保留 Antigravity subagent/swarm 字段在后。 */
export const COT_TOOL_SUBJECT_FIELDS = [
  'toolSummary',
  'command', 'cmd', 'CommandLine', 'file_path', 'notebook_path', 'path', 'TargetFile', 'AbsolutePath',
  'pattern', 'query', 'url', 'Url', 'skill', 'subject',
  'toolAction', 'description', 'prompt', 'code',
  // Antigravity subagent/swarm fields stay after the pre-existing fallbacks so
  // this shared list does not change precedence for other transcript parsers.
  'Role', 'name', 'title', 'Prompt', 'brief', 'action',
] as const;
