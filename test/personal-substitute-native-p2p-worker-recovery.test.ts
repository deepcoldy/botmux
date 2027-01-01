import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const fixture = vi.hoisted(() => ({
  settings: {} as any,
  send: vi.fn(),
}));
vi.mock('../src/global-config.js', async importOriginal => ({
  ...await importOriginal<typeof import('../src/global-config.js')>(),
  readGlobalConfig: () => ({ plugins: [], personalSubstitute: fixture.settings }),
}));
vi.mock('../src/core/owner-bot-user-send.js', async importOriginal => ({
  ...await importOriginal<typeof import('../src/core/owner-bot-user-send.js')>(),
  sendOwnerTextViaPrivateBot: fixture.send,
}));

import {
  initWorkerPool, setActiveSessionsRegistry, getActiveSessionsRegistry,
  __testOnly_deliverFinalOutput as deliverFinalOutput,
  __testOnly_deliverFinalOutputWithOutputControl as deliverWithControl,
} from '../src/core/worker-pool.js';
import { activeSessionKey, type DaemonSession } from '../src/core/types.js';
import type { OutputDeliveryControl } from '../src/services/output-delivery-coordinator.js';
import { getBot, registerBot } from '../src/bot-registry.js';
import { config } from '../src/config.js';
import { sendSubstituteOwnerFinal } from '../src/core/substitute-owner-reply.js';
import { PersonalSubstituteNativeP2pStore } from '../src/services/personal-substitute-native-p2p-store.js';
import { outputDeliveryJournal, __testOnly_closeOutputDeliveryJournals } from '../src/services/output-delivery-journal.js';
import { outputSnapshot } from '../src/services/universal-output-handoff.js';
import { TurnSendLedger } from '../src/services/turn-send-ledger.js';
import { openDatabaseSyncOrThrow } from '../src/services/sqlite-compat.js';
import type { SubstituteOwnerTurnPolicy } from '../src/types.js';

const app = 'cli_worker_receipt_probe';
const owner = { openId: 'ou_worker_probe', unionId: 'on_worker_probe' };
const target = { mode: 'thread', rootMessageId: 'om_trigger' } as const;
const originalRegistry = getActiveSessionsRegistry();
let registry: Map<string, DaemonSession>;
let directory: string;
let previousDataDir: string;
let ds: DaemonSession;
let policy: SubstituteOwnerTurnPolicy;
let msg: any;

beforeEach(() => {
  vi.clearAllMocks();
  directory = mkdtempSync(join(tmpdir(), 'pr6924-worker-wiring-'));
  previousDataDir = config.session.dataDir;
  config.session.dataDir = directory;
  fixture.settings = {
    enabled: true, targetBotAppId: app, targets: [owner], enableDm: true,
    transport: 'plugin', nativeP2pEnabled: true, dmReplyMode: 'thread', nativeP2pEpoch: 0,
  };
  fixture.send.mockImplementation(async input => {
    input.beforeEcho?.();
    input.beforeSend({
      provider: 'lark-send-as-user', providerUuid: `bm1_${'a'.repeat(46)}`, requestFingerprint: 'b'.repeat(64),
    });
    return { ok: true, messageId: 'om_answer', threadId: 'omt_reply' };
  });
  registerBot({
    larkAppId: app, larkAppSecret: 'fixture-secret', cliId: 'claude-code', brand: 'feishu', plugins: [],
    replyCardMode: 'legacy', allowedUsers: [owner.openId],
    substituteMode: { enabled: true, targets: [owner], replyAsOwner: true },
  });
  policy = {
    personal: true, transport: 'private-bot', personalOwner: owner,
    ownerSendSignature: '本条消息由AI回答',
    personalBridge: {
      providerChatId: 'oc_direct', openChatId: 'oc_direct',
      source: {
        chatType: 'p2p', chatMode: 'direct', messageId: 'om_trigger', chatId: 'oc_direct',
        senderOpenId: owner.openId, internal: true, nativeP2p: true, nativeP2pEpoch: 0,
        ownerSelfChat: true, replyTarget: target,
        p2pPeer: { chatId: 'oc_direct', peerOpenId: owner.openId, isOwnerSelfChat: true, isExternal: false },
      },
    },
  };
  ds = {
    larkAppId: app, chatId: 'oc_direct', chatType: 'p2p', scope: 'thread', workerGeneration: 1,
    session: {
      sessionId: 'sess_worker_receipt', larkAppId: app, chatId: 'oc_direct', chatType: 'p2p', scope: 'thread',
      rootMessageId: 'om_trigger', cliId: 'claude-code', status: 'active', workingDir: directory, workerGeneration: 1,
      replyTargets: { om_trigger: {
        rootMessageId: 'om_trigger', updatedAt: new Date().toISOString(),
        substituteOwnerDelivery: true, substituteOwnerPolicy: policy,
      } },
    },
  } as unknown as DaemonSession;
  registry = new Map();
  registry.set(activeSessionKey(ds), ds);
  setActiveSessionsRegistry(registry);
  initWorkerPool({ sessionReply: vi.fn(), getSessionWorkingDir: () => directory, getActiveCount: () => 1, closeSession: vi.fn() });
  msg = { type: 'final_output', sessionId: ds.session.sessionId, turnId: 'om_trigger', content: 'answer', lastUuid: 'native-worker-effect' };
});

