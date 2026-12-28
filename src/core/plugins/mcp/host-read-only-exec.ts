import { execFile } from 'node:child_process';
import type { ReadOnlyExtensionConfig } from '../../read-only-tool-options.js';
import { realpathSync, statSync } from 'node:fs';
import { basename } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import {
  evaluateReadOnlyCredentialPath,
  canonicalizeReadOnlyPath,
  isCredentialFilename,
  isPathWithin,
} from '../../read-only-credential-paths.js';

const OUTPUT_BYTES = 64 * 1024;
const EXEC_TIMEOUT_MS = 20_000;
const MAX_ARGS = 48;
const MAX_ARG_BYTES = 8 * 1024;

export type { ReadOnlyExtensionConfig } from '../../read-only-tool-options.js';

export interface ReadOnlyExecContext {
  homeDir: string;
  cwd: string;
  extensions?: readonly ReadOnlyExtensionConfig[];
  exec?: ReadOnlyExecFile;
}

export interface ReadOnlyCommandResult {
  ok: boolean;
  output: string;
  unavailable?: boolean;
  truncated?: boolean;
}

export interface ReadOnlyExecOptions {
  cwd: string;
  env: NodeJS.ProcessEnv;
  timeout: number;
  maxBuffer: number;
  shell: false;
}

export type ReadOnlyExecFile = (
  file: string,
  args: readonly string[],
  options: ReadOnlyExecOptions,
) => Promise<{ stdout: string; stderr: string }>;

type Validation = { ok: true; args: string[] } | { ok: false; reason: string };
type GitValidation = { ok: true; args: string[]; revisions: string[] } | { ok: false; reason: string };
type Failure = { ok: false; reason: string };

const LARK_READ_COMMANDS = new Set([
  'docs +fetch', 'docs +history-list', 'docs +history-revert-status', 'docs +search',
  'wiki +member-list', 'wiki +node-get', 'wiki +node-list', 'wiki +space-list',
  'wiki members list', 'wiki nodes list', 'wiki spaces get', 'wiki spaces get_node', 'wiki spaces list',
  'sheets +cells-get', 'sheets +cells-search', 'sheets +changeset-get', 'sheets +chart-list',
  'sheets +cond-format-list', 'sheets +cond-format-result-get', 'sheets +csv-get', 'sheets +dropdown-get',
  'sheets +filter-list', 'sheets +filter-view-list', 'sheets +float-image-list', 'sheets +history-list',
  'sheets +history-revert-status', 'sheets +pivot-list', 'sheets +revision-get', 'sheets +sheet-info',
  'sheets +sparkline-list', 'sheets +table-get', 'sheets +workbook-info', 'sheets spreadsheets get',
  'sheets spreadsheet.sheets find', 'sheets spreadsheet.sheet.filters get',
  'base +app-block-get', 'base +app-block-get-data', 'base +app-block-list', 'base +app-get',
  'base +app-page-get', 'base +app-page-list', 'base +base-block-list', 'base +base-get',
  'base +button-rule-get', 'base +dashboard-block-get', 'base +dashboard-block-get-data',
  'base +dashboard-block-list', 'base +dashboard-get', 'base +dashboard-list', 'base +dashboard-share-get',
  'base +data-query', 'base +field-extension-get', 'base +field-get', 'base +field-list',
  'base +field-search-options', 'base +form-detail', 'base +form-get', 'base +form-list',
  'base +form-questions-list', 'base +form-share-get', 'base +record-get', 'base +record-history-list',
  'base +record-list', 'base +record-search', 'base +role-get', 'base +role-list', 'base +table-get',
  'base +table-list', 'base +template-categories', 'base +template-list', 'base +template-search',
  'base +title-resolve', 'base +url-resolve', 'base +view-get', 'base +view-get-card',
  'base +view-get-filter', 'base +view-get-group', 'base +view-get-sort', 'base +view-get-timebar',
  'base +view-get-visible-fields', 'base +view-list', 'base +workflow-get', 'base +workflow-list',
  'base +workspace-entity-list',
  'drive +batch-query-comments', 'drive +inspect', 'drive +list-comments', 'drive +list-replies',
  'drive +member-list', 'drive +permission-get-setting', 'drive +search', 'drive +secure-label-list',
  'drive +version-history', 'drive files list', 'drive file.comments list', 'drive file.comment.replys list',
  'drive file.statistics get', 'drive file.view_records list', 'drive metas batch_query',
  'drive permission.public get', 'drive quota_details get',
  'calendar +agenda', 'calendar +freebusy', 'calendar +get', 'calendar +list-attendees',
  'calendar +meeting', 'calendar +search-event', 'calendar calendars get', 'calendar calendars list',
  'calendar calendars primary', 'calendar calendars search', 'calendar event.attendees list',
  'calendar events get', 'calendar events instance_view', 'calendar events search_event',
  'calendar events share_info', 'calendar freebusys list',
  'im +chat-list', 'im +chat-members-list', 'im +chat-messages-list', 'im +chat-search',
  'im +feed-group-list', 'im +feed-group-list-item', 'im +feed-group-query-item', 'im +feed-shortcut-list',
  'im +flag-list', 'im +message-read-users', 'im +messages-mget', 'im +messages-read-status',
  'im +messages-search', 'im +threads-messages-list', 'im chat.join_requests list', 'im chat.members bots',
  'im chat.members get', 'im chat.moderation get', 'im chat.nickname get', 'im chat.user_setting batch_query',
  'im chats get', 'im feed.groups batch_query', 'im messages read_status', 'im messages read_users', 'im pins list',
]);

