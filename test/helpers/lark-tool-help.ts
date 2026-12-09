/** Representative Cobra help grammar, including value flags and local commands.
 * A managed binding writes a config with no logged-in profiles, so the native
 * CLI prints --profile only on root and omits Global Flags on every child. */
const root = `Usage:
  lark-cli [command]
Available Commands:
  docs      Documents
  sheets    Sheets
  im        Messages
  auth      Authorization
  profile   Profiles
  config    Config
  update    Update
  schema    API schema
  skills    Skills
  event     Events
  doctor    Diagnostics
Flags:
  -h, --help             help
      --profile string   profile
  -v, --version          version
`;
const group = (name: string, commands: string[]) => `Usage:
  lark-cli ${name} [command]
Available Commands:
${commands.map(c => `  ${c}      command`).join('\n')}
Flags:
  -h, --help   help
`;
const leaf = (command: string, flags: string) => `Usage:
  lark-cli ${command} [flags]
Flags:
${flags}
  -h, --help   help
`;
export const LARK_TOOL_HELP: Record<string, string> = {
  '': root,
  docs: group('docs', ['+fetch']),
  sheets: group('sheets', ['+cells-replace']),
  im: group('im', ['+send']),
  event: group('event', ['list', 'schema', 'consume']),
  auth: group('auth', ['check', 'login', 'logout', 'scopes', 'status']),
  profile: group('profile', ['use']),
  config: group('config', ['init']),
  skills: group('skills', ['list', 'read']),
  'docs +fetch': leaf('docs +fetch', `      --as string      identity
      --doc string     document
      --scope string   scope
      --keyword string   keyword
      --dry-run        preview
  -q, --jq string      query`),
  'sheets +cells-replace': leaf('sheets +cells-replace', `      --as string       identity
      --replacement string   replacement
      --description string   description
      --dry-run         preview`),
  'im +send': leaf('im +send', `      --as string      identity
      --text string    text
      --dry-run        preview`),
  'event list': leaf('event list', '      --json   JSON'),
  'event schema': leaf('event schema', '      --json   JSON'),
  'event consume': leaf('event consume', '      --as string   identity\n      --dry-run   preview'),
  doctor: leaf('doctor', '      --offline   local checks'),
  'auth status': leaf('auth status', '      --json   JSON'),
  'auth scopes': leaf('auth scopes', '      --format string   format\n      --json   JSON'),
  'auth check': leaf('auth check', '      --scope string   scope\n      --json   JSON'),
  'auth logout': leaf('auth logout', ''),
  'auth login': leaf('auth login', '      --scope string   scope'),
  'profile use': leaf('profile use', ''),
  'config init': leaf('config init', ''),
  update: leaf('update', ''),
  schema: leaf('schema', ''),
  'skills list': leaf('skills list', ''),
  'skills read': leaf('skills read', ''),
};
export function readLarkToolHelp(command: readonly string[]): string {
  const text = LARK_TOOL_HELP[command.join(' ')];
  if (!text) throw new Error(`No fake command metadata: ${command.join(' ')}`);
  return text;
}

/** Node fixture to use from a cwd with no repository dependencies. */
export function fakeLarkHelpScript(): string {
  return `const help = ${JSON.stringify(LARK_TOOL_HELP)};
if (process.argv.includes('--help')) {
  process.stdout.write(help[process.argv.slice(2).filter(a=>a!=='--help').join(' ')] || help['']);
  process.exit(0);
}
`;
}
