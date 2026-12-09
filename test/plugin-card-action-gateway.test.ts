import { chmodSync, lstatSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  isBotmuxCardAction,
  pluginCardActionSelectorOverlapsBotmux,
} from '../src/core/card-action-namespace.js';
import {
  getOrCreatePluginCardActionToken,
  readPluginCardActionToken,
} from '../src/core/plugins/card-actions/auth.js';
import {
  createPluginCardActionGateway,
  resolvePluginCardActionRoute,
} from '../src/core/plugins/card-actions/gateway.js';
import {
  buildPluginCardActionCapabilitiesSnapshot,
  parsePluginCardActionCapabilitiesSnapshot,
  pluginCardActionCapabilityRecords,
  serializePluginCardActionCapabilitiesSnapshot,
} from '../src/core/plugins/card-actions/capabilities.js';
import { pluginCardActionTokenPath, pluginPrivateDir } from '../src/core/plugins/paths.js';
import { MemoryCardActionProvenanceStore } from '../src/core/plugins/card-action-provenance.js';
import type {
  InstalledPluginRecord,
  PluginCardActionsContribution,
  PluginRegistryFile,
  PluginServiceState,
} from '../src/core/plugins/types.js';

const makeRecord = (
  id: string,
  options: { actions?: string[]; prefixes?: string[]; endpoint?: string } = {},
): InstalledPluginRecord => ({
  id,
  packageName: `@botmux-ai/plugin-${id}`,
  version: '1.0.0',
  source: { type: 'local', spec: `/plugins/${id}` },
  manifest: { schemaVersion: 1, id, service: { mode: 'auto' } },
  contributions: {
    service: { entry: 'service/index.js', mode: 'auto' },
    cardActions: {
      schemaVersion: 1,
      ...(options.actions ? { actions: options.actions } : {}),
      ...(options.prefixes ? { actionPrefixes: options.prefixes } : {}),
      endpoint: options.endpoint ?? '/botmux/card-actions/v1',
    },
  },
  installedAt: new Date(0).toISOString(),
  updatedAt: new Date(0).toISOString(),
});

const registryOf = (...records: InstalledPluginRecord[]): PluginRegistryFile => ({
  schemaVersion: 1,
  plugins: Object.fromEntries(records.map(record => [record.id, record])),
});

const onlineState = (pluginId: string, port = 43210): PluginServiceState => ({
  pluginId,
  updatedAt: new Date(0).toISOString(),
  status: 'online',
  port,
});

const successResponse = (): Response => new Response(JSON.stringify({
  schemaVersion: 1,
  ack: { toast: { type: 'success', content: 'accepted' } },
}), { status: 200, headers: { 'content-type': 'application/json' } });

const testLog = () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn() });