const GH_READ_COMMANDS = new Set([
  'issue list', 'issue view', 'issue status',
  'pr list', 'pr view', 'pr diff', 'pr checks', 'pr status',
  'release list', 'release view', 'run list', 'run view', 'repo view', 'repo list',
  'search issues', 'search prs', 'search code', 'search repos',
]);

const GIT_READ_COMMANDS = new Set([
  'status', 'log', 'show', 'diff', 'blame', 'branch', 'tag', 'rev-parse', 'ls-files',
]);

const LARK_VALUE_FLAGS = new Set([
  '--doc', '--document-id', '--doc-format', '--detail', '--scope', '--keyword', '--lang', '--revision-id',
  '--start-block-id', '--end-block-id', '--context-before', '--context-after', '--max-depth',
  '--query', '--search', '--find', '--filter', '--sort', '--dsl', '--limit', '--page-token', '--page-size',
  '--space-id', '--node-token', '--obj-token', '--obj-type', '--parent-node-token', '--spreadsheet-token',
  '--sheet-id', '--range', '--app-token', '--table-id', '--record-id', '--view-id', '--field-id',
  '--dashboard-id', '--block-id', '--role-id', '--form-id', '--share-token', '--url', '--name', '--type',
  '--folder-token', '--file-token', '--comment-id', '--reply-id', '--calendar-id', '--event-id',
  '--start-time', '--end-time', '--time-min', '--time-max', '--user-id', '--chat-id', '--member-ids',
  '--member-types', '--message-id', '--message-ids', '--thread-id', '--order', '--order-by', '--format',
  '--count', '--offset', '--category', '--title', '--token', '--date', '--timezone', '--user-ids',
  '--room-ids', '--attendee-ids', '--flag-type', '--item-ids', '--chat-type', '--types', '--sender-id',
]);
const LARK_BOOL_FLAGS = new Set([
  '--help', '-h', '--page-all', '--all', '--full', '--simple', '--with-ids', '--outline',
  '--no-detail', '--exclude-muted', '--asc', '--desc', '--latest',
]);
const GH_VALUE_FLAGS = new Set([
  '--repo', '-R', '--limit', '-L', '--state', '-s', '--assignee', '-a', '--author', '-A',
  '--label', '-l', '--milestone', '--search', '-S', '--sort', '--order', '--json', '--fields',
  '--branch', '-b', '--base', '-B', '--head', '-H', '--workflow', '--event', '--status', '--actor',
  '--created', '--commit', '--job', '-j', '--owner', '--language', '--topic',
  '--visibility', '--archived', '--fork', '--follower', '--matches', '--match', '--size', '--updated',
]);
const GH_BOOL_FLAGS = new Set(['--help', '-h', '--log-failed', '--patch', '--name-only']);
const GIT_VALUE_FLAGS = new Set([
  '--max-count', '-n', '--skip', '--since', '--until', '--after', '--before', '--author', '--committer',
  '--grep', '--format', '--pretty', '--date', '--abbrev', '--unified', '-U', '--inter-hunk-context',
  '--diff-algorithm', '--find-renames', '-M', '--find-copies', '-C', '--diff-filter', '--relative',
  '--default', '--exclude', '--exclude-pattern', '--ignore-matching-lines', '-I',
]);
const GIT_BOOL_FLAGS = new Set([
  '--help', '-h', '--short', '-s', '--branch', '-b', '--porcelain', '--long', '--ignored', '--no-color',
  '--oneline', '--decorate', '--graph', '--all', '--stat', '--summary', '--name-only', '--name-status',
  '--shortstat', '--numstat', '--patch', '-p', '--no-patch', '--follow', '--first-parent', '--no-merges',
  '--merges', '--reverse', '--topo-order', '--date-order', '--author-date-order', '--root', '--no-ext-diff',
  '--no-textconv', '--no-renames', '--no-prefix', '--cached', '--staged', '--quiet', '--list', '-l',
  '--remotes', '-r', '--contains', '--no-contains', '--merged', '--no-merged', '--show-current',
  '--show-toplevel', '--show-prefix', '--show-cdup', '--git-dir', '--absolute-git-dir', '--is-inside-work-tree',
  '--is-inside-git-dir', '--is-bare-repository', '--verify', '--quiet', '--cached', '--others', '--modified',
  '--deleted', '--stage', '--unmerged', '--killed', '--directory', '--empty-directory', '--eol', '--full-name',
  '--recurse-submodules', '--ignore-submodules', '--no-recurse-submodules', '--ignore-space-change', '-b',
  '--ignore-all-space', '-w', '--ignore-blank-lines', '--function-context', '-W', '--word-diff',
  '--follow', '--show-email', '--show-name', '--show-number', '--line-porcelain', '--porcelain', '--incremental',
]);
const GIT_ALWAYS_DENIED = new Set([
  '-c', '--config', '--config-env', '--ext-diff', '--textconv', '--output', '--exec', '--exec-path',
  '--upload-pack', '--receive-pack', '--template', '--no-index', '--interactive', '--edit', '--reedit-message',
  '--work-tree', '--namespace', '--super-prefix', '--html-path', '--man-path', '--info-path',
]);

