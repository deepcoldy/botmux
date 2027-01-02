import type { CotEntry } from '../types.js';
import { isClaudeFamilyCliId } from '../adapters/cli/types.js';
import {
  classifyToolDisplayCategory,
  parseToolName,
  redactSensitiveToolFragments,
  simplifyMcpToolName,
} from './cot-tool-display.js';

export function supportsTaskSummary(cli: string | undefined): boolean {
  return cli === 'codex-app' || cli === 'codex' || cli === 'traex' || isClaudeFamilyCliId(cli);
}

// Only fixed category keys and short, bounded descriptors (file basename,
// test file, PR number, executable/tool name) may cross the progress channel.
// Never forward raw command text, tool arguments, tool results or file contents.
const labels = {
  read: ['查阅代码', 'Reading code'],
  edit: ['修改代码', 'Editing files'],
  changes: ['核对代码变更', 'Checking changes'],
  pr: ['查询 PR 状态', 'Checking PRs'],
  ci: ['核对 CI 状态', 'Checking CI'],
  build: ['构建项目', 'Building'],
  test: ['运行测试', 'Running tests'],
  typecheck: ['类型检查', 'Type checking'],
  lint: ['代码检查', 'Linting'],
  search: ['检索资料', 'Searching'],
  command: ['执行命令', 'Running commands'],
  wait: ['等待中', 'Waiting'],
  subtask: ['处理子任务', 'Working on subtask'],
  plan: ['更新任务计划', 'Updating plan'],
  tool: ['使用工具', 'Using tool'],
} as const;
export type ToolActivity = keyof typeof labels;

export function isToolActivity(value: unknown): value is ToolActivity {
  return typeof value === 'string' && Object.hasOwn(labels, value);
}

export function toolActivityLabel(value: unknown, en: boolean): string | undefined {
  return isToolActivity(value) ? labels[value][en ? 1 : 0] : undefined;
}

export type ToolProgressState = 'running' | 'done' | 'failed';

/** One bounded structured action for the live progress fallback. */
export interface ToolProgressFact {
  id?: string;
  activity: ToolActivity;
  detail?: string;
  state: ToolProgressState;
}

/** Wire update emitted for a single tool call/result inside `turn_progress`. */
export interface ToolProgressUpdate {
  id?: string;
  state: 'started' | 'returned';
  activity?: ToolActivity;
  detail?: string;
  failed?: boolean;
}

export const TOOL_ACTIVITY_DETAIL_MAX_CHARS = 60;
export const THOUGHT_HEADING_MAX_CHARS = 80;

/** Bound and flatten a descriptor at both producer and trust boundaries. */
export function boundToolActivityDetail(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const clean = value.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (!clean) return undefined;
  const chars = Array.from(clean);
  return chars.length > TOOL_ACTIVITY_DETAIL_MAX_CHARS
    ? `${chars.slice(0, TOOL_ACTIVITY_DETAIL_MAX_CHARS - 1).join('')}…`
    : clean;
}

/** Bound/flatten one display line for the live reasoning heading. */
export function boundThoughtHeading(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const clean = value.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (!clean) return undefined;
  const chars = Array.from(clean);
  return chars.length > THOUGHT_HEADING_MAX_CHARS
    ? `${chars.slice(0, THOUGHT_HEADING_MAX_CHARS - 1).join('')}…`
    : clean;
}

/**
 * Live reasoning heading, borrowed from openai/codex's TUI
 * `StatusHeader::from_summary`: use the last usable line of the model's
 * reasoning summary as the status text instead of a generic "Working".
 * Codex gets a curated `reasoning_summary` stream; Claude-family CLIs expose
 * thinking blocks, so take the last non-empty line with the same markdown
 * cleanup (`#` / `**` markers, skip empty or partial HTML/code lines).
 */
