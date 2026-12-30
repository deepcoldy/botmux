import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { config } from '../src/config.js';
import { sendOwnerTextViaPrivateBot } from '../src/core/owner-bot-user-send.js';
import { sendOwnerTextViaPlatform } from '../src/core/owner-platform-send.js';
import { NATIVE_OWNER_SEND_SCOPE } from '../src/core/native-owner-send-policy.js';
import { NativeOwnerSendService } from '../src/core/native-owner-send.js';

const tempDirs: string[] = [];
const oldDataDir = config.session.dataDir;

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  config.session.dataDir = oldDataDir;
  while (tempDirs.length) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

function nativeService(
    channel: 'private-bot' | 'platform',
    sendPrivateBot: any,
    sendPlatform?: any,
    extras: { now?: () => number; ledgerDataDir?: string | null } = {},
  ) {
    const bot = {
      larkAppId: 'cli_required_echo', larkAppSecret: 'test-secret', name: 'Required Echo',
      brand: 'feishu' as const, nativeOwnerSendEnabled: true,
    };
    const session = {
      sessionId: 'sess_required_echo', chatId: 'oc_required_echo', chatType: 'group' as const,
      rootMessageId: 'om_required_root', larkAppId: bot.larkAppId, status: 'active',
    };
    return new NativeOwnerSendService({
      readBot: () => bot,
      readBotOpenId: () => 'ou_required_self',
      readOwner: () => ({ state: 'resolved', openId: 'ou_required_owner', unionId: 'on_required_owner' }),
      findSession: id => id === session.sessionId ? session as any : undefined,
      resolveChatMode: async () => 'group',
      fetchChatBotRosterPage: async () => ({ ok: true, page: { items: [], hasMore: false } }),
      probeCoordinator: {
        probe: async () => ({
          canSend: true, activeChannel: channel, overall: 'ready',
          appSupport: { state: 'supported' }, userAuth: { state: 'authorized' },
        }),
        invalidate: () => {},
      } as any,
      readUserTokenEpoch: () => 1,
      sendPrivateBot,
      ...(sendPlatform ? { sendPlatform } : {}),
      noteOwnerMessageAliases: () => {},
      ...(extras.now ? { now: extras.now } : {}),
      ...(extras.ledgerDataDir !== undefined ? { ledgerDataDir: extras.ledgerDataDir } : { ledgerDataDir: null }),
    });
  }

