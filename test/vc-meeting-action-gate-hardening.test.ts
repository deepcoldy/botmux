import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  deriveVcMeetingImTurnSourceKey,
  finishVcMeetingManagedActionProvider,
  finishVcMeetingManagedApprovalCard,
  requestVcMeetingManagedAction,
  requestVcMeetingManagedImAction,
  resolveVcMeetingManagedActionApproval,
  type VcMeetingActionAuthorizationDecision,
  type VcMeetingActionGateDeps,
  type VcMeetingImActionGateDeps,
  type VcMeetingManagedActionRequest,
  type VcMeetingManagedImActionRequest,
  type VcMeetingTrustedImTurnOrigin,
} from '../src/services/vc-meeting-action-gate.js';
import {
  beginVcMeetingAction,
  findVcMeetingAction,
  markVcMeetingActionPendingApproval,
} from '../src/services/vc-meeting-action-store.js';
import {
  acceptVcMeetingDelivery,
  applyVcMeetingMemberProjection,
  completeVcMeetingDelivery,
  markVcMeetingDeliveryAmbiguous,
  markVcMeetingDeliveryDispatched,
  type VcMeetingMemberProjectionInput,
} from '../src/services/vc-meeting-delivery-store.js';

const LISTENER = 'listener-app';
const MEETING = 'meeting-1';
const AGENT_A = 'consumer-agent-alpha';
const AGENT_B = 'consumer-agent-beta';
const MEMBER = 'member-speaker';
const SESSION = 'receiver-session-1';
const DELIVERY = 'vc_delivery_hardening_1';

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function projection(
  overrides: Partial<VcMeetingMemberProjectionInput> = {},
): VcMeetingMemberProjectionInput {
  return {
    listenerAppId: LISTENER,
    meetingId: MEETING,
    ownerBootId: 'owner-boot-1',
    ownerEpoch: 1,
    memberId: MEMBER,
    agentAppId: AGENT_A,
    role: 'analysis',
    memberEpoch: 1,
    membershipGeneration: 1,
    status: 'active',
    responseMode: 'silent',
    capabilities: ['meeting.read', 'meeting.output.request'],
    ownedSinks: ['meeting_text', 'meeting_voice'],
    sinkOwnerGeneration: 1,
    joinedAtIngestSeq: 0,
    receiverSessionId: SESSION,
    outputChatId: 'listener-chat',
    ...overrides,
  };
}

function deliveryRequest(
  overrides: Partial<VcMeetingManagedActionRequest> = {},
): VcMeetingManagedActionRequest {
  return {
    agentAppId: AGENT_A,
    receiverSessionId: SESSION,
    stableTurnId: DELIVERY,
    dispatchAttempt: 1,
    channel: 'text',
    content: 'Hardened meeting message',
    reason: 'Action gate hardening test',
    ...overrides,
  };
}

function imOrigin(
  overrides: Partial<VcMeetingTrustedImTurnOrigin> = {},
): VcMeetingTrustedImTurnOrigin {
  return {
    listenerAppId: LISTENER,
    meetingId: MEETING,
    memberId: MEMBER,
    memberEpoch: 1,
    agentAppId: AGENT_A,
    ownerBootId: 'owner-boot-1',
    ownerEpoch: 1,
    membershipGeneration: 1,
    sinkOwnerGeneration: 1,
    receiverSessionId: SESSION,
    larkMessageId: 'om_im_hardening_1',
    ...overrides,
  };
}

function imRequest(
  overrides: Partial<VcMeetingManagedImActionRequest> = {},
): VcMeetingManagedImActionRequest {
  return {
    origin: imOrigin(),
    sink: 'task',
    canonicalInput: {
      mode: 'sync',
      items: [{ summary: 'Follow up with timeline', assigneeOpenIds: ['ou_fixture_owner'] }],
    },
    reason: 'User explicitly asked for task sync',
    ...overrides,
  };
}

