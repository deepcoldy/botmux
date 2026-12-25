import { closeSync, constants, fstatSync, openSync, readSync } from 'node:fs';
import { basename, resolve } from 'node:path';

const SIGNAL = /已交付|已重构|已更新|待你|拍板|(?:等|待|请)[^。！？\n]{0,22}确认|终审|验收|已派|改派|打回|收口|已完成/;
const ASSIGNMENT = /请.{0,20}(?:继续|处理|修复|修改|补充|重跑|执行|跟进|验证|接手|排查)|重派|派单|改派|打回|返工|重新(?:执行|处理|修复|派发)|继续(?:处理|修复|执行|跟进|开发|补充)|\b(?:reassign|redo|retry|please fix)\b/i;
const DOC_WRITES = new Set(['+create', '+update', '+history-revert', '+media-insert', '+media-upload', '+resource-delete', '+resource-update', '+whiteboard-update']);
const TASK_WRITES = new Set(['+assign', '+comment', '+complete', '+create', '+reopen', '+set-ancestor', '+tasklist-create', '+tasklist-task-add', '+update', '+upload-attachment']);
const WRITE_VERBS = new Set(['create', 'insert', 'add', 'update', 'patch', 'delete', 'remove', 'set', 'put', 'upsert', 'clear', 'merge', 'unmerge', 'replace', 'resize', 'freeze', 'copy', 'move', 'sort', 'fill', 'hide', 'unhide', 'group', 'ungroup', 'apply', 'revert']);
const OTHER_WRITES = new Set(['+cells-set-image', '+range-copy', '+range-move', '+workbook-import', '+record-upsert', '+record-batch-create', '+record-batch-update', '+record-batch-delete', '+record-batch-upsert', '+batch-update', '+sheet-hide-gridline', '+sheet-show-gridline', '+dim-unhide']);
export const HOOK_MESSAGE_ID = /^om_[A-Za-z0-9_-]+$/;
export const HOOK_CHAT_ID = /^oc_[A-Za-z0-9_-]+$/;

export interface BoardHookSignals {
  substantiveAction?: boolean;
  boardUpdated?: boolean;
  boardAdded?: boolean;
  dispatched?: boolean;
  sentFinal?: boolean;
  finalSuggestsStateChange?: boolean;
  continued?: boolean;
}

export function hookObject(raw: unknown): Record<string, unknown> {
  return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw as Record<string, unknown> : {};
}