function denied(reason: string): Failure {
  return { ok: false, reason };
}

function safeRawArgs(input: unknown): string[] | undefined {
  if (!Array.isArray(input) || input.length === 0 || input.length > MAX_ARGS) return undefined;
  if (!input.every(arg => typeof arg === 'string' && arg.length > 0 && !arg.includes('\0')
    && !/[\r\n]/.test(arg) && Buffer.byteLength(arg) <= MAX_ARG_BYTES)) return undefined;
  return [...input] as string[];
}

function commandName(positionals: readonly string[], domains: ReadonlySet<string>): string | undefined {
  for (const length of [3, 2]) {
    const candidate = positionals.slice(0, length).join(' ');
    if (domains.has(candidate)) return candidate;
  }
  return undefined;
}

function validateFlagArgs(
  raw: readonly string[],
  commands: ReadonlySet<string>,
  valueFlags: ReadonlySet<string>,
  boolFlags: ReadonlySet<string>,
): { ok: true; command: string } | { ok: false; reason: string } {
  const positionals: string[] = [];
  for (let index = 0; index < raw.length; index++) {
    const arg = raw[index];
    if (arg.startsWith('-') && arg !== '-') {
      const equals = arg.indexOf('=');
      const flag = equals >= 0 ? arg.slice(0, equals) : arg;
      if (boolFlags.has(flag)) {
        if (equals >= 0) return denied(`只读标志 ${flag} 不接受赋值`);
        continue;
      }
      if (!valueFlags.has(flag)) return denied(`未放行的参数：${flag}`);
      if (equals < 0) {
        const value = raw[++index];
        if (value === undefined || value.startsWith('-')) return denied(`${flag} 缺少安全参数值`);
      } else if (equals === arg.length - 1) return denied(`${flag} 缺少安全参数值`);
      continue;
    }
    positionals.push(arg);
  }
  const command = commandName(positionals, commands);
  if (!command) return denied('子命令不在宿主只读白名单内');
  return { ok: true, command };
}

