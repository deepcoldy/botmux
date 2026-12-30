import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  admitPersonalSubstituteInboundMessage,
  createPersonalSubstituteInboundDelivery,
  PersonalSubstituteInboundPoller,
  PersonalSubstituteMessageDedupLedger,
  personalSubstituteInboundLarkEvent,
  stripLeadingMentionNames,
} from '../src/core/personal-substitute-inbound.js';
import {
  composeEffectiveSubstituteMode,
  type EffectivePersonalSubstituteMode,
} from '../src/core/personal-substitute-runtime.js';
import type { PersonalSubstituteGlobalConfig } from '../src/core/personal-substitute-config.js';
import type { ImUserBridgeInboundMessage } from '../src/core/plugins/im-user-bridge/protocol.js';
import type { ImUserBridgeGateway } from '../src/core/plugins/im-user-bridge/gateway.js';
import {
  getPersonalSubstituteOwnerPresenceObservation,
  notePersonalSubstituteOwnerSpoke,
  notePersonalSubstituteOwnerSpokeAliases,
  recordPersonalSubstituteOwnerPresenceObservation,
} from '../src/services/personal-substitute-state-store.js';

const NOW = Date.parse('2026-12-20T08:00:00.000Z');
const LEGACY = {
  enabled: true,
  targets: [{ userId: 'owner-user', openId: 'ou_owner', name: 'Owner' }],
  replyAsOwner: true,
  readOnlyTools: true,
};

function makeMode(
  patch: Partial<PersonalSubstituteGlobalConfig> = {},
  legacyOverride = LEGACY,
): EffectivePersonalSubstituteMode {
  return composeEffectiveSubstituteMode('cli_target', legacyOverride, {
    enabled: true,
    targetBotAppId: 'cli_target',
    triggerPrefixes: ['/botmux'],
    ...patch,
  }) as EffectivePersonalSubstituteMode;
}

function makeMessage(patch: Partial<ImUserBridgeInboundMessage> = {}): ImUserBridgeInboundMessage {
  return {
    eventId: 'evt-1',
    providerMessageId: '80001',
    openMessageId: 'om_trigger',
    chatId: 'oc_group',
    providerChatId: '70001',
    openChatId: 'oc_group',
    chatType: 'group',
    chatMode: 'group',
    chatName: 'Hardening Test Group',
    isExternal: false,
    sender: { userId: 'colleague-user', openId: 'ou_colleague', name: 'Colleague', senderType: 'user', isSelf: false },
    mentions: [{ userId: 'owner-user', openId: 'ou_owner', name: 'Owner', isSelf: true }],
    text: '@Owner /botmux hello',
    hasAttachments: false,
    createdAtMs: NOW,
    ...patch,
  };
}

function makeAdmit(
  msg: ImUserBridgeInboundMessage,
  modePatch: Partial<PersonalSubstituteGlobalConfig> = {},
  deps: Record<string, unknown> = {},
) {
  return admitPersonalSubstituteInboundMessage({
    larkAppId: 'cli_target',
    message: msg,
    mode: makeMode(modePatch),
    deps: {
      dedup: new PersonalSubstituteMessageDedupLedger(),
      now: () => NOW,
      isKnownOwnerEcho: () => false,
      isPaused: () => false,
      ownerSpokeAt: () => undefined,
      noteOwnerSpoke: vi.fn(),
      setPaused: vi.fn(),
      ...deps,
    },
  });
}