describe('native owner-send mandatory echo evidence', () => {
  it('enforces mandatory echo evidence through both native service confirm paths', async () => {
    const privatePost = vi.fn(async () => ({ status: 200, json: { code: 0, data: { message_id: 'om_private_must_not_send' } } }));
    const privateService = nativeService('private-bot', (input: any) => sendOwnerTextViaPrivateBot(input, {
      checkScopes: vi.fn(() => ({ state: 'ready', missingScopes: [] })) as any,
      resolveToken: vi.fn(async () => ({ accessToken: 'u-test', scopes: [NATIVE_OWNER_SEND_SCOPE] })) as any,
      noteOutbound: vi.fn(() => { throw new Error('outbox unavailable'); }) as any,
      provenanceDataDir: tempDir('botmux-native-private-'),
      post: privatePost as any,
    }));
    const privatePreview = await privateService.createPreview('sess_required_echo', {
      mode: 'reply_origin_topic', text: 'Native private confirm must not bypass required echo',
    });
    await expect(privateService.confirmSend('sess_required_echo', {
      confirmationToken: privatePreview.confirmationToken,
      clientRequestId: privatePreview.clientRequestId,
      payloadDigest: privatePreview.payloadDigest,
    })).rejects.toMatchObject({ code: 'echo_evidence_unavailable' });
    expect(privatePost).not.toHaveBeenCalled();

    const root = tempDir('botmux-native-platform-');
    const blocker = join(root, 'not-a-directory');
    writeFileSync(blocker, 'x');
    config.session.dataDir = join(blocker, 'child');
    const platformPost = vi.fn(async () => ({ status: 200, json: { code: 0, data: { message_id: 'om_platform_must_not_send' } } }));
    const platformService = nativeService('platform', undefined, (input: any) => sendOwnerTextViaPlatform(input, {
      requestGrant: vi.fn(async () => ({
        ok: true as const,
        value: {
          tool: 'lark-cli' as const,
          unionId: 'on_required_owner',
          variables: {
            LARKSUITE_CLI_APP_ID: 'cli_required_echo',
            LARKSUITE_CLI_USER_ACCESS_TOKEN: 'u-platform-test',
          },
          expiresAt: Date.now() + 60_000,
        },
      })) as any,
      post: platformPost as any,
      get: vi.fn() as any,
      resolveUnionId: vi.fn(async () => 'on_required_owner'),
      provenanceDataDir: join(root, 'provenance'),
    }));
    const platformPreview = await platformService.createPreview('sess_required_echo', {
      mode: 'reply_origin_topic', text: 'Native platform confirm must not bypass required echo',
    });
    await expect(platformService.confirmSend('sess_required_echo', {
      confirmationToken: platformPreview.confirmationToken,
      clientRequestId: platformPreview.clientRequestId,
      payloadDigest: platformPreview.payloadDigest,
    })).rejects.toMatchObject({ code: 'echo_evidence_unavailable' });
    expect(platformPost).not.toHaveBeenCalled();
  });

  it('fails private-Bot native send before POST when required outbox evidence cannot be written', async () => {
    const post = vi.fn(async () => ({ status: 200, json: { code: 0, data: { message_id: 'om_must_not_send' } } }));
    const outcome = await sendOwnerTextViaPrivateBot({
      bot: { larkAppId: 'cli_required_echo', larkAppSecret: 'test-secret', brand: 'feishu', nativeOwnerSendEnabled: true },
      openId: 'ou_required_owner',
      target: { chatId: 'oc_required_echo' },
      text: 'Required echo evidence must be durable before POST',
      clientRequestId: 'required-echo-request',
      echo: {
        chatIds: ['oc_required_echo'],
        owner: { openId: 'ou_required_owner', unionId: 'on_required_owner' },
        required: true,
      },
    }, {
      checkScopes: vi.fn(() => ({ state: 'ready', missingScopes: [] })) as any,
      resolveToken: vi.fn(async () => ({ accessToken: 'u-test', scopes: [NATIVE_OWNER_SEND_SCOPE] })) as any,
      noteOutbound: vi.fn(() => { throw new Error('outbox unavailable'); }) as any,
      provenanceDataDir: tempDir('botmux-required-private-'),
      post: post as any,
    });
    expect(outcome).toEqual({ ok: false, code: 'echo_evidence_unavailable', providerAttempted: false });
    expect(post).not.toHaveBeenCalled();
  });

  it('fails platform native send before POST when required outbox evidence cannot be written', async () => {
    const root = tempDir('botmux-required-platform-');
    const blocker = join(root, 'not-a-directory');
    writeFileSync(blocker, 'x');
    config.session.dataDir = join(blocker, 'child');
    const post = vi.fn(async () => ({ status: 200, json: { code: 0, data: { message_id: 'om_must_not_send' } } }));
    const outcome = await sendOwnerTextViaPlatform({
      bot: { larkAppId: 'cli_required_platform', larkAppSecret: 'test-secret', brand: 'feishu', nativeOwnerSendEnabled: true },
      owner: { openId: 'ou_required_owner', unionId: 'on_required_owner' },
      sessionId: 'sess_required_platform',
      target: { chatId: 'oc_required_platform' },
      text: 'Platform required echo evidence must be durable before POST',
      clientRequestId: 'required-platform-request',
      echo: {
        chatIds: ['oc_required_platform'],
        owner: { openId: 'ou_required_owner', unionId: 'on_required_owner' },
        required: true,
      },
    }, {
      requestGrant: vi.fn(async () => ({
        ok: true as const,
        value: {
          tool: 'lark-cli' as const,
          unionId: 'on_required_owner',
          variables: {
            LARKSUITE_CLI_APP_ID: 'cli_required_platform',
            LARKSUITE_CLI_USER_ACCESS_TOKEN: 'u-platform-test',
          },
          expiresAt: Date.now() + 60_000,
        },
      })) as any,
      post: post as any,
      get: vi.fn() as any,
      resolveUnionId: vi.fn(async () => 'on_required_owner'),
      provenanceDataDir: join(root, 'provenance'),
    });
    expect(outcome).toEqual({ ok: false, code: 'echo_evidence_unavailable', providerAttempted: false });
    expect(post).not.toHaveBeenCalled();
  });
});