export function validateLarkReadArgs(input: readonly string[]): Validation {
  const args = safeRawArgs(input);
  if (!args) return denied('lark 参数必须是非空、有限长度的字符串数组');
  const parsed = validateFlagArgs(args, LARK_READ_COMMANDS, LARK_VALUE_FLAGS, LARK_BOOL_FLAGS);
  if (!parsed.ok) return parsed;
  // The host bot identity is pinned below; callers can neither select another
  // identity/profile nor inject a raw API method, output path or write payload.
  return { ok: true, args };
}

export function validateGhReadArgs(input: readonly string[]): Validation {
  const args = safeRawArgs(input);
  if (!args) return denied('gh 参数必须是非空、有限长度的字符串数组');
  const parsed = validateFlagArgs(args, GH_READ_COMMANDS, GH_VALUE_FLAGS, GH_BOOL_FLAGS);
  if (!parsed.ok) return parsed;
  if (args.includes('--log-failed') && parsed.command !== 'run view') {
    return denied('--log-failed 仅允许用于 gh run view');
  }
  return { ok: true, args };
}

function gitPathIsSafe(repo: string, path: string, homeDir: string): string | undefined {
  if (!path || /[*?[\]{}:]/.test(path)) return 'Git pathspec 必须是明确的普通路径，不接受通配或扩展语法';
  const decision = evaluateReadOnlyCredentialPath(path, { homeDir, cwd: repo });
  if (!decision.allow) return decision.reason;
  if (!isPathWithin(repo, decision.path)) return 'Git 路径不得逃逸当前仓库';
  if (isCredentialFilename(path)) return 'Git 不得读取凭据文件';
  return undefined;
}

export function validateGitReadArgs(input: readonly string[], repo: string, homeDir: string): GitValidation {
  const args = safeRawArgs(input);
  if (!args) return denied('git 参数必须是非空、有限长度的字符串数组');
  const command = args[0];
  if (!GIT_READ_COMMANDS.has(command)) return denied('git 子命令不在宿主只读白名单内');
  let afterSeparator = false;
  let fileForBlame: string | undefined;
  const positionals: string[] = [];
  for (let index = 1; index < args.length; index++) {
    const arg = args[index];
    if (arg === '--') { afterSeparator = true; continue; }
    const flag = arg.split('=', 1)[0];
    if (GIT_ALWAYS_DENIED.has(flag) || flag === '-c') return denied(`禁止的 Git 参数：${flag}`);
    if (!afterSeparator && arg.startsWith('-')) {
      if (GIT_BOOL_FLAGS.has(flag)) {
        if (arg.includes('=')) return denied(`只读标志 ${flag} 不接受赋值`);
        continue;
      }
      if (!GIT_VALUE_FLAGS.has(flag)) return denied(`未放行的 Git 参数：${flag}`);
      if (!arg.includes('=')) {
        const value = args[++index];
        if (value === undefined || value.startsWith('-')) return denied(`${flag} 缺少安全参数值`);
      }
      continue;
    }
    if (!afterSeparator && arg.includes(':')) {
      const objectPath = arg.slice(arg.indexOf(':') + 1);
      if (!objectPath || objectPath.startsWith('/') || objectPath.split('/').includes('..')) {
        return denied('Git 对象路径不得指向凭据文件或逃逸仓库');
      }
      const reason = gitPathIsSafe(repo, objectPath, homeDir);
      if (reason) return denied(reason);
      if (command === 'blame') fileForBlame = arg;
      continue;
    }
    if (afterSeparator || command === 'status' || command === 'ls-files') {
      const reason = gitPathIsSafe(repo, arg, homeDir);
      if (reason) return denied(reason);
      continue;
    }
    if (command === 'blame') fileForBlame = arg;
    positionals.push(arg);
  }
  if (command === 'branch' || command === 'tag') {
    // Positional names can create/delete refs depending on the other flags;
    // the read-only surface accepts list filters only after --list.
    const positional = args.slice(1).filter(arg => !arg.startsWith('-'));
    if (positional.length > 0 && !args.includes('--list') && !args.includes('-l')) {
      return denied(`git ${command} 仅允许列表查询`);
    }
  }
  if (command === 'blame') {
    if (!fileForBlame) return denied('git blame 需要明确的文件路径');
    const reason = gitPathIsSafe(repo, fileForBlame, homeDir);
    if (reason) return denied(reason);
  }
  const revisions = command === 'blame'
    ? positionals.slice(0, -1)
    : ['show', 'log', 'diff'].includes(command) ? positionals : [];
  return { ok: true, args, revisions };
}

