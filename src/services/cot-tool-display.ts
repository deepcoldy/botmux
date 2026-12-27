/**
 * cot-tool-display.ts — CoT 工具名称友好化、MCP 前缀精简、摘要提取与安全脱敏裁剪。
 *
 * 零依赖纯函数模块（仅使用语言内建），供 `cot-subject.ts`（转写层 dependency-free）
 * 与 `task-progress-activity.ts` 共用，消除散落在各处的工具名清洗、分类与截断逻辑。
 */

/** 工具显示名称默认最大长度（单行标题内紧凑展示）。 */
export const COT_TOOL_LABEL_MAX_CHARS = 48;

/** 脱敏替换占位符。 */
export const COT_REDACTED_PLACEHOLDER = '[REDACTED]';

export type ToolDisplayLocale = 'zh' | 'en';

export type ToolDisplayCategory =
  | 'shell'
  | 'read'
  | 'write'
  | 'edit'
  | 'search_code'
  | 'find_files'
  | 'web_search'
  | 'web_fetch'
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

export interface HumanizeToolNameOptions {
  locale?: ToolDisplayLocale;
  maxChars?: number;
}

export interface SanitizeToolSubjectOptions {
  /** 是否把 `/Users/<name>/...`、`/home/<name>/...`、`C:\Users\<name>\...` 缩写为 `~/...`。默认 true。 */
  shortenHomePath?: boolean;
  /** 可选显示截断上限（不传则不截断）。 */
  maxChars?: number;
}

export interface FormatToolTitleOptions {
  locale?: ToolDisplayLocale;
  /** 显式传入的已提取主题（优先级高于从 args/input 提取）。 */
  subject?: string;
  /** 工具标签上限，默认 `COT_TOOL_LABEL_MAX_CHARS`。 */
  maxLabelChars?: number;
  /** 主题摘要上限，默认 80。 */
  maxSubjectChars?: number;
  /** 是否缩写本地主目录路径，默认 true。 */
  shortenHomePath?: boolean;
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

const CANONICAL_CATEGORY_MAP: Readonly<Record<string, Exclude<ToolDisplayCategory, 'mcp' | 'other'>>> = {
  // Shell / 命令执行
  bash: 'shell',
  shell: 'shell',
  exec: 'shell',
  exec_command: 'shell',
  run_command: 'shell',
  run_terminal_cmd: 'shell',
  terminal: 'shell',
  command_status: 'shell',
  send_command_input: 'shell',

  // 读取文件
  read: 'read',
  read_file: 'read',
  view_file: 'read',
  view_file_outline: 'read',
  view_code_item: 'read',
  open_file: 'read',
  read_notebook: 'read',
  notebook_read: 'read',
  cat: 'read',

  // 写入文件
  write: 'write',
  write_file: 'write',
  write_to_file: 'write',
  create_file: 'write',
  save_file: 'write',

  // 编辑文件
  edit: 'edit',
  edit_file: 'edit',
  multi_edit: 'edit',
  notebook_edit: 'edit',
  apply_patch: 'edit',
  replace_file_content: 'edit',
  multi_replace_file_content: 'edit',
  str_replace_editor: 'edit',
  patch_file: 'edit',
  update_file: 'edit',

  // 代码/文本检索
  grep: 'search_code',
  grep_search: 'search_code',
  ripgrep: 'search_code',
  rg: 'search_code',
  search_code: 'search_code',
  search_files: 'search_code',
  find_in_files: 'search_code',
  codebase_search: 'search_code',
  fast_batch_search: 'search_code',
  find_symbol: 'search_code',
  find_referencing_symbols: 'search_code',

  // 文件查找与目录列举
  glob: 'find_files',
  find_by_name: 'find_files',
  find_files: 'find_files',
  list_dir: 'find_files',
  list_files: 'find_files',
  ls: 'find_files',
  search_dir: 'find_files',

  // 网络搜索
  web_search: 'web_search',
  search_web: 'web_search',
  google_search: 'web_search',
  internet_search: 'web_search',

  // 网页抓取
  web_fetch: 'web_fetch',
  fetch_url: 'web_fetch',
  read_url_content: 'web_fetch',
  open_url: 'web_fetch',
  http_fetch: 'web_fetch',

  // 任务与子代理
  task: 'task',
  task_create: 'task',
  task_update: 'task',
  invoke_subagent: 'task',
  agent: 'task',
  todo_write: 'task',
  update_plan: 'task',

  // 技能与资源
  skill: 'skill',
  read_resource: 'skill',
  list_resources: 'skill',
};

const CATEGORY_FRIENDLY_LABELS: Readonly<
  Record<Exclude<ToolDisplayCategory, 'mcp' | 'other'>, readonly [zh: string, en: string]>
> = {
  shell: ['执行命令', 'Run command'],
  read: ['读取文件', 'Read file'],
  write: ['写入文件', 'Write file'],
  edit: ['编辑文件', 'Edit file'],
  search_code: ['搜索代码', 'Search code'],
  find_files: ['查找文件', 'Find files'],
  web_search: ['搜索网页', 'Web search'],
  web_fetch: ['获取网页', 'Fetch URL'],
  task: ['任务处理', 'Task'],
  skill: ['调用技能', 'Skill'],
};

/** 归类原始工具名到统一显示类别（兼容命名空间前缀与 MCP 工具的核心名）。 */
export function classifyToolDisplayCategory(rawName: string): ToolDisplayCategory {
  const parsed = parseToolName(rawName);
  if (!parsed.canonicalName) return 'other';
  const mapped = CANONICAL_CATEGORY_MAP[parsed.canonicalName];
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

/** 将原始工具名映射为面向人类的友好短标签。
 *  - 内置常见工具映射为中/英文友好标签（如 `default_api:run_command` -> `执行命令`）；
 *  - MCP 工具精简为 `server/tool`（保留 server 辨识度并去掉 `mcp_xxx_xxx_` 重复前缀）；
 *  - 其余未知工具剥离命名空间前缀并安全裁剪。 */
export function humanizeToolName(rawName: string, options: HumanizeToolNameOptions = {}): string {
  const { locale = 'zh', maxChars = COT_TOOL_LABEL_MAX_CHARS } = options;
  const parsed = parseToolName(rawName);
  if (!parsed.raw) return '';
  if (parsed.isMcp) {
    return simplifyMcpToolName(rawName, maxChars);
  }
  const known = CANONICAL_CATEGORY_MAP[parsed.canonicalName];
  if (known) {
    return CATEGORY_FRIENDLY_LABELS[known][locale === 'en' ? 1 : 0];
  }
  return truncateDisplayText(parsed.stripped, maxChars);
}

/** 从对象或 JSON 字符串中优先提取显式 `toolSummary`（折叠单行，空白返回 `''`）。 */
export function extractExplicitToolSummary(input: unknown): string {
  if (!input) return '';
  if (typeof input === 'string') {
    const raw = input.trim();
    if (!raw.startsWith('{')) return '';
    try {
      return extractExplicitToolSummary(JSON.parse(raw));
    } catch {
      const m = raw.match(/"toolSummary"\s*:\s*"((?:[^"\\]|\\.)*)"/);
      if (!m) return '';
      try {
        const value = JSON.parse(`"${m[1]}"`);
        return typeof value === 'string' ? collapseDisplayWhitespace(value) : '';
      } catch {
        return '';
      }
    }
  }
  if (typeof input !== 'object' || Array.isArray(input)) return '';
  const summary = (input as Record<string, unknown>).toolSummary;
  return typeof summary === 'string' ? collapseDisplayWhitespace(summary) : '';
}

