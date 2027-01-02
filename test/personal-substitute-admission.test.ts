import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import ts from 'typescript';
import {
  composeEffectiveSubstituteMode,
  evaluatePersonalSubstituteGate,
  isPersonalSubstituteNativeOwnerColleagueDm,
  isPersonalSubstituteOwnerSender,
  personalSubstituteOwnerIdentityConflict,
  personalSubstituteOwnerIdentityMatchesAnyTarget,
  personalSubstituteTargetIsCurrent,
  personalSubstituteTrustAdmission,
  resolveNativePersonalSubstituteSenderOpenId,
  type EffectiveSubstituteMode,
} from '../src/core/personal-substitute-runtime.js';
import { validatePersonalSubstituteCurrentAdmission, validatePersonalSubstituteTrustLane } from '../src/core/personal-substitute-current-admission.js';
import type { SubstituteTrigger } from '../src/types.js';
import { planPersonalReplyForAdmission, samePersonalTarget } from '../src/core/personal-substitute-reply-plan.js';
import { sendSubstituteOwnerFinal } from '../src/core/substitute-owner-reply.js';
import {
  personalSubstituteNativeGroupActive,
  personalSubstituteNativeP2pActive,
  personalSubstituteNativeP2pOwner,
  personalSubstituteNativeP2pOwnerTransport,
  resolvePersonalSubstituteReactionConfig,
  type PersonalSubstituteGlobalConfig,
} from '../src/core/personal-substitute-config.js';
import {
  legacyPersonalSubstituteOwnerOnlyForScene,
  personalSubstituteSessionLaneForTurn,
} from '../src/core/personal-substitute-session-lane.js';
import { personalSubstituteInboundRoute } from '../src/core/personal-substitute-inbound-source.js';
import { isNativeTopicId } from '../src/core/native-topic-id.js';
import {
  createPersonalSubstituteInboundDelivery,
  PersonalSubstituteMessageDedupLedger,
} from '../src/core/personal-substitute-inbound.js';
import { freezePersonalSubstituteOwnerDmCardContext } from '../src/core/personal-substitute-owner-dm-card.js';
import { PersonalSubstituteNativeGroupPoller } from '../src/core/personal-substitute-native-group-poller.js';
import { PersonalSubstituteNativeP2pStore } from '../src/services/personal-substitute-native-p2p-store.js';
import { GROUP_MSG_GET_AS_USER_OAUTH_SCOPES } from '../src/utils/lark-scope-catalog.js';

const NOW = Date.parse('2026-12-20T08:00:00.000Z');

// 源码函数执行探针：准入决策已抽到独立模块；AST 只用于提取并执行真实入口，
// 断言的是准入结果和 trigger 变异，不是实现文本。
let compiledAdmission: string | undefined;
function admissionSource(): string {
  if (compiledAdmission) return compiledAdmission;
  const sourceText = readFileSync(join(process.cwd(), 'src/daemon.ts'), 'utf8');
  const source = ts.createSourceFile('daemon.ts', sourceText, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const declaration = source.statements.find(statement => ts.isFunctionDeclaration(statement)
    && statement.name?.text === 'prepareSubstituteModeAdmission') as ts.FunctionDeclaration | undefined;
  if (!declaration) throw new Error('prepareSubstituteModeAdmission not found');
  compiledAdmission = ts.transpileModule(declaration.getText(source), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ES2022 },
  }).outputText;
  return compiledAdmission;
}

function mode(personal: boolean, patch: Partial<PersonalSubstituteGlobalConfig> = {}): EffectiveSubstituteMode | undefined {
  const bot = patch.effectiveGuestToolPolicy
    ? { larkAppId: 'cli_a', guestToolPolicy: patch.effectiveGuestToolPolicy }
    : undefined;
  return composeEffectiveSubstituteMode('cli_a', {
    enabled: true,
    targets: [{ openId: 'ou_owner_a' }],
    replyAsOwner: true,
    readOnlyTools: false,
  }, personal ? {
    enabled: true,
    targetBotAppId: 'cli_a',
    targets: [{ openId: 'ou_owner_a' }],
    requireMention: true,
    groupRequirePrefix: true,
    readOnlyTools: false,
    ...patch,
  } : undefined, bot);
}

async function admit(
  trigger: SubstituteTrigger,
  current: EffectiveSubstituteMode | undefined | (() => EffectiveSubstituteMode | undefined),
  options: {
    chatId?: string;
    personalBridgeInbound?: true;
    trust?: () => Promise<import('../src/core/substitute-mode-policy.js').SubstituteReadOnlyTurnPolicy>;
  } = {},
) {
  const gate = vi.fn(evaluatePersonalSubstituteGate);
  const scope: Record<string, unknown> = {
    validatePersonalSubstituteCurrentAdmission: (args: any) => validatePersonalSubstituteCurrentAdmission({ ...args, evaluateGate: gate }),
    validatePersonalSubstituteTrustLane,
    resolveEffectiveSubstituteMode: () => typeof current === 'function' ? current() : current,
    resolvePersonalSubstituteReactionConfig, planPersonalReplyForAdmission, samePersonalTarget,
    personalSubstituteTargetIsCurrent,
    personalSubstituteOwnerIdentityConflict,
  personalSubstituteOwnerIdentityMatchesAnyTarget,
    personalSubstituteInboundRoute,
    isNativeTopicId,
    resolveNativePersonalSubstituteSenderOpenId,
    personalSubstituteNativeGroupActive,
    personalSubstituteNativeP2pActive,
    personalSubstituteNativeP2pOwner,
    personalSubstituteNativeP2pOwnerTransport,
    isPersonalSubstituteOwnerSender,
    isPersonalSubstituteNativeOwnerColleagueDm,
    evaluatePersonalSubstituteGate: gate,
    isPersonalSubstituteOwnerMessage: () => false,
    isSubstituteEnabledForChat: () => true,
    supportsSubstituteDelivery: () => true,
    resolveSubstituteChatTrust: options.trust ?? (async () => ({ external: false })),
    personalSubstituteTrustAdmission,
    legacyPersonalSubstituteOwnerOnlyForScene,
    personalSubstituteSessionLaneForTurn,
    restrictedLaneUnsupportedReason: () => undefined,
    freezePersonalSubstituteOwnerDmCardContext,
    config: { codexRpcInputDefault: false },
  };
  const proxy = new Proxy(scope, {
    has: () => true,
    get: (target, key) => key in target ? target[key as string] : (globalThis as any)[key],
    set: (target, key, value) => { target[key as string] = value; return true; },
  });
  const prepare = new Function('scope', `with (scope) { ${admissionSource()}; return prepareSubstituteModeAdmission; }`)(proxy) as (
    appId: string, chatId: string, value: SubstituteTrigger, bot: any, personalBridgeInbound?: true,
  ) => Promise<string | undefined>;
  const rejection = await prepare('cli_a', options.chatId ?? 'oc_chat', trigger,
    { cliId: 'claude-code', sandbox: false }, options.personalBridgeInbound);
  return { rejection, trigger, gate };
}

function legacyTrigger(): SubstituteTrigger {
  return { target: { openId: 'ou_owner_a' }, disclosure: 'prefix' };
}

function personalTrigger(
  sender: import('../src/types.js').PersonalSubstituteTurnEvidence['sender'] = { openId: 'ou_sender', senderType: 'user' },
): SubstituteTrigger {
  return {
    target: { openId: 'ou_owner_a' },
    disclosure: 'prefix',
    promptText: 'answer',
    personalSubstitute: true,
    personalEvidence: {
      chatType: 'group',
      targetMentioned: true,
      messageId: 'om_source',
      sender,
      gateText: '/ai answer',
    },
  };
}

function deferredTrust() {
  let resolve!: (value: import('../src/core/substitute-mode-policy.js').SubstituteReadOnlyTurnPolicy) => void;
  const promise = new Promise<import('../src/core/substitute-mode-policy.js').SubstituteReadOnlyTurnPolicy>(res => { resolve = res; });
  const trust = vi.fn(() => promise);
  return { trust, resolve };
}

