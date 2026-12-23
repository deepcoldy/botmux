/**
 * Claude Code MCP isolation: the per-bot opt-in block in bots.json
 * (`claudeCode.isolation`). Only the MCP slice of the host-isolation
 * proposal: strict MCP config plus an allowlist of server names.
 * Everything is off by default; an unset block changes nothing.
 *
 * `allowedMcpServers` names servers already defined in the CLI's own
 * config file. The adapter copies their definitions from that file and
 * always adds the botmux gateway server, so strict mode cannot drop it.
 * A named server with no definition fails at spawn time instead of
 * launching with a silently smaller allowlist.
 */

export interface ClaudeCodeMcpIsolationConfig {
  strictMcpConfig?: boolean;
  allowedMcpServers?: string[];
}

export interface ClaudeCodeBotConfig {
  isolation?: ClaudeCodeMcpIsolationConfig;
}

const ISOLATION_KEYS = new Set(['strictMcpConfig', 'allowedMcpServers']);
const CLAUDE_CODE_KEYS = new Set(['isolation']);

/**
 * Strict normalizer for writes and bots.json load: unknown keys and
 * wrong types throw so a typo never silently turns into the default.
 * `undefined`/`null` clears the layer.
 */
export function normalizeClaudeCodeMcpIsolationConfig(value: unknown): ClaudeCodeMcpIsolationConfig | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'object' || Array.isArray(value)) throw new Error('claudeCode.isolation must be an object');
  const input = value as Record<string, unknown>;
  const unknown = Object.keys(input).find((key) => !ISOLATION_KEYS.has(key));
  if (unknown) throw new Error(`Unknown claudeCode.isolation field: ${unknown}`);
  const out: ClaudeCodeMcpIsolationConfig = {};
  if (input.strictMcpConfig !== undefined && input.strictMcpConfig !== null) {
    if (typeof input.strictMcpConfig !== 'boolean') throw new Error('claudeCode.isolation.strictMcpConfig must be boolean');
    out.strictMcpConfig = input.strictMcpConfig;
  }
  if (input.allowedMcpServers !== undefined && input.allowedMcpServers !== null) {
    if (!Array.isArray(input.allowedMcpServers)) throw new Error('claudeCode.isolation.allowedMcpServers must be an array of server names');
    const names: string[] = [];
    for (const name of input.allowedMcpServers) {
      if (typeof name !== 'string' || !name.trim()) throw new Error('claudeCode.isolation.allowedMcpServers must be an array of server names');
      if (!names.includes(name.trim())) names.push(name.trim());
    }
    if (names.length > 0) out.allowedMcpServers = names;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

export function normalizeClaudeCodeBotConfig(value: unknown): ClaudeCodeBotConfig | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'object' || Array.isArray(value)) throw new Error('claudeCode must be an object');
  const input = value as Record<string, unknown>;
  const unknown = Object.keys(input).find((key) => !CLAUDE_CODE_KEYS.has(key));
  if (unknown) throw new Error(`Unknown claudeCode field: ${unknown}`);
  const isolation = normalizeClaudeCodeMcpIsolationConfig(input.isolation);
  return isolation ? { isolation } : undefined;
}
