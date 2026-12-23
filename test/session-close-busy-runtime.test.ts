import { describe, expect, it, vi } from 'vitest';
import {
  SESSION_CLOSE_ADMISSION_TIMEOUT_MS,
  tryWithBotTurnMutation,
  withBotTurnAdmission,
} from '../src/core/bot-turn-mutation-gate.js';
import { guardCloseEffectWithBusyConfirmation } from '../src/core/session-close-busy-runtime.js';
import type { DaemonSession } from '../src/core/types.js';
import type { Session } from '../src/types.js';

const APP = 'cli_close_guard_test';

function liveSession(lastScreenStatus: 'idle' | 'working'): DaemonSession {
  return {
    session: {
      sessionId: 'session-close-guard',
      chatId: 'oc_chat',
      rootMessageId: 'om_root',
      title: 'Task',
      status: 'active',
      createdAt: '2026-12-22T00:00:00.000Z',
      scope: 'thread',
      chatType: 'group',
      larkAppId: APP,
      workingDir: '/tmp/project',
      cliId: 'claude-code',
    } as Session,
    worker: { killed: false },
    workerReady: true,
    lastScreenStatus,
    larkAppId: APP,
    chatId: 'oc_chat',
    chatType: 'group',
    scope: 'thread',
    workerPort: null,
    workerToken: null,
    spawnedAt: 0,
    cliVersion: '1',
    lastMessageAt: 0,
    hasHistory: true,
  } as DaemonSession;
}

function withRealMutation(action: () => Promise<any> | any) {
  return tryWithBotTurnMutation(APP, SESSION_CLOSE_ADMISSION_TIMEOUT_MS, action);
}

describe('guardCloseEffectWithBusyConfirmation', () => {
  it('returns the live busy reasons without invoking the close effect', async () => {
    const effect = vi.fn(async () => {});
    const busy = await guardCloseEffectWithBusyConfirmation(
      () => liveSession('working'),
      effect,
      withRealMutation,
    );

    expect(busy).toMatchObject({ mainTurn: true });
    expect(effect).not.toHaveBeenCalled();
  });

  it('holds the same mutation lease from the final busy read through effect completion', async () => {
    const current = liveSession('idle');
    const effectStarted = Promise.withResolvers<void>();
    const releaseEffect = Promise.withResolvers<void>();
    const sequence: string[] = [];
    const guarded = guardCloseEffectWithBusyConfirmation(
      () => current,
      async () => {
        sequence.push('effect:start');
        effectStarted.resolve();
        await releaseEffect.promise;
        sequence.push('effect:end');
      },
      withRealMutation,
    );
    await effectStarted.promise;
    const admission = withBotTurnAdmission(APP, () => {
      sequence.push('new-admission');
    });
    try {
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(sequence).toEqual(['effect:start']);
    } finally {
      releaseEffect.resolve();
      await guarded;
      await admission;
    }
    expect(sequence).toEqual(['effect:start', 'effect:end', 'new-admission']);
  });
});
