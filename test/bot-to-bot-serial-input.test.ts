import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { resolveBotToBotSerialInput } from '../src/core/bot-to-bot-serial-input.js';
import { computeCodexAppSteerable } from '../src/utils/codex-app-steerable.js';
import {
  codexAppFollowUpModeState,
  foreignBotInputWaitsForActiveTurn,
  isSerialGroupInput,
  resolveThreadReplyCodexAppSteerPolicy,
  shouldQueueAfterActiveTurn,
} from '../src/core/trusted-session-controller.js';
import {
  globalConfigPath,
  invalidateGlobalConfigCache,
  normalizeGlobalConfig,
  readGlobalConfig,
} from '../src/global-config.js';
import {
  __testOnly_resetBotRegistry,
  getBot,
  loadBotConfigs,
  parseBotConfigsFromText,
  registerBot,
} from '../src/bot-registry.js';
import { getBotCardPrefs, updateBotCardPrefs } from '../src/services/card-prefs-store.js';
import {
  applySettingsWrite,
  defaultSettingsWriteApplierDeps,
} from '../src/dashboard/settings-write-applier.js';
import { botDefaultsPayload } from '../src/dashboard/bot-payload.js';
import {
  __testOnly_durablePrimaryActiveTurnSteerCaller,
} from '../src/daemon.js';
import type { TrustedCaller } from '../src/types.js';

const APP = 'cli_b2b_serial';
const GROUP_CHAT = 'oc_b2b_group';
const OTHER_CHAT = 'oc_b2b_other';

function botEntry(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    larkAppId: APP,
    larkAppSecret: 'sec_b2b_serial',
    cliId: 'claude-code',
    ...overrides,
  };
}

function writeGlobalConfig(obj: unknown): void {
  mkdirSync(dirname(globalConfigPath()), { recursive: true });
  writeFileSync(globalConfigPath(), JSON.stringify(obj));
  invalidateGlobalConfigCache();
}

/** Minimal DaemonSession shape the queue policy reads (cast at the boundary). */
function ptyDs(overrides: Record<string, unknown> = {}): any {
  return {
    larkAppId: APP,
    chatId: GROUP_CHAT,
    chatType: 'group',
    adoptedFrom: undefined,
    session: {
      sessionId: 'sess_b2b_probe',
      backendType: 'pty',
      cliId: 'claude-code',
      ...((overrides.session as Record<string, unknown> | undefined) ?? {}),
    },
    initConfig: {
      backendType: 'pty',
      ...((overrides.initConfig as Record<string, unknown> | undefined) ?? {}),
    },
    // Top-level overrides (chatId / chatType / adoptedFrom / ...) win.
    ...Object.fromEntries(Object.entries(overrides).filter(([key]) => key !== 'session' && key !== 'initConfig')),
  };
}

const humanCaller: TrustedCaller = {
  requestUserOpenId: 'ou_b2b_owner',
  requestLarkAppId: APP,
  senderType: 'user',
  source: 'interactive',
};

describe('resolveBotToBotSerialInput — precedence (per-bot > global > default true)', () => {
  it('defaults to true when every layer is absent (legacy #4583 behaviour)', () => {
    expect(resolveBotToBotSerialInput(undefined, undefined)).toBe(true);
    expect(resolveBotToBotSerialInput({}, {})).toBe(true);
    expect(resolveBotToBotSerialInput(null, null)).toBe(true);
  });

  it('follows an explicit global boolean when the bot has no override', () => {
    expect(resolveBotToBotSerialInput({}, { botToBotSerialInput: false })).toBe(false);
    expect(resolveBotToBotSerialInput({}, { botToBotSerialInput: true })).toBe(true);
    expect(resolveBotToBotSerialInput(undefined, { botToBotSerialInput: false })).toBe(false);
  });

  it('lets an explicit per-bot value win over the global layer in either direction', () => {
    expect(resolveBotToBotSerialInput({ botToBotSerialInput: false }, { botToBotSerialInput: true })).toBe(false);
    expect(resolveBotToBotSerialInput({ botToBotSerialInput: true }, { botToBotSerialInput: false })).toBe(true);
  });

  it('ignores non-boolean garbage at every layer and falls through', () => {
    expect(resolveBotToBotSerialInput({ botToBotSerialInput: 'no' as unknown as boolean }, {})).toBe(true);
    expect(resolveBotToBotSerialInput(undefined, { botToBotSerialInput: 1 as unknown as boolean })).toBe(true);
    expect(resolveBotToBotSerialInput({ botToBotSerialInput: 'yes' as unknown as boolean }, { botToBotSerialInput: false })).toBe(false);
  });
});