describe('native owner-send lease and uncertainty recovery', () => {
  it('preserves the original uncertain outcome when a same-key retry fails before POST', async () => {
    const providerKeys: string[] = [];
    let attempts = 0;
    const sendPrivateBot = vi.fn(async (input: any) => {
      attempts += 1;
      providerKeys.push(input.clientRequestId);
      return attempts === 1
        ? { ok: false as const, code: 'lark_send_network', providerAttempted: true as const }
        : { ok: false as const, code: 'echo_evidence_unavailable', providerAttempted: false as const };
    });
    const service = nativeService('private-bot', sendPrivateBot);
    const preview = await service.createPreview('sess_required_echo', {
      mode: 'reply_origin_topic', text: 'The original provider attempt remains uncertain',
    });
    const body = {
      confirmationToken: preview.confirmationToken,
      clientRequestId: preview.clientRequestId,
      payloadDigest: preview.payloadDigest,
      bodyText: preview.bodyText,
    };
    await expect(service.confirmSend('sess_required_echo', body)).rejects.toMatchObject({
      code: 'lark_send_network',
      details: { outcomeUnknown: true },
    });
    await expect(service.confirmSend('sess_required_echo', body)).rejects.toMatchObject({
      code: 'echo_evidence_unavailable',
      details: { outcomeUnknown: true, retryHint: 'reuse_confirmation' },
    });
    expect(providerKeys).toHaveLength(2);
    expect(providerKeys[0]).toBe(providerKeys[1]);
  });

  it('recovers stale RAM in-flight leases for same-key retry and preview capacity after 90 seconds', async () => {
    let clock = 1_700_000_000_000;
    const providerKeys: string[] = [];
    const releases: Array<(value: any) => void> = [];
    const sendPrivateBot = vi.fn(async (input: any) => {
      const callIndex = providerKeys.push(input.clientRequestId);
      if (callIndex === 257) return { ok: true as const, messageId: 'om_lease_recovered' };
      return new Promise(resolve => { releases.push(resolve); });
    });
    const service = nativeService('private-bot', sendPrivateBot, undefined, {
      now: () => clock,
      ledgerDataDir: tempDir('botmux-lease-ram-recovery-'),
    });
    const previews: any[] = [];
    const pending: Array<Promise<unknown>> = [];
    try {
      for (let i = 0; i < 256; i += 1) {
        const preview = await service.createPreview('sess_required_echo', {
          mode: 'reply_origin_topic', text: `recover stale RAM lease ${i}`,
        });
        previews.push(preview);
        pending.push(service.confirmSend('sess_required_echo', {
          confirmationToken: preview.confirmationToken,
          clientRequestId: preview.clientRequestId,
          payloadDigest: preview.payloadDigest,
        }));
      }
      clock += 91_000;
      const first = previews[0]!;
      const recovered = await service.confirmSend('sess_required_echo', {
        confirmationToken: first.confirmationToken,
        clientRequestId: first.clientRequestId,
        payloadDigest: first.payloadDigest,
        bodyText: first.bodyText,
      });
      expect(recovered).toMatchObject({ sent: true, messageId: 'om_lease_recovered' });
      expect(providerKeys[0]).toBe(providerKeys[256]);

      await expect(service.createPreview('sess_required_echo', {
        mode: 'reply_origin_topic', text: 'a new operation after all stale leases recovered',
      })).resolves.toMatchObject({ sessionId: 'sess_required_echo' });
    } finally {
      for (const release of releases) release({ ok: false, code: 'provider_timeout', providerAttempted: true });
      await Promise.allSettled(pending);
    }
  });
  it('keeps the capacity invariant when an original ticket is restored after same-operation re-preview', async () => {
    let clock = 1_700_000_000_000;
    const releases: Array<(value: any) => void> = [];
    let calls = 0;
    const service = nativeService('private-bot', async () => {
      calls += 1;
      if (calls === 257) return { ok: true as const, messageId: 'om_restore_capacity' };
      return new Promise(resolve => { releases.push(resolve); });
    }, undefined, {
      now: () => clock,
      ledgerDataDir: tempDir('botmux-restore-capacity-'),
    });
    const previews: any[] = [];
    const pending: Array<Promise<unknown>> = [];
    try {
      for (let i = 0; i < 256; i += 1) {
        const preview = await service.createPreview('sess_required_echo', {
          mode: 'reply_origin_topic', text: `restore capacity operation ${i}`,
        });
        previews.push(preview);
        pending.push(service.confirmSend('sess_required_echo', {
          confirmationToken: preview.confirmationToken,
          clientRequestId: preview.clientRequestId,
          payloadDigest: preview.payloadDigest,
        }));
      }
      clock += 91_000;
      const first = previews[0]!;
      const repreview = await service.createPreview('sess_required_echo', {
        mode: 'reply_origin_topic', text: 'restore capacity operation 0',
      });
      expect(repreview.clientRequestId).toBe(first.clientRequestId);
      const recovered = await service.confirmSend('sess_required_echo', {
        confirmationToken: first.confirmationToken,
        clientRequestId: first.clientRequestId,
        payloadDigest: first.payloadDigest,
        bodyText: first.bodyText,
      });
      expect(recovered).toMatchObject({ sent: true, messageId: 'om_restore_capacity' });
      // The restore path must use the same admission as a fresh preview rather
      // than inserting over the cap after the same-operation preview evicted RAM.
      expect((service as any).confirmations.size).toBeLessThanOrEqual(256);
      await expect(service.createPreview('sess_required_echo', {
        mode: 'reply_origin_topic', text: 'a different operation after original-ticket recovery',
      })).resolves.toMatchObject({ sessionId: 'sess_required_echo' });
      expect((service as any).confirmations.size).toBeLessThanOrEqual(256);
    } finally {
      for (const release of releases) release({ ok: false, code: 'provider_timeout', providerAttempted: true });
      await Promise.allSettled(pending);
    }
  });
  it('preserves uncertain retry metadata when restore admission is full, then recovers after the lease', async () => {
    let clock = 1_700_000_000_000;
    const dataDir = tempDir('botmux-capacity-uncertain-metadata-');
    const providerKeys: string[] = [];
    const releases: Array<(value: any) => void> = [];
    const sendPrivateBot = vi.fn(async (input: any) => {
      const call = providerKeys.push(input.clientRequestId);
      if (call === 513) return { ok: true as const, messageId: 'om_capacity_uncertain_retry' };
      return new Promise(resolve => { releases.push(resolve); });
    });
    const serviceA = nativeService('private-bot', sendPrivateBot, undefined, {
      now: () => clock, ledgerDataDir: dataDir,
    });
    const firstPreviews: any[] = [];
    const pending: Array<Promise<unknown>> = [];
    try {
      for (let i = 0; i < 256; i += 1) {
        const preview = await serviceA.createPreview('sess_required_echo', {
          mode: 'reply_origin_topic', text: `older uncertain operation ${i}`,
        });
        firstPreviews.push(preview);
        pending.push(serviceA.confirmSend('sess_required_echo', {
          confirmationToken: preview.confirmationToken,
          clientRequestId: preview.clientRequestId,
          payloadDigest: preview.payloadDigest,
        }));
      }
      clock += 91_000;
      const serviceB = nativeService('private-bot', sendPrivateBot, undefined, {
        now: () => clock, ledgerDataDir: dataDir,
      });
      for (let i = 0; i < 256; i += 1) {
        const preview = await serviceB.createPreview('sess_required_echo', {
          mode: 'reply_origin_topic', text: `fresh in-flight operation ${i}`,
        });
        pending.push(serviceB.confirmSend('sess_required_echo', {
          confirmationToken: preview.confirmationToken,
          clientRequestId: preview.clientRequestId,
          payloadDigest: preview.payloadDigest,
        }));
      }
      const original = firstPreviews[0]!;
      const originalBody = {
        confirmationToken: original.confirmationToken,
        clientRequestId: original.clientRequestId,
        payloadDigest: original.payloadDigest,
        bodyText: original.bodyText,
      };
      await expect(serviceB.confirmSend('sess_required_echo', originalBody)).rejects.toMatchObject({
        code: 'confirmation_capacity_exceeded',
        details: { outcomeUnknown: true, retryHint: 'reuse_confirmation' },
      });
      expect((serviceB as any).confirmations.size).toBe(256);
      expect(providerKeys).toHaveLength(512);

      clock += 91_000;
      const recovered = await serviceB.confirmSend('sess_required_echo', originalBody);
      expect(recovered).toMatchObject({ sent: true, messageId: 'om_capacity_uncertain_retry' });
      expect(providerKeys[0]).toBe(providerKeys[512]);
      expect((serviceB as any).confirmations.size).toBeLessThanOrEqual(256);
    } finally {
      for (const release of releases) release({ ok: false, code: 'provider_timeout', providerAttempted: true });
      await Promise.allSettled(pending);
    }
  });
});

