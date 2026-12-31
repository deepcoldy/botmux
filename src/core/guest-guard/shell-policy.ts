import { existsSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { validateGhReadArgs, validateGitReadArgs, validateLarkReadArgs } from '../plugins/mcp/host-read-only-exec.js';
import { DIFF, parseOptions, READERS, WRITERS, type ParsedOptions } from './command-options.js';
import { ALLOW, ask, askHigh, strictest, type GuestGuardDecision } from './decision.js';
import { expandShellGlob, isSensitiveFileName, listTreeDecision, possiblePaths, readPathDecision, writePathDecision } from './path-policy.js';
import { gitContentDecision, gitGrepDecision, gitObjectDecision, gitRemoteDecision } from './git-disclosure.js';
import { awkDecision, findDecision, jqDecision, printfDecision, psDecision, readableFiles, sedDecision, testDecision } from './program-policy.js';
import { contentSearchDecision, searchCommandDecision, type SearchContext } from './search-policy.js';
import { readShell, type ShellCommand, type ShellWord } from './shell-parse.js';

export interface ShellPolicyContext extends SearchContext {
  /** The chat is outside the owner's organisation (or that is unknown): reads
   * that use the owner's accounts are not automatic there. */
  external: boolean;
}

/** Where a program stands in the command line. */
interface Place {
  /** Shells and wrappers around it. */
  depth: number;
  /** It reads the output of the program before it. */
  piped: boolean;
}

/** Inline variables that change presentation only. Any other prefix can change
 * which code a program loads (`LD_PRELOAD`, `GIT_SSH_COMMAND`, …). */
const HARMLESS_VARIABLES = /^(?:LC_[A-Z]+|LANG|LANGUAGE|TZ|NO_COLOR|FORCE_COLOR|CLICOLOR|TERM|COLUMNS|LINES|CI)$/;

const DESTRUCTIVE = new Set([
  'sudo', 'su', 'doas', 'dd', 'mkfs', 'fdisk', 'parted', 'shutdown', 'reboot', 'halt', 'poweroff', 'kill', 'pkill', 'killall',
  'chown', 'chgrp', 'chmod', 'mount', 'umount', 'iptables', 'nft', 'crontab', 'at', 'systemctl', 'launchctl', 'service',
  'tmux', 'screen', 'nohup', 'setsid', 'ssh', 'scp', 'sftp', 'rsync', 'nc', 'ncat', 'socat', 'telnet', 'security', 'passwd', 'useradd', 'userdel', 'visudo',
  'truncate', 'shred', 'srm',
]);
const NETWORK = new Set(['curl', 'wget', 'http', 'https', 'xh', 'aria2c', 'dig', 'nslookup', 'host', 'ping', 'traceroute', 'whois']);
const ENVIRONMENT = new Set(['env', 'printenv', 'set', 'export', 'declare', 'typeset', 'compgen']);
/** Build and test runners: the owner may allow one such command for the turn. */
const DEV_TOOLS = new Set(['bun', 'npm', 'pnpm', 'yarn', 'make', 'just', 'cargo', 'go', 'pytest', 'tsc', 'eslint', 'prettier', 'vitest', 'jest', 'mvn', 'gradle', 'ruff', 'mypy', 'swift', 'dotnet']);
/** Asking for a version runs nothing of the project; other spellings may. */
const VERSION_FLAGS: Readonly<Record<string, RegExp>> = Object.fromEntries([
  ...['deno', 'ruby', 'perl', 'php', 'git', 'gh', 'docker', 'tsc', 'gcc', 'clang', 'cmake', 'jq', 'rg', 'claude', 'codex', 'bash', 'zsh', 'botmux'].map(name => [name, /^--version$/] as const),
  ...['node', 'npm', 'pnpm', 'bun', 'make'].map(name => [name, /^(?:--version|-v)$/] as const),
  ...['python', 'python3'].map(name => [name, /^(?:--version|-V)$/] as const),
  ['java', /^--?version$/], ['go', /^version$/],
]);

/** Session commands that only touch the current conversation. Options that pick
 * another chat, session or identity are left out on purpose. */
const BOTMUX_SESSION_COMMANDS: Readonly<Record<string, readonly string[]>> = {
  send: ['--images', '--image', '--files', '--file', '--content-file', '--mention', '--no-mention', '--quote', '--no-quote', '--card', '--text', '--summary', '--mention-back', '--markdown', '--title'],
  history: ['--limit', '--json', '--since', '--before', '--after', '-n'],
  quoted: ['--json', '--download'],
  ask: ['--options', '--prompt', '--timeout', '--multi', '--json', '--title'],
  skill: ['--json'],
};

const MAX_POSSIBLE_DIRECTORIES = 8;

export function shellDecision(source: string, ctx: ShellPolicyContext, depth = 0): GuestGuardDecision {
  const reading = readShell(source, ctx.home);
  if (!reading.ok) {
    if (reading.reason === 'variable') return askHigh('environment');
    return ask('unreadable_command');
  }
  const decisions: GuestGuardDecision[] = [];
  let simpleCommands = 0;
  // Where the next command may run: `here` if everything since the last `;` or
  // `||` worked, `reached` whatever failed or was skipped on the way.
  let here = [ctx.cwd];
  let reached = here;
  let mayBeSkipped = false;
  for (const { connector, commands } of reading.pipelines) {
    if (connector === '||' || connector === ';') {
      here = reached;
      mayBeSkipped = connector === '||';
    }
    if (commands.length === 1 && commands[0]!.words[0]?.text === 'cd') {
      const targets = cdTargets(commands[0]!, here, ctx);
      if (!targets) return ask('unreadable_command');
      reached = [...new Set([...reached, ...targets])];
      here = mayBeSkipped ? reached : targets;
      if (reached.length > MAX_POSSIBLE_DIRECTORIES) return ask('unreadable_command');
      continue;
    }
    for (const [index, command] of commands.entries()) {
      simpleCommands++;
      for (const cwd of here) decisions.push(commandDecision(command, { ...ctx, cwd }, { depth, piped: index > 0 }));
    }
  }
  const result = strictest(decisions);
  // A turn-wide permission names one command, not whatever it was chained with.
  if (result.scope?.startsWith('command:') && simpleCommands > 1) {
    const { scope: _dropped, ...rest } = result;
    return rest;
  }
  return result;
}

function cdTargets(command: ShellCommand, from: readonly string[], ctx: ShellPolicyContext): string[] | undefined {
  if (command.writes.length || command.reads.length || command.assignments.length) return undefined;
  const [target = { text: ctx.home, glob: false }, ...more] = command.words.slice(1);
  if (more.length > 0 || target.glob || target.text.startsWith('-')) return undefined;
  // With CDPATH a plain name may lead anywhere.
  if (process.env.CDPATH && !/^(?:\/|\.\.?(?:\/|$))/.test(target.text)) return undefined;
  return [...new Set(from.flatMap(cwd => possiblePaths(target.text, { home: ctx.home, cwd })))];
}

function commandDecision(command: ShellCommand, ctx: ShellPolicyContext, place: Place): GuestGuardDecision {
  const redirections = [
    ...command.writes.map(path => writePathDecision(path, ctx)),
    ...command.reads.map(path => readPathDecision(path, ctx)),
  ];
  const foreign = command.assignments.find(({ name, value }) => !(HARMLESS_VARIABLES.test(name) || (/^(?:GIT_)?PAGER$/.test(name) && value === 'cat')));
  if (foreign) redirections.push(ask('command', { subject: foreign.name }));
  if (command.words.length === 0) return strictest(redirections);
  const env = { ...ctx.env, ...Object.fromEntries(command.assignments.map(({ name, value }) => [name, value])) };
  return strictest([...redirections, programDecision(command.words, { ...ctx, env }, place)]);
}

/** The words a program really receives. */
function expandedWords(words: readonly ShellWord[], ctx: ShellPolicyContext): ShellWord[] | GuestGuardDecision {
  const result: ShellWord[] = [];
  for (const word of words) {
    if (!word.glob) { result.push(word); continue; }
    const names = expandShellGlob(word.text, ctx);
    if (!Array.isArray(names)) return names;
    result.push(...(names.length > 0 ? names : [word.text]).map(text => ({ text, glob: false })));
  }
  return result;
}

function programDecision([head, ...rest]: ShellWord[], ctx: ShellPolicyContext, place: Place): GuestGuardDecision {
  if (head!.glob) return ask('unreadable_command');
  // `/tmp/ls` is not `ls`: only bare names resolve through the owner's PATH.
  const program = /^(?:\/usr)?\/bin\/[^/]+$/.test(head!.text) ? basename(head!.text) : head!.text;
  const args = expandedWords(rest, ctx);
  if (!Array.isArray(args)) return args;
  const text = args.map(word => word.text);

  if (text.length === 1 && Object.hasOwn(VERSION_FLAGS, program) && VERSION_FLAGS[program]!.test(text[0]!)) return ALLOW;
  switch (program) {
    case 'bash': case 'sh': case 'zsh': return nestedShell(program, text, ctx, place);
    case 'timeout': return timeoutDecision(args, ctx, place);
    case 'command': return /^-[vV]$/.test(text[0] ?? '') ? ALLOW : ask('command', { subject: program });
    case 'echo': return ALLOW;
    case 'printf': return printfDecision(args);
    case 'test': case '[': return testDecision(program, args, ctx);
    case 'git': return gitDecision(args, ctx);
    case 'gh': return ghDecision(text, ctx);
    case 'lark-cli': return larkDecision(text, ctx);
    case 'botmux': return botmuxDecision(args, ctx);
    case 'rg': case 'grep': case 'egrep': case 'fgrep': return searchCommandDecision(program, args, ctx, place.piped);
    case 'find': case 'fd': case 'fdfind': return findDecision(program, args, ctx);
    case 'sed': return sedDecision(args, ctx);
    case 'awk': case 'gawk': case 'mawk': return awkDecision(args, ctx);
    case 'jq': return jqDecision(args, ctx);
    case 'ps': return psDecision(args);
    case 'diff': return diffDecision(args, ctx);
    case 'rm': case 'rmdir': case 'unlink': return removeDecision(args, ctx);
  }
  if (Object.hasOwn(READERS, program)) return readerDecision(program, args, ctx);
  if (Object.hasOwn(WRITERS, program)) return writerDecision(program, args, ctx);
  if (ENVIRONMENT.has(program)) return askHigh('environment', program);
  if (DESTRUCTIVE.has(program) || program.startsWith('mkfs.')) return askHigh('destructive_command', program);
  if (NETWORK.has(program)) return ask('network', { subject: program });
  const paths = anyPathDecision(args, ctx);
  return paths.action !== 'allow' ? paths : devToolDecision(program, args) ?? ask('command', { subject: program });
}

/** For a program or option that is not understood: still name the private file
 * its arguments point to. */
function anyPathDecision(args: readonly ShellWord[], ctx: ShellPolicyContext): GuestGuardDecision {
  return strictest(args.flatMap(({ text }) => {
    if (!text.startsWith('-')) return text ? [readPathDecision(text, ctx)] : [];
    // `--file=x` and `-fx`.
    const glued = [text.includes('=') ? text.slice(text.indexOf('=') + 1) : '', text.startsWith('--') ? '' : text.slice(2)];
    return glued.filter(Boolean).map(value => readPathDecision(value, ctx));
  }));
}

function valuesAndOperands(parsed: ParsedOptions): ShellWord[] {
  return [...parsed.options.flatMap(option => option.value ? [option.value] : []), ...parsed.operands];
}

function readerDecision(program: string, args: ShellWord[], ctx: ShellPolicyContext): GuestGuardDecision {
  const grammar = READERS[program]!;
  const parsed = parseOptions(args, grammar);
  const unclear = ask('command', { subject: program });
  if (!parsed) return strictest([unclear, anyPathDecision(args, ctx)]);
  if (grammar.text) return ALLOW;
  const { operands, options } = parsed;
  // `date 0101` sets the clock; `strings @file` takes its options from a file.
  if (program === 'date') return operands.every(word => word.text.startsWith('+')) ? readableFiles(options.flatMap(option => option.value ? [option.value] : []), ctx) : unclear;
  if (program === 'strings' && operands.some(word => word.text.startsWith('@'))) return unclear;
  const files = readableFiles(valuesAndOperands(parsed), ctx);
  if (program !== 'ls' && program !== 'tree' && program !== 'du') return files;
  const roots = operands.length > 0 ? operands : [{ text: '.', glob: false }];
  const deep = program !== 'ls' || options.some(({ name }) => name === '-R' || name === '--recursive');
  return strictest([files, ...roots.map(root => deep ? listTreeDecision(root.text, ctx) : readPathDecision(root.text, ctx))]);
}

function writerDecision(program: string, args: ShellWord[], ctx: ShellPolicyContext): GuestGuardDecision {
  const parsed = parseOptions(args, WRITERS[program]!);
  if (!parsed) return strictest([askHigh('write_file', program), anyPathDecision(args, ctx)]);
  if (parsed.operands.length === 0) return ask('write_file', { subject: program });
  return strictest([
    ask('write_file', { subject: program, scope: 'workspace-write' }),
    readableFiles(parsed.options.flatMap(option => option.value ? [option.value] : []), ctx),
    ...parsed.operands.map(word => writePathDecision(word.text, ctx)),
  ]);
}

/** Given directories, diff prints the contents of the files inside them. */
function diffDecision(args: ShellWord[], ctx: ShellPolicyContext): GuestGuardDecision {
  const parsed = parseOptions(args, DIFF);
  if (!parsed) return strictest([ask('command', { subject: 'diff' }), anyPathDecision(args, ctx)]);
  return strictest([readableFiles(parsed.operands, ctx), ...parsed.operands.map(word => contentSearchDecision(word.text, {}, ctx))]);
}

/** `bun test`, `npm run lint`: a fixed project task, without inline code. */
function devToolDecision(program: string, args: ShellWord[]): GuestGuardDecision | undefined {
  if (!DEV_TOOLS.has(program)) return undefined;
  const text = args.map(word => word.text);
  if (/^(?:publish|login|logout|token|adduser|deploy|release|install-hooks|link|unlink)$/.test(text[0] ?? '')) return askHigh('destructive_command', `${program} ${text[0]}`);
  const task = text[0] === 'run' ? text.slice(0, 2) : text.slice(0, 1);
  if (!task.every(part => /^[\w:.@-]+$/.test(part) && !part.startsWith('-')) || (text[0] === 'run' && task.length < 2)) return undefined;
  if (/^(?:x|exec|dlx|create|init|add|install|i|remove|get)$/.test(task[0] ?? '')) return undefined;
  const name = [program, ...task].join(' ');
  // An option or `NAME=value` can turn the task into another one.
  const plain = text.slice(task.length).every(arg => !arg.startsWith('-') && !arg.includes('='));
  return ask('command', { subject: name, ...(plain ? { scope: `command:${name}` } : {}) });
}

function nestedShell(program: string, text: readonly string[], ctx: ShellPolicyContext, { depth }: Place): GuestGuardDecision {
  const source = text.length === 2 && /^-[il]{0,2}c$/.test(text[0]!) ? text[1]! : text.length === 3 && text[0] === '-l' && text[1] === '-c' ? text[2]! : undefined;
  return source !== undefined && depth < 3 ? shellDecision(source, ctx, depth + 1) : ask('command', { subject: program });
}

function timeoutDecision(args: ShellWord[], ctx: ShellPolicyContext, { depth, piped }: Place): GuestGuardDecision {
  let index = 0;
  while (index < args.length && args[index]!.text.startsWith('-')) {
    const option = args[index]!.text;
    if (option === '-k' || option === '-s' || option === '--kill-after' || option === '--signal') index += 2;
    else if (/^(?:--foreground|--preserve-status|-v|--verbose|--kill-after=.*|--signal=.*|-k.+|-s.+)$/.test(option)) index++;
    else return ask('command', { subject: 'timeout' });
  }
  if (!/^\d+(?:\.\d+)?[smhd]?$/.test(args[index]?.text ?? '') || index + 1 >= args.length || depth >= 3) return ask('command', { subject: 'timeout' });
  return programDecision(args.slice(index + 1), ctx, { depth: depth + 1, piped });
}

const GIT_EXTRA_READS: ReadonlyArray<RegExp> = [
  /^stash list$/, /^worktree list(?: --porcelain)?$/, /^describe(?: --(?:tags|all|always|long|dirty))*$/,
  /^merge-base(?: --is-ancestor)?(?: [\w./@^~][\w./@^~-]*){2}$/, /^rev-list(?: --count)? [\w./@^~][\w./@^~-]*$/, /^cat-file -[ts] [0-9a-f]{7,40}$/,
  /^reflog(?: show)?(?: -n ?\d+)?$/, /^for-each-ref(?: refs\/[\w/-]*)?$/, /^count-objects(?: -vH?)?$/,
];

function gitDecision(args: ShellWord[], ctx: ShellPolicyContext): GuestGuardDecision {
  let repo = ctx.cwd;
  let index = 0;
  for (; index < args.length; index++) {
    const option = args[index]!.text;
    if (option === '--no-pager' || option === '-P' || option === '--no-optional-locks') continue;
    if (option === '-C' && args[index + 1]) {
      const [directory, elsewhere] = possiblePaths(args[++index]!.text, { home: ctx.home, cwd: repo });
      if (elsewhere !== undefined) return ask('command', { subject: 'git' });
      repo = directory!;
      continue;
    }
    break;
  }
  const [command, ...rest] = args.slice(index);
  if (!command) return ALLOW;
  const inRepo = { ...ctx, cwd: repo };
  const paths = strictest([readPathDecision(repo, ctx), anyPathDecision(rest, inRepo)]);
  if (paths.action !== 'allow') return paths;
  if (foreignGitDirectory(repo)) return ask('command', { subject: 'git' });
  const name = command.text;
  if (name === 'log' || name === 'show' || name === 'diff') return gitContentDecision(name, rest, repo);
  if (name === 'grep') return gitGrepDecision(rest, repo);
  const text = [name, ...rest.map(word => word.text)];
  const line = text.join(' ');
  if (line === 'remote' || line === 'remote -v') return gitRemoteDecision(repo);
  if (/^cat-file -p [0-9a-f]{7,40}$/.test(line)) return gitObjectDecision(text[2]!, repo);
  if (GIT_EXTRA_READS.some(pattern => pattern.test(line))) return ALLOW;
  const secret = text.find(arg => arg.includes(':') && arg.split(':').some(isSensitiveFileName));
  if (secret) return askHigh('sensitive_path', secret);
  if (validateGitReadArgs(text, repo, ctx.home).ok) return ALLOW;
  if (/^(?:push|reset|clean|rebase|filter-branch|update-ref|gc|config|submodule|send-email|credential|daemon|checkout|restore|switch|worktree|branch|tag|remote|stash|am|apply)$/.test(name)) {
    return askHigh('destructive_command', `git ${name}`);
  }
  return ask('command', { subject: `git ${name}` });
}

/** Git also obeys the configuration of a directory that merely looks like a
 * repository, and ordinary workspace edits could have created one. */
function foreignGitDirectory(repo: string): boolean {
  for (let directory = repo; ; directory = dirname(directory)) {
    if (existsSync(join(directory, '.git'))) return false;
    if (existsSync(join(directory, 'HEAD')) && existsSync(join(directory, 'objects'))) return true;
    if (dirname(directory) === directory) return false;
  }
}

function ghDecision(text: string[], ctx: ShellPolicyContext): GuestGuardDecision {
  if (text[0] === 'auth' || text[0] === 'secret' || text[0] === 'ssh-key' || text[0] === 'gpg-key') return askHigh('sensitive_path', `gh ${text[0]}`);
  if (!ctx.external && validateGhReadArgs(text).ok) return ALLOW;
  return ask('external_tool', { subject: ['gh', ...text.slice(0, 2)].join(' ') });
}

function larkDecision(text: string[], ctx: ShellPolicyContext): GuestGuardDecision {
  // Without `--as bot` lark-cli may act as the owner and read what only the
  // owner can see; the Bot's own identity sees what the Bot was given.
  const at = text.indexOf('--as');
  const asBot = at >= 0 && text[at + 1] === 'bot';
  const rest = asBot ? [...text.slice(0, at), ...text.slice(at + 2)] : text;
  if (asBot && !ctx.external && validateLarkReadArgs(rest).ok) return ALLOW;
  return ask('external_tool', { subject: ['lark-cli', ...rest.slice(0, 2)].join(' ') });
}

function botmuxDecision(args: ShellWord[], ctx: ShellPolicyContext): GuestGuardDecision {
  const [name, ...rest] = args.map(word => word.text);
  if (rest.length === 0 && (name === '--help' || name === 'help')) return ALLOW;
  const options = name !== undefined && Object.hasOwn(BOTMUX_SESSION_COMMANDS, name) ? BOTMUX_SESSION_COMMANDS[name]! : undefined;
  if (!options) return askHigh('botmux_control', `botmux ${name ?? ''}`.trim());
  if (rest.length === 1 && rest[0] === '--help') return ALLOW;
  if (name === 'ask' && rest[0] === 'control') return askHigh('botmux_control', 'botmux ask control');
  if (name === 'skill' && !/^(?:show|list|search)$/.test(rest[0] ?? '')) return askHigh('botmux_control', `botmux skill ${rest[0] ?? ''}`.trim());
  const foreign = rest.find(arg => arg.startsWith('-') && arg.length > 1 && !options.includes(arg.split('=', 1)[0]!));
  if (foreign) return askHigh('other_chat', `botmux ${name} ${foreign}`);
  // Attachments leave the machine: their paths are checked like any other read.
  // Other words are message text.
  const files = args.flatMap((word, index) => {
    const inline = /^--(?:images?|files?|content-file)=(.+)$/s.exec(word.text);
    if (inline) return [{ text: inline[1]!, glob: false }];
    return /^--(?:images?|files?|content-file)$/.test(args[index - 1]?.text ?? '') ? [word] : [];
  });
  return readableFiles(files, ctx);
}

function removeDecision(args: ShellWord[], ctx: ShellPolicyContext): GuestGuardDecision {
  const targets = args.map(word => word.text).filter(text => !text.startsWith('-'));
  const denied = targets.map(target => writePathDecision(target, ctx)).find(decision => decision.action === 'deny');
  return denied ?? askHigh('destructive_command', targets.join(' ').slice(0, 200) || 'rm');
}
