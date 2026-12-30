import { afterEach, describe, expect, it, vi } from 'vitest';
import { ActiveTurnAuthority, hasQueuedOtherSenderAhead, waitsBehindOtherSender } from '../src/core/active-turn-authority.js';
import { __testOnly_resetBotRegistry, parseBotConfigsFromText, registerBot } from '../src/bot-registry.js';
import {
  codexAppFollowUpModeState, isCrossPrincipalSerialGroupInput, isOtherSenderSerialGroupInput, isSerialGroupInput,
  shouldDivertCrossPrincipalInput, shouldMarkQueueIfOtherSender, shouldQueueAfterActiveTurn,
} from '../src/core/trusted-session-controller.js';
import { inputForcesSerialTurn } from '../src/utils/pending-input-queue.js';
import type { TrustedCaller } from '../src/types.js';
import { loadWorkerFunction } from './helpers/worker-function-harness.js';

const APP = 'cli_others';
const person = (id: string): TrustedCaller => ({
  requestUserOpenId: `ou_${id}`, requestUserUnionId: `on_${id}`, requestLarkAppId: APP, senderType: 'user',
});

function ds(chatId = 'oc_others', chatType = 'group'): any {
  return { larkAppId: APP, chatId, chatType, session: { cliId: 'claude-code', backendType: 'tmux' }, initConfig: {} };
}

function running(caller?: TrustedCaller): ActiveTurnAuthority {
  const authority = new ActiveTurnAuthority();
  authority.reserve({ turnId: 'om_a', ...(caller ? { caller } : {}) });
  authority.markStarted({ turnId: 'om_a', ...(caller ? { caller } : {}) });
  return authority;
}

/** Drive the worker's real message handler up to its queue decision. */
async function receive(
  authority: ActiveTurnAuthority,
  message: Record<string, unknown>,
  pendingMessages: any[] = [],
  cliSubmissionInFlight?: { item: any } | null,
) {
  const sent: any[] = [];
  let queued: boolean | undefined;
  const handle = loadWorkerFunction<(raw: unknown) => Promise<void>>('handleContractDaemonMessage', {
    activeTurnAuthority: authority, waitsBehindOtherSender, inputForcesSerialTurn,
    fatalWorkerErrorPending: false, lastInitConfig: { cliId: 'claude-code' }, restoredDeploymentTurnId: undefined,
    backend: {}, crashDiagnosticStopped: false, applyLaunchSettingsFromIpc: () => {},
    isOrdinaryImTurnId: () => true, finalHandoffAdmissionEnabled: false, receiveOrdinaryImTurn: () => undefined,
    pendingMessages, cliSubmissionInFlight: cliSubmissionInFlight ?? null,
    activeTurnBlocks: () => false, privateTurnBlocksSuccessor: () => false,
    releaseAntigravityEligibilityRestartHold: () => {}, backgroundAuthorityHold: undefined,
    reattachOpenTurnGate: false, remoteRunnerRecoveredTurnInFlight: false, log: () => {},
    send: (value: unknown) => sent.push(value),
    decidePromotedActivationMessageHandling: (input: { explicitQueueAfterActiveTurn: boolean }) => {
      queued = input.explicitQueueAfterActiveTurn;
      throw new Error('stop-at-queue-decision');
    },
  });
  await expect(handle({ type: 'message', content: 'x', turnId: 'om_b', ...message })).rejects.toThrow('stop-at-queue-decision');
  return { queued, notices: sent.filter(value => value.type === 'user_notify') };
}

