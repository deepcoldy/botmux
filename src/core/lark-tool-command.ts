export interface LarkToolInvocation {
  args: string[];
  command: string[];
  usage: string;
  flags: Record<string, string | boolean>;
  positional: string[];
  mode: 'bot' | 'user';
  sawAs: boolean;
  offline: boolean;
  supportsAs: boolean;
  showHelp: boolean;
  /** Index of the actual flag terminator, excluding '--' used as a value. */
  literalIndex: number;
  passthroughProfile?: string;
  /** lark-cli's declared command risk (`read` / `write` / `high-risk-write`), when shown in help. */
  risk?: string;
}

interface CommandHelp {
  flags: Map<string, { name: string; takesValue: boolean }>;
  commands: Set<string>;
  usage: string;
  risk?: string;
}

/** Hidden flags omitted from Cobra `--help` that legitimate CLI workflows invoke. */
const HIDDEN_COMMAND_FLAGS: Readonly<Record<string, readonly { name: string; takesValue: boolean }[]>> = {
  // `lark-cli apps +git-credential-init` writes `!lark-cli apps git-credential-helper --app-id '<id>'`
  // into ~/.gitconfig, while Cobra marks `--app-id` hidden so `--help` omits it.
  'apps git-credential-helper': [{ name: '--app-id', takesValue: true }],
};

/** Read flag arity from this exact CLI version, including shortcut aliases.
 * Never infer arity from the spelling of a business argument's value. */