export function redactReadOnlyOutput(input: string): string {
  return input
    .replace(/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g, '[REDACTED PRIVATE KEY]')
    .replace(/((?:proxy-)?authorization(?:"|')?\s*[:=]\s*(?:"|')?)(?:bearer\s+|basic\s+)?([^\s,"'}]+)/gi, '$1[REDACTED]')
    .replace(/((?:set-)?cookie(?:"|')?\s*[:=]\s*(?:"|')?)[^\r\n]+/gi, '$1[REDACTED]')
    .replace(/((?:access_?token|refresh_?token|app_?secret|client_?secret|api_?key|password)(?:"|')?\s*[:=]\s*(?:"|')?)([^\s,"'}]+)/gi, '$1[REDACTED]')
    .replace(/\b(?:gh[pousr]_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{16,}|sk-[A-Za-z0-9_-]{20,})\b/g, '[REDACTED TOKEN]')
    .replace(/\b[ut]-[A-Za-z0-9_-]{20,}\b/g, '[REDACTED TOKEN]');
}

function limitedOutput(stdout: string, stderr: string): { output: string; truncated: boolean } {
  const combined = stdout + (stderr ? `${stdout ? '\n' : ''}${stderr}` : '');
  const redacted = redactReadOnlyOutput(combined);
  const bytes = Buffer.from(redacted);
  if (bytes.byteLength <= OUTPUT_BYTES) return { output: redacted, truncated: false };
  const decoder = new StringDecoder('utf8');
  const text = decoder.write(bytes.subarray(0, OUTPUT_BYTES));
  return { output: `${text}\n… [output truncated to ${OUTPUT_BYTES} bytes]`, truncated: true };
}

async function defaultExec(file: string, args: readonly string[], options: ReadOnlyExecOptions) {
  return new Promise<{ stdout: string; stderr: string }>((resolvePromise, reject) => {
    execFile(file, [...args], options, (error, stdout, stderr) => {
      const result = { stdout: String(stdout), stderr: String(stderr) };
      if (error) reject(Object.assign(error, result));
      else resolvePromise(result);
    });
  });
}

function safeEnvironment(kind: 'git' | 'gh' | 'lark' | 'extension', pinnedWorktree?: string, filterDrivers: readonly string[] = []): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, NO_COLOR: '1', PAGER: 'cat', TERM: 'dumb' };
  delete env.GIT_EXTERNAL_DIFF;
  delete env.GIT_DIFF_OPTS;
  if (kind === 'git') {
    for (const key of [
      'GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY',
      'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_PREFIX', 'GIT_CONFIG', 'GIT_CONFIG_PARAMETERS',
      'GIT_ATTR_SOURCE', 'GIT_NAMESPACE', 'GIT_CEILING_DIRECTORIES',
    ]) delete env[key];
    for (const key of Object.keys(env)) {
      if (/^GIT_CONFIG_(?:KEY|VALUE)_\d+$/.test(key)) delete env[key];
    }
    Object.assign(env, {
      GIT_PAGER: 'cat', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null',
      GIT_CONFIG_NOSYSTEM: '1', GIT_ATTR_NOSYSTEM: '1', GH_PAGER: 'cat',
      GIT_NO_LAZY_FETCH: '1', GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0',
      GIT_LITERAL_PATHSPECS: '1', GIT_NO_REPLACE_OBJECTS: '1',
    });
    const pinnedConfig: Array<readonly [string, string]> = [
      ['core.fsmonitor', 'false'],
      ...(pinnedWorktree ? [['core.worktree', pinnedWorktree] as const] : []),
      ['core.pager', 'cat'],
      ['diff.external', ''],
      ['core.attributesFile', '/dev/null'],
      ...filterDrivers.flatMap(driver => [
        ['filter.' + driver + '.clean', '/bin/cat'] as const,
        ['filter.' + driver + '.smudge', '/bin/cat'] as const,
      ]),
    ];
    env.GIT_CONFIG_COUNT = String(pinnedConfig.length);
    pinnedConfig.forEach(([key, value], index) => {
      env[`GIT_CONFIG_KEY_${index}`] = key;
      env[`GIT_CONFIG_VALUE_${index}`] = value;
    });
  }
  if (kind === 'gh') Object.assign(env, { GH_PAGER: 'cat', GH_NO_UPDATE_NOTIFIER: '1' });
  return env;
}

