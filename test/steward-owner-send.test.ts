import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { BotConfig } from '../src/bot-registry.js';
import { composeStewardGuide, renderStewardHintBlock } from '../src/core/decision-board/model.js';
import { appendOwnerSendSignature, splitOwnerSendSignature } from '../src/core/owner-send-signature.js';
import { installLocalPlugin } from '../src/core/plugins/install.js';
import { PluginMcpGateway } from '../src/core/plugins/mcp/gateway.js';
import { resolveEnabledLarkOwnerSendMcpPluginIds, resolveOwnerSendSignature, resolveStrictLarkOwnerSendTarget, createLiveOwnerSendSignatureProvider } from '../src/core/plugins/owner-send.js';
import { pluginRegistryPath } from '../src/core/plugins/paths.js';
import { readPluginRegistry, upsertInstalledPlugin } from '../src/services/plugin-registry-store.js';

type TestBot = Pick<BotConfig, 'plugins' | 'steward'>;
type TestGlobal = Parameters<typeof resolveOwnerSendSignature>[1];

let home: string;
let fixture: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'botmux-owner-send-'));
  fixture = resolve('test/fixtures/plugin-mcp-owner-send-server.mjs');
  vi.stubEnv('HOME', home);
  vi.stubEnv('USERPROFILE', home);
  vi.stubEnv('SESSION_DATA_DIR', join(home, '.botmux', 'data'));
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

function installBridge(pluginId: string, options: { bridge?: boolean; platforms?: string[]; capabilities?: Array<'status' | 'send' | 'react'> } = {}): void {
  const source = join(home, `${pluginId}-src`);
  mkdirSync(join(source, 'dist', 'mcp'), { recursive: true });
  writeFileSync(join(source, 'package.json'), JSON.stringify({
    name: `@botmux-ai/plugin-${pluginId}`,
    version: '0.1.0',
    type: 'module',
    keywords: ['botmux-plugin'],
    botmux: { schemaVersion: 1, id: pluginId },
  }));
  writeFileSync(join(source, 'dist', 'mcp', 'index.json'), JSON.stringify({
    transport: 'stdio',
    command: [process.execPath, fixture, pluginId],
  }));
  installLocalPlugin(source);
  if (options.bridge === false) return;
  const record = readPluginRegistry().plugins[pluginId];
  if (!record) throw new Error(`missing installed fixture ${pluginId}`);
  upsertInstalledPlugin({
    ...record,
    contributions: {
      ...record.contributions,
      imUserBridge: {
        schemaVersion: 1,
        platforms: options.platforms ?? ['lark'],
        capabilities: options.capabilities ?? ['status', 'send'],
        endpoints: { status: '/botmux/im-user-bridge/status', send: '/botmux/im-user-bridge/send' },
      },
    },
  });
}

