import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { bulkDashboardRowOptions, composeRowFromClosed } from '../../src/core/dashboard-rows.js';
import type { Session } from '../../src/types.js';
import { attachSessionTaskStatus, includesSessionTaskStatus } from '../../src/dashboard/session-task-status-include.js';
import {
  applyExecutionPulses, claimNudgeSend, confirmNudgeSent, createTaskInStore, disableBinding, enableBinding,
  ensureNodeInStore, findActiveTaskInState, loadSecretaryState, markNudgeCrossed, renderBoardMarkdown,
  renderPromptBoardInjection, reopenTaskInStore, resolveLiveTurnToken, updateTaskInStore,
} from '../../src/secretary-v2/index.js';
import { runSecretaryPulseSweep, type SecretaryV2HostDeps } from '../../src/secretary-v2/host.js';
import { localPulseSource, type PersistedPulseSession } from '../../src/secretary-v2/pulse-local.js';
import { pulseThresholds, type PulseSnapshot } from '../../src/secretary-v2/pulse.js';

const start = Date.parse('2026-12-29T12:00:00+08:00');
const executor = 'cli_worker';
const group = 'oc_group';
const topic = 'om_root';
const folders: string[] = [];
const row = {
  chatId: group, scope: 'thread', rootMessageId: topic, sessionId: 'session-private-id', larkAppId: executor,
  lastMessageAt: start, status: 'working', summary: 'SENSITIVE', workingDir: 'SENSITIVE',
};

afterEach(() => {
  while (folders.length) rmSync(folders.pop()!, { recursive: true, force: true });
  vi.unstubAllEnvs();
});

function fixture() {
  const dataDir = mkdtempSync(join(tmpdir(), 'sec-pulse-'));
  folders.push(dataDir);
  const ctx = { dataDir, secretaryAppId: 'cli_sec', ownerUnionId: 'on_owner' };
  const identity = { ...ctx, ownerOpenId: 'ou_owner', dmChatId: 'oc_dm' };
  const binding = enableBinding(dataDir, identity);
  ensureNodeInStore(ctx, { kind: 'group', chatId: group, name: 'Group' });
  const node = ensureNodeInStore(ctx, { kind: 'topic', chatId: group, topicId: topic, name: 'Topic' });
  const add = (nodeId = node.id, appId = executor) => createTaskInStore(ctx, {
    nodeId, title: 'Test', assignee: { appId, name: 'Exec' }, now: start,
  }).task.ref;
  const ref = add();
  const read = (key = ref) => findActiveTaskInState(loadSecretaryState(ctx), key)!.task;
  const inputs: Record<string, unknown>[] = [{ ...row }];
  const request = vi.fn(async (_port: number, path: string, _init?: RequestInit) => {
    const url = new URL(path, 'http://localhost');
    if (url.pathname !== '/api/sessions') return new Response(null, { status: 404 });
    return Response.json({ sessions: attachSessionTaskStatus(inputs, includesSessionTaskStatus(url.searchParams)) });
  });
  const persisted = { ...row, scope: 'thread' as const, status: 'active' as const, lastMessageAt: new Date(start).toISOString() };
  const offlineSessions = vi.fn((): PersistedPulseSession[] => [persisted]);
  const discover = vi.fn(() => [{ larkAppId: executor, ipcPort: 2345 }]);
  const source = () => localPulseSource({ dataDir, localAppIds: new Set([executor]), request, offlineSessions, discover });
  const deps = {
    dataDir, appId: ctx.secretaryAppId, canOperate: () => true, groupContextReadState: () => ({ policy: 'normal' }),
    isBotInChat: vi.fn(async () => true), isUserInChat: vi.fn(async () => true), send: vi.fn(),
  } as unknown as SecretaryV2HostDeps;
  const scan = (seconds: number) => runSecretaryPulseSweep({ ...deps, now: () => new Date(start + seconds * 1000) }, source());
  return { ctx, node, ref, read, add, inputs, request, discover, offlineSessions, deps, source, scan, identity, binding };
}