describe('personal substitute inbound identity & privilege hardening', () => {
  it('refuses owner exemption, presence recording, and pause/resume when sender.isSelf contradicts configured target IDs', () => {
    const noteOwnerSpoke = vi.fn();
    const setPaused = vi.fn();
    const spoofedSender = {
      openId: 'ou_attacker',
      userId: 'attacker-user',
      name: 'Owner',
      senderType: 'user',
      isSelf: true,
    };

    const admitted = makeAdmit(
      makeMessage({ eventId: 'spoof-read-only', sender: spoofedSender }),
      { readOnlyTools: true },
      { noteOwnerSpoke, setPaused },
    );
    expect(admitted).toMatchObject({ ok: true, readOnly: true });
    expect(noteOwnerSpoke).not.toHaveBeenCalled();

    const pauseAttempt = makeAdmit(
      makeMessage({ eventId: 'spoof-pause', sender: spoofedSender, text: '@Owner /ai-pause' }),
      { pauseCommand: '/ai-pause', resumeCommand: '/ai-resume', triggerPrefixes: [] },
      { noteOwnerSpoke, setPaused },
    );
    expect(pauseAttempt.ok === false && pauseAttempt.reason).not.toBe('paused');
    expect(setPaused).not.toHaveBeenCalled();
    expect(noteOwnerSpoke).not.toHaveBeenCalled();

    // Partial match with a conflicting secondary stable ID is rejected as a
    // sender identity rather than promoted to owner or admitted as a guest.
    const partialConflict = makeAdmit(
      makeMessage({
        eventId: 'spoof-partial',
        sender: { openId: 'ou_owner', userId: 'wrong-user', name: 'Owner', senderType: 'user', isSelf: true },
      }),
      { readOnlyTools: true },
      { noteOwnerSpoke },
    );
    expect(partialConflict).toMatchObject({ ok: false, reason: 'sender_ignored' });
    expect(noteOwnerSpoke).not.toHaveBeenCalled();
  });

  it('rejects non-user senderType even when isSelf is true or target openId matches', () => {
    for (const sender of [
      { openId: 'ou_owner', userId: 'owner-user', name: 'Owner', senderType: 'app', isSelf: true },
      { name: 'Owner', senderType: 'bot', isSelf: true },
    ]) {
      const noteOwnerSpoke = vi.fn();
      const setPaused = vi.fn();
      const result = makeAdmit(
        makeMessage({ eventId: `non-user-${sender.senderType}`, sender, text: '/ai-pause' }),
        { pauseCommand: '/ai-pause', triggerPrefixes: [] },
        { noteOwnerSpoke, setPaused },
      );
      expect(result).toMatchObject({ ok: false, reason: 'sender_ignored' });
      expect(noteOwnerSpoke).not.toHaveBeenCalled();
      expect(setPaused).not.toHaveBeenCalled();
    }
  });

  it('rejects forged mention.isSelf when mention stable IDs contradict configured targets', async () => {
    const forgedMention = { openId: 'ou_attacker', userId: 'attacker-user', name: 'Owner', isSelf: true };
    const result = makeAdmit(
      makeMessage({
        eventId: 'forged-mention-gate',
        mentions: [forgedMention],
        text: '@Owner /botmux run',
      }),
      { requireMention: true },
    );
    expect(result).toMatchObject({ ok: false, reason: 'mention_required' });

    // Even when requireMention is false, delivery personalEvidence must not mark targetMentioned=true
    // and must sanitize contradicting sender.isSelf to false.
    const captured: any[] = [];
    const deliver = createPersonalSubstituteInboundDelivery({
      larkAppId: 'cli_target',
      resolveMode: () => makeMode({ requireMention: false }),
      ownsSession: () => false,
      handleThreadReply: vi.fn(async () => {}),
      handleNewTopic: async (_data, ctx) => {
        captured.push(ctx);
        ctx.ingressAdmission!.admitted = true;
      },
      admissionDeps: {
        dedup: new PersonalSubstituteMessageDedupLedger(),
        now: () => NOW,
        isKnownOwnerEcho: () => false,
        isPaused: () => false,
        ownerSpokeAt: () => undefined,
      },
    });
    await deliver(makeMessage({
      eventId: 'forged-mention-delivery',
      sender: { openId: 'ou_attacker', name: 'Owner', senderType: 'user', isSelf: true },
      mentions: [forgedMention],
      text: '@Owner /botmux check',
    }));
    expect(captured).toHaveLength(1);
    expect(captured[0]!.substituteTrigger.sessionLane).toBe('read-only');
    expect(captured[0]!.substituteTrigger.personalEvidence.targetMentioned).toBe(false);
    expect(captured[0]!.substituteTrigger.personalEvidence.sender.isSelf).toBe(false);
  });

  it('fails closed in delivery when bridge context.self contradicts configured targets without poisoning dedup', async () => {
    const dedup = new PersonalSubstituteMessageDedupLedger();
    const handleNewTopic = vi.fn(async (_data: any, ctx: any) => {
      ctx.ingressAdmission!.admitted = true;
    });
    const noteOwnerSpoke = vi.fn();
    const setPaused = vi.fn();
    const deliver = createPersonalSubstituteInboundDelivery({
      larkAppId: 'cli_target',
      resolveMode: () => makeMode({ pauseCommand: '/ai-pause' }),
      ownsSession: () => false,
      handleThreadReply: vi.fn(async () => {}),
      handleNewTopic,
      admissionDeps: {
        dedup,
        now: () => NOW,
        isKnownOwnerEcho: () => false,
        isPaused: () => false,
        ownerSpokeAt: () => undefined,
        noteOwnerSpoke,
        setPaused,
      },
    });

    const msg = makeMessage({ eventId: 'wrong-bridge-self', providerMessageId: '88001', openMessageId: 'om_88001' });
    await deliver(msg, { pluginId: 'bridge', self: { userId: 'different-user', openId: 'ou_different' } });
    expect(handleNewTopic).not.toHaveBeenCalled();
    expect(noteOwnerSpoke).not.toHaveBeenCalled();
    expect(setPaused).not.toHaveBeenCalled();

    // Because the rejected wrong-account delivery did not poison dedup, a genuine
    // delivery for the configured account with the same message still succeeds.
    await deliver(msg, { pluginId: 'bridge', self: { userId: 'owner-user' } });
    expect(handleNewTopic).toHaveBeenCalledTimes(1);
  });
});