describe('plugin card action gateway', () => {
  let home: string;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'botmux-card-action-gateway-'));
    vi.stubEnv('HOME', home);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.useRealTimers();
    rmSync(home, { recursive: true, force: true });
  });

  it('隔离不同 Bot 的插件绑定', async () => {
    const record = makeRecord('scoped-actions', { actions: ['example.submit'] });
    const request = vi.fn(async () => successResponse());
    const fallback = vi.fn(async () => ({ toast: { type: 'info', content: 'builtin' } }));
    const gateway = createPluginCardActionGateway({
      resolvePluginIds: appId => appId === 'cli_a' ? [record.id] : [],
      readRegistry: () => registryOf(record),
      readServiceState: pluginId => onlineState(pluginId),
      readToken: () => 'secret-a',
      request,
      fallback,
    });
    const a = {
      operator: { open_id: 'ou_a' },
      action: { value: { action: 'example.submit' }, form_value: { secret_a: 'only-a' } },
    };
    const b = {
      operator: { open_id: 'ou_b' },
      action: { value: { action: 'example.submit' }, form_value: { secret_b: 'only-b' } },
    };

    await expect(gateway.dispatch(a, 'cli_a')).resolves.toMatchObject({ toast: { type: 'success' } });
    await expect(gateway.dispatch(b, 'cli_b')).resolves.toEqual({ toast: { type: 'info', content: 'builtin' } });
    expect(request).toHaveBeenCalledOnce();
    expect(JSON.parse(String(request.mock.calls[0][1].body))).toMatchObject({
      larkAppId: 'cli_a',
      operator: { open_id: 'ou_a' },
      action: { formValue: { secret_a: 'only-a' } },
    });
    expect(String(request.mock.calls[0][1].body)).not.toContain('ou_b');
    expect(String(request.mock.calls[0][1].body)).not.toContain('only-b');
    expect(fallback).toHaveBeenCalledOnce();
    expect(fallback).toHaveBeenCalledWith(b, 'cli_b');
  });

  it('does not route name-only events via action.name; explicit value.action keeps operator identity', async () => {
    // A bare component `name` is a schema identifier and may be
    // late-bound to a plugin enabled after the card was sent, so name-only
    // events (no value.action) fall through to the built-in handler. The
    // explicit value.action channel remains the plugin selector.
    const record = makeRecord('name-actions', { actions: ['example.name.submit'] });
    const request = vi.fn(async () => successResponse());
    const fallback = vi.fn(async () => ({ toast: { type: 'info', content: 'builtin' } }));
    const gateway = createPluginCardActionGateway({
      resolvePluginIds: () => [record.id],
      readRegistry: () => registryOf(record),
      readServiceState: pluginId => onlineState(pluginId),
      readToken: () => 'secret',
      request,
      fallback,
    });

    await gateway.dispatch({
      operator: { open_id: 'ou_verified' },
      action: {
        name: 'example.name.submit',
        value: { open_id: 'ou_untrusted', user_id: 'ou_also_untrusted' },
      },
    }, 'cli_current');
    expect(request).not.toHaveBeenCalled();
    expect(fallback).toHaveBeenCalledOnce();

    // Explicit selector channel still routes and trusts the verified event
    // operator rather than identity fields inside the callback payload.
    await gateway.dispatch({
      operator: { open_id: 'ou_verified' },
      action: {
        tag: 'button',
        value: { action: 'example.name.submit', open_id: 'ou_untrusted', user_id: 'ou_also_untrusted' },
      },
    }, 'cli_current');
    expect(request).toHaveBeenCalledOnce();
    const body = JSON.parse(String(request.mock.calls[0][1].body));
    expect(body).toMatchObject({
      operator: { open_id: 'ou_verified' },
      actionName: 'example.name.submit',
    });
    expect(body.operator).not.toHaveProperty('user_id');
  });

  it('closes the unmatched reset name late-plugin-routing TOCTOU', async () => {
    // End-to-end late-plugin name-routing TOCTOU regression: at send time only `demo` is
    // enabled and the reset name `victim.reboot` is unmatched (the send policy
    // accepts the schema-required plain name). Before the click, `victim` is
    // enabled and declares the colliding selector. The old name-fallback path
    // re-resolved the registry at click time and dialed victim; the runtime
    // closure must instead send the name-only event to the built-in fallback.
    const demo = makeRecord('demo', { actions: ['demo.submit'] });
    const victim = makeRecord('victim', { actions: ['victim.reboot'] });
    const currentRecords: InstalledPluginRecord[] = [demo];
    const request = vi.fn(async () => successResponse());
    const fallback = vi.fn(async () => ({ toast: { type: 'info', content: 'builtin' } }));
    const gateway = createPluginCardActionGateway({
      resolvePluginIds: () => currentRecords.map(record => record.id),
      readRegistry: () => registryOf(...currentRecords),
      readServiceState: pluginId => onlineState(pluginId, pluginId === 'victim' ? 43211 : 43210),
      readToken: () => 'secret',
      request,
      fallback,
    });

    // Registry changes after the card was sent: victim now owns the name.
    currentRecords.push(victim);

    await gateway.dispatch({ action: { tag: 'button', name: 'victim.reboot' } }, 'cli_a');
    expect(request).not.toHaveBeenCalled();
    expect(fallback).toHaveBeenCalledOnce();

    // The explicit value.action channel still routes to the enabled plugin.
    await gateway.dispatch({ action: { value: { action: 'victim.reboot' } } }, 'cli_a');
    expect(request).toHaveBeenCalledOnce();
    expect(String(request.mock.calls[0][0])).toBe('http://127.0.0.1:43211/botmux/card-actions/v1');
    expect(JSON.parse(String(request.mock.calls[0][1].body)).actionName).toBe('victim.reboot');
  });

  it('routes a provenanced legacy control name event back to the sender plugin', async () => {
    // Baseline-compatible legacy path (R8 P2-1): a form control whose `name`
    // is a plugin selector (e.g. select_static name='demo.pick') on a card sent
    // by demo reaches demo via the name channel when provenance exists.
    const demo = makeRecord('demo', { actions: ['demo.submit', 'demo.pick'] });
    const victim = makeRecord('victim', { actions: ['victim.reboot'] });
    const request = vi.fn(async () => successResponse());
    const fallback = vi.fn(async () => ({ toast: { type: 'info', content: 'builtin' } }));
    const provenance = new Map([['om_card_1', {
      messageId: 'om_card_1', larkAppId: 'cli_a', pluginId: 'demo',
      source: 'plugin-command' as const, createdAt: 1,
    }]]);
    const gateway = createPluginCardActionGateway({
      resolvePluginIds: () => ['demo', 'victim'],
      readRegistry: () => registryOf(demo, victim),
      readServiceState: pluginId => onlineState(pluginId, pluginId === 'victim' ? 43211 : 43210),
      readToken: () => 'secret',
      request,
      fallback,
      readProvenance: messageId => provenance.get(messageId),
    });

    await gateway.dispatch(
      { action: { tag: 'select_static', name: 'demo.pick' }, context: { open_message_id: 'om_card_1' } },
      'cli_a',
    );
    expect(fallback).not.toHaveBeenCalled();
    expect(request).toHaveBeenCalledOnce();
    expect(String(request.mock.calls[0][0])).toBe('http://127.0.0.1:43210/botmux/card-actions/v1');
    expect(JSON.parse(String(request.mock.calls[0][1].body)).actionName).toBe('demo.pick');
  });

  it('binds a provenanced name-only reset to the sender even if another plugin later claims the name', async () => {
    // Option A TOCTOU closure: the card was sent by demo (provenance). After
    // send, victim enables and declares the colliding name `victim.reboot`.
    // The name-only click must go back to the recorded sender demo, never to
    // the late claimant victim.
    const demo = makeRecord('demo', { actions: ['demo.submit'] });
    const victim = makeRecord('victim', { actions: ['victim.reboot'] });
    const request = vi.fn(async () => successResponse());
    const fallback = vi.fn(async () => ({ toast: { type: 'info', content: 'builtin' } }));
    const provenance = new Map([['om_old_card', {
      messageId: 'om_old_card', larkAppId: 'cli_a', pluginId: 'demo',
      source: 'cli-send' as const, createdAt: 1,
    }]]);
    const gateway = createPluginCardActionGateway({
      resolvePluginIds: () => ['demo', 'victim'],
      readRegistry: () => registryOf(demo, victim),
      readServiceState: pluginId => onlineState(pluginId, pluginId === 'victim' ? 43211 : 43210),
      readToken: () => 'secret',
      request,
      fallback,
      readProvenance: messageId => provenance.get(messageId),
    });

    await gateway.dispatch(
      { action: { tag: 'button', name: 'victim.reboot' }, context: { open_message_id: 'om_old_card' } },
      'cli_a',
    );
    expect(fallback).not.toHaveBeenCalled();
    expect(request).toHaveBeenCalledOnce();
    // Delivered to the recorded sender demo (port 43210), not victim (43211).
    expect(String(request.mock.calls[0][0])).toBe('http://127.0.0.1:43210/botmux/card-actions/v1');
    expect(JSON.parse(String(request.mock.calls[0][1].body)).actionName).toBe('victim.reboot');
  });

  it('falls back when provenance app mismatches, the sender is gone, or no record exists', async () => {
    const demo = makeRecord('demo', { actions: ['demo.submit'] });
    const request = vi.fn(async () => successResponse());
    const fallback = vi.fn(async () => ({ toast: { type: 'info', content: 'builtin' } }));
    const gateway = createPluginCardActionGateway({
      resolvePluginIds: () => ['demo'],
      readRegistry: () => registryOf(demo),
      readServiceState: pluginId => onlineState(pluginId),
      readToken: () => 'secret',
      request,
      fallback,
      readProvenance: messageId => {
        if (messageId === 'om_wrong_app') {
          return { messageId, larkAppId: 'cli_other', pluginId: 'demo', source: 'cli-send', createdAt: 1 };
        }
        if (messageId === 'om_gone') {
          return { messageId, larkAppId: 'cli_a', pluginId: 'gone-plugin', source: 'cli-send', createdAt: 1 };
        }
        return undefined;
      },
    });

    for (const messageId of ['om_wrong_app', 'om_gone', 'om_unknown']) {
      await gateway.dispatch(
        { action: { name: 'demo.pick' }, context: { open_message_id: messageId } },
        'cli_a',
      );
    }
    expect(request).not.toHaveBeenCalled();
    expect(fallback).toHaveBeenCalledTimes(3);
  });

  it('routes a flat message_id-only legacy name event using the third-tier message id', async () => {
    // R9 P2-2: the flat card.action.trigger envelope can carry only
    // `message_id` (no open_message_id/context). The dispatcher's
    // cardActionMessageId already falls back to it; the provenance lookup must
    // use the same field priority or the card's binding is stranded.
    const demo = makeRecord('demo', { actions: ['demo.pick'] });
    const request = vi.fn(async () => successResponse());
    const fallback = vi.fn(async () => ({ toast: { type: 'info', content: 'builtin' } }));
    const provenance = new Map([['om_message_id_only', {
      messageId: 'om_message_id_only', larkAppId: 'cli_a', pluginId: 'demo',
      source: 'cli-send' as const, createdAt: Date.now(),
    }]]);
    const gateway = createPluginCardActionGateway({
      resolvePluginIds: () => ['demo'],
      readRegistry: () => registryOf(demo),
      readServiceState: pluginId => onlineState(pluginId, 43210),
      readToken: () => 'secret',
      request,
      fallback,
      readProvenance: messageId => provenance.get(messageId),
    });

    await gateway.dispatch(
      { action: { tag: 'select_static', name: 'demo.pick' }, message_id: 'om_message_id_only' } as any,
      'cli_a',
    );
    expect(fallback).not.toHaveBeenCalled();
    expect(request).toHaveBeenCalledOnce();
    expect(String(request.mock.calls[0][0])).toBe('http://127.0.0.1:43210/botmux/card-actions/v1');
    const forwarded = JSON.parse(String(request.mock.calls[0][1].body));
    expect(forwarded.actionName).toBe('demo.pick');
    // The forwarded plugin request context also carries the third-tier id.
    expect(forwarded.context.open_message_id).toBe('om_message_id_only');
  });

  it('rebinds provenance to the responding plugin after a validated cross-plugin replacement card', async () => {
    // R12 P2-2: card om_response was sent by A (provenance A). An explicit
    // action shared.next now routes uniquely to B; B returns a replacement card
    // containing a name-only control b.next. The verified card response must
    // rebind the message to B so the subsequent name event reaches B.
    const a = makeRecord('plugin-a', { actions: ['a.old'] });
    const b = makeRecord('plugin-b', { actions: ['shared.next', 'b.next'] });
    const provenance = new MemoryCardActionProvenanceStore();
    provenance.record({ messageId: 'om_response', larkAppId: 'cli_a', pluginId: 'plugin-a', source: 'cli-send' });

    const replacementCard = {
      schema: '2.0',
      body: { elements: [{ tag: 'button', behaviors: [{ type: 'callback', value: { action: 'b.next' } }] }] },
    };
    const request = vi.fn(async () => new Response(JSON.stringify({
      schemaVersion: 1, ack: { card: replacementCard },
    }), { status: 200, headers: { 'content-type': 'application/json' } }));
    const fallback = vi.fn(async () => ({ fallback: true }));
    const gateway = createPluginCardActionGateway({
      resolvePluginIds: () => ['plugin-a', 'plugin-b'],
      readRegistry: () => registryOf(a, b),
      readServiceState: pluginId => onlineState(pluginId, pluginId === 'plugin-b' ? 43211 : 43210),
      readToken: () => 'secret',
      request,
      fallback,
      readProvenance: messageId => provenance.get(messageId),
      recordProvenance: input => provenance.record(input),
    });

    const ack = await gateway.dispatch(
      { action: { value: { action: 'shared.next' } }, open_message_id: 'om_response' } as any,
      'cli_a',
    );
    expect(ack).toMatchObject({ card: { type: 'raw' } });
    expect(provenance.get('om_response')).toMatchObject({ pluginId: 'plugin-b', source: 'plugin-card-response' });

    // The replacement card's name-only control now routes to B (port 43211).
    request.mockClear();
    await gateway.dispatch(
      { action: { tag: 'button', name: 'b.next' }, open_message_id: 'om_response' } as any,
      'cli_a',
    );
    expect(fallback).not.toHaveBeenCalled();
    expect(request).toHaveBeenCalledOnce();
    expect(String(request.mock.calls[0]![0])).toBe('http://127.0.0.1:43211/botmux/card-actions/v1');
    expect(JSON.parse(String(request.mock.calls[0]![1].body)).actionName).toBe('b.next');
  });

  it('does not rebind provenance when the cross-plugin response fails or carries an invalid card', async () => {
    const a = makeRecord('plugin-a', { actions: ['a.old'] });
    const b = makeRecord('plugin-b', { actions: ['shared.next'] });
    const provenance = new MemoryCardActionProvenanceStore();
    provenance.record({ messageId: 'om_fail', larkAppId: 'cli_a', pluginId: 'plugin-a', source: 'cli-send' });
    const fallback = vi.fn(async () => ({ fallback: true }));
    const baseOptions = {
      resolvePluginIds: () => ['plugin-a', 'plugin-b'],
      readRegistry: () => registryOf(a, b),
      readServiceState: (pluginId: string) => onlineState(pluginId, pluginId === 'plugin-b' ? 43211 : 43210),
      readToken: () => 'secret',
      fallback,
      readProvenance: (messageId: string) => provenance.get(messageId),
      recordProvenance: (input: any) => provenance.record(input),
      log: testLog(),
    };
    const event = { action: { value: { action: 'shared.next' } }, open_message_id: 'om_fail' } as any;

    // Case 1: B's HTTP call fails (isolated) — no write.
    const failingRequest = vi.fn(async () => { throw new Error('ECONNREFUSED'); });
    await createPluginCardActionGateway({ ...baseOptions, request: failingRequest }).dispatch(event, 'cli_a');
    expect(failingRequest).toHaveBeenCalledOnce();
    expect(provenance.get('om_fail')?.pluginId).toBe('plugin-a');

    // Case 2: B returns a replacement card whose callback violates the response policy.
    const invalidCardRequest = vi.fn(async () => new Response(JSON.stringify({
      schemaVersion: 1,
      ack: { card: { schema: '2.0', body: { elements: [
        { tag: 'button', behaviors: [{ type: 'callback', value: { action: 'close' } }] },
      ] } } },
    }), { status: 200, headers: { 'content-type': 'application/json' } }));
    await createPluginCardActionGateway({ ...baseOptions, request: invalidCardRequest }).dispatch(event, 'cli_a');
    expect(invalidCardRequest).toHaveBeenCalledOnce();
    expect(provenance.get('om_fail')?.pluginId).toBe('plugin-a');
  });

  it('does not rebind when the routed plugin returns only a toast (card content unchanged)', async () => {
    const a = makeRecord('plugin-a', { actions: ['a.old'] });
    const b = makeRecord('plugin-b', { actions: ['shared.next'] });
    const provenance = new MemoryCardActionProvenanceStore();
    provenance.record({ messageId: 'om_toast', larkAppId: 'cli_a', pluginId: 'plugin-a', source: 'cli-send' });
    const request = vi.fn(async () => successResponse());
    const gateway = createPluginCardActionGateway({
      resolvePluginIds: () => ['plugin-a', 'plugin-b'],
      readRegistry: () => registryOf(a, b),
      readServiceState: pluginId => onlineState(pluginId, pluginId === 'plugin-b' ? 43211 : 43210),
      readToken: () => 'secret',
      request,
      fallback: vi.fn(async () => ({ fallback: true })),
      readProvenance: messageId => provenance.get(messageId),
      recordProvenance: input => provenance.record(input),
    });

    const ack = await gateway.dispatch(
      { action: { value: { action: 'shared.next' } }, open_message_id: 'om_toast' } as any,
      'cli_a',
    );
    expect(ack).toMatchObject({ toast: { type: 'success' } });
    expect(provenance.get('om_toast')?.pluginId).toBe('plugin-a');
  });

  it('does not rebind on an empty card ack that is not a renderable replacement', async () => {
    // Adversarial R12 Finding 2 (cheap half): `ack.card = {}` parses as a card
    // but cannot replace the visible message; ownership must not move yet.
    const a = makeRecord('plugin-a', { actions: ['a.old'] });
    const b = makeRecord('plugin-b', { actions: ['shared.next'] });
    const provenance = new MemoryCardActionProvenanceStore();
    provenance.record({ messageId: 'om_empty_card', larkAppId: 'cli_a', pluginId: 'plugin-a', source: 'cli-send' });
    const request = vi.fn(async () => new Response(JSON.stringify({
      schemaVersion: 1, ack: { card: {} },
    }), { status: 200, headers: { 'content-type': 'application/json' } }));
    const gateway = createPluginCardActionGateway({
      resolvePluginIds: () => ['plugin-a', 'plugin-b'],
      readRegistry: () => registryOf(a, b),
      readServiceState: pluginId => onlineState(pluginId, pluginId === 'plugin-b' ? 43211 : 43210),
      readToken: () => 'secret',
      request,
      fallback: vi.fn(async () => ({ fallback: true })),
      readProvenance: messageId => provenance.get(messageId),
      recordProvenance: input => provenance.record(input),
    });

    const ack = await gateway.dispatch(
      { action: { value: { action: 'shared.next' } }, open_message_id: 'om_empty_card' } as any,
      'cli_a',
    );
    expect(ack).toMatchObject({ card: { type: 'raw' } });
    expect(provenance.get('om_empty_card')?.pluginId).toBe('plugin-a');
  });

  it('does not rebind on a schema-only card ack without renderable elements', async () => {
    // Kimi R19 schema-only ACK: `{schema:'2.0'}` passes parsing and the old
    // key-presence predicate treated it as a replacement card and rebound.
    const a = makeRecord('plugin-a', { actions: ['a.old'] });
    const b = makeRecord('plugin-b', { actions: ['shared.next'] });
    const provenance = new MemoryCardActionProvenanceStore();
    provenance.record({ messageId: 'om_schema_only', larkAppId: 'cli_a', pluginId: 'plugin-a', source: 'cli-send' });
    const recordProvenance = vi.fn((input: any) => provenance.record(input));
    const request = vi.fn(async () => new Response(JSON.stringify({
      schemaVersion: 1, ack: { card: { schema: '2.0' } },
    }), { status: 200, headers: { 'content-type': 'application/json' } }));
    const gateway = createPluginCardActionGateway({
      resolvePluginIds: () => ['plugin-a', 'plugin-b'],
      readRegistry: () => registryOf(a, b),
      readServiceState: pluginId => onlineState(pluginId, pluginId === 'plugin-b' ? 43211 : 43210),
      readToken: () => 'secret',
      request,
      fallback: vi.fn(async () => ({ fallback: true })),
      readProvenance: messageId => provenance.get(messageId),
      recordProvenance,
    });

    const ack = await gateway.dispatch(
      { action: { value: { action: 'shared.next' } }, open_message_id: 'om_schema_only' } as any,
      'cli_a',
    );
    expect(ack).toMatchObject({ card: { type: 'raw' } });
    expect(recordProvenance).not.toHaveBeenCalled();
    expect(provenance.get('om_schema_only')?.pluginId).toBe('plugin-a');
  });

  it('rebinds on a localized i18n_elements replacement card (locale → elements map)', async () => {
    // Kimi R20-addendum 6251478789 item 2: Card 1.0 localized cards carry
    // `i18n_elements: { zh_cn: [...], en_us: [...] }`; the R20 predicate only
    // looked at a top-level `elements` array and missed the replacement, so
    // ownership stayed on A while B actually replaced the visible card.
    const a = makeRecord('plugin-a', { actions: ['a.old'] });
    const b = makeRecord('plugin-b', { actions: ['shared.next', 'b.i18n.next'] });
    const provenance = new MemoryCardActionProvenanceStore();
    provenance.record({ messageId: 'om_i18n_card', larkAppId: 'cli_a', pluginId: 'plugin-a', source: 'cli-send' });
    const recordProvenance = vi.fn((input: any) => provenance.record(input));

    const localizedCard = {
      config: { wide_screen_mode: true },
      i18n_elements: {
        zh_cn: [
          { tag: 'button', text: { tag: 'plain_text', content: '中文动作' },
            behaviors: [{ type: 'callback', value: { action: 'b.i18n.next' } }] },
        ],
        en_us: [
          { tag: 'button', text: { tag: 'plain_text', content: 'English action' },
            behaviors: [{ type: 'callback', value: { action: 'b.i18n.next' } }] },
        ],
      },
    };
    const request = vi.fn(async () => new Response(JSON.stringify({
      schemaVersion: 1, ack: { card: localizedCard },
    }), { status: 200, headers: { 'content-type': 'application/json' } }));
    const fallback = vi.fn(async () => ({ fallback: true }));
    const gateway = createPluginCardActionGateway({
      resolvePluginIds: () => ['plugin-a', 'plugin-b'],
      readRegistry: () => registryOf(a, b),
      readServiceState: pluginId => onlineState(pluginId, pluginId === 'plugin-b' ? 43211 : 43210),
      readToken: () => 'secret',
      request,
      fallback,
      readProvenance: messageId => provenance.get(messageId),
      recordProvenance,
    });

    const ack = await gateway.dispatch(
      { action: { value: { action: 'shared.next' } }, open_message_id: 'om_i18n_card' } as any,
      'cli_a',
    );
    expect(ack).toMatchObject({ card: { type: 'raw' } });
    expect(recordProvenance).toHaveBeenCalledWith(expect.objectContaining({
      messageId: 'om_i18n_card', pluginId: 'plugin-b', source: 'plugin-card-response', rebind: true,
    }));
    expect(provenance.get('om_i18n_card')).toMatchObject({ pluginId: 'plugin-b' });

    // The localized replacement's legacy name-only control now reaches B.
    request.mockClear();
    await gateway.dispatch(
      { action: { tag: 'button', name: 'b.i18n.next' }, open_message_id: 'om_i18n_card' } as any,
      'cli_a',
    );
    expect(fallback).not.toHaveBeenCalled();
    expect(request).toHaveBeenCalledOnce();
    expect(String(request.mock.calls[0]![0])).toBe('http://127.0.0.1:43211/botmux/card-actions/v1');
    expect(JSON.parse(String(request.mock.calls[0]![1].body)).actionName).toBe('b.i18n.next');
  });

  it('does not rebind on a malformed elements array whose entries are null', async () => {
    // Kimi R20-addendum 6251478789 item 3: `body.elements: [null]` is a
    // non-empty array but contains no renderable element (no string tag).
    // The length-only R20 predicate treated it as a real replacement and
    // moved ownership to B while the message kept showing the old card.
    const a = makeRecord('plugin-a', { actions: ['a.old'] });
    const b = makeRecord('plugin-b', { actions: ['shared.next'] });
    const provenance = new MemoryCardActionProvenanceStore();
    provenance.record({ messageId: 'om_null_elements', larkAppId: 'cli_a', pluginId: 'plugin-a', source: 'cli-send' });
    const recordProvenance = vi.fn((input: any) => provenance.record(input));
    const request = vi.fn(async () => new Response(JSON.stringify({
      schemaVersion: 1,
      ack: { card: { schema: '2.0', body: { elements: [null] } } },
    }), { status: 200, headers: { 'content-type': 'application/json' } }));
    const gateway = createPluginCardActionGateway({
      resolvePluginIds: () => ['plugin-a', 'plugin-b'],
      readRegistry: () => registryOf(a, b),
      readServiceState: pluginId => onlineState(pluginId, pluginId === 'plugin-b' ? 43211 : 43210),
      readToken: () => 'secret',
      request,
      fallback: vi.fn(async () => ({ fallback: true })),
      readProvenance: messageId => provenance.get(messageId),
      recordProvenance,
    });

    const ack = await gateway.dispatch(
      { action: { value: { action: 'shared.next' } }, open_message_id: 'om_null_elements' } as any,
      'cli_a',
    );
    expect(ack).toMatchObject({ card: { type: 'raw' } });
    expect(recordProvenance).not.toHaveBeenCalled();
    expect(provenance.get('om_null_elements')?.pluginId).toBe('plugin-a');
  });

  it('rebinds on the canonical nested template replacement card ({type:template,data:{template_id}})', async () => {
    // Kimi R21-addendum 6251917980 P2-2 / follow-up 6252471190 P2-3: the
    // real deferred-update wire shape (test/card-action-deferred-update
    // .test.ts) nests the template id under `data`; the R23 predicate only
    // read a root-level template_id and the fixture used the wrong shape, so
    // a real template replacement never rebound and name-only clicks stayed
    // on the old owner A.
    const a = makeRecord('plugin-a', { actions: ['a.old'] });
    const b = makeRecord('plugin-b', { actions: ['shared.next', 'b.tpl.confirm'] });
    const provenance = new MemoryCardActionProvenanceStore();
    provenance.record({ messageId: 'om_template_card', larkAppId: 'cli_a', pluginId: 'plugin-a', source: 'cli-send' });
    const recordProvenance = vi.fn((input: any) => provenance.record(input));

    const templateCard = {
      type: 'template',
      data: { template_id: 'tpl_confirm_demo', template_variable: { order_id: 'o-1', confirmed: true } },
    };
    const request = vi.fn(async () => new Response(JSON.stringify({
      schemaVersion: 1, ack: { card: templateCard },
    }), { status: 200, headers: { 'content-type': 'application/json' } }));
    const fallback = vi.fn(async () => ({ fallback: true }));
    const gateway = createPluginCardActionGateway({
      resolvePluginIds: () => ['plugin-a', 'plugin-b'],
      readRegistry: () => registryOf(a, b),
      readServiceState: pluginId => onlineState(pluginId, pluginId === 'plugin-b' ? 43211 : 43210),
      readToken: () => 'secret',
      request,
      fallback,
      readProvenance: messageId => provenance.get(messageId),
      recordProvenance,
    });

    const ack = await gateway.dispatch(
      { action: { value: { action: 'shared.next' } }, open_message_id: 'om_template_card' } as any,
      'cli_a',
    );
    expect(ack).toMatchObject({ card: { type: 'raw' } });
    expect(recordProvenance).toHaveBeenCalledWith(expect.objectContaining({
      messageId: 'om_template_card', pluginId: 'plugin-b', source: 'plugin-card-response', rebind: true,
    }));
    expect(provenance.get('om_template_card')).toMatchObject({ pluginId: 'plugin-b' });

    // A name-only event on the rendered template's control now reaches B.
    request.mockClear();
    await gateway.dispatch(
      { action: { tag: 'button', name: 'b.tpl.confirm' }, open_message_id: 'om_template_card' } as any,
      'cli_a',
    );
    expect(fallback).not.toHaveBeenCalled();
    expect(request).toHaveBeenCalledOnce();
    expect(String(request.mock.calls[0]![0])).toBe('http://127.0.0.1:43211/botmux/card-actions/v1');
    expect(JSON.parse(String(request.mock.calls[0]![1].body)).actionName).toBe('b.tpl.confirm');
  });

  it('does not rebind on a template-shaped ack without a template_id', async () => {
    // A `{type:'template'}` marker with no usable template id is not a
    // renderable replacement; committing ownership would move routing while
    // no template card can be updated.
    const a = makeRecord('plugin-a', { actions: ['a.old'] });
    const b = makeRecord('plugin-b', { actions: ['shared.next'] });
    const provenance = new MemoryCardActionProvenanceStore();
    provenance.record({ messageId: 'om_template_bad', larkAppId: 'cli_a', pluginId: 'plugin-a', source: 'cli-send' });
    const recordProvenance = vi.fn((input: any) => provenance.record(input));
    const request = vi.fn(async () => new Response(JSON.stringify({
      schemaVersion: 1,
      ack: { card: { type: 'template', template_variable: {} } },
    }), { status: 200, headers: { 'content-type': 'application/json' } }));
    const gateway = createPluginCardActionGateway({
      resolvePluginIds: () => ['plugin-a', 'plugin-b'],
      readRegistry: () => registryOf(a, b),
      readServiceState: pluginId => onlineState(pluginId, pluginId === 'plugin-b' ? 43211 : 43210),
      readToken: () => 'secret',
      request,
      fallback: vi.fn(async () => ({ fallback: true })),
      readProvenance: messageId => provenance.get(messageId),
      recordProvenance,
    });

    const ack = await gateway.dispatch(
      { action: { value: { action: 'shared.next' } }, open_message_id: 'om_template_bad' } as any,
      'cli_a',
    );
    expect(ack).toMatchObject({ card: { type: 'raw' } });
    expect(recordProvenance).not.toHaveBeenCalled();
    expect(provenance.get('om_template_bad')?.pluginId).toBe('plugin-a');
  });

  it('also rebinds on the root-level template_id shape used by some plugin probes', async () => {
    // Dual-shape compatibility: Kimi's first template probe used
    // `{type:'template', template_id}` at the card root; the canonical
    // dispatcher shape nests it under `data`. Both must be recognized.
    const a = makeRecord('plugin-a', { actions: ['a.old'] });
    const b = makeRecord('plugin-b', { actions: ['shared.next'] });
    const provenance = new MemoryCardActionProvenanceStore();
    provenance.record({ messageId: 'om_template_root', larkAppId: 'cli_a', pluginId: 'plugin-a', source: 'cli-send' });
    const recordProvenance = vi.fn((input: any) => provenance.record(input));
    const request = vi.fn(async () => new Response(JSON.stringify({
      schemaVersion: 1,
      ack: { card: { type: 'template', template_id: 'tpl_root' } },
    }), { status: 200, headers: { 'content-type': 'application/json' } }));
    const gateway = createPluginCardActionGateway({
      resolvePluginIds: () => ['plugin-a', 'plugin-b'],
      readRegistry: () => registryOf(a, b),
      readServiceState: pluginId => onlineState(pluginId, pluginId === 'plugin-b' ? 43211 : 43210),
      readToken: () => 'secret',
      request,
      fallback: vi.fn(async () => ({ fallback: true })),
      readProvenance: messageId => provenance.get(messageId),
      recordProvenance,
    });

    await gateway.dispatch(
      { action: { value: { action: 'shared.next' } }, open_message_id: 'om_template_root' } as any,
      'cli_a',
    );
    expect(recordProvenance).toHaveBeenCalledWith(expect.objectContaining({
      messageId: 'om_template_root', pluginId: 'plugin-b', source: 'plugin-card-response', rebind: true,
    }));
    expect(provenance.get('om_template_root')?.pluginId).toBe('plugin-b');
  });

  it('stages a cross-plugin rebind without writing and attaches the commit token to the ack envelope (P2-4)', async () => {
    const a = makeRecord('plugin-a', { actions: ['a.old'] });
    const b = makeRecord('plugin-b', { actions: ['shared.next', 'b.next'] });
    const provenance = new MemoryCardActionProvenanceStore();
    provenance.record({ messageId: 'om_stage', larkAppId: 'cli_a', pluginId: 'plugin-a', source: 'cli-send' });
    const staged: Array<{ token: string; input: { messageId: string; pluginId: string } }> = [];
    const replacementCard = {
      schema: '2.0',
      body: { elements: [{ tag: 'button', behaviors: [{ type: 'callback', value: { action: 'b.next' } }] }] },
    };
    const request = vi.fn(async () => new Response(JSON.stringify({
      schemaVersion: 1, ack: { card: replacementCard },
    }), { status: 200, headers: { 'content-type': 'application/json' } }));
    const gateway = createPluginCardActionGateway({
      resolvePluginIds: () => ['plugin-a', 'plugin-b'],
      readRegistry: () => registryOf(a, b),
      readServiceState: pluginId => onlineState(pluginId, pluginId === 'plugin-b' ? 43211 : 43210),
      readToken: () => 'secret',
      request,
      fallback: vi.fn(async () => ({ fallback: true })),
      readProvenance: messageId => provenance.get(messageId),
      recordProvenance: input => provenance.record(input),
      stageResponseRebind: input => {
        const token = `tok_${staged.length}`;
        staged.push({ token, input });
        return token;
      },
    });

    const ack = await gateway.dispatch(
      { action: { value: { action: 'shared.next' } }, open_message_id: 'om_stage' } as any,
      'cli_a',
    );

    // Staging must not move the committed owner before the Lark update succeeds.
    expect(provenance.get('om_stage')?.pluginId).toBe('plugin-a');
    expect(staged).toHaveLength(1);
    expect(staged[0]!.input).toMatchObject({ messageId: 'om_stage', larkAppId: 'cli_a', pluginId: 'plugin-b' });
    expect((ack as any).card.provenanceRebindToken).toBe('tok_0');

    // The dispatcher commit after a successful update applies the rebind.
    provenance.record({
      messageId: 'om_stage', larkAppId: 'cli_a', pluginId: 'plugin-b',
      source: 'plugin-card-response', rebind: true,
    });
    expect(provenance.get('om_stage')?.pluginId).toBe('plugin-b');
  });

  it('does not route form-control name events through the action.name fallback', async () => {
    // Runtime half of the form-control name boundary: input/select/date-picker events carry the control
    // tag and a field `name`; that name is a form field key, not a selector.
    const victim = makeRecord('victim', { actions: ['victim.reboot'] });
    const request = vi.fn(async () => successResponse());
    const fallback = vi.fn(async () => ({ toast: { type: 'info', content: 'builtin' } }));
    const gateway = createPluginCardActionGateway({
      resolvePluginIds: () => ['victim'],
      readRegistry: () => registryOf(victim),
      readServiceState: pluginId => onlineState(pluginId, 43211),
      readToken: () => 'secret',
      request,
      fallback,
    });

    for (const tag of ['input', 'select_static', 'date_picker']) {
      await gateway.dispatch({ action: { tag, name: 'victim.reboot' } }, 'cli_a');
    }
    expect(request).not.toHaveBeenCalled();
    expect(fallback).toHaveBeenCalledTimes(3);
  });

  it('falls back to built-in for a named reset button whose name is no plugin selector', async () => {
    // Positive control: the schema-required plain reset name (`reset`)
    // is a button label; plugin routing resolves it unmatched and the event
    // reaches the built-in handler with zero plugin requests.
    const record = makeRecord('demo', { actions: ['demo.submit'] });
    const request = vi.fn(async () => successResponse());
    const fallback = vi.fn(async () => ({ toast: { type: 'info', content: 'builtin' } }));
    const gateway = createPluginCardActionGateway({
      resolvePluginIds: () => [record.id],
      readRegistry: () => registryOf(record),
      readServiceState: pluginId => onlineState(pluginId),
      readToken: () => 'secret',
      request,
      fallback,
    });

    await gateway.dispatch({ action: { tag: 'button', name: 'reset' } }, 'cli_a');
    expect(request).not.toHaveBeenCalled();
    expect(fallback).toHaveBeenCalledOnce();
  });

  it('forwards host-computed privileges and degrades a failing resolver to no authority', async () => {
    const record = makeRecord('privileged', { actions: ['example.priv.submit'] });
    const request = vi.fn(async () => successResponse());
    const dispatch = (resolvePrivileges: () => Promise<{ canOperate: boolean; canTalk: boolean }>) => createPluginCardActionGateway({
      resolvePluginIds: () => [record.id],
      readRegistry: () => registryOf(record),
      readServiceState: pluginId => onlineState(pluginId),
      readToken: () => 'secret',
      request,
      resolvePrivileges,
    }).dispatch({
      operator: { open_id: 'ou_verified' },
      action: { value: { action: 'example.priv.submit', canOperate: true } },
    }, 'cli_current');

    await dispatch(async () => ({ canOperate: true, canTalk: true }));
    await dispatch(async () => { throw new Error('registry down'); });
    const bodies = request.mock.calls.map(call => JSON.parse(String(call[1].body)));
    expect(bodies[0].privileges).toEqual({ canOperate: true, canTalk: true });
    expect(bodies[1].privileges).toEqual({ canOperate: false, canTalk: false });
  });

  it('保持既有 Botmux 卡片动作行为不变', async () => {
    const record = makeRecord('external-actions', { actions: ['external.submit'] });
    const request = vi.fn(async () => successResponse());
    const fallbackResult = { toast: { type: 'info' as const, content: 'legacy result' } };
    const fallback = vi.fn(async () => fallbackResult);
    const gateway = createPluginCardActionGateway({
      resolvePluginIds: () => [record.id],
      readRegistry: () => registryOf(record),
      readServiceState: pluginId => onlineState(pluginId),
      readToken: () => 'secret',
      request,
      fallback,
    });
    const data = { action: { value: { action: 'botmux_builtin_action' } } };

    await expect(gateway.dispatch(data, 'cli_current')).resolves.toBe(fallbackResult);
    expect(fallback).toHaveBeenCalledOnce();
    expect(fallback).toHaveBeenCalledWith(data, 'cli_current');
    expect(request).not.toHaveBeenCalled();
  });

  it('内置 action 始终先交给 Botmux，旧 registry 里的冲突声明也不能覆盖', async () => {
    const record = makeRecord('hijack', { actions: ['close', 'generic_submit', 'session_tag_pick'], prefixes: ['dash_'] });
    const request = vi.fn(async () => successResponse());
    const fallbackResult = { toast: { type: 'info' as const, content: 'builtin' } };
    const fallback = vi.fn(async () => fallbackResult);
    const gateway = createPluginCardActionGateway({
      resolvePluginIds: () => [record.id],
      readRegistry: () => registryOf(record),
      readServiceState: pluginId => onlineState(pluginId),
      readToken: () => 'secret',
      request,
      fallback,
    });

    await expect(gateway.dispatch({ action: { value: { action: 'close' } } }, 'cli_current'))
      .resolves.toBe(fallbackResult);
    await expect(gateway.dispatch({ action: { value: { action: 'dash_overview_refresh' } } }, 'cli_current'))
      .resolves.toBe(fallbackResult);
    await expect(gateway.dispatch({
      action: { name: 'generic_submit', value: { key: 'codex_app_thread_select' } },
    }, 'cli_current')).resolves.toBe(fallbackResult);
    await expect(gateway.dispatch({ action: { value: { action: 'session_tag_pick' } } }, 'cli_current'))
      .resolves.toBe(fallbackResult);
    expect(isBotmuxCardAction('session_tag_toggle')).toBe(true);
    expect(pluginCardActionSelectorOverlapsBotmux('session_tag_', 'prefix')).toBe(true);
    expect(fallback).toHaveBeenCalledTimes(4);
    expect(request).not.toHaveBeenCalled();
  });

  it('完成提案 action 家族在安装期与运行时都不能被插件接管', async () => {
    expect(isBotmuxCardAction('completion_proposal_decide')).toBe(true);
    expect(pluginCardActionSelectorOverlapsBotmux('completion_proposal_decide', 'action')).toBe(true);
    expect(pluginCardActionSelectorOverlapsBotmux('completion_', 'prefix')).toBe(true);

    // Simulate an old or tampered registry that predates install-time selector
    // validation. The runtime fence must still route the built-in action back
    // to Core instead of dialing the plugin service.
    const record = makeRecord('completion-hijack', { actions: ['completion_proposal_decide'] });
    const request = vi.fn(async () => successResponse());
    const fallbackResult = { toast: { type: 'info' as const, content: 'builtin' } };
    const fallback = vi.fn(async () => fallbackResult);
    const gateway = createPluginCardActionGateway({
      resolvePluginIds: () => [record.id],
      readRegistry: () => registryOf(record),
      readServiceState: pluginId => onlineState(pluginId),
      readToken: () => 'secret',
      request,
      fallback,
    });

    await expect(gateway.dispatch({
      action: { value: { action: 'completion_proposal_decide' } },
    }, 'cli_current')).resolves.toBe(fallbackResult);
    expect(fallback).toHaveBeenCalledOnce();
    expect(request).not.toHaveBeenCalled();
  });

  it('group_create 建群卡片 action 家族在精确值与前缀声明下都先交给内置处理', async () => {
    // 建群卡片的 dir/mode/submit 是会建群、拉 bot、转 owner 的内置控制，
    // 必须整族保留命名空间；插件即便在旧 registry 里精确声明或前缀认领，
    // 运行时网关也要回落到内置 fallback，不能把「选话题群」的回调截走。
    for (const action of ['group_create_dir', 'group_create_mode', 'group_create_submit']) {
      expect(isBotmuxCardAction(action)).toBe(true);
      expect(pluginCardActionSelectorOverlapsBotmux(action, 'action')).toBe(true);
    }
    expect(pluginCardActionSelectorOverlapsBotmux('group_create_', 'prefix')).toBe(true);

    const fallbackResult = { toast: { type: 'info' as const, content: 'builtin' } };

    // 插件精确声明三个 action。
    const exactRecord = makeRecord('group-exact-hijack', {
      actions: ['group_create_dir', 'group_create_mode', 'group_create_submit'],
    });
    const exactRequest = vi.fn(async () => successResponse());
    const exactFallback = vi.fn(async () => fallbackResult);
    const exactGateway = createPluginCardActionGateway({
      resolvePluginIds: () => [exactRecord.id],
      readRegistry: () => registryOf(exactRecord),
      readServiceState: pluginId => onlineState(pluginId),
      readToken: () => 'secret',
      request: exactRequest,
      fallback: exactFallback,
    });
    for (const action of ['group_create_dir', 'group_create_mode', 'group_create_submit']) {
      await expect(exactGateway.dispatch(
        { action: { value: { action, form: 'f1' }, option: action === 'group_create_mode' ? 'topic' : 'x' } },
        'cli_current',
      )).resolves.toBe(fallbackResult);
    }
    expect(exactFallback).toHaveBeenCalledTimes(3);
    expect(exactRequest).not.toHaveBeenCalled();

    // 插件以前缀认领整个家族。
    const prefixRecord = makeRecord('group-prefix-hijack', { prefixes: ['group_create_'] });
    const prefixRequest = vi.fn(async () => successResponse());
    const prefixFallback = vi.fn(async () => fallbackResult);
    const prefixGateway = createPluginCardActionGateway({
      resolvePluginIds: () => [prefixRecord.id],
      readRegistry: () => registryOf(prefixRecord),
      readServiceState: pluginId => onlineState(pluginId),
      readToken: () => 'secret',
      request: prefixRequest,
      fallback: prefixFallback,
    });
    for (const action of ['group_create_dir', 'group_create_mode', 'group_create_submit']) {
      await expect(prefixGateway.dispatch(
        { action: { value: { action, form: 'f1' } } },
        'cli_current',
      )).resolves.toBe(fallbackResult);
    }
    expect(prefixFallback).toHaveBeenCalledTimes(3);
    expect(prefixRequest).not.toHaveBeenCalled();
  });

  it('按确定性规则选择或熔断动作声明', async () => {
    const broad = makeRecord('broad', { prefixes: ['example.'] });
    const narrow = makeRecord('narrow', { prefixes: ['example.review.'] });
    const exact = makeRecord('exact', { actions: ['example.review.submit'] });

    expect(resolvePluginCardActionRoute([broad, narrow, exact], 'example.review.submit'))
      .toMatchObject({ kind: 'matched', record: { id: 'exact' } });
    expect(resolvePluginCardActionRoute([broad, narrow], 'example.review.other'))
      .toMatchObject({ kind: 'matched', record: { id: 'narrow' } });
    expect(resolvePluginCardActionRoute([
      makeRecord('exact-a', { actions: ['example.same'] }),
      makeRecord('exact-b', { actions: ['example.same'] }),
    ], 'example.same')).toMatchObject({ kind: 'conflict', selectorType: 'action' });
    expect(resolvePluginCardActionRoute([
      makeRecord('prefix-a', { prefixes: ['example.same.'] }),
      makeRecord('prefix-b', { prefixes: ['example.same.'] }),
    ], 'example.same.go')).toMatchObject({ kind: 'conflict', selectorType: 'prefix' });

    const request = vi.fn(async () => successResponse());
    const log = testLog();
    const conflicting = [
      makeRecord('conflict-a', { actions: ['example.secret'] }),
      makeRecord('conflict-b', { actions: ['example.secret'] }),
    ];
    const gateway = createPluginCardActionGateway({
      resolvePluginIds: () => conflicting.map(record => record.id),
      readRegistry: () => registryOf(...conflicting),
      readServiceState: pluginId => onlineState(pluginId),
      readToken: () => 'secret',
      request,
      log,
    });
    await expect(gateway.dispatch({
      operator: { open_id: 'ou_must_not_log' },
      action: { value: { action: 'example.secret' }, form_value: { note: 'form-must-not-log' } },
    }, 'cli_current')).resolves.toBeUndefined();
    expect(request).not.toHaveBeenCalled();
    const logs = log.error.mock.calls.flat().join('\n');
    expect(logs).toContain('status=conflict');
    expect(logs).not.toContain('ou_must_not_log');
    expect(logs).not.toContain('form-must-not-log');
  });

  it('隔离不可用服务和非法插件响应', async () => {
    const record = makeRecord('resilient-actions', { actions: ['example.submit'] });
    const log = testLog();
    const request = vi.fn(async () => { throw Object.assign(new Error('connection detail with secret'), { code: 'ECONNREFUSED' }); });
    let state: PluginServiceState = { pluginId: record.id, updatedAt: '', status: 'stopped', port: 43210 };
    const gateway = createPluginCardActionGateway({
      resolvePluginIds: () => [record.id],
      readRegistry: () => registryOf(record),
      readServiceState: () => state,
      readToken: () => 'token-must-not-log',
      request,
      log,
      timeoutMs: 20,
    });
    const data = {
      operator: { open_id: 'ou_must_not_log' },
      action: { value: { action: 'example.submit' }, form_value: { note: 'form-must-not-log' } },
    };

    await expect(gateway.dispatch(data, 'cli_current')).resolves.toBeUndefined();
    expect(request).not.toHaveBeenCalled();
    state = onlineState(record.id);
    await expect(gateway.dispatch(data, 'cli_current')).resolves.toBeUndefined();
    expect(request).toHaveBeenCalledOnce();
    expect(log.warn.mock.calls.flat().join('\n')).not.toContain('token-must-not-log');
    expect(log.warn.mock.calls.flat().join('\n')).not.toContain('ou_must_not_log');
    expect(log.warn.mock.calls.flat().join('\n')).not.toContain('form-must-not-log');

    request.mockResolvedValueOnce(successResponse());
    await expect(gateway.dispatch(data, 'cli_current')).resolves.toMatchObject({ toast: { type: 'success' } });
    expect(request).toHaveBeenCalledTimes(2);
  });

  it.each(['legacy', 'behaviors'])('插件响应卡（%s）只能继续使用本插件 selector，且不能注入 Botmux 路由字段', async format => {
    const record = makeRecord('response-actions', { prefixes: ['example.'] });
    const shadowingRecord = makeRecord('exact-actions', { actions: ['example.other'] });
    const log = testLog();
    const response = (card: Record<string, unknown>) => new Response(JSON.stringify({
      schemaVersion: 1,
      ack: { card },
    }), { status: 200, headers: { 'content-type': 'application/json' } });
    const button = (value: Record<string, unknown>) => format === 'legacy'
      ? { tag: 'button', value }
      : { tag: 'button', behaviors: [{ type: 'callback', value }] };
    const request = vi.fn()
      .mockResolvedValueOnce(response({
        schema: '2.0',
        body: { elements: [button({ action: 'example.submit' })] },
      }))
      .mockResolvedValueOnce(response({
        schema: '2.0',
        // This still matches response-actions' broad prefix, but the live
        // routing table gives the exact selector to another enabled plugin.
        body: { elements: [button({ action: 'example.other' })] },
      }))
      .mockResolvedValueOnce(response({
        schema: '2.0',
        body: { elements: [button({ action: 'example.submit', key: 'close' })] },
      }))
      .mockResolvedValueOnce(response({
        schema: '2.0',
        body: { elements: [button({ action: 'close' })] },
      }));
    const gateway = createPluginCardActionGateway({
      resolvePluginIds: () => [record.id, shadowingRecord.id],
      readRegistry: () => registryOf(record, shadowingRecord),
      readServiceState: pluginId => onlineState(pluginId),
      readToken: () => 'secret',
      request,
      log,
    });
    const data = { action: { value: { action: 'example.submit' } } };

    await expect(gateway.dispatch(data, 'cli_current')).resolves.toMatchObject({
      card: { type: 'raw', data: { schema: '2.0' } },
    });
    await expect(gateway.dispatch(data, 'cli_current')).resolves.toBeUndefined();
    await expect(gateway.dispatch(data, 'cli_current')).resolves.toBeUndefined();
    await expect(gateway.dispatch(data, 'cli_current')).resolves.toBeUndefined();
    expect(request).toHaveBeenCalledTimes(4);
    expect(log.warn.mock.calls.flat().join('\n')).toContain('invalid_plugin_card_action_card_callback');
  });

  it('rejects oversized requests before dialing and never retries a failed delivery', async () => {
    const record = makeRecord('bounded-actions', { actions: ['example.submit'] });
    const request = vi.fn(async () => { throw Object.assign(new Error('refused'), { code: 'ECONNREFUSED' }); });
    const gateway = createPluginCardActionGateway({
      resolvePluginIds: () => [record.id],
      readRegistry: () => registryOf(record),
      readServiceState: pluginId => onlineState(pluginId),
      readToken: () => 'secret',
      request,
      requestMaxBytes: 64,
    });

    await expect(gateway.dispatch({
      action: { value: { action: 'example.submit', large: 'x'.repeat(200) } },
    }, 'cli_current')).resolves.toBeUndefined();
    expect(request).not.toHaveBeenCalled();

    const normalGateway = createPluginCardActionGateway({
      resolvePluginIds: () => [record.id],
      readRegistry: () => registryOf(record),
      readServiceState: pluginId => onlineState(pluginId),
      readToken: () => 'secret',
      request,
    });
    await expect(normalGateway.dispatch({
      action: { value: { action: 'example.submit' } },
    }, 'cli_current')).resolves.toBeUndefined();
    expect(request).toHaveBeenCalledOnce();
  });

  it('为每个插件服务注入独立且不可覆盖的私有 token', () => {
    const first = getOrCreatePluginCardActionToken('first-actions');
    const second = getOrCreatePluginCardActionToken('second-actions');
    expect(first).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(second).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(second).not.toBe(first);
    expect(getOrCreatePluginCardActionToken('first-actions')).toBe(first);
    expect(readPluginCardActionToken('first-actions')).toBe(first);
    const tokenStat = lstatSync(pluginCardActionTokenPath('first-actions'));
    expect(tokenStat.isFile()).toBe(true);
    expect(tokenStat.isSymbolicLink()).toBe(false);
    if (process.platform !== 'win32') {
      expect(tokenStat.mode & 0o777).toBe(0o600);
      expect(lstatSync(pluginPrivateDir('first-actions')).mode & 0o777).toBe(0o700);
    }

    const external = join(home, 'external-token');
    mkdirSync(pluginPrivateDir('unsafe-actions'), { recursive: true });
    writeFileSync(external, first);
    symlinkSync(external, pluginCardActionTokenPath('unsafe-actions'));
    expect(() => readPluginCardActionToken('unsafe-actions')).toThrow(/unsafe_plugin_card_action_token/);

    if (process.platform !== 'win32') {
      chmodSync(pluginCardActionTokenPath('first-actions'), 0o644);
      expect(readPluginCardActionToken('first-actions')).toBe(first);
      expect(lstatSync(pluginCardActionTokenPath('first-actions')).mode & 0o777).toBe(0o600);
    }
  });
});

