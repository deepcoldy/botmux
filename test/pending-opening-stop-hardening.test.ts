/**
 * Behavioral hardening tests for `src/core/pending-opening-stop.ts`:
 *  1. Cross-generation pre-admission stop receipt preservation, setupMeta retention,
 *     and bounded receipt history.
 *  2. Per-step best-effort error isolation in artifact retirement (no orphaned
 *     credentials/provenance handles or wedged pendingRepo state).
 *  3. Coalesced multi-turnId opening cancellation fencing without clobbering
 *     active queuedActivationTail entries.
 *  4. Path 1 & Path 3 cross-await cancellation / generation-change races.
 *  5. Path 3 rollback persistence consistency and forkPromotedJournal catch isolation.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const hooks = vi.hoisted(() => ({
  onRemovePromptContext: undefined as ((sessionId: string, turnId: string, dataDir?: string) => void) | undefined,
  onReleaseActiveIdentityTurn: undefined as ((dataDir: string, sessionId: string, turnId: string) => void) | undefined,
  onRememberLarkToolDelegation: undefined as ((dataDir: string, sessionId: string, turnId: string, value: unknown) => void) | undefined,
  onClearSessionIdentity: undefined as ((dataDir: string, sessionId: string, tool: string, turnId: string | undefined, model: string) => void) | undefined,
  onReadSingleIdentity: undefined as ((dataDir: string, sessionId: string, tool: string, turnId: string | undefined, model: string) => string | undefined) | undefined,
  onClearSingleIdentityIfUnchanged: undefined as ((dataDir: string, sessionId: string, tool: string, turnId: string | undefined, model: string, body: string) => void) | undefined,
  onUpdateSession: undefined as ((session: any) => void) | undefined,
  onGetAvailableBots: undefined as ((appId: string, chatId: string) => Promise<Array<{ name: string; displayName: string; openId: string }>>) | undefined,
  onBuildNewTopicCliInput: undefined as ((...args: any[]) => any) | undefined,
  onGetBot: undefined as ((appId: string) => any) | undefined,
}));

vi.mock('../src/services/prompt-context-store.js', async () => {
  const actual = await vi.importActual<any>('../src/services/prompt-context-store.js');
  return {
    ...actual,
    removePromptContextForTurn: (sessionId: string, turnId: string, dataDir?: string) => {
      if (hooks.onRemovePromptContext) {
        hooks.onRemovePromptContext(sessionId, turnId, dataDir);
        return;
      }
      return actual.removePromptContextForTurn(sessionId, turnId, dataDir);
    },
  };
});

vi.mock('../src/core/active-identity-turns.js', async () => {
  const actual = await vi.importActual<any>('../src/core/active-identity-turns.js');
  return {
    ...actual,
    releaseActiveIdentityTurn: (dataDir: string, sessionId: string, turnId: string) => {
      if (hooks.onReleaseActiveIdentityTurn) {
        hooks.onReleaseActiveIdentityTurn(dataDir, sessionId, turnId);
        return;
      }
      return actual.releaseActiveIdentityTurn(dataDir, sessionId, turnId);
    },
  };
});

vi.mock('../src/core/lark-tool-delegation.js', async () => {
  const actual = await vi.importActual<any>('../src/core/lark-tool-delegation.js');
  return {
    ...actual,
    rememberLarkToolDelegation: (dataDir: string, sessionId: string, turnId: string, value: unknown) => {
      if (hooks.onRememberLarkToolDelegation) {
        hooks.onRememberLarkToolDelegation(dataDir, sessionId, turnId, value);
        return;
      }
      return actual.rememberLarkToolDelegation(dataDir, sessionId, turnId, value);
    },
  };
});

vi.mock('../src/core/cli-identity.js', async () => {
  const actual = await vi.importActual<any>('../src/core/cli-identity.js');
  return {
    ...actual,
    clearSessionIdentity: (dataDir: string, sessionId: string, tool: string, turnId: string | undefined, model: string) => {
      if (hooks.onClearSessionIdentity) {
        hooks.onClearSessionIdentity(dataDir, sessionId, tool, turnId, model);
        return;
      }
      return actual.clearSessionIdentity(dataDir, sessionId, tool, turnId, model);
    },
    readSessionIdentityBodyForInvalidation: (dataDir: string, sessionId: string, tool: string, turnId: string | undefined, model: string) => {
      if (hooks.onReadSingleIdentity) {
        return hooks.onReadSingleIdentity(dataDir, sessionId, tool, turnId, model);
      }
      return actual.readSessionIdentityBodyForInvalidation(dataDir, sessionId, tool, turnId, model);
    },
    clearSessionIdentityIfUnchanged: (dataDir: string, sessionId: string, tool: string, turnId: string | undefined, model: string, body: string) => {
      if (hooks.onClearSingleIdentityIfUnchanged) {
        hooks.onClearSingleIdentityIfUnchanged(dataDir, sessionId, tool, turnId, model, body);
        return;
      }
      return actual.clearSessionIdentityIfUnchanged(dataDir, sessionId, tool, turnId, model, body);
    },
  };
});

vi.mock('../src/services/session-store.js', async () => {
  const actual = await vi.importActual<any>('../src/services/session-store.js');
  return {
    ...actual,
    updateSession: (session: any, ...rest: any[]) => {
      if (hooks.onUpdateSession) {
        hooks.onUpdateSession(session);
        return;
      }
      return actual.updateSession(session, ...rest);
    },
  };
});

vi.mock('../src/core/session-manager.js', async () => {
  const actual = await vi.importActual<any>('../src/core/session-manager.js');
  return {
    ...actual,
    getAvailableBots: (appId: string, chatId: string) => {
      if (hooks.onGetAvailableBots) {
        return hooks.onGetAvailableBots(appId, chatId);
      }
      return actual.getAvailableBots(appId, chatId);
    },
    buildNewTopicCliInput: (...args: any[]) => {
      if (hooks.onBuildNewTopicCliInput) {
        return hooks.onBuildNewTopicCliInput(...args);
      }
      return actual.buildNewTopicCliInput(...args);
    },
  };
});

vi.mock('../src/bot-registry.js', async () => {
  const actual = await vi.importActual<any>('../src/bot-registry.js');
  return {
    ...actual,
    getBot: (appId: string) => {
      if (hooks.onGetBot) {
        return hooks.onGetBot(appId);
      }
      return actual.getBot(appId);
    },
  };
});

import { config } from '../src/config.js';
import { hostedTurnProvenance } from '../src/core/hosted-turn-provenance.js';
import {
  commitPendingOpeningCancellation,
  consumePreAdmissionCardStop,
  consumePreAdmissionMessageStop,
  markPendingOpeningStopBeforeAdmission,
  settleCancelledPendingOpeningInCommit,
  transferPendingOpeningStopReceipt,
} from '../src/core/pending-opening-stop.js';
import type { DaemonSession } from '../src/core/types.js';
import type { QueuedActivationTailEntry, Session } from '../src/types.js';

const APP_ID = 'cli_hardening_app';
const CHAT_ID = 'oc_hardening_chat';
const ROOT_ID = 'om_hardening_root';
const OWNER = 'ou_hardening_owner';

const ELIGIBLE_OPTS = {
  effectiveCliId: 'claude-code',
  isRemoteRunner: false,
  isRemoteCli: false,
  isRemoteBackend: false,
  isSessionTransferring: false,
};

const tempDirs: string[] = [];
const originalDataDir = config.session.dataDir;

function makeDs(
  overrides: Partial<DaemonSession> & { sessionOverrides?: Partial<Session> } = {},
): DaemonSession {
  const { sessionOverrides, ...dsOverrides } = overrides;
  const turnId = dsOverrides.pendingTurnId ?? 'turn_open_1';
  const session: Session = {
    sessionId: 'sess-hardening-1',
    chatId: CHAT_ID,
    rootMessageId: ROOT_ID,
    title: 'hardening test session',
    status: 'active',
    createdAt: new Date().toISOString(),
    scope: 'thread',
    chatType: 'group',
    larkAppId: APP_ID,
    ownerOpenId: OWNER,
    workingDir: '/repos/orig',
    cliId: 'claude-code',
    queued: true,
    queuedPrompt: 'initial prompt',
    pendingRepoSetup: {
      mode: 'auto_worktree',
      linkRefMode: 'disabled',
      prompt: 'initial prompt',
      turnId,
      baseDir: '/repos/orig',
    },
    ...sessionOverrides,
  } as Session;
  return {
    session,
    worker: null,
    workerPort: null,
    workerToken: null,
    larkAppId: APP_ID,
    chatId: CHAT_ID,
    chatType: 'group',
    scope: 'thread',
    spawnedAt: Date.now(),
    cliVersion: '1.0.0',
    lastMessageAt: Date.now(),
    hasHistory: false,
    pendingRepo: true,
    worktreeCreating: true,
    pendingPrompt: 'initial prompt',
    pendingTurnId: turnId,
    workingDir: '/repos/orig',
    ownerOpenId: OWNER,
    ...dsOverrides,
  } as DaemonSession;
}

function makeTailEntry(id: string, order: number, turnId: string, prompt: string, isFollowUp = false): QueuedActivationTailEntry {
  return {
    id,
    order,
    turnId,
    userPrompt: prompt,
    enqueuedAt: Date.now() + order,
    cliInput: {
      content: `<turn>${prompt}</turn>`,
      ...(isFollowUp ? { isFollowUp: true } : {}),
    },
  };
}

beforeEach(() => {
  const dir = mkdtempSync(join(tmpdir(), 'botmux-pending-open-stop-hardening-'));
  tempDirs.push(dir);
  config.session.dataDir = dir;
  hooks.onRemovePromptContext = undefined;
  hooks.onReleaseActiveIdentityTurn = undefined;
  hooks.onRememberLarkToolDelegation = undefined;
  hooks.onClearSessionIdentity = undefined;
  hooks.onReadSingleIdentity = undefined;
  hooks.onClearSingleIdentityIfUnchanged = undefined;
  hooks.onUpdateSession = () => undefined;
  hooks.onGetAvailableBots = undefined;
  hooks.onBuildNewTopicCliInput = undefined;
  hooks.onGetBot = undefined;
});

afterEach(() => {
  vi.restoreAllMocks();
  config.session.dataDir = originalDataDir;
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('pending-opening-stop hardening', () => {
  describe('1. Cross-generation pre-admission stop receipts & bounded retention', () => {
    it('archives prior-generation receipts and preserves setupMeta when a newer generation is pre-marked', () => {
      const cardGen1 = { action: 'stop_turn', reply_card_turn_id: 'turn-1' };
      const cardGen2 = { action: 'stop_turn', reply_card_turn_id: 'turn-2' };
      const setupMeta = {
        mode: 'auto_worktree' as const,
        linkRefMode: 'disabled' as const,
        baseDir: '/repos/orig',
        force: true,
      };
      const ds = makeDs({
        pendingTurnId: 'turn-2',
        pendingPrompt: 'second generation opening',
        pendingOpeningStop: {
          turnId: 'turn-1',
          committed: true,
          setupMeta,
          cancelledByMessageIds: ['msg-stop-1'],
          cancelledByCardInputs: [cardGen1],
        },
        sessionOverrides: {
          pendingRepoSetup: {
            mode: 'auto_worktree',
            linkRefMode: 'disabled',
            prompt: 'second generation opening',
            turnId: 'turn-2',
            baseDir: '/repos/orig',
          },
        },
      });

      const marked = markPendingOpeningStopBeforeAdmission(ds, {
        ...ELIGIBLE_OPTS,
        cancelledByMessageId: 'msg-stop-2',
        cancelledByCardInput: cardGen2,
      });

      expect(marked).toBe(true);
      expect(ds.pendingOpeningStop?.turnId).toBe('turn-2');
      expect(ds.pendingOpeningStop?.committed).toBe(false);
      expect(ds.pendingOpeningStop?.setupMeta).toEqual(setupMeta);
      expect(ds.pendingOpeningStop?.cancelledByMessageIds).toEqual(['msg-stop-2']);
      expect(ds.pendingOpeningStop?.cancelledByCardInputs).toEqual([cardGen2]);

      // Prior-generation receipts survive in pendingOpeningStopReceipt and remain consumable
      expect(consumePreAdmissionMessageStop(ds, 'msg-stop-1')).toEqual({
        matched: true,
        turnId: 'turn-1',
        committed: true,
      });
      expect(consumePreAdmissionCardStop(ds, cardGen1)).toEqual({
        matched: true,
        turnId: 'turn-1',
        committed: true,
      });
      expect(ds.pendingOpeningStopReceipt).toBeUndefined();

      // Current-generation receipts remain intact and independently consumable
      expect(consumePreAdmissionMessageStop(ds, 'msg-stop-2')).toEqual({
        matched: true,
        turnId: 'turn-2',
        committed: false,
      });
      expect(consumePreAdmissionCardStop(ds, cardGen2)).toEqual({
        matched: true,
        turnId: 'turn-2',
        committed: false,
      });
      expect(ds.pendingOpeningStop?.setupMeta).toEqual(setupMeta);
    });

    it('caps archived unconsumed receipts at 64 entries keeping the newest receipts', () => {
      const ds = makeDs({ pendingOpeningStop: undefined });
      for (let i = 1; i <= 80; i++) {
        ds.pendingOpeningStop = {
          turnId: `turn-${i}`,
          committed: true,
          cancelledByMessageIds: [`msg-${i}`],
        };
        transferPendingOpeningStopReceipt(ds);
      }

      expect(ds.pendingOpeningStopReceipt).toHaveLength(64);
      // Oldest 16 receipts were evicted; newest 64 remain consumable
      expect(consumePreAdmissionMessageStop(ds, 'msg-1')).toEqual({ matched: false, committed: false });
      expect(consumePreAdmissionMessageStop(ds, 'msg-16')).toEqual({ matched: false, committed: false });
      expect(consumePreAdmissionMessageStop(ds, 'msg-17')).toEqual({
        matched: true,
        turnId: 'turn-17',
        committed: true,
      });
      expect(consumePreAdmissionMessageStop(ds, 'msg-80')).toEqual({
        matched: true,
        turnId: 'turn-80',
        committed: true,
      });
    });
  });

  describe('2. Best-effort error isolation during artifact retirement', () => {
    it('completes remaining credential/handle cleanups and terminal state transitions in commitPendingOpeningCancellation when early steps throw', () => {
      const retiredSteps: string[] = [];
      hooks.onRemovePromptContext = () => {
        retiredSteps.push('prompt-throw');
        throw new Error('EIO prompt context');
      };
      hooks.onReleaseActiveIdentityTurn = (_dir, _sid, turnId) => {
        retiredSteps.push(`active-turn:${turnId}`);
      };
      hooks.onRememberLarkToolDelegation = (_dir, _sid, turnId) => {
        retiredSteps.push(`delegation:${turnId}`);
      };
      hooks.onClearSessionIdentity = (_dir, _sid, tool, turnId, model) => {
        retiredSteps.push(`clear:${tool}:${model}:${turnId}`);
        if (tool === 'lark-cli' && model === 'proven') {
          throw new Error('EACCES lark-cli proven');
        }
      };
      hooks.onReadSingleIdentity = (_dir, _sid, tool, turnId) => {
        retiredSteps.push(`read-single:${tool}:${turnId}`);
        return `BOTMUX_IDENTITY_TURN='${turnId}'\n`;
      };
      hooks.onClearSingleIdentityIfUnchanged = (_dir, _sid, tool, turnId) => {
        retiredSteps.push(`clear-single:${tool}:${turnId}`);
      };

      const releaseSpy = vi.spyOn(hostedTurnProvenance, 'releaseTurn').mockImplementation(() => {
        retiredSteps.push('provenance-release-throw');
        throw new Error('provenance lock error');
      });
      const boundSpy = vi.spyOn(hostedTurnProvenance, 'boundSourceRefForTurn').mockReturnValue(undefined);

      const ds = makeDs({
        worktreeCreating: false,
        pendingRepoCommitInFlight: false,
        pendingTurnId: 'turn_iso_1',
        pendingOpeningStop: {
          turnId: 'turn_iso_1',
          committed: false,
          cancelledByMessageIds: ['msg_iso_1'],
        },
        hostedTurnSourceRefs: new Map([['turn_iso_1', 'src_ref_1']]),
        lastPublishedIdentityModel: 'proven',
        sessionOverrides: {
          pendingRepoSetup: {
            mode: 'picker',
            linkRefMode: 'disabled',
            prompt: 'initial prompt',
            turnId: 'turn_iso_1',
          },
        },
      });

      const res = commitPendingOpeningCancellation(ds);

      expect(res).toEqual({ cancelled: true, turnId: 'turn_iso_1' });
      // Every downstream cleanup ran despite prompt-context, lark-cli proven, and provenance.releaseTurn throwing
      expect(retiredSteps).toContain('active-turn:turn_iso_1');
      expect(retiredSteps).toContain('delegation:turn_iso_1');
      expect(retiredSteps).toContain('clear:lark-cli:proven:turn_iso_1');
      expect(retiredSteps).toContain('clear-single:lark-cli:turn_iso_1');
      expect(retiredSteps).toContain('clear:bytedcli:proven:turn_iso_1');
      expect(retiredSteps).toContain('clear-single:bytedcli:turn_iso_1');
      expect(releaseSpy).toHaveBeenCalledWith(APP_ID, ds.session.sessionId, 'turn_iso_1');
      expect(boundSpy).toHaveBeenCalledWith(APP_ID, ds.session.sessionId, 'turn_iso_1');
      expect(ds.hostedTurnSourceRefs).toBeUndefined();
      expect(ds.lastPublishedIdentityModel).toBeUndefined();
      // Terminal state transitions completed instead of wedging pendingRepo
      expect(ds.pendingRepo).toBe(false);
      expect(ds.initialStartPending).toBe(false);
      expect(ds.pendingOpeningStop).toBeUndefined();
      expect(consumePreAdmissionMessageStop(ds, 'msg_iso_1')).toEqual({
        matched: true,
        turnId: 'turn_iso_1',
        committed: true,
      });
    });

    it('completes Path 2 no-tail settlement even when retirement I/O throws mid-loop', async () => {
      const clearedTools: string[] = [];
      hooks.onRemovePromptContext = () => {
        throw new Error('ENOENT sidecar');
      };
      hooks.onClearSessionIdentity = (_dir, _sid, tool, turnId, model) => {
        clearedTools.push(`${tool}:${model}:${turnId}`);
        if (tool === 'lark-cli') throw new Error('EPERM lark-cli');
      };
      hooks.onReadSingleIdentity = (_dir, _sid, _tool, turnId) => `BOTMUX_IDENTITY_TURN='${turnId}'\n`;
      hooks.onClearSingleIdentityIfUnchanged = (_dir, _sid, tool, turnId) => {
        clearedTools.push(`${tool}:single:${turnId}`);
      };

      const ds = makeDs({
        worktreeCreating: false,
        pendingRepoCommitInFlight: true,
        pendingTurnId: 'turn_path2_iso',
        pendingOpeningStop: {
          turnId: 'turn_path2_iso',
          committed: false,
          cancelledByMessageIds: ['msg_path2_iso'],
        },
        hostedTurnSourceRefs: new Map([['turn_path2_iso', 'src_ref_p2']]),
        lastPublishedIdentityModel: 'single',
      });

      const markInitialUserTurnPending = vi.fn();
      const publishAttentionPatch = vi.fn();

      const outcome = await settleCancelledPendingOpeningInCommit(ds, {
        expectedTurnId: 'turn_path2_iso',
        pinWorkingDir: () => {
          ds.workingDir = '/repos/pinned';
          ds.session.workingDir = '/repos/pinned';
        },
        ensureSessionWhiteboard: vi.fn(),
        canPrepareTurn: () => true,
        isStillCurrent: () => true,
        isCodexApp: false,
        promoteQueuedActivationTail: () => false,
        forkWorker: vi.fn(),
        markInitialUserTurnPending,
        publishAttentionPatch,
      });

      expect(outcome).toEqual({ kind: 'cancelled_idle', cancelledTurnId: 'turn_path2_iso' });
      expect(clearedTools).toContain('bytedcli:proven:turn_path2_iso');
      expect(clearedTools).toContain('bytedcli:single:turn_path2_iso');
      expect(clearedTools).toContain('lark-cli:single:turn_path2_iso');
      expect(ds.hostedTurnSourceRefs).toBeUndefined();
      expect(ds.lastPublishedIdentityModel).toBeUndefined();
      expect(ds.pendingRepo).toBe(false);
      expect(ds.initialStartPending).toBe(false);
      expect(markInitialUserTurnPending).toHaveBeenCalledWith(ds);
      expect(publishAttentionPatch).toHaveBeenCalledWith(ds);
      expect(consumePreAdmissionMessageStop(ds, 'msg_path2_iso')).toEqual({
        matched: true,
        turnId: 'turn_path2_iso',
        committed: true,
      });
    });
  });

  describe('3. Multi-turnId coalesced opening cancellation fencing', () => {
    it('persists all coalesced opening turnIds (including pendingRepoSetup.turnId) in cancelledActivationTurnIds while protecting active tail entries and rolling back on store failure', () => {
      const retiredTurnIds: string[] = [];
      hooks.onReleaseActiveIdentityTurn = (_dir, _sid, turnId) => {
        retiredTurnIds.push(turnId);
      };

      const ds = makeDs({
        worktreeCreating: true,
        pendingRawTurnId: 'turn_raw',
        pendingTurnId: 'turn_main',
        pendingFollowUpInput: {
          userPrompt: 'coalesced fu',
          cliInput: '<fu/>',
          turnId: 'turn_fu_input',
        },
        pendingFollowUpTurnId: 'turn_fu_single',
        // Include an active tail turnId intentionally to verify negative protection
        pendingFollowUpTurnIds: ['turn_fu_a', 'turn_fu_b', 'turn_live_tail'],
        sessionOverrides: {
          pendingRepoSetup: {
            mode: 'auto_worktree',
            linkRefMode: 'disabled',
            prompt: 'initial prompt',
            turnId: 'turn_setup_only',
            baseDir: '/repos/orig',
          },
          queuedActivationTail: [makeTailEntry('tail-1', 1, 'turn_live_tail', 'keep me live')],
        },
      });

      // Negative control: persistence failure rolls back all durable & in-memory state cleanly
      hooks.onUpdateSession = () => {
        throw new Error('SQLITE_BUSY');
      };
      expect(commitPendingOpeningCancellation(ds)).toEqual({ cancelled: false });
      expect(ds.session.cancelledActivationTurnIds).toBeUndefined();
      expect(ds.session.cancelledPreparationTurnIds).toBeUndefined();
      expect(ds.pendingPrompt).toBe('initial prompt');
      expect(ds.session.pendingRepoSetup?.turnId).toBe('turn_setup_only');
      expect(retiredTurnIds).toEqual([]);

      // Success path: all coalesced opening turnIds are fenced and retired, active tail untouched
      hooks.onUpdateSession = () => undefined;
      expect(commitPendingOpeningCancellation(ds)).toEqual({ cancelled: true, turnId: 'turn_raw' });

      expect(ds.session.cancelledActivationTurnIds).toEqual(expect.arrayContaining([
        'turn_raw',
        'turn_main',
        'turn_fu_input',
        'turn_fu_single',
        'turn_fu_a',
        'turn_fu_b',
        'turn_setup_only',
      ]));
      expect(ds.session.cancelledActivationTurnIds).not.toContain('turn_live_tail');

      expect(ds.session.cancelledPreparationTurnIds).toEqual(expect.arrayContaining([
        'turn_raw',
        'turn_main',
        'turn_setup_only',
      ]));
      expect(ds.session.cancelledPreparationTurnIds).not.toContain('turn_live_tail');

      expect(retiredTurnIds).toEqual(expect.arrayContaining([
        'turn_raw',
        'turn_main',
        'turn_fu_input',
        'turn_fu_single',
        'turn_fu_a',
        'turn_fu_b',
        'turn_setup_only',
      ]));
      expect(retiredTurnIds).not.toContain('turn_live_tail');
    });

    it('fences all coalesced opening turnIds in Path 2 no-tail settlement', async () => {
      const ds = makeDs({
        worktreeCreating: false,
        pendingRepoCommitInFlight: true,
        pendingRawTurnId: 'turn_p2_raw',
        pendingTurnId: 'turn_p2_main',
        pendingFollowUpTurnIds: ['turn_p2_fu_1', 'turn_p2_fu_2'],
        sessionOverrides: {
          pendingRepoSetup: {
            mode: 'picker',
            linkRefMode: 'disabled',
            prompt: 'initial prompt',
            turnId: 'turn_p2_setup',
          },
        },
      });

      const outcome = await settleCancelledPendingOpeningInCommit(ds, {
        pinWorkingDir: () => {},
        ensureSessionWhiteboard: vi.fn(),
        canPrepareTurn: () => true,
        isStillCurrent: () => true,
        isCodexApp: false,
        promoteQueuedActivationTail: () => false,
        forkWorker: vi.fn(),
        markInitialUserTurnPending: vi.fn(),
        publishAttentionPatch: vi.fn(),
      });

      expect(outcome).toEqual({ kind: 'cancelled_idle', cancelledTurnId: 'turn_p2_raw' });
      expect(ds.session.cancelledActivationTurnIds).toEqual(expect.arrayContaining([
        'turn_p2_raw',
        'turn_p2_main',
        'turn_p2_fu_1',
        'turn_p2_fu_2',
        'turn_p2_setup',
      ]));
      expect(ds.session.cancelledPreparationTurnIds).toEqual(expect.arrayContaining([
        'turn_p2_raw',
        'turn_p2_main',
        'turn_p2_setup',
      ]));
    });
  });

  describe('4. Path 1 & Path 3 cross-await cancellation and generation races', () => {
    it('aborts Path 1 immediately when session is not active at entry', async () => {
      const ds = makeDs({
        pendingPrompt: undefined,
        pendingTurnId: undefined,
        sessionOverrides: {
          status: 'closed',
          queuedPrompt: undefined,
          pendingRepoSetup: undefined,
          queuedActivationPending: true,
          queuedActivationTurnId: 'turn_promoted_1',
          queuedActivationInput: { content: 'promoted turn' },
        },
      });
      const ensureSessionWhiteboard = vi.fn();
      const prepareTurn = vi.fn();
      const commitLaunchSelection = vi.fn(() => vi.fn());
      const forkWorker = vi.fn();

      const outcome = await settleCancelledPendingOpeningInCommit(ds, {
        pinWorkingDir: vi.fn(),
        commitLaunchSelection,
        ensureSessionWhiteboard,
        prepareTurn,
        canPrepareTurn: () => true,
        isStillCurrent: () => true,
        isCodexApp: false,
        promoteQueuedActivationTail: vi.fn(() => false),
        forkWorker,
        markInitialUserTurnPending: vi.fn(),
        publishAttentionPatch: vi.fn(),
      });

      expect(outcome).toEqual({ kind: 'aborted' });
      expect(ensureSessionWhiteboard).not.toHaveBeenCalled();
      expect(prepareTurn).not.toHaveBeenCalled();
      expect(commitLaunchSelection).not.toHaveBeenCalled();
      expect(forkWorker).not.toHaveBeenCalled();
    });

    it('aborts Path 1 when session becomes inactive or queuedActivationTurnId changes during await prepareTurn', async () => {
      for (const mutation of ['deactivate', 'replace_turn'] as const) {
        const ds = makeDs({
          pendingPrompt: undefined,
          pendingTurnId: undefined,
          sessionOverrides: {
            queuedPrompt: undefined,
            pendingRepoSetup: undefined,
            queuedActivationPending: true,
            queuedActivationTurnId: 'turn_promoted_orig',
            queuedActivationInput: { content: 'promoted turn' },
          },
        });
        const commitLaunchSelection = vi.fn(() => vi.fn());
        const pinWorkingDir = vi.fn();
        const forkWorker = vi.fn();

        const outcome = await settleCancelledPendingOpeningInCommit(ds, {
          pinWorkingDir,
          commitLaunchSelection,
          ensureSessionWhiteboard: vi.fn(),
          prepareTurn: async () => {
            if (mutation === 'deactivate') {
              ds.session.status = 'closed';
            } else {
              ds.session.queuedActivationTurnId = 'turn_promoted_newer';
            }
          },
          canPrepareTurn: () => true,
          isStillCurrent: () => true,
          isCodexApp: false,
          promoteQueuedActivationTail: vi.fn(() => false),
          forkWorker,
          markInitialUserTurnPending: vi.fn(),
          publishAttentionPatch: vi.fn(),
        });

        expect(outcome, mutation).toEqual({ kind: 'aborted' });
        expect(commitLaunchSelection, mutation).not.toHaveBeenCalled();
        expect(pinWorkingDir, mutation).not.toHaveBeenCalled();
        expect(forkWorker, mutation).not.toHaveBeenCalled();
      }
    });

    it('aborts Path 3 (non-upgrade branch) without promoting T3 when preparedHead T2 is cancelled during await prepareTurn', async () => {
      const t2 = makeTailEntry('tail-2', 1, 'turn_t2', 'turn two', false);
      const t3 = makeTailEntry('tail-3', 2, 'turn_t3', 'turn three', false);
      const ds = makeDs({
        hasHistory: true,
        pendingPrompt: undefined,
        pendingTurnId: undefined,
        pendingOpeningStop: { turnId: 'turn_m1', committed: true },
        sessionOverrides: {
          queuedPrompt: undefined,
          pendingRepoSetup: { mode: 'picker', linkRefMode: 'disabled', prompt: '' },
          cancelledActivationTurnIds: ['turn_m1'],
          queuedActivationTail: [t2, t3],
        },
      });
      const promoteQueuedActivationTail = vi.fn(() => true);
      const forkWorker = vi.fn();

      const outcome = await settleCancelledPendingOpeningInCommit(ds, {
        pinWorkingDir: vi.fn(),
        ensureSessionWhiteboard: vi.fn(),
        prepareTurn: async (_target, turnId) => {
          expect(turnId).toBe('turn_t2');
          ds.session.cancelledActivationTurnIds = [
            ...(ds.session.cancelledActivationTurnIds ?? []),
            'turn_t2',
          ];
        },
        canPrepareTurn: () => true,
        isStillCurrent: () => true,
        isCodexApp: false,
        promoteQueuedActivationTail,
        forkWorker,
        markInitialUserTurnPending: vi.fn(),
        publishAttentionPatch: vi.fn(),
      });

      expect(outcome).toEqual({ kind: 'aborted' });
      expect(promoteQueuedActivationTail).not.toHaveBeenCalled();
      expect(forkWorker).not.toHaveBeenCalled();
      expect(ds.session.queuedActivationTail?.map(e => e.turnId)).toEqual(['turn_t2', 'turn_t3']);
      expect(ds.pendingRepo).toBe(true);
    });

    it('aborts Path 3 (upgrade branch) before mutating liveHead.cliInput or promoting T3 when T2 is cancelled during buildPromotedOpeningCliInput', async () => {
      const t2 = makeTailEntry('tail-2', 1, 'turn_t2_up', 'turn two upgrade', true);
      const t3 = makeTailEntry('tail-3', 2, 'turn_t3_up', 'turn three untouched', true);
      const originalT2CliInput = t2.cliInput;

      const ds = makeDs({
        hasHistory: false,
        pendingPrompt: undefined,
        pendingTurnId: undefined,
        pendingOpeningStop: { turnId: 'turn_m1_up', committed: true },
        sessionOverrides: {
          queuedPrompt: undefined,
          pendingRepoSetup: { mode: 'picker', linkRefMode: 'disabled', prompt: '' },
          cancelledActivationTurnIds: ['turn_m1_up'],
          queuedActivationTail: [t2, t3],
        },
      });

      hooks.onGetAvailableBots = async () => [];
      hooks.onGetBot = () => ({
        config: {
          larkAppId: APP_ID,
          larkAppSecret: 'secret',
          cliId: 'claude-code',
        },
        botName: 'hardening-bot',
        botOpenId: 'ou_hardening_bot',
      });
      hooks.onBuildNewTopicCliInput = () => {
        // Simulate cancellation arriving while buildPromotedOpeningCliInput awaited dynamic imports
        ds.session.cancelledActivationTurnIds = [
          ...(ds.session.cancelledActivationTurnIds ?? []),
          'turn_t2_up',
        ];
        return { content: '<upgraded>turn two upgrade</upgraded>' };
      };

      const promoteQueuedActivationTail = vi.fn(() => true);
      const forkWorker = vi.fn();

      const outcome = await settleCancelledPendingOpeningInCommit(ds, {
        pinWorkingDir: vi.fn(),
        ensureSessionWhiteboard: vi.fn(),
        canPrepareTurn: () => true,
        isStillCurrent: () => true,
        isCodexApp: false,
        promoteQueuedActivationTail,
        forkWorker,
        markInitialUserTurnPending: vi.fn(),
        publishAttentionPatch: vi.fn(),
      });

      expect(outcome).toEqual({ kind: 'aborted' });
      expect(promoteQueuedActivationTail).not.toHaveBeenCalled();
      expect(forkWorker).not.toHaveBeenCalled();
      // liveHead.cliInput must NOT have been mutated with the upgraded payload
      expect(t2.cliInput).toBe(originalT2CliInput);
      // T3 remains untouched in the tail
      expect(ds.session.queuedActivationTail?.map(e => e.turnId)).toEqual(['turn_t2_up', 'turn_t3_up']);
    });
  });

  describe('5. Path 3 rollback persistence consistency & forkPromotedJournal catch isolation', () => {
    it('rolls back pinWorkingDir when promoteQueuedActivationTail returns false without commitLaunchSelection', async () => {
      const t2 = makeTailEntry('tail-refuse', 1, 'turn_refuse', 'refused promotion', false);
      const ds = makeDs({
        hasHistory: true,
        workingDir: '/repos/orig',
        pendingPrompt: undefined,
        pendingTurnId: undefined,
        pendingOpeningStop: { turnId: 'turn_m1_ref', committed: true },
        sessionOverrides: {
          workingDir: '/repos/orig',
          riffRepoDirs: ['/repos/orig-riff'],
          queuedPrompt: undefined,
          pendingRepoSetup: { mode: 'picker', linkRefMode: 'disabled', prompt: '' },
          cancelledActivationTurnIds: ['turn_m1_ref'],
          queuedActivationTail: [t2],
        },
      });

      const persistedSnapshots: Array<{ workingDir?: string; riffRepoDirs?: string[] }> = [];
      hooks.onUpdateSession = (session) => {
        persistedSnapshots.push({
          workingDir: session.workingDir,
          riffRepoDirs: session.riffRepoDirs ? [...session.riffRepoDirs] : undefined,
        });
      };

      const outcome = await settleCancelledPendingOpeningInCommit(ds, {
        pinWorkingDir: () => {
          ds.workingDir = '/repos/dirty-new';
          ds.session.workingDir = '/repos/dirty-new';
          ds.session.riffRepoDirs = ['/repos/dirty-riff'];
        },
        ensureSessionWhiteboard: vi.fn(),
        canPrepareTurn: () => true,
        isStillCurrent: () => true,
        isCodexApp: false,
        promoteQueuedActivationTail: (target) => {
          // Simulate promoter discovering tail empty/cancelled and refusing
          target.session.queuedActivationTail = undefined;
          return false;
        },
        forkWorker: vi.fn(),
        markInitialUserTurnPending: vi.fn(),
        publishAttentionPatch: vi.fn(),
      });

      expect(outcome).toEqual({ kind: 'cancelled_idle', cancelledTurnId: 'turn_m1_ref' });
      expect(ds.workingDir).toBe('/repos/orig');
      expect(ds.session.workingDir).toBe('/repos/orig');
      expect(ds.session.riffRepoDirs).toEqual(['/repos/orig-riff']);
      // Even when finishPromotionRefused persists the idle transition, dirty workingDir never leaks to disk
      expect(persistedSnapshots).toEqual([
        { workingDir: '/repos/orig', riffRepoDirs: ['/repos/orig-riff'] },
      ]);
    });

    it('persists rollback of workingDir and pendingRepoSetup when forkWorker throws in non-topic-start Path 3 without commitLaunchSelection', async () => {
      const priorSetup = {
        mode: 'picker' as const,
        linkRefMode: 'disabled' as const,
        prompt: '',
      };
      const t2 = makeTailEntry('tail-fork-err', 1, 'turn_fork_err', 'fork throws', false);
      const ds = makeDs({
        hasHistory: true,
        workingDir: '/repos/orig',
        pendingPrompt: undefined,
        pendingTurnId: undefined,
        pendingOpeningStop: { turnId: 'turn_m1_fe', committed: true },
        sessionOverrides: {
          workingDir: '/repos/orig',
          riffRepoDirs: ['/repos/orig-riff'],
          queuedPrompt: undefined,
          pendingRepoSetup: priorSetup,
          cancelledActivationTurnIds: ['turn_m1_fe'],
          queuedActivationTail: [t2],
        },
      });

      const persistedSnapshots: Array<{ workingDir?: string; pendingRepoSetup?: unknown }> = [];
      hooks.onUpdateSession = (session) => {
        persistedSnapshots.push({
          workingDir: session.workingDir,
          pendingRepoSetup: session.pendingRepoSetup ? structuredClone(session.pendingRepoSetup) : undefined,
        });
      };
      const publishAttentionPatch = vi.fn();

      await expect(settleCancelledPendingOpeningInCommit(ds, {
        pinWorkingDir: () => {
          ds.workingDir = '/repos/new-target';
          ds.session.workingDir = '/repos/new-target';
          ds.session.riffRepoDirs = ['/repos/new-riff'];
        },
        ensureSessionWhiteboard: vi.fn(),
        canPrepareTurn: () => true,
        isStillCurrent: () => true,
        isCodexApp: false,
        promoteQueuedActivationTail: (target) => {
          const head = target.session.queuedActivationTail!.shift()!;
          target.session.queuedActivationTail = undefined;
          target.session.queuedActivationPending = true;
          target.session.queuedActivationInput = head.cliInput;
          target.session.queuedActivationTurnId = head.turnId;
          // Simulate promoter persisting the promoted session with the new workingDir
          persistedSnapshots.push({
            workingDir: target.session.workingDir,
            pendingRepoSetup: target.session.pendingRepoSetup,
          });
          return true;
        },
        forkWorker: () => {
          throw new Error('fork_worker_failed');
        },
        markInitialUserTurnPending: vi.fn(),
        publishAttentionPatch,
      })).rejects.toThrow('fork_worker_failed');

      expect(ds.workingDir).toBe('/repos/orig');
      expect(ds.session.workingDir).toBe('/repos/orig');
      expect(ds.session.riffRepoDirs).toEqual(['/repos/orig-riff']);
      expect(ds.session.pendingRepoSetup).toEqual(priorSetup);
      // Durable rollback write matched in-memory restoration
      expect(persistedSnapshots.at(-1)).toEqual({
        workingDir: '/repos/orig',
        pendingRepoSetup: priorSetup,
      });
      expect(publishAttentionPatch).toHaveBeenCalledWith(ds);
    });

    it('preserves the original forkWorker error and still calls publishAttentionPatch when rollback persistence throws', async () => {
      const t2 = makeTailEntry('tail-double-err', 1, 'turn_double_err', 'double error', false);
      const ds = makeDs({
        hasHistory: true,
        workingDir: '/repos/orig',
        pendingPrompt: undefined,
        pendingTurnId: undefined,
        pendingOpeningStop: { turnId: 'turn_m1_de', committed: true },
        sessionOverrides: {
          workingDir: '/repos/orig',
          queuedPrompt: undefined,
          pendingRepoSetup: { mode: 'picker', linkRefMode: 'disabled', prompt: '' },
          cancelledActivationTurnIds: ['turn_m1_de'],
          queuedActivationTail: [t2],
        },
      });

      hooks.onUpdateSession = () => {
        throw new Error('SQLITE_READONLY_ROLLBACK');
      };
      const publishAttentionPatch = vi.fn();

      await expect(settleCancelledPendingOpeningInCommit(ds, {
        pinWorkingDir: () => {
          ds.workingDir = '/repos/new-target';
          ds.session.workingDir = '/repos/new-target';
        },
        ensureSessionWhiteboard: vi.fn(),
        canPrepareTurn: () => true,
        isStillCurrent: () => true,
        isCodexApp: false,
        promoteQueuedActivationTail: (target) => {
          const head = target.session.queuedActivationTail!.shift()!;
          target.session.queuedActivationTail = undefined;
          target.session.queuedActivationPending = true;
          target.session.queuedActivationInput = head.cliInput;
          target.session.queuedActivationTurnId = head.turnId;
          return true;
        },
        forkWorker: () => {
          throw new Error('original_fork_boom');
        },
        markInitialUserTurnPending: vi.fn(),
        publishAttentionPatch,
      })).rejects.toThrow('original_fork_boom');

      expect(publishAttentionPatch).toHaveBeenCalledWith(ds);
    });

    it('keeps pendingRepo aligned with persisted requiresConfirmation gate on defensive promotedTurnId mismatch in retrySetup path', async () => {
      const t2 = makeTailEntry('tail-mismatch', 1, 'turn_expected_t2', 'expected t2', false);
      const ds = makeDs({
        hasHistory: true,
        pendingPrompt: undefined,
        pendingTurnId: undefined,
        pendingOpeningStop: { turnId: 'turn_m1_mm', committed: true },
        sessionOverrides: {
          queuedPrompt: undefined,
          pendingRepoSetup: {
            mode: 'picker',
            requiresConfirmation: true,
            repoCardMessageId: 'om_card_mm',
            linkRefMode: 'disabled',
            prompt: '',
          },
          cancelledActivationTurnIds: ['turn_m1_mm'],
          queuedActivationTail: [t2],
        },
      });
      const publishAttentionPatch = vi.fn();

      const outcome = await settleCancelledPendingOpeningInCommit(ds, {
        pinWorkingDir: vi.fn(),
        retainTopicStartRetry: true,
        ensureSessionWhiteboard: vi.fn(),
        canPrepareTurn: () => true,
        isStillCurrent: () => true,
        isCodexApp: false,
        promoteQueuedActivationTail: (target) => {
          target.session.queuedActivationPending = true;
          target.session.queuedActivationInput = { content: 'unexpected' };
          target.session.queuedActivationTurnId = 'turn_unexpected_t99';
          return true;
        },
        forkWorker: vi.fn(),
        markInitialUserTurnPending: vi.fn(),
        publishAttentionPatch,
      });

      expect(outcome).toEqual({ kind: 'aborted' });
      expect(ds.session.pendingRepoSetup?.requiresConfirmation).toBe(true);
      expect(ds.pendingRepo).toBe(true);
      expect(ds.initialStartPending).toBe(false);
      expect(publishAttentionPatch).toHaveBeenCalledWith(ds);
    });
  });
});