describe('owner presence across aliases, scope guards, and pause/resume normalization', () => {
  let stateDir: string;
  beforeEach(() => {
    stateDir = mkdtempSync(join(tmpdir(), 'botmux-ps-inbound-hardening-'));
    vi.stubEnv('SESSION_DATA_DIR', stateDir);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(stateDir, { recursive: true, force: true });
  });

  it('uses the latest ownerSpokeAt across all chat aliases instead of the first non-undefined alias', () => {
    // Earlier alias (openChatId) holds an expired timestamp (20 min ago);
    // later alias (providerChatId) holds a fresh timestamp (1 min ago).
    notePersonalSubstituteOwnerSpoke('cli_target', 'oc_group', NOW - 20 * 60_000, NOW);
    notePersonalSubstituteOwnerSpoke('cli_target', '70001', NOW - 60_000, NOW);

    const result = admitPersonalSubstituteInboundMessage({
      larkAppId: 'cli_target',
      message: makeMessage({
        eventId: 'alias-presence-skew',
        text: '@Owner hi',
      }),
      mode: makeMode({
        triggerPrefixes: [],
        ownerPresencePauseMinutes: 10,
      }),
      deps: {
        dedup: new PersonalSubstituteMessageDedupLedger(),
        now: () => NOW,
        isKnownOwnerEcho: () => false,
        isPaused: () => false,
      },
    });
    expect(result).toMatchObject({ ok: false, reason: 'owner_presence_pause' });
  });

  it('prevents owner presence writes and pause/resume mutations when mode is disabled or chat/scene is out of scope', () => {
    const ownerMsg = (eventId: string) => makeMessage({
      eventId,
      sender: { openId: 'ou_owner', userId: 'owner-user', name: 'Owner', senderType: 'user', isSelf: true },
      text: '/ai-pause',
    });

    const cases: Array<{ label: string; modePatch: Partial<PersonalSubstituteGlobalConfig>; expectedReason: string }> = [
      { label: 'disabled mode', modePatch: { enabled: false }, expectedReason: 'disabled' },
      { label: 'disabled group scene', modePatch: { enableGroup: false }, expectedReason: 'scene_disabled' },
      { label: 'blocklisted chat', modePatch: { chatScope: 'blocklist', excludedChats: ['oc_group'] }, expectedReason: 'chat_blocked' },
      { label: 'non-allowlisted chat', modePatch: { chatScope: 'allowlist', chats: ['oc_other'] }, expectedReason: 'chat_not_allowed' },
    ];

    for (const testCase of cases) {
      const dedup = new PersonalSubstituteMessageDedupLedger();
      const noteOwnerSpoke = vi.fn();
      const setPaused = vi.fn();
      const mode = testCase.modePatch.enabled === false
        ? { ...makeMode({ pauseCommand: '/ai-pause' }), personalSubstitute: { ...makeMode({ pauseCommand: '/ai-pause' }).personalSubstitute, enabled: false } }
        : makeMode({ pauseCommand: '/ai-pause', ...testCase.modePatch });
      const msg = ownerMsg(`scope-${testCase.label}`);
      const result = admitPersonalSubstituteInboundMessage({
        larkAppId: 'cli_target',
        message: msg,
        mode,
        deps: {
          dedup,
          now: () => NOW,
          isKnownOwnerEcho: () => false,
          isPaused: () => false,
          ownerSpokeAt: () => undefined,
          noteOwnerSpoke,
          setPaused,
        },
      });
      expect(result, testCase.label).toMatchObject({ ok: false, reason: testCase.expectedReason });
      expect(noteOwnerSpoke, testCase.label).not.toHaveBeenCalled();
      expect(setPaused, testCase.label).not.toHaveBeenCalled();

      // Out-of-scope rejection must settle as ignored so ordinary Bot WS can still route.
      const wsClaim = dedup.claimOrdinaryWithLease({
        larkAppId: 'cli_target',
        source: 'bot-ws',
        chatId: 'oc_group',
        senderId: 'ou_owner',
        text: '/ai-pause',
        createdAtMs: NOW,
        eventId: msg.eventId,
        messageIds: [msg.openMessageId, msg.providerMessageId],
      }, NOW);
      expect(wsClaim.claimed, testCase.label).toBe(true);
    }
  });

  it('normalizes mixed-case and whitespace-padded pauseCommand and resumeCommand tokens', () => {
    const setPaused = vi.fn();
    const ownerSender = { openId: 'ou_owner', userId: 'owner-user', name: 'Owner', senderType: 'user', isSelf: true };
    const cfg = { pauseCommand: '  /AI-Pause  ', resumeCommand: ' /AI-Resume ' };

    const paused = makeAdmit(
      makeMessage({ eventId: 'mixed-pause', sender: ownerSender, text: '@Owner   /ai-pause  ' }),
      cfg,
      { setPaused },
    );
    expect(paused).toMatchObject({ ok: false, reason: 'paused' });
    expect(setPaused).toHaveBeenLastCalledWith(['oc_group', '70001'], true);

    const resumed = makeAdmit(
      makeMessage({ eventId: 'mixed-resume', sender: ownerSender, text: '@Owner /AI-RESUME' }),
      cfg,
      { setPaused, isPaused: () => true },
    );
    expect(resumed).toMatchObject({ ok: false, reason: 'resumed' });
    expect(setPaused).toHaveBeenLastCalledWith(['oc_group', '70001'], false);

    // Whitespace-only command config must never match empty prompt text.
    const blankSetPaused = vi.fn();
    const blankCmd = makeAdmit(
      makeMessage({ eventId: 'blank-pause-cmd', sender: ownerSender, text: '@Owner   ' }),
      { pauseCommand: '   ' },
      { setPaused: blankSetPaused },
    );
    expect(blankCmd.ok === false && blankCmd.reason).not.toBe('paused');
    expect(blankSetPaused).not.toHaveBeenCalled();
  });
});

