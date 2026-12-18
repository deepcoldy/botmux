import { describe, expect, it } from 'vitest';
import { createClaudeCodeAdapter } from '../src/adapters/cli/claude-code.js';
import { createCodexAdapter } from '../src/adapters/cli/codex.js';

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

  it('uses Codex read-only sandbox, disables shell tools and replaces other MCP servers', () => {
    const args = createCodexAdapter('/usr/bin/codex').buildArgs({ ...BASE, substituteReadOnly: true });
    expect(flag(args, '--sandbox')).toBe('read-only');
    expect(args).not.toContain('--dangerously-bypass-approvals-and-sandbox');
    expect(args).toEqual(expect.arrayContaining([
      'features.shell_tool=false',
      'features.unified_exec=false',
      'mcp_servers={}',
    ]));
    // codex 0.177 rejects `tools.shell`/`tools.unified_exec` as -c overrides and
    // fatals at launch; the feature gates are the supported switch.
    expect(args).not.toContain('tools.shell=false');
    expect(args).not.toContain('tools.unified_exec=false');
    expect(args.some(value => value.startsWith('mcp_servers.botmux.command='))).toBe(true);
  });

  it('keeps Codex defaults unchanged and refuses an unenforceable RPC viewer', () => {
    const adapter = createCodexAdapter('/usr/bin/codex');
    expect(adapter.buildArgs({ ...BASE, substituteReadOnly: false })).toEqual(adapter.buildArgs({ ...BASE }));
    expect(() => adapter.buildArgs({
      ...BASE,
      substituteReadOnly: true,
      remoteWsUrl: 'ws://127.0.0.1:9',
      remoteThreadId: 'thread-1',
    })).toThrow('cannot enforce the tool policy');
  });
});
