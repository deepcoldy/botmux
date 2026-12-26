/** Real bytedcli argv beneath a supervisor entry prefix. */
export function bytedcliSpawnArgs(args: readonly string[]): string[] {
  const executableIndex = args.indexOf('bytedcli');
  return executableIndex >= 0 ? args.slice(executableIndex + 1) : [...args];
}