describe('empty/whitespace ID isolation and fail-closed validation', () => {
  it('falls back past empty/whitespace openChatId and openMessageId to isolate chats and anchors', async () => {
    const captured: any[] = [];
    const deliver = createPersonalSubstituteInboundDelivery({
      larkAppId: 'cli_target',
      resolveMode: () => makeMode(),
      ownsSession: () => false,
      handleThreadReply: vi.fn(async () => {}),
      handleNewTopic: async (_data, ctx) => {
        captured.push(ctx);
        ctx.ingressAdmission!.admitted = true;
      },
      admissionDeps: {
        dedup: new PersonalSubstituteMessageDedupLedger(),
        now: () => NOW,
        isKnownOwnerEcho: () => false,
        isPaused: () => false,
        ownerSpokeAt: () => undefined,
      },
    });

    await deliver(makeMessage({
      eventId: 'empty-open-1',
      openChatId: '',
      providerChatId: '70011',
      chatId: '',
      openMessageId: '   ',
      providerMessageId: '90011',
    }));
    await deliver(makeMessage({
      eventId: 'empty-open-2',
      openChatId: '   ',
      providerChatId: '70022',
      chatId: '   ',
      openMessageId: '',
      providerMessageId: '90022',
    }));

    expect(captured).toHaveLength(2);
    expect(captured[0]!.chatId).toBe('70011');
    expect(captured[0]!.messageId).toBe('90011');
    expect(captured[0]!.anchor).toBe('70011');
    expect(captured[1]!.chatId).toBe('70022');
    expect(captured[1]!.messageId).toBe('90022');
    expect(captured[1]!.anchor).toBe('70022');
    expect(captured[0]!.runtimeRoutingAnchor).not.toBe(captured[1]!.runtimeRoutingAnchor);
    expect(captured[0]!.substituteTrigger.personalEvidence.bridge.openChatId).toBeUndefined();
    expect(captured[0]!.substituteTrigger.personalEvidence.bridge.openMessageId).toBeUndefined();
  });

  it('rejects messages with all-blank chatId or messageId as invalid_identity before dedup', () => {
    const dedup = new PersonalSubstituteMessageDedupLedger();
    const missingChat = makeAdmit(
      makeMessage({ eventId: 'blank-chat', openChatId: '  ', providerChatId: '', chatId: ' ' }),
      {},
      { dedup },
    );
    expect(missingChat).toEqual({ ok: false, reason: 'invalid_identity' });

    const missingMsg = makeAdmit(
      makeMessage({ eventId: 'blank-msg', openMessageId: '', providerMessageId: '   ' }),
      {},
      { dedup },
    );
    expect(missingMsg).toEqual({ ok: false, reason: 'invalid_identity' });

    // Neither invalid message wrote to dedup, so the same eventId with valid IDs is still accepted.
    const valid = makeAdmit(
      makeMessage({ eventId: 'blank-chat', openChatId: 'oc_group', openMessageId: 'om_valid' }),
      {},
      { dedup },
    );
    expect(valid.ok).toBe(true);
  });

  it('omits blank IDs and sanitizes non-finite createdAtMs in personalSubstituteInboundLarkEvent', () => {
    const event = personalSubstituteInboundLarkEvent(makeMessage({
      eventId: '   ',
      openChatId: '',
      providerChatId: '70099',
      openMessageId: '  ',
      providerMessageId: '80099',
      rootMessageId: '  ',
      parentMessageId: '',
      threadId: ' ',
      createdAtMs: Number.NaN,
      sender: { openId: ' ', userId: 'u_valid', unionId: '', name: '  ', senderType: 'user', isSelf: false },
      mentions: [{ key: ' ', name: 'Owner', openId: '', userId: 'owner-user', unionId: '  ', isSelf: true }],
    }));

    expect(event.header.event_id).toBeUndefined();
    expect(event.message.chat_id).toBe('70099');
    expect(event.message.message_id).toBe('80099');
    expect(event.message.create_time).toBe('0');
    expect(event.message.root_id).toBeUndefined();
    expect(event.message.parent_id).toBeUndefined();
    expect(event.message.thread_id).toBeUndefined();
    expect(event.sender.sender_id).toEqual({ user_id: 'u_valid' });
    expect(event.sender.sender_name).toBeUndefined();
    expect(event.message.mentions[0]).toEqual({ name: 'Owner', id: { user_id: 'owner-user' } });
  });
});

