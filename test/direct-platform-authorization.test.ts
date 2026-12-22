import './helpers/require-fenced-data-dir.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { directPlatformAuthorizationDelivery } from '../src/core/direct-platform-authorization.js';
import { askPlatformToAuthorize, __resetPlatformAuthorizationRequestForTest } from '../src/core/platform-authorization-request.js';
import { createPlatformAuthorizationContinuation } from '../src/core/platform-authorization-continuation.js';
import * as cliIdentity from '../src/core/cli-identity.js';
import * as turnCliIdentity from '../src/core/turn-cli-identity.js';
import { clearPlatformBinding, writePlatformBinding } from '../src/platform/binding.js';
import * as larkClient from '../src/im/lark/client.js';
import { buildPlatformAuthorizationCard } from '../src/im/lark/platform-authorization-card.js';
import * as workerPool from '../src/core/worker-pool.js';
import { t } from '../src/i18n/index.js';
import * as botRegistry from '../src/bot-registry.js';
import * as larkBinding from '../src/core/lark-tool-binding.js';
import * as platform from '../src/core/platform-credential-source.js';
import { bumpCliAuthEpoch } from '../src/services/cli-auth-epoch.js';
import * as people from '../src/services/person-directory.js';

const APP = 'cli_direct_auth';
const SESSION = 'sess_direct_auth';
const TURN = 'om_direct_auth';
const URL = 'https://platform.example.test/credentials?request=cr_direct';

