/** Quote whole argv values; preserve legacy inline TOML quotes such as model="m". */
export function parseLauncherCommand(command: string): string[] {
  const args: string[] = [];
  let token = '', quote = '', started = false, quotedToken = false;
  for (let i = 0; i < command.length; i++) {
    const char = command[i]!;
    if (char === '\0') throw new Error('Launcher command must not contain NUL');
    if (quote === "'") {
      if (char === quote) quote = '';
      else token += char;
    } else if (quotedToken && char === '\\' && /[\s'"\\]/.test(command[i + 1] ?? '') && command[i + 1] !== undefined) {
      token += command[++i];
      started = true;
    } else if (quote) {
      if (char === quote) quote = '';
      else token += char;
    } else if ((char === "'" || char === '"') && (!started || quotedToken)) {
      quote = char;
      started = true;
      quotedToken = true;
    } else if (/\s/.test(char)) {
      if (started) args.push(token);
      token = ''; started = false; quotedToken = false;
    } else {
      token += char;
      started = true;
    }
  }
  if (quote) throw new Error('Launcher command has an unclosed quote');
  if (started) args.push(token);
  return args;
}

export function normalizeLauncherCommand(raw: unknown): string | undefined {
  if (raw === null || raw === '') return undefined;
  if (typeof raw !== 'string' || /[\r\n\u2028\u2029]/.test(raw)) {
    throw new Error('Launcher command must be a single line');
  }
  const command = raw.trim();
  if (!command) return undefined;
  const args = parseLauncherCommand(command);
  if (!args[0]) throw new Error('Launcher executable must not be empty');
  return command;
}

/** These adapters connect to an API/App rather than launch a compatible CLI. */
export function supportsLocalLauncher(
  cliId: string,
  antigravityTransport: 'terminal' | 'acp' = 'terminal',
  doubaoTransport: 'terminal' | 'acp' = 'terminal',
): boolean {
  return !['mira', 'riff', 'codex-app'].includes(cliId)
    && !(cliId === 'antigravity' && antigravityTransport === 'acp')
    && !(cliId === 'doubao' && doubaoTransport === 'acp');
}