describe('PersonalSubstituteMessageDedupLedger isolation & consistency', () => {
  it('isolates messageIds and eventIds across different larkAppIds on a shared ledger', () => {
    const ledger = new PersonalSubstituteMessageDedupLedger();
    expect(ledger.claim({
      larkAppId: 'cli_app_a',
      source: 'user-bridge',
      chatId: 'oc_group',
      senderId: 'ou_user',
      text: '/botmux ping',
      createdAtMs: NOW,
      eventId: 'shared-evt',
      messageIds: ['om_shared'],
    }, NOW)).toBe(true);

    expect(ledger.claim({
      larkAppId: 'cli_app_b',
      source: 'user-bridge',
      chatId: 'oc_group',
      senderId: 'ou_user',
      text: '/botmux ping',
      createdAtMs: NOW,
      eventId: 'shared-evt',
      messageIds: ['om_shared'],
    }, NOW)).toBe(true);
  });

  it('deduplicates repeated same-text messages within 60s across both transports', () => {
    const ledger = new PersonalSubstituteMessageDedupLedger();
    const base = {
      larkAppId: 'cli_target',
      chatId: 'oc_group',
      senderId: 'ou_colleague',
      text: '/botmux status',
    };

    // First message: bridge claims, WS copy collapses via fallback.
    expect(ledger.claim({
      ...base,
      source: 'user-bridge',
      createdAtMs: NOW,
      eventId: 'evt-first',
      messageIds: ['prov-1'],
    }, NOW)).toBe(true);
    expect(ledger.claim({
      ...base,
      source: 'bot-ws',
      createdAtMs: NOW,
      messageIds: ['om-1'],
    }, NOW)).toBe(false);

    // Second deliberate message 10s later (same 60s bucket): bridge claims, WS copy must ALSO collapse.
    const t2 = NOW + 10_000;
    expect(ledger.claim({
      ...base,
      source: 'user-bridge',
      createdAtMs: t2,
      eventId: 'evt-second',
      messageIds: ['prov-2'],
    }, t2)).toBe(true);
    expect(ledger.claim({
      ...base,
      source: 'bot-ws',
      createdAtMs: t2,
      messageIds: ['om-2'],
    }, t2)).toBe(false);
  });

  it('binds sibling alias IDs when an existing ID/event entry hits, and releases them with the owning lease', () => {
    const ledger = new PersonalSubstituteMessageDedupLedger();
    const lease = ledger.claimWithLease({
      larkAppId: 'cli_target',
      source: 'user-bridge',
      chatId: 'oc_group',
      senderId: 'ou_colleague',
      text: '/botmux hello',
      createdAtMs: NOW,
      eventId: 'evt-sibling',
      messageIds: ['prov-sibling'],
    }, NOW);
    expect(lease.claimed).toBe(true);

    // Second transport hits via eventId and carries an additional alias om-sibling.
    const dup = ledger.claimWithLease({
      larkAppId: 'cli_target',
      source: 'bot-ws',
      chatId: 'oc_group',
      senderId: 'ou_colleague',
      text: '/botmux hello',
      createdAtMs: NOW,
      eventId: 'evt-sibling',
      messageIds: ['om-sibling'],
    }, NOW);
    expect(dup.claimed).toBe(false);
    expect(dup.duplicatePending).toBe(true);

    // A later retry carrying ONLY om-sibling (different source, no eventId) is still blocked.
    const retryBySibling = ledger.claimWithLease({
      larkAppId: 'cli_target',
      source: 'bot-ws',
      chatId: 'oc_group',
      senderId: 'ou_colleague',
      text: '/botmux different-text',
      createdAtMs: NOW,
      messageIds: ['om-sibling'],
    }, NOW);
    expect(retryBySibling.claimed).toBe(false);
    expect(retryBySibling.duplicatePending).toBe(true);

    // Releasing the original lease also releases the bound sibling alias.
    lease.release();
    expect(ledger.claim({
      larkAppId: 'cli_target',
      source: 'bot-ws',
      chatId: 'oc_group',
      senderId: 'ou_colleague',
      text: '/botmux hello',
      createdAtMs: NOW,
      messageIds: ['om-sibling'],
    }, NOW)).toBe(true);
  });

  it('handles invalid maxEntries and non-finite createdAtMs without collapsing buckets across time', () => {
    for (const invalidMax of [0, -10, Number.NaN, Number.POSITIVE_INFINITY]) {
      const ledger = new PersonalSubstituteMessageDedupLedger(invalidMax);
      expect(ledger.claim({
        larkAppId: 'cli_target',
        source: 'user-bridge',
        chatId: 'oc_group',
        senderId: 'ou_user',
        text: '/botmux test',
        createdAtMs: NOW,
        messageIds: ['om_1'],
      }, NOW)).toBe(true);
      expect(ledger.claim({
        larkAppId: 'cli_target',
        source: 'user-bridge',
        chatId: 'oc_group',
        senderId: 'ou_user',
        text: '/botmux test',
        createdAtMs: NOW,
        messageIds: ['om_1'],
      }, NOW)).toBe(false);
    }

    // Non-finite createdAtMs falls back to `now`, so events 2 minutes apart fall into different buckets.
    const ledger = new PersonalSubstituteMessageDedupLedger();
    expect(ledger.claim({
      larkAppId: 'cli_target',
      source: 'user-bridge',
      chatId: 'oc_group',
      senderId: 'ou_user',
      text: '/botmux ping',
      createdAtMs: Number.NaN,
      messageIds: ['om_nan_1'],
    }, NOW)).toBe(true);
    expect(ledger.claim({
      larkAppId: 'cli_target',
      source: 'bot-ws',
      chatId: 'oc_group',
      senderId: 'ou_user',
      text: '/botmux ping',
      createdAtMs: Number.NaN,
      messageIds: ['om_nan_2'],
    }, NOW + 120_000)).toBe(true);
  });
});