/** shortcut: recognize plain commands, successful && chains and one final literal heredoc; arbitrary shell scripts need tool receipts. */
function commands(raw: string): Array<{ argv: string[]; heredoc: string }> {
  let command = raw.trim();
  let heredoc = '';
  const newline = command.indexOf('\n');
  const first = newline < 0 ? command : command.slice(0, newline);
  const here = /<<(-?)[ \t]*(['"])([A-Za-z_][A-Za-z0-9_]*)\2[ \t]*$/.exec(first);
  if (here && newline >= 0) {
    const lines = command.slice(newline + 1).split(/\r?\n/);
    const end = lines.findIndex(line => (here[1] ? line.replace(/^\t+/, '') : line) === here[3]);
    if (end < 0 || lines.slice(end + 1).some(line => line.trim())) return [];
    heredoc = lines.slice(0, end).join('\n');
    command = first.slice(0, here.index);
  }
  command = command.replace(/\\\r?\n[ \t]*/g, '');
  const parts: string[][] = [[]];
  let word = '', started = false, quote = '';
  const flush = () => { if (started) parts.at(-1)!.push(word); word = ''; started = false; };
  for (let i = 0; i < command.length; i++) {
    const char = command[i]!;
    if (quote) {
      if (char === quote) { quote = ''; continue; }
      if (quote === '"' && char === '\\') {
        const next = command[++i];
        if (next === undefined) return [];
        word += /[$`"\\\n]/.test(next) ? next : '\\' + next;
      } else {
        // Expansion can change command boundaries or the asserted target/body.
        if (quote === '"' && (char === '$' || char === '`')) return [];
        word += char;
      }
      continue;
    }
    if (char === "'" || char === '"') { started = true; quote = char; continue; }
    if (char === '\\') { if (++i === command.length) return []; word += command[i]; started = true; continue; }
    if (char === '$' || char === '`' || (char === '#' && !started)) return [];
    if (char === '&' && command[i + 1] === '&') {
      flush();
      if (!parts.at(-1)!.length) return [];
      parts.push([]); i++; continue;
    }
    if (char === '\n' && !started && !parts.at(-1)!.length) continue;
    if (/[;&|()<>\n]/.test(char)) return [];
    if (/[ \t\r]/.test(char)) { flush(); continue; }
    word += char; started = true;
  }
  if (quote) return [];
  flush();
  if (!parts.at(-1)!.length) return [];
  return parts.map((argv, i) => ({ argv, heredoc: i === parts.length - 1 ? heredoc : '' }));
}

function option(args: string[], name: string): string | undefined {
  const index = args.findIndex(arg => arg === name || arg.startsWith(name + '='));
  return index < 0 ? undefined : args[index] === name ? args[index + 1] : args[index]!.slice(name.length + 1);
}

function sendBody(args: string[], heredoc: string, cwd: string): string {
  const filename = option(args, '--content-file');
  if (filename) {
    if (/[$`]/.test(filename)) return '';
    let fd: number | undefined;
    try {
      fd = openSync(resolve(cwd, filename), constants.O_RDONLY | constants.O_NONBLOCK | (constants.O_NOFOLLOW ?? 0));
      const info = fstatSync(fd);
      if (!info.isFile() || info.size > 65_536) return '';
      const bytes = Buffer.alloc(65_537);
      const size = readSync(fd, bytes, 0, bytes.length, 0);
      return size <= 65_536 ? new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, size)) : '';
    } catch { return ''; } finally { if (fd !== undefined) closeSync(fd); }
  }
  if (heredoc) return heredoc;
  const valueFlags = new Set(['--mention', '--into', '--chat-id', '--response-kind', '--session-id', '--quote', '--reply-to', '--images', '--image-mode', '--files', '--videos', '--video-covers', '--card-file', '--card-json', '--completion-proposal-file']);
  const positional: string[] = [];
  for (let i = 0; i < args.length; i++) {
    if (valueFlags.has(args[i]!)) i++;
    else if (!args[i]!.startsWith('-')) positional.push(args[i]!);
  }
  return positional.join(' ');
}

function larkWrite(args: string[]): boolean {
  if (args.some(arg => arg === '--dry-run' || arg.startsWith('--dry-run=')) || args.length < 2) return false;
  const [domain, action] = args as [string, string];
  if (domain === 'api') {
    if (['PUT', 'PATCH', 'DELETE'].includes(action.toUpperCase())) return true;
    if (action.toUpperCase() !== 'POST' || !args[2]) return false;
    const route = args[2].split('?')[0]!.replace(/\/+$/, '');
    return /\/(?:blocks|children|documents|records|tasks|spreadsheets)$/.test(route) || WRITE_VERBS.has(route.split('/').at(-1)!.split('_').at(-1)!);
  }
  if ((domain === 'docs' && DOC_WRITES.has(action)) || (domain === 'task' && TASK_WRITES.has(action))) return true;
  if (!['docs', 'docx', 'base', 'bitable', 'sheets', 'task', 'drive', 'wiki', 'slides', 'whiteboard'].includes(domain)) return false;
  return action.startsWith('+')
    ? WRITE_VERBS.has(action.split('-').at(-1)!.replace(/^\+/, '')) || OTHER_WRITES.has(action)
    : !!args[2] && WRITE_VERBS.has(args[2].split('_')[0]!);
}

const SHELL_TOOL_NAMES = new Set(['Bash', 'Shell', 'run_terminal_command', 'exec_command', 'shell', 'shell_command']);
const FAILED_STATUSES = new Set(['error', 'failed', 'failure', 'aborted', 'rejected', 'timeout']);
const NON_ZERO_EXIT_PREFIX = /^(?:Process exited with code\s+|Exit code:\s*|Command exited with non-zero code:\s*)([1-9]\d*)\b/;

function parseJsonObjectIfString(raw: unknown): Record<string, unknown> {
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (trimmed.startsWith('{')) {
      try { return hookObject(JSON.parse(trimmed)); } catch { return {}; }
    }
    return {};
  }
  return hookObject(raw);
}

function hasFailureIndicator(records: ReadonlyArray<Record<string, unknown>>, rawTexts: ReadonlyArray<unknown> = []): boolean {
  if (records.some(result =>
    result.error || result.success === false || result.isError === true || result.is_error === true || result.interrupted === true
    || FAILED_STATUSES.has(String(result.status))
    || ['exitCode', 'exit_code'].some(key => result[key] !== undefined && result[key] !== null && Number(result[key]) !== 0))) {
    return true;
  }
  return rawTexts.some(raw => typeof raw === 'string' && NON_ZERO_EXIT_PREFIX.test(raw.trimStart()));
}

function extractShellInvocation(payload: Record<string, unknown>): { commandLine: string; cwd: string } | null {
  const defaultCwd = typeof payload.cwd === 'string' && payload.cwd ? payload.cwd : '/';
  const call = hookObject(payload.toolCall);
  if (Object.keys(call).length > 0) {
    const args = hookObject(call.args);
    const failed = hasFailureIndicator([payload, call, hookObject(payload.toolResult), hookObject(payload.result), hookObject(call.result)]);
    if (failed || call.name !== 'run_command' || args.RunInBackground === true || typeof args.CommandLine !== 'string') return null;
    return { commandLine: args.CommandLine, cwd: typeof args.Cwd === 'string' && args.Cwd ? args.Cwd : defaultCwd };
  }
  const toolName = typeof payload.tool_name === 'string' ? payload.tool_name
    : typeof payload.toolName === 'string' ? payload.toolName : '';
  if (toolName) {
    if (!SHELL_TOOL_NAMES.has(toolName)) return null;
    const toolInput = hookObject(payload.tool_input ?? payload.toolInput);
    if (toolInput.run_in_background === true || toolInput.background === true) return null;
    const commandLine = typeof toolInput.command === 'string' ? toolInput.command
      : typeof toolInput.cmd === 'string' ? toolInput.cmd : undefined;
    if (!commandLine) return null;
    const toolOutput = parseJsonObjectIfString(payload.tool_output);
    // Cursor BackgroundShell emits `{ shell_id, pid }` under tool_name='Shell'.
    if (typeof toolOutput.shell_id === 'string' && toolOutput.shell_id.length > 0) return null;
    const toolResponse = parseJsonObjectIfString(payload.tool_response);
    const toolResult = parseJsonObjectIfString(payload.toolResult);
    const result = parseJsonObjectIfString(payload.result);
    if (hasFailureIndicator([payload, toolResponse, toolResult, toolOutput, result], [payload.tool_response, payload.toolResult, payload.tool_output])) {
      return null;
    }
    const cwd = typeof toolInput.cwd === 'string' && toolInput.cwd ? toolInput.cwd
      : typeof toolInput.workdir === 'string' && toolInput.workdir ? toolInput.workdir : defaultCwd;
    return { commandLine, cwd };
  }
  if (payload.hook_event_name === 'afterShellExecution' && typeof payload.command === 'string') {
    if (hasFailureIndicator([payload], [payload.output])) return null;
    return { commandLine: payload.command, cwd: defaultCwd };
  }
  return null;
}

export function stewardBoardHookSignals(payload: Record<string, unknown>, chat: string, stewardChat?: string, privateChatPending = false): {
  flags: BoardHookSignals; targets: Array<{ chatId: string; rootMessageId: string }>;
} {
  const empty = { flags: {}, targets: [] };
  const invocation = extractShellInvocation(payload);
  if (!invocation) return empty;
  const flags: BoardHookSignals = {};
  const targets = new Map<string, { chatId: string; rootMessageId: string }>();
  for (const command of commands(invocation.commandLine)) {
    let argv = command.argv;
    if (basename(argv[0] ?? '') === 'rtk') argv = argv.slice(['proxy', 'err', 'test'].includes(argv[1] ?? '') ? 2 : 1);
    if (argv.length < 2 || argv.includes('--help') || argv.includes('-h')) continue;
    const [cli, operation, ...rest] = argv as [string, string, ...string[]];
    if (basename(cli) === 'lark-cli' && larkWrite([operation, ...rest])) flags.substantiveAction = true;
    if (basename(cli) !== 'botmux') continue;
    if (rest.some(arg => arg === '--dry-run' || arg.startsWith('--dry-run='))) continue;
    if (operation === 'board' && ['set', 'add'].includes(rest[0] ?? '')) {
      flags.boardUpdated = true;
      if (rest[0] === 'add') flags.boardAdded = true;
    }
    if (operation !== 'dispatch' && operation !== 'send') continue;
    const root = option(rest, '--into'), target = option(rest, '--chat-id') || chat;
    let reassign = true;
    if (operation === 'dispatch') { flags.substantiveAction = true; flags.dispatched = true; }
    else {
      const final = option(rest, '--response-kind') === 'final';
      if (!final && !root) continue;
      const body = sendBody(rest, command.heredoc, invocation.cwd);
      if (final) { flags.sentFinal = true; if (SIGNAL.test(body)) flags.finalSuggestsStateChange = true; }
      reassign = (!!stewardChat || privateChatPending) && target !== stewardChat && ASSIGNMENT.test(body);
    }
    if (reassign && root && HOOK_MESSAGE_ID.test(root) && HOOK_CHAT_ID.test(target)) targets.set(`${target}/${root}`, { chatId: target, rootMessageId: root });
  }
  return { flags, targets: [...targets.values()] };
}
