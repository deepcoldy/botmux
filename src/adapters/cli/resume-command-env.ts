const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/** Apply adapter-allowlisted, non-secret environment changes AFTER the resume
 * command's executable/wrapper decoration. Removals go through `env -u` so an
 * ambient value cannot leak through merely by omitting an assignment, without
 * breaking a preceding `cd &&` gate. Explicit `env` values take precedence over a same-named removal. */
export function withResumeCommandEnv(
  command: string,
  env: Readonly<Record<string, string>> | undefined,
  envUnset?: readonly string[],
): string {
  const entries = Object.entries(env ?? {});
  const removals = [...new Set(envUnset ?? [])].filter(name => !(name in (env ?? {})));
  for (const name of removals) {
    if (!ENV_NAME.test(name)) throw new Error(`Invalid resume environment variable name: ${name}`);
  }
  const assignments = entries.map(([name, value]) => {
    if (!ENV_NAME.test(name)) throw new Error(`Invalid resume environment variable name: ${name}`);
    return `${name}=${shellQuote(value)}`;
  });
  if (removals.length) {
    const args = [...removals.flatMap(name => ['-u', name]), ...assignments].join(' ');
    // `exec` is a shell builtin and cannot itself be passed to env. Keep it in
    // the shell position so a preceding `cd &&` still gates the whole launch.
    return command.startsWith('exec ')
      ? `exec env ${args} ${command.slice(5)}`
      : `env ${args} ${command}`;
  }
  if (!entries.length) return command;
  return `${assignments.join(' ')} ${command}`;
}