describe('PersonalSubstituteInboundPoller state machine hardening', () => {
  it('switches epoch and drops pendingBatch when personal.targets changes mid-batch', async () => {
    let personal: PersonalSubstituteGlobalConfig = {
      enabled: true,
      targetBotAppId: 'cli_target',
      targets: [{ openId: 'ou_owner_a', userId: 'owner-a' }],
    };
    let releaseFirst!: () => void;
    const firstBlocked = new Promise<void>(resolve => { releaseFirst = resolve; });
    const pollCalls: string[] = [];
    const delivered: string[] = [];

    const gateway = {
      probeStatus: vi.fn(async () => ({
        platform: 'lark',
        available: true,
        bridges: [{ pluginId: 'generic', ready: true, authenticated: true, capabilities: ['status', 'send', 'inbound'] }],
      })),
      pollInbound: vi.fn(async (_platform: string, request: any, opts: any) => {
        pollCalls.push(request.since);
        if (pollCalls.length === 1) {
          return {
            ok: true,
            status: 200,
            pluginId: 'generic',
            result: {
              ok: true,
              platform: 'lark',
              cursor: 'owner-a-cursor',
              self: { userId: 'owner-a' },
              messages: [
                makeMessage({ eventId: 'a-1', providerMessageId: '91001', text: '/botmux a1' }),
                makeMessage({ eventId: 'a-2', providerMessageId: '91002', text: '/botmux a2' }),
              ],
            },
          };
        }
        return new Promise<any>(resolve => opts.signal.addEventListener('abort', () => {
          resolve({ ok: false, status: 504, code: 'plugin_im_user_bridge_timeout', message: 'aborted' });
        }, { once: true }));
      }),
    } as unknown as ImUserBridgeGateway;

    const poller = new PersonalSubstituteInboundPoller({
      larkAppId: 'cli_target',
      readConfig: () => personal,
      enabledPluginIds: () => ['generic'],
      gateway,
      deliver: async msg => {
        delivered.push(msg.eventId);
        if (msg.eventId === 'a-1') await firstBlocked;
      },
      reconcileIntervalMs: 60_000,
    });

    poller.start();
    await vi.waitFor(() => { expect(delivered).toEqual(['a-1']); });
    // Hot-switch configured owner target while batch is in flight.
    personal = {
      enabled: true,
      targetBotAppId: 'cli_target',
      targets: [{ openId: 'ou_owner_b', userId: 'owner-b' }],
    };
    poller.reconcile();
    releaseFirst();

    await vi.waitFor(() => { expect(pollCalls).toHaveLength(2); });
    expect(pollCalls).toEqual(['now', 'now']);
    expect(delivered).toEqual(['a-1']);
    await poller.stop();
  });

  it('expires pendingBatch when system clock rolls backwards', async () => {
    let nowMs = NOW;
    let plugins = ['generic'];
    let releaseFirst!: () => void;
    const firstBlocked = new Promise<void>(resolve => { releaseFirst = resolve; });
    const pollCalls: string[] = [];
    const delivered: string[] = [];

    const gateway = {
      probeStatus: vi.fn(async () => ({
        platform: 'lark',
        available: true,
        bridges: [{ pluginId: 'generic', ready: true, authenticated: true, capabilities: ['status', 'send', 'inbound'] }],
      })),
      pollInbound: vi.fn(async (_platform: string, request: any, opts: any) => {
        pollCalls.push(request.since);
        if (pollCalls.length === 1) {
          return {
            ok: true,
            status: 200,
            pluginId: 'generic',
            result: {
              ok: true,
              platform: 'lark',
              cursor: 'rollback-cursor',
              self: { userId: 'owner-user' },
              messages: [
                makeMessage({ eventId: 'rb-1', providerMessageId: '92001' }),
                makeMessage({ eventId: 'rb-2', providerMessageId: '92002' }),
              ],
            },
          };
        }
        return new Promise<any>(resolve => opts.signal.addEventListener('abort', () => {
          resolve({ ok: false, status: 504, code: 'plugin_im_user_bridge_timeout', message: 'aborted' });
        }, { once: true }));
      }),
    } as unknown as ImUserBridgeGateway;

    const poller = new PersonalSubstituteInboundPoller({
      larkAppId: 'cli_target',
      readConfig: () => ({ enabled: true, targetBotAppId: 'cli_target', targets: LEGACY.targets }),
      enabledPluginIds: () => plugins,
      gateway,
      deliver: async msg => {
        delivered.push(msg.eventId);
        if (msg.eventId === 'rb-1') await firstBlocked;
      },
      now: () => nowMs,
      reconcileIntervalMs: 60_000,
    });

    poller.start();
    await vi.waitFor(() => { expect(delivered).toEqual(['rb-1']); });
    // Roll clock backwards and trigger epoch switch.
    nowMs = NOW - 5_000;
    plugins = ['generic', 'other'];
    poller.reconcile();
    releaseFirst();

    await vi.waitFor(() => { expect(pollCalls).toHaveLength(2); });
    expect(pollCalls).toEqual(['now', 'now']);
    expect(delivered).toEqual(['rb-1']);
    await poller.stop();
  });

  it('rejects empty or whitespace cursor responses without advancing cursor or delivering malformed batch', async () => {
    const pollCalls: string[] = [];
    const delivered: string[] = [];
    let pollCount = 0;

    const gateway = {
      probeStatus: vi.fn(async () => ({
        platform: 'lark',
        available: true,
        bridges: [{ pluginId: 'generic', ready: true, authenticated: true, capabilities: ['status', 'send', 'inbound'] }],
      })),
      pollInbound: vi.fn(async (_platform: string, request: any, opts: any) => {
        pollCount += 1;
        pollCalls.push(request.since);
        if (pollCount === 1) {
          return {
            ok: true,
            status: 200,
            pluginId: 'generic',
            result: { ok: true, platform: 'lark', cursor: 'cursor-valid-1', self: { userId: 'owner-user' }, messages: [] },
          };
        }
        if (pollCount === 2) {
          return {
            ok: true,
            status: 200,
            pluginId: 'generic',
            result: {
              ok: true,
              platform: 'lark',
              cursor: '   ',
              self: { userId: 'owner-user' },
              messages: [makeMessage({ eventId: 'malformed-cursor-msg', providerMessageId: '93001' })],
            },
          };
        }
        return new Promise<any>(resolve => opts.signal.addEventListener('abort', () => {
          resolve({ ok: false, status: 504, code: 'plugin_im_user_bridge_timeout', message: 'aborted' });
        }, { once: true }));
      }),
    } as unknown as ImUserBridgeGateway;

    const poller = new PersonalSubstituteInboundPoller({
      larkAppId: 'cli_target',
      readConfig: () => ({ enabled: true, targetBotAppId: 'cli_target', targets: LEGACY.targets }),
      enabledPluginIds: () => ['generic'],
      gateway,
      deliver: async msg => { delivered.push(msg.eventId); },
      reconcileIntervalMs: 60_000,
      sleep: async () => true,
    });

    poller.start();
    await vi.waitFor(() => { expect(pollCalls).toHaveLength(3); });
    expect(pollCalls).toEqual(['now', 'cursor-valid-1', 'cursor-valid-1']);
    expect(delivered).toEqual([]);
    await poller.stop();
  });

  it('restarts cleanly when start() is called while stop() is draining an in-flight delivery', async () => {
    let releaseFirst!: () => void;
    const firstBlocked = new Promise<void>(resolve => { releaseFirst = resolve; });
    let pollCount = 0;
    const delivered: string[] = [];

    const gateway = {
      probeStatus: vi.fn(async () => ({
        platform: 'lark',
        available: true,
        bridges: [{ pluginId: 'generic', ready: true, authenticated: true, capabilities: ['status', 'send', 'inbound'] }],
      })),
      pollInbound: vi.fn(async (_platform: string, _request: any, opts: any) => {
        pollCount += 1;
        if (pollCount === 1) {
          return {
            ok: true,
            status: 200,
            pluginId: 'generic',
            result: {
              ok: true,
              platform: 'lark',
              cursor: 'c1',
              self: { userId: 'owner-user' },
              messages: [makeMessage({ eventId: 'run-1-msg', providerMessageId: '94001' })],
            },
          };
        }
        if (pollCount === 2) {
          return {
            ok: true,
            status: 200,
            pluginId: 'generic',
            result: {
              ok: true,
              platform: 'lark',
              cursor: 'c2',
              self: { userId: 'owner-user' },
              messages: [makeMessage({ eventId: 'run-2-msg', providerMessageId: '94002' })],
            },
          };
        }
        return new Promise<any>(resolve => opts.signal.addEventListener('abort', () => {
          resolve({ ok: false, status: 504, code: 'plugin_im_user_bridge_timeout', message: 'aborted' });
        }, { once: true }));
      }),
    } as unknown as ImUserBridgeGateway;

    const poller = new PersonalSubstituteInboundPoller({
      larkAppId: 'cli_target',
      readConfig: () => ({ enabled: true, targetBotAppId: 'cli_target', targets: LEGACY.targets }),
      enabledPluginIds: () => ['generic'],
      gateway,
      deliver: async msg => {
        delivered.push(msg.eventId);
        if (msg.eventId === 'run-1-msg') await firstBlocked;
      },
      reconcileIntervalMs: 60_000,
    });

    poller.start();
    await vi.waitFor(() => { expect(delivered).toEqual(['run-1-msg']); });

    // Start draining stop(), then immediately request start() before the first run exits.
    const stopPromise = poller.stop();
    poller.start();
    releaseFirst();
    await stopPromise;

    await vi.waitFor(() => { expect(delivered).toEqual(['run-1-msg', 'run-2-msg']); });
    await poller.stop();
  });

  it('clamps invalid waitSec and blocks TOCTOU pollInbound when plugin is disabled during probeStatus', async () => {
    let enabled = ['generic'];
    const observedWaitSecs: number[] = [];
    let probeCount = 0;

    const gateway = {
      probeStatus: vi.fn(async () => {
        probeCount += 1;
        if (probeCount === 1) {
          // Disable the plugin while probeStatus is in flight!
          enabled = [];
        }
        return {
          platform: 'lark',
          available: true,
          bridges: [{ pluginId: 'generic', ready: true, authenticated: true, capabilities: ['status', 'send', 'inbound'] }],
        };
      }),
      pollInbound: vi.fn(async (_platform: string, request: any, opts: any) => {
        observedWaitSecs.push(request.waitSec);
        return new Promise<any>(resolve => opts.signal.addEventListener('abort', () => {
          resolve({ ok: false, status: 504, code: 'plugin_im_user_bridge_timeout', message: 'aborted' });
        }, { once: true }));
      }),
    } as unknown as ImUserBridgeGateway;

    let idleSleeps = 0;
    const poller = new PersonalSubstituteInboundPoller({
      larkAppId: 'cli_target',
      readConfig: () => ({ enabled: true, targetBotAppId: 'cli_target', targets: LEGACY.targets }),
      enabledPluginIds: () => enabled,
      gateway,
      deliver: async () => {},
      waitSec: 0,
      reconcileIntervalMs: 0,
      sleep: async (_ms, signal) => {
        idleSleeps += 1;
        if (idleSleeps === 1) {
          // Re-enable plugin for second iteration to verify waitSec clamping.
          enabled = ['generic'];
          return !signal.aborted;
        }
        return new Promise<boolean>(resolve => {
          if (signal.aborted) { resolve(false); return; }
          signal.addEventListener('abort', () => resolve(false), { once: true });
        });
      },
    });

    poller.start();
    await vi.waitFor(() => { expect(observedWaitSecs).toHaveLength(1); });
    // Probe 1 saw plugin disabled mid-flight (TOCTOU -> no poll);
    // Probe 2 saw empty enabledIds while probeStatus still returned generic (filtered -> no poll);
    // Probe 3 re-enabled generic and polled once with clamped default waitSec=20.
    expect(probeCount).toBe(3);
    expect(observedWaitSecs).toEqual([20]);
    await poller.stop();
  });
});

