import { describe, it, expect, vi, afterEach } from 'vitest';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { rmSync, writeFileSync } from 'node:fs';

vi.mock('../src/adapters/cli/registry.js', async (orig) => {
  const actual = await orig<typeof import('../src/adapters/cli/registry.js')>();
  return { ...actual, resolveCommand: (bin: string) => bin };
});

import { createClaudeCodeAdapter } from '../src/adapters/cli/claude-code.js';

const BASE = { sessionId: 's1', resume: false } as const;
const STATE_PATH = () => join(homedir(), '.claude.json');

function writeStateFile(servers: Record<string, unknown>): void {
  writeFileSync(STATE_PATH(), JSON.stringify({ mcpServers: servers }), 'utf8');
}

afterEach(() => {
  rmSync(STATE_PATH(), { force: true });
});

function mcpConfigOf(args: string[]): Record<string, unknown> {
  const i = args.indexOf('--mcp-config');
  expect(i).toBeGreaterThan(-1);
  return JSON.parse(args[i + 1]);
}

describe('claude-code buildArgs MCP isolation', () => {
  it('emits nothing extra when isolation is unset', () => {
    const args = createClaudeCodeAdapter('/usr/bin/claude').buildArgs({ ...BASE });
    expect(args).not.toContain('--strict-mcp-config');
    expect(args).not.toContain('--mcp-config');
    expect(args).not.toContain('--setting-sources');
  });

  it('keeps defaults byte-identical when isolation is off or empty', () => {
    const plain = createClaudeCodeAdapter('/usr/bin/claude').buildArgs({ ...BASE });
    const off = createClaudeCodeAdapter('/usr/bin/claude')
      .buildArgs({ ...BASE, claudeCodeIsolation: { strictMcpConfig: false } });
    const empty = createClaudeCodeAdapter('/usr/bin/claude')
      .buildArgs({ ...BASE, claudeCodeIsolation: {} });
    expect(off).toEqual(plain);
    expect(empty).toEqual(plain);
  });

  it('emits strict flags with only the botmux server when no allowlist is given', () => {
    const args = createClaudeCodeAdapter('/usr/bin/claude')
      .buildArgs({ ...BASE, claudeCodeIsolation: { strictMcpConfig: true } });
    expect(args).toContain('--strict-mcp-config');
    const parsed = mcpConfigOf(args);
    const servers = parsed.mcpServers as Record<string, unknown>;
    expect(Object.keys(servers)).toEqual(['botmux']);
    expect(servers.botmux).toMatchObject({ type: 'stdio', args: ['mcp', 'serve'] });
  });

  it('keeps an allowed server from the Claude config and always keeps botmux', () => {
    const allowed = { type: 'stdio', command: '/usr/bin/allowed', args: [] };
    writeStateFile({ allowed, other: { type: 'stdio', command: '/usr/bin/other', args: [] } });
    const args = createClaudeCodeAdapter('/usr/bin/claude')
      .buildArgs({ ...BASE, claudeCodeIsolation: { strictMcpConfig: true, allowedMcpServers: ['allowed'] } });
    const servers = mcpConfigOf(args).mcpServers as Record<string, unknown>;
    expect(Object.keys(servers).sort()).toEqual(['allowed', 'botmux']);
    expect(servers.allowed).toEqual(allowed);
    expect(servers.other).toBeUndefined();
  });

  it('prefers the installed botmux entry over a synthesized one', () => {
    const installed = { type: 'stdio', command: '/opt/botmux', args: ['mcp', 'serve'] };
    writeStateFile({ botmux: installed });
    const args = createClaudeCodeAdapter('/usr/bin/claude')
      .buildArgs({ ...BASE, claudeCodeIsolation: { strictMcpConfig: true } });
    const servers = mcpConfigOf(args).mcpServers as Record<string, unknown>;
    expect(servers.botmux).toEqual(installed);
  });

  it('fails closed when an allowed server has no definition', () => {
    writeStateFile({ botmux: { type: 'stdio', command: '/opt/botmux', args: [] } });
    expect(() => createClaudeCodeAdapter('/usr/bin/claude')
      .buildArgs({ ...BASE, claudeCodeIsolation: { strictMcpConfig: true, allowedMcpServers: ['ghost'] } }))
      .toThrow(/ghost/);
  });

  it('fails closed on a malformed Claude config file', () => {
    writeFileSync(STATE_PATH(), '{not json', 'utf8');
    expect(() => createClaudeCodeAdapter('/usr/bin/claude')
      .buildArgs({ ...BASE, claudeCodeIsolation: { strictMcpConfig: true } }))
      .toThrow();
  });

  it('keeps the process level settings and hooks untouched when strict', () => {
    const args = createClaudeCodeAdapter('/usr/bin/claude')
      .buildArgs({ ...BASE, claudeCodeIsolation: { strictMcpConfig: true } });
    const plain = createClaudeCodeAdapter('/usr/bin/claude').buildArgs({ ...BASE });
    const settings = (a: string[]) => a[a.indexOf('--settings') + 1];
    expect(settings(args)).toBe(settings(plain));
    expect(args).toContain('--append-system-prompt');
  });
});

describe('claudeCode isolation config survives bots.json load', () => {
  it('parses the nested block and drops an invalid one', async () => {
    const { parseBotConfigsFromText } = await import('../src/bot-registry.js');
    const [bot] = parseBotConfigsFromText(JSON.stringify([{
      larkAppId: 'cli_mcp_probe',
      larkAppSecret: 'secret',
      cliId: 'claude-code',
      allowedUsers: ['owner@example.com'],
      claudeCode: { isolation: { strictMcpConfig: true, allowedMcpServers: ['allowed'] } },
    }]));
    expect(bot?.claudeCode?.isolation).toEqual({ strictMcpConfig: true, allowedMcpServers: ['allowed'] });

    const [bad] = parseBotConfigsFromText(JSON.stringify([{
      larkAppId: 'cli_mcp_bad',
      larkAppSecret: 'secret',
      cliId: 'claude-code',
      allowedUsers: ['owner@example.com'],
      claudeCode: { isolation: { strictMcpConfig: 'yes' } },
    }]));
    expect(bad?.claudeCode).toBeUndefined();
  });
});
