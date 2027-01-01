import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createPersonalSubstituteInboundDelivery,
  PersonalSubstituteMessageDedupLedger,
} from '../src/core/personal-substitute-inbound.js';
import {
  composeEffectiveSubstituteMode,
  isPersonalSubstituteOwnerSender,
  personalSubstituteTrustAdmission,
  type EffectivePersonalSubstituteMode,
} from '../src/core/personal-substitute-runtime.js';
import {
  botReadOnlySessionLaneMatches,
  botReadOnlySessionRoutingAnchor,
  botReadOnlyTurnDecision,
  freezeBotReadOnlySessionPolicy,
} from '../src/core/bot-read-only-admission.js';
import { resolveRoutingBotReadOnly, substituteRoutingReadOnly, substituteTurnRestricted } from '../src/core/bot-read-only-routing.js';
import {
  substituteReadOnlySessionAdmission,
  substituteReadOnlySupportReason,
} from '../src/core/substitute-mode-policy.js';
import { resolveBotCodexRpcInput } from '../src/services/codex-rpc-input-policy.js';
import { guestGuardSupport } from '../src/core/guest-guard/support.js';
import {
  legacyPersonalSubstituteOwnerOnlyForScene,
  personalSubstituteSessionLaneForTurn,
} from '../src/core/personal-substitute-session-lane.js';
import { createSubstituteChatTrustResolver } from '../src/services/substitute-chat-trust.js';
import * as sessionStore from '../src/services/session-store.js';
import {
  getBot,
  getStrictOwnerOpenId,
  registerBot,
  __testOnly_resetBotRegistry,
} from '../src/bot-registry.js';
import type { ImUserBridgeInboundMessage } from '../src/core/plugins/im-user-bridge/protocol.js';
import { storedRuntimeSessionAnchorId, type DaemonSession } from '../src/core/types.js';
import type { BotConfig } from '../src/bot-registry.js';
import { loadDaemonFunction } from './helpers/daemon-function-harness.js';

const APP = 'cli_readonly_inbound';
const OWNER = 'ou_twin_owner';
const COLLEAGUE = 'ou_colleague';

let dataDir: string;

function personalConfig(patch: Record<string, unknown> = {}) {
  return {
    enabled: true,
    targetBotAppId: APP,
    transport: 'platform',
    inboundTransport: 'plugin',
    enableDm: true,
    readOnlyTools: true,
    triggerPrefixes: ['/bot'],
    targets: [{ openId: OWNER, name: 'Owner' }],
    ...patch,
  };
}

function mode(patch: Record<string, unknown> = {}): EffectivePersonalSubstituteMode {
  return composeEffectiveSubstituteMode(
    APP,
    undefined,
    personalConfig(patch) as any,
    getBot(APP).config as Pick<BotConfig, 'larkAppId' | 'guestToolPolicy'>,
  ) as EffectivePersonalSubstituteMode;
}

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'botmux-readonly-inbound-'));
  const state = registerBot({
    larkAppId: APP,
    larkAppSecret: 'fixture-secret',
    cliId: 'claude-code',
    brand: 'feishu',
    sandbox: 'readonly',
    allowedUsers: [OWNER],
    defaultWorkingDir: dataDir,
  } as BotConfig);
  state.resolvedAllowedUsers = [OWNER];
});

afterEach(() => {
  __testOnly_resetBotRegistry();
  rmSync(dataDir, { recursive: true, force: true });
});

let seq = 0;
function uniqueIds() {
  seq += 1;
  return {
    eventId: `evt-${seq}`,
    messageId: `om_${seq}`,
  };
}

function dmMessage(
  senderOpenId: string,
  options: { native?: boolean; selfChat?: boolean } = {},
): ImUserBridgeInboundMessage {
  const ids = uniqueIds();
  const chatId = senderOpenId === OWNER ? 'oc_owner_self' : 'oc_colleague_dm';
  const self = senderOpenId === OWNER;
  return {
    eventId: ids.eventId,
    providerMessageId: ids.messageId,
    openMessageId: ids.messageId,
    chatId,
    providerChatId: chatId,
    openChatId: chatId,
    chatType: 'p2p',
    chatMode: 'direct',
    isExternal: false,
    sender: { senderType: 'user', openId: senderOpenId, isSelf: self },
    mentions: [],
    text: '/bot 帮我查下状态',
    hasAttachments: false,
    createdAtMs: Date.now(),
    ...(options.selfChat || (options.native && self)
      ? { ownerSelfChat: { chatId, peerOpenId: senderOpenId } }
      : {}),
    ...(options.native || !self
      ? { p2pPeer: { chatId, peerOpenId: senderOpenId, isOwnerSelfChat: self, isExternal: false as const } }
      : {}),
  };
}

