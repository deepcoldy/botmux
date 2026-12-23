import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { buildTurnRequestIdentity, buildLegacyTurnRequestIdentity } from '../src/core/turn-request-identity.js';
import { TurnSendLedger } from '../src/services/turn-send-ledger.js';
import { SqliteCardActionProvenanceStore } from '../src/core/plugins/card-action-provenance.js';
import { createPluginCardActionGateway } from '../src/core/plugins/card-actions/gateway.js';

/**
 * R9 P2-1 regression: a second plugin sending the same card in the same turn
 * must not inherit the first plugin's ledger message and rebind its provenance.
 *
 * Two layers are pinned:
 *  1. `pluginCardActionId` is part of the canonical turn identity, so A/B with
 *     different attributions are different ledger requests and both replay
 *     entry points (`replayOrThrow` early return and `execute` inside
 *     dispatchPrimary) refuse the replay with the fingerprint-mismatch error.
 *  2. Defense in depth: on the pre-R9 identity shape (no attribution
 *     dimension) the ledger does return A's message to B's replay; the
 *     provenance store then binds a message id to its FIRST owner immutably,
 *     rejects B's overwrite at both replay write points, and the real gateway
 *     keeps routing name-only clicks to the original sender.
 */
describe('buildTurnRequestIdentity plugin attribution dimension', () => {
  const base = {
    content: 'same-card-json',
    destination: { mode: 'lark-im', larkAppId: 'cli_a', sessionId: 'sess1', chatId: 'oc_1' },
    addressing: { mentions: [] },
    presentation: { customCard: true },
    controls: {},
    attachments: { images: [], files: [], videos: [] },
  };

  it('omits the attribution dimension for plain sends and stays deterministic', () => {
    const a = buildTurnRequestIdentity(base);
    const b = buildTurnRequestIdentity(base);
    expect(a).toBe(b);
    expect(a).not.toContain('pluginCardActionId');
    expect(buildTurnRequestIdentity({ ...base, pluginCardActionId: undefined })).toBe(a);
  });

  it('distinguishes two plugin attributions with otherwise identical requests', () => {
    const identityA = buildTurnRequestIdentity({ ...base, pluginCardActionId: 'plugin-a' });
    const identityB = buildTurnRequestIdentity({ ...base, pluginCardActionId: 'plugin-b' });
    expect(identityA).not.toBe(identityB);
    expect(identityA).toContain('"pluginCardActionId":"plugin-a"');
    expect(identityB).toContain('"pluginCardActionId":"plugin-b"');
  });

  it('pins the identity schema version split: current v2 with plugin dim, legacy v1 stripped', () => {
    const withPlugin = { ...base, pluginCardActionId: 'plugin-a' };
    const current = buildTurnRequestIdentity(withPlugin);
    const currentPlain = buildTurnRequestIdentity(base);
    const legacy = buildLegacyTurnRequestIdentity(withPlugin);
    // R14+: every current identity carries schema version 2 (with or without
    // the plugin dimension); the upgrade bridge only matches version-1
    // fingerprints, so a new-build plain send can never be misread as a
    // pre-upgrade legacy record (R13 plain→plugin collision gap).
    expect(current).toContain('"version":2');
    expect(currentPlain).toContain('"version":2');
    expect(legacy).toContain('"version":1');
    expect(legacy).not.toContain('pluginCardActionId');
    expect(current).not.toBe(legacy);
    expect(currentPlain).not.toBe(legacy);
    // The legacy string is canonical JSON over the v1 sections with the
    // plugin dimension stripped (key order is canonicalized internally).
    const parsedLegacy = JSON.parse(legacy) as Record<string, unknown>;
    expect(parsedLegacy.version).toBe(1);
    expect(parsedLegacy).not.toHaveProperty('pluginCardActionId');
    expect(parsedLegacy.content).toBe(base.content);
    expect(parsedLegacy.destination).toEqual(base.destination);
  });
});