describe('computeCodexAppSteerable — bot lane with the serial switch', () => {
  const botFacts = {
    humanSender: false,
    adopted: false,
    isForeignBot: true,
    isBotSenderType: true,
    explicitBotSteer: false,
    substituteTrigger: false,
    controlRewrite: false,
    messageListener: false,
    vcMeetingReceiver: false,
    vcMeetingImTurnOrigin: false,
    crossChatFollowUp: false,
  };

  it('keeps the default (switch ON): an ordinary foreign bot stays serial, only @steer steers', () => {
    expect(computeCodexAppSteerable({ ...botFacts })).toBe(false);
    expect(computeCodexAppSteerable({ ...botFacts, explicitBotSteer: true })).toBe(true);
    // The new opt-in flag absent (older callers) must preserve the old verdict.
    expect(computeCodexAppSteerable({ ...botFacts, allowForeignBotSteer: undefined })).toBe(false);
  });

  it('with allowForeignBotSteer (effective switch OFF) admits an ordinary foreign bot', () => {
    expect(computeCodexAppSteerable({ ...botFacts, allowForeignBotSteer: true })).toBe(true);
    // Explicit @steer still works with the relaxed lane.
    expect(computeCodexAppSteerable({ ...botFacts, explicitBotSteer: true, allowForeignBotSteer: true })).toBe(true);
  });

  it('does not relax the lane for a non-foreign bot sender even with the flag', () => {
    expect(computeCodexAppSteerable({
      ...botFacts,
      isForeignBot: false,
      allowForeignBotSteer: true,
    })).toBe(false);
  });

  it('keeps every special-source safety gate independent of allowForeignBotSteer', () => {
    for (const key of [
      'adopted',
      'substituteTrigger',
      'controlRewrite',
      'messageListener',
      'vcMeetingReceiver',
      'vcMeetingImTurnOrigin',
      'crossChatFollowUp',
    ] as const) {
      expect(
        computeCodexAppSteerable({ ...botFacts, allowForeignBotSteer: true, [key]: true }),
        `gate ${key} must still force serial`,
      ).toBe(false);
      // And the same gates still block the explicit @steer lane.
      expect(
        computeCodexAppSteerable({ ...botFacts, explicitBotSteer: true, [key]: true }),
        `gate ${key} must block explicit @steer too`,
      ).toBe(false);
    }
  });

  it('leaves the plain-human lane unchanged when the flag is set', () => {
    expect(computeCodexAppSteerable({
      ...botFacts,
      humanSender: true,
      isForeignBot: false,
      isBotSenderType: false,
      allowForeignBotSteer: true,
    })).toBe(true);
  });
});

describe('botToBotSerialInput config storage — normalization and backward compatibility', () => {
  it('normalizes the global top-level key while dropping invalid values', () => {
    expect(normalizeGlobalConfig({})).toEqual({});
    expect(normalizeGlobalConfig({ botToBotSerialInput: false })).toEqual({ botToBotSerialInput: false });
    expect(normalizeGlobalConfig({ botToBotSerialInput: true })).toEqual({ botToBotSerialInput: true });
    expect(normalizeGlobalConfig({ botToBotSerialInput: 'false' })).toEqual({});
    // Old config without the key resolves to the legacy default ON.
    expect(resolveBotToBotSerialInput(undefined, normalizeGlobalConfig({}))).toBe(true);
  });

  it('parses bots.json tri-state values and treats a missing field as inherit', () => {
    const legacy = parseBotConfigsFromText(JSON.stringify([botEntry()]));
    expect(legacy[0].botToBotSerialInput).toBeUndefined();
    expect(resolveBotToBotSerialInput(legacy[0], {})).toBe(true);

    const off = parseBotConfigsFromText(JSON.stringify([botEntry({ botToBotSerialInput: false })]));
    expect(off[0].botToBotSerialInput).toBe(false);
    expect(resolveBotToBotSerialInput(off[0], { botToBotSerialInput: true })).toBe(false);

    const on = parseBotConfigsFromText(JSON.stringify([botEntry({ botToBotSerialInput: true })]));
    expect(on[0].botToBotSerialInput).toBe(true);
    expect(resolveBotToBotSerialInput(on[0], { botToBotSerialInput: false })).toBe(true);

    const garbage = parseBotConfigsFromText(JSON.stringify([botEntry({ botToBotSerialInput: 1 })]));
    expect(garbage[0].botToBotSerialInput).toBeUndefined();
  });
});