function groupMessage(senderOpenId: string): ImUserBridgeInboundMessage {
  const ids = uniqueIds();
  return {
    eventId: ids.eventId,
    providerMessageId: ids.messageId,
    openMessageId: ids.messageId,
    chatId: 'oc_unified_group',
    providerChatId: 'oc_unified_group',
    openChatId: 'oc_unified_group',
    chatType: 'group',
    chatMode: 'group',
    isExternal: false,
    sender: { senderType: 'user', openId: senderOpenId, isSelf: senderOpenId === OWNER },
    mentions: [{ openId: OWNER, name: 'Owner', isSelf: true }],
    text: '@Owner /bot 查一下',
    hasAttachments: false,
    createdAtMs: Date.now(),
  };
}

interface CapturedTurn {
  data: any;
  ctx: any;
}

interface DeliverOptions {
  ownsSession?: (anchor: string) => boolean;
  handleNewTopic?: (data: any, ctx: any) => Promise<void>;
  handleThreadReply?: (data: any, ctx: any) => Promise<void>;
  dedup?: PersonalSubstituteMessageDedupLedger;
}

async function deliver(
  message: ImUserBridgeInboundMessage,
  context?: Record<string, unknown>,
  modePatch: Record<string, unknown> = {},
  options: DeliverOptions = {},
): Promise<CapturedTurn> {
  let captured: CapturedTurn | undefined;
  const captureNewTopic = async (data: any, ctx: any) => {
    captured = { data, ctx };
    await options.handleNewTopic?.(data, ctx);
  };
  const captureThreadReply = async (data: any, ctx: any) => {
    captured = { data, ctx };
    await options.handleThreadReply?.(data, ctx);
  };
  const deliver = createPersonalSubstituteInboundDelivery({
    larkAppId: APP,
    resolveMode: () => mode(modePatch),
    ownsSession: options.ownsSession ?? (() => false),
    handleThreadReply: captureThreadReply,
    handleNewTopic: options.handleNewTopic ? captureNewTopic : async (data, ctx) => {
      captured = { data, ctx };
      ctx.ingressAdmission!.admitted = true;
    },
    admissionDeps: {
      dedup: options.dedup ?? new PersonalSubstituteMessageDedupLedger(),
      isKnownOwnerEcho: () => false,
    },
  });
  await deliver(message, context as any);
  if (!captured) throw new Error('delivery did not reach daemon ingress');
  return captured;
}

/** Execute the real daemon gate extracted from src/daemon.ts with the live
 * registry and explicit trust/policy dependencies. */
function loadAdmissionGate(options: {
  resolveMode?: () => EffectivePersonalSubstituteMode | undefined;
  trustResolver?: any;
} = {}) {
  const trustResolver = options.trustResolver ?? vi.fn(async () => ({ external: false, trust: 'internal' }));
  const scope: Record<string, unknown> = {
    botReadOnlyTurnDecision,
    botReadOnlySessionLaneMatches,
    substituteTurnRestricted,
    substituteReadOnlySupportReason,
    guestGuardSupport,
    substituteReadOnlySessionAdmission,
    resolveBotCodexRpcInput,
    resolveSubstituteChatTrust: trustResolver,
    resolveEffectiveSubstituteMode: options.resolveMode ?? (() => mode()),
    isPersonalSubstituteOwnerSender,
    personalSubstituteTrustAdmission,
    legacyPersonalSubstituteOwnerOnlyForScene,
    personalSubstituteSessionLaneForTurn,
    getBot,
    getStrictOwnerOpenId,
    config: { codexRpcInputDefault: false },
  };
  scope.restrictedLaneUnsupportedReason = loadDaemonFunction('restrictedLaneUnsupportedReason', scope);
  scope.resolveDaemonBotReadOnly = loadDaemonFunction('resolveDaemonBotReadOnly', scope);
  const validate = loadDaemonFunction('validateBotReadOnlyAdmission', scope);
  const validateBare = loadDaemonFunction('validateBarePersonalSubstituteAdmission', scope);
  const validateTrust = loadDaemonFunction('validateCurrentReadOnlySessionTrust', scope);
  return {
    resolve: scope.resolveDaemonBotReadOnly as (
      ctx: any,
      substituteReadOnly: boolean,
      trigger?: any,
    ) => any,
    validate,
    validateBare,
    validateTrust,
    trustResolver,
  };
}

