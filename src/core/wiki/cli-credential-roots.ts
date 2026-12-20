/**
 * Environment keys that can relocate a CLI's credential-bearing data root.
 * Keep spawnEnv and per-bot env in the same deny input as the worker's inherited
 * environment; otherwise a wiki root can re-open a custom profile for another CLI.
 */
export const COMPILED_WIKI_CLI_CREDENTIAL_ENV_KEYS = [
  'ATOMCODE_HOME',
  'QODER_CONFIG_DIR',
  'CLAUDE_CONFIG_DIR',
  'CODEX_HOME',
  'GEMINI_CONFIG_DIR',
  'ANTIGRAVITY_HOME',
  'RELAY_CONFIG_DIR',
] as const;

export interface CompiledWikiCliCredentialSource {
  readonly cliConfigDir?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly claudeDataDir?: string;
  readonly authPaths?: readonly string[];
  readonly spawnEnv?: Readonly<Record<string, string | undefined>>;
}

/** Collect raw (possibly `~/`-prefixed) credential roots without doing filesystem IO. */
export function collectCompiledWikiCliCredentialRoots(
  source: CompiledWikiCliCredentialSource,
): string[] {
  const roots = new Set<string>();
  const add = (raw: string | undefined): void => {
    const trimmed = typeof raw === 'string' ? raw.trim() : '';
    if (trimmed) roots.add(trimmed);
  };
  add(source.cliConfigDir);
  add(source.claudeDataDir);
  for (const path of source.authPaths ?? []) add(path);
  for (const key of COMPILED_WIKI_CLI_CREDENTIAL_ENV_KEYS) {
    add(source.env?.[key]);
    add(source.spawnEnv?.[key]);
  }
  return [...roots];
}