describe('local execution pulse', () => {
  it('uses one dashboard read per local app, projects only matching rows and never exposes session text or IDs', async () => {
    const world = fixture();
    const main = world.add(group);
    const remote = world.add(group, 'cli_remote');
    world.inputs.push({ ...row, sessionId: 'another-private-id', scope: 'chat', status: 'idle',
      lastTurn: { outcome: 'delivered', at: start, turnId: 'turn-private-id', summary: 'SENSITIVE' } });
    await world.scan(0);
    expect(world.request).toHaveBeenCalledTimes(1);
    expect(world.request.mock.calls[0][2]?.signal).toBeInstanceOf(AbortSignal);
    expect(world.deps.isUserInChat).not.toHaveBeenCalled();
    expect(world.read().execution?.state).toBe('working');
    expect(world.read(main).execution).toMatchObject({ state: 'delivered_idle', turnId: 'turn-private-id' });
    expect(world.read(remote).execution).toBeUndefined();
    const state = loadSecretaryState(world.ctx);
    const ids = { sessionId: 'sec', turnId: 'turn', workerGeneration: 1 };
    const token = resolveLiveTurnToken(world.binding, state, { ...ids, secretaryAppId: world.ctx.secretaryAppId,
      inboundChatId: 'oc_dm', senderType: 'user', senderUnionId: 'on_owner' })!;
    const host = { ...ids, binding: world.binding, hasChatAccess: () => true, verifyTopicInChat: () => true };
    const prompt = renderPromptBoardInjection(token, state, host)!;
    expect(prompt).toContain('[pulse: working]');
    expect(prompt).toContain('[pulse: unobserved]');
    expect(JSON.stringify(state)).not.toContain('SENSITIVE');
    expect(prompt + renderBoardMarkdown(state)).not.toContain('private-id');
    expect(renderPromptBoardInjection(token, state, { ...host, hasChatAccess: id => id !== group })).not.toContain('pulse:');
  });

  it('checks membership only once per affected chat for new alerts, never for repeated samples', async () => {
    const world = fixture();
    world.add(group);
    world.inputs.length = 0;
    expect(await world.scan(179)).toBe(0);
    expect(world.deps.isBotInChat).not.toHaveBeenCalled();
    expect(await world.scan(180)).toBe(2);
    expect(await world.scan(240)).toBe(0);
    expect(world.deps.isBotInChat).toHaveBeenCalledTimes(1);
    expect(world.deps.isUserInChat).toHaveBeenCalledTimes(1);
  });

  it('rejects stale sessions, sibling threads and synthetic closed times; accepts fresh busySinceAt', async () => {
    const world = fixture();
    world.inputs[0].lastMessageAt = start - 30_001;
    world.inputs.push({ ...row, rootMessageId: 'om_sibling' }, { ...row, status: 'closed', sessionId: 'old' });
    expect(await world.scan(179)).toBe(0);
    expect(world.read().execution?.state).toBe('waiting_pickup');
    expect(await world.scan(180)).toBe(1);
    expect(await world.scan(240)).toBe(0);
    expect(world.read().execution?.reason).toBe('no_pickup');
    world.inputs[0].busySinceAt = start + 230_000;
    await world.scan(300);
    expect(world.read().execution).toMatchObject({ state: 'working', sessionId: row.sessionId });
    expect(world.read().execution?.lastAlertFingerprint).toBeUndefined();
  });

  it('does not attribute a shared chat or one executor session to several tasks', async () => {
    const world = fixture();
    world.inputs[0].scope = 'chat';
    expect(await world.scan(400)).toBe(0);
    expect(world.read().execution).toBeUndefined();
    world.inputs[0].scope = 'thread';
    world.add();
    expect(await world.scan(460)).toBe(0);
    expect(world.read().execution).toBeUndefined();
  });

  it('recognizes a real dashboard session created and closed before the first scan, not a recent close of an old session', async () => {
    const world = fixture();
    const closed = (createdAt: number) => ({ ...composeRowFromClosed({
      ...row, status: 'closed', scope: 'thread', chatType: 'group', createdAt: new Date(createdAt).toISOString(),
      lastMessageAt: new Date(createdAt).toISOString(), closedAt: new Date(start + 15_000).toISOString(),
    } as Session, bulkDashboardRowOptions) });
    world.inputs[0] = closed(start - 86_400_000);
    await world.scan(30);
    expect(world.read().execution?.state).toBe('waiting_pickup');
    world.inputs[0] = closed(start + 5_000);
    await world.scan(60);
    expect(world.read().execution?.state).toBe('closed');
    expect(await world.scan(180)).toBe(0);
  });

  it('isolates legacy, incomplete and future rows to their chat, but rejects foreign app evidence globally', async () => {
    const world = fixture();
    const valid = { ...row, taskStatus: { kind: 'working' } };
    const reply = (...sessions: unknown[]) => world.request.mockResolvedValueOnce(Response.json({ sessions }));
    reply(valid, { ...valid, chatId: 'old', larkAppId: '' }, { ...valid, chatId: 'other', rootMessageId: null },
      { ...valid, chatId: 'future', taskStatus: { kind: 'future' } });
    await world.scan(0);
    expect(world.read().execution?.state).toBe('working');
    reply({ ...valid, taskStatus: { kind: 'future' } });
    expect(await world.scan(200)).toBe(0);
    expect(world.read().execution?.state).toBe('unobserved');
    reply(valid, { ...valid, chatId: 'other', larkAppId: 'cli_foreign' });
    await world.scan(260);
    expect(world.read().execution?.state).toBe('unobserved');
  });

  it('does not charge a shared chat interruption to the main task until the topic has its own fresh thread', async () => {
    const world = fixture();
    const main = world.add(group);
    world.inputs[0] = { ...row, scope: 'chat', sessionId: 'shared', status: 'interrupted' };
    world.inputs.push({ ...row, lastMessageAt: start - 30_001 });
    await world.scan(0);
    expect(await world.scan(60)).toBe(0);
    expect(world.read(main).execution).toBeUndefined();
    expect(world.read().execution).toBeUndefined();
    expect(world.deps.isUserInChat).not.toHaveBeenCalled();
    world.inputs[1] = row;
    await world.scan(120);
    expect(world.read().execution?.state).toBe('working');
    expect(await world.scan(180)).toBe(1);
    expect(world.read(main).execution?.reason).toBe('interrupted');
  });

  it('rechecks shared chat ambiguity under the board lock if a topic task appears during membership lookup', async () => {
    const world = fixture();
    const main = world.add(group);
    updateTaskInStore(world.ctx, { ref: world.ref, status: 'waiting_you', actorKind: 'owner', by: 'owner', now: start });
    world.inputs[0] = { ...row, scope: 'chat', status: 'interrupted' };
    await world.scan(0);
    world.deps.isUserInChat = async () => { world.add(); return true; };
    expect(await world.scan(60)).toBe(0);
    expect(world.read(main).execution?.state).toBe('unobserved');
    expect(world.read(main).log.some(entry => entry.by === 'auto')).toBe(false);
  });

  it('keeps the offline timer and fingerprint independent of SQLite availability', async () => {
    const world = fixture();
    world.discover.mockReturnValue([]);
    const unavailable = () => { throw new Error('SQLite busy'); };
    world.offlineSessions.mockImplementationOnce(unavailable);
    await world.scan(0);
    expect(world.read().execution?.state).toBe('daemon_offline');
    expect(await world.scan(120)).toBe(1);
    world.offlineSessions.mockImplementation(unavailable);
    expect(await world.scan(180)).toBe(0);
    expect(await world.scan(300)).toBe(0);
    expect(world.read().execution?.since).toBe(start);
    expect(world.read().log.filter(entry => entry.by === 'auto')).toHaveLength(1);
  });

  it('filters private and invalid persisted rows and prefers the live identity over a recent close', async () => {
    const world = fixture();
    world.discover.mockReturnValue([]);
    const [active] = world.offlineSessions();
    world.offlineSessions.mockReturnValue([active, { ...active, status: 'closed', sessionId: 'closed' },
      { ...active, chatType: 'p2p', sessionId: 'private' }, { ...active, lastMessageAt: 'bad', sessionId: 'bad' }]);
    const snapshot = await world.source().snapshot(executor);
    expect(snapshot).toMatchObject({ kind: 'offline', sessions: [{ status: 'idle' }, { status: 'closed' }] });
    await world.scan(60);
    expect(world.read().execution?.sessionId).toBe(row.sessionId);
  });

  it.each(['attention', 'interrupted', 'limited', 'tui_prompt', 'pending_repo', 'stalled'] as const)(
    'times %s across sweeps, logs once until working, never nudges or closes', async reason => {
      const world = fixture();
      const blocked = { ...row, status: reason, agentAttention: reason === 'attention' ? { source: 'agent', reason: 'SENSITIVE' } : undefined,
        tuiPromptActive: reason === 'tui_prompt', pendingRepo: reason === 'pending_repo' };
      world.inputs[0] = blocked;
      const seconds = ['attention', 'interrupted', 'limited'].includes(reason) ? 30 : 120;
      expect(await world.scan(0)).toBe(0);
      expect(await world.scan(seconds - 1)).toBe(0);
      expect(await world.scan(seconds)).toBe(1);
      expect(await world.scan(seconds + 60)).toBe(0);
      expect(world.read().execution?.reason).toBe(reason);
      expect(world.read().log.filter(entry => entry.by === 'auto')).toHaveLength(1);
      expect(JSON.stringify(world.read())).not.toContain('SENSITIVE');
      expect(renderBoardMarkdown(loadSecretaryState(world.ctx))).toContain('secretary read');
      world.inputs[0] = row;
      await world.scan(200);
      world.inputs[0] = blocked;
      await world.scan(240);
      expect(await world.scan(240 + seconds)).toBe(1);
      expect(world.read().status).toBe('doing');
      expect(Date.parse(world.read().updatedAt)).toBe(start);
      expect(world.deps.send).not.toHaveBeenCalled();
    },
  );

  it('only consults persisted identity for missing heartbeat, not a broken or incompatible live IPC', async () => {
    const world = fixture();
    world.request.mockRejectedValueOnce(new Error('timeout')).mockResolvedValueOnce(Response.json({ sessions: [row] }));
    expect(await world.scan(200)).toBe(0);
    expect(await world.scan(320)).toBe(0);
    expect(world.offlineSessions).not.toHaveBeenCalled();
    expect(world.read().execution).toBeUndefined();
    world.discover.mockReturnValue([]);
    await world.scan(400);
    expect(world.read().execution?.state).toBe('daemon_offline');
    expect(await world.scan(519)).toBe(0);
    expect(await world.scan(520)).toBe(1);
    expect(world.offlineSessions).toHaveBeenCalledTimes(3);
    expect(world.request).toHaveBeenCalledTimes(2);
    expect(world.read().execution?.sessionId).toBe(row.sessionId);
  });

  it.each(['idle', 'closed'])('waits five minutes in %s and restarts the silence window on progress', async status => {
    const world = fixture();
    await world.scan(0);
    world.inputs[0].status = status;
    for (const seconds of [60, 120, 180, 240, 300]) expect(await world.scan(seconds)).toBe(0);
    updateTaskInStore(world.ctx, { ref: world.ref, actorKind: 'owner', by: 'owner', note: 'progress', now: start + 330_000 });
    for (const seconds of [360, 420, 480, 540, 629]) expect(await world.scan(seconds)).toBe(0);
    expect(await world.scan(630)).toBe(1);
    expect(world.read().execution?.reason).toBe('silent_idle');
    expect(world.read().status).toBe('doing');
  });

  it('rejects a stale sweep after off/on, a new batch, or concurrent observation', async () => {
    const world = fixture();
    const { ctx, node, ref, binding } = world;
    const snapshot: PulseSnapshot = { kind: 'online', sessions: [] };
    const old = [{ nodeId: node.id, task: world.read(), snapshot }];
    disableBinding(ctx.dataDir, ctx);
    const next = enableBinding(ctx.dataDir, world.identity);
    expect(applyExecutionPulses(ctx, binding.revision, old, start + 400_000)).toBe(0);
    await world.scan(120);
    expect(applyExecutionPulses(ctx, next.revision, old, start + 400_000)).toBe(0);
    const beforeClose = [{ ...old[0], task: world.read() }];
    const closed = updateTaskInStore(ctx, { ref, status: 'done', actorKind: 'owner', by: 'owner', now: start + 180_000 });
    const { week, completionId } = closed.archivedItem!;
    reopenTaskInStore(ctx, { ref, week, completionId, now: start + 300_000 });
    expect(applyExecutionPulses(ctx, next.revision, beforeClose, start + 400_000)).toBe(0);
    expect(world.read().execution?.dispatchedAt).toBe(start + 300_000);
    expect(await world.scan(400)).toBe(0);
  });

  it('resets pickup only for a confirmed nudge, then clears the pulse outside doing', async () => {
    const world = fixture();
    world.inputs.length = 0;
    await world.scan(180);
    const { ctx, ref, binding } = world;
    const claim = claimNudgeSend(ctx, { ref, targetChatId: group, targetTopicId: topic, by: 'owner',
      turnId: 'turn', requestId: 'request', mentionOpenIds: [], bodyText: 'check', expectedBindingRevision: binding.revision, now: start + 200_000 });
    if (claim.action !== 'send') throw new Error('expected nudge claim');
    const { requestKey, claimId } = claim.intent;
    markNudgeCrossed(ctx, { requestKey, claimId: claimId!, expectedBindingRevision: binding.revision,
      expectedTaskBatchId: world.read().taskBatchId, now: start + 210_000 });
    expect(world.read().execution?.reason).toBe('no_pickup');
    confirmNudgeSent(ctx, { requestKey, feishuMessageId: 'om_sent', now: start + 211_000 });
    expect(world.read().execution?.dispatchedAt).toBe(start + 210_000);
    expect(await world.scan(300)).toBe(0);
    updateTaskInStore(ctx, { ref, status: 'waiting_you', actorKind: 'owner', by: 'owner', now: start + 310_000 });
    expect(world.read().execution).toBeUndefined();
    await world.scan(600);
    expect(world.request).toHaveBeenCalledTimes(2);
  });

  it('respects strict mode, membership withdrawal, shutdown and environment overrides', async () => {
    const world = fixture();
    vi.stubEnv('BOTMUX_SECRETARY_PULSE_NO_PICKUP_SECONDS', '1');
    vi.stubEnv('BOTMUX_SECRETARY_PULSE_IDLE_SECONDS', '-1');
    expect(pulseThresholds().silent_idle).toBe(300_000);
    world.inputs.length = 0;
    world.deps.groupContextReadState = () => ({ policy: 'strict' });
    await world.scan(2);
    expect(world.request).not.toHaveBeenCalled();
    world.deps.groupContextReadState = () => ({ policy: 'normal' });
    world.deps.isUserInChat = async () => false;
    expect(await world.scan(3)).toBe(0);
    const controller = new AbortController();
    world.deps.isUserInChat = async () => { controller.abort(); return true; };
    expect(await runSecretaryPulseSweep(world.deps, world.source(), controller.signal)).toBe(0);
    world.deps.isUserInChat = async () => true;
    expect(await world.scan(4)).toBe(1);
  });

  it('skips the write when the task changed in the ledger while its snapshot was in flight', async () => {
    const world = fixture();
    const source = world.source();
    const originalSnapshot = source.snapshot.bind(source);
    source.snapshot = async appId => {
      updateTaskInStore(world.ctx, { ref: world.ref, note: 'owner progress', actorKind: 'owner', by: 'owner', now: start + 60_000 });
      return originalSnapshot(appId);
    };
    await runSecretaryPulseSweep({ ...world.deps, now: () => new Date(start + 120_000) }, source);
    expect(world.read().execution).toBeUndefined();
    expect(world.read().log.some(entry => entry.by === 'auto')).toBe(false);
  });

  it.each([
    ['p2p', { chatType: 'p2p' }],
    ['silent schedule', { activeTurnSilentSchedule: true }],
  ])('ignores %s rows instead of matching them to the topic task', async (_label, extra) => {
    const world = fixture();
    world.inputs.length = 0;
    world.inputs.push({ ...row, ...extra });
    await world.scan(0);
    expect(world.read().execution?.state).toBe('waiting_pickup');
    expect(world.read().execution?.sessionId).toBeUndefined();
  });

  it('never observes tasks on dm nodes even when a local session row exists', async () => {
    const world = fixture();
    ensureNodeInStore(world.ctx, { kind: 'dm', chatId: world.identity.dmChatId, name: 'DM' });
    const dmRef = createTaskInStore(world.ctx, {
      nodeId: world.identity.dmChatId, title: 'DM', assignee: { appId: executor, name: 'Exec' }, now: start,
    }).task.ref;
    world.inputs.push({ ...row, chatId: world.identity.dmChatId, scope: 'chat', sessionId: 'dm-session' });
    await world.scan(0);
    expect(world.read(dmRef).execution).toBeUndefined();
  });
});
