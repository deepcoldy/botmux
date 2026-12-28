import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sendSubstituteOwnerFinal } from '../src/core/substitute-owner-reply.js';
import type { ImUserBridgeGateway } from '../src/core/plugins/im-user-bridge/gateway.js';
import { OutputDeliveryTerminalError, type OutputDeliveryControl } from '../src/services/output-delivery-coordinator.js';
import { OutputDeliveryJournal, type OutputProviderEffectHooks } from '../src/services/output-delivery-journal.js';
import { outputSnapshot } from '../src/services/universal-output-handoff.js';
import { loadWorkerPoolFunction } from './helpers/worker-pool-function-harness.js';

const EFFECT_OPTIONS = { idempotentProvider: 'lark-send-as-user' as const };
const BASE = {
  bot: { larkAppId: 'cli_target', larkAppSecret: 'unused', plugins: ['generic_bridge'], substituteMode: { replyAsOwner: true } },
  sessionId: 'session-guarded-platform',
  chatId: 'oc_group',
  target: { mode: 'plain' as const, chatId: 'oc_group' },
  text: 'guarded answer',
  clientRequestId: 'guarded-platform-turn',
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

describe('guarded native owner-output recovery', () => {
  const directories: string[] = [];
  const journals: OutputDeliveryJournal[] = [];
  afterEach(() => {
    for (const db of journals.splice(0)) db.close();
    for (const dir of directories.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  function fixture(turnId: string) {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-guarded-owner-recovery-'));
    directories.push(dir);
    const db = new OutputDeliveryJournal(dir, 'cli_target');
    journals.push(db);
    const output = {
      type: 'final_output' as const, sessionId: 'session-guarded-platform', turnId,
      lastUuid: `im-recovery:${turnId}`, content: 'guarded answer',
    };
    const record = db.accept(outputSnapshot('cli_target', output), {
      kind: 'im', context: {} as any, chatId: 'oc_group', chatType: 'group',
      answerRequired: true, recoverEmptyReply: true,
    });
    expect(db.claim(record.id, 'owner')).toBe(true);
    const control: OutputDeliveryControl = {
      record,
      owns: () => db.owns(record.id, 'owner'),
      freezeTransport: (_key, proposed) => proposed,
      effect: (key, dispatch, options) => db.effect(record.id, 'owner', key, dispatch, () => {}, options),
    };
    const guard = loadWorkerPoolFunction<(ds: any, value: OutputDeliveryControl) => OutputDeliveryControl>(
      'guardRecoveredImOutput', {
        recoveryOutputId: (id: string) => `im-recovery:${id}`,
        recoveryTurnIsCurrent: () => true,
        assertFrozenImDeliveryAllowed: () => {},
        OutputDeliveryTerminalError,
      },
    );
    return { db, record, guarded: guard({}, control) };
  }

  it('forwards native idempotency through guarded first delivery and ambiguous recovery', async () => {
    const { db, record, guarded } = fixture('om_guarded_turn');
    const post = vi.fn()
      .mockRejectedValueOnce(Object.assign(new Error('offline'), { code: 'ECONNRESET' }))
      .mockResolvedValueOnce({ status: 200, json: { code: 0, data: { message_id: 'om_guarded_recovered' } } });
    const deps = { requestGrant: vi.fn(async () => grant()), post };
    const global = {
      plugins: [], personalSubstitute: { enabled: true, targetBotAppId: 'cli_target', transport: 'platform' as const },
    };
    const dispatch = (effectHooks: OutputProviderEffectHooks) => sendSubstituteOwnerFinal({
      ...BASE, global,
      ownerPolicy: { personal: true, transport: 'platform', personalOwner: { unionId: 'on_owner' } },
      platform: deps, effectHooks,
    });
    await expect(guarded.effect('substitute-owner-final', dispatch, EFFECT_OPTIONS))
      .rejects.toMatchObject({ code: 'lark_send_network' });
    await expect(guarded.effect('substitute-owner-final', dispatch, EFFECT_OPTIONS))
      .resolves.toEqual({ messageId: 'om_guarded_recovered' });
    expect(post).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(post.mock.calls[1][1])).toBe(JSON.stringify(post.mock.calls[0][1]));
    expect(db.hasDeliveredOwnerMessage(record.sink.kind === 'im' ? record.sink.chatId : '', 'om_guarded_recovered')).toBe(true);
  });

  it('keeps the guarded plugin control on the legacy no-identity path', async () => {
    const { guarded } = fixture('om_guarded_plugin_turn');
    const gateway = {
      send: vi.fn(async (_platform: string, _payload: unknown, options: { beforeSend?: () => void }) => {
        options.beforeSend?.();
        return {
          ok: true as const, status: 200, pluginId: 'generic_bridge',
          result: { ok: true as const, platform: 'lark' as const, messageId: 'om_guarded_plugin' },
        };
      }),
    } as unknown as ImUserBridgeGateway;
    const global = {
      plugins: [], personalSubstitute: { enabled: true, targetBotAppId: 'cli_target', transport: 'plugin' as const },
    };
    await expect(guarded.effect('substitute-owner-final', effectHooks => sendSubstituteOwnerFinal({
      ...BASE, global, gateway,
      ownerPolicy: { personal: true, transport: 'plugin', personalOwner: { unionId: 'on_owner' } },
      effectHooks,
    }))).resolves.toEqual({ messageId: 'om_guarded_plugin', pluginId: 'generic_bridge' });
    expect(gateway.send).toHaveBeenCalledOnce();
  });
});