describe('personal substitute admission source freeze', () => {
  it('rejects a legacy trigger before it can be relabelled as personal', async () => {
    const result = await admit(legacyTrigger(), mode(true));
    expect(result.rejection).toBe('personal_policy_changed');
    expect(result.trigger.personalSubstitute).toBeUndefined();
    expect(result.trigger.ownerPolicy).toBeUndefined();
    expect(result.gate).not.toHaveBeenCalled();
  });

  it('rejects a personal trigger when the current policy returns to legacy', async () => {
    const result = await admit(personalTrigger(), mode(false));
    expect(result.rejection).toBe('personal_policy_changed');
    expect(result.gate).not.toHaveBeenCalled();
  });

  it('revalidates and admits a same-source personal trigger', async () => {
    const result = await admit(personalTrigger(), mode(true));
    expect(result.rejection).toBeUndefined();
    expect(result.gate).toHaveBeenCalledTimes(2);
    expect(result.trigger).toMatchObject({
      replyAsOwner: true,
      personalSubstitute: true,
      ownerPolicy: { personal: true },
    });
  });

  it('keeps a same-source legacy trigger on the legacy admission path', async () => {
    const result = await admit(legacyTrigger(), mode(false));
    expect(result.rejection).toBeUndefined();
    expect(result.trigger.replyAsOwner).toBe(true);
    expect(result.trigger.personalSubstitute).toBeUndefined();
    expect(result.gate).not.toHaveBeenCalled();
  });

  it('rejects a global disable that arrives while trust lookup is waiting', async () => {
    let current = mode(true);
    const deferred = deferredTrust();
    const pending = admit(personalTrigger(), () => current, { trust: deferred.trust });
    await vi.waitFor(() => expect(deferred.trust).toHaveBeenCalledOnce());
    current = mode(false);
    deferred.resolve({ external: false, trust: 'internal' });
    const result = await pending;
    expect(result.rejection).toBe('personal_policy_changed');
    expect(result.trigger.ownerPolicy).toBeUndefined();
  });

  it('admits a deferred trust lookup when the current policy remains unchanged', async () => {
    const deferred = deferredTrust();
    const pending = admit(personalTrigger(), mode(true), { trust: deferred.trust });
    await vi.waitFor(() => expect(deferred.trust).toHaveBeenCalledOnce());
    deferred.resolve({ external: false, trust: 'internal' });
    const result = await pending;
    expect(result.rejection).toBeUndefined();
    expect(result.gate).toHaveBeenCalledTimes(2);
    expect(result.trigger).toMatchObject({ replyAsOwner: true, ownerPolicy: { personal: true } });
  });

  it('exempts only the authenticated internal owner on the Bot WS admission path', async () => {
    for (const readOnlyTools of [true, false]) {
      const owner = await admit(
        personalTrigger({ openId: 'ou_owner_a', senderType: 'user' }),
        mode(true, { readOnlyTools }),
      );
      expect(owner.rejection).toBeUndefined();
      expect(owner.trigger.readOnly).toBeUndefined();

      const colleague = await admit(personalTrigger({ openId: 'ou_colleague', senderType: 'user' }), mode(true, { readOnlyTools }));
      expect(colleague.rejection).toBeUndefined();
      expect(colleague.trigger.readOnly).toEqual({ external: false });
    }

    const unrestrictedGroup = await admit(
      personalTrigger({ openId: 'ou_colleague', senderType: 'user' }),
      mode(true, { readOnlyTools: false, enableDm: false }),
    );
    expect(unrestrictedGroup.rejection).toBeUndefined();
    expect(unrestrictedGroup.trigger.readOnly).toBeUndefined();
  });

  it('forces the ownerBang command onto the read-only lane and freezes the policy flag', async () => {
    const bang = personalTrigger({ openId: 'ou_owner_a', senderType: 'user' });
    bang.sessionLane = 'read-only';
    bang.ownerPolicy = { personal: true, transport: 'platform', personalOwner: { openId: 'ou_owner_a' } };
    bang.personalEvidence = {
      ...bang.personalEvidence!,
      targetMentioned: false,
      gateText: '!do something',
      ownerBang: true,
    };
    const settings: Partial<PersonalSubstituteGlobalConfig> = {
      transport: 'platform', readOnlyTools: true, allowExternal: false,
      enableDm: false, requireMention: true, ownerBangChats: ['all-internal'],
    };
    const result = await admit(bang, mode(true, settings));
    expect(result.rejection).toBeUndefined();
    expect(result.trigger.sessionLane).toBe('read-only');
    expect(result.trigger.readOnly).toEqual({ external: false });
    expect(result.trigger.ownerPolicy).toMatchObject({ ownerBang: true, transport: 'platform' });
  });

  it('revalidates the ownerBang flag against the live config after trust lookup', async () => {
    const bang = personalTrigger({ openId: 'ou_owner_a', senderType: 'user' });
    bang.sessionLane = 'read-only';
    bang.ownerPolicy = { personal: true, transport: 'platform', personalOwner: { openId: 'ou_owner_a' } };
    bang.personalEvidence = {
      ...bang.personalEvidence!,
      targetMentioned: false,
      gateText: '!do something',
      ownerBang: true,
    };
    const bangSettings: Partial<PersonalSubstituteGlobalConfig> = {
      transport: 'platform', readOnlyTools: true, allowExternal: false,
      enableDm: false, requireMention: true, ownerBangChats: ['all-internal'],
    };
    // Removing the bang scope keeps the ordinary no-mention path admissible,
    // so the consistency guard (not a gate reason) is what must reject.
    const relaxed: Partial<PersonalSubstituteGlobalConfig> = {
      ...bangSettings, ownerBangChats: [], requireMention: false, groupRequirePrefix: false,
    };
    let calls = 0;
    const result = await admit(bang, () =>
      mode(true, ++calls === 1 ? bangSettings : relaxed));
    expect(result.rejection).toBe('personal_policy_changed');
  });

  it('keeps external owner turns read-only and never trusts display-name evidence', async () => {
    const externalOwner = await admit(
      personalTrigger({ openId: 'ou_owner_a', senderType: 'user' }),
      mode(true, { allowExternal: true }),
      { trust: async () => ({ external: true, trust: 'external' }) },
    );
    expect(externalOwner.rejection).toBeUndefined();
    expect(externalOwner.trigger.readOnly).toEqual({ external: true, trust: 'external' });

    const forged = await admit(personalTrigger({ name: 'Owner', senderType: 'user' }), mode(true, { readOnlyTools: true }));
    expect(forged.rejection).toBeUndefined();
    expect(forged.trigger.readOnly).toEqual({ external: false });
  });

  it('rejects external chats when external access is disabled', async () => {
    const result = await admit(
      personalTrigger({ openId: 'ou_owner_a', senderType: 'user' }),
      mode(true, { allowExternal: false }),
      { trust: async () => ({ external: true, trust: 'external' }) },
    );
    expect(result.rejection).toBe('external_chat_disabled');
  });

  it('refuses to reuse a stale routing lane after policy or trust changes', async () => {
    const colleague = personalTrigger({ openId: 'ou_colleague', senderType: 'user' });
    colleague.sessionLane = 'unrestricted';
    const changedPolicy = await admit(colleague, mode(true, { readOnlyTools: true }));
    expect(changedPolicy.rejection).toBe('personal_policy_changed');
    expect(changedPolicy.trigger.readOnly).toBeUndefined();

    const owner = personalTrigger({ openId: 'ou_owner_a', senderType: 'user' });
    owner.sessionLane = 'read-only';
    const changedTrust = await admit(owner, mode(true, { readOnlyTools: true }));
    expect(changedTrust.rejection).toBe('personal_policy_changed');
    expect(changedTrust.trigger.readOnly).toBeUndefined();
  });

  it('keeps a migrated tiered owner on the isolated owner lane and rejects an unrestricted downgrade', async () => {
    const settings: Partial<PersonalSubstituteGlobalConfig> = {
      readOnlyTools: true, legacyUniqueOwnerRequired: true, enableDm: false,
    };
    const owner = personalTrigger({ openId: 'ou_owner_a', senderType: 'user' });
    owner.sessionLane = 'owner';
    const result = await admit(owner, mode(true, settings));
    expect(result.rejection).toBeUndefined();
    expect(result.trigger.readOnly).toBeUndefined();
    expect(result.trigger.sessionLane).toBe('owner');

    const downgraded = personalTrigger({ openId: 'ou_owner_a', senderType: 'user' });
    downgraded.sessionLane = 'unrestricted';
    expect((await admit(downgraded, mode(true, settings))).rejection).toBe('personal_policy_changed');
  });

  it('revalidates bound owner and authored text when admitting a bridge owner question', async () => {
    const makeTrigger = () => {
      const trigger = personalTrigger({ senderType: 'user', openId: 'ou_owner_a', isSelf: true });
      trigger.ownerPolicy = { personal: true, transport: 'platform' };
      trigger.sessionLane = 'unrestricted';
      trigger.personalEvidence = {
        ...trigger.personalEvidence!, gateText: 'ask answer', targetMentioned: false,
        bridge: { external: false, chatMode: 'topic', providerChatId: 'oc_chat', providerMessageId: 'om_source',
          rootMessageId: 'om_original' },
      };
      return trigger;
    };
    const settings: Partial<PersonalSubstituteGlobalConfig> = {
      transport: 'platform', inboundTransport: 'auto', triggerPrefixes: ['ask'],
    };
    const accepted = await admit(makeTrigger(), mode(true, settings));
    expect(accepted.rejection).toBeUndefined();
    expect(accepted.trigger).toMatchObject({ sessionLane: 'unrestricted', ownerPolicy: {
      transport: 'platform', personalBridge: { source: { messageId: 'om_source', rootMessageId: 'om_original' } },
    } });
    for (const { evidence, expected } of [
      { evidence: { forwarded: true }, expected: 'personal_gate_chat_not_allowed' },
      { evidence: { external: true }, expected: 'personal_gate_chat_not_allowed' },
      { evidence: { leadingMention: true }, expected: 'personal_gate_mention_required' },
    ]) {
      const bad = makeTrigger();
      Object.assign(bad.personalEvidence!.bridge!, evidence);
      expect((await admit(bad, mode(true, settings))).rejection).toBe(expected);
    }
    for (const edit of [{ targets: [{ openId: 'ou_changed' }] }, { triggerPrefixes: ['other'] }]) {
      let calls = 0;
      const changed = await admit(makeTrigger(), () => mode(true, ++calls === 1 ? settings : { ...settings, ...edit }));
      expect(changed.rejection).toBeDefined();
    }
  });

  it('revalidates a self DM only in bridge context and freezes the originating conversation', async () => {
    const makeTrigger = () => {
      const trigger = personalTrigger({ senderType: 'user', openId: 'ou_owner_a', isSelf: true });
      trigger.ownerPolicy = { personal: true, transport: 'platform' };
      trigger.sessionLane = 'owner';
      trigger.personalEvidence = {
        ...trigger.personalEvidence!, chatType: 'p2p', gateText: 'ask answer', targetMentioned: false,
        bridge: { external: false, chatMode: 'direct', providerChatId: 'oc_chat', providerMessageId: 'om_source',
          ownerSelfChat: { chatId: 'oc_chat', peerOpenId: 'ou_owner_a' } },
      };
      return trigger;
    };
    const settings: Partial<PersonalSubstituteGlobalConfig> = {
      transport: 'platform', inboundTransport: 'plugin', triggerPrefixes: ['ask'], enableDm: true,
    };
    const opts = { personalBridgeInbound: true as const };
    expect((await admit(makeTrigger(), mode(true, settings))).rejection).toBe('personal_inbound_changed');
    expect((await admit(makeTrigger(), mode(true, settings), { ...opts, chatId: 'oc_colleague' })).rejection).toBeDefined();
    const accepted = await admit(makeTrigger(), mode(true, settings), opts);
    expect(accepted.rejection).toBeUndefined();
    expect(accepted.trigger).toMatchObject({ sessionLane: 'owner', ownerPolicy: { transport: 'platform', personalBridge: {
      providerChatId: 'oc_chat', source: { chatType: 'p2p', messageId: 'om_source', ownerSelfChat: true },
    } } });
    const bare = makeTrigger();
    bare.ownerPolicy!.ownerSendSignature = 'fixed';
    bare.personalEvidence!.gateText = 'answer';
    Object.assign(bare.personalEvidence!.bridge!, {
      unprefixedRequest: true, reactionPluginId: 'reader',
      replyPlan: { scope: 'chat', anchor: 'oc_chat', target: { mode: 'plain', chatId: 'oc_chat' } },
    });
    const allowed = { ...settings, dmRequirePrefix: false, ownerSendSignature: 'fixed' };
    expect((await admit(structuredClone(bare), mode(true, allowed), opts)).rejection).toBeUndefined();
    expect((await admit(structuredClone(bare), mode(true, { ...allowed, ownerSendSignature: 'changed' }), opts)).rejection)
      .toBe('personal_inbound_changed');
    delete bare.personalEvidence!.bridge!.replyPlan;
    expect((await admit(bare, mode(true, allowed), opts)).rejection).toBe('personal_inbound_changed');
    for (const edit of [{ enableDm: false }, { triggerPrefixes: ['other'] },
      { targets: [{ openId: 'ou_changed' }] }]) {
      let calls = 0;
      const changed = await admit(makeTrigger(), () => mode(true, ++calls === 1 ? settings : { ...settings, ...edit }), opts);
      expect(changed.rejection).toBeDefined();
      expect(changed.trigger.replyAsOwner).not.toBe(true);
    }
  });

  it('rejects a frozen bare bridge-group reply even while its plugin evidence still matches', async () => {
    const settings: Partial<PersonalSubstituteGlobalConfig> = { transport: 'platform', inboundTransport: 'plugin',
      readOnlyTools: true, groupTriggerPrefixes: [] };
    const current = mode(true, settings);
    const trigger = personalTrigger();
    trigger.ownerPolicy = { personal: true, transport: 'platform', replyFormat: 'card' };
    const target = { mode: 'thread' as const, rootMessageId: 'om_root' };
    Object.assign(trigger.personalEvidence!, { gateText: 'answer', bridge: {
      external: false, chatMode: 'topic', leadingMention: true, unprefixedRequest: true,
      reactionPluginId: 'reader', providerChatId: 'oc_chat', providerMessageId: 'om_source',
      rootMessageId: 'om_root', replyPlan: { target, anchor: 'om_root', scope: 'thread' },
    } });
    expect((await admit(structuredClone(trigger), current)).rejection).toBe('personal_inbound_changed');
    let reads = 0;
    const opts = { personalBridgeInbound: true as const };
    const changed = await admit(structuredClone(trigger), () => ++reads === 1 ? current
      : mode(true, { ...settings, groupTriggerPrefixes: ['query'] }), opts);
    expect(changed.rejection).toBe('personal_gate_prefix_required');
    const rejected = await admit(trigger, current, opts);
    expect(rejected.rejection).toBe('personal_gate_prefix_required');
    expect(rejected.trigger.replyAsOwner).not.toBe(true);
  });

  it.each([
    ['trusted sender', { trustedSenderOpenIds: ['ou_sender'] }],
  ])('does not let a %s grant a frozen bare request after prefixes are required again', async (_label, extra) => {
    const settings: Partial<PersonalSubstituteGlobalConfig> = { transport: 'platform', inboundTransport: 'plugin',
      readOnlyTools: true, groupTriggerPrefixes: [], ...extra };
    const current = mode(true, settings);
    const trigger = personalTrigger();
    trigger.ownerPolicy = { personal: true, transport: 'platform', replyFormat: 'card' };
    const target = { mode: 'thread' as const, rootMessageId: 'om_root' };
    Object.assign(trigger.personalEvidence!, { gateText: 'answer', bridge: {
      external: false, chatMode: 'topic', leadingMention: true, unprefixedRequest: true,
      reactionPluginId: 'reader', providerChatId: 'oc_chat', providerMessageId: 'om_source',
      rootMessageId: 'om_root', replyPlan: { target, anchor: 'om_root', scope: 'thread' },
    } });
    const opts = { personalBridgeInbound: true as const };
    const tightened = mode(true, { ...settings, groupTriggerPrefixes: ['query'] });
    const result = await admit(structuredClone(trigger), tightened, opts);
    expect(result.rejection).toBe('personal_gate_prefix_required');
    // Trusted senders cannot reopen the same frozen bare group evidence while
    // the scene still has an empty prefix list either.
    expect((await admit(trigger, current, opts)).rejection).toBe('personal_gate_prefix_required');
  });

  it('uses bridge trust without a Bot chat lookup and freezes provider/open aliases', async () => {
    const trigger = personalTrigger();
    trigger.personalEvidence!.bridge = {
      external: false,
      chatMode: 'group',
      providerMessageId: '80001',
      openMessageId: 'om_source',
      providerChatId: '70001',
      openChatId: 'oc_chat',
    };
    const trust = vi.fn(async () => ({ external: true, trust: 'external' as const }));
    const result = await admit(trigger, mode(true, { readOnlyTools: true }), { trust });
    expect(result.rejection).toBeUndefined();
    expect(trust).not.toHaveBeenCalled();
    expect(result.trigger.readOnly).toEqual({ external: false, trust: 'internal', source: 'im-user-bridge' });
    expect(result.trigger.ownerPolicy).toMatchObject({
      personal: true,
      personalBridge: { providerChatId: '70001', openChatId: 'oc_chat' },
    });
  });

  it('freezes the default plugin transport and authenticated owner identity', async () => {
    const result = await admit(personalTrigger(), mode(true));
    expect(result.rejection).toBeUndefined();
    expect(result.trigger.ownerPolicy).toMatchObject({
      personal: true, transport: 'plugin', personalOwner: { openId: 'ou_owner_a' },
    });
  });

  it('rejects a transport flip that arrives while trust lookup is waiting', async () => {
    let current = mode(true);
    const deferred = deferredTrust();
    const trigger = personalTrigger();
    trigger.ownerPolicy = { personal: true, transport: 'plugin' };
    const pending = admit(trigger, () => current, { trust: deferred.trust });
    await vi.waitFor(() => expect(deferred.trust).toHaveBeenCalledOnce());
    current = mode(true, { transport: 'platform' });
    deferred.resolve({ external: false, trust: 'internal' });
    const result = await pending;
    expect(result.rejection).toBe('personal_transport_changed');
    expect(result.trigger.ownerPolicy).toEqual({ personal: true, transport: 'plugin' });
  });

  it('keeps a stable platform turn on the platform channel', async () => {
    const trigger = personalTrigger();
    trigger.ownerPolicy = { personal: true, transport: 'platform' };
    const result = await admit(trigger, mode(true, { transport: 'platform' }));
    expect(result.rejection).toBeUndefined();
    expect(result.trigger.ownerPolicy).toMatchObject({
      personal: true, transport: 'platform', personalOwner: { openId: 'ou_owner_a' },
    });
  });

  it('rejects an App-target platform turn before it can execute without an owner identity', async () => {
    const trigger = personalTrigger();
    trigger.target = { appId: 'cli_peer' };
    trigger.ownerPolicy = { personal: true, transport: 'platform' };
    const result = await admit(trigger, mode(true, {
      transport: 'platform', targets: [{ appId: 'cli_peer' }, { openId: 'ou_owner_a' }],
    }));
    expect(result.rejection).toBe('personal_owner_identity_required');
    expect(result.gate).not.toHaveBeenCalled();
    expect(result.trigger.replyAsOwner).not.toBe(true);
  });

  it('revalidates a pre-upgrade plugin group through daemon and final delivery without admitting bare input', async () => {
    const current = mode(true, {
      transport: 'plugin', inboundTransport: 'plugin', requireMention: false,
      groupRequirePrefix: false, triggerPrefixes: ['/bot'],
    });
    let captured!: SubstituteTrigger;
    const delivery = createPersonalSubstituteInboundDelivery({
      larkAppId: 'cli_a', resolveMode: () => current, ownsSession: () => false,
      handleThreadReply: vi.fn(),
      handleNewTopic: async (_data, ctx) => {
        captured = ctx.substituteTrigger!;
        ctx.ingressAdmission!.admitted = true;
      },
      admissionDeps: {
        dedup: new PersonalSubstituteMessageDedupLedger(), now: () => NOW,
        isKnownOwnerEcho: () => false, isDirectBotMention: () => false,
      },
    });
    await delivery({
      eventId: 'legacy-plugin-group', providerMessageId: 'om_legacy_plugin', openMessageId: 'om_legacy_plugin',
      chatId: 'oc_chat', providerChatId: 'oc_chat', openChatId: 'oc_chat',
      chatType: 'group', chatMode: 'group', isExternal: false,
      sender: { openId: 'ou_colleague', senderType: 'user', isSelf: false },
      mentions: [], text: '/bot answer', hasAttachments: false, createdAtMs: NOW,
    }, { pluginId: 'reader' });
    expect(captured.personalEvidence?.bridge?.prefixedRequest).toBe(true);

    // This is the exact persisted shape produced before plugin groups started
    // freezing proof: authenticated gateText and replyPlan remain available.
    delete captured.personalEvidence!.bridge!.prefixedRequest;
    delete captured.personalEvidence!.bridge!.reactionPluginId;
    const preUpgrade = structuredClone(captured);
    const accepted = await admit(captured, current, { personalBridgeInbound: true });
    expect(accepted.rejection).toBeUndefined();
    expect(accepted.trigger.personalEvidence?.bridge?.prefixedRequest).toBe(true);
    const source = accepted.trigger.ownerPolicy?.personalBridge?.source;
    expect(source).toMatchObject({ prefixedRequest: true, internal: true, senderOpenId: 'ou_colleague' });

    const send = vi.fn(async () => ({
      ok: true as const, status: 200, pluginId: 'reader',
      result: { ok: true as const, platform: 'lark' as const, messageId: 'om_legacy_answer' },
    }));
    const gateway = {
      send: async (...args: any[]) => {
        await args[2]?.beforeSend?.(new AbortController().signal);
        return send(...args);
      },
    };
    await expect(sendSubstituteOwnerFinal({
      bot: {
        larkAppId: 'cli_a', larkAppSecret: 'unused', plugins: ['reader'],
        substituteMode: { replyAsOwner: true, targets: current!.targets },
      },
      global: { plugins: [], personalSubstitute: current!.personalSubstitute },
      sessionId: 'session_legacy_plugin', chatId: 'oc_chat', target: source!.replyTarget!,
      text: 'answer', clientRequestId: 'legacy-plugin-request', ownerPolicy: accepted.trigger.ownerPolicy,
      gateway: gateway as any,
    })).resolves.toEqual({ messageId: 'om_legacy_answer', pluginId: 'reader' });
    expect(send).toHaveBeenCalledOnce();

    // The historical default transport is plugin too; it gets the same bounded
    // daemon revalidation rather than being mistaken for a platform turn.
    const defaultTransport = structuredClone(preUpgrade);
    const defaultAccepted = await admit(defaultTransport, mode(true, {
      transport: undefined, inboundTransport: 'plugin', requireMention: false,
      groupRequirePrefix: false, triggerPrefixes: ['/bot'],
    }), { personalBridgeInbound: true });
    expect(defaultAccepted.rejection).toBeUndefined();
    expect(defaultAccepted.trigger.ownerPolicy?.personalBridge?.source?.prefixedRequest).toBe(true);

    for (const patch of [
      { gateText: 'bare question' },
      { gateText: '/bot answer', hasAttachments: true },
      { gateText: '/bot answer', bridge: { ...preUpgrade.personalEvidence!.bridge!, forwarded: true } },
    ]) {
      const rejected = structuredClone(preUpgrade);
      Object.assign(rejected.personalEvidence!, patch);
      const result = await admit(rejected, current, { personalBridgeInbound: true });
      expect(result.rejection).toBe('personal_gate_' + (patch.gateText === 'bare question' ? 'prefix_required' : 'chat_not_allowed'));
      expect(result.trigger.personalEvidence?.bridge?.prefixedRequest).toBeUndefined();
    }
  });

  it('recovers a pre-upgrade external platform bridge group through daemon and final grant/POST', async () => {
    const owner = { openId: 'ou_owner_a', unionId: 'on_owner_a' };
    const current = composeEffectiveSubstituteMode('cli_a', {
      enabled: true, targets: [owner], replyAsOwner: true, readOnlyTools: false,
    }, {
      enabled: true, targetBotAppId: 'cli_a', targets: [owner], readOnlyTools: false,
      transport: 'platform', inboundTransport: 'plugin', allowExternal: true,
      requireMention: false, groupRequirePrefix: false, triggerPrefixes: ['/bot'],
    });
    let captured!: SubstituteTrigger;
    const delivery = createPersonalSubstituteInboundDelivery({
      larkAppId: 'cli_a', resolveMode: () => current, ownsSession: () => false,
      handleThreadReply: vi.fn(),
      handleNewTopic: async (_data, ctx) => {
        captured = ctx.substituteTrigger!;
        ctx.ingressAdmission!.admitted = true;
      },
      admissionDeps: {
        dedup: new PersonalSubstituteMessageDedupLedger(), now: () => NOW,
        isKnownOwnerEcho: () => false, isDirectBotMention: () => false,
      },
    });
    await delivery({
      eventId: 'legacy-external-platform', providerMessageId: 'om_legacy_external', openMessageId: 'om_legacy_external',
      chatId: 'oc_external', providerChatId: 'oc_external', openChatId: 'oc_external',
      chatType: 'group', chatMode: 'group', isExternal: true,
      sender: { openId: 'ou_colleague', senderType: 'user', isSelf: false },
      mentions: [], text: '/bot answer', hasAttachments: false, createdAtMs: NOW,
    }, { pluginId: 'reader' });
    expect(captured.personalEvidence?.bridge).toMatchObject({ prefixedRequest: true, externalPrefixedRequest: true });

    // Old generic external platform groups had neither internal nor nativeGroup
    // proof, even though their authenticated prefix and reply plan were valid.
    delete captured.personalEvidence!.bridge!.prefixedRequest;
    delete captured.personalEvidence!.bridge!.externalPrefixedRequest;
    delete captured.personalEvidence!.bridge!.reactionPluginId;
    const accepted = await admit(captured, current, { chatId: 'oc_external', personalBridgeInbound: true });
    expect(accepted.rejection).toBeUndefined();
    const source = accepted.trigger.ownerPolicy?.personalBridge?.source;
    expect(source).toMatchObject({
      external: true, prefixedRequest: true, externalPrefixedRequest: true, senderOpenId: 'ou_colleague',
    });

    const requestGrant = vi.fn(async () => ({ ok: true as const, value: {
      tool: 'lark-cli' as const, unionId: owner.unionId, expiresAt: Date.now() + 60_000,
      variables: { LARKSUITE_CLI_APP_ID: 'cli_platform', LARKSUITE_CLI_USER_ACCESS_TOKEN: 'fixture' },
      grantedScopes: ['im:message.send_as_user'],
    } }));
    const post = vi.fn(async () => ({
      status: 200, json: { code: 0, data: { message_id: 'om_legacy_external_answer' } },
    }));
    await expect(sendSubstituteOwnerFinal({
      bot: {
        larkAppId: 'cli_a', larkAppSecret: 'unused', plugins: ['reader'],
        substituteMode: { replyAsOwner: true, targets: current!.targets },
      },
      global: { plugins: [], personalSubstitute: current!.personalSubstitute },
      sessionId: 'session_legacy_external', chatId: 'oc_external', target: source!.replyTarget!,
      text: 'answer', clientRequestId: 'legacy-external-request', ownerPolicy: accepted.trigger.ownerPolicy,
      platform: { requestGrant, post },
    })).resolves.toEqual({ messageId: 'om_legacy_external_answer' });
    expect(requestGrant).toHaveBeenCalledOnce();
    expect(post).toHaveBeenCalledOnce();
  });
});