describe('native owner-send in-memory confirmation capacity', () => {
  it('rejects the 257th preview instead of returning an already-evicted token, and recovers after old attempts settle', async () => {
    const releases: Array<(value: unknown) => void> = [];
    const bot = {
      larkAppId: 'cli_map_capacity', larkAppSecret: 'test-secret', name: 'Map Capacity',
      brand: 'feishu' as const, nativeOwnerSendEnabled: true,
    };
    const session = {
      sessionId: 'sess_map_capacity', chatId: 'oc_map_capacity', chatType: 'group' as const,
      rootMessageId: 'om_map_root', larkAppId: bot.larkAppId, status: 'active',
    };
    const service = new NativeOwnerSendService({
      readBot: () => bot,
      readBotOpenId: () => 'ou_map_self',
      readOwner: () => ({ state: 'resolved', openId: 'ou_map_owner', unionId: 'on_map_owner' }),
      findSession: id => id === session.sessionId ? session as any : undefined,
      resolveChatMode: async () => 'group',
      fetchChatBotRosterPage: async () => ({ ok: true, page: { items: [], hasMore: false } }),
      probeCoordinator: {
        probe: async () => ({
          canSend: true, activeChannel: 'private-bot', overall: 'ready',
          appSupport: { state: 'supported' }, userAuth: { state: 'authorized' },
        }),
        invalidate: () => {},
      } as any,
      readUserTokenEpoch: () => 1,
      sendPrivateBot: async () => new Promise(resolve => { releases.push(resolve); }),
      noteOwnerMessageAliases: () => {},
      ledgerDataDir: null,
    });
    const pending: Array<Promise<unknown>> = [];
    try {
      for (let i = 0; i < 256; i += 1) {
        const preview = await service.createPreview(session.sessionId, {
          mode: 'reply_origin_topic', text: 'fill all in-memory confirmation slots',
        });
        pending.push(service.confirmSend(session.sessionId, {
          confirmationToken: preview.confirmationToken,
          clientRequestId: preview.clientRequestId,
          payloadDigest: preview.payloadDigest,
        }));
      }
      await expect(service.createPreview(session.sessionId, {
        mode: 'reply_origin_topic', text: 'fill all in-memory confirmation slots',
      })).rejects.toMatchObject({ code: 'confirmation_capacity_exceeded', status: 409 });
      expect(releases).toHaveLength(256);
    } finally {
      for (const release of releases) release({ ok: false, code: 'provider_timeout', providerAttempted: true });
      await Promise.allSettled(pending);
    }

    await expect(service.createPreview(session.sessionId, {
      mode: 'reply_origin_topic', text: 'fill all in-memory confirmation slots',
    })).resolves.toMatchObject({ sessionId: session.sessionId });
  });
});
