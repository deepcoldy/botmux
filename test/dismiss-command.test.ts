/** Dismissal is confirmed, permission-checked, and conditional on verified teardown. */
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Session } from '../src/types.js';
import type { DaemonSession } from '../src/core/types.js';
import { h } from './helpers/dismiss-command-mocks.js';

const TEST_DATA_DIR = mkdtempSync(join(tmpdir(), 'botmux-dismiss-command-'));
afterAll(() => { rmSync(TEST_DATA_DIR, { recursive: true, force: true }); });

vi.mock('../src/services/session-groups-store.js', () => ({
  getSessionGroup: () => h.entry,
  removeSessionGroup: h.remove,
}));
vi.mock('../src/services/session-store.js', () => ({
  listSessionsStrict: () => h.rows,
  findActiveSessionsByChatStrict: h.inventory,
  findClosedSessionsByChatStrict: h.closedInventory,
}));
vi.mock('../src/core/worker-pool.js', () => ({ closeSession: h.close }));
vi.mock('../src/core/closed-session-temp.js', () => ({ cleanupClosedSessionTemp: h.cleanupTemp }));
vi.mock('../src/services/groups-store.js', () => ({
  disbandChat: h.disband,
  probeChatGone: h.gone,
  probeChatRetained: h.retained,
  proveLocalBotOnlyChat: h.owns,
}));
vi.mock('../src/utils/logger.js', () => ({ logger: { warn: vi.fn() } }));
vi.mock('../src/utils/daemon-discovery.js', () => ({ findOnlineDaemon: h.online }));
vi.mock('../src/core/daemon-ipc-auth.js', () => ({ fetchDaemonIpc: h.ipc }));
import { dismissSessionGroup } from '../src/core/dismiss-command.js';
import { logger } from '../src/utils/logger.js';
import { clearPendingDismiss as actualClearPendingDismiss, getPendingDismiss } from '../src/services/pending-dismiss-store.js';
import { ChatDeletionInProgressError, getChatDeletionGuardSync, withChatSessionCreationFenceSync } from '../src/services/chat-deletion-guard.js';
import { withBotTurnAdmission } from '../src/core/bot-turn-mutation-gate.js';

const APP = 'cli_test';
const CHAT = 'oc_test';
const OWNER = 'ou_owner';
const active = new Map<string, DaemonSession>();
const request = { larkAppId: APP, chatId: CHAT, rootId: CHAT, senderId: OWNER, activeSessions: active, dataDir: TEST_DATA_DIR };
/** Capture the actual confirmation, so tests also exercise the no-side-effect first step. */
async function confirmation(): Promise<string> {
  return (await confirmed()).state;
}
async function confirmed(): Promise<Extract<Awaited<ReturnType<typeof dismissSessionGroup>>, { status: 'confirm' }>> {
  const result = await dismissSessionGroup(request);
  expect(result.status).toBe('confirm');
  if (result.status !== 'confirm') throw new Error('missing confirmation');
  return result;
}
/** Peer daemon close response, as `/api/sessions/:id/close` serializes CloseSessionResult. */
const peerReply = (status: number, body: unknown) => ({ ok: status < 300, status, json: async () => body });
/** A co-resident session another local bot holds in the same group. */
const peer = (sessionId: string, larkAppId = 'cli_other'): Session =>
  ({ ...h.rows[0], sessionId, scope: 'thread', larkAppId, status: 'active' });
beforeEach(() => {
  vi.clearAllMocks(); active.clear();
  rmSync(join(TEST_DATA_DIR, 'pending-dismiss.json'), { force: true });
  rmSync(join(TEST_DATA_DIR, 'chat-deletion-guards'), { recursive: true, force: true });
  h.entry = { ownerOpenId: OWNER, lastSessionId: 's1', createdAt: 1, lastActiveAt: 1 };
  h.rows = [{ sessionId: 's1', chatId: CHAT, rootMessageId: CHAT, scope: 'chat', status: 'active', createdAt: '2026-09-29T00:00:00Z', title: 'Test', larkAppId: APP }];
  h.peers = [];
  h.inventory.mockImplementation(() => [...h.rows, ...h.peers].filter(s => s.status === 'active'));
  h.closedInventory.mockImplementation(() => [...h.rows, ...h.peers].filter(s => s.chatId === CHAT && s.status === 'closed'));
  h.cleanupTemp.mockResolvedValue(true);
  h.close.mockImplementation(async (id: string) => {
    const row = h.rows.find(r => r.sessionId === id);
    const wasOpen = row?.status === 'active'
      || [...active.values()].some(ds => ds.session.sessionId === id);
    if (row) row.status = 'closed';
    for (const [key, ds] of active) if (ds.session.sessionId === id) active.delete(key);
    return { ok: true, known: true, alreadyClosed: !wasOpen, outcome: 'closed' };
  });
  h.online.mockImplementation((app: string) => ({ larkAppId: app, ipcPort: 4100 }));
  h.ipc.mockImplementation(async (_port: number, path: string) => {
    if (path.endsWith('/cleanup-closed-temp')) return peerReply(200, { ok: true });
    const id = decodeURIComponent(path.split('/')[3]);
    const row = h.peers.find(p => p.sessionId === id); if (row) row.status = 'closed';
    return peerReply(200, { ok: true, outcome: 'closed', alreadyClosed: false, known: true });
  });
  h.disband.mockResolvedValue({ ok: true });
  h.gone.mockResolvedValue(undefined);
  h.retained.mockResolvedValue(true);
  h.owns.mockResolvedValue({ ok: true, multiBot: false, onlinePeers: [] });
  h.remove.mockImplementation(() => { h.entry = undefined; });
});

