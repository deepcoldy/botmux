import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { state, MockClient } from './helpers/list-chat-bot-members-client.js';

vi.mock('../src/config.js', () => ({
  config: {
    session: {
      get dataDir() { return state.dataDir; },
    },
    chatBotDiscovery: {
      get listBotsApiEnabled() { return state.listBotsApiEnabled; },
      get listBotsApiTimeoutMs() { return state.listBotsApiTimeoutMs; },
    },
  },
}));

vi.mock('../src/utils/logger.js', () => ({
  logger: { info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

vi.mock('../src/utils/user-token.js', () => ({
  resolveUserToken: vi.fn(),
  resolveUserTokenWithScopes: vi.fn(),
}));

vi.mock('../src/bot-registry.js', () => ({
  loadBotConfigs: vi.fn(() => state.botConfigs),
  LARK_REQUEST_TIMEOUT_MS: 15_000,
  getBotClient: vi.fn((appId: string) => new MockClient({ appId })),
  getBotUploadClient: vi.fn((appId: string) => new MockClient({ appId })),
  createDetachedLarkClient: vi.fn((cfg: { larkAppId: string }) => new MockClient({ appId: cfg.larkAppId })),
  getAllBots: vi.fn(() => []),
  getBot: vi.fn(),
  formatLarkError: vi.fn(() => ''),
  LarkTransportDisabledError: class LarkTransportDisabledError extends Error {},
}));

vi.mock('@larksuiteoapi/node-sdk', () => ({
  LoggerLevel: { error: 4 },
  Client: MockClient,
}));

describe('listChatBotMembers', () => {
  afterEach(async () => {
    vi.useRealTimers();
    if (state.dataDir) {
      rmSync(state.dataDir, { recursive: true, force: true });
      state.dataDir = '';
    }
    state.listBotsApiEnabled = false;
    state.listBotsApiTimeoutMs = 3000;
    state.listBotsApiItems = undefined;
    state.listBotsApiError = undefined;
    state.listBotsApiPending = false;
    state.listBotsApiCode = 0;
    state.listBotsApiCalls = 0;
    state.botConfigs = [
      { larkAppId: 'cli_self', larkAppSecret: 's1', cliId: 'codex' },
      { larkAppId: 'cli_peer', larkAppSecret: 's2', cliId: 'codex' },
    ];
    state.inChatByAppId = {};
    state.inChatErrorByAppId = {};
    state.inChatPendingByAppId = {};
    state.inChatCodeByAppId = {};
    state.inChatCalls = [];
    const { __testOnly_resetAllBotClients } = await import('../src/im/lark/client.js');
    __testOnly_resetAllBotClients();
  });

  it('does not call /members/bots when the experimental flag is disabled', async () => {
    state.dataDir = mkdtempSync(join(tmpdir(), 'botmux-list-chat-bots-'));
    writeFileSync(join(state.dataDir, 'bots-info.json'), JSON.stringify([
      { larkAppId: 'cli_self', botOpenId: 'ou_self', botName: 'BotSelf', cliId: 'codex' },
    ]));

    const { listChatBotMembers } = await import('../src/im/lark/client.js');
    const bots = await listChatBotMembers('cli_self', 'oc_chat');

    expect(state.listBotsApiCalls).toBe(0);
    expect(bots.some(b => b.larkAppId === 'cli_self')).toBe(true);
  });

  it('keeps valid configured identities after malformed registry rows', async () => {
    state.dataDir = mkdtempSync(join(tmpdir(), 'botmux-list-chat-bots-'));
    writeFileSync(join(state.dataDir, 'bots-info.json'), JSON.stringify([
      null,
      42,
      'x',
      { larkAppId: 'cli_bad_number', botName: 42 },
      { larkAppId: 'cli_bad_object', botName: {} },
      { larkAppId: 'cli_bad_boolean', botName: true },
      { larkAppId: 'cli_self', botOpenId: 'ou_self', botName: 'BotSelf' },
      { larkAppId: 'cli_peer', botOpenId: 'ou_peer', botName: 'BotPeer' },
      { larkAppId: 'cli_peer', botOpenId: 'ou_garbled', botName: {} },
    ]));

    const { listChatBotMembers } = await import('../src/im/lark/client.js');
    const bots = await listChatBotMembers('cli_self', 'oc_chat');

    expect(bots).toEqual(expect.arrayContaining([
      expect.objectContaining({ larkAppId: 'cli_self', openId: 'ou_self', displayName: 'BotSelf' }),
      expect.objectContaining({ larkAppId: 'cli_peer', openId: 'ou_peer', displayName: 'BotPeer' }),
    ]));
  });

  it('strict current-members helper calls live /members/bots even when discovery fallback is disabled', async () => {
    state.dataDir = mkdtempSync(join(tmpdir(), 'botmux-list-chat-bots-'));
    state.listBotsApiEnabled = false;
    state.listBotsApiItems = [
      { bot_id: 'ou_live_peer', bot_name: 'Live Peer' },
    ];
    const now = Date.now();
    writeFileSync(join(state.dataDir, 'observed-bots-cli_self-oc_chat.json'), JSON.stringify({
      ou_stale_peer: { name: 'Stale Peer', source: 'introduce', firstSeenAt: now, lastSeenAt: now },
    }));

    const { listCurrentChatBotMembers } = await import('../src/im/lark/client.js');
    await expect(listCurrentChatBotMembers('cli_self', 'oc_chat')).resolves.toEqual([
      { openId: 'ou_live_peer', displayName: 'Live Peer' },
    ]);
    expect(state.listBotsApiCalls).toBe(1);
  });

  it('strict current-members helper fails closed and never returns observed fallback rows', async () => {
    state.dataDir = mkdtempSync(join(tmpdir(), 'botmux-list-chat-bots-'));
    state.listBotsApiError = new Error('gateway unavailable');
    const now = Date.now();
    writeFileSync(join(state.dataDir, 'observed-bots-cli_self-oc_chat.json'), JSON.stringify({
      ou_stale_peer: { name: 'Stale Peer', source: 'introduce', firstSeenAt: now, lastSeenAt: now },
    }));

    const { listCurrentChatBotMembers } = await import('../src/im/lark/client.js');
    await expect(listCurrentChatBotMembers('cli_self', 'oc_chat'))
      .rejects.toThrow('live_chat_bot_members_unavailable');
    expect(state.listBotsApiCalls).toBe(1);
  });

  it('resolves a stable app id to the receiver-scoped live open_id without cross-ref guessing', async () => {
    state.dataDir = mkdtempSync(join(tmpdir(), 'botmux-list-chat-bots-'));
    state.listBotsApiItems = [
      { bot_id: 'ou_peer_seen_by_receiver', bot_name: 'BotPeer' },
    ];
    writeFileSync(join(state.dataDir, 'bots-info.json'), JSON.stringify([
      { larkAppId: 'cli_self', botOpenId: 'ou_self_seen_by_self', botName: 'BotSelf' },
      { larkAppId: 'cli_peer', botOpenId: 'ou_peer_seen_by_peer', botName: 'BotPeer' },
    ]));
    writeFileSync(join(state.dataDir, 'bot-openids-cli_self.json'), JSON.stringify({
      BotPeer: 'ou_stale_cross_ref',
    }));

    const { resolveCurrentChatBotOpenIdsByLarkAppIds } = await import('../src/im/lark/client.js');
    await expect(resolveCurrentChatBotOpenIdsByLarkAppIds(
      'cli_self',
      'oc_chat',
      ['cli_peer'],
    )).resolves.toEqual({
      ok: true,
      mappings: [{ larkAppId: 'cli_peer', subjectOpenId: 'ou_peer_seen_by_receiver' }],
    });
    expect(state.listBotsApiCalls).toBe(1);
    expect(state.inChatCalls).toEqual(['cli_peer']);
  });

  it('fresh-loads a bot appended after the client cache was prewarmed without restarting the source daemon', async () => {
    state.dataDir = mkdtempSync(join(tmpdir(), 'botmux-list-chat-bots-'));
    state.botConfigs = [
      { larkAppId: 'cli_self', larkAppSecret: 's1', cliId: 'codex' },
    ];
    state.listBotsApiItems = [];
    writeFileSync(join(state.dataDir, 'bots-info.json'), JSON.stringify([
      { larkAppId: 'cli_self', botOpenId: 'ou_self', botName: 'BotSelf' },
    ]));

    const { resolveCurrentChatBotOpenIdsByLarkAppIds } = await import('../src/im/lark/client.js');
    // Prewarm the process cache while the target App does not exist.
    await expect(resolveCurrentChatBotOpenIdsByLarkAppIds('cli_self', 'oc_chat', ['cli_missing']))
      .resolves.toMatchObject({ ok: false, error: 'subject_lark_app_not_configured' });

    // Provisioning appends the target config and bot identity while the source
    // daemon remains alive. The next authorization-grade lookup must see it.
    state.botConfigs = [
      { larkAppId: 'cli_self', larkAppSecret: 's1', cliId: 'codex' },
      { larkAppId: 'cli_target', larkAppSecret: 's2', cliId: 'codex' },
    ];
    state.listBotsApiItems = [{ bot_id: 'ou_target_seen_by_self', bot_name: 'BotTarget' }];
    writeFileSync(join(state.dataDir, 'bots-info.json'), JSON.stringify([
      { larkAppId: 'cli_self', botOpenId: 'ou_self', botName: 'BotSelf' },
      { larkAppId: 'cli_target', botOpenId: 'ou_target_self', botName: 'BotTarget' },
    ]));

    await expect(resolveCurrentChatBotOpenIdsByLarkAppIds('cli_self', 'oc_chat', ['cli_target']))
      .resolves.toEqual({
        ok: true,
        mappings: [{ larkAppId: 'cli_target', subjectOpenId: 'ou_target_seen_by_self' }],
      });
    expect(state.inChatCalls).toEqual(['cli_target']);
  });

  it('rejects a same-name live row when the configured subject app is not in chat', async () => {
    state.dataDir = mkdtempSync(join(tmpdir(), 'botmux-list-chat-bots-'));
    state.listBotsApiItems = [{ bot_id: 'ou_untrusted_same_name', bot_name: 'BotPeer' }];
    state.inChatByAppId.cli_peer = false;
    writeFileSync(join(state.dataDir, 'bots-info.json'), JSON.stringify([
      { larkAppId: 'cli_peer', botOpenId: 'ou_peer_self', botName: 'BotPeer' },
    ]));

    const { resolveCurrentChatBotOpenIdsByLarkAppIds } = await import('../src/im/lark/client.js');
    await expect(resolveCurrentChatBotOpenIdsByLarkAppIds('cli_self', 'oc_chat', ['cli_peer']))
      .resolves.toMatchObject({
        ok: false,
        error: 'subject_lark_app_not_in_chat',
        invalidSubjectLarkAppIds: ['cli_peer'],
      });
  });

  it('fails closed when a strict bot_name has duplicate live rows or configured in-chat claimants', async () => {
    state.dataDir = mkdtempSync(join(tmpdir(), 'botmux-list-chat-bots-'));
    state.listBotsApiItems = [
      { bot_id: 'ou_peer_one', bot_name: 'BotPeer' },
      { bot_id: 'ou_peer_two', bot_name: 'BotPeer' },
    ];
    writeFileSync(join(state.dataDir, 'bots-info.json'), JSON.stringify([
      { larkAppId: 'cli_peer', botOpenId: 'ou_peer_self', botName: 'BotPeer' },
    ]));

    const { resolveCurrentChatBotOpenIdsByLarkAppIds, __testOnly_resetAllBotClients } = await import('../src/im/lark/client.js');
    await expect(resolveCurrentChatBotOpenIdsByLarkAppIds('cli_self', 'oc_chat', ['cli_peer']))
      .resolves.toMatchObject({ ok: false, error: 'subject_lark_app_ambiguous' });

    state.botConfigs = [
      { larkAppId: 'cli_self', larkAppSecret: 's1', cliId: 'codex' },
      { larkAppId: 'cli_peer', larkAppSecret: 's2', cliId: 'codex' },
      { larkAppId: 'cli_peer_clone', larkAppSecret: 's3', cliId: 'codex' },
    ];
    state.listBotsApiItems = [{ bot_id: 'ou_peer_one', bot_name: 'BotPeer' }];
    writeFileSync(join(state.dataDir, 'bots-info.json'), JSON.stringify([
      { larkAppId: 'cli_peer', botOpenId: 'ou_peer_self', botName: 'BotPeer' },
      { larkAppId: 'cli_peer_clone', botOpenId: 'ou_clone_self', botName: 'BotPeer' },
    ]));
    __testOnly_resetAllBotClients();

    await expect(resolveCurrentChatBotOpenIdsByLarkAppIds('cli_self', 'oc_chat', ['cli_peer']))
      .resolves.toMatchObject({ ok: false, error: 'subject_lark_app_ambiguous' });
    expect(state.inChatCalls.slice(-2).sort()).toEqual(['cli_peer', 'cli_peer_clone']);
  });

  it('fails closed when the configured app is_in_chat probe errors', async () => {
    state.dataDir = mkdtempSync(join(tmpdir(), 'botmux-list-chat-bots-'));
    state.listBotsApiItems = [{ bot_id: 'ou_peer_seen_by_receiver', bot_name: 'BotPeer' }];
    state.inChatErrorByAppId.cli_peer = new Error('subject API down');
    writeFileSync(join(state.dataDir, 'bots-info.json'), JSON.stringify([
      { larkAppId: 'cli_peer', botOpenId: 'ou_peer_self', botName: 'BotPeer' },
    ]));

    const { resolveCurrentChatBotOpenIdsByLarkAppIds } = await import('../src/im/lark/client.js');
    await expect(resolveCurrentChatBotOpenIdsByLarkAppIds('cli_self', 'oc_chat', ['cli_peer']))
      .resolves.toMatchObject({ ok: false, error: 'live_membership_unavailable' });
  });

  it('uses /members/bots as current-chat truth when enabled and does not resurrect stale observed rows', async () => {
    state.dataDir = mkdtempSync(join(tmpdir(), 'botmux-list-chat-bots-'));
    state.listBotsApiEnabled = true;
    state.listBotsApiItems = [
      { bot_id: 'ou_self_from_api', bot_name: 'BotSelf' },
      { bot_id: 'ou_peer_from_api', bot_name: 'BotPeer' },
    ];
    writeFileSync(join(state.dataDir, 'bots-info.json'), JSON.stringify([
      { larkAppId: 'cli_self', botOpenId: 'ou_self_self_view', botName: 'BotSelf', cliId: 'codex' },
      { larkAppId: 'cli_peer', botOpenId: 'ou_peer_self_view', botName: 'BotPeer', cliId: 'codex' },
    ]));
    const now = Date.now();
    writeFileSync(join(state.dataDir, 'observed-bots-cli_self-oc_chat.json'), JSON.stringify({
      ou_stale_peer: { name: 'StalePeer', source: 'introduce', firstSeenAt: now, lastSeenAt: now },
    }));

    const { listChatBotMembers } = await import('../src/im/lark/client.js');
    const bots = await listChatBotMembers('cli_self', 'oc_chat');

    expect(state.listBotsApiCalls).toBe(1);
    expect(bots.map(b => b.openId)).toEqual(['ou_self_from_api', 'ou_peer_from_api']);
    expect(bots.find(b => b.openId === 'ou_stale_peer')).toBeUndefined();
    expect(bots.find(b => b.openId === 'ou_peer_from_api')).toMatchObject({
      larkAppId: 'cli_peer',
      source: 'configured',
      mentionable: true,
      mentionSource: 'observed',
    });
  });

  it('retains cliId binding when members/bots succeeds without a registry display name', async () => {
    state.dataDir = mkdtempSync(join(tmpdir(), 'botmux-list-chat-bots-'));
    state.listBotsApiEnabled = true;
    state.botConfigs = [
      { larkAppId: 'cli_peer', larkAppSecret: 's2', cliId: 'BotPeer' },
    ];
    state.listBotsApiItems = [{ bot_id: 'ou_peer_live', bot_name: 'BotPeer' }];
    writeFileSync(join(state.dataDir, 'bots-info.json'), JSON.stringify([
      { larkAppId: 'cli_peer', botOpenId: null, botName: null },
    ]));

    const { listChatBotMembers } = await import('../src/im/lark/client.js');
    const bots = await listChatBotMembers('cli_self', 'oc_cli_id_binding');

    expect(bots).toEqual([expect.objectContaining({
      openId: 'ou_peer_live', larkAppId: 'cli_peer', name: 'BotPeer', source: 'configured',
    })]);
    expect(state.inChatCalls).toEqual(['cli_peer']);
  });

  it('marks the members/bots snapshot unreliable when any raw row is malformed (R10 finding #5)', async () => {
    state.dataDir = mkdtempSync(join(tmpdir(), 'botmux-list-chat-bots-'));
    state.listBotsApiEnabled = true;
    state.listBotsApiItems = [
      { bot_id: 'ou_good', bot_name: 'GoodBot' },
      { bot_id: 'ou_missing_name', bot_name: '' },
      { bot_id: '', bot_name: 'NoId' },
    ] as Array<{ bot_id: string; bot_name: string }>;
    writeFileSync(join(state.dataDir, 'bots-info.json'), JSON.stringify([
      { larkAppId: 'cli_self', botOpenId: 'ou_self', botName: 'BotSelf' },
    ]));

    const { listChatBotMembersWithStatus } = await import('../src/im/lark/client.js');
    const snap = await listChatBotMembersWithStatus('cli_self', 'oc_chat');

    expect(snap.reliable).toBe(false);
    // The well-formed rows are still returned; only the completeness flag drops.
    expect(snap.members.map(m => m.openId)).toEqual(['ou_good']);
  });

  it('does not name-bind duplicate same-name live rows to one configured app (R10 finding #2)', async () => {
    state.dataDir = mkdtempSync(join(tmpdir(), 'botmux-list-chat-bots-'));
    state.listBotsApiEnabled = true;
    state.botConfigs = [
      { larkAppId: 'cli_self', larkAppSecret: 's1', cliId: 'codex' },
      { larkAppId: 'cli_nova', larkAppSecret: 's3', cliId: 'nova-cli' },
    ];
    state.listBotsApiItems = [
      { bot_id: 'ou_nova_a', bot_name: 'Nova' },
      { bot_id: 'ou_nova_b', bot_name: 'Nova' },
    ];
    writeFileSync(join(state.dataDir, 'bots-info.json'), JSON.stringify([
      { larkAppId: 'cli_self', botOpenId: 'ou_self', botName: 'BotSelf' },
      { larkAppId: 'cli_nova', botOpenId: 'ou_nova_self_view', botName: 'Nova' },
    ]));
    const { __testOnly_resetAllBotClients, listChatBotMembersWithStatus } = await import('../src/im/lark/client.js');
    __testOnly_resetAllBotClients();

    const snap = await listChatBotMembersWithStatus('cli_self', 'oc_chat');

    expect(snap.reliable).toBe(true);
    const novaRows = snap.members.filter(m => m.displayName === 'Nova');
    expect(novaRows).toHaveLength(2);
    // Both observer-scoped open_ids must NOT be attached to the single cli_nova
    // app by the shared name; name ambiguity stays unbound.
    expect(novaRows.map(m => m.larkAppId).sort()).toEqual(['', '']);
  });

  it('still binds a duplicate-name live row through the trusted open_id map (R10 finding #2 positive control)', async () => {
    state.dataDir = mkdtempSync(join(tmpdir(), 'botmux-list-chat-bots-'));
    state.listBotsApiEnabled = true;
    state.botConfigs = [
      { larkAppId: 'cli_self', larkAppSecret: 's1', cliId: 'codex' },
      { larkAppId: 'cli_nova', larkAppSecret: 's3', cliId: 'nova-cli' },
    ];
    state.listBotsApiItems = [
      { bot_id: 'ou_nova_cross', bot_name: 'Nova' },
      { bot_id: 'ou_nova_other', bot_name: 'Nova' },
    ];
    writeFileSync(join(state.dataDir, 'bots-info.json'), JSON.stringify([
      { larkAppId: 'cli_self', botOpenId: 'ou_self', botName: 'BotSelf' },
      { larkAppId: 'cli_nova', botOpenId: 'ou_nova_self_view', botName: 'Nova' },
    ]));
    // Observer-scoped cross-ref learned from mention events: the trusted handle.
    writeFileSync(join(state.dataDir, 'bot-openids-cli_self.json'), JSON.stringify({
      Nova: 'ou_nova_cross',
    }));
    const { __testOnly_resetAllBotClients, listChatBotMembersWithStatus } = await import('../src/im/lark/client.js');
    __testOnly_resetAllBotClients();

    const snap = await listChatBotMembersWithStatus('cli_self', 'oc_chat');

    const bound = snap.members.find(m => m.openId === 'ou_nova_cross');
    const other = snap.members.find(m => m.openId === 'ou_nova_other');
    expect(bound).toMatchObject({ larkAppId: 'cli_nova', mentionSource: 'cross-ref' });
    expect(other?.larkAppId ?? '').toBe('');
  });

  it('binds self by open_id when /members/bots display name drifts from bots-info, so self is not surfaced as a peer', async () => {
    state.dataDir = mkdtempSync(join(tmpdir(), 'botmux-list-chat-bots-'));
    state.listBotsApiEnabled = true;
    // /members/bots returns self under a drifted display name, but its
    // observer-scoped bot_id is self's self-view open_id (observer == self).
    state.listBotsApiItems = [
      { bot_id: 'ou_self', bot_name: 'BotSelf Renamed' },
    ];
    writeFileSync(join(state.dataDir, 'bots-info.json'), JSON.stringify([
      { larkAppId: 'cli_self', botOpenId: 'ou_self', botName: 'BotSelf', cliId: 'codex' },
    ]));

    const { listChatBotMembers } = await import('../src/im/lark/client.js');
    const bots = await listChatBotMembers('cli_self', 'oc_chat');

    expect(state.listBotsApiCalls).toBe(1);
    // Bound to self via open_id despite the name mismatch → caller can exclude
    // self by larkAppId instead of leaking it into <available_bots>.
    expect(bots.find(b => b.openId === 'ou_self')).toMatchObject({
      larkAppId: 'cli_self',
      source: 'configured',
      mentionSource: 'self',
    });
  });

  it('treats /members/bots items: [] as authoritative and does not fall back to observed rows', async () => {
    state.dataDir = mkdtempSync(join(tmpdir(), 'botmux-list-chat-bots-'));
    state.listBotsApiEnabled = true;
    state.listBotsApiItems = [];
    const now = Date.now();
    writeFileSync(join(state.dataDir, 'observed-bots-cli_self-oc_chat.json'), JSON.stringify({
      ou_external: { name: 'External', source: 'introduce', firstSeenAt: now, lastSeenAt: now },
    }));

    const { listChatBotMembers } = await import('../src/im/lark/client.js');
    const bots = await listChatBotMembers('cli_self', 'oc_chat');

    expect(state.listBotsApiCalls).toBe(1);
    expect(bots).toEqual([]);
  });

  it('bounds a hung legacy is_in_chat probe and keeps healthy local rows', async () => {
    vi.useFakeTimers();
    state.dataDir = mkdtempSync(join(tmpdir(), 'botmux-list-chat-bots-'));
    state.inChatPendingByAppId.cli_peer = true;
    writeFileSync(join(state.dataDir, 'bots-info.json'), JSON.stringify([
      { larkAppId: 'cli_self', botOpenId: 'ou_self', botName: 'BotSelf' },
      { larkAppId: 'cli_peer', botOpenId: 'ou_peer', botName: 'BotPeer' },
    ]));

    const { listChatBotMembersWithStatus } = await import('../src/im/lark/client.js');
    let settled = false;
    const pending = listChatBotMembersWithStatus('cli_self', 'oc_slow_peer');
    void pending.then(() => { settled = true; });
    await vi.advanceTimersByTimeAsync(3_000);

    expect(settled).toBe(true);
    await expect(pending).resolves.toMatchObject({
      reliable: false,
      members: [expect.objectContaining({ larkAppId: 'cli_self', displayName: 'BotSelf' })],
    });
    expect(state.inChatCalls.sort()).toEqual(['cli_peer', 'cli_self']);
  });

  it('reserves a bounded legacy fallback window when members/bots hangs', async () => {
    vi.useFakeTimers();
    state.dataDir = mkdtempSync(join(tmpdir(), 'botmux-list-chat-bots-'));
    state.listBotsApiEnabled = true;
    state.listBotsApiPending = true;
    writeFileSync(join(state.dataDir, 'bots-info.json'), JSON.stringify([
      { larkAppId: 'cli_self', botOpenId: 'ou_self', botName: 'BotSelf' },
      { larkAppId: 'cli_peer', botOpenId: 'ou_peer', botName: 'BotPeer' },
    ]));

    const { listChatBotMembersWithStatus } = await import('../src/im/lark/client.js');
    let settled = false;
    const pending = listChatBotMembersWithStatus('cli_self', 'oc_primary_timeout');
    void pending.then(() => { settled = true; });
    await vi.advanceTimersByTimeAsync(3_000);

    expect(settled).toBe(true);
    const snapshot = await pending;
    expect(snapshot.members.map(member => member.larkAppId).sort()).toEqual(['cli_peer', 'cli_self']);
    expect(state.inChatCalls.sort()).toEqual(['cli_peer', 'cli_self']);
    expect(state.listBotsApiCalls).toBe(1);
  });

  it('prefers members/bots, probes only bindable bots, and shares display reads', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-07-01T00:00:00Z'));
    state.dataDir = mkdtempSync(join(tmpdir(), 'botmux-list-chat-bots-'));
    state.listBotsApiEnabled = true;
    state.botConfigs = [
      { larkAppId: 'cli_self', larkAppSecret: 's1', cliId: 'codex' },
      { larkAppId: 'cli_peer', larkAppSecret: 's2', cliId: 'codex' },
      { larkAppId: 'cli_unrelated', larkAppSecret: 's3', cliId: 'other' },
    ];
    state.listBotsApiItems = [{ bot_id: 'ou_peer_live', bot_name: 'BotPeer' }];
    writeFileSync(join(state.dataDir, 'bots-info.json'), JSON.stringify([
      { larkAppId: 'cli_self', botOpenId: 'ou_self', botName: 'BotSelf' },
      { larkAppId: 'cli_peer', botOpenId: 'ou_peer_self', botName: 'BotPeer' },
      { larkAppId: 'cli_unrelated', botOpenId: 'ou_unrelated', botName: 'Unrelated' },
    ]));

    const { listChatBotMembersWithStatus } = await import('../src/im/lark/client.js');
    const read = () => listChatBotMembersWithStatus('cli_self', 'oc_display_cache', { cache: true });
    const [first, second] = await Promise.all([read(), read()]);

    expect(first.members).toEqual([expect.objectContaining({ openId: 'ou_peer_live', larkAppId: 'cli_peer' })]);
    expect(second).toEqual(first);
    expect(state.listBotsApiCalls).toBe(1);
    expect(state.inChatCalls).toEqual(['cli_peer']);

    await read();
    expect(state.listBotsApiCalls).toBe(1);
    expect(state.inChatCalls).toEqual(['cli_peer']);

    vi.setSystemTime(new Date('2026-07-01T00:00:16Z'));
    await read();
    expect(state.listBotsApiCalls).toBe(2);
    expect(state.inChatCalls).toEqual(['cli_peer', 'cli_peer']);
  });

  it('keeps strict lookups live and fail-closed when a display cache exists', async () => {
    state.dataDir = mkdtempSync(join(tmpdir(), 'botmux-list-chat-bots-'));
    state.listBotsApiEnabled = true;
    state.listBotsApiItems = [{ bot_id: 'ou_cached', bot_name: 'BotPeer' }];
    writeFileSync(join(state.dataDir, 'bots-info.json'), JSON.stringify([
      { larkAppId: 'cli_peer', botOpenId: 'ou_peer_self', botName: 'BotPeer' },
    ]));

    const { listChatBotMembersWithStatus } = await import('../src/im/lark/client.js');
    await listChatBotMembersWithStatus('cli_self', 'oc_strict_live', { cache: true });
    state.listBotsApiItems = [{ bot_id: 'ou_strict_live', bot_name: 'BotPeer' }];

    const strict = await listChatBotMembersWithStatus('cli_self', 'oc_strict_live', {
      strict: true,
      cache: true,
    });
    expect(strict.members.map(member => member.openId)).toEqual(['ou_strict_live']);
    expect(state.listBotsApiCalls).toBe(2);

    state.listBotsApiError = new Error('live lookup unavailable');
    await expect(listChatBotMembersWithStatus('cli_self', 'oc_strict_live', {
      strict: true,
      cache: true,
    })).rejects.toThrow('live members/bots lookup failed');
    expect(state.listBotsApiCalls).toBe(3);
  });

  it('caches /members/bots failures for 3 minutes before retrying and falls back to legacy discovery', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-06-30T00:00:00Z'));
    state.dataDir = mkdtempSync(join(tmpdir(), 'botmux-list-chat-bots-'));
    state.listBotsApiEnabled = true;
    state.listBotsApiError = new Error('gateway unavailable');
    writeFileSync(join(state.dataDir, 'bots-info.json'), JSON.stringify([
      { larkAppId: 'cli_self', botOpenId: 'ou_self', botName: 'BotSelf', cliId: 'codex' },
    ]));

    const { listChatBotMembers } = await import('../src/im/lark/client.js');
    await listChatBotMembers('cli_self', 'oc_chat');
    await listChatBotMembers('cli_self', 'oc_chat');

    expect(state.listBotsApiCalls).toBe(1);
    vi.setSystemTime(new Date('2026-06-30T00:03:01Z'));
    await listChatBotMembers('cli_self', 'oc_chat');
    expect(state.listBotsApiCalls).toBe(2);
  });

  it('does not cache non-zero /members/bots business errors as capability failures', async () => {
    state.dataDir = mkdtempSync(join(tmpdir(), 'botmux-list-chat-bots-'));
    state.listBotsApiEnabled = true;
    state.listBotsApiCode = 99992356;
    writeFileSync(join(state.dataDir, 'bots-info.json'), JSON.stringify([
      { larkAppId: 'cli_self', botOpenId: 'ou_self', botName: 'BotSelf', cliId: 'codex' },
    ]));

    const { listChatBotMembers } = await import('../src/im/lark/client.js');
    await listChatBotMembers('cli_self', 'oc_bad');
    await listChatBotMembers('cli_self', 'oc_bad');

    expect(state.listBotsApiCalls).toBe(2);
  });

  it('returns larkAppId + source="configured" so callers can identify self and provenance', async () => {
    state.dataDir = mkdtempSync(join(tmpdir(), 'botmux-list-chat-bots-'));
    writeFileSync(join(state.dataDir, 'bots-info.json'), JSON.stringify([
      { larkAppId: 'cli_self', botOpenId: 'ou_self_seen_by_self', botName: 'Botmux Oncall(Codex)', cliId: 'codex' },
      { larkAppId: 'cli_peer', botOpenId: 'ou_peer_seen_by_self', botName: 'Botmux Oncall(CoCo)', cliId: 'codex' },
    ]));
    writeFileSync(join(state.dataDir, 'bot-openids-cli_self.json'), JSON.stringify({
      'Botmux Oncall(Codex)': 'ou_self_seen_by_self',
      'Botmux Oncall(CoCo)': 'ou_peer_seen_by_self',
    }));

    const { listChatBotMembers } = await import('../src/im/lark/client.js');
    const bots = await listChatBotMembers('cli_self', 'oc_chat');

    expect(bots).toEqual([
      { larkAppId: 'cli_self', name: 'codex', displayName: 'Botmux Oncall(Codex)', openId: 'ou_self_seen_by_self', source: 'configured', capability: undefined, hasTeamRole: false, mentionable: true, mentionSource: 'cross-ref' },
      { larkAppId: 'cli_peer', name: 'codex', displayName: 'Botmux Oncall(CoCo)', openId: 'ou_peer_seen_by_self', source: 'configured', capability: undefined, hasTeamRole: false, mentionable: true, mentionSource: 'cross-ref' },
    ]);
    expect(bots.map(b => b.larkAppId === 'cli_self')).toEqual([true, false]);
  });

  it('marks a peer NOT in cross-ref as known-but-not-reliably-mentionable', async () => {
    state.dataDir = mkdtempSync(join(tmpdir(), 'botmux-list-chat-bots-'));
    // cli_peer is in bots-info (so we know its self-view open_id) but NOT in the
    // cli_self cross-ref → cli_self cannot reliably @-mention it.
    writeFileSync(join(state.dataDir, 'bots-info.json'), JSON.stringify([
      { larkAppId: 'cli_self', botOpenId: 'ou_self_seen_by_self', botName: 'BotSelf', cliId: 'codex' },
      { larkAppId: 'cli_peer', botOpenId: 'ou_peer_self_view', botName: 'BotPeer', cliId: 'codex' },
    ]));
    writeFileSync(join(state.dataDir, 'bot-openids-cli_self.json'), JSON.stringify({
      'BotSelf': 'ou_self_seen_by_self',
    }));

    const { listChatBotMembers } = await import('../src/im/lark/client.js');
    const bots = await listChatBotMembers('cli_self', 'oc_chat');

    const self = bots.find(b => b.larkAppId === 'cli_self')!;
    const peer = bots.find(b => b.larkAppId === 'cli_peer')!;
    expect(self.mentionable).toBe(true);           // self is always fine
    expect(self.mentionSource).toBe('cross-ref');
    expect(peer.mentionable).toBe(false);          // self-view open_id is wrong for cli_self to use
    expect(peer.mentionSource).toBe('self');
  });

  it('upgrades a configured peer (no cross-ref) in place using an observed same-name handle', async () => {
    state.dataDir = mkdtempSync(join(tmpdir(), 'botmux-list-chat-bots-'));
    writeFileSync(join(state.dataDir, 'bots-info.json'), JSON.stringify([
      { larkAppId: 'cli_self', botOpenId: 'ou_self', botName: 'BotSelf', cliId: 'codex' },
      { larkAppId: 'cli_peer', botOpenId: 'ou_peer_self_view', botName: 'BotPeer', cliId: 'codex' },
    ]));
    // cli_self cross-ref knows only itself → peer would be 'self' (unreliable)
    writeFileSync(join(state.dataDir, 'bot-openids-cli_self.json'), JSON.stringify({ 'BotSelf': 'ou_self' }));
    // But /introduce recorded BotPeer's open_id from cli_self's perspective
    const now = Date.now();
    writeFileSync(join(state.dataDir, 'observed-bots-cli_self-oc_chat.json'), JSON.stringify({
      'ou_peer_seen_by_self': { name: 'BotPeer', source: 'introduce', firstSeenAt: now, lastSeenAt: now },
    }));

    const { listChatBotMembers } = await import('../src/im/lark/client.js');
    const bots = await listChatBotMembers('cli_self', 'oc_chat');

    const peers = bots.filter(b => b.displayName === 'BotPeer');
    expect(peers).toHaveLength(1);                       // upgraded in place, NOT duplicated
    expect(peers[0].larkAppId).toBe('cli_peer');         // kept managed identity
    expect(peers[0].openId).toBe('ou_peer_seen_by_self'); // adopted the reliable handle
    expect(peers[0].mentionable).toBe(true);
    expect(peers[0].mentionSource).toBe('observed');
    // no external duplicate row for the same handle
    expect(bots.filter(b => b.openId === 'ou_peer_seen_by_self' && b.larkAppId === '')).toHaveLength(0);
  });

  it('includes observed bots from observed-bots-<larkAppId>-<chatId>.json with source="introduce"', async () => {
    state.dataDir = mkdtempSync(join(tmpdir(), 'botmux-list-chat-bots-'));
    writeFileSync(join(state.dataDir, 'bots-info.json'), JSON.stringify([
      { larkAppId: 'cli_self', botOpenId: 'ou_self', botName: 'BotSelf', cliId: 'codex' },
    ]));
    // External bot discovered via /introduce — NOT in bots-info.json
    const now = Date.now();
    writeFileSync(join(state.dataDir, 'observed-bots-cli_self-oc_chat.json'), JSON.stringify({
      'ou_external_loopy': { name: 'codex-loopy', source: 'introduce', firstSeenAt: now, lastSeenAt: now },
    }));

    const { listChatBotMembers } = await import('../src/im/lark/client.js');
    const bots = await listChatBotMembers('cli_self', 'oc_chat');

    // Configured bots from loadBotConfigs mock (2: cli_self + cli_peer) + 1 observed external
    expect(bots).toHaveLength(3);
    const externalEntry = bots.find(b => b.openId === 'ou_external_loopy');
    expect(externalEntry).toBeDefined();
    expect(externalEntry).toMatchObject({
      openId: 'ou_external_loopy',
      displayName: 'codex-loopy',
      source: 'introduce',
      larkAppId: '',
    });
  });

  it('observed entries do not leak across chats (uses observed-bots-<larkAppId>-<chatId>.json)', async () => {
    state.dataDir = mkdtempSync(join(tmpdir(), 'botmux-list-chat-bots-'));
    writeFileSync(join(state.dataDir, 'bots-info.json'), JSON.stringify([
      { larkAppId: 'cli_self', botOpenId: 'ou_self', botName: 'BotSelf', cliId: 'codex' },
    ]));
    const now = Date.now();
    // Observed bot recorded for a DIFFERENT chat
    writeFileSync(join(state.dataDir, 'observed-bots-cli_self-oc_OTHER_chat.json'), JSON.stringify({
      'ou_external': { name: 'codex-loopy', source: 'introduce', firstSeenAt: now, lastSeenAt: now },
    }));

    const { listChatBotMembers } = await import('../src/im/lark/client.js');
    const bots = await listChatBotMembers('cli_self', 'oc_chat');

    expect(bots.find(b => b.openId === 'ou_external')).toBeUndefined();
  });

  it('configured wins over observed when openId collides (no duplicates)', async () => {
    state.dataDir = mkdtempSync(join(tmpdir(), 'botmux-list-chat-bots-'));
    writeFileSync(join(state.dataDir, 'bots-info.json'), JSON.stringify([
      { larkAppId: 'cli_self', botOpenId: 'ou_shared', botName: 'ConfiguredName', cliId: 'codex' },
    ]));
    const now = Date.now();
    writeFileSync(join(state.dataDir, 'observed-bots-cli_self-oc_chat.json'), JSON.stringify({
      'ou_shared': { name: 'ObservedName', source: 'introduce', firstSeenAt: now, lastSeenAt: now },
    }));

    const { listChatBotMembers } = await import('../src/im/lark/client.js');
    const bots = await listChatBotMembers('cli_self', 'oc_chat');

    expect(bots.filter(b => b.openId === 'ou_shared')).toHaveLength(1);
    const winner = bots.find(b => b.openId === 'ou_shared')!;
    expect(winner.displayName).toBe('ConfiguredName');
    expect(winner.source).toBe('configured');
  });

  it('filters out stale observed entries (older than 30 days)', async () => {
    state.dataDir = mkdtempSync(join(tmpdir(), 'botmux-list-chat-bots-'));
    writeFileSync(join(state.dataDir, 'bots-info.json'), JSON.stringify([
      { larkAppId: 'cli_self', botOpenId: 'ou_self', botName: 'BotSelf', cliId: 'codex' },
    ]));
    // 31 days ago — should be filtered out
    const stale = Date.now() - 31 * 24 * 60 * 60 * 1000;
    writeFileSync(join(state.dataDir, 'observed-bots-cli_self-oc_chat.json'), JSON.stringify({
      'ou_stale': { name: 'ForgottenBot', source: 'introduce', firstSeenAt: stale, lastSeenAt: stale },
    }));

    const { listChatBotMembers } = await import('../src/im/lark/client.js');
    const bots = await listChatBotMembers('cli_self', 'oc_chat');

    expect(bots.find(b => b.openId === 'ou_stale')).toBeUndefined();
  });

  it('observed entries carry larkAppId="" (external — not owned by any local daemon)', async () => {
    state.dataDir = mkdtempSync(join(tmpdir(), 'botmux-list-chat-bots-'));
    writeFileSync(join(state.dataDir, 'bots-info.json'), '[]');
    const now = Date.now();
    writeFileSync(join(state.dataDir, 'observed-bots-cli_self-oc_chat.json'), JSON.stringify({
      'ou_external': { name: 'External', source: 'introduce', firstSeenAt: now, lastSeenAt: now },
    }));

    const { listChatBotMembers } = await import('../src/im/lark/client.js');
    const bots = await listChatBotMembers('cli_self', 'oc_chat');

    const ext = bots.find(b => b.openId === 'ou_external');
    expect(ext).toBeDefined();
    expect(ext!.larkAppId).toBe('');
  });

  it('observed reads only the caller-app file (per-app open_id isolation)', async () => {
    // Same chat, BUT two observer apps recorded conflicting open_ids for the
    // same bot. Listing for cli_self must yield A's view; listing for cli_peer
    // must yield B's view — never cross-pollute.
    state.dataDir = mkdtempSync(join(tmpdir(), 'botmux-list-chat-bots-'));
    writeFileSync(join(state.dataDir, 'bots-info.json'), '[]');
    const now = Date.now();
    writeFileSync(join(state.dataDir, 'observed-bots-cli_self-oc_chat.json'), JSON.stringify({
      'ou_B_as_seen_by_self': { name: 'BotB', source: 'introduce', firstSeenAt: now, lastSeenAt: now },
    }));
    writeFileSync(join(state.dataDir, 'observed-bots-cli_peer-oc_chat.json'), JSON.stringify({
      'ou_B_as_seen_by_peer': { name: 'BotB', source: 'introduce', firstSeenAt: now, lastSeenAt: now },
    }));

    const { listChatBotMembers } = await import('../src/im/lark/client.js');
    const fromSelf = await listChatBotMembers('cli_self', 'oc_chat');
    const fromPeer = await listChatBotMembers('cli_peer', 'oc_chat');

    expect(fromSelf.find(b => b.openId === 'ou_B_as_seen_by_self')).toBeDefined();
    expect(fromSelf.find(b => b.openId === 'ou_B_as_seen_by_peer')).toBeUndefined();
    expect(fromPeer.find(b => b.openId === 'ou_B_as_seen_by_peer')).toBeDefined();
    expect(fromPeer.find(b => b.openId === 'ou_B_as_seen_by_self')).toBeUndefined();
  });

  it('deduplicates same-name observed entries and keeps only the latest mentionable openId', async () => {
    state.dataDir = mkdtempSync(join(tmpdir(), 'botmux-list-chat-bots-'));
    writeFileSync(join(state.dataDir, 'bots-info.json'), '[]');
    const now = Date.now();
    writeFileSync(join(state.dataDir, 'observed-bots-cli_self-oc_chat.json'), JSON.stringify({
      'ou_stale': { name: 'NasCodex', source: 'introduce', firstSeenAt: now - 10_000, lastSeenAt: now - 10_000 },
      'ou_current': { name: 'NasCodex', source: 'introduce', firstSeenAt: now, lastSeenAt: now },
    }));

    const { listChatBotMembers } = await import('../src/im/lark/client.js');
    const bots = await listChatBotMembers('cli_self', 'oc_chat');

    const nasEntries = bots.filter(b => b.displayName === 'NasCodex');
    expect(nasEntries).toHaveLength(1);
    expect(nasEntries[0]).toMatchObject({
      openId: 'ou_current',
      mentionable: true,
      mentionSource: 'observed',
    });
    expect(bots.find(b => b.openId === 'ou_stale')).toBeUndefined();
  });

  it('prefers a same-name bot-openids cross-ref over a stale observed external handle', async () => {
    state.dataDir = mkdtempSync(join(tmpdir(), 'botmux-list-chat-bots-'));
    writeFileSync(join(state.dataDir, 'bots-info.json'), '[]');
    writeFileSync(join(state.dataDir, 'bot-openids-cli_self.json'), JSON.stringify({
      NasCodex: 'ou_current_cross_ref',
    }));
    const now = Date.now();
    writeFileSync(join(state.dataDir, 'observed-bots-cli_self-oc_chat.json'), JSON.stringify({
      'ou_stale_observed': { name: 'NasCodex', source: 'introduce', firstSeenAt: now, lastSeenAt: now },
    }));

    const { listChatBotMembers } = await import('../src/im/lark/client.js');
    const bots = await listChatBotMembers('cli_self', 'oc_chat');

    const nasEntries = bots.filter(b => b.displayName === 'NasCodex');
    expect(nasEntries).toHaveLength(1);
    expect(nasEntries[0]).toMatchObject({
      larkAppId: '',
      openId: 'ou_current_cross_ref',
      source: 'introduce',
      mentionable: true,
      mentionSource: 'cross-ref',
    });
    expect(bots.find(b => b.openId === 'ou_stale_observed')).toBeUndefined();
  });

  it('cross-ref name matching trims whitespace but stays case-sensitive', async () => {
    // The unified name-key normalizer is trim-only. A cross-ref key with stray
    // surrounding whitespace still matches an observed name (trim), but a
    // case-only difference does NOT — "Claude" and "claude" stay distinct bots.
    state.dataDir = mkdtempSync(join(tmpdir(), 'botmux-list-chat-bots-'));
    writeFileSync(join(state.dataDir, 'bots-info.json'), '[]');
    writeFileSync(join(state.dataDir, 'bot-openids-cli_self.json'), JSON.stringify({
      '  NasCodex  ': 'ou_cross_ref_padded', // whitespace-padded → must still match
      'Claude': 'ou_cross_ref_claude',       // capital C → must NOT match observed "claude"
    }));
    const now = Date.now();
    writeFileSync(join(state.dataDir, 'observed-bots-cli_self-oc_chat.json'), JSON.stringify({
      'ou_obs_nas': { name: 'NasCodex', source: 'introduce', firstSeenAt: now, lastSeenAt: now },
      'ou_obs_claude': { name: 'claude', source: 'introduce', firstSeenAt: now, lastSeenAt: now },
    }));

    const { listChatBotMembers } = await import('../src/im/lark/client.js');
    const bots = await listChatBotMembers('cli_self', 'oc_chat');

    // Trim: padded cross-ref key matched the observed "NasCodex" → cross-ref openId wins.
    const nas = bots.find(b => b.displayName === 'NasCodex')!;
    expect(nas).toMatchObject({ openId: 'ou_cross_ref_padded', mentionSource: 'cross-ref' });

    // Case-sensitive: observed "claude" must NOT pick up the "Claude" cross-ref id;
    // it stays an observed external row with its own observed open_id.
    const claude = bots.find(b => b.displayName === 'claude')!;
    expect(claude).toMatchObject({ openId: 'ou_obs_claude', mentionSource: 'observed' });
  });
});

describe('resolveSiblingBotBySenderOpenId', () => {
  afterEach(async () => {
    if (state.dataDir) {
      rmSync(state.dataDir, { recursive: true, force: true });
      state.dataDir = '';
    }
    state.listBotsApiItems = undefined;
    state.listBotsApiError = undefined;
    state.listBotsApiPending = false;
    state.listBotsApiCode = 0;
    state.listBotsApiCalls = 0;
    state.botConfigs = [
      { larkAppId: 'cli_self', larkAppSecret: 's1', cliId: 'codex' },
      { larkAppId: 'cli_peer', larkAppSecret: 's2', cliId: 'codex' },
    ];
    state.inChatByAppId = {};
    state.inChatErrorByAppId = {};
    state.inChatPendingByAppId = {};
    state.inChatCodeByAppId = {};
    state.inChatCalls = [];
    const { __testOnly_resetAllBotClients } = await import('../src/im/lark/client.js');
    __testOnly_resetAllBotClients();
  });

  it('resolves a cold sibling by its receiver-scoped sender open_id (unique name + is_in_chat)', async () => {
    state.dataDir = mkdtempSync(join(tmpdir(), 'botmux-sibling-'));
    state.listBotsApiItems = [{ bot_id: 'ou_peer_seen_by_receiver', bot_name: 'BotPeer' }];
    writeFileSync(join(state.dataDir, 'bots-info.json'), JSON.stringify([
      { larkAppId: 'cli_self', botOpenId: 'ou_self', botName: 'BotSelf' },
      { larkAppId: 'cli_peer', botOpenId: 'ou_peer_seen_by_peer', botName: 'BotPeer' },
    ]));
    // Cross-ref cold on purpose (not consulted by the resolver).
    writeFileSync(join(state.dataDir, 'bot-openids-cli_self.json'), JSON.stringify({}));

    const { resolveSiblingBotBySenderOpenId } = await import('../src/im/lark/client.js');
    await expect(resolveSiblingBotBySenderOpenId('cli_self', 'oc_chat', 'ou_peer_seen_by_receiver'))
      .resolves.toEqual({ ok: true, larkAppId: 'cli_peer', botName: 'BotPeer', senderOpenId: 'ou_peer_seen_by_receiver' });
    expect(state.inChatCalls).toEqual(['cli_peer']);
  });

  it('fails closed for a genuine external sender not backed by any local sibling of that name', async () => {
    state.dataDir = mkdtempSync(join(tmpdir(), 'botmux-sibling-'));
    // Live roster shows a stranger bot whose name matches no configured sibling.
    state.listBotsApiItems = [{ bot_id: 'ou_stranger', bot_name: 'StrangerBot' }];
    writeFileSync(join(state.dataDir, 'bots-info.json'), JSON.stringify([
      { larkAppId: 'cli_self', botOpenId: 'ou_self', botName: 'BotSelf' },
      { larkAppId: 'cli_peer', botOpenId: 'ou_peer', botName: 'BotPeer' },
    ]));

    const { resolveSiblingBotBySenderOpenId } = await import('../src/im/lark/client.js');
    const res = await resolveSiblingBotBySenderOpenId('cli_self', 'oc_chat', 'ou_stranger');
    expect(res.ok).toBe(false);
  });

  it('fails closed when the sender open_id is absent from the live roster', async () => {
    state.dataDir = mkdtempSync(join(tmpdir(), 'botmux-sibling-'));
    state.listBotsApiItems = [{ bot_id: 'ou_peer_seen_by_receiver', bot_name: 'BotPeer' }];
    writeFileSync(join(state.dataDir, 'bots-info.json'), JSON.stringify([
      { larkAppId: 'cli_self', botOpenId: 'ou_self', botName: 'BotSelf' },
      { larkAppId: 'cli_peer', botOpenId: 'ou_peer', botName: 'BotPeer' },
    ]));

    const { resolveSiblingBotBySenderOpenId } = await import('../src/im/lark/client.js');
    const res = await resolveSiblingBotBySenderOpenId('cli_self', 'oc_chat', 'ou_not_in_roster');
    expect(res).toEqual({ ok: false, reason: 'sender_not_in_live_roster' });
  });

  it('fails closed when two configured siblings share the roster name (anti-impersonation)', async () => {
    state.dataDir = mkdtempSync(join(tmpdir(), 'botmux-sibling-'));
    state.botConfigs = [
      { larkAppId: 'cli_self', larkAppSecret: 's1', cliId: 'codex' },
      { larkAppId: 'cli_peer', larkAppSecret: 's2', cliId: 'codex' },
      { larkAppId: 'cli_peer2', larkAppSecret: 's3', cliId: 'codex' },
    ];
    state.listBotsApiItems = [{ bot_id: 'ou_peer_seen_by_receiver', bot_name: 'BotPeer' }];
    writeFileSync(join(state.dataDir, 'bots-info.json'), JSON.stringify([
      { larkAppId: 'cli_self', botOpenId: 'ou_self', botName: 'BotSelf' },
      { larkAppId: 'cli_peer', botOpenId: 'ou_peer', botName: 'BotPeer' },
      { larkAppId: 'cli_peer2', botOpenId: 'ou_peer2', botName: 'BotPeer' },
    ]));

    const { resolveSiblingBotBySenderOpenId } = await import('../src/im/lark/client.js');
    const res = await resolveSiblingBotBySenderOpenId('cli_self', 'oc_chat', 'ou_peer_seen_by_receiver');
    expect(res).toEqual({ ok: false, reason: 'ambiguous_sibling_name' });
  });

  it('fails closed when the live /members/bots call errors', async () => {
    state.dataDir = mkdtempSync(join(tmpdir(), 'botmux-sibling-'));
    state.listBotsApiError = new Error('gateway unavailable');
    writeFileSync(join(state.dataDir, 'bots-info.json'), JSON.stringify([
      { larkAppId: 'cli_peer', botOpenId: 'ou_peer', botName: 'BotPeer' },
    ]));

    const { resolveSiblingBotBySenderOpenId } = await import('../src/im/lark/client.js');
    const res = await resolveSiblingBotBySenderOpenId('cli_self', 'oc_chat', 'ou_peer_seen_by_receiver');
    expect(res.ok).toBe(false);
    expect((res as { reason: string }).reason).toContain('live_membership_unavailable');
  });

  it('returns no_sender_open_id when the sender open_id is missing', async () => {
    state.dataDir = mkdtempSync(join(tmpdir(), 'botmux-sibling-'));
    const { resolveSiblingBotBySenderOpenId } = await import('../src/im/lark/client.js');
    await expect(resolveSiblingBotBySenderOpenId('cli_self', 'oc_chat', undefined))
      .resolves.toEqual({ ok: false, reason: 'no_sender_open_id' });
    expect(state.listBotsApiCalls).toBe(0);
  });

  it('fails closed when the matched sibling is not actually in the chat', async () => {
    state.dataDir = mkdtempSync(join(tmpdir(), 'botmux-sibling-'));
    state.listBotsApiItems = [{ bot_id: 'ou_peer_seen_by_receiver', bot_name: 'BotPeer' }];
    state.inChatByAppId = { cli_peer: false };
    writeFileSync(join(state.dataDir, 'bots-info.json'), JSON.stringify([
      { larkAppId: 'cli_self', botOpenId: 'ou_self', botName: 'BotSelf' },
      { larkAppId: 'cli_peer', botOpenId: 'ou_peer', botName: 'BotPeer' },
    ]));

    const { resolveSiblingBotBySenderOpenId } = await import('../src/im/lark/client.js');
    const res = await resolveSiblingBotBySenderOpenId('cli_self', 'oc_chat', 'ou_peer_seen_by_receiver');
    expect(res.ok).toBe(false);
  });
});