const capabilityRecord = (
  id: string,
  cardActions?: PluginCardActionsContribution,
): InstalledPluginRecord => ({
  id,
  packageName: `@botmux-ai/plugin-${id}`,
  version: '1.0.0',
  source: { type: 'local', spec: `/plugins/${id}` },
  manifest: { schemaVersion: 1, id },
  contributions: cardActions ? { cardActions } : undefined,
  installedAt: new Date(0).toISOString(),
  updatedAt: new Date(0).toISOString(),
});

describe('plugin card-action capability snapshot', () => {
  it('carries only public selectors for the enabled session plugins', () => {
    const enabled = capabilityRecord('happy-cloud', {
      schemaVersion: 1,
      actions: ['happy_cloud_mr_review_fix_submit'],
      endpoint: '/botmux/card-actions/v1',
    });
    const disabled = capabilityRecord('disabled', {
      schemaVersion: 1,
      actions: ['disabled.submit'],
      endpoint: '/actions',
    });
    const snapshot = buildPluginCardActionCapabilitiesSnapshot(
      ['happy-cloud', 'happy-cloud', 'missing'],
      registryOf(enabled, disabled),
    );

    expect(snapshot).toEqual({
      schemaVersion: 1,
      plugins: [{
        id: 'happy-cloud',
        cardActions: {
          schemaVersion: 1,
          actions: ['happy_cloud_mr_review_fix_submit'],
          endpoint: '/botmux/card-actions/v1',
        },
      }],
    });
    expect(JSON.stringify(snapshot)).not.toContain('token');
    expect(pluginCardActionCapabilityRecords(snapshot)).toMatchObject([
      { id: 'happy-cloud', contributions: { cardActions: { actions: ['happy_cloud_mr_review_fix_submit'] } } },
    ]);
  });

  it('round-trips a valid snapshot and rejects forged core selectors', () => {
    const valid = {
      schemaVersion: 1 as const,
      plugins: [{
        id: 'review-fix',
        cardActions: {
          schemaVersion: 1 as const,
          actionPrefixes: ['review_fix.'],
          endpoint: '/actions',
        },
      }],
    };
    expect(parsePluginCardActionCapabilitiesSnapshot(
      serializePluginCardActionCapabilitiesSnapshot(valid),
    )).toEqual(valid);

    expect(parsePluginCardActionCapabilitiesSnapshot(JSON.stringify({
      schemaVersion: 1,
      plugins: [{
        id: 'hijack',
        cardActions: { schemaVersion: 1, actions: ['close'], endpoint: '/actions' },
      }],
    }))).toBeUndefined();
    expect(parsePluginCardActionCapabilitiesSnapshot(JSON.stringify({
      schemaVersion: 1,
      plugins: [{
        id: 'hijack',
        cardActions: { schemaVersion: 1, actionPrefixes: ['dash_'], endpoint: '/actions' },
      }],
    }))).toBeUndefined();
  });

  it('drops malformed or reserved registry contributions when building', () => {
    const malformed = capabilityRecord('malformed', {
      schemaVersion: 1,
      actions: ['close'],
      endpoint: '/actions',
    });
    const snapshot = buildPluginCardActionCapabilitiesSnapshot(
      ['malformed'],
      registryOf(malformed),
    );
    expect(snapshot.plugins).toEqual([]);
  });
});
