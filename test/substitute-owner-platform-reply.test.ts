import { describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sendSubstituteOwnerFinal } from '../src/core/substitute-owner-reply.js';
import type { ImUserBridgeGateway } from '../src/core/plugins/im-user-bridge/gateway.js';
import { OutputDeliveryJournal, type OutputProviderEffectHooks } from '../src/services/output-delivery-journal.js';
import { outputSnapshot } from '../src/services/universal-output-handoff.js';
import { isPersonalSubstituteOwnerMessage } from '../src/services/personal-substitute-state-store.js';

const BOT = {
  larkAppId: 'cli_target', larkAppSecret: 'unused',
  plugins: ['generic_bridge'], substituteMode: { replyAsOwner: true },
};
const GLOBAL = {
  plugins: [],
  personalSubstitute: { enabled: true, targetBotAppId: 'cli_target', transport: 'platform' as const },
};
const POLICY = {
  personal: true as const,
  transport: 'platform' as const,
  personalOwner: { unionId: 'on_owner' },
};
const BASE = {
  bot: BOT,
  global: GLOBAL,
  sessionId: 'session-platform',
  chatId: 'oc_group',
  target: { mode: 'plain' as const, chatId: 'oc_group' },
  text: 'answer',
  clientRequestId: 'stable-platform-turn',
};

function grant() {
  return {
    ok: true as const,
    value: {
      tool: 'lark-cli' as const, unionId: 'on_owner', expiresAt: Date.now() + 60_000,
      variables: { LARKSUITE_CLI_APP_ID: 'cli_platform', LARKSUITE_CLI_USER_ACCESS_TOKEN: 'user-token-fixture' },
      grantedScopes: ['im:message.send_as_user'],
    },
  };
}

function platformDeps(post = vi.fn(async () => ({ status: 200, json: { code: 0, data: { message_id: 'om_platform' } } }))) {
  return { requestGrant: vi.fn(async () => grant()), post };
}

function forbiddenGateway() {
  return {
    send: vi.fn(async () => ({
      ok: true, status: 200, pluginId: 'generic_bridge',
      result: { ok: true, platform: 'lark', messageId: 'om_must_not_be_used' },
    })),
  } as unknown as ImUserBridgeGateway;
}

