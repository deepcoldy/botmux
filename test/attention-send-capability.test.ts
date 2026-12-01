import { describe, expect, it } from 'vitest';
import { attentionSendSupported, attentionSendSupportedForTurn, type AttentionSendCapabilityContext } from '../src/core/attention-send-capability.js';

describe('attention-send delivery capability', () => {
  it.each([
    ['an ordinary Lark session', {}, true],
    ['no-transport', { noTransport: true }, false],
    ['durable primary', { coordinationMode: 'primary' }, false],
    ['coordination mode with surrounding whitespace', { coordinationMode: ' primary ' }, false],
    ['durable shadow', { coordinationMode: 'shadow' }, true],
    ['Remote Runner CLI', { cliId: 'remote-runner' }, false],
    ['Remote Runner backend', { sessionBackendType: 'remote-runner' }, false],
    ['Remote Runner persisted backend', { session: { backendType: 'remote-runner' } }, false],
    ['a stamped VC receiver even for an otherwise plain opening', {
      session: { vcMeetingReceiver: {} },
    }, false],
    ['an explicit VC origin supplied by the caller', { vcMeetingImTurnOrigin: {} }, false],
    ['a VC origin in the exact turn registry', {
      turnId: 'om_vc',
      session: { vcMeetingImTurnOrigins: { om_vc: {} } },
    }, false],
    ['an unrelated turn in an unmarked session', {
      turnId: 'om_other',
      session: { vcMeetingImTurnOrigins: { om_vc: {} } },
    }, true],
    ['a document conversation', { chatId: 'doc:file-token' }, false],
    ['a document target in the exact turn registry', {
      turnId: 'om_doc',
      chatId: 'oc_group',
      session: { docCommentTargets: { om_doc: {} } },
    }, false],
    ['any outstanding document target gates the whole shared session', {
      turnId: 'om_other',
      chatId: 'oc_group',
      session: { docCommentTargets: { om_doc: {} } },
    }, false],
    ['a cleaned document-target registry no longer gates ordinary turns', {
      turnId: 'om_other',
      chatId: 'oc_group',
      session: { docCommentTargets: {} },
    }, true],
  ] as const)('%s', (_label, context, expected) => {
    expect(attentionSendSupported(context as AttentionSendCapabilityContext)).toBe(expected);
  });

  it('uses the persisted chat id when the caller omits it', () => {
    expect(attentionSendSupported({ session: { chatId: 'doc:file-token' } })).toBe(false);
  });
});

describe('exact per-turn attention eligibility', () => {
  it('does not gate an ordinary turn for an unrelated outstanding document target', () => {
    const context = {
      turnId: 'om_other', chatId: 'oc_group', session: { docCommentTargets: { om_doc: {} } },
    } as AttentionSendCapabilityContext;
    expect(attentionSendSupportedForTurn(context)).toBe(true);
    expect(attentionSendSupportedForTurn({ ...context, turnId: 'om_doc' })).toBe(false);
  });

  it('uses only the actual managed VC decision, not the receiver marker alone', () => {
    const session = { vcMeetingReceiver: {} };
    expect(attentionSendSupportedForTurn({ session })).toBe(true);
    expect(attentionSendSupportedForTurn({ session, managedVcTurn: true })).toBe(false);
  });

  it('keeps deployment-wide and document-native exclusions on the exact-turn path', () => {
    expect(attentionSendSupportedForTurn({ coordinationMode: 'primary' })).toBe(false);
    expect(attentionSendSupportedForTurn({ cliId: 'remote-runner' })).toBe(false);
    expect(attentionSendSupportedForTurn({ chatId: 'doc:file-token' })).toBe(false);
  });
});