describe('direct platform authorization card', () => {
  let ds: any;
  let config: any;
  let registration: any;
  let continuation: any;
  let ephemeral: ReturnType<typeof vi.spyOn>;
  let directMessage: ReturnType<typeof vi.spyOn>;
  let update: ReturnType<typeof vi.spyOn>;
  let realControllers: Array<ReturnType<typeof createPlatformAuthorizationContinuation>>;

  beforeEach(() => {
    realControllers = [];
    clearPlatformBinding();
    writePlatformBinding({
      platformUrl: 'https://platform.example.test', machineId: 'machine-1',
      machineToken: 'machine-secret', name: 'Build host',
    });
    config = {
      larkAppId: APP, larkAppSecret: 'unused',
      triggerUserAuth: { enabled: true, capabilities: ['lark-user', 'bytecloud'], credentialSource: 'platform' },
    };
    const worker = { killed: false, connected: true };
    ds = {
      larkAppId: APP, chatId: 'oc_group', chatType: 'group', scope: 'chat',
      session: { sessionId: SESSION, status: 'active' }, worker, workerGeneration: 7,
      lastHumanMessageAt: 100, lastCliInputTurnId: TURN,
    };
    registration = undefined;
    continuation = {
      register: vi.fn((input: any) => { registration = input; return true; }),
      registrationCurrent: vi.fn(() => true),
      start: vi.fn(() => true), cancel: vi.fn(() => true),
      close: vi.fn(), resetForTest: vi.fn(), size: vi.fn(() => registration ? 1 : 0),
    };
    vi.spyOn(workerPool, 'findActiveBySessionId').mockImplementation(id => id === SESSION ? ds : undefined);
    vi.spyOn(botRegistry, 'getBot').mockReturnValue({ config, botName: 'Direct Bot' } as any);
    ephemeral = vi.spyOn(larkClient, 'sendEphemeralCard').mockResolvedValue('om_ephemeral');
    directMessage = vi.spyOn(larkClient, 'sendUserMessage').mockResolvedValue('om_private');
    update = vi.spyOn(larkClient, 'updateMessage').mockImplementation(async () => undefined as any);
    __resetPlatformAuthorizationRequestForTest();
  });

  afterEach(() => {
    for (const controller of realControllers) controller.close();
    vi.useRealTimers();
    clearPlatformBinding();
    __resetPlatformAuthorizationRequestForTest();
    vi.restoreAllMocks();
  });

  function delivery(more: Record<string, unknown> = {}) {
    return directPlatformAuthorizationDelivery({
      ds, botConfig: config, openId: 'ou_alice', turnId: TURN,
      continuationTurnId: TURN, sessionDataDir: '/fenced/data', continuation,
      ...more,
    })!;
  }

  const request = {
    requestId: 'cr_direct', authorizeUrl: URL,
    tools: ['lark-cli', 'bytedcli'] as const,
  };

  it('sends a requester-only group card and a URL-free ephemeral completion card', async () => {
    await delivery()(request);
    expect(ephemeral).toHaveBeenCalledOnce();
    expect(directMessage).not.toHaveBeenCalled();
    const [appId, chatId, openId, raw] = ephemeral.mock.calls[0]!;
    expect([appId, chatId, openId]).toEqual([APP, 'oc_group', 'ou_alice']);
    const card = JSON.parse(raw as string);
    expect(card.header.title.content).toContain('授权');
    expect(JSON.stringify(card)).toContain('Direct Bot');
    expect(JSON.stringify(card)).toContain('Build host');
    expect(JSON.stringify(card)).toContain('飞书');
    expect(JSON.stringify(card)).toContain('ByteCloud');
    const button = card.elements.flatMap((element: any) => element.actions ?? [])[0];
    expect(button.url).toBe(URL);
    expect(JSON.stringify(card)).not.toContain('machine-secret');
    expect(registration).toMatchObject({
      ds, openId: 'ou_alice', turnId: TURN, requestId: 'cr_direct', autoContinue: true,
    });

    await registration.completeCard('submitted');
    expect(update).not.toHaveBeenCalled(); // legacy ephemeral cards cannot PATCH
    const completed = JSON.parse(ephemeral.mock.calls[1]![3] as string);
    expect(completed.header.template).toBe('green');
    expect(JSON.stringify(completed)).not.toContain(URL);
    expect(JSON.stringify(completed)).not.toContain('cr_direct');
    expect(JSON.stringify(completed)).not.toContain('"actions"');
  });

  it('uses a normal interactive private-chat card and PATCHes it done', async () => {
    ds.chatType = 'p2p';
    ds.chatId = 'oc_private';
    await delivery()(request);
    expect(directMessage).toHaveBeenCalledOnce();
    expect(ephemeral).not.toHaveBeenCalled();
    expect(directMessage.mock.calls[0]![3]).toBe('interactive');
    await registration.completeCard('submitted');
    expect(update).toHaveBeenCalledOnce();
    expect(update.mock.calls[0]![1]).toBe('om_private');
    expect(JSON.parse(update.mock.calls[0]![2] as string).header.template).toBe('green');
  });

  it('marks schedule creation as non-blocking and never arms automatic continuation', async () => {
    await delivery({ continuationTurnId: undefined, schedule: true })(request);
    const card = JSON.parse(ephemeral.mock.calls[0]![3] as string);
    expect(JSON.stringify(card)).toContain('任务已创建');
    expect(registration.autoContinue).toBe(false);
    await registration.completeCard('manual');
    expect(JSON.parse(ephemeral.mock.calls[1]![3] as string).elements[0].text.content)
      .toBe(t('card.platform_authorization.done_schedule'));
  });

  it('returns no callback for hosted Bots, preserving their existing card route', () => {
    config.larkTransport = { mode: 'hosted', platformUrl: 'https://platform.example.test' };
    expect(delivery()).toBeUndefined();
    expect(ephemeral).not.toHaveBeenCalled();
    expect(directMessage).not.toHaveBeenCalled();
  });

  function realContinuation() {
    vi.useFakeTimers();
    vi.setSystemTime(100_000);
    const continueAfter = vi.fn(async () => 'submitted');
    const controller = createPlatformAuthorizationContinuation({ continueAfter: continueAfter as any });
    realControllers.push(controller);
    const getStatus = vi.fn(async () => ({
      ok: true as const, requestId: 'cr_direct', status: 'ready' as const, expiresAt: 2_000_000,
    }));
    return { controller, continueAfter, getStatus };
  }

  it('ready plus a still-denied production identity never renders done or continues', async () => {
    ds.chatType = 'p2p';
    const { controller, continueAfter, getStatus } = realContinuation();
    const retry = vi.spyOn(turnCliIdentity, 'retryTransientTurnIdentity').mockResolvedValue(undefined);
    vi.spyOn(cliIdentity, 'recallProvenIdentityContent').mockReturnValue("BOTMUX_IDENTITY_MODE='denied'");
    await delivery({ continuation: controller, getStatus })(request);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(retry).toHaveBeenCalledOnce();
    expect(update).not.toHaveBeenCalled();
    expect(continueAfter).not.toHaveBeenCalled();
    expect(controller.size()).toBe(0);
  });

  it('a positively refreshed production identity completes and continues', async () => {
    ds.chatType = 'p2p';
    const { controller, continueAfter, getStatus } = realContinuation();
    vi.spyOn(turnCliIdentity, 'retryTransientTurnIdentity').mockResolvedValue(undefined);
    vi.spyOn(cliIdentity, 'recallProvenIdentityContent').mockReturnValue("BOTMUX_IDENTITY_MODE='user'");
    await delivery({ continuation: controller, getStatus })(request);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(update).toHaveBeenCalledOnce();
    expect(continueAfter).toHaveBeenCalledOnce();
  });

  it('rejects an empty card for automatic continuation', async () => {
    const delivered = await delivery()({ ...request, tools: [] });
    expect(await registration.refresh()).toBe(false);
    expect(delivered).toEqual({ autoContinue: false });
  });

  it.each([true, false])('checks a single bound Lark grant on demand (granted=%s)', async granted => {
    vi.spyOn(larkBinding, 'isLarkToolBound').mockReturnValue(true);
    const resolve = vi.spyOn(platform, 'resolvePlatformIdentity').mockResolvedValue(granted
      ? { state: 'granted', identity: { tool: 'lark-cli', appId: APP, userAccessToken: 'fixture' },
          expiresAt: Date.now() + 60_000, unionId: 'on_sender', bindingKey: 'fixture' }
      : { state: 'not_authorized', consent: false });
    await delivery({ boundLarkOnDemand: true })({ ...request, tools: ['lark-cli'] });
    expect(await registration.refresh()).toBe(granted);
    expect(resolve).toHaveBeenCalledOnce();
  });

  it.each([
    { enabled: undefined, bound: true, mixed: true },
    { enabled: undefined, bound: true, mixed: false },
    { enabled: true, bound: true, mixed: true },
    { enabled: true, bound: false, mixed: false },
  ])('keeps proven checks for enabled=$enabled bound=$bound mixed=$mixed', async ({ enabled, bound, mixed }) => {
    vi.spyOn(larkBinding, 'isLarkToolBound').mockReturnValue(bound);
    const resolve = vi.spyOn(platform, 'resolvePlatformIdentity').mockResolvedValue({ state: 'unbound' });
    const retry = vi.spyOn(turnCliIdentity, 'retryTransientTurnIdentity').mockResolvedValue(undefined);
    vi.spyOn(cliIdentity, 'recallProvenIdentityContent').mockImplementation((_dir, _session, _turn, tool) =>
      tool === 'lark-cli' ? "BOTMUX_IDENTITY_MODE='user'" : undefined);
    await delivery({ boundLarkOnDemand: enabled })({ ...request, tools: mixed ? request.tools : ['lark-cli'] });
    expect(await registration.refresh()).toBe(!mixed);
    expect(resolve).not.toHaveBeenCalled();
    expect(retry).toHaveBeenCalledTimes(mixed ? 2 : 1);
  });

  it('returns autoContinue=false to a narrower registration on the same turn', async () => {
    const { controller, getStatus } = realContinuation();
    const deliver = delivery({ continuation: controller, getStatus });
    expect(await deliver(request)).toEqual({ autoContinue: true });
    const narrow = delivery({ continuation: controller, getStatus, boundLarkOnDemand: true });
    expect(await narrow({ ...request, requestId: 'cr_lark', tools: ['lark-cli'] })).toEqual({ autoContinue: false });
    expect(ephemeral.mock.calls[1][3]).toContain(t('card.platform_authorization.manual_hint'));
  });

  it.each(['openId', 'unionId', 'binding'])('keeps the bound Lark fence after a manual card starts first (%s)', async change => {
    const { controller, continueAfter, getStatus } = realContinuation();
    vi.spyOn(people, 'personOf').mockReturnValue({ unionId: 'on_sender', appId: APP });
    let release!: (id: string) => void;
    ephemeral.mockImplementationOnce(() => new Promise<string>(resolve => { release = resolve; }));
    const options = { continuation: controller, getStatus };
    const lark = { ...request, tools: ['lark-cli'] as const };
    const attended = delivery({ ...options, boundLarkOnDemand: true })(lark);
    expect(await delivery({ ...options, continuationTurnId: undefined })(lark)).toEqual({ autoContinue: false });
    release('om_attended');
    expect(await attended).toEqual({ autoContinue: true });
    if (change === 'binding') config.larkToolBinding = false;
    else bumpCliAuthEpoch(change === 'openId' ? 'ou_alice' : 'on_sender');
    await vi.advanceTimersByTimeAsync(2_000);
    expect(getStatus).not.toHaveBeenCalled();
    expect(continueAfter).not.toHaveBeenCalled();
    expect(controller.size()).toBe(0);
  });

  it('rejects a union revocation between bound delivery construction and the sent callback', async () => {
    const { controller, getStatus } = realContinuation();
    vi.spyOn(people, 'personOf').mockReturnValue({ unionId: 'on_sender', appId: APP });
    const deliver = delivery({ boundLarkOnDemand: true, continuation: controller, getStatus });
    bumpCliAuthEpoch('on_sender');
    await expect(deliver({ ...request, tools: ['lark-cli'] })).rejects.toThrow();
    expect(ephemeral).not.toHaveBeenCalled();
    expect(controller.size()).toBe(0);
  });

  it.each(['lookup', 'write', 'fallback'] as const)('blocks stale bound delivery without a platform DM (%s)', async stage => {
    const { controller, getStatus, continueAfter } = realContinuation();
    vi.spyOn(people, 'personOf').mockReturnValue({ unionId: 'on_sender', appId: APP });
    ephemeral.mockImplementationOnce(async () => {
      if (stage !== 'lookup') bumpCliAuthEpoch('on_sender');
      if (stage === 'fallback') throw new Error('card unavailable');
      return 'om_card';
    });
    const send = vi.fn(async () => ({
      ok: true as const, status: 'sent' as const, deduped: false, requestId: 'cr_direct', authorizeUrl: URL,
    }));
    const result = await askPlatformToAuthorize({
      botConfig: config, openId: 'ou_alice', tools: ['lark-cli'], sessionId: SESSION, turnId: TURN,
      inPlaceDelivery: delivery({ boundLarkOnDemand: true, continuation: controller, getStatus }),
    }, {
      unionIdFor: async () => {
        if (stage === 'lookup') bumpCliAuthEpoch('on_sender');
        return 'on_sender';
      },
      request: send,
    });
    expect(send).toHaveBeenCalledOnce();
    expect(result).toEqual({ kind: 'unavailable', guardRefused: true });
    expect(ephemeral).toHaveBeenCalledTimes(stage === 'lookup' ? 0 : 1);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(controller.size()).toBe(0);
    expect(getStatus).not.toHaveBeenCalled();
    expect(continueAfter).not.toHaveBeenCalled();
  });

  it.each([true, false])('keeps the original authority fence across the DM fallback re-resolution (revoked=%s)', async revoked => {
    const { controller, getStatus } = realContinuation();
    vi.spyOn(people, 'personOf').mockReturnValue({ unionId: 'on_sender', appId: APP });
    // The in-place card write fails, so ask() takes the platform-DM fallback.
    ephemeral.mockRejectedValueOnce(new Error('card unavailable'));
    const skipDm: boolean[] = [];
    let unionCalls = 0;
    const send = vi.fn(async (req: { skipDm?: boolean }) => {
      skipDm.push(req.skipDm === true);
      return { ok: true as const, status: 'sent' as const, deduped: false, requestId: 'cr_direct', authorizeUrl: URL };
    });
    const result = await askPlatformToAuthorize({
      botConfig: config, openId: 'ou_alice', tools: ['lark-cli'], sessionId: SESSION, turnId: TURN,
      inPlaceDelivery: delivery({ boundLarkOnDemand: true, continuation: controller, getStatus }),
    }, {
      unionIdFor: async () => {
        unionCalls += 1;
        // Revocation lands inside the fallback's second union resolution, after
        // the first frame froze its epoch snapshot and passed its catch check.
        if (revoked && unionCalls === 2) bumpCliAuthEpoch('on_sender');
        return 'on_sender';
      },
      request: send as any,
    });
    if (revoked) {
      expect(skipDm).toEqual([true]);
      expect(result).toEqual({ kind: 'unavailable', guardRefused: true });
      expect(controller.size()).toBe(0);
    } else {
      // Positive control: with authority intact the DM fallback still fires.
      expect(skipDm).toEqual([true, false]);
      expect(result).toMatchObject({ kind: 'sent' });
    }
  });

  it.each([true, false])('keeps the original binding key across the DM fallback re-resolution (rebound=%s)', async rebound => {
    const { controller, getStatus } = realContinuation();
    vi.spyOn(people, 'personOf').mockReturnValue({ unionId: 'on_sender', appId: APP });
    ephemeral.mockRejectedValueOnce(new Error('card unavailable'));
    const skipDm: boolean[] = [];
    let unionCalls = 0;
    const send = vi.fn(async (req: { skipDm?: boolean }) => {
      skipDm.push(req.skipDm === true);
      return { ok: true as const, status: 'sent' as const, deduped: false, requestId: 'cr_direct', authorizeUrl: URL };
    });
    const result = await askPlatformToAuthorize({
      botConfig: config, openId: 'ou_alice', tools: ['lark-cli'], sessionId: SESSION, turnId: TURN,
      inPlaceDelivery: delivery({ boundLarkOnDemand: true, continuation: controller, getStatus }),
    }, {
      unionIdFor: async () => {
        unionCalls += 1;
        // A machine rebind lands inside the fallback's second union resolution.
        if (rebound && unionCalls === 2) {
          writePlatformBinding({
            platformUrl: 'https://platform.example.test', machineId: 'machine-2',
            machineToken: 'machine-secret-2', name: 'Other host',
          });
        }
        return 'on_sender';
      },
      request: send as any,
    });
    if (rebound) {
      expect(skipDm).toEqual([true]);
      expect(result).toEqual({ kind: 'unavailable', guardRefused: true });
      expect(controller.size()).toBe(0);
    } else {
      // Positive control: unchanged binding still completes the DM fallback.
      expect(skipDm).toEqual([true, false]);
      expect(result).toMatchObject({ kind: 'sent' });
    }
  });

  it('keeps the request union snapshot when the person was unknown at construction', async () => {
    const { controller, getStatus } = realContinuation();
    vi.spyOn(people, 'personOf').mockReturnValue(undefined);
    const result = await askPlatformToAuthorize({
      botConfig: config, openId: 'ou_alice', tools: ['lark-cli'], sessionId: SESSION, turnId: TURN,
      inPlaceDelivery: delivery({ boundLarkOnDemand: true, continuation: controller, getStatus }),
    }, {
      unionIdFor: async () => 'on_sender',
      request: async () => ({ ok: true, status: 'sent', deduped: false, requestId: 'cr_direct', authorizeUrl: URL }),
    });
    expect(result).toMatchObject({ kind: 'sent', autoContinue: true });
    bumpCliAuthEpoch('on_sender');
    await vi.advanceTimersByTimeAsync(2_000);
    expect(getStatus).not.toHaveBeenCalled();
    expect(controller.size()).toBe(0);
  });

  it('rechecks union revocation before rejected and completed card writes', async () => {
    vi.spyOn(people, 'personOf').mockReturnValue({ unionId: 'on_sender', appId: APP });
    const deliver = delivery({ boundLarkOnDemand: true });
    const lark = { ...request, tools: ['lark-cli'] as const };
    await deliver(lark);
    await registration.completeCard('submitted');
    continuation.register.mockReturnValueOnce(false);
    await deliver({ ...lark, requestId: 'cr_rejected' });
    const beforeDone = ephemeral.mock.calls[1][4].beforeWrite;
    const beforeRejected = ephemeral.mock.calls[2][4].beforeWrite;
    expect(beforeDone).not.toThrow();
    expect(beforeRejected).not.toThrow();
    bumpCliAuthEpoch('on_sender');
    expect(beforeDone).toThrow();
    expect(beforeRejected).toThrow();
  });

  for (const chatType of ['p2p', 'group'] as const) {
    it(`keeps the attended result when a manual duplicate writes first in ${chatType}`, async () => {
      ds.chatType = chatType;
      const { controller, continueAfter, getStatus } = realContinuation();
      vi.spyOn(turnCliIdentity, 'retryTransientTurnIdentity').mockResolvedValue(undefined);
      vi.spyOn(cliIdentity, 'recallProvenIdentityContent').mockReturnValue("BOTMUX_IDENTITY_MODE='user'");
      let release!: (id: string) => void;
      const pending = new Promise<string>(resolve => { release = resolve; });
      if (chatType === 'p2p') directMessage.mockReturnValueOnce(pending);
      else ephemeral.mockReturnValueOnce(pending);
      const options = { continuation: controller, getStatus };
      const attended = delivery(options)(request);
      await delivery({ ...options, continuationTurnId: undefined })(request);
      release('om_attended');
      await attended;
      await vi.advanceTimersByTimeAsync(2_000);
      expect(continueAfter).toHaveBeenCalledOnce();
      const card = chatType === 'p2p' ? update.mock.calls[0][2] : ephemeral.mock.calls[2][3];
      expect(JSON.parse(card as string).elements[0].text.content).toBe(t('card.platform_authorization.done_body'));
    });

    it.each(['session_changed', 'wait_superseded', 'dispatch_unknown', 'submitted'])(
      `reflects %s in the ${chatType} completion card only after dispatch`, async outcome => {
        ds.chatType = chatType;
        const { controller, continueAfter, getStatus } = realContinuation();
        vi.spyOn(turnCliIdentity, 'retryTransientTurnIdentity').mockResolvedValue(undefined);
        vi.spyOn(cliIdentity, 'recallProvenIdentityContent').mockReturnValue("BOTMUX_IDENTITY_MODE='user'");
        let settle!: (value: string) => void;
        continueAfter.mockReturnValueOnce(new Promise<string>(resolve => { settle = resolve; }));
        const completions = () => chatType === 'p2p'
          ? update.mock.calls.map(call => call[2])
          : ephemeral.mock.calls.slice(1).map(call => call[3]);

        await delivery({ continuation: controller, getStatus })(request);
        await vi.advanceTimersByTimeAsync(2_000);
        expect(continueAfter).toHaveBeenCalledOnce();
        expect(completions()).toHaveLength(0);
        settle(outcome);
        await vi.advanceTimersByTimeAsync(5_000);
        expect(completions()).toHaveLength(1);
        const body = JSON.parse(completions()[0] as string).elements[0].text.content;
        expect(body).toBe(t(outcome === 'submitted'
          ? 'card.platform_authorization.done_body' : 'card.platform_authorization.done_unconfirmed'));
        expect(controller.size()).toBe(0);
      },
    );
  }

  it('does not write the stale completion PATCH after human intervention during p2p dispatch', async () => {
    ds.chatType = 'p2p';
    const { controller, continueAfter, getStatus } = realContinuation();
    vi.spyOn(turnCliIdentity, 'retryTransientTurnIdentity').mockResolvedValue(undefined);
    vi.spyOn(cliIdentity, 'recallProvenIdentityContent').mockReturnValue("BOTMUX_IDENTITY_MODE='user'");
    let settle!: (value: string) => void;
    continueAfter.mockReturnValueOnce(new Promise<string>(resolve => { settle = resolve; }));

    await delivery({ continuation: controller, getStatus })(request);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(continueAfter).toHaveBeenCalledOnce();

    ds.lastHumanMessageAt = 103_000;
    settle('wait_superseded');
    await vi.advanceTimersByTimeAsync(10);
    expect(update).not.toHaveBeenCalled();
    expect(controller.size()).toBe(0);
  });

  it('keeps the check-first wording when the p2p completion PATCH fails for an uncertain result', async () => {
    ds.chatType = 'p2p';
    const { controller, continueAfter, getStatus } = realContinuation();
    vi.spyOn(turnCliIdentity, 'retryTransientTurnIdentity').mockResolvedValue(undefined);
    vi.spyOn(cliIdentity, 'recallProvenIdentityContent').mockReturnValue("BOTMUX_IDENTITY_MODE='user'");
    update.mockRejectedValueOnce(new Error('card withdrawn'));
    let settle!: (value: string) => void;
    continueAfter.mockReturnValueOnce(new Promise<string>(resolve => { settle = resolve; }));

    await delivery({ continuation: controller, getStatus })(request);
    await vi.advanceTimersByTimeAsync(2_000);
    settle('dispatch_unknown');
    await vi.advanceTimersByTimeAsync(10);

    const fallback = directMessage.mock.calls.find(call => call[3] === 'text');
    expect(fallback).toBeTruthy();
    expect(fallback![2]).toBe(t('card.platform_authorization.done_unconfirmed'));
  });

  it('re-checks human/turn identity in the completion write fence for uncertain results', async () => {
    ds.chatType = 'p2p';
    const { controller, continueAfter, getStatus } = realContinuation();
    vi.spyOn(turnCliIdentity, 'retryTransientTurnIdentity').mockResolvedValue(undefined);
    vi.spyOn(cliIdentity, 'recallProvenIdentityContent').mockReturnValue("BOTMUX_IDENTITY_MODE='user'");
    let settle!: (value: string) => void;
    continueAfter.mockReturnValueOnce(new Promise<string>(resolve => { settle = resolve; }));

    await delivery({ continuation: controller, getStatus })(request);
    await vi.advanceTimersByTimeAsync(2_000);
    settle('dispatch_unknown');
    await vi.advanceTimersByTimeAsync(10);

    const fence = update.mock.calls[0]![3].beforeWrite as () => void;
    expect(() => fence()).not.toThrow();
    // A human turn lands after the controller's liveness check but before write.
    ds.lastHumanMessageAt = 103_000;
    expect(() => fence()).toThrow();
  });

  it('keeps the weaker fence for a confirmed submitted completion despite later human input', async () => {
    ds.chatType = 'p2p';
    const { controller, continueAfter, getStatus } = realContinuation();
    vi.spyOn(turnCliIdentity, 'retryTransientTurnIdentity').mockResolvedValue(undefined);
    vi.spyOn(cliIdentity, 'recallProvenIdentityContent').mockReturnValue("BOTMUX_IDENTITY_MODE='user'");
    let settle!: (value: string) => void;
    continueAfter.mockReturnValueOnce(new Promise<string>(resolve => { settle = resolve; }));

    await delivery({ continuation: controller, getStatus })(request);
    await vi.advanceTimersByTimeAsync(2_000);
    settle('submitted');
    await vi.advanceTimersByTimeAsync(10);

    const fence = update.mock.calls[0]![3].beforeWrite as () => void;
    ds.lastHumanMessageAt = 103_000;
    expect(() => fence()).not.toThrow();
  });

  it('applies the strict fence to the p2p PATCH-failure text fallback too', async () => {
    ds.chatType = 'p2p';
    const { controller, continueAfter, getStatus } = realContinuation();
    vi.spyOn(turnCliIdentity, 'retryTransientTurnIdentity').mockResolvedValue(undefined);
    vi.spyOn(cliIdentity, 'recallProvenIdentityContent').mockReturnValue("BOTMUX_IDENTITY_MODE='user'");
    update.mockRejectedValueOnce(new Error('card withdrawn'));
    let settle!: (value: string) => void;
    continueAfter.mockReturnValueOnce(new Promise<string>(resolve => { settle = resolve; }));

    await delivery({ continuation: controller, getStatus })(request);
    await vi.advanceTimersByTimeAsync(2_000);
    settle('dispatch_unknown');
    await vi.advanceTimersByTimeAsync(10);

    const fallback = directMessage.mock.calls.find(call => call[3] === 'text');
    expect(fallback).toBeTruthy();
    const fence = fallback![6].beforeWrite as () => void;
    expect(() => fence()).not.toThrow();
    ds.lastCliInputTurnId = 'om_a_new_turn';
    expect(() => fence()).toThrow();
  });

  it('disabling triggerUserAuth while waiting revokes the authorization wait', async () => {
    ds.chatType = 'p2p';
    const { controller, continueAfter, getStatus } = realContinuation();
    const retry = vi.spyOn(turnCliIdentity, 'retryTransientTurnIdentity').mockResolvedValue(undefined);
    await delivery({ continuation: controller, getStatus })(request);
    vi.mocked(botRegistry.getBot).mockReturnValue({ config: {
      ...config, triggerUserAuth: { enabled: false, capabilities: [], credentialSource: 'local' },
    }, botName: 'Direct Bot' } as any);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(getStatus).not.toHaveBeenCalled();
    expect(retry).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
    expect(continueAfter).not.toHaveBeenCalled();
    expect(controller.size()).toBe(0);
  });

  for (const chatType of ['p2p', 'group'] as const) {
    for (const transition of ['shutdown', 'new input', 'worker replacement'] as const) {
      it(`does not promise a restart when ${transition} races a ${chatType} card`, async () => {
        ds.chatType = chatType;
        const { controller, continueAfter, getStatus } = realContinuation();
        let release!: (messageId: string) => void;
        const pending = new Promise<string>(resolve => { release = resolve; });
        const send = chatType === 'p2p' ? directMessage : ephemeral;
        send.mockImplementation(() => pending);
        const delivering = delivery({ continuation: controller, getStatus })(request);
        expect(send).toHaveBeenCalledOnce();
        const card = JSON.parse(send.mock.calls[0]![chatType === 'p2p' ? 2 : 3] as string);
        expect(card.elements.at(-1).text.content).toBe(t('card.platform_authorization.pending_hint'));
        if (transition === 'shutdown') controller.close();
        if (transition === 'new input') ds.lastHumanMessageAt++;
        if (transition === 'worker replacement') ds.workerGeneration++;
        release('om_delayed');
        expect(await delivering).toEqual({ autoContinue: false });
        expect(controller.size()).toBe(0);
        await vi.advanceTimersByTimeAsync(20_000);
        expect(getStatus).not.toHaveBeenCalled();
        expect(continueAfter).not.toHaveBeenCalled();
        expect(update).not.toHaveBeenCalled();
        expect(send).toHaveBeenCalledOnce();
      });
    }
  }

  it('a card delivery completing after close cannot re-arm or dispatch', async () => {
    ds.chatType = 'p2p';
    const { controller, continueAfter, getStatus } = realContinuation();
    let release!: (messageId: string) => void;
    directMessage.mockImplementation(() => new Promise<string>(resolve => { release = resolve; }));
    const delivering = delivery({ continuation: controller, getStatus })(request);
    await Promise.resolve();
    expect(directMessage).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(getStatus).not.toHaveBeenCalled();
    expect(continueAfter).not.toHaveBeenCalled();
    controller.close();
    release('om_late_private');
    expect(await delivering).toEqual({ autoContinue: false });
    expect(controller.size()).toBe(0);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(getStatus).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
    expect(continueAfter).not.toHaveBeenCalled();
  });

  it('keeps attended duplicates manual when a schedule-only wait shares the request key', async () => {
    const { controller, continueAfter, getStatus } = realContinuation();
    expect(await delivery({
      continuationTurnId: undefined, schedule: true, continuation: controller, getStatus,
    })(request)).toEqual({ autoContinue: false });
    const manualCard = buildPlatformAuthorizationCard({
      services: request.tools, botName: 'Direct Bot', machineName: 'Build host',
      authorizeUrl: request.authorizeUrl, autoContinue: false,
    });

    expect(await delivery({ continuation: controller, getStatus })(request)).toEqual({ autoContinue: false });
    expect(ephemeral.mock.calls.at(-1)![3]).toBe(manualCard);
    expect(controller.size()).toBe(1);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(getStatus).toHaveBeenCalledOnce();
    expect(continueAfter).not.toHaveBeenCalled();
    expect(controller.size()).toBe(0);

    // The retired non-auto completion must not become evidence of submission.
    expect(await delivery({ continuation: controller, getStatus })(request)).toEqual({ autoContinue: false });
    expect(ephemeral.mock.calls.at(-1)![3]).toBe(manualCard);
    expect(controller.size()).toBe(0);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(getStatus).toHaveBeenCalledOnce();
    expect(continueAfter).not.toHaveBeenCalled();
  });

  it('rejects a late card write after its undelivered registration expires', async () => {
    const { controller, continueAfter, getStatus } = realContinuation();
    let write!: () => void;
    ephemeral.mockImplementation((_app, _chat, _open, _card, options) => new Promise<string>((resolve, reject) => {
      write = () => {
        try {
          options!.beforeWrite?.();
          resolve('om_late_expired');
        } catch (error) { reject(error); }
      };
    }));
    const delivering = delivery({ continuation: controller, getStatus })(request);
    const settled = delivering.then(
      value => ({ kind: 'resolved' as const, value }),
      (error: unknown) => ({ kind: 'rejected' as const, error }),
    );
    await Promise.resolve();
    await vi.advanceTimersByTimeAsync(300_000);
    expect(controller.size()).toBe(0);
    expect(getStatus).not.toHaveBeenCalled();

    write();
    const settledResult = await settled;
    expect(settledResult.kind).toBe('rejected');
    expect(continueAfter).not.toHaveBeenCalled();
  });

  it('uses a manual card for a deduped redelivery after the original wait was terminated (#5743)', async () => {
    const { controller, continueAfter, getStatus } = realContinuation();
    vi.spyOn(turnCliIdentity, 'retryTransientTurnIdentity').mockResolvedValue(undefined);
    vi.spyOn(cliIdentity, 'recallProvenIdentityContent').mockReturnValue("BOTMUX_IDENTITY_MODE='user'");
    continueAfter.mockResolvedValueOnce('turn_in_progress');
    const requests: any[] = [];
    const deps = {
      now: () => Date.now(),
      unionIdFor: async () => 'on_alice',
      request: async (input: any) => {
        requests.push(input);
        return {
          ok: true as const, status: 'sent' as const, deduped: requests.length > 1,
          requestId: request.requestId, authorizeUrl: request.authorizeUrl,
        };
      },
    };
    const ask = () => askPlatformToAuthorize({
      botConfig: config, openId: 'ou_alice', sessionId: SESSION, turnId: TURN,
      inPlaceDelivery: delivery({ continuation: controller, getStatus }),
    }, deps);

    expect(await ask()).toMatchObject({ kind: 'sent', delivery: 'in_place', autoContinue: true });
    await vi.advanceTimersByTimeAsync(2_000);
    expect(continueAfter).toHaveBeenCalledOnce();
    expect(controller.size()).toBe(1);
    ds.lastHumanMessageAt = 103_000;
    await vi.advanceTimersByTimeAsync(5_000);
    expect(controller.size()).toBe(0);

    // The caller cache has expired, while the platform deduplicates to cr_direct.
    await vi.advanceTimersByTimeAsync(181_000);
    expect(await ask()).toMatchObject({
      kind: 'sent', delivery: 'in_place', deduped: true, autoContinue: false,
    });
    expect(requests).toHaveLength(2);
    const secondCard = ephemeral.mock.calls.at(-1)![3] as string;
    const reference = {
      services: request.tools, botName: 'Direct Bot', machineName: 'Build host',
      authorizeUrl: request.authorizeUrl,
    };
    const manualCard = buildPlatformAuthorizationCard({ ...reference, autoContinue: false });
    const automaticCard = buildPlatformAuthorizationCard({ ...reference, autoContinue: true });
    expect(manualCard).not.toBe(automaticCard);
    expect(secondCard).toBe(manualCard);
    expect(controller.size()).toBe(0);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(continueAfter).toHaveBeenCalledOnce();
  });

  it('falls back to the platform DM request after the real local delivery fails', async () => {
    const { controller, continueAfter, getStatus } = realContinuation();
    ephemeral.mockRejectedValue(new Error('topic groups do not support ephemeral cards'));
    const requests: any[] = [];
    const result = await askPlatformToAuthorize({
      botConfig: config, openId: 'ou_alice', sessionId: SESSION, turnId: TURN,
      inPlaceDelivery: delivery({ continuation: controller, getStatus }),
    }, {
      unionIdFor: async () => 'on_alice',
      request: async requestInput => {
        requests.push(requestInput);
        return {
          ok: true, status: 'sent', deduped: requests.length > 1,
          requestId: 'cr_direct', authorizeUrl: URL,
        };
      },
    });
    expect(requests.map(item => item.skipDm)).toEqual([true, false]);
    expect(result).toMatchObject({ kind: 'sent', requestId: 'cr_direct' });
    expect(result).not.toMatchObject({ delivery: 'in_place' });
    expect(controller.size()).toBe(0);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(getStatus).not.toHaveBeenCalled();
    expect(continueAfter).not.toHaveBeenCalled();
  });
});