describe('platform owner-answer dispatch through the shared final-output path', () => {
  it('uses only the frozen platform channel, appends the personal signature once, and persists echo evidence', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'botmux-platform-owner-reply-'));
    vi.stubEnv('SESSION_DATA_DIR', directory);
    const gateway = forbiddenGateway();
    const deps = platformDeps();
    const effectHooks = {
      beforeProviderEffect: vi.fn(), providerRequestStarted: vi.fn(), providerRequestNotDelivered: vi.fn(),
    };
    try {
      const result = await sendSubstituteOwnerFinal({
        ...BASE,
        target: { mode: 'thread', rootMessageId: 'om_root' },
        ownerPolicy: { ...POLICY, ownerSendSignature: undefined },
        gateway,
        platform: deps,
        effectHooks,
      });
      expect(result).toEqual({ messageId: 'om_platform' });
      expect(gateway.send).not.toHaveBeenCalled();
      expect(effectHooks.beforeProviderEffect).toHaveBeenCalledOnce();
      expect(effectHooks.providerRequestStarted).toHaveBeenCalledOnce();
      expect(effectHooks.providerRequestNotDelivered).not.toHaveBeenCalled();
      const body = deps.post.mock.calls[0][1] as { msg_type: string; content: string };
      expect(body.msg_type).toBe('post');
      expect(JSON.parse(body.content).zh_cn.content).toEqual([
        [{ tag: 'text', text: 'answer', un_escape: true }],
        [{ tag: 'md', text: '> 本条消息由AI回答' }],
      ]);
      expect(isPersonalSubstituteOwnerMessage('cli_target', 'oc_group', 'om_platform')).toBe(true);

      await sendSubstituteOwnerFinal({
        ...BASE,
        text: 'answer\n\n本条消息由AI回答',
        ownerPolicy: POLICY,
        platform: deps,
      });
      const secondBody = deps.post.mock.calls[1][1] as { content: string };
      const secondContent = JSON.parse(secondBody.content).zh_cn.content;
      expect(secondContent).toEqual([
        [{ tag: 'text', text: 'answer', un_escape: true }],
        [{ tag: 'md', text: '> 本条消息由AI回答' }],
      ]);
      expect(JSON.stringify(secondContent).split('本条消息由AI回答')).toHaveLength(2);

      await sendSubstituteOwnerFinal({
        ...BASE,
        text: 'unsigned',
        ownerPolicy: { ...POLICY, ownerSendSignature: '' },
        platform: deps,
      });
      const thirdBody = deps.post.mock.calls[2][1] as { msg_type: string; content: string };
      expect(thirdBody.msg_type).toBe('text');
      expect(JSON.parse(thirdBody.content)).toEqual({ text: 'unsigned' });
    } finally {
      vi.unstubAllEnvs();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('preserves explicit inline mentions through the real default-signed personal reply path', async () => {
    const deps = platformDeps();
    await sendSubstituteOwnerFinal({
      ...BASE,
      text: 'before <at user_id="on_target">Target</at> after\n&lt;at user_id="on_literal"&gt;literal&lt;/at&gt;',
      ownerPolicy: POLICY,
      gateway: forbiddenGateway(),
      platform: deps,
    });
    const body = deps.post.mock.calls[0][1] as { msg_type: string; content: string };
    expect(body.msg_type).toBe('post');
    expect(JSON.parse(body.content).zh_cn.content).toEqual([
      [
        { tag: 'text', text: 'before ', un_escape: true },
        { tag: 'at', user_id: 'on_target' },
        { tag: 'text', text: ' after\n&lt;at user_id="on_literal"&gt;literal&lt;/at&gt;', un_escape: true },
      ],
      [{ tag: 'md', text: '> 本条消息由AI回答' }],
    ]);
  });

  it('fails closed on owner reauthorization without calling either Lark or a plugin fallback', async () => {
    const gateway = forbiddenGateway();
    const post = vi.fn();
    const effectHooks = {
      beforeProviderEffect: vi.fn(), providerRequestStarted: vi.fn(), providerRequestNotDelivered: vi.fn(),
    };
    await expect(sendSubstituteOwnerFinal({
      ...BASE, ownerPolicy: POLICY, gateway, effectHooks,
      platform: {
        requestGrant: vi.fn(async () => ({ ok: false as const, reason: 'not_authorized' as const, error: 'credential_reauth_required' })),
        post,
      },
    })).rejects.toMatchObject({ code: 'owner_not_authorized' });
    expect(gateway.send).not.toHaveBeenCalled();
    expect(post).not.toHaveBeenCalled();
    expect(effectHooks.beforeProviderEffect).not.toHaveBeenCalled();
    expect(effectHooks.providerRequestStarted).not.toHaveBeenCalled();
    expect(effectHooks.providerRequestNotDelivered).toHaveBeenCalledOnce();
  });

  it('rejects a live transport flip after the grant and before the Lark request', async () => {
    let live = GLOBAL;
    const gateway = forbiddenGateway();
    const deps = platformDeps();
    deps.requestGrant.mockImplementation(async () => {
      live = { ...GLOBAL, personalSubstitute: { ...GLOBAL.personalSubstitute, transport: 'plugin' } };
      return grant();
    });
    const effectHooks = {
      beforeProviderEffect: vi.fn(), providerRequestStarted: vi.fn(), providerRequestNotDelivered: vi.fn(),
    };
    await expect(sendSubstituteOwnerFinal({
      ...BASE, ownerPolicy: POLICY, gateway, platform: deps, effectHooks,
      readLiveGlobal: () => live,
    })).rejects.toMatchObject({ code: 'transport_changed' });
    expect(deps.post).not.toHaveBeenCalled();
    expect(gateway.send).not.toHaveBeenCalled();
    expect(effectHooks.beforeProviderEffect).not.toHaveBeenCalled();
    expect(effectHooks.providerRequestStarted).not.toHaveBeenCalled();
    expect(effectHooks.providerRequestNotDelivered).toHaveBeenCalledOnce();
  });

  it('does not reinterpret an old or plugin-frozen turn as platform after a config edit', async () => {
    const gateway = forbiddenGateway();
    const requestGrant = vi.fn(async () => grant());
    for (const ownerPolicy of [
      { personal: true as const },
      { personal: true as const, transport: 'plugin' as const },
    ]) {
      await expect(sendSubstituteOwnerFinal({
        ...BASE, ownerPolicy, gateway, platform: { requestGrant },
      })).rejects.toMatchObject({ code: 'transport_changed' });
    }
    expect(gateway.send).not.toHaveBeenCalled();
    expect(requestGrant).not.toHaveBeenCalled();
  });

  it('keeps a Lark HTTP failure uncertain in the real journal and blocks a duplicate retry', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'botmux-platform-owner-journal-'));
    const journal = new OutputDeliveryJournal(directory, 'cli_target');
    const gateway = forbiddenGateway();
    const post = vi.fn(async () => ({ status: 503, json: { code: 503 } }));
    try {
      const output = {
        type: 'final_output' as const, sessionId: 'session-platform', turnId: 'om_turn',
        lastUuid: 'owner-platform-uuid', content: 'answer',
      };
      const record = journal.accept(outputSnapshot('cli_target', output), {
        kind: 'im', context: {} as any, chatId: 'oc_group', chatType: 'group',
      });
      expect(journal.claim(record.id, 'owner')).toBe(true);
      const dispatch = (effectHooks: OutputProviderEffectHooks) => sendSubstituteOwnerFinal({
        ...BASE, ownerPolicy: POLICY, gateway, platform: platformDeps(post), effectHooks,
      });
      await expect(journal.effect(record.id, 'owner', 'substitute-owner-final', dispatch))
        .rejects.toMatchObject({ code: 'lark_send_http_503' });
      await expect(journal.effect(record.id, 'owner', 'substitute-owner-final', dispatch))
        .rejects.toThrow('output_effect_unknown');
      expect(post).toHaveBeenCalledOnce();
      expect(gateway.send).not.toHaveBeenCalled();
    } finally {
      journal.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });
});