afterEach(() => {
  vi.restoreAllMocks();
  registry.clear();
  setActiveSessionsRegistry(originalRegistry);
  config.session.dataDir = previousDataDir;
  __testOnly_closeOutputDeliveryJournals();
  rmSync(directory, { recursive: true, force: true });
});

function controlFor(journal: ReturnType<typeof outputDeliveryJournal>, record: any): OutputDeliveryControl {
  const ownerId = 'worker-probe-owner';
  expect(journal.claim(record.id, ownerId)).toBe(true);
  const owns = () => journal.owns(record.id, ownerId);
  return {
    record, owns,
    effect: (key, dispatch, options) => journal.effect(record.id, ownerId, key, dispatch, () => {
      if (!owns()) throw new Error('output_effect_authority_changed');
    }, options),
    freezeTransport: (key, proposed) => journal.freezeTransport(record.id, ownerId, key, proposed),
    readTransport: key => journal.readTransport(record.id, key),
  };
}

async function seedCommittedEffect() {
  const journal = outputDeliveryJournal(directory, app);
  const record = journal.accept(outputSnapshot(app, msg), {
    kind: 'im', context: {} as any, chatId: 'oc_direct', chatType: 'p2p',
  });
  const control = controlFor(journal, record);
  const input = {
    bot: getBot(app).config,
    global: { plugins: [], personalSubstitute: fixture.settings }, sessionId: ds.session.sessionId,
    chatId: 'oc_direct', target, ownerPolicy: policy, text: 'answer', clientRequestId: 'native-worker-effect',
  };
  const receipt = await control.effect('substitute-owner-final',
    hooks => sendSubstituteOwnerFinal({ ...input, effectHooks: hooks }),
    { idempotentProvider: 'lark-send-as-user' });
  expect(receipt).toMatchObject({ messageId: 'om_answer', threadId: 'omt_reply', nativeP2pEpoch: 0 });
  expect(fixture.send).toHaveBeenCalledOnce();
  return { control };
}

async function runRealWorker(control: OutputDeliveryControl) {
  return new Promise<{ owned: boolean; messageId?: string }>(resolve => {
    deliverFinalOutput(ds, msg, 'worker-receipt-probe', 0,
      (owned, messageId) => resolve({ owned, messageId }), control.owns, target,
      undefined, undefined, { omitImages: false }, undefined, control);
  });
}