export function thoughtActivityHeading(text: unknown): string | undefined {
  if (typeof text !== 'string') return undefined;
  const lines = text.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  const raw = lines.at(-1);
  if (!raw) return undefined;
  let line = raw.replace(/^#+/, '').trim().replace(/^(?:[-+*]\s+|\d+[.)]\s+)/, '').trim();
  if (!line || line === '*' || line === '<' || line === '<!' || line === '<!-' || line.startsWith('<!--')
    || line.startsWith('```') || line.startsWith('~~~')) return undefined;
  if (line.startsWith('**')) {
    const rest = line.slice(2);
    const close = rest.indexOf('**');
    if (close < 0) return undefined;
    line = `${rest.slice(0, close)}${rest.slice(close + 2)}`.trim();
    if (!line) return undefined;
  }
  const clean = boundThoughtHeading(line);
  if (!clean || !/[\p{L}\p{N}]/u.test(clean)) return undefined;
  return clean;
}

const MCP_PR_ACTIONS = new Set([
  'list_prs', 'list_pull_requests', 'get_pr', 'get_pull_request', 'view_pr', 'pr_status',
]);
const MCP_CI_ACTIONS = new Set([
  'list_workflow_runs', 'get_workflow_run', 'list_check_runs', 'get_check_runs', 'pr_checks',
]);
const FILE_TOOL_NAMES = new Set(['Read', 'Write', 'Edit', 'MultiEdit', 'NotebookEdit']);
const READ_SHELL_RE = /^(?:rg|grep|egrep|fgrep|cat|head|tail|find|sed|awk|ls|tree|wc|nl|less|more|stat|file|cut|sort|uniq|tr|jq|diff|cmp|xxd|od)\b/;
const GIT_PREFIX_RE = /^git(?:\s+(?:-C\s+\S+|--no-pager|-c\s+\S+|--git-dir=\S+|--work-tree=\S+))*\s+([\w-]+)/;
const GIT_INSPECT_SUBCOMMANDS_RE = /^(?:diff|log|show|status|rev-parse|merge-base|branch|remote|tag|blame|grep|ls-files|describe|shortlog|reflog|name-rev)$/;
const LAUNCHER_SCRIPT_RE = /^(?:\S+\/)?(?:bun|npm|pnpm|yarn|cargo|go|gradle|\.\/gradlew)\s+(?:run\s+)?([\w:.-]+)/;
const TEST_FILE_RE = /(?:^|[\s'"=])((?:[\w.-]+\/)*[\w.-]+\.(?:test|spec)\.[cm]?[jt]sx?|(?:[\w.-]+\/)*test_[\w-]+\.py|(?:[\w.-]+\/)*[\w-]+_test\.go)(?=$|[\s'";|&)])/g;

function shellCommandText(call: Extract<CotEntry, { kind: 'tool_call' }>): string | undefined {
  // `subject` is extracted before the args truncation in the transcript layer,
  // so long commands keep their launcher instead of failing JSON.parse here.
  let raw: string | undefined;
  if (typeof call.subject === 'string' && call.subject.trim()) raw = call.subject;
  else {
    try {
      const args = JSON.parse(call.args);
      let input = args?.command ?? args?.cmd ?? args?.CommandLine;
      if (Array.isArray(input) && input.every((s: unknown) => typeof s === 'string')) input = input.join(' ');
      if (typeof input === 'string' && input.trim()) raw = input;
    } catch {
      raw = undefined;
    }
  }
  // Command text is display data; redact credentials/tokens with the shared CoT rule.
  return raw ? redactSensitiveToolFragments(raw) : undefined;
}

function isShellTool(name: string): boolean {
  return classifyToolDisplayCategory(name) === 'shell';
}

function normalizedCommand(raw: string): string {
  let command = raw.trim();
  for (;;) {
    const next = command
      .replace(/^[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|\S+)\s+/, '')
      .replace(/^env\s+(?:(?:[A-Za-z_][A-Za-z0-9_]*=\S+)\s+)*/, '')
      .replace(/^(?:\S+\/)?(?:ba|z)?sh\s+-(?:l?c|c)\s+['"]?/, '')
      .replace(/^cd\s+[^;&|\n]+(?:&&|;)\s*/, '')
      .replace(/^export\s+[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|[^\s;&|\n]+)\s*(?:&&|;)\s*/, '')
      .replace(/^set\s+[^;&|\n]+(?:&&|;|\n)\s*/, '');
    if (next === command) break;
    command = next;
  }
  return command;
}

function classifyDirectToolName(name: string | undefined): ToolActivity | undefined {
  if (!name) return undefined;
  if (/^(?:vitest|jest|pytest|mocha|ava)$/.test(name)) return 'test';
  if (/^(?:tsc|vue-tsc|mypy|pyright)$/.test(name)) return 'typecheck';
  if (/^(?:eslint|biome|oxlint|prettier|stylelint)$/.test(name)) return 'lint';
  return undefined;
}

function shellWritesFile(command: string): boolean {
  return /(?:^|[^0-9&>])>>?\s*[^\s&|]/.test(command);
}

function classifyShellCommand(raw: string): ToolActivity | undefined {
  const command = normalizedCommand(raw);
  if (!command) return undefined;
  const first = command.split(/[;&|\n]/)[0]?.trim() ?? command;
  if (/^sleep\b/.test(first)) return 'wait';
  const script = LAUNCHER_SCRIPT_RE.exec(first)?.[1]?.toLowerCase();
  if (script) {
    if (/^(?:build|assemble|compile)/.test(script)) return 'build';
    if (/^(?:typecheck|type-check|tsc)/.test(script)) return 'typecheck';
    if (/^(?:lint|eslint|biome|oxlint|prettier|stylelint)/.test(script)) return 'lint';
    if (/^(?:test|check|vitest|jest|pytest|mocha)/.test(script)) return 'test';
  }
  if (/^node\s+--test\b/.test(first)) return 'test';
  const execTool = /^(?:bunx|npx|pnpm\s+exec|yarn\s+exec)\s+([^\s]+)/.exec(first)?.[1]
    ?? /^((?:\S+\/)?node_modules\/\.bin\/[^\s]+)/.exec(first)?.[1];
  if (execTool) {
    const execActivity = classifyDirectToolName(execTool.split(/[\\/]/).pop()?.toLowerCase());
    if (execActivity) return execActivity;
  }
  const directBase = (first.split(/\s+/)[0] ?? '').split(/[\\/]/).pop()?.toLowerCase();
  const directActivity = classifyDirectToolName(directBase);
  if (directActivity) return directActivity;
  const git = GIT_PREFIX_RE.exec(first);
  if (git) return GIT_INSPECT_SUBCOMMANDS_RE.test(git[1]!) ? 'changes' : 'command';
  if (/^gh\s+pr\s+checks\b/.test(first)) return 'ci';
  if (/^gh\s+pr\s+(?:list|view|status|diff)\b/.test(first)) return 'pr';
  if (/^gh\s+run\s+(?:list|view|watch)\b/.test(first)) return 'ci';
  if (READ_SHELL_RE.test(first)) return shellWritesFile(first) ? 'edit' : 'read';
  // Guardrail: echoed strings and noise-only commands are not real activity.
  if (meaningfulSegments(command).length === 0) return undefined;
  return 'command';
}

export function classifyToolActivity(call: Extract<CotEntry, { kind: 'tool_call' }>): ToolActivity | undefined {
  const name = call.name;
  if (!name || !name.trim()) return undefined;
  const parsed = parseToolName(name);
  const category = classifyToolDisplayCategory(name);
  if (category === 'write' || category === 'edit') return 'edit';
  if (category === 'read' || category === 'search_code' || category === 'find_files') return 'read';
  if (category === 'web_search' || category === 'web_fetch') return 'search';
  if (parsed.isMcp) {
    if (MCP_PR_ACTIONS.has(parsed.canonicalName)) return 'pr';
    if (MCP_CI_ACTIONS.has(parsed.canonicalName)) return 'ci';
  }
  if (category === 'subagent' || category === 'swarm') return 'subtask';
  if (category === 'task') {
    if (parsed.canonicalName === 'task' || parsed.canonicalName === 'agent') return 'subtask';
    if (['todo_write', 'update_plan', 'task_create', 'task_update'].includes(parsed.canonicalName)) return 'plan';
    return undefined;
  }
  if (category !== 'shell') return undefined;
  const raw = shellCommandText(call);
  return raw ? classifyShellCommand(raw) : undefined;
}

/** Display-only category for the live card: known tools keep their semantic
 *  category, other named tools fall back to the fixed `tool` bucket. Never
 *  used for the structured progress signal, which keeps the guardrail above. */
export function classifyLiveToolActivity(call: Extract<CotEntry, { kind: 'tool_call' }>): ToolActivity | undefined {
  const activity = classifyToolActivity(call);
  if (activity) return activity;
  const name = typeof call.name === 'string' ? call.name.trim() : '';
  if (!name) return undefined;
  if (classifyToolDisplayCategory(name) === 'shell') return undefined;
  return 'tool';
}

function parseToolInput(args: string): Record<string, unknown> | undefined {
  try {
    const parsed = JSON.parse(args);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : undefined;
  } catch {
    return undefined;
  }
}

function fileBasename(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim().replace(/^['"]|['"]$/g, '');
  if (!trimmed) return undefined;
  const base = trimmed.split(/[\\/]/).filter(Boolean).pop();
  if (!base || base === '.' || base === '..') return undefined;
  return base;
}

function redirectTarget(command: string): string | undefined {
  const match = /(?:^|[^0-9&>])>>?\s*([^\s&|]+)/.exec(command);
  if (!match) return undefined;
  const target = match[1]!.replace(/^['"]|['"]$/g, '');
  if (!target || target.startsWith('&') || target === '/dev/null') return undefined;
  return target;
}

function testFileDetail(command: string): string | undefined {
  const names: string[] = [];
  for (const match of command.matchAll(TEST_FILE_RE)) {
    const name = fileBasename(match[1]);
    if (name && !names.includes(name)) names.push(name);
  }
  if (!names.length) return undefined;
  return names.length > 1 ? `${names[0]} +${names.length - 1}` : names[0];
}

function scriptDetail(command: string): string | undefined {
  const script = LAUNCHER_SCRIPT_RE.exec(command)?.[1];
  if (!script) return undefined;
  const lower = script.toLowerCase();
  if (/^(?:build|assemble|compile|typecheck|type-check|tsc|lint|eslint|biome|oxlint|prettier|stylelint|test|check|vitest|jest|pytest|mocha)$/.test(lower)) {
    return undefined;
  }
  return script;
}

function prNumberDetail(command: string): string | undefined {
  const match = /\b(?:pr|pull)\s+(?:view|checks|status|diff)?\s*#?(\d{1,7})\b/.exec(command)
    ?? /\/pull\/(\d{1,7})\b/.exec(command)
    ?? /(?:^|\s)#(\d{1,7})\b/.exec(command);
  return match ? `#${match[1]}` : undefined;
}

function shellReadPathDetail(command: string): string | undefined {
  const tokens = command.split(/\s+/).slice(1);
  for (let i = tokens.length - 1; i >= 0; i--) {
    const raw = tokens[i]!;
    // Quoted tokens are patterns / sed ranges far more often than paths.
    if (/^['"]/.test(raw)) continue;
    const token = raw.replace(/^['"]|['"]$/g, '').replace(/[;|&]+$/, '');
    if (!token || token.startsWith('-') || /^https?:\/\//.test(token)) continue;
    if (!/[./]/.test(token) || /^[\d.,]+[a-z]*$/.test(token)) continue;
    return fileBasename(token);
  }
  return undefined;
}

function commandExecutableDetail(command: string): string | undefined {
  const token = command.split(/\s+/)[0]?.replace(/^['"]|['"]$/g, '');
  if (!token) return undefined;
  const base = token.split(/[\\/]/).pop() ?? token;
  if (!base || /^(?:echo|printf|true|false|:|set|export|source|for|while|if|then|do|done|fi|cd|env|time)$/.test(base)) {
    return undefined;
  }
  return base;
}

function sleepDetail(command: string): string | undefined {
  const match = /^sleep\s+(\d+(?:\.\d+)?)([smh])?\b/.exec(command);
  return match ? `${match[1]}${match[2] ?? 's'}` : undefined;
}

function shellActivityDetail(raw: string, activity: ToolActivity): string | undefined {
  const command = normalizedCommand(raw);
  const first = command.split(/[;&|\n]/)[0]?.trim() ?? command;
  switch (activity) {
    case 'test': return testFileDetail(first) ?? scriptDetail(first);
    case 'build':
    case 'typecheck':
    case 'lint': return scriptDetail(first) ?? testFileDetail(first);
    case 'pr':
    case 'ci': return prNumberDetail(first);
    case 'edit':
    case 'read': {
      const target = redirectTarget(first);
      if (target) return fileBasename(target);
      return activity === 'read' ? shellReadPathDetail(first) : undefined;
    }
    case 'command': return commandExecutableDetail(first);
    case 'wait': return sleepDetail(first);
    default: return undefined;
  }
}

/** Short human-readable descriptor for the current/structured tool activity. */
export function toolActivityDetail(call: Extract<CotEntry, { kind: 'tool_call' }>, activity: ToolActivity): string | undefined {
  if (isShellTool(call.name)) {
    const raw = shellCommandText(call);
    return raw ? boundToolActivityDetail(shellActivityDetail(raw, activity)) : undefined;
  }
  // Unknown tool names never cross the structured progress signal; the rich
  // CoT activity snapshot carries them for display instead.
  if (activity === 'tool') return undefined;
  if (activity === 'edit' || activity === 'read') {
    if (call.name === 'apply_patch') {
      const match = /^\*\*\* (?:Add|Update|Delete) File: (.+)$/m.exec(call.args);
      return boundToolActivityDetail(match ? fileBasename(match[1]) : undefined);
    }
    if (call.name === 'Grep' || call.name === 'Glob') {
      const input = parseToolInput(call.args);
      return boundToolActivityDetail(input && typeof input.path === 'string' ? fileBasename(input.path) : undefined);
    }
    if (!FILE_TOOL_NAMES.has(call.name)) return undefined;
    return boundToolActivityDetail(fileBasename(call.subject));
  }
  return undefined;
}

// ─── Rich live activity (CoT channel, display-only) ──────────────────────────
//
// The structured `turn_progress` signal stays category-only. The card's richer
// per-step text (the actual command, file:line, search pattern, result summary)
// rides the CoT `thinking_update` stream instead — the same channel that already
// carries tool arguments/results — and is bounded again at the trust boundary.

export const TOOL_RESULT_HINT_MAX_CHARS = 48;
export const LIVE_ACTIVITY_RECENT_MAX = 4;
const LIVE_ACTIVITY_COUNT_MAX = 99_999;

export interface LiveActivityTool {
  id?: string;
  activity: ToolActivity;
  detail?: string;
  state: 'running' | 'done' | 'failed';
  hint?: string;
}

export interface LiveActivitySnapshot {
  current?: LiveActivityTool;
  recent: LiveActivityTool[];
  counts: Partial<Record<ToolActivity, number>>;
  thoughts: number;
}

function truncateChars(value: string, max: number): string {
  const chars = Array.from(value.replace(/\s+/g, ' ').trim());
  return chars.length > max ? `${chars.slice(0, max - 1).join('')}…` : chars.join('');
}

/** Split a shell command on top-level `;`, `&&`, `||`, `|` and newlines,
 *  respecting single/double quotes and backslash escapes. */
function splitTopLevelSegments(command: string): string[] {
  const segments: string[] = [];
  let quote: '"' | "'" | null = null;
  let start = 0;
  for (let i = 0; i < command.length; i++) {
    const ch = command[i]!;
    if (quote) {
      if (ch === '\\' && quote === '"' && i + 1 < command.length) { i++; continue; }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; continue; }
    if (ch === '\\' && i + 1 < command.length) { i++; continue; }
    if (ch === '\n' || ch === ';') {
      segments.push(command.slice(start, i));
      start = i + 1;
      continue;
    }
    if ((ch === '&' && command[i + 1] === '&') || (ch === '|' && command[i + 1] === '|')) {
      segments.push(command.slice(start, i));
      i += 1;
      start = i + 1;
      continue;
    }
    if (ch === '|') {
      segments.push(command.slice(start, i));
      start = i + 1;
    }
  }
  segments.push(command.slice(start));
  return segments.map(segment => segment.trim()).filter(Boolean);
}

function shellTokens(segment: string): string[] {
  const tokens: string[] = [];
  let current = '';
  let quote: '"' | "'" | null = null;
  let started = false;
  for (let i = 0; i < segment.length; i++) {
    const ch = segment[i]!;
    if (quote) {
      if (ch === '\\' && quote === '"' && i + 1 < segment.length) { current += segment[++i]; continue; }
      if (ch === quote) { quote = null; continue; }
      current += ch;
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; started = true; continue; }
    if (ch === '\\' && i + 1 < segment.length) { current += segment[++i]; started = true; continue; }
    if (/\s/.test(ch)) {
      if (started || current) { tokens.push(current); current = ''; started = false; }
      continue;
    }
    current += ch;
    started = true;
  }
  if (started || current) tokens.push(current);
  return tokens;
}

const NOISE_COMMANDS_RE = /^(?:echo|printf|true|false|:|cd|export|set|source|\.|unset|wait|trap|pwd|\[|test)$/;
const PIPE_NOISE_RE = /^(?:head|tail|less|more|grep|egrep|fgrep|rg|wc|sort|uniq|cut|tr|xargs|awk|tee|nl|cat)$/;
const SHELL_KEYWORD_RE = /^(?:for|while|until|if|case|function|\{|\()\b/;

function cleanDisplaySegment(segment: string): string {
  return segment
    .replace(/\s*\d*>&\d+/g, '')
    .replace(/\s*\d*>\s*\/dev\/null/g, '')
    .replace(/\s*<\s*\/dev\/null/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Drop heredoc bodies so a script fed on stdin never floods the one-line row. */
function stripHeredoc(command: string): string {
  const match = /<<-?\s*(['"]?)[A-Za-z_][A-Za-z0-9_]*\1/.exec(command);
  if (!match) return command;
  return command.slice(0, match.index).replace(/\s+-\s*$/, '').trim();
}

/** Top-level commands worth showing, in order. Purely stylistic wrappers
 *  (`echo ---`, pipeline tails like `| head -40`) are skipped. */
function meaningfulSegments(command: string): string[] {
  const out: string[] = [];
  for (const raw of splitTopLevelSegments(command)) {
    const segment = cleanDisplaySegment(raw.replace(/^(?:do|then|else)\s+/, ''));
    if (!segment || /^(?:done|fi|esac|\}|\))$/.test(segment)) continue;
    if (SHELL_KEYWORD_RE.test(segment)) continue;
    const base = (shellTokens(segment)[0] ?? '').split(/[\\/]/).pop() ?? '';
    if (NOISE_COMMANDS_RE.test(base)) continue;
    if (out.length > 0 && PIPE_NOISE_RE.test(base)) continue;
    out.push(segment);
  }
  return out;
}

/** Display form of one command segment: launcher paths, `bunx`-style wrappers
 *  and git global options are noise in a one-line progress row. */
function displaySegment(segment: string): string {
  return segment
    .replace(/^(?:[^\s]*\/)?node_modules\/\.bin\/([^\s]+)/, '$1')
    .replace(/^(?:bunx|npx|pnpm\s+exec|yarn\s+exec)\s+/, '')
    .replace(/^git(?:\s+(?:-C|-c|--git-dir|--work-tree)\s+\S+|\s+--no-pager)*\s+/, 'git ')
    .replace(/\s+/g, ' ')
    .trim();
}

function gitDisplayDetail(segment: string): string | undefined {
  const tokens = shellTokens(segment);
  if (tokens[0] !== 'git') return undefined;
  let i = 1;
  while (i < tokens.length && tokens[i]!.startsWith('-')) {
    const token = tokens[i]!;
    if (token === '-C' || token === '-c' || token === '--git-dir' || token === '--work-tree') i += 2;
    else i += 1;
  }
  const sub = tokens[i];
  if (!sub) return 'git';
  for (let j = tokens.length - 1; j > i; j--) {
    const token = tokens[j]!;
    if (token.startsWith('-') || token === '--') continue;
    if (!/[./]/.test(token) || /^[0-9a-f]{7,40}$/.test(token) || /^https?:/.test(token)) continue;
    // Remote-tracking refs (`origin/master`) and revision syntax are not paths.
    if (/^(?:origin|upstream|refs|remotes|tags|heads)\//.test(token) || /^(?:HEAD|FETCH_HEAD|ORIG_HEAD)[~^@]/.test(token)) continue;
    const base = fileBasename(token);
    if (base) return base;
  }
  return `git ${sub}`;
}

const GREP_VALUE_FLAGS = new Set([
  '-A', '-B', '-C', '-e', '-f', '-g', '-t', '-m', '-j', '--glob', '--type', '--max-count',
  '--context', '--after-context', '--before-context', '--include', '--exclude', '--regexp', '--file',
]);

function grepDisplayDetail(segment: string): string | undefined {
  const tokens = shellTokens(segment);
  if (!/^(?:rg|grep|egrep|fgrep)$/.test(tokens[0] ?? '')) return undefined;
  let pattern: string | undefined;
  const paths: string[] = [];
  for (let i = 1; i < tokens.length; i++) {
    const token = tokens[i]!;
    if (token === '--') continue;
    if (token.startsWith('-')) {
      if (GREP_VALUE_FLAGS.has(token)) i += 1;
      continue;
    }
    if (pattern === undefined) pattern = token;
    else paths.push(token);
  }
  const pathBase = paths.length > 0 ? fileBasename(paths[paths.length - 1]) : undefined;
  const shown = pattern ? grepPatternDisplay(pattern) : undefined;
  if (shown && pathBase) return `${shown} · ${pathBase}`;
  if (shown) return shown;
  return pathBase;
}

/** Show the first alternative of a regex search instead of a cut-off pattern. */
function grepPatternDisplay(pattern: string): string {
  const trimmed = pattern.trim();
  const first = trimmed.includes('|') ? trimmed.split('|')[0]!.trim() : trimmed;
  const simplified = first.replace(/^\^/, '').replace(/\$$/, '') || trimmed;
  return `"${truncateChars(simplified, 28)}"`;
}

function sedDisplayDetail(segment: string): string | undefined {
  const tokens = shellTokens(segment);
  if (tokens[0] !== 'sed') return undefined;
  let range: { start: string; end?: string } | undefined;
  let path: string | undefined;
  for (let i = 1; i < tokens.length; i++) {
    const token = tokens[i]!;
    if (token === '-n' || token === '-E' || token === '-r') continue;
    if (token === '-e' || token === '-i') { i += 1; continue; }
    if (token.startsWith('-')) continue;
    const match = /^(\d+)(?:,(\d+))?p$/.exec(token);
    if (match) { range = { start: match[1]!, end: match[2] }; continue; }
    if (/[./]/.test(token)) path = token;
  }
  if (!path) return undefined;
  const base = fileBasename(path);
  if (!base) return undefined;
  return range ? `${base}:${range.start}${range.end ? `-${range.end}` : ''}` : base;
}

function shellDisplayDetail(raw: string, activity: ToolActivity): string | undefined {
  const command = stripHeredoc(normalizedCommand(raw));
  if (activity === 'edit') {
    const target = redirectTarget(command);
    const base = fileBasename(target);
    if (base) return base;
  }
  if (activity === 'pr' || activity === 'ci') return prNumberDetail(command);
  if (activity === 'wait') return sleepDetail(command);
  const segments = meaningfulSegments(command);
  const first = segments[0];
  if (!first) return undefined;
  const suffix = segments.length > 1 ? ` +${segments.length - 1}` : '';
  switch (activity) {
    case 'read': {
      const grep = grepDisplayDetail(first);
      if (grep) return `${grep}${suffix}`;
      const sed = sedDisplayDetail(first);
      if (sed) return `${sed}${suffix}`;
      const tokens = shellTokens(first);
      for (let i = tokens.length - 1; i >= 1; i--) {
        const token = tokens[i]!;
        if (token.startsWith('-') || /^https?:/i.test(token)) continue;
        if (!/[./]/.test(token) || /^[\d.,]+[a-z]*$/.test(token)) continue;
        const base = fileBasename(token);
        if (base) return `${base}${suffix}`;
      }
      return `${displaySegment(first)}${suffix}`;
    }
    case 'changes': {
      const git = gitDisplayDetail(first);
      if (git) return `${git}${suffix}`;
      return `${displaySegment(first)}${suffix}`;
    }
    case 'edit': {
      const target = redirectTarget(command);
      const base = fileBasename(target);
      if (base) return base;
      return `${displaySegment(first)}${suffix}`;
    }
    case 'test':
    case 'build':
    case 'typecheck':
    case 'lint': {
      const files = testFileDetail(first);
      if (files) return `${files}${suffix}`;
      return `${displaySegment(first)}${suffix}`;
    }
    case 'command': {
      const shown = displaySegment(first);
      return shown ? `${shown}${suffix}` : undefined;
    }
    default:
      return undefined;
  }
}

function urlDisplayDetail(raw: string): string {
  const trimmed = raw.trim();
  try {
    const url = new URL(trimmed);
    const path = url.pathname === '/' ? '' : url.pathname;
    return `${url.hostname}${path}`;
  } catch {
    return trimmed;
  }
}

/**
 * Readable one-line descriptor for the live progress rows, following opencode's
 * per-tool rows (the actual command / file:line / search pattern / result) and
 * Codex's status header. Display-only: never fed into the structured progress
 * signal; the caller bounds it at the trust boundary.
 */
export function toolDisplayDetail(call: Extract<CotEntry, { kind: 'tool_call' }>, activity: ToolActivity): string | undefined {
  if (isShellTool(call.name)) {
    const raw = shellCommandText(call);
    return raw ? boundToolActivityDetail(shellDisplayDetail(raw, activity)) : undefined;
  }
  const input = parseToolInput(call.args);
  const subject = typeof call.subject === 'string' ? call.subject.trim() : '';
  const inputString = (...keys: string[]): string | undefined => {
    for (const key of keys) {
      const value = input?.[key];
      if (typeof value === 'string' && value.trim()) return redactSensitiveToolFragments(value.trim());
    }
    return undefined;
  };
  const parsedName = parseToolName(call.name);
  switch (activity) {
    case 'edit':
    case 'read': {
      if (parsedName.canonicalName === 'apply_patch') {
        const match = /^\*\*\* (?:Add|Update|Delete) File: (.+)$/m.exec(call.args);
        return boundToolActivityDetail(match ? fileBasename(match[1]) : undefined);
      }
      const category = classifyToolDisplayCategory(call.name);
      if (category === 'search_code' || category === 'find_files') {
        const pattern = inputString('pattern', 'query') ?? (redactSensitiveToolFragments(subject));
        const pathBase = fileBasename(inputString('path', 'file_path', 'directory'));
        const shown = pattern ? `"${truncateChars(pattern, 28)}"` : undefined;
        if (shown && pathBase) return boundToolActivityDetail(`${shown} · ${pathBase}`);
        if (shown) return boundToolActivityDetail(shown);
        return boundToolActivityDetail(pathBase);
      }
      if (category !== 'read' && category !== 'write' && category !== 'edit') return undefined;
      const raw = inputString('file_path', 'notebook_path', 'path') ?? redactSensitiveToolFragments(subject);
      return boundToolActivityDetail(fileBasename(raw));
    }
    case 'search': {
      const raw = inputString('query', 'url', 'Url') ?? redactSensitiveToolFragments(subject);
      if (!raw) return undefined;
      return boundToolActivityDetail(/^https?:\/\//i.test(raw)
        ? urlDisplayDetail(raw)
        : `"${truncateChars(raw, 32)}"`);
    }
    case 'subtask': {
      const raw = inputString('description', 'prompt') ?? redactSensitiveToolFragments(subject);
      return boundToolActivityDetail(raw ? truncateChars(raw, 40) : undefined);
    }
    case 'tool': {
      const name = simplifyMcpToolName(call.name);
      const detail = redactSensitiveToolFragments(subject);
      if (!name) return boundToolActivityDetail(detail || undefined);
      return boundToolActivityDetail(detail ? `${name} · ${truncateChars(detail, 24)}` : name);
    }
    default:
      return undefined;
  }
}

/** Bound a result hint (test summary or first error line) at both ends. */
export function boundToolResultHint(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const clean = value.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (!clean) return undefined;
  const chars = Array.from(clean);
  return chars.length > TOOL_RESULT_HINT_MAX_CHARS
    ? `${chars.slice(0, TOOL_RESULT_HINT_MAX_CHARS - 1).join('')}…`
    : clean;
}

const ANSI_ESCAPE_RE = /\u001b\[[0-9;?]*[ -/]*[@-~]/g;
// Codex App prefixes every result with its own `✓`/`✗ [duration]` status line;
// it is status, not error body, so it must never become the hint.
const TOOL_RESULT_STATUS_LINE_RE = /^[✓✗](?:\s+\d+(?:\.\d+)?\s*(?:ms|s))?$/;

/** Short result line for a finished tool: the test summary when present,
 *  otherwise the first meaningful error line for a failed call. */
export function toolResultHint(result: unknown, activity: ToolActivity, failed: boolean): string | undefined {
  if (typeof result !== 'string' || !result.trim()) return undefined;
  const clean = result.replace(ANSI_ESCAPE_RE, '').replace(/\r\n?/g, '\n');
  const lines = clean.split('\n').map(line => line.trim());
  if (activity === 'test') {
    for (let i = lines.length - 1; i >= 0; i--) {
      const match = /^Tests?\s+(\d[^\n]*?)\s*$/.exec(lines[i]!);
      if (match) return boundToolResultHint(match[1]);
    }
  }
  if (!failed) return undefined;
  let exitCode: string | undefined;
  for (const line of lines) {
    if (!line) continue;
    if (TOOL_RESULT_STATUS_LINE_RE.test(line)) continue;
    if (/^Exit code \d+$/i.test(line)) { exitCode ??= line; continue; }
    const cleaned = line
      .replace(/<\/?tool_use_error>/gi, '')
      .replace(/^Error:\s*/i, '')
      .trim();
    if (cleaned) return boundToolResultHint(cleaned);
  }
  return exitCode ? boundToolResultHint(exitCode) : undefined;
}

/** Normalize a worker-supplied live activity snapshot at the daemon trust
 *  boundary: known categories only, bounded descriptors/hints/counts. */
export function boundLiveActivitySnapshot(raw: unknown): LiveActivitySnapshot | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const source = raw as Record<string, unknown>;
  const boundTool = (value: unknown, states: readonly LiveActivityTool['state'][]): LiveActivityTool | undefined => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
    const tool = value as Record<string, unknown>;
    if (!isToolActivity(tool.activity) || !states.includes(tool.state as LiveActivityTool['state'])) return undefined;
    const id = typeof tool.id === 'string' && tool.id.length > 0 && tool.id.length <= 200 ? tool.id : undefined;
    const detail = boundToolActivityDetail(tool.detail);
    const state = tool.state as LiveActivityTool['state'];
    const hint = state === 'running' ? undefined : boundToolResultHint(tool.hint);
    return {
      ...(id ? { id } : {}),
      activity: tool.activity,
      ...(detail ? { detail } : {}),
      state,
      ...(hint ? { hint } : {}),
    };
  };
  const current = boundTool(source.current, ['running']);
  const recent = (Array.isArray(source.recent) ? source.recent : [])
    .map(item => boundTool(item, ['done', 'failed']))
    .filter((item): item is LiveActivityTool => item !== undefined)
    .slice(-LIVE_ACTIVITY_RECENT_MAX);
  const counts: Partial<Record<ToolActivity, number>> = {};
  if (source.counts && typeof source.counts === 'object' && !Array.isArray(source.counts)) {
    for (const [key, value] of Object.entries(source.counts as Record<string, unknown>)) {
      if (!isToolActivity(key) || typeof value !== 'number' || !Number.isFinite(value) || value <= 0) continue;
      counts[key] = Math.min(LIVE_ACTIVITY_COUNT_MAX, Math.floor(value));
    }
  }
  const thoughts = typeof source.thoughts === 'number' && Number.isFinite(source.thoughts) && source.thoughts > 0
    ? Math.min(LIVE_ACTIVITY_COUNT_MAX, Math.floor(source.thoughts))
    : 0;
  if (!current && recent.length === 0 && Object.keys(counts).length === 0 && thoughts === 0) return undefined;
  return {
    ...(current ? { current } : {}),
    recent,
    counts,
    thoughts,
  };
}

/** Upper bound on structured tool updates shipped in one `turn_progress`. */
export const TOOL_PROGRESS_UPDATES_MAX = 24;

/**
 * Fold one observed batch of structured tool updates into a bounded payload.
 *
 * A lagged drain can return far more updates than the card's bounded history
 * shows, but trimming the batch prefix drops settlements for calls that were
 * already running: the daemon has no other way to mark those facts done.
 * Collapse repeated updates per call id first, always keep outstanding
 * settlements (calls running before the batch, or still running at its end),
 * then fill the remaining budget with the newest self-contained groups in
 * their original order. Orphan results for calls never seen are kept only as
 * low-priority filler — the daemon ignores them anyway.
 */
export function foldToolProgressUpdates(
  updates: readonly ToolProgressUpdate[],
  runningIds: ReadonlySet<string> = new Set(),
  max = TOOL_PROGRESS_UPDATES_MAX,
): ToolProgressUpdate[] {
  type Folded = { update: ToolProgressUpdate; critical: boolean; group?: number };
  const folded: Folded[] = [];
  const openStarted = new Map<string, Folded>();
  const settled = new Set<string>();
  let groupSeq = 0;

  for (const raw of updates) {
    const update: ToolProgressUpdate = { ...raw };
    const id = typeof update.id === 'string' && update.id.length > 0 ? update.id : undefined;
    if (update.state === 'started') {
      if (!id) { folded.push({ update, critical: true }); continue; }
      // A replay for a call that already returned in this batch must not
      // reopen it; a repeated start while still running keeps the latest
      // descriptor in its original position.
      if (settled.has(id)) continue;
      const open = openStarted.get(id);
      if (open) { open.update = update; continue; }
      const entry: Folded = { update, critical: runningIds.has(id) };
      folded.push(entry);
      openStarted.set(id, entry);
      continue;
    }
    if (!id) { folded.push({ update, critical: true }); continue; }
    const open = openStarted.get(id);
    if (open) {
      openStarted.delete(id);
      settled.add(id);
      const critical = runningIds.has(id);
      const returned: Folded = { update, critical };
      folded.push(returned);
      if (!critical) {
        open.group = groupSeq;
        returned.group = groupSeq;
        groupSeq += 1;
      }
      continue;
    }
    if (settled.has(id)) continue;
    if (runningIds.has(id)) {
      settled.add(id);
      folded.push({ update, critical: true });
      continue;
    }
    const orphan: Folded = { update, critical: false, group: groupSeq };
    groupSeq += 1;
    folded.push(orphan);
  }
  // Calls started in this batch without a result are still running.
  for (const open of openStarted.values()) open.critical = true;

  let budget = max - folded.filter(item => item.critical).length;
  const keptGroups = new Set<number>();
  const groupSizes = new Map<number, number>();
  for (const item of folded) {
    if (item.group === undefined) continue;
    groupSizes.set(item.group, (groupSizes.get(item.group) ?? 0) + 1);
  }
  for (let i = folded.length - 1; i >= 0 && budget > 0; i--) {
    const group = folded[i]!.group;
    if (group === undefined || keptGroups.has(group)) continue;
    const size = groupSizes.get(group) ?? 0;
    if (size > budget) break;
    keptGroups.add(group);
    budget -= size;
  }
  return folded
    .filter(item => item.critical || (item.group !== undefined && keptGroups.has(item.group)))
    .map(item => item.update);
}