type GitFilterDiscovery = { ok: true; drivers: string[] } | { ok: false; output: string };

/** A rev:path is already constrained by path policy. Bare revisions need a
 * server-side type check: showing a blob (including an abbreviated SHA or a tag
 * peeled to one) bypasses every filename-based patch guard. */
async function rejectBlobGitRevisions(
  revisions: readonly string[],
  repo: string,
  context: ReadOnlyExecContext,
): Promise<string | undefined> {
  const run = context.exec ?? defaultExec;
  for (const revision of revisions) {
    try {
      const result = await run('git', [
        '--no-optional-locks', '--no-pager', '-C', repo, 'cat-file', '-t', `${revision}^{}`,
      ], {
        cwd: repo,
        env: safeEnvironment('git', repo),
        timeout: EXEC_TIMEOUT_MS,
        maxBuffer: 512 * 1024,
        shell: false,
      });
      const type = result.stdout.trim();
      if (type === 'blob') return 'Git 裸 blob 读取无法绑定到安全源码路径，已拒绝';
      if (type !== 'commit' && type !== 'tree') return 'Git 对象类型无法证明不含裸 blob，已拒绝';
    } catch {
      return '无法核实 Git 对象类型，已按只读策略拒绝执行';
    }
  }
  return undefined;
}

/** Git config itself never runs attribute filters. Enumerate the effective
 * local/include filter drivers first, then override every executable form in
 * the actual read child. Unknown or failed discovery is a hard refusal. */
async function discoverGitFilterDrivers(
  repo: string,
  context: ReadOnlyExecContext,
): Promise<GitFilterDiscovery> {
  const run = context.exec ?? defaultExec;
  try {
    const result = await run('git', [
      '--no-optional-locks', '--no-pager', '-C', repo,
      'config', '--local', '--includes', '--name-only', '--null', '--get-regexp', '^filter\\.',
    ], {
      cwd: repo,
      env: safeEnvironment('git', repo),
      timeout: EXEC_TIMEOUT_MS,
      maxBuffer: 512 * 1024,
      shell: false,
    });
    const drivers = new Set<string>();
    for (const key of result.stdout.split('\0').filter(Boolean)) {
      const parts = key.split('.');
      const action = parts.at(-1)?.toLowerCase();
      if (parts[0]?.toLowerCase() !== 'filter' || !action || !['clean', 'smudge', 'process'].includes(action)) continue;
      if (action === 'process') {
        return { ok: false, output: 'Git filter.process 需要执行外部协议进程，只读模式拒绝该仓库' };
      }
      const driver = parts.slice(1, -1).join('.');
      if (!driver || /[\r\n\0=]/.test(driver) || Buffer.byteLength(driver) > 256) {
        return { ok: false, output: 'Git filter 配置包含无法安全固定的 driver，已拒绝读取' };
      }
      drivers.add(driver);
    }
    return { ok: true, drivers: [...drivers] };
  } catch (rawError) {
    const error = rawError as { code?: string | number; stdout?: string; stderr?: string };
    // git config --get-regexp uses status 1 for "no matches". That is a valid
    // empty filter set, not evidence that the repository is unreadable.
    if (error.code === 1 && !error.stdout && !error.stderr) return { ok: true, drivers: [] };
    return { ok: false, output: '无法核实 Git filter 配置，已按只读策略拒绝执行' };
  }
}