describe('native group owner self-trigger revalidation', () => {
  const settings: Partial<PersonalSubstituteGlobalConfig> = {
    transport: 'platform', inboundTransport: 'auto', triggerPrefixes: ['/bot'],
    groupRequirePrefix: true, requireMention: true,
  };

  function nativeGroupTrigger(
    sender: import('../src/types.js').PersonalSubstituteTurnEvidence['sender'],
    bridge: Record<string, unknown> = {},
  ): SubstituteTrigger {
    const trigger = personalTrigger(sender);
    trigger.ownerPolicy = { personal: true, transport: 'platform' };
    trigger.personalEvidence = {
      ...trigger.personalEvidence!,
      chatType: 'group',
      targetMentioned: true,
      gateText: '/bot answer',
      bridge: {
        nativeGroup: true,
        chatMode: 'group',
        external: false,
        openChatId: 'oc_chat',
        providerChatId: 'oc_chat',
        chatId: 'oc_chat',
        ...bridge,
      },
    };
    return trigger;
  }

  const owner = { senderType: 'user' as const, openId: 'ou_owner_a', isSelf: true };
  const colleague = { senderType: 'user' as const, openId: 'ou_colleague', isSelf: false };
  const bridgeInbound = { personalBridgeInbound: true as const };

  it('accepts the owner self-trigger only with the ingress-verified explicit prefix', async () => {
    const accepted = await admit(
      nativeGroupTrigger(owner, { prefixedRequest: true }),
      mode(true, settings),
      bridgeInbound,
    );
    expect(accepted.rejection).toBeUndefined();
    expect(accepted.trigger.sessionLane).toBe('unrestricted');

    const bare = await admit(nativeGroupTrigger(owner), mode(true, settings), bridgeInbound);
    expect(bare.rejection).toBe('personal_native_group_changed');
  });

  it('accepts a userId-only alias under multiple same-open_id targets with the native lane', async () => {
    const sender = { senderType: 'user' as const, userId: 'owner-user', isSelf: false };
    const result = await admit(
      nativeGroupTrigger(sender, { prefixedRequest: true }),
      mode(true, {
        ...settings,
        targets: [
          { openId: 'ou_owner_a' },
          { openId: 'ou_owner_a', userId: 'owner-user' },
        ],
      }),
      bridgeInbound,
    );
    expect(result.rejection).toBeUndefined();
    expect(result.trigger.sessionLane).toBe('unrestricted');
  });

  it('keeps generic plugin userId-only senders on the existing read-only lane', async () => {
    const trigger = personalTrigger({
      senderType: 'user' as const,
      userId: 'owner-user',
      isSelf: false,
    });
    trigger.ownerPolicy = { personal: true, transport: 'platform' };
    trigger.personalEvidence = {
      ...trigger.personalEvidence!,
      chatType: 'group',
      targetMentioned: true,
      gateText: '/bot answer',
      bridge: {
        external: false,
        internal: true,
        chatMode: 'group',
        providerChatId: 'oc_chat',
        chatId: 'oc_chat',
        prefixedRequest: true,
      },
    };
    const result = await admit(
      trigger,
      mode(true, {
        ...settings,
        inboundTransport: 'plugin',
        targets: [
          { openId: 'ou_owner_a', userId: 'owner-user' },
        ],
      }),
      bridgeInbound,
    );
    expect(result.rejection).toBeUndefined();
    expect(result.trigger.sessionLane).toBe('read-only');
  });

  it('keeps native P2P owner lane consistent under same-open_id alias targets', async () => {
    const current = mode(true, {
      ...settings,
      enableDm: true,
      readOnlyTools: true,
      targets: [
        { openId: 'ou_owner_a' },
        { openId: 'ou_owner_a', userId: 'owner-user' },
      ],
    });
    const triggers: SubstituteTrigger[] = [];
    const delivery = createPersonalSubstituteInboundDelivery({
      larkAppId: 'cli_a',
      resolveMode: () => current,
      ownsSession: () => false,
      handleNewTopic: vi.fn((_data: unknown, ctx: { substituteTrigger: SubstituteTrigger }) => {
        triggers.push(ctx.substituteTrigger);
      }),
      handleThreadReply: vi.fn(),
      admissionDeps: {
        dedup: new PersonalSubstituteMessageDedupLedger(),
        isKnownOwnerEcho: () => false,
        isPaused: () => false,
        ownerSpokeAt: () => undefined,
        noteOwnerSpoke: vi.fn(),
      },
    });
    const aliasMessage = {
      eventId: 'native-p2p-alias',
      providerMessageId: '83001',
      openMessageId: 'om_native_p2p_alias',
      chatId: 'oc_dm',
      providerChatId: 'oc_dm',
      openChatId: 'oc_dm',
      chatType: 'p2p' as const,
      chatMode: 'direct' as const,
      isExternal: false,
      sender: { userId: 'owner-user', senderType: 'user', isSelf: true },
      ownerSelfChat: { chatId: 'oc_dm', peerOpenId: 'ou_owner_a' },
      p2pPeer: { chatId: 'oc_dm', peerOpenId: 'ou_owner_a', isOwnerSelfChat: true, isExternal: false },
      mentions: [],
      text: '/bot answer',
      hasAttachments: false,
      createdAtMs: NOW,
    };
    await delivery(aliasMessage, { nativeP2p: true, self: { openId: 'ou_owner_a' } });

    expect(triggers).toHaveLength(1);
    expect(triggers[0]!.sessionLane).toBe('owner');
    const result = await admit(triggers[0]!, current, {
      chatId: 'oc_dm',
      personalBridgeInbound: true,
    });
    expect(result.rejection).toBeUndefined();
    expect(result.trigger.sessionLane).toBe('owner');

    // The alias recovery is anchored by both the canonical owner and provider
    // peer. A different peer or a contradictory sender open_id must stay closed.
    for (const [index, patch] of [
      {
        sender: { userId: 'owner-user', senderType: 'user', isSelf: false },
        ownerSelfChat: undefined,
        p2pPeer: { chatId: 'oc_dm', peerOpenId: 'ou_colleague', isOwnerSelfChat: false, isExternal: false },
      },
      { sender: { userId: 'owner-user', openId: 'ou_other', senderType: 'user', isSelf: true } },
      { sender: { userId: 'guest-user', senderType: 'user', isSelf: true } },
    ].entries()) {
      await delivery({
        ...aliasMessage,
        ...patch,
        eventId: `native-p2p-alias-invalid-${index}`,
        providerMessageId: `8310${index}`,
        openMessageId: `om_native_p2p_alias_invalid_${index}`,
        text: `/bot answer invalid ${index}`,
        createdAtMs: NOW + index + 1,
      }, { nativeP2p: true, self: { openId: 'ou_owner_a' } });
    }
    expect(triggers).toHaveLength(1);
  });

  it('keeps an owner-authored colleague DM read-only during daemon revalidation even when guests are unrestricted', async () => {
    const trigger = personalTrigger(owner);
    trigger.sessionLane = 'read-only';
    trigger.ownerPolicy = { personal: true, transport: 'platform' };
    trigger.personalEvidence = {
      ...trigger.personalEvidence!,
      chatType: 'p2p',
      targetMentioned: false,
      gateText: '/bot answer',
      bridge: {
        nativeP2p: true,
        chatMode: 'direct',
        external: false,
        providerChatId: 'oc_dm',
        openChatId: 'oc_dm',
        chatId: 'oc_dm',
        prefixedRequest: true,
        p2pPeer: {
          chatId: 'oc_dm', peerOpenId: 'ou_colleague', isOwnerSelfChat: false, isExternal: false,
        },
      },
    };
    const current = mode(true, {
      ...settings,
      enableDm: true,
      readOnlyTools: false,
      effectiveGuestToolPolicy: 'off',
      dmRequirePrefix: false,
    });
    const result = await admit(trigger, current, { chatId: 'oc_dm', ...bridgeInbound });
    expect(result.rejection).toBeUndefined();
    expect(result.trigger.readOnly).toMatchObject({ external: false });
    expect(result.trigger.sessionLane).toBe('read-only');

    const wrongLane = structuredClone(trigger);
    wrongLane.sessionLane = 'unrestricted';
    const drift = await admit(wrongLane, current, { chatId: 'oc_dm', ...bridgeInbound });
    expect(drift.rejection).toBe('personal_policy_changed');
  });

  it('rejects a contradictory native P2P identity even when guests have full tools', async () => {
    const current = mode(true, {
      ...settings,
      enableDm: true,
      effectiveGuestToolPolicy: 'off',
      targets: [
        { openId: 'ou_owner_a', unionId: 'on_owner_a' },
        { openId: 'ou_owner_a', userId: 'owner-user' },
      ],
    });
    const trigger = personalTrigger({
      openId: 'ou_other',
      unionId: 'on_owner_a',
      senderType: 'user',
      isSelf: false,
    });
    trigger.sessionLane = 'owner';
    trigger.ownerPolicy = { personal: true, transport: 'platform' };
    trigger.personalEvidence = {
      ...trigger.personalEvidence!,
      chatType: 'p2p',
      targetMentioned: false,
      gateText: '/bot answer',
      keywordText: '/bot answer',
      bridge: {
        nativeP2p: true,
        chatMode: 'direct',
        external: false,
        providerChatId: 'oc_dm',
        openChatId: 'oc_dm',
        chatId: 'oc_dm',
        prefixedRequest: true,
      },
    };

    const result = await admit(trigger, current, {
      chatId: 'oc_dm',
      personalBridgeInbound: true,
    });
    expect(result.rejection).toBe('personal_native_p2p_changed');
  });

  it('does not trust a stale self flag without a consistent native P2P target identity', async () => {
    const current = mode(true, {
      ...settings,
      transport: 'plugin',
      nativeP2pEnabled: true,
      enableDm: true,
      targets: [
        { openId: 'ou_owner_a' },
        { openId: 'ou_owner_a', userId: 'owner-user' },
      ],
    });
    const trigger = personalTrigger({ senderType: 'user', isSelf: true });
    trigger.sessionLane = 'owner';
    trigger.ownerPolicy = { personal: true, transport: 'private-bot' };
    trigger.personalEvidence = {
      ...trigger.personalEvidence!,
      chatType: 'p2p',
      targetMentioned: false,
      gateText: '/bot answer',
      keywordText: '/bot answer',
      bridge: {
        nativeP2p: true,
        chatMode: 'direct',
        external: false,
        providerChatId: 'oc_dm',
        openChatId: 'oc_dm',
        chatId: 'oc_dm',
        prefixedRequest: true,
      },
    };

    const result = await admit(trigger, current, {
      chatId: 'oc_dm',
      personalBridgeInbound: true,
    });
    // Native peer proof is evaluated before lane drift: a stale self flag with
    // no target-consistent provider peer is rejected at the identity gate.
    expect(result.rejection).toBe('personal_gate_sender_ignored');
  });

  it('requires frozen prefix proof for colleague native-group turns too', async () => {
    const accepted = await admit(
      nativeGroupTrigger(colleague, { prefixedRequest: true }),
      mode(true, settings),
      bridgeInbound,
    );
    expect(accepted.rejection).toBeUndefined();

    const bare = await admit(
      nativeGroupTrigger(colleague),
      mode(true, { ...settings, groupRequirePrefix: false }),
      bridgeInbound,
    );
    expect(bare.rejection).toBe('personal_native_group_changed');
  });

  it('keeps requireMention=false prefix-only native openings and thread follow-ups valid', async () => {
    const current = mode(true, { ...settings, requireMention: false, inboundTransport: undefined });
    const triggers: SubstituteTrigger[] = [];
    const capture = vi.fn(async (_data: unknown, ctx: any) => {
      ctx.ingressAdmission.admitted = true;
      triggers.push(ctx.substituteTrigger);
    });
    const delivery = createPersonalSubstituteInboundDelivery({
      larkAppId: 'cli_a', resolveMode: () => current,
      ownsSession: anchor => anchor === 'om_root',
      handleNewTopic: capture, handleThreadReply: capture,
      admissionDeps: {
        dedup: new PersonalSubstituteMessageDedupLedger(), now: () => NOW,
        isKnownOwnerEcho: () => false, isDirectBotMention: () => false,
      },
    });
    const base = {
      chatId: 'oc_chat', providerChatId: 'oc_chat', openChatId: 'oc_chat',
      chatType: 'group' as const, chatMode: 'group' as const, isExternal: false,
      sender: colleague, mentions: [], hasAttachments: false, createdAtMs: NOW,
    };
    await delivery({
      ...base, eventId: 'prefix-only-open', providerMessageId: 'om_prefix_only_open',
      openMessageId: 'om_prefix_only_open', text: '/bot answer',
    }, { nativeGroup: true, self: { openId: 'ou_owner_a' } });
    await delivery({
      ...base, eventId: 'prefix-only-followup', providerMessageId: 'om_prefix_only_followup',
      openMessageId: 'om_prefix_only_followup', chatMode: 'topic', threadId: 'omt_topic',
      rootMessageId: 'om_root', parentMessageId: 'om_parent', text: '/bot follow up', createdAtMs: NOW + 1,
    }, { nativeGroup: true, self: { openId: 'ou_owner_a' } });

    expect(triggers).toHaveLength(2);
    for (const trigger of triggers) {
      // Prefix evidence and mention evidence are independent: the live gate
      // already enforced requireMention before this frozen turn was constructed.
      expect(trigger.personalEvidence?.targetMentioned).toBe(false);
      expect(trigger.personalEvidence?.bridge?.prefixedRequest).toBe(true);
      const result = await admit(trigger, current, bridgeInbound);
      expect(result.rejection).toBeUndefined();
    }
  });

  it('covers a secondary owner alias when prefix policy drifts', async () => {
    const trigger = nativeGroupTrigger(
      { senderType: 'user' as const, openId: 'ou_owner_a', userId: 'owner-user', isSelf: false },
      { prefixedRequest: true },
    );
    const result = await admit(
      trigger,
      mode(true, {
        ...settings,
        groupRequirePrefix: false,
        triggerPrefixes: ['/other'],
        targets: [
          { openId: 'ou_owner_a' },
          { openId: 'ou_owner_a', userId: 'owner-user' },
        ],
      }),
      bridgeInbound,
    );
    expect(result.rejection).toBe('personal_gate_prefix_required');
  });

  it('accepts explicitly allowed external native-group prefix evidence read-only', async () => {
    const trigger = nativeGroupTrigger(owner, {
      external: true,
      externalPrefixedRequest: true,
    });
    const result = await admit(
      trigger,
      mode(true, { ...settings, allowExternal: true }),
      bridgeInbound,
    );
    expect(result.rejection).toBeUndefined();
    expect(trigger.sessionLane).toBe('read-only');
  });

  it('re-checks a prefixed owner question without a mention, but not one opened with somebody else\'s', async () => {
    const ask = async (sender: typeof owner, bridge: Record<string, unknown> = {}) => {
      const trigger = nativeGroupTrigger(sender, { prefixedRequest: true, ...bridge });
      trigger.personalEvidence!.targetMentioned = false;
      return (await admit(trigger, mode(true, settings), bridgeInbound)).rejection;
    };
    expect(await ask(owner)).toBeUndefined();
    expect(await ask(owner, { leadingMention: true })).toBe('personal_gate_mention_required');
    expect(await ask(colleague)).toBe('personal_gate_mention_required');
  });

  it('re-checks the same rule for a question the Bot received itself', async () => {
    const wsSettings: Partial<PersonalSubstituteGlobalConfig> = { ...settings, inboundTransport: undefined };
    const ask = async (sender: typeof owner, patch: Partial<SubstituteTrigger['personalEvidence']> = {}) => {
      const trigger = personalTrigger(sender);
      trigger.ownerPolicy = { personal: true, transport: 'platform' };
      trigger.personalEvidence = {
        ...trigger.personalEvidence!, targetMentioned: false, gateText: '/bot answer', ...patch,
      };
      return (await admit(trigger, mode(true, wsSettings))).rejection;
    };
    expect(await ask(owner)).toBeUndefined();
    expect(await ask(owner, { addressesSomebodyElse: true })).toBe('personal_gate_mention_required');
    expect(await ask(owner, { gateText: 'answer' })).toBe('personal_gate_mention_required');
    expect(await ask(colleague)).toBe('personal_gate_mention_required');
    // Nor does it accept this Bot's copy once the plugin is set to read groups,
    // so history recovery must not take such a question on either.
    for (const inboundTransport of ['auto', 'plugin'] as const) {
      wsSettings.inboundTransport = inboundTransport;
      expect(await ask(owner)).toBe('personal_inbound_changed');
    }
  });

  it('rejects a partially matching owner identity with a conflicting secondary ID', async () => {
    const conflictOwner = {
      senderType: 'user' as const,
      openId: 'ou_owner_a',
      userId: 'wrong-user',
      isSelf: true,
    };
    const result = await admit(
      nativeGroupTrigger(conflictOwner, { prefixedRequest: true }),
      mode(true, {
        ...settings,
        targets: [{ openId: 'ou_owner_a', userId: 'owner-user' }],
      }),
      bridgeInbound,
    );
    expect(result.rejection).toBe('personal_native_group_changed');
  });

  it('revalidates the explicit prefix against the live policy and rejects forwards', async () => {
    const drifted = await admit(
      nativeGroupTrigger(owner, { prefixedRequest: true }),
      mode(true, { ...settings, triggerPrefixes: ['/other'] }),
      bridgeInbound,
    );
    expect(drifted.rejection).toBe('personal_gate_prefix_required');

    const forwarded = await admit(
      nativeGroupTrigger(owner, { prefixedRequest: true, forwarded: true }),
      mode(true, settings),
      bridgeInbound,
    );
    expect(forwarded.rejection).toBe('personal_gate_chat_not_allowed');
  });
});

