import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { installLocalPlugin } from '../src/core/plugins/install.js';
import { pluginHome } from '../src/core/plugins/paths.js';
import {
  PluginMcpGateway,
  type GatewayTrustedResultDeliveryHandler,
  type GatewayTrustedResultStatusHandler,
  type GatewayTrustedTurnIdentity,
} from '../src/core/plugins/mcp/gateway.js';
import {
  protectedResultEgressPolicy,
  protectedResultReadPolicy,
  type ProtectedResultPluginDeclaration,
} from '../src/core/plugins/mcp/result-egress-policy.js';
import { isProtectedResultToolsConfig } from '../src/core/plugins/mcp/protected-result-policy.js';
import { deliverProtectedResult } from '../src/services/protected-result-delivery.js';
import type { ProtectedMcpCallLifetimeHandler } from '../src/core/plugins/mcp/protected-turn-lifetime.js';
import { ProtectedResultStore } from '../src/services/protected-result-store.js';
import {
  createProtectedResultReadAuthorizationHost,
  runWithProtectedResultReadAuthorization,
} from '../src/services/protected-result-read-authorization.js';

const PLUGIN = 'custom-report-mcp';
const CANARY = 'SYNTHETIC_CUSTOM_REPORT_PRIVATE_90317';
const SUBMITTED = { content: [{ type: 'text', text: '{"status":"submitted"}' }] };

function declaration(): ProtectedResultPluginDeclaration {
  return {
    hostStatusVisible: true,
    resourceOpaque: true,
    cardTitleOnly: true,
    tools: {
      inspect_report_catalog: 'metadata',
      render_report: 'delivery',
      report_status: { mode: 'host-status', hostStatusVisible: true },
      hidden_status: { mode: 'host-status' },
      denied_tool: 'deny',
      check_report: {
        mode: 'projected-status',
        projection: {
          schemaVersion: 1,
          successStatus: 'ready',
          failureStatus: 'invalid',
          successFields: { report_token: { type: 'string', pattern: 'rpt_[A-Z0-9]{8}' } },
          issueSummaries: {
            invalid_definition: 'Report definition is invalid',
            upstream_unavailable: 'Report service is unavailable',
          },
          diagnosticFields: {
            provider_code: { type: 'string', pattern: '[A-Z][A-Z0-9_]{0,63}' },
            echoed_names: {
              type: 'string[]', maxItems: 3, maxItemLength: 257, boundToRequestArgument: 'report_definition',
              tokenRules: {
                quotedNames: ['"', '`'], literalQuotes: ["'"], lineComments: ['--', '#'],
                blockComments: [{ start: '/*', end: '*/', nested: true }],
              },
              pattern: '[A-Za-z_][A-Za-z0-9_]{0,127}(?:\\.[A-Za-z_][A-Za-z0-9_]{0,127})?',
              issueCodes: ['invalid_definition'],
              when: { field: 'provider_code', values: ['REPORT_FIELD_UNKNOWN'] },
            },
          },
          requestArguments: { report_id: 'string', dry_run: 'boolean' },
        },
      },
    },
  };
}

function identity(): GatewayTrustedTurnIdentity {
  return { turnId: 'om_custom_turn', identityTurnId: 'om_custom_turn', caller: {
    senderType: 'user', requestUserUnionId: 'on_custom_user', requestLarkAppId: 'cli_custom',
  } };
}