describe('PTY/TUI queue policy — foreignBotInputWaitsForActiveTurn / shouldQueueAfterActiveTurn', () => {
  let home: string;
  let botsPath: string;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'botmux-b2b-pty-'));
    botsPath = join(home, '.botmux', 'bots.json');
    vi.stubEnv('HOME', home);
    vi.stubEnv('BOTS_CONFIG', botsPath);
    mkdirSync(dirname(botsPath), { recursive: true });
    invalidateGlobalConfigCache();
    __testOnly_resetBotRegistry();
  });

  afterEach(() => {
    __testOnly_resetBotRegistry();
    vi.unstubAllEnvs();
    invalidateGlobalConfigCache();
    rmSync(home, { recursive: true, force: true });
  });

  function seedBots(entries: Record<string, unknown>[] = [botEntry()]): void {
    writeFileSync(botsPath, JSON.stringify(entries));
    for (const cfg of loadBotConfigs()) registerBot(cfg);
  }

  it('default (no config anywhere) queues an ordinary foreign bot and passes @steer', () => {
    seedBots();
    const ds = ptyDs();
    expect(foreignBotInputWaitsForActiveTurn(ds, { foreignBotSender: true })).toBe(true);
    expect(shouldQueueAfterActiveTurn(ds, { foreignBotSender: true, caller: humanCaller })).toBe(true);
    // Explicit directive bypasses the Queue exactly as in #4583.
    expect(foreignBotInputWaitsForActiveTurn(ds, { foreignBotSender: true, botSteerRequested: true })).toBe(false);
    expect(shouldQueueAfterActiveTurn(ds, {
      foreignBotSender: true,
      botSteerRequested: true,
      caller: humanCaller,
    })).toBe(false);
    // Not a foreign-bot input at all.
    expect(foreignBotInputWaitsForActiveTurn(ds, {})).toBe(false);
  });

  it('global switch OFF releases the foreign-bot Queue on a PTY CLI', () => {
    seedBots();
    writeGlobalConfig({ botToBotSerialInput: false });
    const ds = ptyDs();
    expect(foreignBotInputWaitsForActiveTurn(ds, { foreignBotSender: true })).toBe(false);
    expect(shouldQueueAfterActiveTurn(ds, { foreignBotSender: true, caller: humanCaller })).toBe(false);
  });

  it('per-bot override wins over the global value in both directions', () => {
    // Global ON + per-bot OFF → released.
    writeGlobalConfig({ botToBotSerialInput: true });
    seedBots([botEntry({ botToBotSerialInput: false })]);
    expect(getBot(APP).config.botToBotSerialInput).toBe(false);
    expect(foreignBotInputWaitsForActiveTurn(ptyDs(), { foreignBotSender: true })).toBe(false);

    // Global OFF + per-bot ON → still queued.
    writeGlobalConfig({ botToBotSerialInput: false });
    __testOnly_resetBotRegistry();
    seedBots([botEntry({ botToBotSerialInput: true })]);
    expect(getBot(APP).config.botToBotSerialInput).toBe(true);
    expect(foreignBotInputWaitsForActiveTurn(ptyDs(), { foreignBotSender: true })).toBe(true);
  });

  it('a garbage global value degrades to the default ON', () => {
    seedBots();
    writeGlobalConfig({ botToBotSerialInput: 'off' });
    expect(readGlobalConfig().botToBotSerialInput).toBeUndefined();
    expect(foreignBotInputWaitsForActiveTurn(ptyDs(), { foreignBotSender: true })).toBe(true);
  });

  it('defaults Codex App to Steer, scopes Queue to the session, and honors a locked group', () => {
    seedBots([botEntry({ groupSerialInput: { [GROUP_CHAT]: true } })]);
    const session = ptyDs({ chatType: 'p2p', session: { cliId: 'codex-app' } });
    expect(codexAppFollowUpModeState(session)).toEqual({ mode: 'steer', revision: 0, groupLocked: false });
    const queued = { mode: 'queue', revision: 1 } as const;
    session.session.codexAppFollowUpMode = queued;
    expect(codexAppFollowUpModeState(session)).toEqual({ ...queued, groupLocked: false });
    expect(codexAppFollowUpModeState(ptyDs({ session: { cliId: 'codex-app' } })))
      .toEqual({ mode: 'queue', revision: 0, groupLocked: true });
    expect(codexAppFollowUpModeState(ptyDs({ chatId: OTHER_CHAT, session: { cliId: 'codex-app' } })))
      .toEqual({ mode: 'steer', revision: 0, groupLocked: false });
    for (const target of [
      ptyDs({ session: { cliId: 'codex', codexAppFollowUpMode: queued } }),
      ptyDs({ session: { cliId: 'codex-app', codexAppFollowUpMode: queued, backendType: 'remote-runner' } }),
      ptyDs({ session: { cliId: 'codex-app', codexAppFollowUpMode: queued, sharedThreadOpening: { endpoint: 'ws://127.0.0.1:1' } } }),
      ptyDs({ adoptedFrom: { cliId: 'codex-app' }, session: { cliId: 'codex-app', codexAppFollowUpMode: queued } }),
    ]) {
      expect(codexAppFollowUpModeState(target)).toBeUndefined();
    }
  });

  it('keeps substitute steering scoped and respects session and group queues', () => {
    seedBots([botEntry({ groupSerialInput: { [GROUP_CHAT]: true } })]);
    const session = ptyDs({ chatId: OTHER_CHAT, session: { cliId: 'codex-app' } });
    const facts = {
      humanSender: true, isBotSenderType: false, isForeignBot: false, explicitBotSteer: false,
      adopted: false, substituteTrigger: true, codexAppSubstituteSteer: true, controlRewrite: false, messageListener: false,
      vcMeetingReceiver: false, vcMeetingImTurnOrigin: false, crossChatFollowUp: false,
    };
    const trigger = { target: { openId: 'ou_target' }, observedMention: { openId: 'ou_target' } };
    const policy = () => resolveThreadReplyCodexAppSteerPolicy(session, humanCaller, facts, trigger);
    expect(resolveThreadReplyCodexAppSteerPolicy(session, humanCaller, { ...facts, codexAppSubstituteSteer: undefined }, trigger)).toEqual({});
    expect(resolveThreadReplyCodexAppSteerPolicy(session, humanCaller, { ...facts, codexAppSubstituteSteer: false }, trigger)).toEqual({});
    expect(policy().codexAppSubstituteKey).toBeTruthy();
    expect(policy().codexAppSteerable).toBeUndefined();
    expect(resolveThreadReplyCodexAppSteerPolicy(session, undefined, facts, trigger)).toEqual({});
    expect(resolveThreadReplyCodexAppSteerPolicy(session, humanCaller, facts, { target: { name: 'Owner' } })).toEqual({});
    // Mention-less synthetic personal-DM / prefix-free triggers stay serial even
    // with the merge switch on; only explicit mention evidence opens the lane.
    const syntheticDm = { target: { openId: 'ou_owner' }, personalSubstitute: true, personalEvidence: { targetMentioned: false } };
    expect(resolveThreadReplyCodexAppSteerPolicy(session, humanCaller, facts, syntheticDm)).toEqual({});
    const explicitPersonalAt = { target: { openId: 'ou_owner' }, observedMention: { openId: 'ou_owner' }, personalSubstitute: true, personalEvidence: { targetMentioned: true } };
    expect(resolveThreadReplyCodexAppSteerPolicy(session, humanCaller, facts, explicitPersonalAt).codexAppSubstituteKey).toBeTruthy();
    // App-only (bot/app) substitute targets carry a stable appId and must merge too.
    const appTrigger = { target: { appId: 'cli_target_app' }, observedMention: { appId: 'cli_target_app' } };
    const appPolicy = resolveThreadReplyCodexAppSteerPolicy(session, humanCaller, facts, appTrigger);
    expect(appPolicy.codexAppSubstituteKey).toBe(JSON.stringify(['ou_b2b_owner', 'cli_target_app', null, null, null]));
    expect(resolveThreadReplyCodexAppSteerPolicy(
      session, humanCaller, { ...facts, codexAppSubstituteSteer: false }, appTrigger,
    )).toEqual({});
    // Different target identities produce distinct scoped keys.
    expect(appPolicy.codexAppSubstituteKey).not.toBe(policy().codexAppSubstituteKey);
    const direct = { ...facts, substituteTrigger: false, directGroupBotMention: true, codexAppMixedSubstituteSteer: true };
    const directPolicy = () => resolveThreadReplyCodexAppSteerPolicy(session, humanCaller, direct);
    expect(directPolicy().codexAppSubstituteKey).toBeTruthy();
    expect(resolveThreadReplyCodexAppSteerPolicy(session, humanCaller, {
      ...direct, humanSender: false, isForeignBot: true, isBotSenderType: true, allowForeignBotSteer: true,
    })).toEqual({ codexAppSteerable: true });
    for (const override of [{ codexAppMixedSubstituteSteer: false }, { codexAppSubstituteSteer: false }, { directGroupBotMention: false }]) {
      expect(resolveThreadReplyCodexAppSteerPolicy(session, humanCaller, { ...direct, ...override })).toEqual({ codexAppSteerable: true });
    }
    expect(resolveThreadReplyCodexAppSteerPolicy(session, humanCaller, { ...facts, messageListener: true }, trigger)).toEqual({});
    session.session.codexAppFollowUpMode = { mode: 'queue', revision: 1 };
    expect(policy()).toEqual({});
    expect(directPolicy()).toEqual({ codexAppReceiveSteer: true });
    session.session.codexAppFollowUpMode = { mode: 'steer', revision: 2 };
    session.chatId = GROUP_CHAT;
    expect(policy()).toEqual({});
    expect(directPolicy()).toEqual({});
  });

  it('queues ordinary human and relaxed peer-bot messages without taking away their future root authority', () => {
    seedBots([botEntry({ groupSerialInput: { [GROUP_CHAT]: true } })]);
    const session = ptyDs({ chatId: OTHER_CHAT, session: { cliId: 'codex-app' } });
    const human = {
      humanSender: true, isBotSenderType: false, isForeignBot: false, explicitBotSteer: false,
      adopted: false, substituteTrigger: false, controlRewrite: false, messageListener: false,
      vcMeetingReceiver: false, vcMeetingImTurnOrigin: false, crossChatFollowUp: false,
    };
    const bot = { ...human, humanSender: false, isBotSenderType: true, isForeignBot: true };
    const policy = (facts: Parameters<typeof resolveThreadReplyCodexAppSteerPolicy>[2]) =>
      resolveThreadReplyCodexAppSteerPolicy(session, humanCaller, facts);
    expect(policy(human)).toEqual({ codexAppSteerable: true });
    session.session.codexAppFollowUpMode = { mode: 'queue', revision: 1 };
    expect(policy(human)).toEqual({ codexAppReceiveSteer: true });
    expect(policy({ ...human, messageListener: true })).toEqual({});
    expect(policy(bot)).toEqual({});
    expect(policy({ ...bot, allowForeignBotSteer: true })).toEqual({ codexAppReceiveSteer: true });
    expect(policy({ ...bot, explicitBotSteer: true })).toEqual({ codexAppSteerable: true });
    session.session.codexAppFollowUpMode = { mode: 'steer', revision: 2 };
    expect(policy(human)).toEqual({ codexAppSteerable: true });
    session.chatId = GROUP_CHAT;
    expect(policy({ ...bot, explicitBotSteer: true })).toEqual({});
  });

  // 源码结构护栏(K3)：daemon 整个话题准入闭包无法离线驱动。守住策略传入实际投递，
  // 防止排队输入被提前合并进其他任务并丢失自己的独立回复。
  it('freezes the Codex App policy before thread admission and forwards it at the live-worker boundary', () => {
    const source = readFileSync(new URL('../src/daemon.ts', import.meta.url), 'utf8');
    const reply = source.slice(source.indexOf('async function handleThreadReplyAdmittedInner('));
    // 共用秘书的合成回合显式关闭 Codex App steer（三元的 {} 支）；其余回合仍
    // 必须以 ds + threadTrustedCaller 调用同一策略解析器，护栏不变。
    expect(reply).toMatch(/const steerPolicy\s*=\s*(?:ctx\.secretaryOrigin\s*\?\s*\{\}\s*:\s*)?resolveThreadReplyCodexAppSteerPolicy\(ds,\s*threadTrustedCaller,/);
    expect(reply).toMatch(/accepted\s*=\s*sendWorkerInput\(ds,\s*cliInput,\s*parsed\.messageId,\s*\{[\s\S]{0,1500}?\.\.\.steerPolicy,/);
  });

  it('groupSerialInput stays an independent intercept when the bot-to-bot switch is OFF', () => {
    seedBots([botEntry({ groupSerialInput: { [GROUP_CHAT]: true } })]);
    writeGlobalConfig({ botToBotSerialInput: false });
    const groupDs = ptyDs({ chatId: GROUP_CHAT } as any);
    const groupCaller: TrustedCaller = { requestLarkAppId: APP, senderType: 'user', source: 'interactive' };

    // The bot-to-bot gate itself is relaxed...
    expect(foreignBotInputWaitsForActiveTurn(groupDs, { foreignBotSender: true })).toBe(false);
    // ...but the configured per-group serial rule still queues the message.
    expect(isSerialGroupInput(groupDs, groupCaller)).toBe(true);
    expect(shouldQueueAfterActiveTurn(groupDs, { foreignBotSender: true, caller: groupCaller })).toBe(true);

    // A group without the serial mapping is not intercepted by the group rule.
    const otherDs = ptyDs({ chatId: OTHER_CHAT } as any);
    expect(isSerialGroupInput(otherDs, groupCaller)).toBe(false);
    expect(shouldQueueAfterActiveTurn(otherDs, { foreignBotSender: true, caller: groupCaller })).toBe(false);

    // The group rule does not apply to callers of another app / schedule source.
    expect(isSerialGroupInput(groupDs, { ...groupCaller, requestLarkAppId: 'cli_other_app' })).toBe(false);
    expect(isSerialGroupInput(groupDs, { ...groupCaller, source: 'schedule_creator' })).toBe(false);
  });

  it('keeps the Codex App / Remote Runner split: Path A defers to their own steer gates', () => {
    seedBots();
    writeGlobalConfig({ botToBotSerialInput: false });
    const codexAppDs = ptyDs({ session: { cliId: 'codex-app' } });
    expect(foreignBotInputWaitsForActiveTurn(codexAppDs, { foreignBotSender: true })).toBe(false);
    const remoteDs = ptyDs({
      session: { cliId: 'remote-runner', backendType: 'remote-runner' },
      initConfig: { backendType: 'remote-runner' },
    });
    expect(foreignBotInputWaitsForActiveTurn(remoteDs, { foreignBotSender: true })).toBe(false);
  });
});

describe('durablePrimaryActiveTurnSteerCaller — Remote Runner bot lane', () => {
  function greenRemoteDs(options: { steer?: boolean; activeCaller?: TrustedCaller; activeController?: TrustedCaller } = {}): {
    ds: any;
    botCaller: TrustedCaller;
  } {
    const worker = { killed: false };
    // Production bot callers carry the sender open_id (trustedCallerForTurn),
    // which sameTrustedPrincipal uses for the non-schedule principal match.
    const botCaller: TrustedCaller = {
      requestUserOpenId: 'ou_peer_bot_4583',
      requestLarkAppId: APP,
      senderType: 'bot',
      source: 'interactive',
    };
    const activeCaller = options.activeCaller ?? botCaller;
    const ds: any = {
      larkAppId: APP,
      session: {
        backendType: 'remote-runner',
        workerGeneration: 1,
        // Production commit ledger shape; activeTurnInputCommitted only needs the turn id.
        durablePrimaryInputCommits: [{ turnId: 'om_active_b2b', workerGeneration: 1, committedAt: new Date().toISOString() }],
      },
      initConfig: { backendType: 'remote-runner' },
      worker,
      activeTurnControls: { worker, steer: options.steer ?? true },
      activeInteractiveTurn: {
        turnId: 'om_active_b2b', caller: activeCaller,
        controller: options.activeController ?? activeCaller,
      },
    };
    return { ds, botCaller };
  }

  it('default policy: a bot caller without @steer is not a steer caller', () => {
    const { ds, botCaller } = greenRemoteDs();
    expect(__testOnly_durablePrimaryActiveTurnSteerCaller(ds, botCaller)).toBeUndefined();
  });

  it('explicit @steer still authorizes the bot lane', () => {
    const { ds, botCaller } = greenRemoteDs();
    expect(
      __testOnly_durablePrimaryActiveTurnSteerCaller(ds, botCaller, { explicitBotSteer: true, turnId: 'om_active_b2b' }),
    ).toBe(botCaller);
  });

  it('allowForeignBotSteer (effective switch OFF) authorizes an ordinary bot message', () => {
    const { ds, botCaller } = greenRemoteDs();
    expect(
      __testOnly_durablePrimaryActiveTurnSteerCaller(ds, botCaller, { allowForeignBotSteer: true }),
    ).toBe(botCaller);
  });

  it('preserves the negotiated steer-control gate', () => {
    const { ds, botCaller } = greenRemoteDs({ steer: false });
    expect(
      __testOnly_durablePrimaryActiveTurnSteerCaller(ds, botCaller, { allowForeignBotSteer: true }),
    ).toBeUndefined();
  });

  it('preserves the remote-runner backend gate', () => {
    const { ds, botCaller } = greenRemoteDs();
    ds.initConfig.backendType = 'pty';
    ds.session.backendType = 'pty';
    expect(
      __testOnly_durablePrimaryActiveTurnSteerCaller(ds, botCaller, { allowForeignBotSteer: true }),
    ).toBeUndefined();
  });

  it('preserves the principal identity gate: a foreign bot cannot steer another principal turn', () => {
    const owner: TrustedCaller = { requestUserOpenId: 'ou_b2b_owner', requestLarkAppId: APP, senderType: 'user', source: 'interactive' };
    const { ds } = greenRemoteDs({ activeCaller: owner });
    const otherBot: TrustedCaller = { requestLarkAppId: APP, senderType: 'bot', source: 'interactive', requestUserOpenId: 'ou_other_bot' };
    expect(
      __testOnly_durablePrimaryActiveTurnSteerCaller(ds, otherBot, { allowForeignBotSteer: true }),
    ).toBeUndefined();
    // The active human principal still steers its own turn.
    expect(__testOnly_durablePrimaryActiveTurnSteerCaller(ds, owner)).toBe(owner);
  });

  it('keeps the human lane working without any new option', () => {
    const human: TrustedCaller = { requestUserOpenId: 'ou_b2b_owner', requestLarkAppId: APP, senderType: 'user', source: 'interactive' };
    const { ds } = greenRemoteDs({ activeCaller: human });
    expect(__testOnly_durablePrimaryActiveTurnSteerCaller(ds, human)).toBe(human);
  });

  it('keeps a different human queued instead of substituting the active owner in other-sender mode', () => {
    vi.stubEnv('BOTMUX_XPI_ENABLED', 'false');
    __testOnly_resetBotRegistry();
    try {
      parseBotConfigsFromText(JSON.stringify([botEntry({
        groupSerialInput: { [GROUP_CHAT]: 'others' },
      })])).forEach(registerBot);
      const owner: TrustedCaller = {
        requestUserOpenId: 'ou_b2b_owner', requestLarkAppId: APP,
        senderType: 'user', source: 'interactive',
      };
      const other: TrustedCaller = {
        requestUserOpenId: 'ou_b2b_other', requestLarkAppId: APP,
        senderType: 'user', source: 'interactive',
      };
      const { ds } = greenRemoteDs({ activeCaller: owner });
      ds.chatId = GROUP_CHAT;
      ds.chatType = 'group';
      expect(__testOnly_durablePrimaryActiveTurnSteerCaller(ds, other)).toBeUndefined();
      // The exact active caller keeps the native steer lane.
      expect(__testOnly_durablePrimaryActiveTurnSteerCaller(ds, owner)).toBe(owner);
    } finally {
      __testOnly_resetBotRegistry();
      vi.unstubAllEnvs();
    }
  });

  it('does not let the session controller steer a different active caller in other-sender mode', () => {
    vi.stubEnv('BOTMUX_XPI_ENABLED', 'false');
    __testOnly_resetBotRegistry();
    try {
      parseBotConfigsFromText(JSON.stringify([botEntry({
        groupSerialInput: { [GROUP_CHAT]: 'others' },
      })])).forEach(registerBot);
      const active: TrustedCaller = {
        requestUserOpenId: 'ou_b2b_active', requestLarkAppId: APP,
        senderType: 'user', source: 'interactive',
      };
      const controller: TrustedCaller = {
        requestUserOpenId: 'ou_b2b_controller', requestLarkAppId: APP,
        senderType: 'user', source: 'interactive',
      };
      const other: TrustedCaller = {
        requestUserOpenId: 'ou_b2b_other', requestLarkAppId: APP,
        senderType: 'user', source: 'interactive',
      };
      const { ds } = greenRemoteDs({ activeCaller: active, activeController: controller });
      ds.chatId = GROUP_CHAT;
      ds.chatType = 'group';
      expect(__testOnly_durablePrimaryActiveTurnSteerCaller(ds, controller)).toBeUndefined();
      expect(__testOnly_durablePrimaryActiveTurnSteerCaller(ds, other)).toBeUndefined();
      expect(__testOnly_durablePrimaryActiveTurnSteerCaller(ds, active)).toBe(active);
    } finally {
      __testOnly_resetBotRegistry();
      vi.unstubAllEnvs();
    }
  });
});

describe('Dashboard persistence and payload round-trip', () => {
  let home: string;
  let botsPath: string;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'botmux-b2b-dash-'));
    botsPath = join(home, '.botmux', 'bots.json');
    vi.stubEnv('HOME', home);
    vi.stubEnv('BOTS_CONFIG', botsPath);
    mkdirSync(dirname(botsPath), { recursive: true });
    invalidateGlobalConfigCache();
    __testOnly_resetBotRegistry();
  });

  afterEach(() => {
    __testOnly_resetBotRegistry();
    vi.unstubAllEnvs();
    invalidateGlobalConfigCache();
    rmSync(home, { recursive: true, force: true });
  });

  function seedBots(entries: Record<string, unknown>[] = [botEntry()]): void {
    writeFileSync(botsPath, JSON.stringify(entries));
    for (const cfg of loadBotConfigs()) registerBot(cfg);
  }

  it('card-prefs-store persists the per-bot tri-state and survives a registry reload', async () => {
    seedBots();
    expect(getBotCardPrefs(APP).botToBotSerialInput).toBeNull();

    const off = await updateBotCardPrefs(APP, { botToBotSerialInput: false });
    expect(off.ok).toBe(true);
    if (off.ok) expect(off.prefs.botToBotSerialInput).toBe(false);
    expect(JSON.parse(readFileSync(botsPath, 'utf-8'))[0].botToBotSerialInput).toBe(false);

    // Reload from disk exactly like a daemon restart / registry rescan.
    __testOnly_resetBotRegistry();
    for (const cfg of loadBotConfigs()) registerBot(cfg);
    expect(getBot(APP).config.botToBotSerialInput).toBe(false);
    expect(getBotCardPrefs(APP).botToBotSerialInput).toBe(false);

    // "Follow global" (null) removes the key instead of writing null.
    const reset = await updateBotCardPrefs(APP, { botToBotSerialInput: null });
    expect(reset.ok).toBe(true);
    if (reset.ok) expect(reset.prefs.botToBotSerialInput).toBeNull();
    const rawAfterReset = JSON.parse(readFileSync(botsPath, 'utf-8'));
    expect('botToBotSerialInput' in rawAfterReset[0]).toBe(false);
  });

  it('settings-write-applier validates and persists the global switch with default-on storage', async () => {
    seedBots();
    const deps = defaultSettingsWriteApplierDeps(
      () => ({ botToBotSerialInput: readGlobalConfig().botToBotSerialInput !== false }) as any,
    );

    const bad = await applySettingsWrite({ botToBotSerialInput: 'on' }, deps);
    expect(bad).toEqual({ ok: false, error: 'invalid_botToBotSerialInput' });

    const off = await applySettingsWrite({ botToBotSerialInput: false }, deps);
    expect(off.ok).toBe(true);
    invalidateGlobalConfigCache();
    expect(readGlobalConfig().botToBotSerialInput).toBe(false);
    expect(JSON.parse(readFileSync(globalConfigPath(), 'utf-8')).botToBotSerialInput).toBe(false);

    // Turning the default back on removes the key (file never pins the default).
    const on = await applySettingsWrite({ botToBotSerialInput: true }, deps);
    expect(on.ok).toBe(true);
    invalidateGlobalConfigCache();
    expect(readGlobalConfig().botToBotSerialInput).toBeUndefined();
    expect('botToBotSerialInput' in JSON.parse(readFileSync(globalConfigPath(), 'utf-8'))).toBe(false);
  });

  it('botDefaultsPayload carries the per-bot value and the resolved global default', () => {
    seedBots([botEntry({ botToBotSerialInput: false })]);
    writeGlobalConfig({ botToBotSerialInput: true });

    const pinned = botDefaultsPayload({ larkAppId: APP }, getBot(APP).config);
    expect(pinned.botToBotSerialInput).toBe(false);
    expect(pinned.botToBotSerialInputDefault).toBe(true);

    const inherited = botDefaultsPayload({ larkAppId: APP }, {});
    expect(inherited.botToBotSerialInput).toBeNull();
    expect(inherited.botToBotSerialInputDefault).toBe(true);

    writeGlobalConfig({});
    const defaultOn = botDefaultsPayload({ larkAppId: APP }, {});
    expect(defaultOn.botToBotSerialInputDefault).toBe(true);
  });
});