async function execute(
  file: string,
  args: readonly string[],
  kind: 'git' | 'gh' | 'lark' | 'extension',
  context: ReadOnlyExecContext,
  pinnedWorktree?: string,
  guardSensitiveDiff = false,
  filterDrivers: readonly string[] = [],
): Promise<ReadOnlyCommandResult> {
  const run = context.exec ?? defaultExec;
  try {
    const result = await run(file, args, {
      cwd: context.cwd,
      env: safeEnvironment(kind, pinnedWorktree, filterDrivers),
      timeout: EXEC_TIMEOUT_MS,
      maxBuffer: 512 * 1024,
      shell: false,
    });
    if (guardSensitiveDiff && sensitiveDiffOutput(`${result.stdout}\n${result.stderr}`)) {
      return { ok: false, output: 'Git 输出包含受保护凭据文件的差异，已整体拦截；请改为明确的安全源码路径' };
    }
    const limited = limitedOutput(result.stdout, result.stderr);
    return { ok: true, ...limited };
  } catch (rawError) {
    const error = rawError as NodeJS.ErrnoException & { stdout?: string; stderr?: string; killed?: boolean };
    if (guardSensitiveDiff && sensitiveDiffOutput(`${error.stdout ?? ''}\n${error.stderr ?? ''}`)) {
      return { ok: false, output: 'Git 输出包含受保护凭据文件的差异，已整体拦截；请改为明确的安全源码路径' };
    }
    const limited = limitedOutput(error.stdout ?? '', error.stderr ?? '');
    const unavailable = error.code === 'ENOENT';
    const detail = unavailable
      ? `${file} 未安装在宿主机或不在 PATH 中`
      : error.killed || error.code === 'ETIMEDOUT'
        ? `${file} 只读查询超时，已终止`
        : `${file} 只读查询失败${error.code ? `（${String(error.code)}）` : ''}`;
    return {
      ok: false,
      unavailable,
      truncated: limited.truncated,
      output: `${detail}${limited.output ? `\n${limited.output}` : ''}`,
    };
  }
}

