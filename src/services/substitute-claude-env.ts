import { existsSync, readFileSync } from 'node:fs';

/** Load provider env for a process-only substitute launch. The CLI ignores all
 * user/project/local setting sources, so the existing child env (not argv) is
 * the only provider channel. Per-bot values retain their usual precedence. */
export function readSubstituteClaudeProviderEnv(opts: {
  settingsPath: string;
  botEnv: Record<string, string>;
  exclude?: readonly string[];
}): Record<string, string> {
  let sourceEnv: Record<string, string> = {};
  if (existsSync(opts.settingsPath)) {
    let parsed: unknown;
    try { parsed = JSON.parse(readFileSync(opts.settingsPath, 'utf8')); }
    catch { throw new Error('substitute_claude_env_unavailable'); }
    const raw = parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>).env
      : undefined;
    if (raw === undefined) {
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error('substitute_claude_env_unavailable');
      }
    } else if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new Error('substitute_claude_env_unavailable');
    }
    sourceEnv = { ...(raw ?? {}) } as Record<string, string>;
  }
  for (const key of opts.exclude ?? []) delete sourceEnv[key];
  return { ...sourceEnv, ...opts.botEnv };
}
