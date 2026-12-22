/** Real session-store persistence plus worker-fork boundary tests for internal tasks. */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

let tempDir: string;

vi.mock('../src/config.js', () => ({
  config: {
    session: { get dataDir() { return tempDir; } },
    daemon: { backendType: 'tmux', workingDir: '~', workingDirs: ['~'] },
  },
}));

vi.mock('../src/utils/logger.js', () => ({
  logger: { info: vi.fn(), error: vi.fn(), debug: vi.fn(), warn: vi.fn() },
}));

vi.mock('../src/core/worker-pool.js', async importOriginal => ({
  ...(await importOriginal<typeof import('../src/core/worker-pool.js')>()),
  dshRuntimeForSession: vi.fn((): 'official' | 'tui' | undefined => undefined),
  forkWorker: vi.fn((_ds: unknown, _prompt: unknown, turnId: unknown) => { order.push(`fork:${String(typeof turnId === 'object' ? (turnId as any).turnId : turnId)}`); return true; }),
  sendWorkerInput: vi.fn((_ds: unknown, _payload: unknown, turnId: unknown) => { order.push(`send:${String(turnId)}`); return true; }),
  getCurrentCliVersion: vi.fn(() => '1.0.0-test'),
  withActiveSessionKeyLock: vi.fn(async (_map: Map<string, any>, _key: string, action: () => any) => action()),
  setActiveSessionIfActive: vi.fn((map: Map<string, any>, key: string, ds: any) => {
    const current = map.get(key);
    if (current && current !== ds) return false;
    map.set(key, ds);
    return true;
  }),
  isRelayableRealSession: (ds: any) => !!ds?.worker,
  isDisposableCommandScratch: () => false,
  codexAppCleanInputAcceptedForSession: () => false,
  getActiveSessionsRegistry: vi.fn(() => undefined),
  closeSession: vi.fn(async () => ({ ok: true })),
}));

vi.mock('../src/bot-registry.js', () => {
  const bot = { config: { larkAppId: 'cli_main', cliId: 'claude-code' }, botName: '主 Bot', botOpenId: 'ou_bot' };
  return {
    getBot: vi.fn(() => bot),
    getAllBots: vi.fn(() => [bot]),
    getOwnerOpenId: vi.fn(() => undefined),
    findOncallChat: vi.fn(() => undefined),
    effectiveDefaultWorkingDir: vi.fn(() => undefined),
  };
});

vi.mock('../src/services/message-queue.js', () => ({ ensureQueue: vi.fn() }));
vi.mock('../src/core/session-activity.js', () => ({
  announceSessionRow: vi.fn(),
  announcePendingRepoSession: vi.fn(),
  markSessionActivity: vi.fn(),
  clearAgentAttention: vi.fn(() => false),
  stampHumanActivity: vi.fn(),
}));

import { launchInternalTaskSession } from '../src/core/session-manager.js';
import * as sessionStore from '../src/services/session-store.js';
import { sessionKey } from '../src/core/types.js';
import { forkWorker, sendWorkerInput } from '../src/core/worker-pool.js';

const order: string[] = [];
const wp = { forkWorker: vi.mocked(forkWorker), sendWorkerInput: vi.mocked(sendWorkerInput) };

const SESSION_ID = ['11111111', '1111', '5111', 'a111', '111111111111'].join('-');
const binding = { sourceAppId: 'cli_remote', parentTaskId: 'parent', taskId: 'task', planRevision: 1, attempt: 1, eventId: 'offer_1' };
const base = () => ({ larkAppId: 'cli_main', chatId: 'oc_internal', rootMessageId: 'om_internal', sessionId: SESSION_ID,
  binding, prompt: 'Perform the internal task and report through the host', workingDir: tempDir, deployment: 'remote' as const,
  requiresOriginalUser: false, commitStart: vi.fn(() => { order.push('permit'); return true; }) });
beforeEach(() => {
  tempDir = mkdtempSync(join(tmpdir(), 'internal-session-launch-')); sessionStore.init('cli_main');
  order.length = 0; wp.forkWorker.mockClear(); wp.sendWorkerInput.mockClear();
});
afterEach(() => rmSync(tempDir, { recursive: true, force: true }));