const URL_CREDENTIALS_RE = /(https?:\/\/[^\s/:@]+):([^\s/@]+)@/g;
const URL_SENSITIVE_QUERY_RE = /([?&](?:access_token|refresh_token|id_token|auth_token|token|api_key|apikey|api-key|secret|client_secret|app_secret|password|passwd|pwd|sig|signature|x-amz-signature|x-amz-credential)=)([^&#\s"']+)/gi;
const BEARER_TOKEN_RE = /(\bBearer\s+)([A-Za-z0-9._~+/-]{8,}=*)/gi;
const CLI_SENSITIVE_FLAG_RE = /(--?(?:token|access-token|api-key|apikey|secret|client-secret|app-secret|password|passwd|pwd|auth|authorization|cookie|private-key)\b(?:\s*=\s*|\s+))(?:"[^"]*"|'[^']*'|[^\s"'&;|]+)/gi;
const ENV_SENSITIVE_ASSIGN_RE = /(\b(?:[A-Z0-9_]*?(?:TOKEN|SECRET|API_KEY|APIKEY|ACCESS_KEY|PRIVATE_KEY|PASSWORD|PASSWD|AUTH_KEY|COOKIE|CREDENTIAL))=(?!\$))(?:"[^"]*"|'[^']*'|[^\s"'&;|,]+)/g;
const LOWER_SENSITIVE_ASSIGN_RE = /(\b(?:token|access_token|api_key|apikey|secret|client_secret|app_secret|password|passwd|pwd)=(?!\$))(?:"[^"]*"|'[^']*'|[^\s"'&;|,]+)/gi;
const KNOWN_SECRET_LITERAL_RE = /\b(?:sk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9]{16,}|glpat-[A-Za-z0-9_-]{12,}|xox[baprs]-[A-Za-z0-9-]{10,}|AIza[0-9A-Za-z_-]{20,}|AKIA[0-9A-Z]{16})\b/g;

const MAC_HOME_PATH_RE = /(^|[\s"'`=(])\/Users\/[^/\s"'`)+,;]+(?=\/|$)/g;
const LINUX_HOME_PATH_RE = /(^|[\s"'`=(])\/home\/[^/\s"'`)+,;]+(?=\/|$)/g;
const WIN_HOME_PATH_RE = /(^|[\s"'`=(])[A-Za-z]:\\Users\\[^\\\s"'`)+,;]+(?=\\|$)/g;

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

/** 将本地主目录路径缩写为 `~`，隐藏系统用户名并节省单行标题宽度。 */
export function shortenHomePathFragments(text: string): string {
  if (!text) return '';
  return text
    .replace(MAC_HOME_PATH_RE, '$1~')
    .replace(LINUX_HOME_PATH_RE, '$1~')
    .replace(WIN_HOME_PATH_RE, '$1~');
}

/** 清洗、脱敏并按需裁剪工具主题文本：折叠空白、过滤裸截断 JSON 残片、脱敏凭据与可选缩写主目录路径。 */
export function sanitizeToolSubject(raw: string, options: SanitizeToolSubjectOptions = {}): string {
  const { shortenHomePath = true, maxChars } = options;
  const collapsed = collapseDisplayWhitespace(raw);
  if (!collapsed || TRUNCATED_JSON_SKELETON_RE.test(collapsed)) return '';
  let cleaned = redactSensitiveToolFragments(collapsed);
  if (shortenHomePath) {
    cleaned = shortenHomePathFragments(cleaned);
  }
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
 *  再依次覆盖 shell 命令、文件路径、检索/URL 与兜底描述。 */
export const COT_TOOL_SUBJECT_FIELDS = [
  'toolSummary',
  'command', 'cmd', 'CommandLine', 'file_path', 'notebook_path', 'path', 'TargetFile', 'AbsolutePath',
  'pattern', 'query', 'url', 'Url', 'skill', 'subject',
  'toolAction', 'description', 'prompt', 'code',
] as const;

function extractRawSubjectForTitle(argsOrInput: unknown): string {
  if (argsOrInput === undefined || argsOrInput === null) return '';
  if (typeof argsOrInput === 'string') {
    const raw = argsOrInput.trim();
    if (!raw) return '';
    if (raw.startsWith('{')) {
      try {
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          return extractRawSubjectForTitle(parsed);
        }
      } catch {
        const summary = extractExplicitToolSummary(raw);
        if (summary) return summary;
        for (const key of COT_TOOL_SUBJECT_FIELDS) {
          const m = raw.match(new RegExp(`"${key}"\\s*:\\s*"((?:[^"\\\\]|\\\\.)*)"`));
          if (!m) continue;
          try {
            const decoded = JSON.parse(`"${m[1]}"`);
            if (typeof decoded === 'string' && decoded.trim()) return decoded;
          } catch { /* bad escape */ }
        }
        return '';
      }
    }
    return raw;
  }
  if (typeof argsOrInput !== 'object' || Array.isArray(argsOrInput)) return '';
  const o = argsOrInput as Record<string, unknown>;
  for (const key of COT_TOOL_SUBJECT_FIELDS) {
    const v = o[key];
    if (typeof v === 'string' && v.trim().length > 0) return v;
    if (Array.isArray(v) && v.length > 0) {
      const last = String(v[v.length - 1] ?? '').trim();
      if (last.length > 0) return last;
    }
  }
  return '';
}

/** 统一生成工具展示标题：`友好工具名 · 脱敏裁剪后的主题摘要`（无主题或与标签重复时仅返回标签）。 */
export function formatToolDisplayTitle(
  rawName: string,
  argsOrInput?: unknown,
  options: FormatToolTitleOptions = {},
): string {
  const {
    locale = 'zh',
    subject: explicitSubject,
    maxLabelChars = COT_TOOL_LABEL_MAX_CHARS,
    maxSubjectChars = 80,
    shortenHomePath = true,
  } = options;
  const label = humanizeToolName(rawName, { locale, maxChars: maxLabelChars });
  const rawSubject = explicitSubject?.trim()
    ? explicitSubject
    : extractRawSubjectForTitle(argsOrInput);
  const subject = sanitizeToolSubject(rawSubject, { shortenHomePath, maxChars: maxSubjectChars });
  if (!label) return subject;
  if (!subject || subject === label) return label;
  return `${label} · ${subject}`;
}