/** Mirror prepareSubstituteModeAdmission's trigger mutation for an admitted
 * internal trust turn. Guest turns carry the read-only policy; owner internal
 * turns do not (strict-owner exemption). */
function prepareTriggerLikeDaemon(ctx: any) {
  if (ctx.botReadOnly?.readOnly === true) {
    ctx.substituteTrigger.readOnly = {
      external: false,
      trust: 'internal',
      source: 'im-user-bridge',
    };
  }
}

describe('personal substitute inbound fills Bot read-only routing evidence', () => {
  it('freezes the read-only decision for a non-owner native-P2P visitor', async () => {
    const { ctx } = await deliver(
      dmMessage(COLLEAGUE, { native: true }),
      { nativeP2p: true, self: { openId: OWNER } },
    );
    expect(ctx.botReadOnly).toMatchObject({ active: true, readOnly: true, lane: 'read-only' });
    expect(ctx.botReadOnlySender).toEqual({ openId: COLLEAGUE, senderType: 'user' });
    expect(ctx.nativeP2pSubstituteInbound).toBe(true);
  });

  it('freezes the owner-exempt unrestricted decision for native owner DMs', async () => {
    const { ctx } = await deliver(
      dmMessage(OWNER, { native: true }),
      { nativeP2p: true, self: { openId: OWNER } },
    );
    expect(ctx.botReadOnly).toMatchObject({
      active: true,
      readOnly: false,
      lane: 'unrestricted',
      ownerOpenId: OWNER,
    });
    expect(ctx.botReadOnlySender).toEqual({ openId: OWNER, senderType: 'user' });
  });

  it('keeps the owner self-chat lane unrestricted with explicit self-chat evidence', async () => {
    const { ctx } = await deliver(
      dmMessage(OWNER, { native: true, selfChat: true }),
      { nativeP2p: true, self: { openId: OWNER } },
    );
    expect(ctx.personalSubstituteSessionLane).toBe('owner');
    expect(ctx.botReadOnly).toMatchObject({ readOnly: false, lane: 'unrestricted' });
    const gate = loadAdmissionGate();
    expect(gate.validate(ctx, undefined, ctx.substituteTrigger)).toBeUndefined();
  });

  it('fills the same evidence on the generic bridge group ingress', async () => {
    const { ctx } = await deliver(groupMessage(COLLEAGUE));
    expect(ctx.personalBridgeInbound).toBe(true);
    expect(ctx.nativeP2pSubstituteInbound).toBeUndefined();
    expect(ctx.botReadOnly).toMatchObject({ active: true, readOnly: true, lane: 'read-only' });
    expect(ctx.botReadOnlySender).toEqual({ openId: COLLEAGUE, senderType: 'user' });
  });

  it('keeps legacy sandbox readonly evidence on native group ingress', async () => {
    const { ctx } = await deliver(
      groupMessage(COLLEAGUE),
      { nativeGroup: true, self: { openId: OWNER } },
      // Native group is deliberately unavailable on the explicit plugin lane.
      { inboundTransport: undefined },
    );
    expect(ctx.nativeGroupSubstituteInbound).toBe(true);
    expect(ctx.botReadOnly).toMatchObject({ active: true, readOnly: true, lane: 'read-only' });
    expect(ctx.botReadOnlySender).toEqual({ openId: COLLEAGUE, senderType: 'user' });
    prepareTriggerLikeDaemon(ctx);
    const gate = loadAdmissionGate();
    expect(gate.validate(ctx, undefined, ctx.substituteTrigger)).toBeUndefined();
  });

  it('does not mark an owner bridge turn read-only under the legacy sandbox floor', async () => {
    const { ctx } = await deliver(groupMessage(OWNER));
    expect(ctx.botReadOnly).toMatchObject({ readOnly: false, lane: 'unrestricted' });
  });

  it('validates a migrated tiered bare owner command only on the owner lane', async () => {
    const gate = loadAdmissionGate({
      resolveMode: () => mode({ legacyUniqueOwnerRequired: true, enableDm: false }),
    });
    const ctx = {
      larkAppId: APP,
      chatId: 'oc_bare_legacy_owner',
      personalSubstituteSessionLane: 'owner',
      personalSubstituteTrust: { external: false, trust: 'internal' },
      botReadOnlySender: { openId: OWNER, senderType: 'user' },
    };
    await expect(gate.validateBare(ctx)).resolves.toBeUndefined();
    ctx.personalSubstituteSessionLane = 'unrestricted';
    await expect(gate.validateBare(ctx)).resolves.toBe('personal_policy_changed');
  });

  it('passes the real daemon admission gate for unchanged legacy readonly config', async () => {
    const gate = loadAdmissionGate();
    const cases: Array<{ label: string; message: ImUserBridgeInboundMessage; context?: Record<string, unknown> }> = [
      { label: 'native guest', message: dmMessage(COLLEAGUE, { native: true }), context: { nativeP2p: true, self: { openId: OWNER } } },
      { label: 'native owner', message: dmMessage(OWNER, { native: true }), context: { nativeP2p: true, self: { openId: OWNER } } },
      { label: 'bridge guest', message: groupMessage(COLLEAGUE) },
      { label: 'bridge owner', message: groupMessage(OWNER) },
    ];
    for (const c of cases) {
      const { ctx } = await deliver(c.message, c.context);
      prepareTriggerLikeDaemon(ctx);
      expect(gate.validate(ctx, undefined, ctx.substituteTrigger), c.label).toBeUndefined();
      const ds = {
        session: { readOnlySessionLane: ctx.botReadOnly?.lane ?? 'unrestricted' },
      } as unknown as DaemonSession;
      expect(gate.validate(ctx, ds, ctx.substituteTrigger), `${c.label} existing lane`).toBeUndefined();
    }
  });

  it('freezes the read-only session lane from the routing decision', () => {
    const decision = resolveRoutingBotReadOnly(APP, COLLEAGUE, 'user', true, true);
    const session: { readOnlySessionLane?: string } = {};
    freezeBotReadOnlySessionPolicy(session as any, decision);
    expect(session.readOnlySessionLane).toBe('read-only');
    expect(botReadOnlySessionLaneMatches(session.readOnlySessionLane as any, decision!.lane)).toBe(true);
  });

  it.each([
    ['native guest', COLLEAGUE],
    ['native owner', OWNER],
  ] as const)('keeps continuation on the restored bot-readonly anchor (%s)', async (_label, sender) => {
    sessionStore.init(APP);
    const dedup = new PersonalSubstituteMessageDedupLedger();
    let restoredAnchor: string | undefined;
    let newTopicCount = 0;
    const threadReply = vi.fn(async () => {});
    const handleNewTopic = vi.fn(async (_data: unknown, ctx: any) => {
      newTopicCount += 1;
      ctx.ingressAdmission.admitted = true;
      const session = sessionStore.createSession(
        ctx.chatId,
        ctx.anchor,
        'readonly inbound regression',
        ctx.chatType,
        ctx.scope,
        {
          source: 'test',
          substituteTrigger: ctx.substituteTrigger,
          botReadOnly: ctx.botReadOnly,
          personalSubstituteSessionLane: ctx.personalSubstituteSessionLane,
        } as any,
      );
      // Simulate daemon restart: reopen the durable store and derive the key
      // from the persisted lane, without carrying the in-memory ctx anchor.
      sessionStore.init(APP);
      const restored = sessionStore.getSession(session.sessionId);
      expect(restored).toBeDefined();
      restoredAnchor = storedRuntimeSessionAnchorId(restored!);
    });
    const context = { nativeP2p: true, self: { openId: OWNER } };
    const options = {
      ownsSession: (anchor: string) => anchor === restoredAnchor,
      handleNewTopic,
      handleThreadReply: threadReply,
      dedup,
    };

    const first = await deliver(dmMessage(sender, { native: true }), context, {}, options);
    expect(restoredAnchor).toBe(
      botReadOnlySessionRoutingAnchor(first.ctx.anchor, first.ctx.botReadOnly.lane),
    );
    // An ordinary native direct-P2P follow-up has no root. It must still reuse
    // the durable chat-scoped lane after a restart instead of opening a session.
    const followup = dmMessage(sender, { native: true });
    const second = await deliver(followup, context, {}, options);

    expect(newTopicCount).toBe(1);
    expect(threadReply).toHaveBeenCalledTimes(1);
    expect(second.ctx.runtimeRoutingAnchor).toBe(restoredAnchor);
  });
});