describe('requireMention in a group without the Bot, from polling to the final send', () => {
  const owner = { openId: 'ou_owner_a', unionId: 'on_owner_a', name: 'Owner' };
  const ownerMention = [{ id: owner.openId, id_type: 'open_id', key: '@_user_1', name: owner.name }];
  const colleagueMention = [{ id: 'ou_other', id_type: 'open_id', key: '@_user_1', name: 'Other' }];
  type Case = {
    requireMention: boolean;
    inboundTransport?: 'auto';
    sender: string;
    text: string;
    mentions?: unknown[];
    /** Rich-post body, sent instead of the plain text. */
    post?: unknown[][];
    external?: boolean;
    allowExternal?: boolean;
  };

  function modeFor({ requireMention, inboundTransport, allowExternal }: Case) {
    return composeEffectiveSubstituteMode('cli_a', undefined, {
      enabled: true, targetBotAppId: 'cli_a', targets: [owner], transport: 'platform',
      enableGroup: true, triggerPrefixes: ['/bot'], requireMention, allowExternal: allowExternal === true,
      ...(inboundTransport ? { inboundTransport } : {}),
    })!;
  }

  /** Everything real except Lark itself: poller, admission, the daemon's own
   * re-check and the last authority check before the answer is posted. */
  async function ask(input: Case, options: { pluginCopyFirst?: true } = {}) {
    const current = modeFor(input);
    const dir = mkdtempSync(join(tmpdir(), 'botmux-native-mention-'));
    const store = new PersonalSubstituteNativeP2pStore(dir, 'group');
    const triggers: SubstituteTrigger[] = [];
    const handle = async (_data: unknown, ctx: any) => {
      triggers.push(ctx.substituteTrigger);
      ctx.ingressAdmission.admitted = true;
    };
    const delivery = createPersonalSubstituteInboundDelivery({
      larkAppId: 'cli_a', resolveMode: () => current, ownsSession: () => false,
      handleNewTopic: handle, handleThreadReply: handle,
      admissionDeps: {
        dedup: new PersonalSubstituteMessageDedupLedger(), now: () => NOW, isKnownOwnerEcho: () => false,
      },
    });
    const settled = new Set<string>();
    const item = {
      message_id: 'om_question', chat_id: 'oc_chat', msg_type: input.post ? 'post' : 'text', create_time: String(NOW + 1),
      sender: { id: input.sender, id_type: 'open_id', sender_type: 'user' },
      body: { content: JSON.stringify(input.post ? { title: '', content: input.post } : { text: input.text }) }, mentions: input.mentions ?? [],
    };
    const scopes = ['im:chat:read', ...GROUP_MSG_GET_AS_USER_OAUTH_SCOPES, 'im:message.reactions:write_only'];
    const poller = new PersonalSubstituteNativeGroupPoller({
      larkAppId: 'cli_a', readMode: () => current, store,
      bot: () => ({ larkAppId: 'cli_a', larkAppSecret: 'fixture-secret', brand: 'feishu' }),
      membership: { snapshot: async () => new Set<string>() } as any,
      deliver: async (message, context) => {
        // The plugin reads as the same person and may see the message first.
        if (options.pluginCopyFirst) await delivery(message, { pluginId: 'reader' });
        await delivery(message, context as any);
      },
      get: (async (urlText: string) => ({ status: 200, json: { code: 0, data: {
        items: new URL(urlText).pathname.endsWith('/chats')
          ? [{ chat_id: 'oc_chat', chat_mode: 'group', external: input.external === true }] : [item],
        has_more: false,
      } } })) as any,
      checkScopes: () => ({ state: 'ready', grantedScopes: scopes, missingScopes: [] }),
      resolveToken: async () => ({ accessToken: 'fixture-user-token', scopes }) as any,
      probeCapabilities: async () => ({
        bound: true, endpointDeployed: true, sendAsUserSupported: true, larkUserScopesStatus: 'known',
        userAuthorizedSendAsUser: true, readGroupAsUserSupported: true, readP2pAsUserSupported: true,
      }) as any,
      hasPersistedAdmission: () => false,
      hasPersistedSettlement: (_chat, message) => settled.has(message),
      recordPersistedSettlement: (_chat, message) => { settled.add(message); },
      now: () => NOW, minIntervalMs: 10, maxIntervalMs: 20,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    });
    poller.start();
    try {
      await vi.waitFor(() => expect(settled.has('om_question')).toBe(true), { timeout: 4_000, interval: 5 });
    } finally {
      await poller.stop();
      rmSync(dir, { recursive: true, force: true });
    }
    if (triggers.length === 0) return { admitted: false as const };
    expect(triggers).toHaveLength(1);
    const daemon = await admit(triggers[0]!, current, { personalBridgeInbound: true });
    expect(daemon.rejection).toBeUndefined();
    const source = daemon.trigger.ownerPolicy!.personalBridge!.source!;
    const post = vi.fn(async () => ({ status: 200, json: { code: 0, data: { message_id: 'om_answer' } } }));
    const receipt = await sendSubstituteOwnerFinal({
      bot: {
        larkAppId: 'cli_a', larkAppSecret: 'unused',
        substituteMode: { replyAsOwner: true, targets: current.targets },
      },
      global: { plugins: [], personalSubstitute: current.personalSubstitute },
      sessionId: 'session_mention', chatId: 'oc_chat', target: source.replyTarget!,
      text: 'answer', clientRequestId: `mention-${JSON.stringify(input)}`, ownerPolicy: daemon.trigger.ownerPolicy,
      // A worker effect owns the receipt, so cases do not share a delivery journal.
      effectHooks: { beforeProviderEffect() {}, providerRequestStarted() {}, providerRequestNotDelivered() {} },
      platform: {
        requestGrant: async () => ({ ok: true as const, value: {
          tool: 'lark-cli' as const, unionId: owner.unionId, expiresAt: Date.now() + 60_000,
          variables: { LARKSUITE_CLI_APP_ID: 'cli_platform', LARKSUITE_CLI_USER_ACCESS_TOKEN: 'fixture' },
          grantedScopes: ['im:message.send_as_user'],
        } }),
        post,
      },
    });
    expect(post).toHaveBeenCalledOnce();
    return { admitted: true as const, prompt: triggers[0]!.promptText, receipt, trigger: daemon.trigger };
  }

  const people = [{ who: 'the owner', sender: owner.openId }, { who: 'a colleague', sender: 'ou_colleague' }];
  const transports = [{ inbound: 'the default inbound' }, { inbound: 'auto inbound', inboundTransport: 'auto' as const }];
  const matrix = transports.flatMap(transport => people.map(person => ({ ...transport, ...person })));

  it.each(matrix)('answers $who without the mention when it is off ($inbound)', async ({ sender, inboundTransport }) => {
    await expect(ask({ requireMention: false, sender, inboundTransport, text: '/bot hello' }))
      .resolves.toMatchObject({ admitted: true, prompt: 'hello', receipt: { messageId: 'om_answer' } });
  });

  it.each(transports)('binds only colleagues when it is on ($inbound)', async ({ inboundTransport }) => {
    await expect(ask({ requireMention: true, sender: owner.openId, inboundTransport, text: '/bot hello' }))
      .resolves.toMatchObject({ admitted: true, prompt: 'hello', receipt: { messageId: 'om_answer' } });
    await expect(ask({ requireMention: true, sender: 'ou_colleague', inboundTransport, text: '/bot hello' }))
      .resolves.toEqual({ admitted: false });
  });

  it.each(transports.flatMap(entry => [true, false].map(requireMention => ({ ...entry, requireMention }))))(
    'never answers the owner speaking to somebody else or without the prefix when requireMention=$requireMention ($inbound)',
    async ({ inboundTransport, requireMention }) => {
      const say = { requireMention, sender: owner.openId, inboundTransport };
      const everyone = { tag: 'at', user_id: 'all', user_name: 'Everyone' };
      for (const message of [
        { text: 'hello' },
        { text: '@_user_1 /bot hello', mentions: colleagueMention },
        { text: '@_user_1 @_user_2 /bot hello', mentions: [...colleagueMention, { ...ownerMention[0]!, key: '@_user_2' }] },
        { text: '@_user_1 @_user_2 /bot hello', mentions: [
          { ...colleagueMention[0]!, name: 'Same' }, { ...ownerMention[0]!, key: '@_user_2', name: 'Same' },
        ] },
        { text: '', post: [[{ tag: 'at', user_id: 'ou_other' },
          { tag: 'at', user_id: owner.openId, user_name: owner.name }, { tag: 'text', text: ' /bot hello' }]] },
        { text: '', mentions: colleagueMention,
          post: [[{ tag: 'at', user_id: '@_user_1', user_name: 'Other' }, { tag: 'text', text: ' /bot hello' }]] },
        // Lark may list neither the person nor a display name for a post.
        { text: '', post: [[{ tag: 'at', user_id: 'ou_other' }, { tag: 'text', text: ' /bot hello' }]] },
        { text: '', post: [[everyone, { tag: 'text', text: ' /bot hello' }]] },
        { text: '', mentions: ownerMention, post: [[everyone, { tag: 'at', user_id: 'ou_other', user_name: 'Other' },
          { tag: 'at', user_id: '@_user_1' }, { tag: 'text', text: ' /bot hello' }]] },
      ]) await expect(ask({ ...say, ...message })).resolves.toEqual({ admitted: false });
      await expect(ask({ ...say, text: '', post: [[{ tag: 'text', text: '/bot hello ' },
        { tag: 'at', user_id: 'ou_other', user_name: 'Other' }]] })).resolves.toMatchObject({ admitted: true });
      await expect(ask({ ...say, text: '', post: [[{ tag: 'at', user_id: owner.openId }, { tag: 'text', text: ' /bot hello' }]] }))
        .resolves.toMatchObject({ admitted: true, prompt: 'hello' });
      await expect(ask({ ...say, text: '', mentions: ownerMention,
        post: [[everyone, { tag: 'at', user_id: '@_user_1' }, { tag: 'text', text: ' /bot hello' }]] }))
        .resolves.toMatchObject({ admitted: true, prompt: 'hello' });
      // Native text may omit the broadcast row and retain only the owner key.
      for (const opening of ['@_all', '@所有人']) {
        await expect(ask({ ...say, text: `${opening} @_user_1 /bot hello`, mentions: ownerMention }))
          .resolves.toMatchObject({ admitted: true, prompt: 'hello' });
      }
    },
  );

  it.each(matrix.flatMap(entry => [true, false].map(requireMention => ({ ...entry, requireMention }))))(
    'answers $who with the mention when requireMention=$requireMention ($inbound)',
    async ({ sender, inboundTransport, requireMention }) => {
      await expect(ask({
        requireMention, sender, inboundTransport, text: '@_user_1 /bot hello', mentions: ownerMention,
      })).resolves.toMatchObject({ admitted: true, prompt: 'hello', receipt: { messageId: 'om_answer' } });
    },
  );

  it.each(matrix)('still requires the prefix from $who when the mention is off ($inbound)', async ({ sender, inboundTransport }) => {
    await expect(ask({ requireMention: false, sender, inboundTransport, text: 'hello' }))
      .resolves.toEqual({ admitted: false });
    await expect(ask({ requireMention: false, sender, inboundTransport, text: '@_user_1 hello', mentions: ownerMention }))
      .resolves.toEqual({ admitted: false });
  });

  it('answers a mentionless question that the plugin saw and declined first', async () => {
    await expect(ask({ requireMention: false, inboundTransport: 'auto', sender: 'ou_colleague', text: '/bot hello' },
      { pluginCopyFirst: true })).resolves.toMatchObject({ admitted: true, prompt: 'hello' });
    await expect(ask({ requireMention: true, inboundTransport: 'auto', sender: 'ou_colleague', text: '/bot hello' },
      { pluginCopyFirst: true })).resolves.toEqual({ admitted: false });
  });

  it('answers the owner once when the plugin and the poller both deliver the question', async () => {
    for (const requireMention of [true, false]) {
      await expect(ask({ requireMention, inboundTransport: 'auto', sender: owner.openId, text: '/bot hello' },
        { pluginCopyFirst: true })).resolves.toMatchObject({ admitted: true, prompt: 'hello' });
    }
  });

  it('leaves a question that opens with somebody else\'s mention to that person', async () => {
    await expect(ask({
      requireMention: false, inboundTransport: 'auto', sender: 'ou_colleague',
      text: '@_user_1 /bot hello', mentions: colleagueMention,
    })).resolves.toEqual({ admitted: false });
  });

  it('keeps external and guest limits when the mention is off', async () => {
    const question = { requireMention: false, sender: 'ou_colleague', text: '/bot hello', external: true };
    await expect(ask(question)).resolves.toEqual({ admitted: false });
    const allowed = await ask({ ...question, allowExternal: true });
    expect(allowed).toMatchObject({ admitted: true, prompt: 'hello' });
    expect(allowed.trigger!.readOnly).toMatchObject({ external: true });
    expect(allowed.trigger!.sessionLane).not.toBe('unrestricted');
  });
});
