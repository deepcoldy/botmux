import { describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createClaudeCodeAdapter } from '../src/adapters/cli/claude-code.js';

const BASE = { sessionId: 'substitute-read-only', resume: false, workingDir: '/tmp' } as const;

function flag(args: string[], name: string): string | undefined {
  const index = args.indexOf(name);
  return index < 0 ? undefined : args[index + 1];
}

describe('substitute read-only CLI enforcement', () => {
  it('leaves Claude Code argv unchanged unless explicitly enabled', () => {
    const adapter = createClaudeCodeAdapter('/usr/bin/claude');
    expect(adapter.buildArgs({ ...BASE, substituteReadOnly: false })).toEqual(adapter.buildArgs({ ...BASE }));
  });

  it('hard-denies writes/shell and restricts Claude Code to the Botmux MCP snapshot', () => {
    const args = createClaudeCodeAdapter('/usr/bin/claude').buildArgs({ ...BASE, substituteReadOnly: true });
    const denied = flag(args, '--disallowed-tools')?.split(',') ?? [];
    expect(denied).toEqual(expect.arrayContaining(['Bash', 'Edit', 'Write', 'MultiEdit', 'NotebookEdit']));
    expect(denied).not.toEqual(expect.arrayContaining(['Read', 'Grep', 'Glob', 'WebSearch', 'WebFetch']));
    expect(args).toContain('--strict-mcp-config');
    const config = JSON.parse(flag(args, '--mcp-config')!);
    expect(Object.keys(config.mcpServers)).toEqual(['botmux']);
  });

  it('reads strict MCP gateway config from the redirected Claude home', () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-substitute-mcp-home-'));
    try {
      const statePath = join(dir, '.claude.json');
      writeFileSync(statePath, JSON.stringify({ mcpServers: { botmux: { command: 'fixture-gateway', args: [] } } }));
      const args = createClaudeCodeAdapter('/usr/bin/claude').buildArgs({
        ...BASE, substituteReadOnly: true, claudeStateJsonPath: statePath,
      });
      const config = JSON.parse(flag(args, '--mcp-config')!);
      expect(config.mcpServers.botmux.command).toBe('fixture-gateway');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('uses process-only audited hooks with no inherited setting sources or argv secrets', () => {
    const args = createClaudeCodeAdapter('/usr/bin/claude').buildArgs({
      ...BASE,
      substituteReadOnly: true,
      settingsEnv: { ANTHROPIC_AUTH_TOKEN: 'fixture-secret' },
    });
    expect(flag(args, '--setting-sources')).toBe('');
    const settings = JSON.parse(flag(args, '--settings')!);
    expect(Object.keys(settings.hooks).sort()).toEqual([
      'PermissionRequest', 'PreCompact', 'PreToolUse', 'SessionStart', 'StopFailure', 'UserPromptSubmit',
    ]);
    expect(settings).not.toHaveProperty('env');
    expect(args.join('\n')).not.toContain('fixture-secret');
  });
});