function parseHelp(text: string): CommandHelp {
  const flags: CommandHelp['flags'] = new Map();
  const commands = new Set<string>();
  let section = '';
  for (const line of text.split('\n')) {
    if (/^(Available Commands|Additional Commands|Lark domains|Agent tooling|CLI management):/.test(line)) section = 'commands';
    else if (/^(Global Flags|Flags|Inherited Flags):/.test(line)) section = 'flags';
    else if (/^\S/.test(line)) section = '';
    // Typed API commands group flags under API Parameters/Execution/Output,
    // while shortcuts use Flags. Both use the same declaration grammar.
    // Some shortcuts declare snake_case flags (whiteboard +query --output_as).
    if (section !== 'commands') {
      // Structured type placeholders may contain spaces; Cobra separates the
      // type from its description with two or more spaces.
      const match = /^\s+(?:(-[A-Za-z0-9]),\s+)?(--[A-Za-z0-9][A-Za-z0-9_-]*)(?: ([^\s].*?))?\s{2,}/.exec(line);
      if (!match) continue;
      // A "[mnemonic]" placeholder (e.g. "[row=N]") is an optional value:
      // pflag NoOptDefVal accepts the bare flag and only takes --flag=value.
      // A JSON-array example (e.g. '["A1:B2"]' or '[[...]]') is required.
      const type = match[3];
      const takesValue = !!type && (!type.startsWith('[') || /^\[\s*(?:["'[{]|-?\d|true\b|false\b|null\b)/.test(type));
      const flag = { name: match[2], takesValue };
      flags.set(match[2], flag);
      if (match[1]) flags.set(match[1], flag);
    } else if (section === 'commands') {
      // Cobra pads names to the longest one, which then has a single space.
      const match = /^\s+([+\w][\w.+-]*)(?:\s|$)/.exec(line);
      if (match) commands.add(match[1]);
    }
  }
  const usage = /(?:^|\n)Usage:\s*\n\s+([^\n]+)/.exec(text)?.[1]?.trim();
  if (!usage || !flags.has('--help')) throw new Error('Cannot read lark-cli command metadata; command not executed');
  const risk = /(?:^|\n)Risk:\s*(read|write|high-risk-write)\b/.exec(text)?.[1];
  return { flags, commands, usage, ...(risk ? { risk } : {}) };
}

/** Resolve commands through help only. Business arguments never enter a help
 * probe; all execution happens later with argv preserved exactly. */
export function parseLarkToolInvocation(
  args: readonly string[],
  binding: { appId: string; defaultAs: 'bot' | 'user' },
  readHelp: (command: readonly string[]) => string,
): LarkToolInvocation {
  const output: string[] = [], command: string[] = [], positional: string[] = [];
  const flags: Record<string, string | boolean> = {};
  let metadata = parseHelp(readHelp(command));
  // Root flags stay available on every child command; only root-local
  // help/version stop at the root. Bound CLI help omits them on children.
  const inheritedFlags = new Map([...metadata.flags].filter(([, flag]) => flag.name !== '--help' && flag.name !== '--version'));
  let mode = binding.defaultAs, sawAs = false, sawProfile = false;
  let showHelp = false, version = false, doctorOffline = false, literalIndex = -1;
  let passthroughProfile: string | undefined;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--') {
      literalIndex = output.length;
      output.push(...args.slice(i));
      break;
    }
    if (arg.startsWith('-') && arg !== '-') {
      const eq = arg.indexOf('=');
      const flagName = eq < 0 ? arg : arg.slice(0, eq);
      let flag = metadata.flags.get(flagName);
      let inlineValue = eq < 0 ? undefined : arg.slice(eq + 1);
      if (!flag && /^-[^-].+/.test(arg)) {
        flag = metadata.flags.get(arg.slice(0, 2));
        if (!flag?.takesValue) throw new Error(`Unsupported flag form ${arg}; use separate flags`);
        inlineValue = arg.slice(2);
      }
      // --as may precede subcommands; its support is checked on the final command.
      if (!flag && flagName === '--as') flag = { name: '--as', takesValue: true };
      if (!flag) throw new Error(`Unknown lark-cli flag ${flagName}; command not executed`);
      let value = inlineValue;
      if (flag.takesValue && value === undefined) {
        if (i + 1 >= args.length) throw new Error(`${flagName} requires a value`);
        value = args[++i];
      }
      if (flag.name === '--as') {
        if (sawAs || (value !== 'bot' && value !== 'user')) throw new Error('Use exactly one --as bot or --as user');
        sawAs = true; mode = value; continue;
      }
      if (flag.name === '--profile') {
        if (sawProfile) throw new Error('Use at most one --profile');
        if (!value) throw new Error('--profile requires a non-empty value');
        sawProfile = true;
        if (value === binding.appId) {
          continue;
        }
        passthroughProfile = value;
        output.push(arg);
        if (flag.takesValue && inlineValue === undefined) output.push(value);
        continue;
      }
      flags[flag.name.slice(2)] = value ?? true;
      if (flag.name === '--help') showHelp = value !== 'false';
      if (flag.name === '--version') version = value !== 'false';
      if (flag.name === '--offline') doctorOffline = value !== 'false';
      output.push(arg);
      if (flag.takesValue && inlineValue === undefined) output.push(value!);
      continue;
    }
    if (metadata.commands.size > 0) {
      // Hidden aliases may not appear in Available Commands. A help probe must
      // resolve a different usage; Cobra otherwise returns the parent help.
      const next = parseHelp(readHelp([...command, arg]));
      if (!metadata.commands.has(arg) && next.usage === metadata.usage) {
        throw new Error(`Unknown lark-cli command ${arg}`);
      }
      next.flags = new Map([...inheritedFlags, ...next.flags]);
      command.push(arg); metadata = next;
      for (const hidden of HIDDEN_COMMAND_FLAGS[command.join(' ')] ?? []) {
        if (!metadata.flags.has(hidden.name)) metadata.flags.set(hidden.name, hidden);
      }
    }
    else positional.push(arg);
    output.push(arg);
  }
  const root = command[0], sub = command[1];
  // Raw `api` help carries no Risk line; infer read-only risk from the HTTP method
  // so GET/HEAD reads can use Owner read delegation while writes stay off it.
  if (!metadata.risk && root === 'api' && positional.length > 0) {
    const method = positional[0].toUpperCase();
    metadata = { ...metadata, risk: method === 'GET' || method === 'HEAD' ? 'read' : 'write' };
  }
  if (!sawAs && root === 'apps' && sub === 'git-credential-helper') {
    // Miaoda apps git credentials belong to the user identity (`--as user`),
    // while git invokes the helper without `--as` and Cobra does not accept it.
    mode = 'user';
  }
  const offline = showHelp || version || !root || metadata.commands.size > 0 || root === 'help' || root === 'schema'
    || root === 'skills' && ['read', 'list'].includes(sub)
    || root === 'event' && ['list', 'schema'].includes(sub)
    || root === 'doctor' && doctorOffline;
  const supportsAs = metadata.flags.has('--as');
  if (sawAs && !supportsAs && !showHelp) throw new Error('This lark-cli command does not accept --as');
  // auth check has no --as flag; it checks the user token's scopes, never tenant ones.
  if (!passthroughProfile && root === 'auth' && sub === 'check') mode = 'user';
  // Read-only auth diagnostics run against the bound identity; anything else here changes accounts.
  if (!offline && !passthroughProfile && ['auth', 'profile', 'config', 'update'].includes(root)
    && !(root === 'auth' && ['status', 'scopes', 'check'].includes(sub))) {
    throw new Error('Managed lark-cli cannot change accounts. For this application authorization use botmux auth request --scope "<required scopes>" --json');
  }
  return { args: output, command, usage: metadata.usage, flags, positional, mode, sawAs, offline, supportsAs, showHelp, literalIndex, passthroughProfile, ...(metadata.risk ? { risk: metadata.risk } : {}) };
}

export function larkToolExecutionArgs(invocation: LarkToolInvocation): string[] {
  const args = [...invocation.args];
  if (!invocation.offline) {
    if (!invocation.passthroughProfile && invocation.supportsAs) {
      args.splice(invocation.literalIndex < 0 ? args.length : invocation.literalIndex, 0, '--as', invocation.mode);
    } else if (invocation.passthroughProfile && invocation.sawAs && invocation.supportsAs) {
      args.splice(invocation.literalIndex < 0 ? args.length : invocation.literalIndex, 0, '--as', invocation.mode);
    }
  }
  return args;
}