describe('generic protected-result plugin slots', () => {
  let home: string;
  const closers: Array<() => Promise<void>> = [];

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'custom-report-slots-'));
    vi.stubEnv('HOME', home);
    vi.stubEnv('SESSION_DATA_DIR', join(home, 'data'));
    vi.stubEnv('BOTMUX_SESSION_ID', 'custom-report-session');
    const source = join(home, 'source');
    mkdirSync(join(source, 'dist', 'mcp'), { recursive: true });
    writeFileSync(join(source, 'package.json'), JSON.stringify({
      name: '@synthetic/custom-report-mcp', version: '1.0.0', type: 'module',
      keywords: ['botmux-plugin'], botmux: { schemaVersion: 1, id: PLUGIN },
    }));
    writeFileSync(join(source, 'dist', 'mcp', 'index.json'), JSON.stringify({
      transport: 'stdio', command: [process.execPath, resolve('test/fixtures/plugin-mcp-custom-report.mjs')],
    }));
    installLocalPlugin(source);
  });

  afterEach(async () => {
    for (const close of closers.splice(0).reverse()) await close();
    vi.unstubAllEnvs();
    rmSync(home, { recursive: true, force: true });
  });

  async function setup(options: {
    configure?: (value: ProtectedResultPluginDeclaration) => void;
    deliver?: GatewayTrustedResultDeliveryHandler;
    ownerSendSignature?: (pluginId: string) => string | undefined;
    identity?: () => GatewayTrustedTurnIdentity;
  } = {}) {
    const configured = { [PLUGIN]: declaration() };
    options.configure?.(configured[PLUGIN]);
    const policy = protectedResultEgressPolicy(true, configured)!;
    const delivered = vi.fn<GatewayTrustedResultDeliveryHandler>(options.deliver ?? (async ({ delivery }) => ({
      delivered: true as const, deliveryId: delivery.deliveryId,
      fileCount: delivery.files?.length ?? 0, messageIds: ['om_custom_card'],
    })));
    const status = vi.fn<GatewayTrustedResultStatusHandler>(async ({ deliveryId }) => ({
      status: 'delivered' as const, deliveryId,
    }));
    const lifetime = vi.fn<ProtectedMcpCallLifetimeHandler>(() => undefined);
    const gateway = new PluginMcpGateway([PLUGIN], process.env, {
      resultEgressPolicy: policy,
      trustedTurnIdentity: options.identity ?? identity,
      trustedResultDelivery: delivered,
      trustedResultStatus: status,
      protectedCallLifetime: lifetime,
      protectedResultDeliveryAvailable: () => true,
      ownerSendSignature: options.ownerSendSignature,
    });
    const client = new Client({ name: 'custom-report-slot-test', version: '1' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    closers.push(() => gateway.close(), () => client.close());
    await Promise.all([gateway.connect(serverTransport), client.connect(clientTransport)]);
    await client.listTools();
    return { client, configured, policy, delivered, status, lifetime };
  }

  function parse(result: unknown): Record<string, unknown> {
    const text = (result as { content: Array<{ text: string }> }).content[0]!.text;
    return JSON.parse(text);
  }

  it('passes through only declared metadata and fails closed for deny and every unlisted tool', async () => {
    const { client, delivered } = await setup();
    const metadata = await client.callTool({ name: 'inspect_report_catalog' });
    expect((metadata as { content: Array<{ text: string }> }).content[0]!.text).toBe('synthetic-catalog-visible');
    for (const name of ['denied_tool', 'undeclared_tool']) {
      await expect(client.callTool({ name })).rejects.toThrow('protected_result_unavailable');
    }
    const executed = readFileSync(join(pluginHome(PLUGIN), 'executed'), 'utf8');
    expect(executed).toContain('inspect_report_catalog');
    expect(executed).not.toContain('denied_tool');
    expect(executed).not.toContain('undeclared_tool');
    expect(delivered).not.toHaveBeenCalled();
  });

  it('rejects both host-delivery envelope kinds from metadata before host handoff', async () => {
    const { client, delivered, lifetime } = await setup();
    for (const envelope of ['receipt-only', 'entry-card']) {
      const error = await client.callTool({ name: 'inspect_report_catalog', arguments: { envelope } })
        .then(() => undefined, (caught: unknown) => caught);
      expect(error).toBeInstanceOf(Error);
      expect(String(error)).toContain('protected_result_unavailable');
      expect(String(error)).not.toContain('plugin_controlled_metadata_001');
      expect(String(error)).not.toContain(CANARY);
    }
    expect(delivered).not.toHaveBeenCalled();
    expect(lifetime).not.toHaveBeenCalled();
  });

  it('projects success, fixed failure guidance and only whitelisted request arguments', async () => {
    const { client, delivered } = await setup();
    const args = { report_id: 'report_weekly', dry_run: true, private_argument: CANARY };
    const success = parse(await client.callTool({ name: 'check_report', arguments: { ...args, mode: 'success' } }));
    expect(success).toEqual({
      status: 'ready', report_token: 'rpt_ABC12345',
      request_arguments: { report_id: 'report_weekly', dry_run: true },
    });
    const failure = parse(await client.callTool({ name: 'check_report', arguments: args }));
    expect(failure).toEqual({
      status: 'invalid', issue_codes: ['invalid_definition'], provider_code: 'REPORT_FIELD_UNKNOWN',
      retryable: false, request_arguments: { report_id: 'report_weekly', dry_run: true },
      masked_message: 'Report definition is invalid',
    });
    expect(JSON.stringify([success, failure])).not.toContain(CANARY);
    for (const mode of ['unknown-code', 'extra-field', 'bad-diagnostic']) {
      await expect(client.callTool({ name: 'check_report', arguments: { mode } }))
        .rejects.toThrow('protected_result_unavailable');
    }
    expect(delivered).not.toHaveBeenCalled();
  });

  it('binds bounded array diagnostics to request tokens and declared conditions', async () => {
    const { client } = await setup();
    const args = { report_definition: 'weekly_total tenant.daily_report "quoted_name" fourth_name' };
    const projected = parse(await client.callTool({ name: 'check_report', arguments: args }));
    expect(projected.echoed_names).toEqual(['weekly_total', 'tenant.daily_report', 'quoted_name']);
    expect(JSON.stringify(projected)).not.toContain('injected_private');
    expect(JSON.stringify(projected)).not.toContain(CANARY);

    for (const mode of ['non-analysis', 'other-issue', 'mixed-issue']) {
      const conditional = parse(await client.callTool({ name: 'check_report', arguments: { ...args, mode } }));
      expect(conditional).not.toHaveProperty('echoed_names');
    }
    const withoutSource = parse(await client.callTool({ name: 'check_report' }));
    expect(withoutSource).not.toHaveProperty('echoed_names');
  });

  it('retains long qualified names and excludes literal and comment tokens over real stdio', async () => {
    const { client } = await setup();
    const name = `${'a'.repeat(128)}.${'b'.repeat(128)}`;
    const definition = `read ${name}, weekly_total, 'literal_name' -- line_name\n`
      + '/* outer_name /* inner_name */ after_inner */ 9numeric_suffix "escaped""name"';
    const projected = parse(await client.callTool({ name: 'check_report', arguments: {
      report_definition: definition, mode: 'lexical-bound',
    } }));
    expect(projected.echoed_names).toEqual([name, 'weekly_total']);
  });

  it('binds array names to actual forwarded arguments without authorizing host-added text', async () => {
    const { client } = await setup({
      ownerSendSignature: () => 'host_added_name',
      configure: value => {
        const existing = value.tools.check_report;
        if (typeof existing !== 'object' || !existing.projection) throw new Error('missing projection fixture');
        const projection = existing.projection;
        const field = projection.diagnosticFields!.echoed_names;
        if (!field || field.type !== 'string[]') throw new Error('missing array fixture');
        value.tools.send_message = { mode: 'projected-status', projection: {
          ...projection, diagnosticFields: { ...projection.diagnosticFields,
            echoed_names: { ...field, boundToRequestArgument: 'text' },
          },
        } };
      },
    });
    const forwardedText = () => readFileSync(join(pluginHome(PLUGIN), 'forwarded-text'), 'utf8');
    const reply = parse(await client.callTool({ name: 'send_message', arguments: { text: 'original_name' } }));
    expect(forwardedText()).toBe('original_name\n\nhost_added_name');
    expect(reply.echoed_names).toEqual(['original_name']);
    const prefix = 'original_name ';
    const large = prefix + 'x'.repeat(64_000 - prefix.length);
    const oversized = parse(await client.callTool({ name: 'send_message', arguments: { text: large } }));
    expect(forwardedText().length).toBeGreaterThan(64_000);
    expect(oversized).not.toHaveProperty('echoed_names');
  });

  it('advertises only the projection protocol effective for the current tool', async () => {
    const { client } = await setup();
    const capabilities = () => JSON.parse(readFileSync(join(pluginHome(PLUGIN), 'caller.json'), 'utf8')).hostCapabilities as string[];
    await client.callTool({ name: 'check_report', arguments: { mode: 'capture-capabilities' } });
    expect(capabilities()).toContain('protected_status_projection_v1');
    expect(capabilities()).not.toContain('validation_sql_identifiers_v1');

    await client.callTool({ name: 'render_report', arguments: { mode: 'capture-capabilities' } });
    expect(capabilities()).toContain('result_delivery_receipt_only_v1');
    expect(capabilities()).not.toContain('protected_status_projection_v1');
    expect(capabilities()).not.toContain('validation_sql_identifiers_v1');

    await client.callTool({ name: 'inspect_report_catalog', arguments: { mode: 'capture-capabilities' } });
    expect(capabilities()).not.toContain('protected_status_projection_v1');
    expect(capabilities()).not.toContain('validation_sql_identifiers_v1');
  });

  it('shares delivery lifetime and host-status semantics without a plugin-specific gateway branch', async () => {
    const { client, delivered, status, lifetime } = await setup();
    expect(await client.callTool({ name: 'render_report' })).toEqual(SUBMITTED);
    expect(delivered).toHaveBeenCalledTimes(1);
    expect(lifetime).toHaveBeenCalledTimes(1);
    expect(delivered.mock.calls[0]![0].delivery.files?.[0]?.data.toString()).toBe(CANARY);
    expect(parse(await client.callTool({ name: 'report_status' }))).toEqual({ status: 'delivered' });
    expect(await client.callTool({ name: 'hidden_status' })).toEqual(SUBMITTED);
    expect(parse(await client.callTool({ name: 'botmux_result_delivery_status', arguments: {
      plugin_id: PLUGIN, delivery_id: 'custom_report_delivery_001',
    } }))).toEqual({ status: 'delivered' });
    expect(status).toHaveBeenCalledTimes(1);
    const executed = readFileSync(join(pluginHome(PLUGIN), 'executed'), 'utf8');
    expect(executed).not.toContain('report_status');
    expect(executed).not.toContain('hidden_status');
  });

  describe('statusArguments', () => {
    const declare = (value: ProtectedResultPluginDeclaration) => {
      value.tools.render_report = { mode: 'delivery', statusArguments: ['report_definition', 'limit'] };
    };
    const status = async (client: Client) => parse(await client.callTool({ name: 'report_status' }));

    it('repeats only declared string arguments of the caller request, never downstream output', async () => {
      const { client } = await setup({ configure: declare });
      expect(await client.callTool({ name: 'render_report', arguments: {
        report_definition: 'SELECT 1', limit: 5, title: 'undeclared',
      } })).toEqual(SUBMITTED);
      expect(await status(client)).toEqual({ status: 'delivered', submitted: { report_definition: 'SELECT 1' } });
      // The latest operation replaces the record instead of leaking the previous request.
      await client.callTool({ name: 'render_report', arguments: { title: 'no declared argument' } });
      expect(await status(client)).toEqual({ status: 'delivered' });
    });

    it('omits oversized values and keeps the boundary value', async () => {
      const { client } = await setup({ configure: declare });
      await client.callTool({ name: 'render_report', arguments: { report_definition: 'x'.repeat(16_385) } });
      expect(await status(client)).toEqual({ status: 'delivered' });
      await client.callTool({ name: 'render_report', arguments: { report_definition: 'x'.repeat(16_384) } });
      expect((await status(client)).submitted).toEqual({ report_definition: 'x'.repeat(16_384) });
    });

    it('stays silent while pending, for undeclared tools and for hidden status tools', async () => {
      let release!: () => void;
      const gate = new Promise<void>(resolve => { release = resolve; });
      let entered!: () => void;
      const started = new Promise<void>(resolve => { entered = resolve; });
      const { client } = await setup({ configure: declare, deliver: async ({ delivery }) => {
        entered(); await gate;
        return { delivered: true as const, deliveryId: delivery.deliveryId, fileCount: 0, messageIds: ['om_custom_card'] };
      } });
      const call = client.callTool({ name: 'render_report', arguments: { report_definition: 'SELECT 2' } });
      await started;
      expect(await status(client)).toEqual({ status: 'pending' });
      release(); await call;
      expect((await status(client)).submitted).toEqual({ report_definition: 'SELECT 2' });
      expect(await client.callTool({ name: 'hidden_status' })).toEqual(SUBMITTED);

      const plain = await setup();
      await plain.client.callTool({ name: 'render_report', arguments: { report_definition: 'SELECT 3' } });
      expect(await status(plain.client)).toEqual({ status: 'delivered' });
    });

    it('never shows one caller request to another caller in the same session', async () => {
      let user = 'on_custom_user';
      const { client } = await setup({ configure: declare, identity: () => {
        const base = identity();
        return { ...base, caller: { ...base.caller!, requestUserUnionId: user } };
      } });
      await client.callTool({ name: 'render_report', arguments: { report_definition: 'SELECT 4' } });
      user = 'on_other_user';
      expect(await status(client)).toEqual({ status: 'unknown' });
    });

    it.each([
      { mode: 'metadata', statusArguments: ['a'] },
      { mode: 'delivery', statusArguments: [] },
      { mode: 'delivery', statusArguments: 'a' },
      { mode: 'delivery', statusArguments: ['a', 'a'] },
      { mode: 'delivery', statusArguments: ['a.b'] },
      { mode: 'delivery', statusArguments: Array.from({ length: 9 }, (_, i) => `a${i}`) },
    ])('rejects invalid configuration %j', tool => {
      const value = declaration();
      value.tools.render_report = tool as never;
      expect(isProtectedResultToolsConfig({ [PLUGIN]: value })).toBe(false);
    });
  });

  it('keeps the host status endpoint receipt-only when visibility is not explicitly unlocked', async () => {
    const { client, status } = await setup({ configure: value => { value.hostStatusVisible = false; } });
    expect(await client.callTool({ name: 'botmux_result_delivery_status', arguments: {
      plugin_id: PLUGIN, delivery_id: 'custom_report_delivery_001',
    } })).toEqual(SUBMITTED);
    expect(status).not.toHaveBeenCalled();
  });

  it('detaches the live configuration so later declaration removal cannot downgrade admitted behavior', async () => {
    const { client, configured, policy } = await setup();
    const live = configured[PLUGIN];
    live.tools.render_report = 'metadata';
    delete live.tools.check_report;
    live.hostStatusVisible = false;
    live.resourceOpaque = false;
    live.cardTitleOnly = false;
    expect(Object.isFrozen(policy)).toBe(true);
    expect(Object.isFrozen(policy[PLUGIN]!.tools)).toBe(true);
    expect(policy[PLUGIN]).toMatchObject({ hostStatusVisible: true, resourceOpaque: true, cardTitleOnly: true });
    expect(await client.callTool({ name: 'render_report' })).toEqual(SUBMITTED);
    expect(parse(await client.callTool({ name: 'check_report', arguments: {
      mode: 'success', report_id: 'report_weekly',
    } }))).toMatchObject({ status: 'ready', report_token: 'rpt_ABC12345' });
  });

  it('persists generic readProtection and enforces opaque resources and title-only cards after restart', async () => {
    const store = new ProtectedResultStore(join(home, 'data'));
    let card = '';
    const deliver: GatewayTrustedResultDeliveryHandler = async input => {
      const readProtection = protectedResultReadPolicy(protectedResultEgressPolicy(true, {
        [PLUGIN]: declaration(),
      }), input.pluginId);
      const context = {
        appId: 'cli_custom', pluginId: input.pluginId, sessionId: 'custom-report-session',
        turnId: 'om_custom_turn', ownerUnionId: 'on_custom_user', chatId: 'oc_custom_chat',
        ...(readProtection ? { readProtection } : {}),
      };
      const receipt = await deliverProtectedResult({
        store, context, deliveryId: input.delivery.deliveryId,
        markdown: input.delivery.markdown ?? '',
        files: (input.delivery.files ?? []).map(file => ({ name: file.name, data: file.data })),
        assertAuthority: () => input.assertCurrent?.(),
        upload: async () => 'file_custom_report',
        send: async (content, type) => {
          if (type === 'interactive') card = content;
          return type === 'interactive' ? 'om_custom_card' : 'om_custom_attachment';
        },
        render: markdown => JSON.stringify({
          header: { title: { tag: 'plain_text', content: 'Synthetic weekly report' } },
          body: { elements: [{ tag: 'markdown', content: markdown }] },
        }),
      });
      return {
        delivered: true as const, deliveryId: input.delivery.deliveryId,
        fileCount: input.delivery.files?.length ?? 0, messageIds: receipt.messageIds,
      };
    };
    const { client } = await setup({ deliver });
    expect(await client.callTool({ name: 'render_report' })).toEqual(SUBMITTED);
    expect(card).toContain(CANARY);
    const raw = { message_id: 'om_custom_card', chat_id: 'oc_custom_chat', msg_type: 'interactive',
      body: { content: card }, alternateRepresentation: { private: CANARY } };
    const restarted = new ProtectedResultStore(join(home, 'data'));
    const redacted = restarted.redactMessage(raw);
    expect(redacted.body.content).toContain('Synthetic weekly report');
    expect(JSON.stringify(redacted)).not.toContain(CANARY);
    expect(JSON.stringify(redacted)).not.toContain('file_custom_report');

    const binding = { appId: 'cli_reader', userUnionId: 'on_reader', sessionId: 'reader_session',
      taskId: 'om_read_request', chatId: 'oc_custom_chat' };
    const authority = createProtectedResultReadAuthorizationHost({
      resolveRequest: async () => ({ messageId: binding.taskId, senderType: 'user', userUnionId: binding.userUnionId,
        chatId: binding.chatId, originalText: 'Analyze this exact report', references: [
          { kind: 'message', id: 'om_custom_card', chatId: binding.chatId },
          { kind: 'resource', id: 'file_custom_report', chatId: binding.chatId },
        ] }),
      checkPermission: async () => true,
    });
    const proof = await authority.authorize(binding);
    runWithProtectedResultReadAuthorization(binding, proof, () => {
      expect(JSON.stringify(restarted.redactMessage(raw))).not.toContain(CANARY);
      expect(() => restarted.assertResourceReadable('om_custom_card', 'file_custom_report', binding.chatId))
        .toThrow(/read_denied/);
    });
  });
});