describe("groupSerialInput 'others'", () => {
  afterEach(() => { __testOnly_resetBotRegistry(); vi.restoreAllMocks(); });

  function seed() {
    __testOnly_resetBotRegistry();
    parseBotConfigsFromText(JSON.stringify([{
      larkAppId: APP, larkAppSecret: 's', cliId: 'claude-code', groupSerialInput: { oc_others: 'others', oc_all: true },
    }])).forEach(registerBot);
  }

  it('marks the message without turning on the everyone-waits rule', () => {
    seed();
    expect(isOtherSenderSerialGroupInput(ds(), person('b'))).toBe(true);
    expect(isSerialGroupInput(ds(), person('b'))).toBe(false);
    expect(shouldQueueAfterActiveTurn(ds(), { caller: person('b') })).toBe(false);
    expect(codexAppFollowUpModeState(
      { ...ds(), session: { cliId: 'codex-app' } }, 'codex-app')?.groupLocked).toBe(false);
  });

  it('marks only ordinary daemon deliveries not already owned by another queue', () => {
    seed();
    expect(shouldMarkQueueIfOtherSender(ds(), person('b'))).toBe(true);
    expect(shouldMarkQueueIfOtherSender(ds(), person('b'), { dispatchAttempt: 1 })).toBe(false);
    expect(shouldMarkQueueIfOtherSender(ds(), person('b'), { explicitSerialInput: true })).toBe(false);
    expect(shouldMarkQueueIfOtherSender(ds(), person('b'), { activeTurnQueue: true })).toBe(false);
    expect(shouldMarkQueueIfOtherSender(ds(), person('b'), {
      foreignBotSender: true, botSteerRequested: true,
    })).toBe(false);
  });

  it('stays out of other groups, private chats, schedules, adopted sessions and an explicit bot @steer', () => {
    seed();
    expect(isOtherSenderSerialGroupInput(ds('oc_all'), person('b'))).toBe(false);
    expect(isOtherSenderSerialGroupInput(ds('oc_unset'), person('b'))).toBe(false);
    expect(isOtherSenderSerialGroupInput(ds('oc_others', 'p2p'), person('b'))).toBe(false);
    expect(isOtherSenderSerialGroupInput(ds(), undefined)).toBe(false);
    expect(isOtherSenderSerialGroupInput(ds(), { ...person('b'), source: 'schedule_creator' })).toBe(false);
    expect(isOtherSenderSerialGroupInput({ ...ds(), adoptedFrom: {} }, person('b'))).toBe(false);
    expect(isOtherSenderSerialGroupInput(ds(), person('b'), { foreignBotSender: true, botSteerRequested: true })).toBe(false);
  });

  it('queues another person and tells them once', async () => {
    const { queued, notices } = await receive(running(person('a')), { queueIfOtherSender: true, trustedCaller: person('b') });
    expect(queued).toBe(true);
    expect(notices).toEqual([expect.objectContaining({ kind: 'queued_behind_other_sender', turnId: 'om_b' })]);
  });

  it('lets the same person add to their own running turn', async () => {
    const { queued, notices } = await receive(running(person('a')), { queueIfOtherSender: true, trustedCaller: person('a') });
    expect(queued).toBe(false);
    expect(notices).toEqual([]);
  });

  it('keeps the sender supplement behind an already queued other sender', async () => {
    const pending = [{
      turnId: 'om_b', queueIfOtherSender: true as const, queueAfterActiveTurn: true as const, trustedCaller: person('b'),
    }];
    const { queued, notices } = await receive(running(person('a')), {
      queueIfOtherSender: true, turnId: 'om_a2', trustedCaller: person('a'),
    }, pending);
    expect(queued).toBe(true);
    expect(notices).toEqual([]);
  });

  it('keeps the sender supplement serial while another sender owns the write edge', async () => {
    const inFlight = { item: {
      turnId: 'om_b', queueIfOtherSender: true as const, queueAfterActiveTurn: true as const, trustedCaller: person('b'),
    } };
    const { queued } = await receive(running(person('a')), {
      queueIfOtherSender: true, turnId: 'om_a2', trustedCaller: person('a'),
    }, [], inFlight);
    expect(queued).toBe(true);
  });

  it('does not mistake schedules or continuations for this mode’s queued senders', async () => {
    const scheduled = {
      turnId: 'schedule:task_a:11111111-2222-3333-4444-555555555555',
      queueAfterActiveTurn: true as const,
      trustedCaller: { ...person('a'), source: 'schedule_creator' as const, taskId: 'task_a' },
    };
    const continuation = {
      turnId: 'om_continuation', queueAfterActiveTurn: true as const,
      trustedCaller: {
        ...person('a'), senderType: 'bot' as const,
        taskContinuation: { appId: APP, openId: 'ou_a', sourceSessionId: 'source', sourceTurnId: 'om_source' },
      },
    };
    for (const pending of [scheduled, continuation]) {
      expect(hasQueuedOtherSenderAhead(
        { queueIfOtherSender: true, trustedCaller: person('a') }, [pending],
      )).toBe(false);
      const { queued } = await receive(running(person('a')), {
        queueIfOtherSender: true, turnId: 'om_a2', trustedCaller: person('a'),
      }, [pending]);
      expect(queued).toBe(false);
    }
  });

  it('keeps XPI diversion out of the automatic other-sender queue', () => {
    seed();
    const active = { caller: person('a'), controller: person('a') };
    const serialGroupInput = isCrossPrincipalSerialGroupInput(ds(), person('b'));
    expect(serialGroupInput).toBe(true);
    expect(shouldDivertCrossPrincipalInput({
      enabled: true, active, caller: person('b'), serialGroupInput,
    })).toBe(false);
    // Control: without a serial group rule the same different-principal input
    // still takes the existing XPI diversion, and the global off switch wins.
    const unsetSerialGroupInput = isCrossPrincipalSerialGroupInput(ds('oc_unset'), person('b'));
    expect(unsetSerialGroupInput).toBe(false);
    expect(shouldDivertCrossPrincipalInput({
      enabled: true, active, caller: person('b'), serialGroupInput: unsetSerialGroupInput,
    })).toBe(true);
    expect(shouldDivertCrossPrincipalInput({
      enabled: false, active, caller: person('b'), serialGroupInput: false,
    })).toBe(false);
  });

  it('does not queue behind the sender’s own queued input', async () => {
    const pending = [{
      turnId: 'om_a1', queueIfOtherSender: true as const, queueAfterActiveTurn: true as const, trustedCaller: person('a'),
    }];
    const { queued } = await receive(running(person('a')), {
      queueIfOtherSender: true, turnId: 'om_a2', trustedCaller: person('a'),
    }, pending);
    expect(queued).toBe(false);
  });

  it('does not queue an input that belongs to the active turn itself', async () => {
    const { queued, notices } = await receive(running(person('a')), {
      queueIfOtherSender: true, turnId: 'om_a', trustedCaller: person('b'),
    });
    expect(queued).toBe(false);
    expect(notices).toEqual([]);
  });

  it('starts at once when nothing is running, and ignores unmarked messages', async () => {
    expect(await receive(new ActiveTurnAuthority(), { queueIfOtherSender: true, trustedCaller: person('b') }))
      .toEqual({ queued: false, notices: [] });
    expect(await receive(running(person('a')), { trustedCaller: person('b') })).toEqual({ queued: false, notices: [] });
  });

  it('treats a running turn with an unknown owner as someone else', async () => {
    expect((await receive(running(), { queueIfOtherSender: true, trustedCaller: person('b') })).queued).toBe(true);
  });
});
