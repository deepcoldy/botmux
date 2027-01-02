import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { personalOwnerDeliveryRequestId, sendSubstituteOwnerFinal, type SubstituteOwnerFinalInput } from '../src/core/substitute-owner-reply.js';
import { LARK_SEND_AS_USER_RETRY_WINDOW_MS, OutputDeliveryJournal, type OutputProviderEffectHooks } from '../src/services/output-delivery-journal.js';
import { ownerPlatformMessageUuid } from '../src/core/owner-platform-send.js';
import { openDatabaseSyncOrThrow } from '../src/services/sqlite-compat.js';
import { outputSnapshot } from '../src/services/universal-output-handoff.js';

const EFFECT_OPTIONS = { idempotentProvider: 'lark-send-as-user' as const };
const BASE = {
  bot: { larkAppId: 'cli_target', larkAppSecret: 'unused', plugins: [], substituteMode: { replyAsOwner: true } },
  global: { plugins: [], personalSubstitute: { enabled: true, targetBotAppId: 'cli_target', transport: 'platform' as const } },
  ownerPolicy: { personal: true as const, transport: 'platform' as const, personalOwner: { unionId: 'on_owner' } },
  sessionId: 'session-platform',
  chatId: 'oc_group',
  target: { mode: 'plain' as const, chatId: 'oc_group' },
  text: 'frozen answer',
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

describe('platform owner idempotent journal recovery', () => {
  const directories: string[] = [];
  const journals: OutputDeliveryJournal[] = [];

  function directory(): string {
    const value = mkdtempSync(join(tmpdir(), 'botmux-owner-idempotent-journal-'));
    directories.push(value);
    return value;
  }
  function journal(dir: string): OutputDeliveryJournal {
    const value = new OutputDeliveryJournal(dir, 'cli_target');
    journals.push(value);
    return value;
  }
  function record(db: OutputDeliveryJournal) {
    const output = {
      type: 'final_output' as const, sessionId: 'session-platform', turnId: 'om_turn',
      lastUuid: 'owner-platform-uuid', content: 'frozen answer',
    };
    return db.accept(outputSnapshot('cli_target', output), {
      kind: 'im', context: {} as any, chatId: 'oc_group', chatType: 'group',
    });
  }
  function dispatch(post: ReturnType<typeof vi.fn>, patch: Partial<SubstituteOwnerFinalInput> = {}) {
    const deps = { requestGrant: vi.fn(async () => grant()), post };
    const run = (effectHooks: OutputProviderEffectHooks) => sendSubstituteOwnerFinal({
      ...BASE, ...patch, platform: deps, effectHooks,
    });
    return { deps, run };
  }

  afterEach(() => {
    vi.useRealTimers();
    for (const db of journals.splice(0)) {
      try { db.close(); } catch { /* already closed by the test */ }
    }
    for (const dir of directories.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  it('resumes the same request after a lease handoff while rejecting the stale owner', async () => {
    const dir = directory();
    const first = journal(dir);
    const saved = record(first);
    expect(first.claim(saved.id, 'old-owner')).toBe(true);
    const post = vi.fn()
      .mockRejectedValueOnce(Object.assign(new Error('offline'), { code: 'ECONNRESET' }))
      .mockResolvedValue({ status: 200, json: { code: 0, data: { message_id: 'om_recovered' } } });
    const sender = dispatch(post);
    await expect(first.effect(saved.id, 'old-owner', 'substitute-owner-final', sender.run, () => {}, EFFECT_OPTIONS))
      .rejects.toMatchObject({ code: 'lark_send_network' });

    // A replacement process claims the expired lease without waiting for the
    // old process to close its SQLite handle.
    const recovered = journal(dir);
    expect(recovered.claim(saved.id, 'new-owner', Date.now() + 61_000)).toBe(true);
    await expect(first.effect(saved.id, 'old-owner', 'substitute-owner-final', sender.run, () => {}, EFFECT_OPTIONS))
      .rejects.toThrow('output_effect_authority_changed');
    expect(post).toHaveBeenCalledOnce();
    await expect(recovered.effect(saved.id, 'new-owner', 'substitute-owner-final', sender.run, () => {}, EFFECT_OPTIONS))
      .resolves.toEqual({ messageId: 'om_recovered' });
    expect(post).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(post.mock.calls[1][1])).toBe(JSON.stringify(post.mock.calls[0][1]));
    expect(recovered.hasDeliveredOwnerMessage('oc_group', 'om_recovered')).toBe(true);
  });

  it('adopts a receipt committed while the replacement is still preparing', async () => {
    const dir = directory();
    const first = journal(dir);
    const saved = record(first);
    expect(first.claim(saved.id, 'old-owner')).toBe(true);
    let resolveOld!: (value: { status: number; json: unknown }) => void;
    const post = vi.fn()
      .mockImplementationOnce(() => new Promise<{ status: number; json: unknown }>(resolve => { resolveOld = resolve; }));
    const oldDeps = { requestGrant: vi.fn(async () => grant()), post };
    const oldRun = (effectHooks: OutputProviderEffectHooks) => sendSubstituteOwnerFinal({
      ...BASE, platform: oldDeps, effectHooks,
    });
    const oldEffect = first.effect(saved.id, 'old-owner', 'substitute-owner-final', oldRun, () => {}, EFFECT_OPTIONS);
    await vi.waitFor(() => expect(post).toHaveBeenCalledOnce());

    const recovered = journal(dir);
    expect(recovered.claim(saved.id, 'new-owner', Date.now() + 61_000)).toBe(true);
    let releaseGrant!: () => void;
    const grantGate = new Promise<void>(resolve => { releaseGrant = resolve; });
    const newDeps = {
      requestGrant: vi.fn(async () => {
        await grantGate;
        return grant();
      }),
      post,
    };
    const newRun = (effectHooks: OutputProviderEffectHooks) => sendSubstituteOwnerFinal({
      ...BASE, platform: newDeps, effectHooks,
    });
    const newEffect = recovered.effect(saved.id, 'new-owner', 'substitute-owner-final', newRun, () => {}, EFFECT_OPTIONS);
    await vi.waitFor(() => expect(newDeps.requestGrant).toHaveBeenCalledOnce());

    resolveOld({ status: 200, json: { code: 0, data: { message_id: 'om_committed' } } });
    await expect(oldEffect).resolves.toEqual({ messageId: 'om_committed' });
    releaseGrant();

    await expect(newEffect).resolves.toEqual({ messageId: 'om_committed' });
    expect(post).toHaveBeenCalledTimes(1);
    expect(recovered.hasDeliveredOwnerMessage('oc_group', 'om_committed')).toBe(true);
  });

  it('recovers a legacy dual-receipt crash through one idempotent authority', async () => {
    const dir = directory();
    const first = journal(dir);
    const saved = record(first);
    expect(first.claim(saved.id, 'old-owner')).toBe(true);
    // Keep this journal fixture on the group lane used by record(), chatId and
    // target. An unauthenticated p2p source is invalid under all-human DM policy.
    // Its frozen turn represents a valid prefixed bridge request; legacy bare
    // group turns without this proof are intentionally rejected before sending.
    const source = { chatType: 'group' as const, messageId: 'om_legacy_source', internal: true as const, prefixedRequest: true as const };
    const patch: Partial<SubstituteOwnerFinalInput> = {
      global: { plugins: [], personalSubstitute: {
        enabled: true, targetBotAppId: 'cli_target', transport: 'platform', inboundTransport: 'plugin',
        targets: [{ unionId: 'on_owner' }],
      } },
      ownerPolicy: {
        personal: true, transport: 'platform', personalOwner: { unionId: 'on_owner' },
        personalBridge: { providerChatId: 'oc_group', source },
      },
      target: { mode: 'quote', rootMessageId: source.messageId },
    };
    const requestId = personalOwnerDeliveryRequestId('cli_target', 'on_owner', 'oc_group', source.messageId, 'final');
    const target = JSON.stringify(['quote', source.messageId]);
    expect(first.beginPersonalDelivery(requestId, 'oc_group', 'final', target)).toBe(true);
    first.confirmPersonalDelivery(requestId, 'om_preexisting');

    const post = vi.fn()
      .mockRejectedValueOnce(Object.assign(new Error('offline'), { code: 'ECONNRESET' }))
      .mockResolvedValueOnce({ status: 200, json: { code: 0, data: { message_id: 'om_preexisting' } } });
    const sender = dispatch(post, patch);
    await expect(first.effect(saved.id, 'old-owner', 'substitute-owner-final', sender.run, () => {}, EFFECT_OPTIONS))
      .rejects.toMatchObject({ code: 'lark_send_network' });
    // This is the identity produced by the legacy dual-journal implementation,
    // not the worker's original publication UUID.
    expect((post.mock.calls[0][1] as { uuid: string }).uuid).toBe(ownerPlatformMessageUuid(requestId));
    expect((post.mock.calls[0][1] as { uuid: string }).uuid).not.toBe(ownerPlatformMessageUuid(BASE.clientRequestId));

    const recovered = journal(dir);
    expect(recovered.claim(saved.id, 'new-owner', Date.now() + 61_000)).toBe(true);
    await expect(recovered.effect(saved.id, 'new-owner', 'substitute-owner-final', sender.run, () => {}, EFFECT_OPTIONS))
      .resolves.toEqual({ messageId: 'om_preexisting' });
    expect(post).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(post.mock.calls[1][1])).toBe(JSON.stringify(post.mock.calls[0][1]));
    expect(recovered.personalDelivery(requestId)).toMatchObject({ state: 'delivered', messageId: 'om_preexisting' });
    expect(recovered.hasDeliveredOwnerMessage('oc_group', 'om_preexisting')).toBe(true);
  });

  it.each([
    { label: 'body', patch: { text: 'changed answer' } },
    { label: 'target', patch: { chatId: 'oc_other' } },
    { label: 'uuid', patch: { clientRequestId: 'another-request' } },
  ])('fails closed when a replay changes the $label', async ({ patch }) => {
    const db = journal(directory());
    const saved = record(db);
    expect(db.claim(saved.id, 'owner')).toBe(true);
    const post = vi.fn().mockRejectedValue(Object.assign(new Error('offline'), { code: 'ECONNRESET' }));
    const first = dispatch(post);
    await expect(db.effect(saved.id, 'owner', 'substitute-owner-final', first.run, () => {}, EFFECT_OPTIONS))
      .rejects.toMatchObject({ code: 'lark_send_network' });
    const changed = dispatch(post, patch);
    await expect(db.effect(saved.id, 'owner', 'substitute-owner-final', changed.run, () => {}, EFFECT_OPTIONS))
      .rejects.toThrow('output_effect_unknown');
    expect(post).toHaveBeenCalledOnce();
  });

  it('requires an explicit channel opt-in even when the sender supplies a native identity', async () => {
    const db = journal(directory());
    const saved = record(db);
    expect(db.claim(saved.id, 'owner')).toBe(true);
    const post = vi.fn().mockResolvedValue({ status: 200, json: { code: 0, data: { message_id: 'om_unsafe' } } });
    const sender = dispatch(post);
    await expect(db.effect(saved.id, 'owner', 'substitute-owner-final', sender.run))
      .rejects.toThrow('output_effect_unknown');
    expect(post).not.toHaveBeenCalled();
  });

  it.each(['attempts', 'window'] as const)('bounds persisted retries by %s', async budget => {
    vi.useFakeTimers();
    const db = journal(directory());
    const saved = record(db);
    expect(db.claim(saved.id, 'owner', Date.now(), 2 * LARK_SEND_AS_USER_RETRY_WINDOW_MS)).toBe(true);
    const post = vi.fn().mockResolvedValue({ status: 503, json: { code: 503 } });
    const sender = dispatch(post);
    const invoke = () => db.effect(saved.id, 'owner', 'substitute-owner-final', sender.run, () => {}, EFFECT_OPTIONS);
    await expect(invoke()).rejects.toMatchObject({ code: 'lark_send_http_503' });
    if (budget === 'attempts') {
      await expect(invoke()).rejects.toMatchObject({ code: 'lark_send_http_503' });
      await expect(invoke()).rejects.toMatchObject({ code: 'lark_send_http_503' });
    } else {
      vi.setSystemTime(Date.now() + LARK_SEND_AS_USER_RETRY_WINDOW_MS);
    }
    await expect(invoke()).rejects.toThrow('output_effect_retry_exhausted');
    expect(post).toHaveBeenCalledTimes(budget === 'attempts' ? 3 : 1);
    // Exhaustion is rejected before another grant or provider-side preparation.
    expect(sender.deps.requestGrant).toHaveBeenCalledTimes(budget === 'attempts' ? 3 : 1);
  });

  it('keeps an unresolved request on record when a repeat never reaches Feishu', async () => {
    vi.useFakeTimers();
    const db = journal(directory());
    const saved = record(db);
    expect(db.claim(saved.id, 'owner', Date.now(), 2 * LARK_SEND_AS_USER_RETRY_WINDOW_MS)).toBe(true);
    const post = vi.fn().mockResolvedValue({ status: 503, json: { code: 503 } });
    const sender = dispatch(post);
    const invoke = (run: (hooks: OutputProviderEffectHooks) => Promise<{ messageId: string }>) =>
      db.effect(saved.id, 'owner', 'substitute-owner-final', run, () => {}, EFFECT_OPTIONS);
    await expect(invoke(sender.run)).rejects.toMatchObject({ code: 'lark_send_http_503' });
    await expect(invoke(hooks => sender.run({
      ...hooks,
      providerRequestStarted: request => {
        hooks.providerRequestStarted(request);
        hooks.providerRequestNotDelivered();
        throw new Error('cancelled before the request');
      },
    }))).rejects.toThrow();
    expect(post).toHaveBeenCalledOnce();
    // Forgetting the first request would let different content out under a fresh record.
    await expect(invoke(dispatch(post, { text: 'changed answer' }).run)).rejects.toThrow('output_effect_unknown');
    vi.setSystemTime(Date.now() + LARK_SEND_AS_USER_RETRY_WINDOW_MS);
    await expect(invoke(sender.run)).rejects.toThrow('output_effect_retry_exhausted');
    expect(post).toHaveBeenCalledOnce();
  });

  it('does not let a late old-process response overwrite the recovered receipt', async () => {
    const dir = directory();
    const first = journal(dir);
    const saved = record(first);
    expect(first.claim(saved.id, 'old-owner')).toBe(true);
    let resolveOld!: (value: { status: number; json: unknown }) => void;
    let resolveNew!: (value: { status: number; json: unknown }) => void;
    const post = vi.fn()
      .mockImplementationOnce(() => new Promise<{ status: number; json: unknown }>(resolve => { resolveOld = resolve; }))
      .mockImplementationOnce(() => new Promise<{ status: number; json: unknown }>(resolve => { resolveNew = resolve; }));
    const sender = dispatch(post);
    const oldEffect = first.effect(saved.id, 'old-owner', 'substitute-owner-final', sender.run, () => {}, EFFECT_OPTIONS);
    await vi.waitFor(() => expect(post).toHaveBeenCalledOnce());

    const recovered = journal(dir);
    expect(recovered.claim(saved.id, 'new-owner', Date.now() + 61_000)).toBe(true);
    const newEffect = recovered.effect(saved.id, 'new-owner', 'substitute-owner-final', sender.run, () => {}, EFFECT_OPTIONS);
    // The replacement has rotated the persisted token and its POST is still in
    // flight. Only this ordering distinguishes token fencing from the simpler
    // already-delivered state fence.
    await vi.waitFor(() => expect(post).toHaveBeenCalledTimes(2));
    const oldRejection = expect(oldEffect).rejects.toThrow('output_effect_receipt_conflict');
    resolveOld({ status: 200, json: { code: 0, data: { message_id: 'om_old' } } });
    await oldRejection;
    resolveNew({ status: 200, json: { code: 0, data: { message_id: 'om_new' } } });
    await expect(newEffect).resolves.toEqual({ messageId: 'om_new' });
    await expect(recovered.effect(saved.id, 'new-owner', 'substitute-owner-final', sender.run, () => {}, EFFECT_OPTIONS))
      .resolves.toEqual({ messageId: 'om_new' });
    expect(post).toHaveBeenCalledTimes(2);
    expect(recovered.hasDeliveredOwnerMessage('oc_group', 'om_new')).toBe(true);
    expect(recovered.hasDeliveredOwnerMessage('oc_group', 'om_old')).toBe(false);
  });
});

describe('personal owner outbox', () => {
  const target = JSON.stringify(['quote', 'om_source']);
  const request = { provider: 'lark-send-as-user' as const, providerUuid: 'bm1_' + 'a'.repeat(46), requestFingerprint: 'a'.repeat(64) };
  let dir: string;
  let db: OutputDeliveryJournal;
  const begin = (identity?: typeof request) => db.beginPersonalDelivery('request', 'oc_group', 'final', target, identity);
  beforeEach(() => {
    vi.useFakeTimers();
    dir = mkdtempSync(join(tmpdir(), 'personal-outbox-'));
    db = new OutputDeliveryJournal(dir, 'cli_target');
  });
  afterEach(() => {
    vi.useRealTimers();
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('repeats an unresolved request only with identical bytes', () => {
    expect(begin(request)).toBe(true);
    db.uncertainPersonalDelivery('request', 'lark_send_network');
    expect(() => begin({ ...request, requestFingerprint: 'b'.repeat(64) })).toThrow('output_effect_unknown');
    expect(() => begin({ ...request, providerUuid: 'bm1_' + 'b'.repeat(46) })).toThrow('output_effect_unknown');
    expect(() => begin()).toThrow('output_effect_unknown');
    expect(db.personalDelivery('request')?.state).toBe('uncertain');
    expect(begin(request)).toBe(true);
  });

  it('never repeats a request that left no identity', () => {
    expect(begin()).toBe(true);
    db.uncertainPersonalDelivery('request', 'interrupted_post');
    expect(begin(request)).toBe(false);
    expect(db.personalDeliveryResume('request')).toBe('blocked');
  });

  it('holds a second sender back while the first may still get its receipt', () => {
    expect(begin(request)).toBe(true);
    // Direct senders give a request 10 seconds.
    vi.setSystemTime(Date.now() + 10_000);
    expect(begin(request)).toBe(false);
    expect(db.personalDeliveryResume('request')).toBe('in_flight');
    db.confirmPersonalDelivery('request', 'om_answer');
    expect(begin(request)).toBe(false);
  });

  it('accepts the same receipt again, but never another message', () => {
    expect(begin(request)).toBe(true);
    db.confirmPersonalDelivery('request', 'om_answer', 'om_open_answer');
    db.confirmPersonalDelivery('request', 'om_answer');
    expect(() => db.confirmPersonalDelivery('request', 'om_other')).toThrow('personal_delivery_receipt_conflict');
    expect(db.personalDelivery('request')).toMatchObject({ state: 'delivered', messageId: 'om_answer', openMessageId: 'om_open_answer' });
  });

  it('retains native thread evidence when legacy dual journals both have the receipt', async () => {
    expect(begin(request)).toBe(true);
    db.confirmPersonalDelivery('request', 'om_answer', 'om_open_answer');
    const saved = db.accept(outputSnapshot('cli_target', {
      type: 'final_output', sessionId: 'session-platform', turnId: 'om_turn',
      lastUuid: 'dual-receipt', content: 'answer',
    }), { kind: 'im', context: {} as any, chatId: 'oc_group', chatType: 'group' });
    expect(db.claim(saved.id, 'owner')).toBe(true);
    await db.effect(saved.id, 'owner', 'substitute-owner-final', async hooks => {
      hooks.beforeProviderEffect();
      hooks.providerRequestStarted(request);
      return { messageId: 'om_answer', openMessageId: 'om_open_answer', threadId: 'omt_answer', nativeP2pEpoch: 0 };
    }, () => {}, EFFECT_OPTIONS);
    expect(db.deliveredOwnerFinal([saved.id], 'request')).toEqual({
      messageId: 'om_answer', openMessageId: 'om_open_answer', threadId: 'omt_answer', nativeP2pEpoch: 0,
    });
  });

  it('ends repeating before Feishu forgets the first request after an hour', () => {
    expect(begin(request)).toBe(true);
    db.uncertainPersonalDelivery('request', 'lark_send_network');
    // The repeat itself may take a while to arrive.
    vi.setSystemTime(Date.now() + 60 * 60_000 - 30_000);
    expect(begin(request)).toBe(false);
  });

  it('a clock stepped back behind the first request ends repeating', () => {
    expect(begin(request)).toBe(true);
    db.uncertainPersonalDelivery('request', 'lark_send_network');
    vi.setSystemTime(Date.now() - 30 * 60_000);
    expect(db.personalDeliveryResume('request')).toBe('blocked');
    expect(begin(request)).toBe(false);
  });

  it('a clock stepped back behind a repeat does not pass its sender off as still waiting', () => {
    expect(begin(request)).toBe(true);
    db.uncertainPersonalDelivery('request', 'lark_send_network');
    vi.setSystemTime(Date.now() + 10 * 60_000);
    expect(begin(request)).toBe(true);
    vi.setSystemTime(Date.now() - 5 * 60_000);
    expect(db.personalDeliveryResume('request')).toBe('retry');
  });

  it.each([{ attempts: 0 }, { firstAttemptAt: -1 }, { firstAttemptAt: 'yesterday' }])(
    'a damaged request record (%o) cannot justify a repeat', damage => {
      expect(begin(request)).toBe(true);
      db.uncertainPersonalDelivery('request', 'lark_send_network');
      const raw = openDatabaseSyncOrThrow(db.filename);
      raw.prepare('UPDATE personal_delivery_attempts SET value=?').run(
        JSON.stringify({ ...request, attempts: 1, firstAttemptAt: Date.now(), ...damage }));
      raw.close();
      expect(db.personalDeliveryResume('request')).toBe('blocked');
      expect(begin(request)).toBe(false);
    });

  it('a cancelled repeat neither erases the first request nor extends its window', () => {
    expect(begin(request)).toBe(true);
    db.uncertainPersonalDelivery('request', 'lark_send_network');
    for (let i = 0; i < 5; i++) {
      expect(begin(request)).toBe(true);
      expect(db.cancelPersonalDelivery('request')).toBe(true);
      expect(db.personalDelivery('request')?.state).toBe('uncertain');
    }
    expect(() => begin({ ...request, requestFingerprint: 'b'.repeat(64) })).toThrow('output_effect_unknown');
    vi.setSystemTime(Date.now() + LARK_SEND_AS_USER_RETRY_WINDOW_MS);
    expect(begin(request)).toBe(false);
  });

  it('forgets a first request that was cancelled before it left', () => {
    expect(begin(request)).toBe(true);
    expect(db.cancelPersonalDelivery('request')).toBe(true);
    expect(db.personalDelivery('request')).toBeUndefined();
    expect(begin({ ...request, requestFingerprint: 'b'.repeat(64) })).toBe(true);
  });

  it('bounds repeats across reopened journals', () => {
    let sent = 0;
    while (begin(request)) {
      sent++;
      db.uncertainPersonalDelivery('request', 'lark_send_network');
      db.close();
      db = new OutputDeliveryJournal(dir, 'cli_target');
      if (sent > 20) break;
    }
    expect(sent).toBeGreaterThan(1);
    expect(sent).toBeLessThan(10);
  });
});