describe('missing human target dedup settlement and mention stripping bounds', () => {
  it('settles dedup as ignored when delivery finds no human target ID so ordinary Bot WS can supersede', async () => {
    const dedup = new PersonalSubstituteMessageDedupLedger();
    const handleNewTopic = vi.fn(async () => {});
    const appOnlyLegacy = {
      enabled: true,
      targets: [{ appId: 'cli_other_bot', name: 'OtherBot' }],
      replyAsOwner: true,
      readOnlyTools: true,
    };
    const deliver = createPersonalSubstituteInboundDelivery({
      larkAppId: 'cli_target',
      resolveMode: () => makeMode({}, appOnlyLegacy),
      ownsSession: () => false,
      handleThreadReply: vi.fn(async () => {}),
      handleNewTopic,
      admissionDeps: {
        dedup,
        now: () => NOW,
        isKnownOwnerEcho: () => false,
        isPaused: () => false,
        ownerSpokeAt: () => undefined,
      },
    });

    const msg = makeMessage({
      eventId: 'no-human-target',
      openMessageId: 'om_no_human',
      providerMessageId: '95001',
      mentions: [{ name: 'Owner', isSelf: true }],
    });
    await deliver(msg);
    expect(handleNewTopic).not.toHaveBeenCalled();

    const ordinaryWs = dedup.claimOrdinaryWithLease({
      larkAppId: 'cli_target',
      source: 'bot-ws',
      chatId: 'oc_group',
      senderId: 'ou_colleague',
      text: '/botmux hello',
      createdAtMs: NOW,
      eventId: msg.eventId,
      messageIds: [msg.openMessageId, msg.providerMessageId],
    }, NOW);
    expect(ordinaryWs.claimed).toBe(true);
  });

  it('supports full-width bang boundary and bounds repeated leading mention stripping without quadratic stall', () => {
    expect(stripLeadingMentionNames('@Owner！command', [{ name: 'Owner' }])).toBe('！command');
    expect(stripLeadingMentionNames('@Owner!command', [{ name: 'Owner' }])).toBe('!command');
    expect(stripLeadingMentionNames('@Owner2 /botmux hi', [{ name: 'Owner' }])).toBe('@Owner2 /botmux hi');

    // Cap at Math.max(mentions.length * 2, 64): 1 mention -> max 64 strips.
    const repeated = '@a '.repeat(100) + '/botmux ok';
    const stripped = stripLeadingMentionNames(repeated, [{ name: 'a' }]);
    expect(stripped).toBe('@a '.repeat(36) + '/botmux ok');

    // Large payload with many mentions completes well within interactive budget.
    const manyMentions = Array.from({ length: 50 }, (_, index) => ({ name: `user_${index}` }));
    const floodText = '@user_0 '.repeat(5_000) + 'X'.repeat(70_000);
    const startMs = Date.now();
    const result = stripLeadingMentionNames(floodText, manyMentions);
    const elapsedMs = Date.now() - startMs;
    expect(result.startsWith('@user_0 ')).toBe(true);
    expect(result.endsWith('X'.repeat(100))).toBe(true);
    expect(elapsedMs).toBeLessThan(200);
  });
});