describe('A/B same-card same-turn replay takeover (real ledger + sqlite + gateway)', () => {
  let dir: string | undefined;
  let store: SqliteCardActionProvenanceStore | undefined;

  afterEach(() => {
    try { store?.close(); } catch { /* already closed */ }
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  const identityFor = (pluginId: string | undefined) => buildTurnRequestIdentity({
    content: 'same-card-json-body',
    destination: { mode: 'lark-im', larkAppId: 'cli_a', sessionId: 'sess1', chatId: 'oc_1' },
    addressing: { mentions: [] },
    presentation: { customCard: true },
    controls: {},
    attachments: { images: [], files: [], videos: [] },
    pluginCardActionId: pluginId,
  });

  const makeGateway = (currentStore: SqliteCardActionProvenanceStore, requests: Array<{ url: string; actionName: string }>, fallback: { count: number }) => {
    const registry = {
      plugins: {
        'plugin-a': {
          id: 'plugin-a',
          contributions: { cardActions: { schemaVersion: 1, endpoint: '/botmux/card-actions/v1', actions: ['demo.pick'] } },
        },
        'plugin-b': {
          id: 'plugin-b',
          contributions: { cardActions: { schemaVersion: 1, endpoint: '/botmux/card-actions/v1', actions: ['victim.reboot'] } },
        },
      },
    } as any;
    return createPluginCardActionGateway({
      resolvePluginIds: () => ['plugin-a', 'plugin-b'],
      readRegistry: () => registry,
      readServiceState: (pluginId: string) => ({
        pluginId, status: 'online', port: pluginId === 'plugin-a' ? 43210 : 43211,
      }) as any,
      readToken: () => 'tok',
      request: async (url: string, init: any) => {
        requests.push({ url: String(url), actionName: JSON.parse(String(init?.body ?? '{}')).actionName });
        return new Response(JSON.stringify({ schemaVersion: 1, ack: {} }), {
          status: 200, headers: { 'content-type': 'application/json' },
        });
      },
      fallback: async () => { fallback.count += 1; return { fallback: true }; },
      readProvenance: messageId => currentStore.get(messageId),
      recordProvenance: input => currentStore.record(input),
      log: { info() {}, warn() {}, error() {} },
    });
  };

  it('separates A/B at the ledger identity layer', async () => {
    dir = mkdtempSync(join(tmpdir(), 'pr4872-replay-identity-'));
    const ledger = new TurnSendLedger(join(dir, 'turn-ledger'));
    const key = { larkAppId: 'cli_a', sessionId: 'sess1', turnId: 'turn-identity' };
    const identityA = identityFor('plugin-a');
    const identityB = identityFor('plugin-b');

    const first = await ledger.execute(key, 'final', identityA, async () => 'om_identity', {});
    expect(first).toEqual({ messageId: 'om_identity', replayed: false });

    // Early replay return path (cli.ts replayOrThrow block): B is refused.
    await expect(ledger.replayOrThrow(key, 'final', identityB)).rejects.toThrow(/与已投递请求不同/);

    // Main dispatchPrimary -> execute path: B is refused before dispatch.
    const mustNotDispatch = vi.fn(async () => 'om_should_not_exist');
    await expect(
      ledger.execute(key, 'final', identityB, mustNotDispatch, {}),
    ).rejects.toThrow(/与已投递请求不同/);
    expect(mustNotDispatch).not.toHaveBeenCalled();

    // Same-plugin retry with the same identity still replays safely.
    const retry = await ledger.replayOrThrow(key, 'final', identityA);
    expect(retry).toMatchObject({ messageId: 'om_identity', replayed: true });
  });

  it('rejects the takeover write on the legacy colliding identity and keeps routing to A', async () => {
    dir = mkdtempSync(join(tmpdir(), 'pr4872-replay-takeover-'));
    const ledger = new TurnSendLedger(join(dir, 'turn-ledger'));
    store = SqliteCardActionProvenanceStore.open(join(dir, 'card-provenance.sqlite'));
    const key = { larkAppId: 'cli_a', sessionId: 'sess1', turnId: 'turn-collide' };
    // Pre-R9 identity shape: no plugin attribution dimension, so A and B share it.
    const legacyIdentity = identityFor(undefined);

    // Plugin A performs the real first delivery and owns the message binding.
    const first = await ledger.execute(key, 'final', legacyIdentity, async () => 'om_collide', {});
    expect(first.replayed).toBe(false);
    const bindA = store.record({
      messageId: 'om_collide', larkAppId: 'cli_a', pluginId: 'plugin-a', source: 'cli-send',
    });
    expect(bindA?.conflict).toBe(false);
    expect(store.get('om_collide')?.pluginId).toBe('plugin-a');

    // B's early-return replay write point: ledger returns A's message.
    const replay = await ledger.replayOrThrow(key, 'final', legacyIdentity);
    expect(replay?.messageId).toBe('om_collide');
    expect(replay?.replayed).toBe(true);
    const takeoverWrite = store.record({
      messageId: replay!.messageId, larkAppId: 'cli_a', pluginId: 'plugin-b', source: 'cli-send',
    });
    expect(takeoverWrite?.conflict).toBe(true);
    expect(takeoverWrite?.record.pluginId).toBe('plugin-a');
    expect(store.get('om_collide')?.pluginId).toBe('plugin-a');

    // B's main replay write point (execute returns replayed:true) is rejected too.
    const executeReplay = await ledger.execute(
      key, 'final', legacyIdentity, async () => { throw new Error('dispatch must not run on replay'); }, {},
    );
    expect(executeReplay.replayed).toBe(true);
    const secondTakeover = store.record({
      messageId: executeReplay.messageId, larkAppId: 'cli_a', pluginId: 'plugin-b', source: 'cli-send',
    });
    expect(secondTakeover?.conflict).toBe(true);
    expect(store.get('om_collide')?.pluginId).toBe('plugin-a');

    // Real gateway chain: the name-only click on the reused message still reaches A.
    const requests: Array<{ url: string; actionName: string }> = [];
    const fallback = { count: 0 };
    const gateway = makeGateway(store, requests, fallback);
    await gateway.dispatch({ action: { name: 'demo.pick' }, open_message_id: 'om_collide' } as any, 'cli_a');
    expect(fallback.count).toBe(0);
    expect(requests).toHaveLength(1);
    expect(requests[0]!.url).toBe('http://127.0.0.1:43210/botmux/card-actions/v1');
    expect(requests[0]!.actionName).toBe('demo.pick');
  });
});
