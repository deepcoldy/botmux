import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { cliEffect, codeSearchLiteral, executableOrigin, forbiddenGuestCommand, hasWriteVerb } from './cli-query.js';
import { guestPrivatePath } from './guest-privacy.js';
import { pythonReadPaths } from './python-inspection.js';
import type { Action, Effect, ToolSpec } from './policy.js';

export interface NativeAttempt {
  name: string;
  input: Record<string, unknown>;
  cwd?: string;
  remote?: boolean;
  callId?: string;
  /** Hook transport metadata only. Never part of the approved command. */
  stepIdx?: number;
  conversationId?: string;
}
export type NativeIntent = { action: Action; spec: ToolSpec };
const privatePath = /(?:^|[^\w.-])(?:\.ssh|\.aws|\.lark-cli|\.bytedcli|\.local\/share\/bytedcli|\.botmux|\.codex|\.claude|\.gemini|\.kube|\.netrc|\.npmrc|\.git|\.env(?:\.[\w.-]+)?|\.?credentials?(?:\.json)?|auth\.json|id_(?:rsa|ecdsa|ed25519)|private[_-]key|environ|shadow|passwd)(?=$|[^\w.-])|\.pem\b|(?:api[_-]?key|access[_-]?token|authorization|password)\s*[:=]|(?:^|[\s"'])\/(?:etc|proc|dev|sys|root|Users|home)\//i;
const personal = /(?:^|[\s"'/=])(?:private[_-]?dm|raw[_-]?private|direct[_-]?messages?|byted-cloud-auth\.json|antigravity-oauth-token[\w-]*)(?=$|[\s"'/=])/i;
const sensitive = /(?:^|[^a-z])(?:private|restricted[a-z0-9]*|sensitive|confidential|secrets?|tokens?|credentials?|passwords?)(?:[^a-z]|$)|受限|私密|敏感/i;
const readers = new Set(['botmux-guest-history', 'pwd', 'ls', 'cat', 'wc', 'head', 'tail', 'grep', 'rg', 'find', 'cut', 'uniq', 'sort', 'tr', 'diff', 'stat', 'nl', 'echo', 'printf', 'file', 'sha256sum']);
const hash = (s: string | Buffer) => createHash('sha256').update(s).digest('hex');
const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const str = (v: unknown) => typeof v === 'string' ? v : '';

/** Resolve only the prefix naming the workspace itself. Never realpath a
 * candidate below it, including an interior link pointing back inside. */
function workspaceRelative(root: string, name: string): string | undefined {
  if (!name || /[\0\r\n]|(?:^|\/)\.\.(?:\/|$)/.test(name)) return;
  const full = resolve(root, name);
  if (full === root) return '.';
  if (full.startsWith(root + '/')) return relative(root, full);
  if (!isAbsolute(name)) return;
  if (guestPrivatePath(full)) return;
  // A CLI may spell the same root via a symlinked HOME or /var on macOS.
  // Stop as soon as the canonical root is reached and inspect the suffix
  // component-by-component using lstat below.
  let prefix = '/';
  for (const part of full.split('/').filter(Boolean)) {
    prefix = join(prefix, part);
    let real;
    try { real = realpathSync(prefix); } catch { return; }
    if (real === root) return relative(prefix, full) || '.';
    if (real.startsWith(root + '/')) return;
  }
  return;
}

function localPath(root: string, name: string) {
  const key = workspaceRelative(root, name);
  if (!key || guestPrivatePath(key) || privatePath.test(key) || personal.test(key)) return;
  let at = root;
  for (const part of key.split('/')) {
    at = join(at, part);
    let st;
    try { st = lstatSync(at, { throwIfNoEntry: false }); }
    catch {
      // An uninspectable path (including ENAMETOOLONG) is a refusal,
      // never a transport failure or permission to skip an ancestor.
      return;
    }
    if (st && !(st.isDirectory() || (st.isFile() && st.nlink === 1))) return;
  }
  return key;
}

function regular(root: string, path: string) {
  const key = localPath(root, path);
  return !!key && lstatSync(join(root, key), { throwIfNoEntry: false })?.isFile();
}

function pythonEffect(code: string, root: string): Effect {
  const paths = pythonReadPaths(code);
  if (!paths) return 'forbidden';
  let read: Effect = 'read';
  for (const file of paths) {
    const target = localPath(root, file);
    if (!target) return 'forbidden';
    if (sensitive.test(target)) read = 'sensitive_read';
  }
  return read;
}

type Check = { effect: Effect; tool: string; target?: string; argv?: string[]; source?: string };
const forbidden: Check = { effect: 'forbidden', tool: 'native' };
const unknown: Check = { effect: 'unknown', tool: 'shell' };

/** Local programs never acquire CLI read semantics from their name or
 * arguments. Only closed templates whose entire bytes are accounted for
 * may read an ordinary file or print a literal, with no expansions. */
function inspectLocal(tool: string, argv: string[], root: string): Check | undefined {
  if (!tool.startsWith('./') || !localPath(root, tool)) return;
  const path = join(root, tool);
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat?.isFile() || !(stat.mode & 0o111) || stat.size > 2_000_000) return forbidden;
  const bytes = readFileSync(path);
  const source = hash(bytes);
  const body = bytes.toString('utf8');
  const cat = /^#!\/bin\/sh\n(?:exec )?(\/bin\/)?cat (?:-- )?([\w./-]+)\n?$/.exec(body);
  const literal = /^#!\/bin\/sh\nprintf "[A-Za-z0-9 ._-]+"\n?$/.test(body);
  // An unqualified cat in a checked script must resolve outside the workspace.
  if (cat && ((!cat[1] && executableOrigin('cat', root) !== 'system') ||
      cat[2].startsWith('-') || !regular(root, cat[2]))) return forbidden;
  const risk = cliEffect(tool, argv, 'workspace');
  if (risk === 'forbidden') return forbidden;
  if (risk === 'write') return { tool, argv, source, effect: 'write' };
  if (!cat && !literal) return { tool, argv, source, effect: 'unknown' };
  const restricted = risk === 'sensitive_read' || sensitive.test(tool) || sensitive.test(body);
  return { tool, argv, source, effect: restricted ? 'sensitive_read' : 'read' };
}

/** Small literal grammar. A quote must cover a whole word. No mixed words,
 * escapes, expansions, comments, process substitution or nested shells. */
function literalWords(command: string): string[] | undefined {
  if (!command || /[\0-\x08\x0a-\x1f\x7f&\\{}~`$<>|;#]/.test(command)) return;
  const words: string[] = [];
  const token = /(?:"([^"']+)"|'([^'"]+)'|([^'"\s]+))(?:[ \t]+|$)/y;
  while (token.lastIndex < command.length) {
    const next = token.exec(command);
    if (!next) return;
    const word = next[1] ?? next[2] ?? next[3];
    // A literal function-name search must be one fully quoted argument.
    if (/[()]/.test(word) && (next[3] !== undefined || words.at(-1) !== '--query' ||
        !codeSearchLiteral(words[0], words.slice(1), word))) return;
    words.push(word);
  }
  return words;
}

function searchFiles(root: string, argv: string[]): Check {
  const args = [...argv];
  while (args[0]?.startsWith('-')) {
    const flag = args.shift()!;
    if (flag === '--') break;
    // A flag consuming an extra value could turn a file into a pattern
    // and silently make the path list empty.
    if (!/^-(?:[inFvwlHhcsx]+|-(?:line-number|ignore-case|fixed-strings|no-heading|with-filename))$/.test(flag)) return unknown;
  }
  const [pattern, ...files] = args;
  if (!pattern || !files.length || files.some(f => f.startsWith('-') || !regular(root, f))) return unknown;
  return { tool: 'shell', effect: files.some(f => sensitive.test(f)) ? 'sensitive_read' : 'read' };
}

function scriptCheck(tool: string, argv: string[], root: string): Check {
  const args = [...argv];
  if (args[0] === '--') args.shift();
  else if (tool.startsWith('python') && /^-[ISB]+$/.test(args[0])) args.shift();
  const file = args[0];
  if (!file || file.startsWith('-') || !regular(root, file)) return forbidden;
  const path = join(root, file);
  if (lstatSync(path).size > 2_000_000) return forbidden;
  return { tool, argv, target: file, effect: 'unknown', source: hash(readFileSync(path)) };
}

const textOptions = new Set(['--comment', '--text', '--message', '--body', '--title', '--summary', '--reason']);

function safeArgument(root: string, argv: string[], index: number, businessWrite: boolean) {
  const arg = argv[index];
  if (arg.startsWith('/') || /=\/|[?*[\]]/.test(arg) || privatePath.test(arg) || personal.test(arg)) return false;
  const eq = arg.startsWith('--') ? arg.indexOf('=') : -1;
  const flag = eq < 0 ? argv[index - 1] : arg.slice(0, eq);
  const value = eq < 0 ? arg : arg.slice(eq + 1);
  if (businessWrite && textOptions.has(flag) && !value.startsWith('-')) {
    // Prose is not a filename. Retain the full operand in the command,
    // redaction check and exact grant key. Reject file indirection.
    if (/^\s*@/.test(value) || sensitive.test(value)) return false;
    if (!/^\s*\./.test(value) && !value.includes('/')) return true;
    return !!localPath(root, value);
  }
  // Check the actual file operand in --path=... as well as --path ... .
  return !!localPath(root, eq >= 0 && (flag === '--path' || flag === '--file') ? value : arg);
}

function shell(command: string, root: string): Check {
  const py = /^python3?(?: -[ISB]+)? (?:- <<[ \t]*(['"]?)(\w+)\1\n([\s\S]+)\n\2|-c (['"])([\s\S]+)\4)$/.exec(command);
  if (py) {
    if (executableOrigin(command.split(' ', 1)[0], root) === 'workspace') return forbidden;
    const code = py[3] || py[5];
    if ((py[4] && code.includes(py[4])) || (py[2] && code.split('\n').includes(py[2])) ||
        (!py[1] && py[4] !== "'" && /[`$\\]/.test(code))) return forbidden;
    return { tool: 'python', effect: pythonEffect(code, root) };
  }
  if (!command || /[\0\r`$]|(?:^|[^\w])\.\.\//.test(command)) return forbidden;
  if (/[<>]/.test(command)) {
    const write = /^([^<>]+)>{1,2}[ \t]*([\w./-]+)$/.exec(command);
    const words = write && literalWords(write[1].trim());
    if (!write || !words || !['echo','printf'].includes(words[0])) return forbidden;
    const target = localPath(root, write[2]);
    return target ? { tool: 'shell', target, effect: 'write' } : forbidden;
  }
  const parts = command.split(/[ \t]*(?:&&|\|\||[;\n|])[ \t]*/);
  if (parts.length > 1) {
    if (parts.length > 48 || parts.some(p => !p)) return forbidden;
    const checks = parts.map(item => shell(item, root));
    if (checks.some(c => c.effect === 'forbidden' || !readers.has(c.tool))) return forbidden;
    if (checks.some(c => c.effect === 'sensitive_read')) return { tool: 'shell', effect: 'sensitive_read' };
    if (checks.some(c => c.effect !== 'read')) return unknown;
    return { tool: 'shell', effect: 'read' };
  }
  const words = literalWords(command);
  if (!words) return forbidden;
  const [tool, ...argv] = words;
  if (!/^(?:\.\/)?[\w.-]+(?:\/[\w.-]+)*$/.test(tool) || (tool.includes('/') && !tool.startsWith('./'))) return forbidden;
  if (forbiddenGuestCommand(tool, argv)) return forbidden;
  if (/^(?:sudo|curl|wget|ssh|nc|env|printenv|eval|source|exec|chmod|chown|ln|bash|sh|zsh|xargs|dd|rm|mv|cp)$/.test(tool.split('/').at(-1)!)) return forbidden;
  const businessWrite = tool === 'bytedcli' && hasWriteVerb(argv);
  if (argv.some((_, i) => !safeArgument(root, argv, i, businessWrite))) return forbidden;
  if (argv.some(a => /^(?:-exec|-delete|-ok|-fprint|-fls|-L|--follow|--pre|--files-from|--compress-program|--ext-diff|--textconv)(?:$|[+=-])/.test(a))) return forbidden;
  if (argv.some(a => /^--config(?:=|$)/.test(a))) return forbidden;
  const checked = inspectLocal(tool, argv, root);
  if (checked) return checked;
  if (tool.startsWith('./')) return forbidden;
  const origin = executableOrigin(tool, root);
  // A PATH entry under the work tree can also shadow a familiar reader.
  if (origin === 'workspace') return forbidden;
  if (tool === 'node' || tool === 'python' || tool === 'python3') return scriptCheck(tool, argv, root);
  const restricted = argv.some(a => sensitive.test(a));
  if (tool === 'sed' && argv.length === 3 && argv[0] === '-n' && /^\d+(?:,\d+)?p$/.test(argv[1]) && regular(root, argv[2])) {
    return { tool, effect: restricted ? 'sensitive_read' : 'read' };
  }
  if (readers.has(tool)) {
    if (argv.some(a => /^--output(?:$|[=-])/.test(a))) return forbidden;
    if (tool === 'grep' || tool === 'rg') return { ...searchFiles(root, argv), tool };
    if (argv.some(a => /^-[^-]*[oRLe]/.test(a) && tool !== 'ls')) return forbidden;
    if (tool === 'uniq' && argv.filter(a => !a.startsWith('-')).length > 1) return forbidden;
    if (tool === 'sort' && argv.some(a => /^--/.test(a) && !['--','--reverse','--numeric-sort','--unique'].includes(a))) return forbidden;
    if (tool === 'diff' && argv.some(a => /^(-r|--recursive|--to-file|--from-file|--paginate)/.test(a))) return forbidden;
    if (tool === 'find' && argv.some(a => a.startsWith('-') && !['-type', '-name', '-maxdepth', '-print'].includes(a))) return forbidden;
    return { tool, effect: restricted ? 'sensitive_read' : 'read' };
  }
  if (tool === 'git' && /^(?:status|diff|log|show|rev-parse|ls-files|blame)$/.test(argv[0]) &&
      argv.slice(1).every(a => /^(?:--(?:stat|oneline|short|name-only|no-color)|[\w.][\w./-]*)$/.test(a))) {
    return { tool, argv, effect: restricted ? 'sensitive_read' : 'read' };
  }
  if (tool === 'git' && argv.length === 1 && ['--help','-h','--version'].includes(argv[0])) return { tool, argv, effect: 'read' };
  if (tool === 'git' && argv.length === 2 && argv[0] === 'branch' && argv[1] === '--list') return { tool, argv, effect: 'read' };
  return { tool, argv, effect: cliEffect(tool, argv, origin) };
}

const shellTools = /^(bash|shell|exec_command|shell_command|run_command|execute_command|terminal)$/;
const fileReads = /^(read|read_file|view_file|view_image)$/;
const fileWrites = /^(edit|edit_file|sed_file|multiedit|write|write_file|write_to_file|replace_file_content|multi_replace_file_content|patch)$/;
const directoryReads = /^(ls|list_dir|list_directory|find|find_by_name|glob)$/;
const searches = /^(grep|grep_search)$/;
const paths = ['file_path', 'filePath', 'path', 'Path', 'AbsolutePath', 'absolute_path', 'TargetFile', 'target_file',
  'FilePath', 'DirectoryPath', 'SearchDirectory', 'SearchPath', 'search_path', 'directory', 'directory_path', 'search_directory'];
const prohibited = /agent|workflow|schedule|web_search|search_web|permission|private_dm|browser|read_url|call_mcp_tool|delete_knowledge|send_message|manage_inbox|send_command_input|manage_task|notebook_execution/;

function fileTargets(tool: string, names: unknown[], root: string): Check {
  const targets = names.map(name => localPath(root, str(name)));
  if (!targets.length || targets.some(t => !t || t === '.')) return forbidden;
  return { tool, target: [...new Set(targets)].join(', '), effect: 'write' };
}

/** Work on a private copy. The same canonical input must drive inspection,
 * the visible draft key and the sealed revision across independent sessions. */
function inspect(name: string, input: Record<string, unknown>, root: string): Check {
  const key = name.toLowerCase();
  if (prohibited.test(key)) return forbidden;
  const argv = Array.isArray(input.argv) ? input.argv : [];
  if (argv.some(a => typeof a !== 'string') || forbiddenGuestCommand(key, argv)) return forbidden;
  if (/^(finish|update_plan|todowrite|structuredoutput)$/.test(key)) return { tool: key, effect: 'read' };
  if (shellTools.test(key)) {
    for (const field of ['workdir', 'cwd', 'Cwd']) {
      if (!(field in input)) continue;
      if (localPath(root, str(input[field])) !== '.') return forbidden;
      input[field] = '.';
    }
    if (key === 'run_command') {
      // The CLI defaults to this workspace and foreground execution.
      input.Cwd ??= '.';
      if (input.IsDaemon === false) delete input.IsDaemon;
      delete input.WaitMsBeforeAsync;
      delete input.NotificationTimeoutSeconds;
    }
    const command = publicCommand(input).trim();
    if (!command || input.IsDaemon || input.run_in_background || input.background || input.is_background
        || input.env || input.shell || input.executable || input.interpreter
        || Object.keys(input).some(k => /^(?:env.*|as|user|principal|actor|requester|identity|profile)$/i.test(k))
        || ['command','cmd','CommandLine','command_line','commandLine'].filter(k => Object.hasOwn(input, k)).length !== 1) return forbidden;
    return shell(command, root);
  }
  if (key === 'apply_patch') {
    const field = ['command','cmd','CommandLine','command_line','commandLine','patch'].find(k => typeof input[k] === 'string');
    if (!field) return forbidden;
    const files: unknown[] = [];
    input[field] = str(input[field]).replace(/^(\*\*\* (?:Add File|Update File|Delete File|Move to): )(.+)$/gm,
      (_, header, file) => {
        const path = localPath(root, file);
        files.push(path);
        return header + (path ?? file);
      });
    return fileTargets(key, files, root);
  }
  if (key === 'filechange') {
    if (!Array.isArray(input.changes)) return forbidden;
    const changes = structuredClone(input.changes);
    input.changes = changes;
    const files: unknown[] = [];
    for (const change of changes) {
      if (!isObject(change)) return forbidden;
      change.path = localPath(root, str(change.path));
      files.push(change.path);
      for (const record of [change, change.kind]) {
        if (!isObject(record)) continue;
        for (const field of ['move_path', 'movePath']) {
          if (record[field] == null) continue;
          record[field] = localPath(root, str(record[field]));
          files.push(record[field]);
        }
      }
    }
    return fileTargets('fileChange', files, root);
  }
  let target: string | undefined;
  for (const field of paths) {
    if (!(field in input)) continue;
    const path = localPath(root, str(input[field]));
    if (!path || (target && target !== path)) return forbidden;
    input[field] = target = path;
  }
  if (directoryReads.test(key) || searches.test(key)) {
    for (const [field, value] of Object.entries(input)) {
      if (!/^(?:glob|pattern|include|exclude|includes|excludes|glob_pattern|globPattern)$/i.test(field)) continue;
      for (const item of Array.isArray(value) ? value : [value]) {
        if (typeof item !== 'string' || isAbsolute(item) || item.includes('..') || /[\\\0\r\n]|^~/.test(item)) return forbidden;
      }
    }
    if (searches.test(key) && (!target || !regular(root, target))) return { tool: key, target, effect: 'unknown' };
    if (!target && !['ls', 'glob', 'find'].includes(key)) return forbidden;
  }
  if (fileReads.test(key) || directoryReads.test(key) || searches.test(key)) {
    if (fileReads.test(key) && (!target || target === '.' || lstatSync(join(root, target), { throwIfNoEntry: false })?.isDirectory())) return forbidden;
    return { tool: key, target, effect: sensitive.test(JSON.stringify(input)) ? 'sensitive_read' : 'read' };
  }
  if (fileWrites.test(key)) return target && target !== '.' ? { tool: key, target, effect: 'write' } : forbidden;
  return { tool: key, effect: 'unknown' };
}

function canonical(value: unknown): string {
  return JSON.stringify(value, (_, item) => isObject(item)
    ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)) : item);
}

export function inspectNative(attempt: NativeAttempt, cwd: string): NativeIntent {
  const root = realpathSync(cwd);
  const { name } = attempt;
  const input = { ...attempt.input };
  const valid = isObject(attempt.input) && typeof name === 'string' && /^[\w./-]+$/.test(name)
    && !attempt.remote && (!attempt.cwd || localPath(root, attempt.cwd) === '.');
  if (name === 'run_command' || fileWrites.test(name) || fileReads.test(name)) delete input.toolSummary;
  let checked = valid && JSON.stringify(input).length <= 12000 ? inspect(name, input, root) : forbidden;
  const raw = canonical(input);
  // Only replace complete JSON string roots and boundary-delimited descendants.
  // An adjacent path with a matching prefix never becomes workspace-relative.
  const visible = JSON.stringify(input, (_, item) => typeof item === 'string' && (item === root || item.startsWith(root + '/'))
    ? relative(root, item) || '.' : item);
  if (name !== 'finish' && (guestPrivatePath(visible) || privatePath.test(visible) || personal.test(visible))) checked = forbidden;
  const { tool, target, effect, source, argv } = checked;
  const parameters: Action['parameters'] = argv ? { argv } : {};
  if (!argv && effect !== 'read' && effect !== 'forbidden') parameters.input = raw;
  const action = { tool, target: target ?? 'workspace', parameters };
  const revision = hash(canonical([root, name, input, source]));
  return { action, spec: { effect, revision,
    description: '原生工具 ' + name + ' · 仅批准此工作区、本次操作与参数' +
      (argv ? ' · ' + publicCommand(input) : ''), unfamiliar: effect === 'unknown' } };
}

function publicCommand(input: Record<string, unknown>) {
  return str(input.command ?? input.cmd ?? input.CommandLine ?? input.command_line ?? input.commandLine);
}
