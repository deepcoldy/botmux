export type BotMemoryCategory = 'topic' | 'preference' | 'decision' | 'entity' | 'pattern';
export type BotMemoryEntryKind = 'page' | 'inbox' | 'meta';
export type BotMemorySource = 'bot' | 'global' | 'none';
export type BotMemoryScheduleMode = 'daily' | 'weekly' | 'interval';
export type BotMemoryApprovalMode = 'manual' | 'auto';
export type BotMemoryProposalStatus = 'pending' | 'applied' | 'rejected' | 'conflict';

export interface MemorySuppression {
  title: string;
  matches: Array<{ rejectionId: string; rejectionTitle: string }>;
}
export interface MemoryRejection {
  id: string;
  category: string;
  title: string;
  summary: string;
  body: string;
  createdAt: string;
  sourceSessions: string[];
}

export interface BotMemoryAutoCompileConfig {
  enabled: boolean;
  /** 调度模式：按天 / 按周 / 按间隔；缺省时旧状态兼容为 'interval' */
  scheduleMode?: BotMemoryScheduleMode;
  /** 'HH:MM'，daily/weekly 模式使用，默认 '22:00' */
  time?: string;
  /** 0=周日 .. 6=周六，weekly 模式使用（去重升序），默认 [1, 3, 5] */
  weekdays?: number[];
  /** IANA 时区，默认本机时区 */
  timezone?: string;
  /** 允许范围：15–1440，默认 60（interval 模式使用） */
  intervalMinutes: number;
  /** 审批模式：默认 'manual'（需人工确认） */
  approvalMode?: BotMemoryApprovalMode;
}

export interface BotMemoryProposalChange {
  action: 'create' | 'update';
  path: string;
  category: BotMemoryCategory;
  title: string;
  summary: string;
  sources: string[];
  beforeBody: string;
  afterBody: string;
  beforeEtag: string | null;
  diffPreview: string;
  addedLines: number;
  removedLines: number;
}

export interface BotMemoryProposal {
  suppressed?: MemorySuppression[];
  submittedChoices?: Array<'write' | 'skip' | 'never'>;
  id: string;
  nonce: string;
  wikiRoot: string;
  createdAt: string;
  trigger: 'manual' | 'scheduled';
  status: BotMemoryProposalStatus;
  resolvedAt?: string;
  resolvedBy?: string;
  commitSha?: string | null;
  error?: string;
  conflictPaths?: string[];
  cardMessageId?: string;
  ownerOpenId?: string;
  processedInboxPaths: string[];
  processedTraceSessionIds: string[];
  skippedTraceSessionIds: string[];
  changes: BotMemoryProposalChange[];
}

export interface BotMemoryEntrySummary {
  path: string;            // 相对路径，如 "preferences/working-style.md" 或 "inbox/2026-12-19-xxx.md"
  title: string;           // frontmatter.title || 首行 # 标题 || 去扩展名文件名
  kind: BotMemoryEntryKind;
  category?: BotMemoryCategory;
  summary: string;         // 截断至 ≤140 字符的单行摘要
  updatedAt: string;       // ISO-8601
  lineCount: number;
  bytes: number;
  editable: boolean;       // formal page 为 true，meta (index/SCHEMA/log) 为 false
  deletable: boolean;      // formal page 与 inbox 为 true，meta 为 false
}

export interface BotMemoryCompileSummary {
  compiledAt: string;
  changed: boolean;
  processedInbox: number;
  processedTraces: number;
  skippedTraces: number;
  touchedPages: string[];
}

export interface BotMemoryCompilerStatus {
  mode: 'bot-cli';
  /** 当前 Bot 是否支持本体无工具沙箱模型提炼 */
  available: boolean;
  /** available === false 时的稳定原因码（来自 currentBotCliUnavailableReason） */
  unavailableReason?: string;
  /** 后台整理作业实时状态 */
  status: 'idle' | 'running';
  running?: boolean;
  /** 当前作业或最近结算作业的标识 */
  runId?: string;
  /** 每轮整理最终结算后递增 */
  runSeq?: number;
  /** status === 'running' 时的开始时间 ISO-8601 */
  startedAt: string | null;
  /** 最近一次整理失败的稳定错误码 */
  lastErrorCode?: string | null;
  /** 兼容旧响应中的错误码 */
  lastError: string | null;
  lastErrorAt: string | null;
  /** 最近一次成功整理的结果摘要 */
  lastResult: BotMemoryCompileSummary | null;
}