describe('real worker native receipt reconciliation wiring', () => {
  it('repairs a committed saved effect through the real worker path without another provider effect', async () => {
    const store = new PersonalSubstituteNativeP2pStore(directory);
    store.ensureOwner(app, owner.openId, 0, Date.now());
    const original = PersonalSubstituteNativeP2pStore.prototype.trackThread;
    let failures = 1;
    vi.spyOn(PersonalSubstituteNativeP2pStore.prototype, 'trackThread').mockImplementation(function (...args) {
      if (failures-- > 0) throw new Error('injected_before_commit_track_failure');
      return original.apply(this, args);
    });
    const { control } = await seedCommittedEffect();
    expect(store.trackedThreads(app, owner.openId)).toEqual([]);

    await expect(runRealWorker(control)).resolves.toMatchObject({ owned: true, messageId: 'om_answer' });
    expect(fixture.send).toHaveBeenCalledOnce();
    expect(store.trackedThreads(app, owner.openId)).toMatchObject([
      { thread: { rootMessageId: 'om_trigger', threadId: 'omt_reply' } },
    ]);
  });

  it('keeps the saved effect in its frozen epoch through the real worker path', async () => {
    const store = new PersonalSubstituteNativeP2pStore(directory);
    store.ensureOwner(app, owner.openId, 0, Date.now());
    const original = PersonalSubstituteNativeP2pStore.prototype.trackThread;
    vi.spyOn(PersonalSubstituteNativeP2pStore.prototype, 'trackThread').mockImplementationOnce(() => {
      throw new Error('injected_before_commit_track_failure');
    }).mockImplementation(function (...args) { return original.apply(this, args); });
    const { control } = await seedCommittedEffect();
    store.ensureOwner(app, owner.openId, 1, Date.now());
    fixture.settings = { ...fixture.settings, nativeP2pEpoch: 1 };

    await expect(runRealWorker(control)).resolves.toMatchObject({ owned: true, messageId: 'om_answer' });
    expect(fixture.send).toHaveBeenCalledOnce();
    expect(store.trackedThreads(app, owner.openId)).toEqual([]);
  });

  it('expired receipt adoption repairs native-thread registration without another provider call', async () => {
    const store = new PersonalSubstituteNativeP2pStore(directory);
    store.ensureOwner(app, owner.openId, 0, Date.now());
    const original = PersonalSubstituteNativeP2pStore.prototype.trackThread;
    vi.spyOn(PersonalSubstituteNativeP2pStore.prototype, 'trackThread').mockImplementationOnce(() => {
      throw new Error('injected_before_commit_track_failure');
    }).mockImplementation(function (...args) { return original.apply(this, args); });
    const { control } = await seedCommittedEffect();
    expect(store.trackedThreads(app, owner.openId)).toEqual([]);

    // The provider effect committed, then the process died before the outer
    // ledger could record its final. The publication fence survives.
    const ledger = new TurnSendLedger(directory);
    const key = { larkAppId: app, sessionId: ds.session.sessionId, turnId: msg.turnId };
    await expect(ledger.execute(key, 'final', 'probe', async () => {
      throw new Error('crash_after_provider_effect');
    }, { fenced: true, providerUuid: 'native-worker-effect' })).rejects.toThrow('crash_after_provider_effect');
    ledger.close();

    const journal = outputDeliveryJournal(directory, app);
    const raw = openDatabaseSyncOrThrow(journal.filename);
    raw.prepare("UPDATE outputs SET created_at=?,value=json_set(value,'$.createdAt',?) WHERE id=?")
      .run(Date.now() - 61 * 60_000, Date.now() - 61 * 60_000, control.record.id);
    raw.close();
    control.record = journal.read(control.record.id)!;
    await expect(deliverWithControl(ds, msg, 'expired-receipt-probe', control, target))
      .resolves.toMatchObject({ status: 'delivered', messageId: 'om_answer' });
    expect(fixture.send).toHaveBeenCalledOnce();
    expect(store.trackedThreads(app, owner.openId)).toMatchObject([
      { thread: { rootMessageId: 'om_trigger', threadId: 'omt_reply' } },
    ]);
  });
});
