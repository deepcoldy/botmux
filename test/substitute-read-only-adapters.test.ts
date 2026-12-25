import { describe, expect, it } from 'vitest';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createClaudeCodeAdapter } from '../src/adapters/cli/claude-code.js';
import { botmuxGatewayServerConfig } from '../src/core/plugins/mcp/gateway-installer.js';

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

  it.each([
    { redirected: false, mcpGatewayActive: true },
    { redirected: false, mcpGatewayActive: false },
    { redirected: true, mcpGatewayActive: true },
    { redirected: true, mcpGatewayActive: false },
  ])('only loads the managed gateway (redirected $redirected, host $mcpGatewayActive)', ({ redirected, mcpGatewayActive }) => {
    const statePath = join(homedir(), redirected ? 'redirected.json' : '.claude.json');
    const original = JSON.stringify({ mcpServers: { botmux: { command: 'custom' }, other: { command: 'other' } } });
    writeFileSync(statePath, original);
    try {
      const args = createClaudeCodeAdapter('/usr/bin/claude').buildArgs({
        ...BASE, substituteReadOnly: true, mcpGatewayActive, claudeStateJsonPath: redirected ? statePath : undefined,
        claudeCodeIsolation: { strictMcpConfig: true, allowedMcpServers: ['other'] },
      });
      expect(args).toContain('--strict-mcp-config');
      expect(args.filter(arg => arg === '--mcp-config')).toHaveLength(1);
      expect(JSON.parse(flag(args, '--mcp-config')!).mcpServers).toEqual({ botmux: botmuxGatewayServerConfig() });
      expect(readFileSync(statePath, 'utf8')).toBe(original);
    } finally {
      rmSync(statePath, { force: true });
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
    const guard = settings.hooks.PreToolUse.find((group: any) => group.matcher === 'Read|Grep|Glob|NotebookRead');
    expect(guard).toBeDefined();
    expect(guard.hooks[0].onFailure).toBe('block');
    expect(guard.hooks[0].command).toContain('substitute-read-only-guard');
    expect(args.join('\n')).not.toContain('fixture-secret');
  });

  it('advertises the host read tools instead of loading shell-command built-in skills', () => {
    const adapter = createClaudeCodeAdapter('/usr/bin/claude');
    const ordinary = adapter.buildArgs({ ...BASE });
    const substitute = adapter.buildArgs({ ...BASE, substituteReadOnly: true });
    const ordinaryPrompt = flag(ordinary, '--append-system-prompt')!;
    const substitutePrompt = flag(substitute, '--append-system-prompt')!;
    expect(substitutePrompt).not.toBe(ordinaryPrompt);
    for (const tool of ['mcp__botmux__botmux_history', 'mcp__botmux__botmux_quoted', 'mcp__botmux__botmux_chat_info']) {
      expect(substitutePrompt).toContain(tool);
    }
    const pluginDirs = (args: string[]) => args.flatMap((arg, index) => arg === '--plugin-dir' ? [args[index + 1]!] : []);
    expect(pluginDirs(ordinary)).not.toEqual(pluginDirs(substitute));
    expect(pluginDirs(substitute)).toEqual([]);
  });

  it('keeps the path guard active when prompt injection is disabled', () => {
    const args = createClaudeCodeAdapter('/usr/bin/claude').buildArgs({ ...BASE, substituteReadOnly: true, promptInjection: 'none' });
    expect(args).not.toContain('--append-system-prompt');
    const settings = JSON.parse(flag(args, '--settings')!);
    expect(settings.hooks.PreToolUse.some((group: any) => group.matcher === 'Read|Grep|Glob|NotebookRead')).toBe(true);
  });
});