describe('vc meeting action gate hardening', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'botmux-vc-action-gate-hardening-'));
    expect(applyVcMeetingMemberProjection(dir, projection(), 100)).toMatchObject({ ok: true });
    expect(acceptVcMeetingDelivery(dir, {
      listenerAppId: LISTENER,
      meetingId: MEETING,
      ownerBootId: 'owner-boot-1',
      ownerEpoch: 1,
      memberId: MEMBER,
      agentAppId: AGENT_A,
      memberEpoch: 1,
      membershipGeneration: 1,
      deliveryKey: DELIVERY,
      inputHash: 'delivery-input-hash-hardening',
      fromSeq: 1,
      toSeq: 7,
      responseMode: 'silent',
      receiverBootId: 'receiver-boot-1',
    } as Parameters<typeof acceptVcMeetingDelivery>[1], 110)).toMatchObject({ kind: 'accepted' });
    expect(markVcMeetingDeliveryDispatched(dir, {
      listenerAppId: LISTENER,
      meetingId: MEETING,
      memberId: MEMBER,
      memberEpoch: 1,
      deliveryKey: DELIVERY,
    }, { receiverBootId: 'receiver-boot-1', workerGeneration: 4 }, 120)).toMatchObject({
      ok: true,
      receipt: { status: 'dispatched', dispatchAttempt: 1 },
    });
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  function deliveryDeps(
    authorize: VcMeetingActionGateDeps['authorize'],
    selfAgentAppId = AGENT_A,
  ): VcMeetingActionGateDeps {
    return {
      dataDir: dir,
      selfAgentAppId,
      authorize,
    };
  }

  function imDeps(
    authorize: VcMeetingImActionGateDeps['authorize'],
    selfAgentAppId = AGENT_A,
  ): VcMeetingImActionGateDeps {
    return {
      dataDir: dir,
      selfAgentAppId,
      authorize,
    };
  }

  describe('post-await TOCTOU fencing on delivery path', () => {
    it.each([
      {
        label: 'member removed during allow',
        decision: { kind: 'allow' } as const,
        expectedErrorCode: 'membership_removed',
        mutate: (dataDir: string) => {
          expect(applyVcMeetingMemberProjection(dataDir, projection({
            membershipGeneration: 2,
            status: 'removed',
          }), 135)).toMatchObject({ ok: true });
        },
      },
      {
        label: 'member superseded by newer epoch during approval',
        decision: { kind: 'approval' } as const,
        expectedErrorCode: 'stale_member_epoch',
        mutate: (dataDir: string) => {
          expect(applyVcMeetingMemberProjection(dataDir, projection({
            memberEpoch: 2,
            membershipGeneration: 2,
            receiverSessionId: 'receiver-session-2',
          }), 135)).toMatchObject({ ok: true });
        },
      },
      {
        label: 'sink owner generation churned during allow',
        decision: { kind: 'allow' } as const,
        expectedErrorCode: 'stale_owner_generation',
        mutate: (dataDir: string) => {
          expect(applyVcMeetingMemberProjection(dataDir, projection({
            membershipGeneration: 2,
            sinkOwnerGeneration: 2,
          }), 135)).toMatchObject({ ok: true });
        },
      },
      {
        label: 'delivery marked ambiguous during allow',
        decision: { kind: 'allow' } as const,
        expectedErrorCode: 'delivery_not_dispatched',
        mutate: (dataDir: string) => {
          expect(markVcMeetingDeliveryAmbiguous(dataDir, {
            listenerAppId: LISTENER,
            meetingId: MEETING,
            memberId: MEMBER,
            memberEpoch: 1,
            deliveryKey: DELIVERY,
          }, { workerGeneration: 4, dispatchAttempt: 1 }, 135)).toMatchObject({
            ok: true,
            receipt: { status: 'ambiguous' },
          });
        },
      },
      {
        label: 'delivery taken over by dispatchAttempt + 1 during approval',
        decision: { kind: 'approval' } as const,
        expectedErrorCode: 'stale_dispatch_attempt',
        mutate: (dataDir: string) => {
          expect(markVcMeetingDeliveryAmbiguous(dataDir, {
            listenerAppId: LISTENER,
            meetingId: MEETING,
            memberId: MEMBER,
            memberEpoch: 1,
            deliveryKey: DELIVERY,
          }, { workerGeneration: 4, dispatchAttempt: 1 }, 135)).toMatchObject({ ok: true });
          expect(markVcMeetingDeliveryDispatched(dataDir, {
            listenerAppId: LISTENER,
            meetingId: MEETING,
            memberId: MEMBER,
            memberEpoch: 1,
            deliveryKey: DELIVERY,
          }, { receiverBootId: 'receiver-boot-1', workerGeneration: 5 }, 136)).toMatchObject({
            ok: true,
            receipt: { status: 'dispatched', dispatchAttempt: 2 },
          });
        },
      },
    ])('fails closed when $label', async ({ decision, expectedErrorCode, mutate }) => {
      const gate = deliveryDeps(async () => {
        mutate(dir);
        return decision;
      });
      const result = await requestVcMeetingManagedAction(deliveryRequest(), gate, 140);
      expect(result).toMatchObject({
        status: 409,
        body: {
          ok: false,
          kind: 'rejected',
          errorCode: expectedErrorCode,
          action: {
            status: 'rejected',
            attemptCount: 0,
            errorCode: expectedErrorCode,
          },
        },
      });
      if (!result.body.ok && result.body.action) {
        expect(result.body.action.approvalCard).toBeUndefined();
      }
    });

    it('still allows execution when delivery completes on the same dispatchAttempt during authorize', async () => {
      const gate = deliveryDeps(async () => {
        expect(completeVcMeetingDelivery(dir, {
          listenerAppId: LISTENER,
          meetingId: MEETING,
          memberId: MEMBER,
          memberEpoch: 1,
          deliveryKey: DELIVERY,
        }, { workerGeneration: 4, dispatchAttempt: 1 }, 135)).toMatchObject({
          ok: true,
          receipt: { status: 'completed', dispatchAttempt: 1 },
        });
        return { kind: 'allow' };
      });
      const result = await requestVcMeetingManagedAction(deliveryRequest(), gate, 140);
      expect(result).toMatchObject({
        status: 202,
        body: {
          ok: true,
          kind: 'execute',
          action: { status: 'attempting', attemptCount: 1 },
        },
      });
    });
  });

  describe('post-await TOCTOU fencing on IM path', () => {
    it.each([
      {
        label: 'member removed during allow',
        decision: { kind: 'allow' } as const,
        expectedErrorCode: 'membership_removed',
        mutate: (dataDir: string) => {
          expect(applyVcMeetingMemberProjection(dataDir, projection({
            membershipGeneration: 2,
            status: 'removed',
          }), 135)).toMatchObject({ ok: true });
        },
      },
      {
        label: 'member epoch superseded during approval',
        decision: { kind: 'approval' } as const,
        expectedErrorCode: 'stale_member_epoch',
        mutate: (dataDir: string) => {
          expect(applyVcMeetingMemberProjection(dataDir, projection({
            memberEpoch: 2,
            membershipGeneration: 2,
            receiverSessionId: 'receiver-session-2',
          }), 135)).toMatchObject({ ok: true });
        },
      },
      {
        label: 'sink owner generation churned during allow',
        decision: { kind: 'allow' } as const,
        expectedErrorCode: 'stale_owner_generation',
        mutate: (dataDir: string) => {
          expect(applyVcMeetingMemberProjection(dataDir, projection({
            membershipGeneration: 2,
            sinkOwnerGeneration: 2,
          }), 135)).toMatchObject({ ok: true });
        },
      },
      {
        label: 'meeting ownerEpoch changed during approval',
        decision: { kind: 'approval' } as const,
        expectedErrorCode: 'stale_owner_epoch',
        mutate: (dataDir: string) => {
          expect(applyVcMeetingMemberProjection(dataDir, projection({
            ownerEpoch: 2,
            ownerBootId: 'owner-boot-2',
          }), 135)).toMatchObject({ ok: true });
        },
      },
    ])('fails closed when $label', async ({ decision, expectedErrorCode, mutate }) => {
      const gate = imDeps(async () => {
        mutate(dir);
        return decision;
      });
      const result = await requestVcMeetingManagedImAction(imRequest(), gate, 140);
      expect(result).toMatchObject({
        status: 409,
        body: {
          ok: false,
          kind: 'rejected',
          errorCode: expectedErrorCode,
          action: {
            status: 'rejected',
            attemptCount: 0,
            errorCode: expectedErrorCode,
          },
        },
      });
      if (!result.body.ok && result.body.action) {
        expect(result.body.action.approvalCard).toBeUndefined();
      }
    });
  });

  describe('cross-agent ownership check before input mismatch disclosure', () => {
    it('returns wrong_agent without action payload when another agent has an existing delivery action with different content', async () => {
      // Action ledger contains an action owned by AGENT_B under the same actionId tuple
      // while AGENT_A calls the gate with a different content payload.
      expect(beginVcMeetingAction(dir, {
        listenerAppId: LISTENER,
        meetingId: MEETING,
        memberId: MEMBER,
        memberEpoch: 1,
        agentAppId: AGENT_B,
        ownerGeneration: 1,
        source: { kind: 'delivery', key: DELIVERY, deliverySeq: 7 },
        sink: 'meeting_text',
        actionSlot: 'primary',
        canonicalInput: { content: 'Confidential draft owned by beta' },
      }, 125)).toMatchObject({ kind: 'created' });

      const authorize = vi.fn(async (): Promise<VcMeetingActionAuthorizationDecision> => ({ kind: 'allow' }));
      const result = await requestVcMeetingManagedAction(
        deliveryRequest({ agentAppId: AGENT_A, content: 'Probing different content' }),
        deliveryDeps(authorize, AGENT_A),
        140,
      );

      expect(result).toEqual({
        status: 409,
        body: {
          ok: false,
          kind: 'rejected',
          errorCode: 'wrong_agent',
          error: 'existing action belongs to another consumer agent',
        },
      });
      expect(result.body).not.toHaveProperty('action');
      expect(authorize).not.toHaveBeenCalled();
    });

    it('returns wrong_agent without action payload when another agent has an existing IM action with different canonicalInput', async () => {
      const larkMessageId = 'om_cross_agent_probe_1';
      const sourceKey = deriveVcMeetingImTurnSourceKey(SESSION, larkMessageId);
      expect(beginVcMeetingAction(dir, {
        listenerAppId: LISTENER,
        meetingId: MEETING,
        memberId: MEMBER,
        memberEpoch: 1,
        agentAppId: AGENT_B,
        ownerGeneration: 1,
        source: { kind: 'im_turn', key: sourceKey, larkMessageId },
        sink: 'task',
        actionSlot: 'primary',
        canonicalInput: { secretTask: 'Private beta roadmap' },
      }, 125)).toMatchObject({ kind: 'created' });

      const authorize = vi.fn(async (): Promise<VcMeetingActionAuthorizationDecision> => ({ kind: 'allow' }));
      const result = await requestVcMeetingManagedImAction(
        imRequest({
          origin: imOrigin({ agentAppId: AGENT_A, larkMessageId }),
          canonicalInput: { probe: 'Different payload from alpha' },
        }),
        imDeps(authorize, AGENT_A),
        140,
      );

      expect(result).toEqual({
        status: 409,
        body: {
          ok: false,
          kind: 'rejected',
          errorCode: 'wrong_agent',
          error: 'existing action belongs to another consumer agent',
        },
      });
      expect(result.body).not.toHaveProperty('action');
      expect(authorize).not.toHaveBeenCalled();
    });
  });

  describe('concurrent requested state machine convergence', () => {
    it('converges racing approval to 200 existing when another request durably rejects first (no 500 approval_claim_failed)', async () => {
      const gateA = deferred<VcMeetingActionAuthorizationDecision>();
      const gateB = deferred<VcMeetingActionAuthorizationDecision>();
      const enteredA = deferred<void>();
      const enteredB = deferred<void>();

      const reqA = requestVcMeetingManagedAction(deliveryRequest(), deliveryDeps(async () => {
        enteredA.resolve();
        return gateA.promise;
      }), 140);
      await enteredA.promise;

      const reqB = requestVcMeetingManagedAction(deliveryRequest(), deliveryDeps(async () => {
        enteredB.resolve();
        return gateB.promise;
      }), 141);
      await enteredB.promise;

      gateA.resolve({ kind: 'deny', reason: 'output_policy_denied' });
      const resA = await reqA;
      expect(resA).toMatchObject({
        status: 403,
        body: { ok: false, errorCode: 'output_policy_denied', action: { status: 'rejected' } },
      });

      gateB.resolve({ kind: 'approval' });
      const resB = await reqB;
      expect(resB).toMatchObject({
        status: 200,
        body: {
          ok: true,
          kind: 'existing',
          action: { status: 'rejected', errorCode: 'output_policy_denied' },
        },
      });
    });

    it('converges racing approval and deny to 200 existing when allow wins and even after action succeeds', async () => {
      const gateAllow = deferred<VcMeetingActionAuthorizationDecision>();
      const gateApproval = deferred<VcMeetingActionAuthorizationDecision>();
      const gateDenyAfterSuccess = deferred<VcMeetingActionAuthorizationDecision>();
      const enteredAllow = deferred<void>();
      const enteredApproval = deferred<void>();
      const enteredDeny = deferred<void>();

      const reqAllow = requestVcMeetingManagedAction(deliveryRequest(), deliveryDeps(async () => {
        enteredAllow.resolve();
        return gateAllow.promise;
      }), 140);
      await enteredAllow.promise;

      const reqApproval = requestVcMeetingManagedAction(deliveryRequest(), deliveryDeps(async () => {
        enteredApproval.resolve();
        return gateApproval.promise;
      }), 141);
      await enteredApproval.promise;

      const reqDeny = requestVcMeetingManagedAction(deliveryRequest(), deliveryDeps(async () => {
        enteredDeny.resolve();
        return gateDenyAfterSuccess.promise;
      }), 142);
      await enteredDeny.promise;

      gateAllow.resolve({ kind: 'allow' });
      const resAllow = await reqAllow;
      expect(resAllow).toMatchObject({
        status: 202,
        body: { ok: true, kind: 'execute', action: { status: 'attempting', attemptCount: 1 } },
      });
      if (!resAllow.body.ok || resAllow.body.kind !== 'execute') throw new Error('expected execute');

      // Racing approval sees attempting -> 200 existing (not 500 approval_transition_failed).
      gateApproval.resolve({ kind: 'approval' });
      expect(await reqApproval).toMatchObject({
        status: 200,
        body: { ok: true, kind: 'existing', action: { status: 'attempting', attemptCount: 1 } },
      });

      // Provider finishes succeeded, then racing deny arrives -> MUST return 200 existing (succeeded),
      // never falsely reporting 403/409 rejected.
      expect(finishVcMeetingManagedActionProvider(dir, {
        listenerAppId: LISTENER,
        meetingId: MEETING,
        actionId: resAllow.body.action.actionId,
        inputHash: resAllow.body.action.inputHash,
        status: 'succeeded',
        externalRefs: { messageId: 'om_delivered_1' },
      }, 150)).toMatchObject({ kind: 'updated', record: { status: 'succeeded' } });

      gateDenyAfterSuccess.resolve({ kind: 'deny', reason: 'output_policy_denied' });
      expect(await reqDeny).toMatchObject({
        status: 200,
        body: {
          ok: true,
          kind: 'existing',
          action: { status: 'succeeded', externalRefs: { messageId: 'om_delivered_1' } },
        },
      });
    });

    it('converges racing allow and post-await fence failure to 200 existing on IM path without 500', async () => {
      const gateApproval = deferred<VcMeetingActionAuthorizationDecision>();
      const gateAllow = deferred<VcMeetingActionAuthorizationDecision>();
      const gateFenceFail = deferred<VcMeetingActionAuthorizationDecision>();
      const enteredApproval = deferred<void>();
      const enteredAllow = deferred<void>();
      const enteredFenceFail = deferred<void>();

      const req = imRequest({ origin: imOrigin({ larkMessageId: 'om_im_race_1' }) });

      const pApproval = requestVcMeetingManagedImAction(req, imDeps(async () => {
        enteredApproval.resolve();
        return gateApproval.promise;
      }), 140);
      await enteredApproval.promise;

      const pAllow = requestVcMeetingManagedImAction(req, imDeps(async () => {
        enteredAllow.resolve();
        return gateAllow.promise;
      }), 141);
      await enteredAllow.promise;

      const pFenceFail = requestVcMeetingManagedImAction(req, imDeps(async () => {
        enteredFenceFail.resolve();
        return gateFenceFail.promise;
      }), 142);
      await enteredFenceFail.promise;

      gateApproval.resolve({ kind: 'approval' });
      const resApproval = await pApproval;
      expect(resApproval).toMatchObject({
        status: 202,
        body: { ok: true, kind: 'needsApproval', action: { status: 'pendingApproval' } },
      });

      // Racing allow hits pendingApproval -> 200 existing (not 500 provider_claim_failed).
      gateAllow.resolve({ kind: 'allow' });
      expect(await pAllow).toMatchObject({
        status: 200,
        body: { ok: true, kind: 'existing', action: { status: 'pendingApproval' } },
      });

      // Mutate projection so pFenceFail triggers post-await rejectNewAction while record is pendingApproval ->
      // must converge to 200 existing (not 500 action_reject_transition_failed).
      expect(applyVcMeetingMemberProjection(dir, projection({
        membershipGeneration: 2,
        sinkOwnerGeneration: 2,
      }), 145)).toMatchObject({ ok: true });

      gateFenceFail.resolve({ kind: 'allow' });
      expect(await pFenceFail).toMatchObject({
        status: 200,
        body: { ok: true, kind: 'existing', action: { status: 'pendingApproval' } },
      });
    });

    it('converges racing approval to 200 existing when approval card already failed', async () => {
      const gateA = deferred<VcMeetingActionAuthorizationDecision>();
      const gateB = deferred<VcMeetingActionAuthorizationDecision>();
      const enteredA = deferred<void>();
      const enteredB = deferred<void>();

      const pA = requestVcMeetingManagedAction(deliveryRequest(), deliveryDeps(async () => {
        enteredA.resolve();
        return gateA.promise;
      }), 140);
      await enteredA.promise;

      const pB = requestVcMeetingManagedAction(deliveryRequest(), deliveryDeps(async () => {
        enteredB.resolve();
        return gateB.promise;
      }), 141);
      await enteredB.promise;

      gateA.resolve({ kind: 'approval' });
      const resA = await pA;
      if (!resA.body.ok || resA.body.kind !== 'needsApproval') throw new Error('expected needsApproval');

      expect(finishVcMeetingManagedApprovalCard(dir, {
        listenerAppId: LISTENER,
        meetingId: MEETING,
        actionId: resA.body.action.actionId,
        inputHash: resA.body.action.inputHash,
        status: 'failed',
        errorCode: 'card_delivery_failed',
      }, 145)).toMatchObject({ kind: 'updated', record: { approvalCard: { status: 'failed' } } });

      gateB.resolve({ kind: 'approval' });
      expect(await pB).toMatchObject({
        status: 200,
        body: {
          ok: true,
          kind: 'existing',
          action: { status: 'pendingApproval', approvalCard: { status: 'failed' } },
        },
      });
    });
  });

  describe('approval resolution hardening & multi-sink execution plans', () => {
    it('fails closed on empty or unknown revalidate deny reasons without writing a dirty expired record', async () => {
      const first = await requestVcMeetingManagedAction(
        deliveryRequest(),
        deliveryDeps(async () => ({ kind: 'approval' })),
        140,
      );
      if (!first.body.ok || first.body.kind !== 'needsApproval') throw new Error('expected needsApproval');
      const ref = {
        listenerAppId: LISTENER,
        meetingId: MEETING,
        actionId: first.body.action.actionId,
        inputHash: first.body.action.inputHash,
      };

      const emptyReason = await resolveVcMeetingManagedActionApproval(dir, ref, 'approved', {
        revalidate: async () => ({
          kind: 'deny',
          reason: '' as unknown as 'output_policy_denied',
        }),
      }, 150);
      expect(emptyReason).toMatchObject({
        kind: 'conflict',
        reason: 'authorization_invalid_result',
        action: { status: 'pendingApproval' },
      });

      const unknownReason = await resolveVcMeetingManagedActionApproval(dir, ref, 'approved', {
        revalidate: async () => ({
          kind: 'deny',
          reason: 'fabricated_reason' as unknown as 'output_policy_denied',
        }),
      }, 151);
      expect(unknownReason).toMatchObject({
        kind: 'conflict',
        reason: 'authorization_invalid_result',
        action: { status: 'pendingApproval' },
      });

      // Durable record must still be pendingApproval, never expired with garbage errorCode.
      expect(findVcMeetingAction(dir, { listenerAppId: LISTENER, meetingId: MEETING }, ref.actionId)).toMatchObject({
        status: 'pendingApproval',
        attemptCount: 0,
      });
    });

    it('returns a generic execution plan with full canonicalInput for approved IM task actions without fabricating channel/content', async () => {
      const payload = {
        mode: 'sync',
        items: [{ summary: 'Publish post-meeting recap', assigneeOpenIds: ['ou_fixture_1'] }],
      };
      const first = await requestVcMeetingManagedImAction(
        imRequest({
          origin: imOrigin({ larkMessageId: 'om_im_task_approval_1' }),
          sink: 'task',
          canonicalInput: payload,
        }),
        imDeps(async () => ({ kind: 'approval' })),
        140,
      );
      if (!first.body.ok || first.body.kind !== 'needsApproval') throw new Error('expected needsApproval');
      const action = first.body.action;

      const resolved = await resolveVcMeetingManagedActionApproval(dir, {
        listenerAppId: LISTENER,
        meetingId: MEETING,
        actionId: action.actionId,
        inputHash: action.inputHash,
      }, 'approved', {
        externalRefs: { operatorOpenId: 'ou_operator_1' },
        revalidate: async () => ({ kind: 'allow' }),
      }, 160);

      expect(resolved).toMatchObject({
        kind: 'executeGeneric',
        action: {
          status: 'attempting',
          attemptCount: 1,
          sink: 'task',
        },
        plan: {
          actionId: action.actionId,
          inputHash: action.inputHash,
          providerKey: action.providerKey,
          sink: 'task',
          canonicalInput: payload,
          ambiguousRecovery: 'lookup_or_idempotent_retry',
        },
      });
      if (resolved.kind !== 'executeGeneric') throw new Error('expected executeGeneric');
      expect(resolved.plan).not.toHaveProperty('channel');
      expect(resolved.plan).not.toHaveProperty('content');
      // Returned canonicalInput must be a defensive clone, not aliased to stored record.
      (resolved.plan.canonicalInput as { mode: string }).mode = 'mutated';
      expect((resolved.action.canonicalInput as { mode: string }).mode).toBe('sync');
    });

    it('fails closed before claiming when a meeting_text approval record has invalid canonicalInput', async () => {
      // Simulate a legacy/corrupted pendingApproval meeting_text record missing string content.
      const begun = beginVcMeetingAction(dir, {
        listenerAppId: LISTENER,
        meetingId: MEETING,
        memberId: MEMBER,
        memberEpoch: 1,
        agentAppId: AGENT_A,
        ownerGeneration: 1,
        source: { kind: 'im_turn', key: deriveVcMeetingImTurnSourceKey(SESSION, 'om_bad_text'), larkMessageId: 'om_bad_text' },
        sink: 'meeting_text',
        actionSlot: 'primary',
        canonicalInput: { content: '   ' },
      }, 130);
      if (begun.kind !== 'created') throw new Error('expected created');
      const ref = {
        listenerAppId: LISTENER,
        meetingId: MEETING,
        actionId: begun.record.actionId,
        inputHash: begun.record.inputHash,
      };
      expect(markVcMeetingActionPendingApproval(dir, ref, 135)).toMatchObject({ kind: 'updated' });

      const resolved = await resolveVcMeetingManagedActionApproval(dir, ref, 'approved', {
        revalidate: async () => ({ kind: 'allow' }),
      }, 160);
      expect(resolved).toMatchObject({
        kind: 'conflict',
        reason: 'invalid_canonical_input',
        action: { status: 'pendingApproval', attemptCount: 0 },
      });
      expect(findVcMeetingAction(dir, { listenerAppId: LISTENER, meetingId: MEETING }, ref.actionId)).toMatchObject({
        status: 'pendingApproval',
        attemptCount: 0,
      });
    });

    it('converges concurrent approval expiration/fence failure to existing when another approval already claimed attempting', async () => {
      const first = await requestVcMeetingManagedAction(
        deliveryRequest(),
        deliveryDeps(async () => ({ kind: 'approval' })),
        140,
      );
      if (!first.body.ok || first.body.kind !== 'needsApproval') throw new Error('expected needsApproval');
      const ref = {
        listenerAppId: LISTENER,
        meetingId: MEETING,
        actionId: first.body.action.actionId,
        inputHash: first.body.action.inputHash,
      };

      const revalidateA = deferred<VcMeetingActionAuthorizationDecision>();
      const revalidateB = deferred<VcMeetingActionAuthorizationDecision>();
      const enteredA = deferred<void>();
      const enteredB = deferred<void>();

      const approvalA = resolveVcMeetingManagedActionApproval(dir, ref, 'approved', {
        revalidate: async () => {
          enteredA.resolve();
          return revalidateA.promise;
        },
      }, 160);
      await enteredA.promise;

      const approvalB = resolveVcMeetingManagedActionApproval(dir, ref, 'approved', {
        revalidate: async () => {
          enteredB.resolve();
          return revalidateB.promise;
        },
      }, 161);
      await enteredB.promise;

      // Approval A claims attempting first.
      revalidateA.resolve({ kind: 'allow' });
      expect(await approvalA).toMatchObject({
        kind: 'execute',
        action: { status: 'attempting', attemptCount: 1 },
      });

      // Approval B now loses revalidation -> must converge to existing(attempting), not conflict: invalid_transition.
      revalidateB.resolve({ kind: 'deny', reason: 'meeting_phase_closed' });
      expect(await approvalB).toMatchObject({
        kind: 'existing',
        action: { status: 'attempting', attemptCount: 1 },
      });
    });
  });

  describe('input normalization and IM content boundary gating', () => {
    it('rejects non-safe integer dispatchAttempt on delivery path', async () => {
      const authorize = vi.fn(async (): Promise<VcMeetingActionAuthorizationDecision> => ({ kind: 'allow' }));
      const result = await requestVcMeetingManagedAction(
        deliveryRequest({ dispatchAttempt: Number.MAX_SAFE_INTEGER + 1 }),
        deliveryDeps(authorize),
        140,
      );
      expect(result).toMatchObject({
        status: 400,
        body: { ok: false, errorCode: 'invalid_request' },
      });
      expect(authorize).not.toHaveBeenCalled();
    });

    it('rejects empty content, oversized content, and disallowed fallbackText for IM meeting_text/meeting_voice sinks', async () => {
      const authorize = vi.fn(async (): Promise<VcMeetingActionAuthorizationDecision> => ({ kind: 'allow' }));
      const gate = imDeps(authorize);

      const emptyText = await requestVcMeetingManagedImAction(imRequest({
        origin: imOrigin({ larkMessageId: 'om_im_empty_text' }),
        sink: 'meeting_text',
        canonicalInput: { content: '   \n\t  ' },
      }), gate, 140);
      expect(emptyText).toMatchObject({ status: 400, body: { ok: false, errorCode: 'invalid_canonical_input' } });

      const longText = await requestVcMeetingManagedImAction(imRequest({
        origin: imOrigin({ larkMessageId: 'om_im_long_text' }),
        sink: 'meeting_text',
        canonicalInput: { content: 'a'.repeat(201) },
      }), gate, 140);
      expect(longText).toMatchObject({ status: 400, body: { ok: false, errorCode: 'content_too_long' } });

      const textWithFallback = await requestVcMeetingManagedImAction(imRequest({
        origin: imOrigin({ larkMessageId: 'om_im_text_fallback' }),
        sink: 'meeting_text',
        canonicalInput: { content: 'Valid text', fallbackText: 'Not allowed on text' },
      }), gate, 140);
      expect(textWithFallback).toMatchObject({ status: 400, body: { ok: false, errorCode: 'fallback_not_allowed' } });

      const voiceLongFallback = await requestVcMeetingManagedImAction(imRequest({
        origin: imOrigin({ larkMessageId: 'om_im_voice_long_fallback' }),
        sink: 'meeting_voice',
        canonicalInput: { content: 'Speak this', fallbackText: 'b'.repeat(201) },
      }), gate, 140);
      expect(voiceLongFallback).toMatchObject({ status: 400, body: { ok: false, errorCode: 'content_too_long' } });

      const voiceBadFallbackType = await requestVcMeetingManagedImAction(imRequest({
        origin: imOrigin({ larkMessageId: 'om_im_voice_bad_fallback' }),
        sink: 'meeting_voice',
        canonicalInput: { content: 'Speak this', fallbackText: 42 },
      }), gate, 140);
      expect(voiceBadFallbackType).toMatchObject({ status: 400, body: { ok: false, errorCode: 'invalid_canonical_input' } });

      expect(authorize).not.toHaveBeenCalled();

      // Valid voice payload with extra whitespace is normalized and admitted.
      const validVoice = await requestVcMeetingManagedImAction(imRequest({
        origin: imOrigin({ larkMessageId: 'om_im_voice_valid' }),
        sink: 'meeting_voice',
        canonicalInput: { content: '  Speak\n  clearly  ', fallbackText: '  Fallback\ttext  ' },
      }), gate, 140);
      expect(validVoice).toMatchObject({
        status: 202,
        body: {
          ok: true,
          kind: 'execute',
          action: {
            sink: 'meeting_voice',
            canonicalInput: { content: 'Speak clearly', fallbackText: 'Fallback text' },
          },
          plan: {
            sink: 'meeting_voice',
            canonicalInput: { content: 'Speak clearly', fallbackText: 'Fallback text' },
            ambiguousRecovery: 'manual_unknown',
          },
        },
      });
    });

    it('rejects oversized canonicalInput payloads on IM path', async () => {
      const authorize = vi.fn(async (): Promise<VcMeetingActionAuthorizationDecision> => ({ kind: 'allow' }));
      const result = await requestVcMeetingManagedImAction(imRequest({
        origin: imOrigin({ larkMessageId: 'om_im_oversized' }),
        sink: 'task',
        canonicalInput: { blob: 'x'.repeat(70 * 1024) },
      }), imDeps(authorize), 140);
      expect(result).toMatchObject({
        status: 400,
        body: { ok: false, errorCode: 'canonical_input_too_large' },
      });
      expect(authorize).not.toHaveBeenCalled();
    });
  });
});
