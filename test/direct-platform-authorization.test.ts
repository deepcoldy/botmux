import './helpers/require-fenced-data-dir.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { directPlatformAuthorizationDelivery } from '../src/core/direct-platform-authorization.js';
import { askPlatformToAuthorize, __resetPlatformAuthorizationRequestForTest } from '../src/core/platform-authorization-request.js';
import { createPlatformAuthorizationContinuation } from '../src/core/platform-authorization-continuation.js';
import * as cliIdentity from '../src/core/cli-identity.js';
import * as turnCliIdentity from '../src/core/turn-cli-identity.js';
import { clearPlatformBinding, writePlatformBinding } from '../src/platform/binding.js';
import * as larkClient from '../src/im/lark/client.js';
import * as workerPool from '../src/core/worker-pool.js';
import { t } from '../src/i18n/index.js';
import * as botRegistry from '../src/bot-registry.js';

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

    await registration.completeCard();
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
    await registration.completeCard();
    expect(update).toHaveBeenCalledOnce();
    expect(update.mock.calls[0]![1]).toBe('om_private');
    expect(JSON.parse(update.mock.calls[0]![2] as string).header.template).toBe('green');
  });

  it('marks schedule creation as non-blocking and never arms automatic continuation', async () => {
    await delivery({ continuationTurnId: undefined, schedule: true })(request);
    const card = JSON.parse(ephemeral.mock.calls[0]![3] as string);
    expect(JSON.stringify(card)).toContain('任务已创建');
    expect(registration.autoContinue).toBe(false);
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
    controller.close();
    release('om_late_private');
    expect(await delivering).toEqual({ autoContinue: false });
    expect(controller.size()).toBe(0);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(getStatus).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
    expect(continueAfter).not.toHaveBeenCalled();
  });

  it('falls back to the platform DM request after the real local delivery fails', async () => {
    ephemeral.mockRejectedValue(new Error('topic groups do not support ephemeral cards'));
    const requests: any[] = [];
    const result = await askPlatformToAuthorize({
      botConfig: config, openId: 'ou_alice', sessionId: SESSION, turnId: TURN,
      inPlaceDelivery: delivery(),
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
    expect(continuation.register).not.toHaveBeenCalled();
  });
});