describe('dismissSessionGroup', () => {
  it('first asks for confirmation without closing, disbanding or removing registration', async () => {
    await confirmation();
    expect(h.close).not.toHaveBeenCalled(); expect(h.disband).not.toHaveBeenCalled(); expect(h.remove).not.toHaveBeenCalled();
  });
  it('closes the exact session before deleting only its current group', async () => {
    const state = await confirmation();
    expect(await dismissSessionGroup({ ...request, confirmedState: state })).toEqual({ status: 'dismissed', workingDirs: [], closedSessionCount: 1 });
    expect(h.close).toHaveBeenCalledWith('s1');
    expect(h.disband).toHaveBeenCalledWith(APP, CHAT);
    expect(h.close.mock.invocationCallOrder[0]).toBeLessThan(h.disband.mock.invocationCallOrder[0]);
    expect(h.remove).toHaveBeenCalledWith(CHAT);
    // A session group keeps its own owner rule; the ordinary-group ownership probe never runs.
    expect(h.owns).not.toHaveBeenCalled();
  });
  it('uses isolated confirmation states and preserves the chat in keep-chat mode', async () => {
    const offered = await dismissSessionGroup({ ...request, disbandChat: false });
    expect(offered.status).toBe('confirm');
    if (offered.status !== 'confirm') return;
    expect(offered.state).toBe(offered.keepChatState);
    expect(offered.disbandState).not.toBe(offered.keepChatState);

    // Neither direction may reuse the other mode's explicit confirmation.
    expect((await dismissSessionGroup({ ...request, disbandChat: false, confirmedState: offered.disbandState })).status).toBe('confirm');
    expect((await dismissSessionGroup({ ...request, confirmedState: offered.keepChatState })).status).toBe('confirm');
    expect(h.close).not.toHaveBeenCalled();

    expect(await dismissSessionGroup({ ...request, disbandChat: false, confirmedState: offered.keepChatState }))
      .toEqual({ status: 'closed', workingDirs: [], closedSessionCount: 1 });
    expect(h.close).toHaveBeenCalledExactlyOnceWith('s1');
    expect(h.disband).not.toHaveBeenCalled();
    expect(h.remove).not.toHaveBeenCalled();
    expect(h.entry).toMatchObject({ lastSessionId: 's1', ownerOpenId: OWNER });
  });
  it.each([true, false])('cleans historical own and peer closed scratch after success (disbandChat=%s)', async disbandChat => {
    h.rows.push(
      { ...h.rows[0], sessionId: 'old-own', scope: 'thread', rootMessageId: 'om_old', status: 'closed' },
      { ...h.rows[0], sessionId: 'other-chat', chatId: 'oc_other', rootMessageId: 'om_other', scope: 'thread', status: 'closed' },
    );
    h.peers = [{ ...peer('old-peer'), status: 'closed' }];
    const offered = await dismissSessionGroup({ ...request, disbandChat });
    expect(offered.status).toBe('confirm');
    if (offered.status !== 'confirm') return;
    const result = await dismissSessionGroup({ ...request, disbandChat, confirmedState: offered.state });
    expect(result.status).toBe(disbandChat ? 'dismissed' : 'closed');
    expect(h.cleanupTemp).toHaveBeenCalledExactlyOnceWith('old-own', TEST_DATA_DIR);
    expect(h.ipc).toHaveBeenCalledExactlyOnceWith(4100, '/api/sessions/old-peer/cleanup-closed-temp', expect.objectContaining({ method: 'POST' }));
    expect(h.close).toHaveBeenCalledExactlyOnceWith('s1');
    expect(h.disband.mock.calls).toHaveLength(disbandChat ? 1 : 0);
    expect(h.cleanupTemp.mock.calls.flat()).not.toContain('other-chat');
  });
  it('bounds historical IPC globally and serializes requests per peer', async () => {
    h.peers = Array.from({ length: 25 }, (_, index) => ({
      ...peer(`old-${index}`, `cli_peer_${index % 5}`), status: 'closed' as const,
    }));
    h.online.mockImplementation(app => ({ larkAppId: app, ipcPort: 4110 + Number(app.slice(-1)) }));
    let inFlight = 0;
    let maxInFlight = 0;
    const byPort = new Map<number, number>();
    let maxPerPort = 0;
    h.ipc.mockImplementation(async (port: number) => {
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      const current = (byPort.get(port) ?? 0) + 1;
      byPort.set(port, current);
      maxPerPort = Math.max(maxPerPort, current);
      try {
        await new Promise(resolve => setTimeout(resolve, 2));
        return peerReply(200, { ok: true });
      } finally {
        inFlight--;
        byPort.set(port, current - 1);
      }
    });
    const state = await confirmation();
    expect((await dismissSessionGroup({ ...request, confirmedState: state })).status).toBe('dismissed');
    expect(h.ipc).toHaveBeenCalledTimes(h.peers.length);
    const ownerCount = new Set(h.peers.map(session => session.larkAppId)).size;
    expect(ownerCount).toBeGreaterThan(1);
    expect(maxInFlight).toBeGreaterThan(0);
    expect(maxInFlight).toBeLessThan(ownerCount);
    expect(maxPerPort).toBe(1);
  });
  it('stops a peer remaining historical rows after its first network failure without changing success', async () => {
    h.peers = [0, 1, 2].map(index => ({ ...peer(`old-${index}`), status: 'closed' as const }));
    h.ipc.mockRejectedValue(new Error('peer connection lost'));
    const state = await confirmation();
    expect((await dismissSessionGroup({ ...request, confirmedState: state })).status).toBe('dismissed');
    expect(h.ipc).toHaveBeenCalledTimes(1);
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('peer connection lost'));
  });
  it('keeps a successful keep-chat result when historical cleanup fails', async () => {
    h.rows.push({ ...h.rows[0], sessionId: 'old-own', scope: 'thread', status: 'closed' });
    h.cleanupTemp.mockRejectedValue(new Error('scratch busy'));
    const offered = await dismissSessionGroup({ ...request, disbandChat: false });
    expect(offered.status).toBe('confirm');
    if (offered.status !== 'confirm') return;
    expect(await dismissSessionGroup({ ...request, disbandChat: false, confirmedState: offered.state }))
      .toEqual({ status: 'closed', workingDirs: [], closedSessionCount: 1 });
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('scratch busy'));
    expect(h.disband).not.toHaveBeenCalled();
  });
  it('rejects another user before confirmation', async () => {
    expect((await dismissSessionGroup({ ...request, senderId: 'ou_other' })).status).toBe('owner_only');
    expect(h.close).not.toHaveBeenCalled();
  });
  it.each(['topic', 'adopt', 'app-adopt', 'foreign-app', 'missing-row', 'wrong-chat'])('rejects unsafe scope: %s', async shape => {
    if (shape === 'topic') h.rows[0].scope = 'thread';
    if (shape === 'adopt') h.rows[0].adoptedFrom = 'tmux:test';
    if (shape === 'app-adopt') h.rows[0].existingAppServerEndpoint = 'ws://localhost:1234';
    if (shape === 'foreign-app') h.rows[0].larkAppId = 'cli_other';
    if (shape === 'missing-row') h.rows = [];
    if (shape === 'wrong-chat') h.rows[0].chatId = 'oc_other';
    expect((await dismissSessionGroup(request)).status).toBe('unsupported');
    expect(h.close).not.toHaveBeenCalled(); expect(h.disband).not.toHaveBeenCalled();
  });
  it('rejects subtopic invocations even when a chat-scope session exists', async () => {
    expect((await dismissSessionGroup({ ...request, rootId: 'om_topic' })).status).toBe('unsupported');
  });
  it('invalidates confirmation after close/resume state changes', async () => {
    const state = await confirmation(); h.rows[0].status = 'closed';
    expect((await dismissSessionGroup({ ...request, confirmedState: state })).status).toBe('confirm');
    expect(h.close).not.toHaveBeenCalled();
  });
  it('lists every local bot session in the group for confirmation, resident first', async () => {
    h.rows.push({ ...h.rows[0], sessionId: 's3', scope: 'thread', rootMessageId: 'om_topic' });
    h.peers = [peer('s2')];
    const { sessions } = await confirmed();
    expect(sessions.map(s => [s.larkAppId, s.session.sessionId, s.resident])).toEqual([
      [APP, 's1', true], [APP, 's3', false], ['cli_other', 's2', false],
    ]);
    expect(h.close).not.toHaveBeenCalled(); expect(h.ipc).not.toHaveBeenCalled();
  });
  it('closes co-resident sessions of this and peer bots before the resident, then disbands', async () => {
    h.rows[0].workingDir = '/repo-wt-a';
    h.rows.push({ ...h.rows[0], sessionId: 's3', scope: 'thread', rootMessageId: 'om_topic' });
    h.peers = [{ ...peer('s2'), workingDir: '/repo-wt-b' }];
    const state = await confirmation();
    // Every closed session's working dir, once each, for the receipt's cleanup offer.
    expect(await dismissSessionGroup({ ...request, confirmedState: state }))
      .toEqual({ status: 'dismissed', workingDirs: ['/repo-wt-a', '/repo-wt-b'], closedSessionCount: 3 });
    expect(h.close.mock.calls.map(c => c[0])).toEqual(['s3', 's1']);
    expect(h.ipc).toHaveBeenCalledWith(4100, '/api/sessions/s2/close', expect.objectContaining({ method: 'POST' }));
    expect(h.online).toHaveBeenCalledWith('cli_other');
    expect(h.ipc.mock.invocationCallOrder[0]).toBeLessThan(h.close.mock.invocationCallOrder[1]);
    expect(h.close.mock.invocationCallOrder[1]).toBeLessThan(h.disband.mock.invocationCallOrder[0]);
  });
  it('supports trusted-host close-only for resident and co-resident sessions without a fabricated user', async () => {
    h.rows[0].workingDir = '/repo-wt-resident';
    h.peers = [{ ...peer('s2'), workingDir: '/repo-wt-peer' }];
    const result = await dismissSessionGroup({
      ...request, senderId: '', trustedHost: true, disbandChat: false, cardVisibility: 'private',
    });
    expect(result).toEqual({
      status: 'closed', workingDirs: ['/repo-wt-resident', '/repo-wt-peer'], closedSessionCount: 2,
      cleanupWorkingDirs: ['/repo-wt-resident', '/repo-wt-peer'],
    });
    expect(h.close).toHaveBeenCalledWith('s1', { cardVisibility: 'private' });
    expect(h.ipc).toHaveBeenCalledWith(4100, '/api/sessions/s2/close', expect.objectContaining({
      method: 'POST', body: JSON.stringify({ cardVisibility: 'private' }),
    }));
    expect(h.disband).not.toHaveBeenCalled();
    expect(h.remove).not.toHaveBeenCalled();
  });
  it('fences peer admissions for resident and co-resident session groups too', async () => {
    h.rows[0].workingDir = '/repo-wt-resident';
    h.peers = [{ ...peer('s2'), workingDir: '/repo-wt-peer' }];
    const state = await confirmation();
    h.disband.mockImplementation(async () => {
      expect(() => withChatSessionCreationFenceSync(TEST_DATA_DIR, CHAT, false, () => 'late-resident'))
        .toThrow(ChatDeletionInProgressError);
      return { ok: true };
    });
    expect(await dismissSessionGroup({ ...request, confirmedState: state })).toEqual({
      status: 'dismissed', workingDirs: ['/repo-wt-resident', '/repo-wt-peer'], closedSessionCount: 2,
    });
  });
  it('lists a group with only a closed resident as having nothing to close', async () => {
    h.rows[0].status = 'closed';
    expect((await confirmed()).sessions).toEqual([]);
  });
  it('reports no newly closed session when the resident was already closed', async () => {
    h.rows[0].status = 'closed';
    const state = await confirmation();
    expect(await dismissSessionGroup({ ...request, confirmedState: state }))
      .toEqual({ status: 'dismissed', workingDirs: [], closedSessionCount: 0 });
  });
  it('does not count a peer co-resident whose close reports alreadyClosed', async () => {
    // The peer session was closed by its own control path in the race window;
    // its IPC close replays alreadyClosed: true (as the real endpoint does).
    h.peers = [peer('s2')];
    h.ipc.mockImplementation(async (_port: number, path: string) => {
      const id = decodeURIComponent(path.split('/')[3]);
      const row = h.peers.find(p => p.sessionId === id);
      if (row) row.status = 'closed';
      return peerReply(200, { ok: true, outcome: 'closed', alreadyClosed: true, known: true });
    });
    const state = await confirmation();
    expect(await dismissSessionGroup({ ...request, confirmedState: state }))
      .toEqual({ status: 'dismissed', workingDirs: [], closedSessionCount: 1 });
    expect(h.ipc).toHaveBeenCalledTimes(1);
  });
  it('does not count an own co-resident whose close reports alreadyClosed', async () => {
    h.rows.push({ ...h.rows[0], sessionId: 's3', scope: 'thread', rootMessageId: 'om_topic' });
    // The first close call is the own co-resident s3; another path closed it first.
    h.close.mockImplementationOnce(async (id: string) => {
      const row = h.rows.find(r => r.sessionId === id);
      if (row) row.status = 'closed';
      return { ok: true, known: true, alreadyClosed: true, outcome: 'closed' };
    });
    const state = await confirmation();
    expect(await dismissSessionGroup({ ...request, confirmedState: state }))
      .toEqual({ status: 'dismissed', workingDirs: [], closedSessionCount: 1 });
  });
  it('refuses before confirmation when a peer bot is offline', async () => {
    h.peers = [peer('s2'), peer('s4', 'cli_third')];
    h.online.mockImplementation((app: string) => app === 'cli_third' ? null : { larkAppId: app, ipcPort: 4100 });
    expect(await dismissSessionGroup(request)).toEqual({ status: 'peer_offline', larkAppIds: ['cli_third'] });
    expect(h.close).not.toHaveBeenCalled(); expect(h.ipc).not.toHaveBeenCalled();
  });
  it.each(['row', 'live'])('refuses a co-resident shared adopt it cannot end (%s)', async shape => {
    if (shape === 'row') h.peers = [{ ...peer('s2'), adoptedFrom: 'tmux:test' }];
    else active.set('om_topic', { larkAppId: APP, session: { ...h.rows[0], sessionId: 's5', scope: 'thread' }, chatId: CHAT, scope: 'thread', adoptedFrom: 'tmux:test' } as unknown as DaemonSession);
    expect((await dismissSessionGroup(request)).status).toBe('shared_adopt');
    expect(h.close).not.toHaveBeenCalled(); expect(h.ipc).not.toHaveBeenCalled();
  });
  it.each([
    ['failed', peerReply(502, { ok: false, alreadyClosed: false, error: 'riff_cancel_failed' }), 'close_failed', 'riff_cancel_failed'],
    ['unknown', peerReply(200, { ok: true, outcome: 'closed', alreadyClosed: false, known: false }), 'close_failed', 'unknown'],
    ['residual', peerReply(200, { ok: true, outcome: 'closed_with_residual', residual: { reason: 'mojo_lineage_quarantined', taskId: 'peer-survivor' } }), 'residual', 'peer-survivor'],
  ])('keeps the resident and the group when a peer close is %s', async (_shape, reply, status, detail) => {
    h.peers = [peer('s2')];
    const state = await confirmation();
    h.ipc.mockResolvedValue(reply);
    const result = await dismissSessionGroup({ ...request, confirmedState: state, botName: app => `bot:${app}` });
    expect(result.status).toBe(status);
    expect('detail' in result && result.detail).toContain('bot:cli_other');
    expect('detail' in result && result.detail).toContain(detail);
    expect(h.close).not.toHaveBeenCalled();
    expect(h.disband).not.toHaveBeenCalled(); expect(h.remove).not.toHaveBeenCalled();
  });
  it('treats a peer daemon that cannot be reached as an unverified close', async () => {
    h.peers = [peer('s2')];
    const state = await confirmation();
    h.ipc.mockRejectedValue(new Error('The operation was aborted due to timeout'));
    const result = await dismissSessionGroup({ ...request, confirmedState: state });
    expect(result.status).toBe('close_failed');
    expect(h.disband).not.toHaveBeenCalled();
  });
  it('re-confirms when a session appears after the card was shown', async () => {
    const state = await confirmation();
    h.peers = [peer('s2')];
    expect((await dismissSessionGroup({ ...request, confirmedState: state })).status).toBe('confirm');
    expect(h.close).not.toHaveBeenCalled(); expect(h.ipc).not.toHaveBeenCalled();
  });
  it('fails closed when the cross-bot inventory is unreadable', async () => {
    h.inventory.mockImplementation(() => { throw new Error('unreadable store'); });
    expect((await dismissSessionGroup(request)).status).toBe('unavailable');
    expect(h.disband).not.toHaveBeenCalled();
  });
  it.each(['unknown', 'refused', 'throw', 'residual'])('never deletes after unverified close: %s', async failure => {
    const state = await confirmation();
    if (failure === 'unknown') h.close.mockResolvedValue({ ok: true, known: false, alreadyClosed: false, outcome: 'closed' });
    if (failure === 'refused') h.close.mockResolvedValue({ ok: false, alreadyClosed: false, error: 'riff_cancel_failed', retryable: true });
    if (failure === 'throw') h.close.mockRejectedValue(new Error('teardown failed'));
    if (failure === 'residual') h.close.mockResolvedValue({ ok: true, known: true, alreadyClosed: false, outcome: 'closed_with_residual', residual: { reason: 'local_subtree_boundary_unproven' } });
    expect((await dismissSessionGroup({ ...request, confirmedState: state })).status).not.toBe('dismissed');
    expect(h.disband).not.toHaveBeenCalled(); expect(h.remove).not.toHaveBeenCalled();
  });
  it('rechecks peers after async teardown', async () => {
    const state = await confirmation();
    h.close.mockImplementation(async () => {
      h.rows[0].status = 'closed'; h.peers.push({ ...h.rows[0], sessionId: 's2', status: 'active' });
      return { ok: true, known: true, alreadyClosed: false, outcome: 'closed' };
    });
    expect((await dismissSessionGroup({ ...request, confirmedState: state })).status).toBe('changed');
    expect(h.disband).not.toHaveBeenCalled();
  });
  it('returns a surviving remote ID for the operator to inspect', async () => {
    const state = await confirmation();
    h.close.mockResolvedValue({ ok: true, known: true, alreadyClosed: false, outcome: 'closed_with_residual', residual: { reason: 'mojo_lineage_quarantined', taskId: 'remote-survivor' } });
    expect(await dismissSessionGroup({ ...request, confirmedState: state })).toEqual({ status: 'residual', detail: 'remote-survivor' });
    expect(h.disband).not.toHaveBeenCalled();
  });
  it('preserves co-resident cleanup context on deletion failure and merges it after retry', async () => {
    h.rows[0].workingDir = '/repo-wt-resident';
    h.peers = [{ ...peer('s2'), workingDir: '/repo-wt-peer' }];
    const state = await confirmation();
    h.disband.mockResolvedValueOnce({ ok: false, error: 'forbidden' });
    const failed = await dismissSessionGroup({ ...request, confirmedState: state });
    expect(failed).toMatchObject({
      status: 'disband_failed', workingDirs: ['/repo-wt-resident', '/repo-wt-peer'], closedSessionCount: 2,
    });
    expect(getPendingDismiss(TEST_DATA_DIR, CHAT)).toMatchObject({
      workingDirs: ['/repo-wt-resident', '/repo-wt-peer'], closedSessionCount: 2,
    });
    expect(h.rows[0].status).toBe('closed'); expect(h.remove).not.toHaveBeenCalled();
    const next = await confirmation();
    const retried = await dismissSessionGroup({ ...request, confirmedState: next });
    expect(retried).toEqual({
      status: 'dismissed', workingDirs: ['/repo-wt-resident', '/repo-wt-peer'], closedSessionCount: 2,
    });
    expect(getPendingDismiss(TEST_DATA_DIR, CHAT)).toBeUndefined();
  });
  it('serializes duplicate confirmations so group deletion runs once', async () => {
    const state = await confirmation();
    const outcomes = await Promise.all([1, 2].map(() => dismissSessionGroup({ ...request, confirmedState: state })));
    expect(outcomes.filter(r => r.status === 'dismissed')).toHaveLength(1);
    expect(h.disband).toHaveBeenCalledTimes(1);
  });
  it('does not mistake another bot with the same session ID for the target', async () => {
    h.peers = [{ ...h.rows[0], larkAppId: 'cli_other' }];
    const { sessions, state } = await confirmed();
    expect(sessions.map(s => [s.larkAppId, s.resident])).toEqual([[APP, true], ['cli_other', false]]);
    expect((await dismissSessionGroup({ ...request, confirmedState: state })).status).toBe('dismissed');
    expect(h.ipc).toHaveBeenCalledWith(4100, '/api/sessions/s1/close', expect.anything());
    expect(h.close).toHaveBeenCalledTimes(1);
  });
  it('rejects a live shared adopt even before its metadata reaches storage', async () => {
    active.set(CHAT, { larkAppId: APP, session: h.rows[0], chatId: CHAT, scope: 'chat', adoptedFrom: 'tmux:test' } as DaemonSession);
    expect((await dismissSessionGroup(request)).status).toBe('unsupported');
    expect(h.close).not.toHaveBeenCalled();
  });
  it('invalidates confirmation when the live generation changes', async () => {
    const live = { larkAppId: APP, session: h.rows[0], chatId: CHAT, scope: 'chat', spawnedAt: 1 } as DaemonSession;
    active.set(CHAT, live);
    const state = await confirmation(); live.spawnedAt = 2;
    expect((await dismissSessionGroup({ ...request, confirmedState: state })).status).toBe('confirm');
    expect(h.close).not.toHaveBeenCalled();
  });
  it('preserves the group when registration changes during teardown', async () => {
    const state = await confirmation();
    h.close.mockImplementation(async () => {
      h.rows[0].status = 'closed'; h.entry!.lastSessionId = 'replacement';
      return { ok: true, known: true, alreadyClosed: false, outcome: 'closed' };
    });
    expect((await dismissSessionGroup({ ...request, confirmedState: state })).status).toBe('changed');
    expect(h.disband).not.toHaveBeenCalled();
  });
});