export interface BotMemoryOverview {
  rejections: MemoryRejection[];
  lastSuppressed: MemorySuppression[];
  extractionRules: string;
  extractionRulesCustomized: boolean;
  fixedExtractionRules: string;
  compiler?: BotMemoryCompilerStatus;
  ok: true;
  enabled: boolean;                // source !== 'none' && wikiValid
  needsRepair: boolean;            // source !== 'none' && !wikiValid（如目录被删）
  source: BotMemorySource;
  root: string | null;             // 当前生效路径（仅展示在高级设置）
  inheritedGlobalRoot: string | null;
  globalConfigUnreadable: boolean; // 若全局 config.json 非 ENOENT 读取失败为 true
  maxIndexLines: number | null;
  maxIndexBytes: number | null;
  traceSupported: boolean;         // feishu 且非 apiOnly 为 true
  traceEnabled: boolean;           // 已配置有效且存在的 traceDir
  hasSavedTracePolicy: boolean;    // 停用后仍保留了 traceScope/regex 等策略
  traceIncludePrivate: boolean;
  traceDir: string | null;
  autoCompile: BotMemoryAutoCompileConfig;
  pendingProposal?: BotMemoryProposal | null;
  stats: {
    pageCount: number;             // 正式记忆数（不含 index/SCHEMA/log/inbox）
    inboxCount: number;            // 待整理便签数
    pendingTraceCount: number;     // 尚未整理的新对话数
    indexLines: number;
    indexMaxLines: number;
    lastCompiledAt: string | null;
    lastLintStatus: 'unknown' | 'pass' | 'fail';
    lastLintWarnings: number;
    lastLintErrors: number;
  };
  entries: BotMemoryEntrySummary[];
  /** 已保存但目录失效/被拒绝时的错误码 */
  issueCode?: string;
}

export interface BotMemoryPageDetail {
  ok: true;
  path: string;
  title: string;
  kind: BotMemoryEntryKind;
  category?: BotMemoryCategory;
  summary: string;
  body: string;            // 去掉 YAML frontmatter 后的正文（meta/inbox 若无 frontmatter 则为全文）
  raw: string;             // 完整原始内容
  updatedAt: string;
  lineCount: number;
  bytes: number;
  editable: boolean;
  deletable: boolean;
  etag: string;            // raw 的 SHA-256 hex，用于并发冲突检测
}

// POST /enable 请求体
export interface EnableBotMemoryRequest {
  includePrivate?: boolean;    // 仅在新建且无已有 trace 策略时生效，默认 false
  template?: 'personal' | 'team' | 'research'; // 默认 'personal'
  forceSeparate?: boolean;     // 若当前继承全局 Wiki，显式为 true 时才新建本 Bot 独立目录
}
// 响应：BotMemoryOverview & { compiledWiki: CompiledWikiConfig | null; createdWiki: boolean; createdTrace: boolean; preservedTracePolicy: boolean }

// POST /disable 请求体：{}
// 响应：BotMemoryOverview & { compiledWiki: null; preservedPath: string | null }

// PUT /page 请求体
export interface SaveBotMemoryPageRequest {
  /** 新建时省略 path，由后端根据 category + title 自动生成防重名路径 */
  path?: string;
  title: string;
  category?: BotMemoryCategory; // 新建默认 'topic'
  summary?: string;
  body: string;
  expectedEtag?: string;        // 更新已有页时必传，不匹配返回 409 { ok: false, error: 'conflict' }
}
// 响应：BotMemoryPageDetail

// POST /notes 请求体
export interface AddBotMemoryNoteRequest {
  title: string;
  body: string;
  kind?: BotMemoryCategory | 'human_feedback' | 'corrected'; // 默认 'topic'
}
// 响应：{ ok: true; path: string; entry: BotMemoryEntrySummary }