function sensitiveDiffOutput(text: string): boolean {
  for (const rawLine of text.split('\n')) {
    if (!/^(?:diff --git |\+\+\+ |--- |rename (?:from|to) |copy (?:from|to) )/.test(rawLine)) continue;
    const line = rawLine.replaceAll('"', '').replaceAll("'", '');
    if (line.startsWith('diff --git ')) {
      const body = line.slice('diff --git '.length);
      const separator = body.lastIndexOf(' b/');
      const paths = separator >= 0
        ? [body.slice(0, separator).replace(/^a\//, ''), body.slice(separator + 3)]
        : [body];
      if (paths.some(isCredentialFilename)) return true;
    } else {
      const path = line.replace(/^(?:\+\+\+ |--- |rename (?:from|to) |copy (?:from|to) )/, '').replace(/^[ab]\//, '');
      if (isCredentialFilename(path)) return true;
    }
    for (const rawToken of line.split(/\s+/)) {
      const token = rawToken.replace(/^['"]|['"]$/g, '').replace(/^[ab]\//, '');
      if (isCredentialFilename(token)) return true;
    }
  }
  return false;
}

export async function runBotmuxGitRead(
  input: { repo: string; args: readonly string[] },
  context: ReadOnlyExecContext,
): Promise<ReadOnlyCommandResult> {
  const repoDecision = evaluateReadOnlyCredentialPath(input.repo, { homeDir: context.homeDir, cwd: context.cwd });
  if (!repoDecision.allow) return { ok: false, output: repoDecision.reason ?? '仓库路径被只读策略拒绝' };
  const workspaceDecision = canonicalizeReadOnlyPath(context.cwd, context.cwd);
  if (!workspaceDecision.ok || !isPathWithin(workspaceDecision.path, repoDecision.path)) {
    return { ok: false, output: 'Git 仓库必须位于当前会话工作区内（含 canonical/symlink 检查）' };
  }
  try {
    if (!statSync(repoDecision.path).isDirectory()) return { ok: false, output: 'Git 仓库路径必须是目录' };
  } catch {
    return { ok: false, output: 'Git 仓库目录不存在或不可访问' };
  }
  const validation = validateGitReadArgs(input.args, repoDecision.path, context.homeDir);
  if (!validation.ok) return { ok: false, output: validation.reason };
  const [command, ...rest] = validation.args;
  const filterDiscovery = await discoverGitFilterDrivers(repoDecision.path, { ...context, cwd: repoDecision.path });
  if (!filterDiscovery.ok) return { ok: false, output: filterDiscovery.output };
  const revisionError = await rejectBlobGitRevisions(validation.revisions, repoDecision.path, { ...context, cwd: repoDecision.path });
  if (revisionError) return { ok: false, output: revisionError };
  const diffGuard = ['log', 'show', 'diff', 'blame'].includes(command)
    ? ['--no-ext-diff', '--no-textconv'] : [];
  const result = await execute(
    'git',
    ['--no-optional-locks', '--no-pager', '--work-tree', repoDecision.path, '-C', repoDecision.path, command, ...diffGuard, ...rest],
    'git',
    { ...context, cwd: repoDecision.path },
    repoDecision.path,
    true,
    filterDiscovery.drivers,
  );
  return result;
}

export async function runBotmuxGhRead(args: readonly string[], context: ReadOnlyExecContext): Promise<ReadOnlyCommandResult> {
  const validation = validateGhReadArgs(args);
  if (!validation.ok) return { ok: false, output: validation.reason };
  return execute('gh', validation.args, 'gh', context);
}

export async function runBotmuxLarkRead(args: readonly string[], context: ReadOnlyExecContext): Promise<ReadOnlyCommandResult> {
  const validation = validateLarkReadArgs(args);
  if (!validation.ok) return { ok: false, output: validation.reason };
  return execute('lark-cli', [...validation.args, '--as', 'bot'], 'lark', context);
}

function safeExtensionName(value: string): boolean {
  return /^[a-z][a-z0-9-]{0,39}$/.test(value);
}

export async function runBotmuxExtensionRead(
  input: { extension: string; operation: string; args?: readonly string[] },
  context: ReadOnlyExecContext,
): Promise<ReadOnlyCommandResult> {
  const config = context.extensions?.find(extension => extension.name === input.extension);
  if (!config || !safeExtensionName(config.name)) return { ok: false, output: '未配置的只读扩展' };
  const prefix = config.commands[input.operation];
  if (!prefix || prefix.length === 0 || !safeRawArgs(prefix)) return { ok: false, output: '未配置的只读扩展操作' };
  if (!config.executable.startsWith('/') || config.executable.includes('\0')) {
    return { ok: false, output: '只读扩展 executable 必须是管理员配置的绝对路径' };
  }
  if (new Set(['sh', 'bash', 'dash', 'zsh', 'fish', 'env', 'node', 'bun', 'python', 'python3', 'ruby', 'perl'])
    .has(basename(config.executable))) {
    return { ok: false, output: 'shell 与通用解释器不能注册为只读扩展' };
  }
  let executable: string;
  try {
    executable = realpathSync.native(config.executable);
    if (new Set(['sh', 'bash', 'dash', 'zsh', 'fish', 'env', 'node', 'bun', 'python', 'python3', 'ruby', 'perl'])
      .has(basename(executable))) return { ok: false, output: 'shell 与通用解释器不能注册为只读扩展' };
    if (!statSync(executable).isFile()) return { ok: false, output: '只读扩展 executable 不是文件' };
  } catch {
    return { ok: false, output: '只读扩展 executable 不存在或不可访问' };
  }
  const extra = input.args ?? [];
  if (extra.length > 8 || extra.some(arg => typeof arg !== 'string' || !arg
    || arg.startsWith('-') || !/^[A-Za-z0-9][A-Za-z0-9._/@:=+-]{0,255}$/.test(arg))) {
    return { ok: false, output: '扩展仅接受白名单操作后的安全位置参数，不接受命令行选项' };
  }
  return execute(executable, [...prefix, ...extra], 'extension', context);
}
