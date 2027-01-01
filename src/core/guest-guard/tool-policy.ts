import { fileURLToPath } from 'node:url';
import { isIP } from 'node:net';
import { ALLOW, ask, askHigh, deny, strictest, type GuestGuardDecision } from './decision.js';
import { listTreeDecision, possiblePaths, readPathDecision, writePathDecision } from './path-policy.js';
import { toolSearchDecision } from './search-policy.js';
import { shellDecision, type ShellPolicyContext } from './shell-policy.js';

export interface GuestToolCall {
  name: string;
  input: Record<string, unknown>;
}

export interface GuestToolContext extends ShellPolicyContext {
  /** This CLI's sub-agents were verified to pass their own tool calls through
   * the same hook. */
  delegation: boolean;
}

type ToolKind = 'shell' | 'read' | 'list' | 'search' | 'write' | 'harmless' | 'web' | 'delegate' | 'message' | 'skill';

/** Tool names of all supported CLIs, lower-cased. Unlisted tools need approval. */
const TOOL_KINDS: Readonly<Record<ToolKind, readonly string[]>> = {
  shell: ['bash', 'shell', 'shell_command', 'exec_command', 'local_shell', 'run_terminal_command', 'run_terminal_cmd', 'run_command', 'monitor'],
  read: ['read', 'read_file', 'view_file', 'view_image', 'view', 'notebookread'],
  list: ['ls', 'list', 'list_dir', 'list_directory', 'glob', 'find', 'find_by_name', 'file_search'],
  search: ['grep', 'grep_search'],
  write: ['write', 'edit', 'multiedit', 'notebookedit', 'write_file', 'edit_file', 'search_replace', 'write_to_file',
    'replace_file_content', 'multi_replace_file_content', 'create_file', 'patch', 'apply_patch'],
  harmless: ['todowrite', 'todoread', 'todo_write', 'todo_read', 'todo', 'update_plan', 'taskcreate', 'taskget', 'tasklist', 'taskupdate', 'taskoutput', 'taskstop',
    'bashoutput', 'killshell', 'toolsearch', 'enterplanmode', 'exitplanmode', 'askuserquestion', 'ask_question', 'question', 'listagents', 'list_agents',
    'list_agent_models', 'closeagent', 'close_agent', 'wait_agent', 'wait', 'goalget', 'goalcreate', 'goalupdate', 'cronlist', 'message_user', 'websearch', 'web_search',
    'search_web', 'update_steps', 'manage_subagents', 'list_mcp_resources', 'list_mcp_resource_templates', 'listmcpresourcestool', 'think'],
  web: ['webfetch', 'web_fetch', 'read_url_content', 'fetch'],
  delegate: ['agent', 'task', 'spawn_agent', 'spawn_subagent', 'invoke_subagent', 'define_subagent', 'send_input', 'resume_agent'],
  message: ['sendmessage'],
  skill: ['skill', 'slashcommand'],
};
const KIND_BY_NAME = new Map(Object.entries(TOOL_KINDS).flatMap(([kind, names]) => names.map(name => [name, kind as ToolKind] as const)));

/** Decide one tool call. Never throws: anything unexpected needs approval. */
export function guestToolDecision(call: GuestToolCall, ctx: GuestToolContext): GuestGuardDecision {
  try {
    return decide(call, ctx);
  } catch {
    return ask('external_tool', { subject: call.name });
  }
}