describe('explicit guestToolPolicy owns the personal lane', () => {
  it.each(['readonly', 'off'] as const)('leaves Bot sandbox evidence out for %s', async policy => {
    getBot(APP).config.guestToolPolicy = policy;
    const { ctx } = await deliver(
      dmMessage(COLLEAGUE, { native: true }),
      { nativeP2p: true, self: { openId: OWNER } },
    );
    expect(ctx.botReadOnly).toBeUndefined();
    expect(ctx.botReadOnlySender).toBeUndefined();
    const gate = loadAdmissionGate();
    expect(gate.validate(ctx, undefined, ctx.substituteTrigger)).toBeUndefined();
    delete getBot(APP).config.guestToolPolicy;
  });

  it('keeps the substitute trust marker available for explicit readonly', () => {
    getBot(APP).config.guestToolPolicy = 'readonly';
    expect(resolveRoutingBotReadOnly(APP, COLLEAGUE, 'user', true, true)).toBeUndefined();
    const admission = substituteReadOnlySessionAdmission(
      { schemaVersion: 1, external: false, trust: 'internal', source: 'im-user-bridge' },
      { external: false, trust: 'internal', source: 'im-user-bridge' },
    );
    expect(admission.ok).toBe(true);
    delete getBot(APP).config.guestToolPolicy;
  });
});

