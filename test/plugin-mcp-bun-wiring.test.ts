import { afterEach, describe, expect, it, vi } from 'vitest';
import { PluginMcpGateway } from '../src/core/plugins/mcp/gateway.js';

// Capture the exact spawn parameters the gateway hands to the stdio transport.
// The transport itself is replaced so no real child is spawned; start() rejects
// fast so connectDownstream settles after constructing the transport.
const captured = vi.hoisted(() => [] as Array<{ command: string; args: string[]; env: Record<string, string> }>);

vi.mock('@modelcontextprotocol/sdk/client/stdio.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@modelcontextprotocol/sdk/client/stdio.js')>();
  class CapturingStdioTransport {
    constructor(public options: { command: string; args: string[]; env: Record<string, string> }) {
      captured.push(options);
    }
    async start(): Promise<void> {
      throw new Error('captured-transport-stop');
    }
    async close(): Promise<void> {}
  }
  return { ...actual, StdioClientTransport: CapturingStdioTransport };
});

// Force the JIT standalone branch of the host detector. Mocking the module (rather
// than stubbing the Bun global) stays portable across the Node/vitest and Bun
// runners, where the Bun global is non-configurable.
vi.mock('../src/core/self-spawn.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/core/self-spawn.js')>();
  return { ...actual, isStandaloneBinary: () => true, isAotBinary: () => false };
});

describe('plugin MCP Bun host spawn wiring', () => {
  afterEach(() => {
    captured.length = 0;
  });

  it('passes the standalone Bun bootstrap env and preload through to the spawned child', async () => {
    const gateway = new PluginMcpGateway([]);
    const script = '/plugin/mcp/server.js';
    const descriptor = {
      key: 'bun-wire',
      pluginId: 'bun-wire',
      pluginDir: '/plugin',
      server: {
        name: 'bun-wire',
        transport: 'stdio' as const,
        command: ['bun', script],
        env: {},
      },
    } as any;

    // connectDownstream swallows a failed handshake into null; the transport
    // constructor still ran with the resolved spawn parameters.
    await expect(
      (gateway as any).connectDownstream(descriptor, {}),
    ).resolves.toBeNull();

    expect(captured).toHaveLength(1);
    const params = captured[0]!;
    expect(params.command).toBe(process.execPath);
    expect(params.args[0]).toBe('--preload');
    expect(params.args).toContain(script);
    // The bootstrap switch must reach the child so the standalone executable
    // enters Bun CLI mode; the preload strips it again before plugin code runs.
    expect(params.env.BUN_BE_BUN).toBe('1');
  });
});