function decide(call: GuestToolCall, ctx: GuestToolContext): GuestGuardDecision {
  const kind = KIND_BY_NAME.get(call.name.toLowerCase().replace(/^_/, ''));
  const input = call.input;
  // A script tool only orchestrates other tools; where sub-agent calls reach the
  // hook, the calls such a script makes do too.
  if (ctx.delegation && call.name === 'exec') return ALLOW;
  // Looking at or stopping its own background commands; typing into one is not covered.
  if (call.name === 'manage_task' && /^(?:list|status|kill)$/.test(String(input.Action))) return ALLOW;
  switch (kind) {
    case 'shell': {
      const shell = shellCall(input);
      if (!shell) return ask('unreadable_command');
      if (shell.directory === undefined) return shellDecision(shell.source, ctx);
      return strictest([readPathDecision(shell.directory, ctx), ...possiblePaths(shell.directory, ctx).map(cwd => shellDecision(shell.source, { ...ctx, cwd }))]);
    }
    case 'read': {
      const paths = toolPaths(input);
      return paths.length > 0 ? strictest(paths.map(path => namedPathDecision(path, ctx))) : ask('external_tool', { subject: call.name });
    }
    case 'list': {
      const roots = [...toolPaths(input), ...globRoots(input)];
      const deep = !/^(?:ls|list|list_dir|list_directory)$/i.test(call.name);
      return strictest((roots.length > 0 ? roots : ['.']).map(root => {
        const named = namedPathDecision(root, ctx);
        return named.action === 'allow' && deep ? listTreeDecision(localPath(root) ?? root, ctx) : named;
      }));
    }
    case 'search': {
      const pattern = firstString(input, /^(?:pattern|query|regex)$/i) ?? '';
      const roots = toolPaths(input);
      return strictest((roots.length > 0 ? roots : ['.']).map(root => {
        const named = namedPathDecision(root, ctx);
        return named.action === 'allow' ? toolSearchDecision(localPath(root) ?? root, pattern, ctx) : named;
      }));
    }
    case 'write': return writeDecision(call, ctx);
    case 'harmless': return ALLOW;
    case 'web': return webDecision(firstString(input, /^(?:url|uri)$/i), ctx);
    case 'delegate':
      // A cloud agent runs without this machine's hooks.
      return ctx.delegation && input.isolation !== 'remote' ? ALLOW : deny('delegation', call.name);
    case 'message': return askHigh('other_chat', firstString(input, /^to$/i) ?? call.name);
    case 'skill': {
      // Skills may splice their arguments into a command they run themselves.
      const args = firstString(input, /^(?:args|arguments|command)$/i) ?? '';
      return /[`$;|&<>()\n\\]/.test(args) ? ask('command', { subject: call.name }) : ALLOW;
    }
    default: return ask('external_tool', { subject: call.name });
  }
}

function firstString(input: Record<string, unknown>, key: RegExp): string | undefined {
  for (const [name, value] of Object.entries(input)) {
    if (key.test(name) && typeof value === 'string' && value) return value;
  }
  return undefined;
}

const COMMAND_KEY = /^(?:command|cmd|command_?line|script)$/i;
const DIRECTORY_KEY = /^(?:workdir|cwd|working_?dir(?:ectory)?)$/i;
/** What else the shell tools of the supported CLIs take. None of it changes what
 * the command does; a field such as `env` would. */
const SHELL_OPTIONS = new Set(['description', 'timeout', 'timeout_ms', 'run_in_background', 'dangerouslydisablesandbox', 'yield_time_ms', 'max_output_tokens', 'login', 'tty', 'pty',
  'async', 'i', 'name', 'ready', 'justification', 'sandbox_permissions', 'prefix_rule', 'block_until_ms', 'persistent', 'is_background', 'waitmsbeforeasync', 'isdaemon',
  'notificationtimeoutseconds', 'toolsummary', 'toolaction', 'safetoautorun', 'blocking']);

function knownShellField(key: string, value: unknown): boolean {
  if (COMMAND_KEY.test(key) || DIRECTORY_KEY.test(key) || SHELL_OPTIONS.has(key.toLowerCase())) return true;
  return key.toLowerCase() === 'shell' && typeof value === 'string' && /^(?:(?:\/usr)?(?:\/local)?\/bin\/)?(?:ba|z)?sh$/.test(value);
}

/** The command of a shell call and where it asks to run. Undefined when a field
 * is not understood or two of them could be the command: then it is not known
 * what the tool would do. */
export function shellCall(input: Record<string, unknown>): { source: string; directory?: string } | undefined {
  const given = Object.entries(input).filter(([, value]) => value !== undefined && value !== null);
  const commands = given.filter(([key]) => COMMAND_KEY.test(key));
  const directories = given.filter(([key]) => DIRECTORY_KEY.test(key));
  if (commands.length !== 1 || directories.length > 1 || !given.every(([key, value]) => knownShellField(key, value))) return undefined;
  const source = shellSource(commands[0]![1]);
  const directory = directories[0]?.[1];
  if (!source || (directory !== undefined && typeof directory !== 'string')) return undefined;
  return { source, ...(directory ? { directory } : {}) };
}

function shellSource(list: unknown): string | undefined {
  if (typeof list === 'string') return list;
  if (!Array.isArray(list) || !list.every((part): part is string => typeof part === 'string')) return undefined;
  if (list.length === 3 && /^(?:\/bin\/)?(?:ba|z)?sh$/.test(list[0]!) && /^-l?c$/.test(list[1]!)) return list[2];
  return list.map(part => `'${part.replaceAll("'", `'\\''`)}'`).join(' ');
}

const PATH_KEY = /^(?:(?:abs(?:olute)?_?|target_?|notebook_?|search_?|directory_?|dir_?|file_?)?(?:paths?|files?|file_?name|dir|directory|directories)|root|uri)$/i;

function toolPaths(input: unknown, depth = 0): string[] {
  if (!input || typeof input !== 'object' || depth > 4) return [];
  return Object.entries(input).flatMap(([name, value]) => {
    if (typeof value === 'string') return value && PATH_KEY.test(name) ? [value] : [];
    if (Array.isArray(value) && PATH_KEY.test(name)) {
      return value.flatMap(item => typeof item === 'string' && item ? [item] : toolPaths(item, depth + 1));
    }
    // Batch tools carry one path per nested item.
    return toolPaths(value, depth + 1);
  });
}

/** The fixed directory in front of the first wildcard. */
function globRoots(input: Record<string, unknown>): string[] {
  const pattern = firstString(input, /^(?:pattern|glob)$/i);
  if (!pattern || !/[/\\]/.test(pattern)) return [];
  const fixed = pattern.split('/').slice(0, Math.max(0, pattern.split('/').findIndex(part => /[*?[{]/.test(part)) >>> 0));
  const prefix = fixed.join('/') || (pattern.startsWith('/') ? '/' : '.');
  const base = firstString(input, /^(?:path|directory|dir|search_?(?:path|directory))$/i);
  return [base && !/^[/~]/.test(prefix) ? `${base}/${prefix}` : prefix];
}

function localPath(path: string): string | undefined {
  if (/^file:\/\//i.test(path)) return fileURLToPath(path);
  // Some CLIs give their read tool URLs or virtual schemes as well.
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(path)) return undefined;
  return path.startsWith('@') ? path.slice(1) : path;
}

function namedPathDecision(raw: string, ctx: GuestToolContext): GuestGuardDecision {
  const path = localPath(raw);
  if (path === undefined) return webDecision(raw, ctx);
  // `file.ts:10-20` and `archive.zip:inner` select a part of the named file.
  const names = [path];
  for (let at = path.indexOf(':', 1); at > 0; at = path.indexOf(':', at + 1)) names.push(path.slice(0, at));
  return strictest(names.map(name => readPathDecision(name, ctx)));
}

function writeDecision(call: GuestToolCall, ctx: GuestToolContext): GuestGuardDecision {
  const { input } = call;
  const patch = firstString(input, /^(?:command|patch|patch_?text|input|diff)$/i);
  const paths = toolPaths(input);
  let deletes = false;
  if (paths.length === 0 && patch !== undefined) {
    // TRAE reports file tools as "Write <path>" without the new content.
    const named = /^(?:Write|Edit|MultiEdit|NotebookEdit) (\S[^\n]*)$/.exec(patch);
    if (named) paths.push(named[1]!);
    for (const match of patch.matchAll(/^\*\*\* (Add|Update|Delete) File: (.+)$|^\*\*\* Move to: (.+)$/gm)) {
      deletes ||= match[1] === 'Delete';
      paths.push((match[2] ?? match[3])!.trim());
    }
  }
  if (paths.length === 0) return ask('write_file', { subject: call.name });
  const decisions = paths.map(raw => {
    const path = localPath(raw);
    return path === undefined ? askHigh('external_tool', raw) : writePathDecision(path, ctx);
  });
  return strictest(deletes ? [...decisions, askHigh('write_file', paths[0])] : decisions);
}

/** The web address a call opens, whichever kind of tool it is. */
export function webAddress(call: GuestToolCall): string | undefined {
  const kind = KIND_BY_NAME.get(call.name.toLowerCase().replace(/^_/, ''));
  if (kind === 'web') return firstString(call.input, /^(?:url|uri)$/i);
  return kind === 'read' ? toolPaths(call.input).find(path => localPath(path) === undefined) : undefined;
}

function webDecision(raw: string | undefined, ctx: GuestToolContext): GuestGuardDecision {
  let url: URL;
  try { url = new URL(raw ?? ''); } catch { return ask('network'); }
  const host = url.hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '').toLowerCase();
  const publicHost = isIP(host) === 0 && host.includes('.') && !/\.(?:local|localhost|internal|intranet|lan|home|corp)$/.test(host);
  return !ctx.external && publicHost && /^https?:$/.test(url.protocol) && !url.username && !url.password ? ALLOW : ask('network', { subject: host || raw });
}