describe('session birth freezes personal lanes consistently with daemon admission', () => {
  /** Run the real session-store birth with the exact intent the daemon passes
   * after inbound admission, then reopen the store to read the durable row. */
  async function birthFromCtx(ctx: any) {
    sessionStore.init(APP);
    const created = sessionStore.createSession(
      ctx.chatId,
      ctx.anchor,
      'personal lane birth regression',
      ctx.chatType,
      ctx.scope,
      {
        source: 'test',
        substituteTrigger: ctx.substituteTrigger,
        botReadOnly: ctx.botReadOnly,
        personalSubstituteSessionLane: ctx.personalSubstituteSessionLane,
        personalSubstituteTrust: ctx.personalSubstituteTrust,
      } as any,
    );
    sessionStore.init(APP);
    const restored = sessionStore.getSessionFresh(created.sessionId);
    expect(restored).toBeDefined();
    return restored!;
  }

  it('does not stamp the legacy Bot readonly floor on an owner native P2P turn with an explicit guestToolPolicy', async () => {
    getBot(APP).config.guestToolPolicy = 'readonly';
    let born: any;
    try {
      await deliver(dmMessage(OWNER, { native: true }), { nativeP2p: true, self: { openId: OWNER } }, {}, {
        handleNewTopic: async (_data, ctx) => {
          // The incident shape: lane lives on the trigger, not the bare-command field.
          expect(ctx.botReadOnly).toBeUndefined();
          expect(ctx.personalSubstituteSessionLane).toBe('unrestricted');
          expect(ctx.substituteTrigger.personalSubstitute).toBe(true);
          expect(ctx.substituteTrigger.sessionLane).toBe('unrestricted');
          expect(ctx.substituteTrigger.readOnly).toBeUndefined();
          born = await birthFromCtx(ctx);
        },
      });
      expect(born).toBeDefined();
      expect(born.personalSubstituteSessionLane).toBe('unrestricted');
      expect(born.readOnlySessionLane).toBeUndefined();
      expect(born.substituteReadOnly).toBeUndefined();
    } finally {
      delete getBot(APP).config.guestToolPolicy;
    }
  });

  it('does not synthesize a Bot-readonly lane for explicit-policy personal guests', async () => {
    getBot(APP).config.guestToolPolicy = 'readonly';
    let born: any;
    try {
      await deliver(groupMessage(COLLEAGUE), undefined, {}, {
        handleNewTopic: async (_data, ctx) => {
          expect(ctx.botReadOnly).toBeUndefined();
          // prepareSubstituteModeAdmission freezes the authenticated bridge trust
          // onto the trigger before session birth.
          ctx.substituteTrigger.readOnly = {
            external: false,
            trust: 'internal',
            source: 'im-user-bridge',
          };
          born = await birthFromCtx(ctx);
        },
      });
      expect(born.personalSubstituteSessionLane).toBe('read-only');
      // The explicit guestToolPolicy owns the lane; only the trust marker is frozen.
      expect(born.readOnlySessionLane).toBeUndefined();
      expect(born.substituteReadOnly).toMatchObject({
        schemaVersion: 1,
        external: false,
        trust: 'internal',
        source: 'im-user-bridge',
      });
    } finally {
      delete getBot(APP).config.guestToolPolicy;
    }
  });

  it.each([
    ['plugin bridge group', groupMessage(COLLEAGUE), undefined, {}],
    ['native group', groupMessage(COLLEAGUE), { nativeGroup: true, self: { openId: OWNER } }, { inboundTransport: undefined }],
  ] as const)(
    'keeps im-user-bridge provenance on the legacy sandbox readonly floor for bridge guests (%s)',
    async (_label, message, context, modePatch) => {
      let captured: any;
      await deliver(message as any, context as any, modePatch as any, {
        handleNewTopic: async (_data, ctx) => {
          captured = await birthFromCtx(ctx);
        },
      });
      expect(captured.personalSubstituteSessionLane).toBe('read-only');
      expect(captured.readOnlySessionLane).toBe('read-only');
      expect(captured.substituteReadOnly).toMatchObject({
        schemaVersion: 1,
        external: false,
        trust: 'internal',
        source: 'im-user-bridge',
      });
    },
  );

  it('derives external bridge trust when the Bot cannot see the human chat', async () => {
    let captured: any;
    await deliver(groupMessage(COLLEAGUE), undefined, {}, {
      handleNewTopic: async (_data, ctx) => {
        // Bridge evidence is the authenticated ingress fact; session-store must
        // not fall back to a Bot OpenAPI probe or an internal marker.
        ctx.substituteTrigger.personalEvidence.bridge.external = true;
        captured = await birthFromCtx(ctx);
      },
    });
    expect(captured.substituteReadOnly).toMatchObject({
      schemaVersion: 1,
      external: true,
      trust: 'external',
      source: 'im-user-bridge',
    });
  });
});