// POST /compile 响应
export type CompileBotMemoryResponse =
  | {
      ok: true;
      started: true;
      alreadyRunning: boolean;
      overview: BotMemoryOverview;
    }
  | {
      ok: true;
      started?: false;
      alreadyRunning?: false;
      changed: boolean;
      processedInbox: number;
      processedTraces: number;
      skippedTraces?: number;
      touchedPages: string[];
      commitSha: string | null;
      compiledAt: string;
      overview: BotMemoryOverview;
    };

// PUT /settings 请求体
export interface UpdateBotMemorySettingsRequest {
  extractionRules?: string | null;
  removeRejectionId?: string;
  autoCompile?: {
    enabled: boolean;
    scheduleMode?: BotMemoryScheduleMode;
    time?: string;
    weekdays?: number[];
    timezone?: string;
    intervalMinutes?: number;
    approvalMode?: BotMemoryApprovalMode;
  };
  traceIncludePrivate?: boolean;
  compiledWiki?: { root: string; maxIndexLines?: number; maxIndexBytes?: number } | null;
}

// POST /proposals/:proposalId/approve|reject 响应
export interface ResolveBotMemoryProposalResponse {
  ok: true;
  proposal: BotMemoryProposal;
  overview: BotMemoryOverview;
}
// 响应：BotMemoryOverview & { compiledWiki?: CompiledWikiConfig | null }

// POST /lint 响应
export interface LintBotMemoryResult {
  ok: true;
  passed: boolean;
  errors: Array<{ file?: string; code?: string; message: string }>;
  warnings: Array<{ file?: string; code?: string; message: string }>;
  indexLines: number;
  indexMaxLines: number;
}

// GET /history 响应
export interface BotMemoryHistoryResult {
  ok: true;
  commits: Array<{ sha: string; shortSha: string; message: string; date: string }>;
}

// POST /rollback 请求体：{ sha: string }
// 响应：{ ok: true; restoredSha: string; newCommitSha: string; overview: BotMemoryOverview }

const errors = new Set([
  'compiler_unavailable',
  'analyzer_timeout',
  'invalid_compiler_output',
  'compiler_failed',
  'compile_aborted',
  'conflict',
  'proposal_pending',
  'proposal_conflict',
  'proposal_not_found',
  'proposal_not_pending',
  'proposal_store_corrupted',
  'invalid_proposal_id',
  'invalid_schedule_mode',
  'invalid_time',
  'invalid_timezone',
  'invalid_weekdays',
  'invalid_approval_mode',
  'wiki_dir_not_empty',
  'global_config_unreadable',
  'deny_roots_unavailable',
  'lint_failed',
  'configuration_changed',
  'owner_required',
  'bot_owner_required',
  'proposal_choices_conflict',
  'rejection_check_failed',
  'invalid_proposal_choices',
  'empty_extraction_rules',
  'extraction_rules_too_long',
  'invalid_rejection_id',
  'feature_unavailable',
  'control_csrf_invalid',
  'invalid_path',
  'not_found',
  'page_not_found',
  'note_too_long',
  'lock_timeout',
  'git_commit_failed',
  'git_staged_conflict',
  'rollback_dirty_worktree',
  'wiki_dir_conflict',
  'git_unavailable',
  'invalid_trace_scope',
  'invalid_trace_group_regex',
  'wiki_root_denied',
  'memory_not_enabled',
  'git_read_failed',
  'invalid_note',
  'slug_exhausted',
  'index_capacity_exceeded',
  'state_write_failed',
  'state_file_unreadable',
  'pending_settlement_unresolved',
  'git_index_not_empty',
  'git_reset_failed',
  'recovery_incomplete',
  'file_unreadable',
  'commit_not_found',
  'invalid_commit_tree',
  'too_large',
  'unknown',
]);

export function normalizeMemoryErrorCode(code: unknown, httpStatus?: number): string {
  if (code === 'file_too_large' || httpStatus === 413) return 'too_large';
  return typeof code === 'string' && errors.has(code) ? code : 'unknown';
}

export function memoryErrorKey(code: unknown, httpStatus?: number): string {
  return 'botMemory.error.' + normalizeMemoryErrorCode(code, httpStatus);
}