describe('dedicated internal worker birth and launch', () => {
  it('uses deterministic durable session, then permission, then real worker fork, without impersonating a human', async () => {
    const input = base(), active = new Map<string, any>();
    const result = await launchInternalTaskSession(input, active, () => false);
    expect(result).toEqual({ sessionId: SESSION_ID, state: 'starting' });
    expect(order).toEqual(['permit', 'fork:offer_1']);
    const stored = sessionStore.getSession(SESSION_ID) as sessionStore.InternalTaskSession;
    expect(stored).toMatchObject({ sessionId: SESSION_ID, chatId: 'oc_internal', rootMessageId: 'om_internal', scope: 'thread',
      promptInjection: 'none', internalTask: { ...binding, phase: 'submitted', authorityMode: 'independent' } });
    expect(stored.ownerOpenId).toBeUndefined();
    expect(stored.whiteboardId).toBeUndefined();
    const payload = wp.forkWorker.mock.calls[0][1] as any;
    expect(payload.trustedCaller).toEqual({ requestLarkAppId: 'cli_main', senderType: 'bot' });
    expect(payload.content).toBe(input.prompt);
  });
  it('does not resend a persisted submitted turn on repeated call or cold host restart', async () => {
    const input = base(); await launchInternalTaskSession(input, new Map(), () => false);
    const again = await launchInternalTaskSession(input, new Map(), () => false);
    expect(again.state).toBe('uncertain'); expect(wp.forkWorker).toHaveBeenCalledTimes(1);
    sessionStore.init('cli_main');
    expect((await launchInternalTaskSession(input, new Map(), () => false)).state).toBe('uncertain');
    expect(wp.forkWorker).toHaveBeenCalledTimes(1);
  });
  it('blocks same-host original-user operations until the authority callback proves a binding', async () => {
    const input = { ...base(), deployment: 'local' as const, requiresOriginalUser: true };
    expect((await launchInternalTaskSession(input, new Map(), () => false)).state).toBe('blocked');
    expect(wp.forkWorker).not.toHaveBeenCalled(); expect(input.commitStart).not.toHaveBeenCalled();
    expect(sessionStore.getSession(SESSION_ID)).toBeUndefined();
    const invalid = { ...input, prepareAuthority: vi.fn(async () => ({ mode: 'independent' as const })) };
    expect((await launchInternalTaskSession(invalid, new Map(), () => false)).state).toBe('blocked');
    expect(wp.forkWorker).not.toHaveBeenCalled();
    const valid = { ...input, prepareAuthority: vi.fn(async () => { order.push('authority'); return { mode: 'original-user' as const, bindingId: 'host_verified_ref' }; }) };
    expect((await launchInternalTaskSession(valid, new Map(), () => false)).state).toBe('starting');
    expect(order).toEqual(['authority', 'permit', 'fork:offer_1']);
    expect((wp.forkWorker.mock.calls[0][1] as any).trustedCaller.senderType).toBe('bot');
  });
  it('checks cancellation after awaited authority and before any prompt dispatch', async () => {
    const input = { ...base(), commitStart: vi.fn(() => false), prepareAuthority: async () => ({ mode: 'independent' as const }) };
    expect((await launchInternalTaskSession(input, new Map(), () => false)).state).toBe('blocked');
    expect(wp.forkWorker).not.toHaveBeenCalled();
    expect((sessionStore.getSession(SESSION_ID) as sessionStore.InternalTaskSession).internalTask.phase).toBe('reserved');
  });
  it('never folds an internal execution into another active chat/topic owner', async () => {
    const map = new Map<string, any>([[sessionKey('om_internal', 'cli_main'), { session: { sessionId: 'different-session' } }]]);
    expect((await launchInternalTaskSession(base(), map, () => false)).reason).toBe('internal_topic_already_owned');
    expect(wp.forkWorker).not.toHaveBeenCalled(); expect(sessionStore.getSession(SESSION_ID)).toBeUndefined();
  });
  it('refuses deterministic ID reuse with a different task or root', () => {
    const input = base();
    sessionStore.createInternalTaskSession({ ...input, title: 'task' });
    expect(() => sessionStore.createInternalTaskSession({ ...input, title: 'task', rootMessageId: 'om_other' })).toThrow('identity_conflict');
    expect(() => sessionStore.createInternalTaskSession({ ...input, title: 'task', binding: { ...binding, taskId: 'other' } })).toThrow('identity_conflict');
  });
  it('preserves ambiguous fork failure so a retry cannot duplicate an unknown launch', async () => {
    wp.forkWorker.mockImplementationOnce(() => { throw new Error('unknown dispatch'); });
    const input = base(); await expect(launchInternalTaskSession(input, new Map(), () => false)).rejects.toThrow('unknown dispatch');
    expect((sessionStore.getSession(SESSION_ID) as sessionStore.InternalTaskSession).internalTask.phase).toBe('dispatching');
    expect((await launchInternalTaskSession(input, new Map(), () => false)).state).toBe('uncertain');
    expect(wp.forkWorker).toHaveBeenCalledTimes(1);
  });
});


it('local launch cannot use independent/default credentials even for a task that does not request private access',async()=>{
 const input={...base(),deployment:'local' as const,prepareAuthority:async()=>({mode:'independent' as const})};
 expect(await launchInternalTaskSession(input,new Map(),()=>false)).toMatchObject({state:'blocked',reason:'original_user_authority_unverified'});
 expect(wp.forkWorker).not.toHaveBeenCalled();
});
