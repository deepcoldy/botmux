import { describe, it, expect, vi, afterEach } from 'vitest';
import { partialOriginalModule } from './helpers/partial-original-module.js';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';

vi.mock('../src/adapters/cli/registry.js', function () {
  type Registry = typeof import('../src/adapters/cli/registry.js');
  return partialOriginalModule(
    arguments[0],
    () => require('../src/adapters/cli/registry.js') as Registry,
    { resolveCommand: (bin: string) => bin },
  );
});

import { createClaudeCodeAdapter } from '../src/adapters/cli/claude-code.js';
import { botmuxGatewayServerConfig } from '../src/core/plugins/mcp/gateway-installer.js';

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
  const active = { mcpGatewayActive: true };
  it.each([
    { resume: false, forkSession: false },
    { resume: true, forkSession: false },
    { resume: true, forkSession: true },
  ])('injects only the live gateway before another flag ($resume, $forkSession)', launch => {
    writeStateFile({ user: { command: 'user' } });
    const adapter = createClaudeCodeAdapter('/usr/bin/claude');
    const args = adapter.buildArgs({ ...BASE, ...launch, ...active, promptInjection: 'none' });
    expect(args).not.toContain('--strict-mcp-config');
    expect(args.filter(arg => arg === '--mcp-config')).toHaveLength(1);
    expect(args[args.indexOf('--mcp-config') + 2]).toBe('--disallowed-tools');
    const servers = mcpConfigOf(args).mcpServers as Record<string, unknown>;
    expect(Object.keys(servers)).toEqual(['botmux']);
    expect(servers.botmux).toMatchObject({
      type: 'stdio', args: ['mcp', 'serve'],
      env: {
        BOTMUX_MCP_GATEWAY: '1',
        BOTMUX_SESSION_ID: '${BOTMUX_SESSION_ID:-}',
        SESSION_DATA_DIR: '${SESSION_DATA_DIR:-}',
        BOTMUX_MCP_GATEWAY_SOCKET: '${BOTMUX_MCP_GATEWAY_SOCKET:-}',
        BOTMUX_MCP_GATEWAY_REQUIRED: '${BOTMUX_MCP_GATEWAY_REQUIRED:-}',
      },
    });
  });

  it('omits the gateway when the worker has no host', () => {
    const inactive = { ...BASE, mcpGatewayActive: false };
    expect(createClaudeCodeAdapter().buildArgs(inactive)).not.toContain('--mcp-config');
  });

  it.each([true, false])('keeps a single strict config with a live gateway (read-only %s)', substituteReadOnly => {
    const args = createClaudeCodeAdapter().buildArgs({
      ...BASE, ...active, substituteReadOnly, promptInjection: 'none',
      claudeCodeIsolation: { strictMcpConfig: !substituteReadOnly },
    });
    expect(args).toContain('--strict-mcp-config');
    expect(args.filter(arg => arg === '--mcp-config')).toHaveLength(1);
    expect(args[args.indexOf('--mcp-config') + 2]).toBe('--disallowed-tools');
    expect(mcpConfigOf(args).mcpServers).toMatchObject({ botmux: { args: ['mcp', 'serve'] } });
  });

  it('emits nothing extra when isolation and host status are unset', () => {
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

  it.each([false, true])('reserves botmux but reads other allowed servers from state (redirected %s)', redirected => {
    const statePath = redirected ? join(homedir(), 'redirected.json') : STATE_PATH();
    const allowed = { command: 'profile-tool' };
    const original = JSON.stringify({ mcpServers: { botmux: { command: 'custom' }, allowed } });
    writeFileSync(statePath, original);
    try {
      const args = createClaudeCodeAdapter('/usr/bin/claude').buildArgs({
        ...BASE, ...active, claudeStateJsonPath: redirected ? statePath : undefined,
        claudeCodeIsolation: { strictMcpConfig: true, allowedMcpServers: ['botmux', 'allowed'] },
      });
      expect(mcpConfigOf(args).mcpServers).toEqual({ botmux: botmuxGatewayServerConfig(), allowed });
      expect(readFileSync(statePath, 'utf8')).toBe(original);
    } finally {
      rmSync(statePath, { force: true });
    }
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

  it('keeps a server named __proto__ as an own key instead of swallowing it', () => {
    // Raw JSON is required: an object literal `{ __proto__: ... }` sets the
    // prototype instead of creating an own key; JSON.parse defines it own.
    writeFileSync(
      STATE_PATH(),
      '{"mcpServers":{"__proto__":{"type":"stdio","command":"/usr/bin/weird","args":[]}}}',
      'utf8',
    );
    const args = createClaudeCodeAdapter('/usr/bin/claude')
      .buildArgs({ ...BASE, claudeCodeIsolation: { strictMcpConfig: true, allowedMcpServers: ['__proto__'] } });
    const servers = mcpConfigOf(args).mcpServers as Record<string, unknown>;
    expect(Object.prototype.hasOwnProperty.call(servers, '__proto__')).toBe(true);
    expect(servers['__proto__']).toMatchObject({ command: '/usr/bin/weird' });
  });

  it('fails closed when __proto__ is only inherited, not defined', () => {
    // Empty mcpServers: installed["__proto__"] resolves to Object.prototype.
    writeStateFile({});
    expect(() => createClaudeCodeAdapter('/usr/bin/claude')
      .buildArgs({ ...BASE, claudeCodeIsolation: { strictMcpConfig: true, allowedMcpServers: ['__proto__'] } }))
      .toThrow(/__proto__/);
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

describe('claudeCode isolation normalizer strictness', () => {
  it('rejects unknown keys and wrong types instead of silently defaulting', async () => {
    const { normalizeClaudeCodeBotConfig, normalizeClaudeCodeMcpIsolationConfig } = await import(
      '../src/services/claude-mcp-isolation-policy.js'
    );
    expect(() => normalizeClaudeCodeMcpIsolationConfig({ unknown: true })).toThrow(/Unknown claudeCode\.isolation field/);
    expect(() => normalizeClaudeCodeMcpIsolationConfig({ allowedMcpServers: 'allowed' })).toThrow(/must be an array/);
    expect(() => normalizeClaudeCodeMcpIsolationConfig({ allowedMcpServers: ['ok', '  '] })).toThrow(/array of server names/);
    expect(() => normalizeClaudeCodeMcpIsolationConfig({ allowedMcpServers: [42] })).toThrow(/array of server names/);
    expect(() => normalizeClaudeCodeBotConfig({ unknownTop: 1 })).toThrow(/Unknown claudeCode field/);
    expect(() => normalizeClaudeCodeBotConfig('nope')).toThrow(/must be an object/);
  });

  it('clears on nullish input and trims/deduplicates names', async () => {
    const { normalizeClaudeCodeBotConfig, normalizeClaudeCodeMcpIsolationConfig } = await import(
      '../src/services/claude-mcp-isolation-policy.js'
    );
    expect(normalizeClaudeCodeMcpIsolationConfig(undefined)).toBeUndefined();
    expect(normalizeClaudeCodeMcpIsolationConfig(null)).toBeUndefined();
    expect(normalizeClaudeCodeBotConfig(null)).toBeUndefined();
    expect(normalizeClaudeCodeBotConfig({ isolation: { strictMcpConfig: false } })).toEqual({
      isolation: { strictMcpConfig: false },
    });
    expect(normalizeClaudeCodeMcpIsolationConfig({ allowedMcpServers: [' a ', 'a', 'b'] })).toEqual({
      allowedMcpServers: ['a', 'b'],
    });
    // A block that normalizes to nothing is removed at the bot layer.
    expect(normalizeClaudeCodeBotConfig({ isolation: {} })).toBeUndefined();
  });
});

describe('claudeCode isolation write-path validation mirror', () => {
  it('rejects a malformed block through validateBotConfigEntries', async () => {
    const { validateBotConfigEntries } = await import('../src/setup/bots-config-validation.js');
    const base = { larkAppId: 'cli_mcp_validate', larkAppSecret: 'secret' };
    const bad = validateBotConfigEntries([{ ...base, claudeCode: { isolation: { strictMcpConfig: 'yes' } } }]);
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(bad.message).toMatch(/claudeCode/);
    const unknown = validateBotConfigEntries([{ ...base, claudeCode: { isolation: { typo: true } } }]);
    expect(unknown.ok).toBe(false);
    const good = validateBotConfigEntries([{
      ...base,
      claudeCode: { isolation: { strictMcpConfig: true, allowedMcpServers: ['srv'] } },
    }]);
    expect(good.ok).toBe(true);
  });
});