async function connectGateway(
  pluginIds: string[],
  current: () => { bot: TestBot | undefined; global: TestGlobal },
): Promise<{ gateway: PluginMcpGateway; client: Client }> {
  const gateway = new PluginMcpGateway(pluginIds, process.env, {
    ownerSendSignature: pluginId => {
      const { bot, global } = current();
      return resolveOwnerSendSignature(bot, global, pluginId);
    },
  });
  const client = new Client({ name: 'owner-send-test', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([gateway.connect(serverTransport), client.connect(clientTransport)]);
  return { gateway, client };
}

function downstreamCall(result: unknown): { name: string; arguments: Record<string, unknown> } {
  const content = (result as { content: Array<{ type: string; text: string }> }).content;
  return JSON.parse(content[0]!.text) as { name: string; arguments: Record<string, unknown> };
}

describe('steward owner-send discovery and guide', () => {
  it('renders absent, open-lark and arbitrary imUserBridge plugins from live effective enablement', () => {
    const bot: TestBot = { plugins: ['open-lark'], steward: { enabled: true, ownerSendSignature: '-- Owner' } };
    const global: TestGlobal = {};
    const missing = resolveEnabledLarkOwnerSendMcpPluginIds(bot, global);
    expect(missing).toEqual([]);
    expect(composeStewardGuide(bot.steward, 'zh', undefined, { ownerSendMcpPluginIds: missing })).not.toContain('`open-lark`');

    installBridge('open-lark');
    const openLark = resolveEnabledLarkOwnerSendMcpPluginIds({ plugins: undefined }, { plugins: ['open-lark'] });
    expect(openLark).toEqual(['open-lark']);
    const openGuide = composeStewardGuide(bot.steward, 'zh', undefined, { ownerSendMcpPluginIds: openLark });
    expect(openGuide).toContain('`open-lark`');
    expect(openGuide).toContain('open_lark_send_message');
    expect(openGuide).toContain('与当前项目目录无关');

    installBridge('larkagentx');
    const custom = resolveEnabledLarkOwnerSendMcpPluginIds({ plugins: ['larkagentx'] }, {});
    expect(custom).toEqual(['larkagentx']);
    const customGuide = composeStewardGuide(bot.steward, 'en', undefined, { ownerSendMcpPluginIds: custom });
    expect(customGuide).toContain('`larkagentx`');
    expect(customGuide).toContain('regardless of the current project directory');
    expect(customGuide).toContain('do not repeat the signature yourself');

    // Installed but no longer enabled must immediately disappear from the next guide.
    expect(resolveEnabledLarkOwnerSendMcpPluginIds({ plugins: [] }, {})).toEqual([]);
    const hint = renderStewardHintBlock('oc_steward', bot.steward);
    expect(hint).toContain('botmux board guide');
    expect(hint).not.toContain('-- Owner');
    expect(hint).not.toContain('larkagentx');
  });

  it('requires a valid Lark send bridge; guide tolerates malformed declarations but send time fails closed', () => {
    // The bridge schema requires both status and send, so capabilities:['status']
    // is a malformed target declaration rather than a valid send-less bridge.
    installBridge('status-only', { capabilities: ['status'] });
    installBridge('other-platform', { platforms: ['dingtalk'] });
    installBridge('plain-mcp', { bridge: false });
    const enabled = ['status-only', 'other-platform', 'plain-mcp'];
    // Guide discovery stays tolerant: a bad declaration must not break the guide.
    expect(resolveEnabledLarkOwnerSendMcpPluginIds({ plugins: enabled }, {})).toEqual([]);
    const bot: TestBot = { plugins: enabled, steward: { enabled: true, ownerSendSignature: '-- Owner' } };
    // Valid declarations that are not a Lark-send owner bridge: no signature, no error.
    expect(resolveOwnerSendSignature(bot, {}, 'other-platform')).toBeUndefined();
    expect(resolveOwnerSendSignature(bot, {}, 'plain-mcp')).toBeUndefined();
    // The target plugin's OWN malformed declaration must propagate at send time.
    expect(() => resolveOwnerSendSignature(bot, {}, 'status-only')).toThrow();
  });

  it.each([null, false, 0, ''])('treats an explicit falsy imUserBridge=%p as present-invalid and throws', value => {
    const registry = {
      schemaVersion: 1,
      plugins: { 'open-lark': { id: 'open-lark', contributions: { mcp: {}, imUserBridge: value } } },
    } as any;
    expect(() => resolveStrictLarkOwnerSendTarget(registry, ['open-lark'], 'open-lark')).toThrow();
  });

  it('treats a missing imUserBridge key as absent (plain MCP lookalike) without throwing', () => {
    const registry = {
      schemaVersion: 1,
      plugins: { plain: { id: 'plain', contributions: { mcp: {} } } },
    } as any;
    expect(resolveStrictLarkOwnerSendTarget(registry, ['plain'], 'plain')).toBe(false);
  });

  it.each([null, false, 'broken'])('throws when the contributions block itself is %p', value => {
    const registry = {
      schemaVersion: 1,
      plugins: { 'open-lark': { id: 'open-lark', contributions: value } },
    } as any;
    expect(() => resolveStrictLarkOwnerSendTarget(registry, ['open-lark'], 'open-lark')).toThrow();
  });

  // Array is typeof 'object' too, so it needs an explicit Array.isArray guard;
  // kept out of it.each because Bun treats an array table row as an arg list.
  it('throws when the contributions block is an array', () => {
    const registry = {
      schemaVersion: 1,
      plugins: { 'open-lark': { id: 'open-lark', contributions: [] } },
    } as any;
    expect(() => resolveStrictLarkOwnerSendTarget(registry, ['open-lark'], 'open-lark')).toThrow();
  });

  it('throws when the plugin record itself is an array', () => {
    const registry = { schemaVersion: 1, plugins: { 'open-lark': [] } } as any;
    expect(() => resolveStrictLarkOwnerSendTarget(registry, ['open-lark'], 'open-lark')).toThrow();
  });
});

describe('live owner-send configuration failures', () => {
  it('preserves a previously unsigned session but fails closed after a valid signature was observed', () => {
    installBridge('open-lark');
    let bot: TestBot | undefined = { plugins: ['open-lark'], steward: { enabled: true } };
    let readError: Error | undefined;
    const provider = createLiveOwnerSendSignatureProvider({
      loadBot: () => {
        if (readError) throw readError;
        return bot;
      },
      loadGlobal: () => ({}),
    });
    expect(provider('open-lark')).toBeUndefined();

    bot = { plugins: ['open-lark'], steward: { enabled: true, ownerSendSignature: '-- Owner' } };
    expect(provider('open-lark')).toBe('-- Owner');
    readError = new Error('partial bots.json');
    expect(() => provider('open-lark')).toThrow('partial bots.json');

    readError = undefined;
    bot = { plugins: ['open-lark'], steward: { enabled: true } };
    expect(provider('open-lark')).toBeUndefined();
    readError = new Error('partial bots.json');
    expect(provider('open-lark')).toBeUndefined();
  });

  it('fails closed when the very first config read fails (cold-start unknown state)', () => {
    // A fresh worker has no last-valid decision: an unreadable bots.json must
    // not be conflated with a confirmed-empty signature.
    let calls = 0;
    const provider = createLiveOwnerSendSignatureProvider({
      loadBot: () => { calls++; throw new Error('bots.json parse boom'); },
      loadGlobal: () => ({}),
    });
    expect(() => provider('open-lark')).toThrow('bots.json parse boom');
    expect(calls).toBe(1);
  });
});

describe('owner-send signature transport', () => {
  it('canonicalizes once and is idempotent for unicode, multiline and trailing whitespace', () => {
    const signature = '-- Owner\n第二行';
    expect(appendOwnerSendSignature('正文  ', signature)).toBe('正文\n\n-- Owner\n第二行');
    const signed = appendOwnerSendSignature('正文', signature);
    expect(appendOwnerSendSignature(signed, signature)).toBe(signed);
    expect(appendOwnerSendSignature(`${signed}\n`, signature)).toBe(`${signed}\n`);
    expect(appendOwnerSendSignature('正文', '')).toBe('正文');
    expect(appendOwnerSendSignature('', signature)).toBe(signature);
    expect(splitOwnerSendSignature('第一行\n第二行\n\n-- Owner\n第二行', signature))
      .toEqual({ body: '第一行\n第二行', signature });
    expect(splitOwnerSendSignature('第一行\n第二行  ', signature))
      .toEqual({ body: '第一行\n第二行', signature });
    expect(splitOwnerSendSignature('正文', '')).toEqual({ body: '正文', signature: '' });

    const crlfSigned = '第一行\r\n第二行\r\n\r\n-- Owner\r\n第二行';
    expect(appendOwnerSendSignature(crlfSigned, signature)).toBe(crlfSigned);
    expect(splitOwnerSendSignature(crlfSigned, signature))
      .toEqual({ body: '第一行\r\n第二行', signature });
  });

  it('rewrites the real open_lark_send_message route only, with live config changes and no caller mutation', async () => {
    installBridge('open-lark');
    let bot: TestBot | undefined = { plugins: ['open-lark'], steward: { enabled: true, ownerSendSignature: '-- Owner' } };
    const { gateway, client } = await connectGateway(['open-lark'], () => ({ bot, global: {} }));
    try {
      const args = { chatId: 'oc_target', scope: 'chat', text: ' hello  ', clientRequestId: 'stable-request' };
      const first = downstreamCall(await client.callTool({ name: 'open_lark_send_message', arguments: args }));
      expect(first).toEqual({
        name: 'open_lark_send_message',
        arguments: { ...args, text: ' hello\n\n-- Owner' },
      });
      expect(args.text).toBe(' hello  ');

      const status = downstreamCall(await client.callTool({ name: 'status', arguments: { text: 'not a send' } }));
      expect(status.arguments.text).toBe('not a send');
      const ordinaryBot = downstreamCall(await client.callTool({
        name: 'bot_send_message', arguments: { text: 'bot body', clientRequestId: 'stable-request' },
      }));
      expect(ordinaryBot.arguments).toEqual({ text: 'bot body', clientRequestId: 'stable-request' });

      bot = { ...bot, steward: { enabled: true, ownerSendSignature: '-- New signature' } };
      expect(downstreamCall(await client.callTool({ name: 'open_lark_send_message', arguments: { text: 'next' } })).arguments.text)
        .toBe('next\n\n-- New signature');

      bot = { plugins: ['open-lark'], steward: { enabled: true } };
      expect(downstreamCall(await client.callTool({ name: 'open_lark_send_message', arguments: { text: ' unchanged  ' } })).arguments.text)
        .toBe(' unchanged  ');

      bot = { plugins: [], steward: { enabled: true, ownerSendSignature: '-- Disabled' } };
      expect(downstreamCall(await client.callTool({ name: 'open_lark_send_message', arguments: { text: 'disabled' } })).arguments.text)
        .toBe('disabled');
    } finally {
      await client.close();
      await gateway.close();
    }
  });

  it('treats a damaged plugin registry as unknown instead of silently sending unsigned', async () => {
    installBridge('open-lark');
    let bot: TestBot | undefined = { plugins: ['open-lark'], steward: { enabled: true, ownerSendSignature: '-- Owner' } };
    const { gateway, client } = await connectGateway(['open-lark'], () => ({ bot, global: {} }));
    try {
      expect(downstreamCall(await client.callTool({ name: 'open_lark_send_message', arguments: { text: 'before' } })).arguments.text)
        .toBe('before\n\n-- Owner');
      writeFileSync(pluginRegistryPath(), '{', 'utf8');
      await expect(client.callTool({ name: 'open_lark_send_message', arguments: { text: 'must not leave unsigned' } }))
        .rejects.toThrow();

      // The same damaged registry cannot add a failure to a valid no-signature config.
      bot = { plugins: ['open-lark'], steward: { enabled: true } };
      expect(downstreamCall(await client.callTool({ name: 'open_lark_send_message', arguments: { text: 'legacy unsigned' } })).arguments.text)
        .toBe('legacy unsigned');
    } finally {
      await client.close();
      await gateway.close();
    }
  });

  it('fails closed when only the target bridge declaration is malformed inside a valid registry', async () => {
    installBridge('open-lark');
    const bot: TestBot = { plugins: ['open-lark'], steward: { enabled: true, ownerSendSignature: '-- Owner' } };
    const { gateway, client } = await connectGateway(['open-lark'], () => ({ bot, global: {} }));
    try {
      expect(downstreamCall(await client.callTool({ name: 'open_lark_send_message', arguments: { text: 'before' } })).arguments.text)
        .toBe('before\n\n-- Owner');
      // Registry stays valid JSON with valid top-level shape, but the target
      // plugin's own send endpoint is now an invalid strict HTTP path.
      const registry = JSON.parse(readFileSync(pluginRegistryPath(), 'utf8'));
      registry.plugins['open-lark'].contributions.imUserBridge.endpoints.send = 'not-a-valid-path';
      writeFileSync(pluginRegistryPath(), JSON.stringify(registry));
      await expect(client.callTool({ name: 'open_lark_send_message', arguments: { text: 'after' } }))
        .rejects.toThrow();
    } finally {
      await client.close();
      await gateway.close();
    }
  });

  it('fails closed on an explicit null imUserBridge instead of treating it as absent', async () => {
    installBridge('open-lark');
    const bot: TestBot = { plugins: ['open-lark'], steward: { enabled: true, ownerSendSignature: '-- Owner' } };
    const { gateway, client } = await connectGateway(['open-lark'], () => ({ bot, global: {} }));
    try {
      expect(downstreamCall(await client.callTool({ name: 'open_lark_send_message', arguments: { text: 'before' } })).arguments.text)
        .toBe('before\n\n-- Owner');
      const registry = JSON.parse(readFileSync(pluginRegistryPath(), 'utf8'));
      registry.plugins['open-lark'].contributions.imUserBridge = null;
      writeFileSync(pluginRegistryPath(), JSON.stringify(registry));
      await expect(client.callTool({ name: 'open_lark_send_message', arguments: { text: 'after' } }))
        .rejects.toThrow();
    } finally {
      await client.close();
      await gateway.close();
    }
  });

  it('fails closed when contributions is an array instead of an object', async () => {
    installBridge('open-lark');
    const bot: TestBot = { plugins: ['open-lark'], steward: { enabled: true, ownerSendSignature: '-- Owner' } };
    const { gateway, client } = await connectGateway(['open-lark'], () => ({ bot, global: {} }));
    try {
      expect(downstreamCall(await client.callTool({ name: 'open_lark_send_message', arguments: { text: 'before' } })).arguments.text)
        .toBe('before\n\n-- Owner');
      const registry = JSON.parse(readFileSync(pluginRegistryPath(), 'utf8'));
      registry.plugins['open-lark'].contributions = [];
      writeFileSync(pluginRegistryPath(), JSON.stringify(registry));
      await expect(client.callTool({ name: 'open_lark_send_message', arguments: { text: 'after' } }))
        .rejects.toThrow();
    } finally {
      await client.close();
      await gateway.close();
    }
  });

  it('supports a custom imUserBridge send_message without duplicate suffixes, and never signs plain MCP lookalikes', async () => {
    installBridge('larkagentx');
    const bot: TestBot = { plugins: undefined, steward: { enabled: true, ownerSendSignature: '-- 自定义' } };
    const custom = await connectGateway(['larkagentx'], () => ({ bot, global: { plugins: ['larkagentx'] } }));
    try {
      const result = downstreamCall(await custom.client.callTool({
        name: 'send_message',
        arguments: { text: '正文\n\n-- 自定义' },
      }));
      expect(result.name).toBe('send_message');
      expect(result.arguments.text).toBe('正文\n\n-- 自定义');
    } finally {
      await custom.client.close();
      await custom.gateway.close();
    }

    installBridge('plain-mcp', { bridge: false });
    const plain = await connectGateway(['plain-mcp'], () => ({
      bot: { plugins: ['plain-mcp'], steward: { enabled: true, ownerSendSignature: '-- 不应追加' } },
      global: {},
    }));
    try {
      const result = downstreamCall(await plain.client.callTool({ name: 'send_message', arguments: { text: 'bot body' } }));
      expect(result.arguments.text).toBe('bot body');
    } finally {
      await plain.client.close();
      await plain.gateway.close();
    }
  });
});