describe('dismissSessionGroup in an ordinary group', () => {
  // No session-group registration; invoked from inside a topic, as a topic group always is.
  const group = { ...request, rootId: 'om_topic_1', chatType: 'group' };
  const topic = (sessionId: string, workingDir: string): Session =>
    ({ ...h.rows[0], sessionId, scope: 'thread', rootMessageId: `om_${sessionId}`, workingDir });
  async function groupConfirmed() {
    const result = await dismissSessionGroup(group);
    expect(result.status).toBe('confirm');
    if (result.status !== 'confirm') throw new Error('missing confirmation');
    return result;
  }
  beforeEach(() => {
    h.entry = undefined;
    h.rows = [topic('t1', '/repo-wt-a'), topic('t2', '/repo-wt-b')];
  });

  it('lists every local session in the group without touching anything first', async () => {
    h.peers = [peer('p1')];
    const result = await groupConfirmed();
    expect(result.ordinaryGroup).toBe(true);
    expect(result.sessions.map(s => [s.larkAppId, s.session.sessionId, s.resident])).toEqual([
      [APP, 't1', false], [APP, 't2', false], ['cli_other', 'p1', false],
    ]);
    expect(h.owns).toHaveBeenCalledWith(APP, CHAT);
    expect(h.close).not.toHaveBeenCalled(); expect(h.ipc).not.toHaveBeenCalled(); expect(h.disband).not.toHaveBeenCalled();
  });
  it('closes every topic session, live or stored, then disbands the whole group', async () => {
    active.set('om_t3', { larkAppId: APP, session: topic('t3', '/repo-wt-a'), chatId: CHAT, scope: 'thread' } as DaemonSession);
    h.peers = [{ ...peer('p1'), workingDir: '/repo-wt-c' }];
    const { state } = await groupConfirmed();
    expect(await dismissSessionGroup({ ...group, confirmedState: state }))
      .toEqual({
        status: 'dismissed',
        workingDirs: ['/repo-wt-a', '/repo-wt-b', '/repo-wt-c'],
        closedSessionCount: 4,
        ordinaryGroup: true,
      });
    expect(h.close.mock.calls.map(c => c[0])).toEqual(['t1', 't2', 't3']);
    expect(h.ipc).toHaveBeenCalledWith(4100, '/api/sessions/p1/close', expect.objectContaining({ method: 'POST' }));
    expect(h.disband).toHaveBeenCalledWith(APP, CHAT);
    const lastClose = Math.max(...h.close.mock.invocationCallOrder, ...h.ipc.mock.invocationCallOrder);
    expect(lastClose).toBeLessThan(h.disband.mock.invocationCallOrder[0]);
    // Nothing is registered for an ordinary group.
    expect(h.remove).not.toHaveBeenCalled();
  });
  it('persists the closed attempt on an unconfirmed read-back and restores it on retry', async () => {
    const offered = await dismissSessionGroup({ ...group, disbandChat: false });
    expect(offered.status).toBe('confirm');
    if (offered.status !== 'confirm') return;
    h.retained.mockResolvedValue(undefined);
    const result = await dismissSessionGroup({ ...group, disbandChat: false, confirmedState: offered.keepChatState });
    expect(result).toMatchObject({
      status: 'retention_failed', error: 'chat_retention_unconfirmed',
      workingDirs: ['/repo-wt-a', '/repo-wt-b'], closedSessionCount: 2,
    });
    expect(h.disband).not.toHaveBeenCalled();
    expect(getPendingDismiss(TEST_DATA_DIR, CHAT)).toMatchObject({
      workingDirs: ['/repo-wt-a', '/repo-wt-b'], closedSessionCount: 2,
    });
    // The temporary admission fence used during the failed probe is released.
    expect(withChatSessionCreationFenceSync(TEST_DATA_DIR, CHAT, false, () => 'retryable')).toBe('retryable');

    h.retained.mockResolvedValue(true);
    const retryOffer = await dismissSessionGroup({ ...group, disbandChat: false });
    expect(retryOffer.status).toBe('confirm');
    if (retryOffer.status !== 'confirm') return;
    expect(await dismissSessionGroup({ ...group, disbandChat: false, confirmedState: retryOffer.keepChatState })).toEqual({
      status: 'closed', workingDirs: ['/repo-wt-a', '/repo-wt-b'], closedSessionCount: 2, ordinaryGroup: true,
    });
    expect(getPendingDismiss(TEST_DATA_DIR, CHAT)).toBeUndefined();
  });

  it('fences peer admission across the retained read-back and rechecks inventory afterward', async () => {
    const offered = await dismissSessionGroup({ ...group, disbandChat: false });
    expect(offered.status).toBe('confirm');
    if (offered.status !== 'confirm') return;
    h.retained.mockImplementation(async () => {
      expect(() => withChatSessionCreationFenceSync(TEST_DATA_DIR, CHAT, false, () => 'peer-write'))
        .toThrow(ChatDeletionInProgressError);
      // A non-cooperating writer is still caught by the post-await inventory check.
      h.peers.push(peer('peer-resumed-during-probe'));
      return true;
    });
    const result = await dismissSessionGroup({ ...group, disbandChat: false, confirmedState: offered.keepChatState });
    expect(result.status).toBe('changed');
    expect(h.ipc).not.toHaveBeenCalled();
    expect(withChatSessionCreationFenceSync(TEST_DATA_DIR, CHAT, false, () => 'released')).toBe('released');
  });

  it('does not report keep-chat success after the chat is disbanded during teardown', async () => {
    const offered = await dismissSessionGroup({ ...group, disbandChat: false });
    expect(offered.status).toBe('confirm');
    if (offered.status !== 'confirm') return;
    h.gone.mockResolvedValue('disbanded');
    h.retained.mockResolvedValue(undefined);
    const result = await dismissSessionGroup({ ...group, disbandChat: false, confirmedState: offered.keepChatState });
    expect(result).toMatchObject({ status: 'retention_failed', error: 'chat_already_disbanded' });
    expect(h.gone).toHaveBeenCalledWith(APP, CHAT);
    expect(h.disband).not.toHaveBeenCalled();
    expect(h.remove).not.toHaveBeenCalled();
  });

  it('keeps an ordinary group and its registration-free ownership checks in keep-chat mode', async () => {
    const offered = await dismissSessionGroup({ ...group, disbandChat: false });
    expect(offered.status).toBe('confirm');
    if (offered.status !== 'confirm') return;
    expect(offered.state).toBe(offered.keepChatState);
    expect(await dismissSessionGroup({ ...group, disbandChat: false, confirmedState: offered.keepChatState })).toEqual({
      status: 'closed', workingDirs: ['/repo-wt-a', '/repo-wt-b'], closedSessionCount: 2, ordinaryGroup: true,
    });
    expect(h.owns).toHaveBeenCalledWith(APP, CHAT);
    expect(h.close.mock.calls.map(call => call[0])).toEqual(['t1', 't2']);
    expect(h.disband).not.toHaveBeenCalled();
    expect(h.remove).not.toHaveBeenCalled();
  });
  it('disbands a group with no session after confirmation', async () => {
    h.rows = [];
    const { state, sessions } = await groupConfirmed();
    expect(sessions).toEqual([]);
    expect(await dismissSessionGroup({ ...group, confirmedState: state })).toEqual({
      status: 'dismissed', workingDirs: [], closedSessionCount: 0, ordinaryGroup: true,
    });
    expect(h.disband).toHaveBeenCalledTimes(1);
  });
  it('counts only targets closed from an open state when a peer reports alreadyClosed', async () => {
    h.peers = [{ ...peer('p1'), workingDir: '/repo-wt-c' }];
    h.ipc.mockImplementation(async (_port: number, path: string) => {
      const id = decodeURIComponent(path.split('/')[3]);
      const row = h.peers.find(p => p.sessionId === id);
      if (row) row.status = 'closed';
      return peerReply(200, { ok: true, outcome: 'closed', alreadyClosed: true, known: true });
    });
    const { state } = await groupConfirmed();
    expect(await dismissSessionGroup({ ...group, confirmedState: state }))
      .toEqual({
        status: 'dismissed',
        workingDirs: ['/repo-wt-a', '/repo-wt-b', '/repo-wt-c'],
        closedSessionCount: 2,
        ordinaryGroup: true,
      });
  });
  it('closes nothing and shows no card when ownership cannot be proven', async () => {
    h.owns.mockResolvedValue({ ok: false, reason: 'not_bot_owned' });
    expect(await dismissSessionGroup(group)).toEqual({ status: 'no_permission' });
    expect(h.close).not.toHaveBeenCalled(); expect(h.ipc).not.toHaveBeenCalled();
    expect(h.disband).not.toHaveBeenCalled(); expect(h.remove).not.toHaveBeenCalled();
  });
  it('re-checks ownership on confirmation and closes nothing once it is lost', async () => {
    h.peers = [peer('p1')];
    const { state } = await groupConfirmed();
    h.owns.mockResolvedValue({ ok: false, reason: 'not_bot_owned' });
    expect(await dismissSessionGroup({ ...group, confirmedState: state })).toEqual({ status: 'no_permission' });
    expect(h.close).not.toHaveBeenCalled(); expect(h.ipc).not.toHaveBeenCalled(); expect(h.disband).not.toHaveBeenCalled();
    expect(h.rows.every(r => r.status === 'active')).toBe(true);
  });
  it('treats a DM as unsupported without probing it', async () => {
    expect(await dismissSessionGroup({ ...group, chatType: 'p2p' })).toEqual({ status: 'unsupported' });
    expect(h.owns).not.toHaveBeenCalled(); expect(h.close).not.toHaveBeenCalled();
  });
  it('does not accept a session-group confirmation for the same chat', async () => {
    h.entry = { ownerOpenId: OWNER, lastSessionId: 't1', createdAt: 1, lastActiveAt: 1 };
    h.rows[0].scope = 'chat';
    const sessionGroupState = (await dismissSessionGroup(request));
    expect(sessionGroupState.status).toBe('confirm');
    h.entry = undefined;
    if (sessionGroupState.status !== 'confirm') return;
    expect((await dismissSessionGroup({ ...group, confirmedState: sessionGroupState.state })).status).toBe('confirm');
    expect(h.close).not.toHaveBeenCalled();
  });
  it.each(['row', 'live'])('refuses a shared adopt it cannot end (%s)', async shape => {
    if (shape === 'row') h.rows[1].adoptedFrom = 'tmux:test';
    else active.set('om_t3', { larkAppId: APP, session: topic('t3', '/x'), chatId: CHAT, scope: 'thread', adoptedFrom: 'tmux:test' } as unknown as DaemonSession);
    expect((await dismissSessionGroup(group)).status).toBe('shared_adopt');
    expect(h.close).not.toHaveBeenCalled();
  });
  it('refuses before confirmation when a peer bot is offline', async () => {
    h.peers = [peer('p1', 'cli_third')];
    h.online.mockImplementation((app: string) => app === 'cli_third' ? null : { larkAppId: app, ipcPort: 4100 });
    expect(await dismissSessionGroup(group)).toEqual({ status: 'peer_offline', larkAppIds: ['cli_third'] });
    expect(h.close).not.toHaveBeenCalled();
  });
  it('identifies an offline peer with active sessions when multi-Bot coverage is incomplete', async () => {
    h.owns.mockResolvedValue({ ok: false, reason: 'multi_bot_unverified' });
    h.peers = [peer('p1', 'cli_offline')];
    h.online.mockImplementation((app: string) => app === 'cli_offline' ? null : { larkAppId: app, ipcPort: 4100 });
    expect(await dismissSessionGroup(group)).toEqual({ status: 'peer_offline', larkAppIds: ['cli_offline'] });
    expect(h.close).not.toHaveBeenCalled();
    expect(h.disband).not.toHaveBeenCalled();
  });
  it('re-confirms when a session appears after the card was shown', async () => {
    const { state } = await groupConfirmed();
    h.rows.push(topic('t9', '/x'));
    expect((await dismissSessionGroup({ ...group, confirmedState: state })).status).toBe('confirm');
    expect(h.close).not.toHaveBeenCalled();
  });
  it('keeps the group when a session cannot be closed safely', async () => {
    const { state } = await groupConfirmed();
    h.close.mockImplementation(async (id: string) => id === 't2'
      ? { ok: false, alreadyClosed: false, error: 'riff_cancel_failed', retryable: true }
      : { ok: true, known: true, alreadyClosed: false, outcome: 'closed' });
    const result = await dismissSessionGroup({ ...group, confirmedState: state });
    expect(result.status).toBe('close_failed');
    expect('detail' in result && result.detail).toContain('riff_cancel_failed');
    expect(h.disband).not.toHaveBeenCalled();
  });
  it('keeps the group when a residual remains', async () => {
    const { state } = await groupConfirmed();
    h.close.mockResolvedValue({ ok: true, known: true, alreadyClosed: false, outcome: 'closed_with_residual', residual: { reason: 'mojo_lineage_quarantined', taskId: 'survivor' } });
    expect((await dismissSessionGroup({ ...group, confirmedState: state })).status).toBe('residual');
    expect(h.disband).not.toHaveBeenCalled();
  });
  it('keeps the group when a new session appears during teardown', async () => {
    const { state } = await groupConfirmed();
    const close = h.close.getMockImplementation()!;
    h.close.mockImplementation(async (id: string) => {
      if (id === 't2') h.peers.push(peer('p9'));
      return close(id);
    });
    expect((await dismissSessionGroup({ ...group, confirmedState: state })).status).toBe('changed');
    expect(h.disband).not.toHaveBeenCalled();
  });
  it('retains every ordinary-group worktree offer when a refused disband is retried', async () => {
    const { state } = await groupConfirmed();
    h.disband.mockResolvedValueOnce({ ok: false, error: 'forbidden' });
    expect(await dismissSessionGroup({ ...group, confirmedState: state })).toMatchObject({
      status: 'disband_failed', workingDirs: ['/repo-wt-a', '/repo-wt-b'], closedSessionCount: 2,
    });
    expect(h.rows.every(r => r.status === 'closed')).toBe(true);
    expect(withChatSessionCreationFenceSync(TEST_DATA_DIR, CHAT, false, () => 'retained-retry')).toBe('retained-retry');
    const next = await groupConfirmed();
    expect(next.sessions).toEqual([]);
    expect(await dismissSessionGroup({ ...group, confirmedState: next.state })).toEqual({
      status: 'dismissed', workingDirs: ['/repo-wt-a', '/repo-wt-b'], closedSessionCount: 2, ordinaryGroup: true,
    });
    expect(getPendingDismiss(TEST_DATA_DIR, CHAT)).toBeUndefined();
  });
  it('keeps an uncertain disband outcome fail-closed for later admissions', async () => {
    const { state } = await groupConfirmed();
    h.disband.mockResolvedValue({ ok: false, error: 'timeout' });
    h.retained.mockResolvedValue(undefined);
    expect(await dismissSessionGroup({ ...group, confirmedState: state })).toMatchObject({
      status: 'disband_failed', workingDirs: ['/repo-wt-a', '/repo-wt-b'], closedSessionCount: 2,
    });
    expect(() => withChatSessionCreationFenceSync(TEST_DATA_DIR, CHAT, false, () => 'unknown'))
      .toThrow(ChatDeletionInProgressError);
    expect(getPendingDismiss(TEST_DATA_DIR, CHAT)).toBeDefined();
    expect(await dismissSessionGroup(group)).toMatchObject({
      status: 'disband_failed', error: 'deletion_guard_unconfirmed',
    });
    expect(() => withChatSessionCreationFenceSync(TEST_DATA_DIR, CHAT, false, () => 'still-unknown'))
      .toThrow(ChatDeletionInProgressError);
  });

  it('reconciles an earlier pending guard and journal before keep-chat success', async () => {
    const { state } = await groupConfirmed();
    h.disband.mockResolvedValue({ ok: false, error: 'timeout' });
    h.retained.mockResolvedValue(undefined);
    expect((await dismissSessionGroup({ ...group, confirmedState: state })).status).toBe('disband_failed');
    expect(getPendingDismiss(TEST_DATA_DIR, CHAT)).toBeDefined();

    h.retained.mockResolvedValue(true);
    const offered = await dismissSessionGroup({ ...group, disbandChat: false });
    expect(offered.status).toBe('confirm');
    if (offered.status !== 'confirm') return;
    const result = await dismissSessionGroup({ ...group, disbandChat: false, confirmedState: offered.keepChatState });
    expect(result).toEqual({
      status: 'closed', workingDirs: ['/repo-wt-a', '/repo-wt-b'], closedSessionCount: 2, ordinaryGroup: true,
    });
    expect(getPendingDismiss(TEST_DATA_DIR, CHAT)).toBeUndefined();
    // The user-visible success must coincide with a writable admission fence.
    expect(withChatSessionCreationFenceSync(TEST_DATA_DIR, CHAT, false, () => 'admitted')).toBe('admitted');
  });

  it('restores a newly closed session after journal cleanup fails once', async () => {
    const { state } = await groupConfirmed();
    h.disband.mockResolvedValue({ ok: false, error: 'timeout' });
    h.retained.mockResolvedValue(undefined);
    expect((await dismissSessionGroup({ ...group, confirmedState: state })).status).toBe('disband_failed');
    h.rows.push({ ...topic('new-c', '/wt/new-c'), status: 'active' });
    const pendingPath = join(TEST_DATA_DIR, 'pending-dismiss.json');
    let retainedCalls = 0;
    let pendingAfterMerge = '';
    h.retained.mockImplementation(async () => {
      retainedCalls++;
      if (retainedCalls === 3) {
        // The current attempt has already merged. Capture that real journal,
        // then make the subsequent clear fail through the actual store reader.
        pendingAfterMerge = readFileSync(pendingPath, 'utf8');
        writeFileSync(pendingPath, '{invalid json');
      }
      return true;
    });

    const offered = await dismissSessionGroup({ ...group, disbandChat: false });
    expect(offered.status).toBe('confirm');
    if (offered.status !== 'confirm') return;
    expect(await dismissSessionGroup({ ...group, disbandChat: false, confirmedState: offered.keepChatState })).toEqual({
      status: 'retention_failed', error: 'pending_store_unavailable',
      workingDirs: ['/repo-wt-a', '/repo-wt-b', '/wt/new-c'], closedSessionCount: 3, ordinaryGroup: true,
    });
    writeFileSync(pendingPath, pendingAfterMerge);
    expect(getPendingDismiss(TEST_DATA_DIR, CHAT)).toMatchObject({
      workingDirs: ['/repo-wt-a', '/repo-wt-b', '/wt/new-c'], closedSessionCount: 3,
    });

    const retryOffer = await dismissSessionGroup({ ...group, disbandChat: false });
    expect(retryOffer.status).toBe('confirm');
    if (retryOffer.status !== 'confirm') return;
    expect(await dismissSessionGroup({ ...group, disbandChat: false, confirmedState: retryOffer.keepChatState })).toEqual({
      status: 'closed', workingDirs: ['/repo-wt-a', '/repo-wt-b', '/wt/new-c'], closedSessionCount: 3, ordinaryGroup: true,
    });
    expect(getPendingDismiss(TEST_DATA_DIR, CHAT)).toBeUndefined();
  });

  it('treats a post-commit journal clear error as success only after an empty read-back', async () => {
    const offered = await dismissSessionGroup({ ...group, disbandChat: false });
    expect(offered.status).toBe('confirm');
    if (offered.status !== 'confirm') return;
    const clearAfterCommit: typeof actualClearPendingDismiss = (dataDir, chatId) => {
      actualClearPendingDismiss(dataDir, chatId);
      // Model rename() having committed before directory fsync fails.
      throw new Error('post-commit directory fsync failure');
    };
    const result = await dismissSessionGroup({
      ...group, disbandChat: false, confirmedState: offered.keepChatState, clearPending: clearAfterCommit,
    });
    expect(result).toEqual({
      status: 'closed', workingDirs: ['/repo-wt-a', '/repo-wt-b'], closedSessionCount: 2, ordinaryGroup: true,
    });
    expect(getPendingDismiss(TEST_DATA_DIR, CHAT)).toBeUndefined();
    expect(withChatSessionCreationFenceSync(TEST_DATA_DIR, CHAT, false, () => 'admitted')).toBe('admitted');
  });

  it('retains the current attempt when guard abort fails and a later retry succeeds', async () => {
    const { state } = await groupConfirmed();
    h.disband.mockResolvedValue({ ok: false, error: 'timeout' });
    h.retained.mockResolvedValue(undefined);
    expect((await dismissSessionGroup({ ...group, confirmedState: state })).status).toBe('disband_failed');
    h.rows.push({ ...topic('new-c', '/wt/new-c'), status: 'active' });

    h.retained.mockReset();
    h.retained
      .mockResolvedValueOnce(true) // offer pre-check: the retained chat may continue
      .mockResolvedValueOnce(true) // confirmation pre-check
      .mockImplementationOnce(async () => {
        // Replace the operation phase after finishRetainedDismissal captured
        // the pending guard but before its abort: the real abort must fail.
        getChatDeletionGuardSync(TEST_DATA_DIR, CHAT)!.complete();
        return true;
      })
      .mockResolvedValue(true);
    const offered = await dismissSessionGroup({ ...group, disbandChat: false });
    expect(offered.status).toBe('confirm');
    if (offered.status !== 'confirm') return;
    expect(await dismissSessionGroup({ ...group, disbandChat: false, confirmedState: offered.keepChatState })).toEqual({
      status: 'retention_failed', error: 'deletion_guard_abort_failed',
      workingDirs: ['/repo-wt-a', '/repo-wt-b', '/wt/new-c'], closedSessionCount: 3, ordinaryGroup: true,
    });
    expect(getPendingDismiss(TEST_DATA_DIR, CHAT)).toMatchObject({
      workingDirs: ['/repo-wt-a', '/repo-wt-b', '/wt/new-c'], closedSessionCount: 3,
    });

    // Model explicit operator recovery of the now-inconsistent marker. The
    // journal, not the closed inventory, carries the next successful receipt.
    rmSync(join(TEST_DATA_DIR, 'chat-deletion-guards'), { recursive: true, force: true });
    const retryOffer = await dismissSessionGroup({ ...group, disbandChat: false });
    expect(retryOffer.status).toBe('confirm');
    if (retryOffer.status !== 'confirm') return;
    expect(await dismissSessionGroup({ ...group, disbandChat: false, confirmedState: retryOffer.keepChatState })).toEqual({
      status: 'closed', workingDirs: ['/repo-wt-a', '/repo-wt-b', '/wt/new-c'], closedSessionCount: 3, ordinaryGroup: true,
    });
    expect(getPendingDismiss(TEST_DATA_DIR, CHAT)).toBeUndefined();
  });

  it('safely refuses keep-chat while an earlier disband remains unconfirmed', async () => {
    const { state } = await groupConfirmed();
    h.disband.mockResolvedValue({ ok: false, error: 'timeout' });
    h.retained.mockResolvedValue(undefined);
    expect((await dismissSessionGroup({ ...group, confirmedState: state })).status).toBe('disband_failed');
    h.close.mockClear();

    const result = await dismissSessionGroup({ ...group, disbandChat: false });
    expect(result).toMatchObject({ status: 'retention_failed', error: 'chat_retention_unconfirmed' });
    expect(h.close).not.toHaveBeenCalled();
    expect(getPendingDismiss(TEST_DATA_DIR, CHAT)).toBeDefined();
    expect(() => withChatSessionCreationFenceSync(TEST_DATA_DIR, CHAT, false, () => 'blocked'))
      .toThrow(ChatDeletionInProgressError);
  });

  it.each(['retained', 'disbanded'] as const)('recovers a sticky pending marker on explicit retry: %s', async outcome => {
    const { state } = await groupConfirmed();
    h.disband.mockResolvedValue({ ok: false, error: 'timeout' });
    h.retained.mockResolvedValue(undefined);
    expect((await dismissSessionGroup({ ...group, confirmedState: state })).status).toBe('disband_failed');
    expect(() => withChatSessionCreationFenceSync(TEST_DATA_DIR, CHAT, false, () => 'before-retry'))
      .toThrow(ChatDeletionInProgressError);

    if (outcome === 'retained') {
      h.gone.mockResolvedValue(undefined);
      h.retained.mockResolvedValue(true);
      h.disband.mockResolvedValue({ ok: true });
    } else {
      h.gone.mockResolvedValue('disbanded');
      h.owns.mockResolvedValue({ ok: false, reason: 'not_bot_owned' });
      h.owns.mockClear();
    }
    const next = outcome === 'retained' ? await groupConfirmed() : undefined;
    const result = await dismissSessionGroup(outcome === 'retained'
      ? { ...group, confirmedState: next!.state }
      : group);
    expect(result).toEqual({
      status: 'dismissed', workingDirs: ['/repo-wt-a', '/repo-wt-b'], closedSessionCount: 2, ordinaryGroup: true,
    });
    expect(h.disband).toHaveBeenCalledTimes(outcome === 'retained' ? 2 : 1);
    if (outcome === 'disbanded') expect(h.owns).not.toHaveBeenCalled();
    expect(getPendingDismiss(TEST_DATA_DIR, CHAT)).toBeUndefined();
    expect(() => withChatSessionCreationFenceSync(TEST_DATA_DIR, CHAT, false, () => 'completed'))
      .toThrow(ChatDeletionInProgressError);
  });

  it('completes the tombstone and merges the receipt when read-back proves disbanding', async () => {
    const { state } = await groupConfirmed();
    h.disband.mockResolvedValue({ ok: false, error: 'timeout' });
    h.gone.mockResolvedValue('disbanded');
    const result = await dismissSessionGroup({ ...group, confirmedState: state, trustedHost: true });
    expect(result).toMatchObject({
      status: 'dismissed', workingDirs: ['/repo-wt-a', '/repo-wt-b'], closedSessionCount: 2,
    });
    expect('disbandedByAppId' in result).toBe(false);
    expect(() => withChatSessionCreationFenceSync(TEST_DATA_DIR, CHAT, false, () => 'completed'))
      .toThrow(ChatDeletionInProgressError);
    expect(getPendingDismiss(TEST_DATA_DIR, CHAT)).toBeUndefined();
  });

  it('holds the peer admission fence through membership revalidation and final disband', async () => {
    let proofCalls = 0;
    h.owns.mockImplementation(async () => {
      proofCalls++;
      if (proofCalls === 3) {
        expect(() => withChatSessionCreationFenceSync(TEST_DATA_DIR, CHAT, false, () =>
          h.rows.push(topic('peer-after-final-check', '/wt/late')))).toThrow(ChatDeletionInProgressError);
      }
      return { ok: true, multiBot: true, onlinePeers: [] };
    });
    const { state } = await groupConfirmed();
    h.disband.mockImplementation(async () => {
      await withBotTurnAdmission('cli_peer', () => {
        expect(() => withChatSessionCreationFenceSync(TEST_DATA_DIR, CHAT, false, () =>
          h.rows.push(topic('peer-during-disband', '/wt/disband')))).toThrow(ChatDeletionInProgressError);
      });
      return { ok: true };
    });
    expect(await dismissSessionGroup({ ...group, confirmedState: state })).toEqual({
      status: 'dismissed', workingDirs: ['/repo-wt-a', '/repo-wt-b'], closedSessionCount: 2, ordinaryGroup: true,
    });
    expect(h.rows.some(row => row.sessionId.includes('peer-'))).toBe(false);
    expect(() => withChatSessionCreationFenceSync(TEST_DATA_DIR, CHAT, false, () => 'completed'))
      .toThrow(ChatDeletionInProgressError);
  });

  it('falls back to a verified online peer owner after the current Bot cannot disband', async () => {
    h.owns.mockResolvedValue({
      ok: true,
      multiBot: true,
      onlinePeers: [{ larkAppId: 'cli_owner', ipcPort: 4100 }],
    });
    const { state } = await groupConfirmed();
    h.disband.mockResolvedValue({ ok: false, error: 'not_owner' });
    h.ipc.mockImplementation(async (_port: number, path: string) => {
      if (path === `/api/groups/${CHAT}/disband`) {
        expect(() => withChatSessionCreationFenceSync(TEST_DATA_DIR, CHAT, false, () => 'late'))
          .toThrow(ChatDeletionInProgressError);
        return peerReply(200, { ok: true });
      }
      throw new Error(`unexpected IPC ${path}`);
    });
    expect(await dismissSessionGroup({ ...group, confirmedState: state })).toEqual({
      status: 'dismissed', workingDirs: ['/repo-wt-a', '/repo-wt-b'], closedSessionCount: 2, ordinaryGroup: true,
    });
    expect(h.disband).toHaveBeenCalledWith(APP, CHAT);
    expect(h.ipc).toHaveBeenCalledWith(4100, `/api/groups/${CHAT}/disband`, expect.objectContaining({ method: 'POST' }));
  });
  it('reports the actual peer executor to trusted host callers', async () => {
    h.owns.mockResolvedValue({
      ok: true, multiBot: true, onlinePeers: [{ larkAppId: 'cli_owner', ipcPort: 4100 }],
    });
    h.disband.mockResolvedValue({ ok: false, error: 'not_owner' });
    h.ipc.mockResolvedValue(peerReply(200, { ok: true }));
    const result = await dismissSessionGroup({ ...group, trustedHost: true });
    expect(result).toMatchObject({
      status: 'dismissed', disbandedByAppId: 'cli_owner', cleanupWorkingDirs: ['/repo-wt-a', '/repo-wt-b'],
    });
  });
  it('lets trusted host IPC close privately without disbanding or creating pending state', async () => {
    const result = await dismissSessionGroup({
      ...group, trustedHost: true, disbandChat: false, cardVisibility: 'private',
    });
    expect(result).toEqual({
      status: 'closed', workingDirs: ['/repo-wt-a', '/repo-wt-b'], closedSessionCount: 2,
      cleanupWorkingDirs: ['/repo-wt-a', '/repo-wt-b'], ordinaryGroup: true,
    });
    expect(h.close).toHaveBeenCalledWith('t1', { cardVisibility: 'private' });
    expect(h.close).toHaveBeenCalledWith('t2', { cardVisibility: 'private' });
    expect(h.disband).not.toHaveBeenCalled();
    expect(getPendingDismiss(TEST_DATA_DIR, CHAT)).toBeUndefined();
    expect(withChatSessionCreationFenceSync(TEST_DATA_DIR, CHAT, false, () => 'close-only')).toBe('close-only');
  });
  it('serializes duplicate confirmations so the group is disbanded once', async () => {
    const { state } = await groupConfirmed();
    const outcomes = await Promise.all([1, 2].map(() => dismissSessionGroup({ ...group, confirmedState: state })));
    expect(outcomes.filter(r => r.status === 'dismissed')).toHaveLength(1);
    expect(h.disband).toHaveBeenCalledTimes(1);
  });
  it('serializes cross-daemon dismissal before close so the winner counts every session', async () => {
    const first = { ...topic('s-a', '/wt/a'), larkAppId: 'app-a' };
    const second = { ...topic('s-b', '/wt/b'), larkAppId: 'app-b' };
    h.rows = [first, second];
    h.peers = [];
    let groupGone = false;
    h.owns.mockImplementation(async () => groupGone
      ? { ok: false, reason: 'not_bot_owned' }
      : { ok: true, multiBot: false, onlinePeers: [] });
    h.online.mockImplementation((app: string) => ({ larkAppId: app, ipcPort: app === 'app-a' ? 4101 : 4102 }));
    const closeRow = (id: string) => {
      const row = h.rows.find(candidate => candidate.sessionId === id)!;
      const alreadyClosed = row.status !== 'active';
      row.status = 'closed';
      return alreadyClosed;
    };
    h.close.mockImplementation(async (id: string) => ({
      ok: true, known: true, outcome: 'closed', alreadyClosed: closeRow(id),
    }));
    h.ipc.mockImplementation(async (_port: number, path: string) => {
      const id = decodeURIComponent(path.split('/')[3]);
      return peerReply(200, { ok: true, known: true, outcome: 'closed', alreadyClosed: closeRow(id) });
    });

    const confirmFor = async (larkAppId: string) => {
      const request = { ...group, larkAppId, activeSessions: new Map<string, DaemonSession>() };
      const result = await dismissSessionGroup(request);
      expect(result.status).toBe('confirm');
      if (result.status !== 'confirm') throw new Error('missing confirmation');
      return { request, state: result.state };
    };
    const a = await confirmFor('app-a');
    const b = await confirmFor('app-b');

    let notifyDisbandStarted!: () => void;
    const disbandStarted = new Promise<void>(resolve => { notifyDisbandStarted = resolve; });
    let releaseDisband!: () => void;
    const disbandGate = new Promise<void>(resolve => { releaseDisband = resolve; });
    h.disband.mockImplementation(async () => {
      notifyDisbandStarted();
      await disbandGate;
      groupGone = true;
      return { ok: true };
    });

    const aDone = dismissSessionGroup({ ...a.request, confirmedState: a.state });
    await disbandStarted;
    const bDone = dismissSessionGroup({ ...b.request, confirmedState: b.state });
    expect(h.rows.every(row => row.status === 'closed')).toBe(true);
    releaseDisband();

    expect(await aDone).toEqual({
      status: 'dismissed', workingDirs: ['/wt/a', '/wt/b'], closedSessionCount: 2, ordinaryGroup: true,
    });
    expect(await bDone).toEqual({ status: 'no_permission' });
    expect(h.disband).toHaveBeenCalledTimes(1);
    expect(getPendingDismiss(TEST_DATA_DIR, CHAT)).toBeUndefined();
  });
});