describe('Bot policy drift during async admission stays fail-closed', () => {
  it('refuses a sandbox readonly -> unrestricted flip after routing froze the decision', async () => {
    const { ctx } = await deliver(
      dmMessage(COLLEAGUE, { native: true }),
      { nativeP2p: true, self: { openId: OWNER } },
    );
    prepareTriggerLikeDaemon(ctx);
    const gate = loadAdmissionGate();
    // Simulate the live Bot config edit landing while the trust await is in flight.
    await Promise.resolve();
    getBot(APP).config.sandbox = false;
    try {
      expect(gate.validate(ctx, undefined, ctx.substituteTrigger)).toBe('bot_readonly_policy_changed');
    } finally {
      getBot(APP).config.sandbox = 'readonly';
    }
  });

  it('refuses an explicit guestToolPolicy introduction after routing froze the legacy floor', async () => {
    const { ctx } = await deliver(
      dmMessage(COLLEAGUE, { native: true }),
      { nativeP2p: true, self: { openId: OWNER } },
    );
    prepareTriggerLikeDaemon(ctx);
    const gate = loadAdmissionGate();
    getBot(APP).config.guestToolPolicy = 'off';
    try {
      expect(gate.validate(ctx, undefined, ctx.substituteTrigger)).toBe('bot_readonly_policy_changed');
    } finally {
      delete getBot(APP).config.guestToolPolicy;
    }
  });

  it('refuses a lane mismatch against an existing session', async () => {
    const { ctx } = await deliver(
      dmMessage(COLLEAGUE, { native: true }),
      { nativeP2p: true, self: { openId: OWNER } },
    );
    prepareTriggerLikeDaemon(ctx);
    const gate = loadAdmissionGate();
    const ds = { session: { readOnlySessionLane: 'unrestricted' } } as unknown as DaemonSession;
    expect(gate.validate(ctx, ds, ctx.substituteTrigger)).toBe('bot_readonly_session_lane_mismatch');
  });
});

describe('resolveRoutingBotReadOnly parity', () => {
  it('returns undefined when the Bot registry has no entry instead of throwing', () => {
    __testOnly_resetBotRegistry();
    expect(resolveRoutingBotReadOnly('missing-app', 'ou_x', 'user', false, true)).toBeUndefined();
  });

  it('force-restricts when substitute trust is read-only even for the strict owner', () => {
    expect(resolveRoutingBotReadOnly(APP, OWNER, 'user', true, false)).toMatchObject({
      readOnly: true,
      lane: 'read-only',
    });
  });

  it('does not exempt non-user senders', () => {
    expect(botReadOnlyTurnDecision({
      sandbox: 'readonly',
      strictOwnerOpenId: OWNER,
      senderOpenId: OWNER,
      senderType: 'app',
    })).toMatchObject({ readOnly: true, lane: 'read-only' });
  });

  it('only applies the legacy readOnlyTools default to non-personal triggers', () => {
    const mode = { readOnlyTools: true };
    expect(substituteRoutingReadOnly({
      substituteTrigger: { personalSubstitute: true },
      substituteMode: mode,
      personalSubstituteLane: 'unrestricted',
    })).toBe(false);
    expect(substituteRoutingReadOnly({
      substituteTrigger: { personalSubstitute: true },
      substituteMode: mode,
      personalSubstituteLane: 'read-only',
    })).toBe(true);
    expect(substituteRoutingReadOnly({
      substituteTrigger: {},
      substituteMode: mode,
    })).toBe(true);
    expect(substituteRoutingReadOnly({
      substituteMode: mode,
    })).toBe(false);
    expect(substituteRoutingReadOnly({
      personalSubstituteLane: 'read-only',
    })).toBe(true);
  });
});