describe('native group owner presence retry', () => {
  it('reuses the original previous presence when the same message is admitted again', () => {
    const chatId = 'oc_presence_retry_durable';
    const messageId = 'om_presence_retry_durable';
    const message = makeMessage({
      eventId: 'evt_presence_retry_durable',
      providerMessageId: messageId,
      openMessageId: messageId,
      chatId,
      providerChatId: chatId,
      openChatId: chatId,
      createdAtMs: NOW,
      sender: { openId: 'ou_owner', userId: 'owner-user', senderType: 'user', isSelf: true },
      mentions: [{ openId: 'ou_owner', name: 'Owner', isSelf: true }],
      text: '@Owner /botmux hello',
    });
    const mode = makeMode({
      ownerPresencePauseMinutes: 30,
      explicitPrefixBypassesPresencePause: false,
    });
    let currentNow = NOW;
    const deps = {
      dedup: new PersonalSubstituteMessageDedupLedger(),
      now: () => currentNow,
      isKnownOwnerEcho: () => false,
      isPaused: () => false,
    };
    const first = admitPersonalSubstituteInboundMessage({
      larkAppId: 'cli_target', message, mode, nativeGroup: true, deps,
    });
    expect(first.ok).toBe(true);
    if (!first.ok) throw new Error('first admission should pass');
    expect(first.selfPresence).toEqual({ at: NOW, previous: undefined });
    first.releaseClaim();

    const retry = admitPersonalSubstituteInboundMessage({
      larkAppId: 'cli_target',
      message,
      mode,
      nativeGroup: true,
      deps: { ...deps, dedup: new PersonalSubstituteMessageDedupLedger() },
    });
    expect(retry.ok).toBe(true);
    expect(retry.selfPresence).toEqual({ at: NOW, previous: undefined });

    // A newer owner observation must not be folded into the current message.
    notePersonalSubstituteOwnerSpoke('cli_target', chatId, NOW + 60_000, NOW + 60_000);
    currentNow = NOW + 120_000;
    const newer = admitPersonalSubstituteInboundMessage({
      larkAppId: 'cli_target',
      message,
      mode,
      nativeGroup: true,
      deps: { ...deps, dedup: new PersonalSubstituteMessageDedupLedger() },
    });
    expect(newer.ok).toBe(false);
    if (newer.ok) throw new Error('newer presence should pause');
    expect(newer.reason).toBe('owner_presence_pause');

    const stored = getPersonalSubstituteOwnerPresenceObservation('cli_target', [chatId], messageId);
    expect(stored).toEqual({ at: NOW });
    recordPersonalSubstituteOwnerPresenceObservation(
      'cli_target', [chatId], messageId, NOW + 1, NOW, NOW,
    );
    expect(getPersonalSubstituteOwnerPresenceObservation('cli_target', [chatId], messageId))
      .toEqual({ at: NOW });
  });
});
