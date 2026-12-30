import { describe, expect, it } from 'vitest';
import { personalAnswerInstruction } from '../src/core/personal-substitute-prompt.js';
import type { SubstituteOwnerTurnPolicy } from '../src/types.js';

function policy(patch: Partial<SubstituteOwnerTurnPolicy> = {}): SubstituteOwnerTurnPolicy {
  return { personal: true, ...patch };
}

/** Authenticated platform bridge source for a peer DM (not the owner self-chat). */
function peerDmSource(openId = 'ou_colleague') {
  return {
    chatType: 'p2p' as const,
    messageId: 'om_dm',
    internal: true as const,
    senderOpenId: openId,
  };
}

function groupSource() {
  return {
    chatType: 'group' as const,
    messageId: 'om_group',
    internal: true as const,
    senderOpenId: 'ou_colleague',
  };
}

function selfDmPolicy(): SubstituteOwnerTurnPolicy {
  return policy({
    transport: 'platform',
    ownerSendSignature: '',
    personalOwner: { openId: 'ou_owner' },
    personalBridge: {
      providerChatId: 'oc_self',
      source: {
        chatType: 'p2p',
        messageId: 'om_self',
        internal: true,
        ownerSelfChat: true,
        senderOpenId: 'ou_owner',
      },
    },
  });
}

describe('personalAnswerInstruction', () => {
  it('stays empty for legacy non-personal substitute policies', () => {
    expect(personalAnswerInstruction(undefined)).toBe('');
    expect(personalAnswerInstruction({ personal: false })).toBe('');
  });

  it.each([
    ['colleague DM', { personalBridge: { providerChatId: 'oc_dm', source: peerDmSource() } }],
    ['group', { personalBridge: { providerChatId: 'oc_group', source: groupSource() } }],
    ['no bridge evidence', {}],
  ] as const)('always returns a body-only instruction for an explicit empty signature (%s)', (_scene, patch) => {
    const instruction = personalAnswerInstruction(policy({ ownerSendSignature: '', ...patch }));
    expect(instruction).not.toBe('');
    expect(instruction).toContain('答案正文');
    // Empty signature means the system appends nothing, so the model must not
    // be told a unified AI signature will be added.
    expect(instruction).not.toContain('系统会自动附加');
    // The legacy "clearly disclose ... for them" framing must never reappear.
    expect(instruction).not.toContain('clearly disclose');
    expect(instruction).not.toContain('Answer on behalf');
    expect(instruction).toContain('不要添加');
  });

  it('appends the automatic-signature hint only when signing is enabled', () => {
    const signed = personalAnswerInstruction(policy({ ownerSendSignature: '— AI signature' }));
    expect(signed).toContain('答案正文');
    expect(signed).toContain('系统会自动附加统一的 AI 署名');

    const undefinedSignature = personalAnswerInstruction(policy());
    expect(undefinedSignature).toContain('系统会自动附加统一的 AI 署名');
  });

  it('adds the self-chat hint only for the authenticated owner self-DM', () => {
    const self = personalAnswerInstruction(selfDmPolicy());
    expect(self).toContain('主人本人在自聊中直接向你提问');
    expect(self).toContain('答案正文');
    expect(self).not.toContain('系统会自动附加');

    const peerDm = personalAnswerInstruction(policy({
      ownerSendSignature: '',
      personalOwner: { openId: 'ou_owner' },
      personalBridge: { providerChatId: 'oc_dm', source: peerDmSource() },
    }));
    expect(peerDm).not.toContain('主人本人在自聊');
  });
});