describe('WS route evidence matches daemon admission', () => {
  type Lane = 'unrestricted' | 'read-only' | 'owner';
  type TriggerKind = 'personal' | 'legacy' | 'bare';

  function routeCase(options: {
    label: string;
    sender?: string;
    lane?: Lane;
    readOnly: boolean;
    triggerKind: TriggerKind;
    external?: boolean;
  }) {
    const botReadOnly = options.readOnly
      ? { active: true as const, readOnly: true as const, lane: 'read-only' as const }
      : {
          active: true as const,
          readOnly: false as const,
          lane: 'unrestricted' as const,
          ownerOpenId: OWNER,
        };
    const ctx: any = {
      larkAppId: APP,
      chatId: 'oc_route_case',
      botReadOnly,
      botReadOnlySender: {
        openId: options.sender ?? OWNER,
        senderType: 'user',
      },
      ...(options.lane ? { personalSubstituteSessionLane: options.lane } : {}),
      ...(options.triggerKind === 'bare' ? {
        personalSubstituteTrust: {
          external: options.external === true,
          trust: options.external ? 'external' : 'internal',
        },
      } : {}),
    };
    let trigger: any;
    if (options.triggerKind === 'personal') {
      trigger = { personalSubstitute: true, sessionLane: options.lane };
      if (options.readOnly) {
        trigger.readOnly = {
          external: options.external === true,
          trust: options.external ? 'external' : 'internal',
        };
      }
    } else if (options.triggerKind === 'legacy') {
      trigger = {};
      if (options.readOnly) {
        trigger.readOnly = { external: false, trust: 'internal' };
      }
    }
    return { ctx, trigger };
  }

  it.each([
    { label: 'internal owner personal turn', triggerKind: 'personal', lane: 'unrestricted', readOnly: false },
    { label: 'internal guest personal turn', triggerKind: 'personal', sender: COLLEAGUE, lane: 'read-only', readOnly: true },
    { label: 'external owner personal turn', triggerKind: 'personal', lane: 'read-only', readOnly: true, external: true },
    { label: 'legacy substitute turn', triggerKind: 'legacy', lane: undefined, readOnly: true },
    { label: 'internal owner bare command', triggerKind: 'bare', lane: 'unrestricted', readOnly: false },
    { label: 'internal guest bare command', triggerKind: 'bare', sender: COLLEAGUE, lane: 'read-only', readOnly: true },
    { label: 'external owner bare command', triggerKind: 'bare', lane: 'read-only', readOnly: true, external: true },
  ] as const)('$label recomputes the same lane and passes admission', options => {
    const { ctx, trigger } = routeCase(options);
    const gate = loadAdmissionGate();
    const substituteReadOnly = trigger?.readOnly !== undefined
      || trigger?.sessionLane === 'read-only'
      || ctx.personalSubstituteSessionLane === 'read-only';
    const current = gate.resolve(ctx, substituteReadOnly, trigger);
    expect(current).toEqual(ctx.botReadOnly);
    expect(gate.validate(ctx, undefined, trigger)).toBeUndefined();
  });

  it('accepts an internal bare command against a matching frozen session lane', () => {
    const { ctx } = routeCase({
      label: 'internal owner bare command',
      triggerKind: 'bare',
      lane: 'read-only',
      readOnly: true,
    });
    const gate = loadAdmissionGate();
    const ds = {
      session: {
        readOnlySessionLane: 'read-only',
        substituteReadOnly: { schemaVersion: 1, external: false, trust: 'internal' },
      },
    } as unknown as DaemonSession;
    expect(gate.validate(ctx, ds, undefined)).toBeUndefined();
  });

  it('fails closed when an external bare command reuses an internal bridge marker', async () => {
    const { ctx } = routeCase({
      label: 'external owner bare command',
      triggerKind: 'bare',
      lane: 'read-only',
      readOnly: true,
      external: true,
    });
    const gate = loadAdmissionGate();
    const ds = {
      larkAppId: APP,
      chatId: 'oc_external_owner_bare_command',
      session: {
        readOnlySessionLane: 'read-only',
        substituteReadOnly: {
          schemaVersion: 1,
          external: false,
          trust: 'internal',
          source: 'im-user-bridge',
        },
      },
    } as unknown as DaemonSession;

    expect(gate.validate(ctx, ds, undefined)).toBe('chat_trust_changed');
    gate.trustResolver.mockResolvedValueOnce({ external: true, trust: 'external' });
    await expect(gate.validateTrust(ds, undefined, ctx)).resolves.toBe('chat_trust_changed');
    expect(gate.trustResolver).toHaveBeenCalledWith(APP, 'oc_external_owner_bare_command');
  });

  it('rejects a read-only bare command aimed at an unrestricted frozen session', () => {
    const { ctx } = routeCase({
      label: 'external owner bare command',
      triggerKind: 'bare',
      lane: 'read-only',
      readOnly: true,
      external: true,
    });
    const gate = loadAdmissionGate();
    const ds = {
      session: { readOnlySessionLane: 'unrestricted' },
    } as unknown as DaemonSession;
    expect(gate.validate(ctx, ds, undefined)).toBe('bot_readonly_session_lane_mismatch');
  });

  it('accepts a bare personal turn only after matching fresh daemon trust evidence', async () => {
    const { ctx } = routeCase({
      label: 'internal owner bare command', triggerKind: 'bare', lane: 'unrestricted', readOnly: false,
    });
    const gate = loadAdmissionGate();
    await expect(gate.validateBare(ctx)).resolves.toBeUndefined();
    expect(gate.trustResolver).toHaveBeenCalledWith(APP, 'oc_route_case', { forceRefresh: true });
  });

  it('rejects stale internal bare evidence when daemon fresh trust is external', async () => {
    const { ctx } = routeCase({
      label: 'internal owner bare command', triggerKind: 'bare', lane: 'unrestricted', readOnly: false,
    });
    const gate = loadAdmissionGate({ resolveMode: () => mode({ allowExternal: true }) });
    gate.trustResolver.mockResolvedValueOnce({ external: true, trust: 'external' });
    await expect(gate.validateBare(ctx)).resolves.toBe('personal_policy_changed');
    expect(gate.trustResolver).toHaveBeenCalledWith(APP, 'oc_route_case', { forceRefresh: true });
  });

  it('rejects a stale bare owner lane after the live personal target changes', async () => {
    const { ctx } = routeCase({
      label: 'internal owner bare command', triggerKind: 'bare', lane: 'unrestricted', readOnly: false,
    });
    const gate = loadAdmissionGate({
      resolveMode: () => mode({ targets: [{ openId: COLLEAGUE, name: 'Replacement' }], readOnlyTools: true }),
    });
    await expect(gate.validateBare(ctx)).resolves.toBe('personal_policy_changed');
  });

  it('rejects an older daemon admission after a newer forced request completes first', async () => {
    let releaseOlder!: (facts: { external: boolean; mode: 'group' }) => void;
    let releaseNewer!: (facts: { external: boolean; mode: 'group' }) => void;
    const fetchFacts = vi.fn()
      .mockImplementationOnce(() => new Promise<{ external: boolean; mode: 'group' }>(resolve => { releaseOlder = resolve; }))
      .mockImplementationOnce(() => new Promise<{ external: boolean; mode: 'group' }>(resolve => { releaseNewer = resolve; }));
    const trustResolver = createSubstituteChatTrustResolver({ fetchFacts, now: () => 0, warn: vi.fn() });
    const gate = loadAdmissionGate({ resolveMode: () => mode({ allowExternal: true }), trustResolver });
    const { ctx } = routeCase({
      label: 'internal owner bare command', triggerKind: 'bare', lane: 'unrestricted', readOnly: false,
    });
    const older = gate.validateBare(ctx);
    const newer = gate.validateBare(ctx);
    expect(fetchFacts).toHaveBeenCalledTimes(2);
    releaseNewer({ external: true, mode: 'group' });
    await expect(newer).resolves.toBe('personal_policy_changed');
    releaseOlder({ external: false, mode: 'group' });
    await expect(older).resolves.toBe('personal_policy_changed');
  });

  it('does not add a trust lookup for an ordinary turn without a personal lane', async () => {
    const gate = loadAdmissionGate();
    await expect(gate.validateBare({ larkAppId: APP, chatId: 'oc_ordinary' })).resolves.toBeUndefined();
    expect(gate.trustResolver).not.toHaveBeenCalled();
  });
});
