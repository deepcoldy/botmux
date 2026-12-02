import { describe, expect, it } from 'vitest';
import { loadWorkerFunction } from './helpers/worker-function-harness.js';
import type { BridgeSendMarker } from '../src/services/bridge-fallback-gate.js';

describe('worker explicit reply evidence forwarding', () => {
  it('preserves dispatch attempt, destination and delivery evidence on the daemon IPC wire', () => {
    const sent: unknown[] = [];
    const notify = loadWorkerFunction<(turnId: string, markers: readonly BridgeSendMarker[], resultDispatchAttempt?: number) => void>(
      'notifyExplicitRepliesObserved', { send: (message: unknown) => { sent.push(message); } },
    );
    const marker: BridgeSendMarker = {
      sentAtMs: 100, sessionId: 'sid', turnId: 'om_turn', messageId: 'om_detoured',
      deliveryKind: 'detoured_send', contentLength: 4, responseKind: 'final', dispatchAttempt: 3,
      attachmentsExpected: 1,
      deliveryReceipt: { status: 'partial', messages: [{ messageId: 'om_detoured', kind: 'primary' }] },
      targetChatId: 'oc_other', targetRootMessageId: 'om_other', targetSessionId: 'sid_target',
      replyCardResponseKind: 'final', terminalCarrier: 'standard_reply_card',
    };
    notify('om_turn', [marker, { ...marker, responseKind: 'progress', terminalIndependent: true }], 3);
    expect(sent).toEqual([
      {
        type: 'explicit_reply_observed', turnId: 'om_turn', messageId: 'om_detoured',
        attachmentsExpected: 1,
        deliveryReceipt: { status: 'partial', messages: [{ messageId: 'om_detoured', kind: 'primary' }] },
        dispatchAttempt: 3, deliveryKind: 'detoured_send', targetChatId: 'oc_other',
        targetRootMessageId: 'om_other', targetSessionId: 'sid_target',
        replyCardResponseKind: 'final', responseKind: 'final', terminalCarrier: 'standard_reply_card',
      },
      {
        type: 'explicit_reply_observed', turnId: 'om_turn', messageId: 'om_detoured',
        attachmentsExpected: 1,
        deliveryReceipt: { status: 'partial', messages: [{ messageId: 'om_detoured', kind: 'primary' }] },
        dispatchAttempt: 3, deliveryKind: 'detoured_send', targetChatId: 'oc_other',
        targetRootMessageId: 'om_other', targetSessionId: 'sid_target', terminalIndependent: true,
        replyCardResponseKind: 'final', responseKind: 'progress', terminalCarrier: 'standard_reply_card',
      },
    ]);
  });

  it.each([undefined, 1])('projects a borrowed folded final onto the complete successor identity (attempt=%s)', attempt => {
    const sent: any[] = [];
    const notify = loadWorkerFunction<(turnId: string, markers: readonly BridgeSendMarker[], resultDispatchAttempt?: number) => void>(
      'notifyExplicitRepliesObserved', { send: (message: unknown) => { sent.push(message); } },
    );
    const predecessor: BridgeSendMarker = {
      sentAtMs: 100, sessionId: 'sid', turnId: 'om_predecessor', messageId: 'om_predecessor_answer',
      deliveryKind: 'current_session_send', responseKind: 'final', dispatchAttempt: 0,
      attachmentsExpected: 0, targetChatId: 'oc_source', targetRootMessageId: 'om_root', targetSessionId: 'sid',
    };
    notify('om_successor', [predecessor], attempt);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ type: 'explicit_reply_observed', turnId: 'om_successor' });
    if (attempt === undefined) expect(sent[0]).not.toHaveProperty('dispatchAttempt');
    else expect(sent[0].dispatchAttempt).toBe(attempt);
  });
  it('projects an older attempt onto the current result even when the turnId is unchanged', () => {
    const sent: any[] = [];
    const notify = loadWorkerFunction<(turnId: string, markers: readonly BridgeSendMarker[], resultDispatchAttempt?: number) => void>(
      'notifyExplicitRepliesObserved', { send: (message: unknown) => { sent.push(message); } },
    );
    notify('om_successor', [{
      sentAtMs: 100, sessionId: 'sid', turnId: 'om_successor', messageId: 'om_previous_attempt',
      deliveryKind: 'current_session_send', responseKind: 'final', dispatchAttempt: 0, attachmentsExpected: 0,
    }], 1);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ type: 'explicit_reply_observed', turnId: 'om_successor', dispatchAttempt: 1 });
  });
});
