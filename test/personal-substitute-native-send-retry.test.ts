import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import { cpSync, mkdtempSync, promises as fsp, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const fixture = vi.hoisted(() => ({
  settings: {} as any,
  post: vi.fn(),
  grant: vi.fn(),
  ownerDm: vi.fn(),
  patchCard: vi.fn(),
}));
vi.mock('../src/global-config.js', async importOriginal => ({
  ...await importOriginal<typeof import('../src/global-config.js')>(),
  readGlobalConfig: () => ({ plugins: [], personalSubstitute: fixture.settings }),
}));
vi.mock('../src/platform/platform-http.js', async importOriginal => ({
  ...await importOriginal<typeof import('../src/platform/platform-http.js')>(),
  postJson: fixture.post,
}));
vi.mock('../src/platform/credential-grant-client.js', async importOriginal => ({
  ...await importOriginal<typeof import('../src/platform/credential-grant-client.js')>(),
  requestCredentialGrant: fixture.grant,
}));
vi.mock('../src/utils/user-token.js', async importOriginal => ({
  ...await importOriginal<typeof import('../src/utils/user-token.js')>(),
  checkUserTokenScopes: () => ({ state: 'ready', missingScopes: [] }),
  resolveUserTokenWithScopes: async () => ({ accessToken: 'fixture-user-token', scopes: ['im:message.send_as_user'] }),
}));
vi.mock('../src/im/lark/client.js', async importOriginal => ({
  ...await importOriginal<typeof import('../src/im/lark/client.js')>(),
  sendUserMessage: fixture.ownerDm,
  updateMessage: fixture.patchCard,
}));

import {
  initWorkerPool, setActiveSessionsRegistry, getActiveSessionsRegistry,
  __testOnly_deliverDirectFinalOutputWithJournal as deliverDirect,
  __testOnly_setupWorkerHandlers as setupWorkerHandlers,
  markPersonalSubstituteOwnerDmDelivery as showOutcomeOnCard,
} from '../src/core/worker-pool.js';
import { activeSessionKey, type DaemonSession } from '../src/core/types.js';
import { getBot, registerBot } from '../src/bot-registry.js';
import { config } from '../src/config.js';
import { MessageWithdrawnError } from '../src/im/lark/client.js';
import { OutputDeliveryJournal, outputDeliveryJournal, __testOnly_closeOutputDeliveryJournals } from '../src/services/output-delivery-journal.js';
import * as sessionStore from '../src/services/session-store.js';
import { TurnSendLedger } from '../src/services/turn-send-ledger.js';
import { outputSnapshot } from '../src/services/universal-output-handoff.js';
import { WorkerOutputJournal } from '../src/services/worker-output-journal.js';
import { PersonalSubstituteNativeP2pStore } from '../src/services/personal-substitute-native-p2p-store.js';
import type { FrozenSessionReplyTarget, SubstituteOwnerTurnPolicy } from '../src/types.js';

type Kind = 'native group' | 'native DM' | 'native DM private Bot' | 'Bot WS group';
const NATIVE: Kind[] = ['native group', 'native DM', 'native DM private Bot'];
const ALL: Kind[] = [...NATIVE, 'Bot WS group'];
const app = 'cli_native_retry';
const owner = { openId: 'ou_retry_owner', unionId: 'on_retry_owner' };
const guest = 'ou_retry_guest';
const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const accepted = { status: 200, json: { code: 0, data: { message_id: 'om_answer' } } };
const originalRegistry = getActiveSessionsRegistry();
const originalDataDir = config.session.dataDir;
let directories: string[];
let workers: DaemonSession[];

/** Real file I/O (the turn ledger lock) has to settle between fake-clock steps. */
async function drive<T>(promise: Promise<T>, stepMs = 1_000, steps = 200): Promise<T> {
  let done = false;
  void promise.then(() => { done = true; }, () => { done = true; });
  for (let step = 0; step < steps && !done; step++) {
    await vi.advanceTimersByTimeAsync(stepMs);
    for (let io = 0; io < 40 && !done; io++) await fsp.access(config.session.dataDir).catch(() => {});
  }
  if (!done) throw new Error('delivery did not settle on the fake clock');
  return promise;
}

const elapse = (ms: number) => drive(new Promise<void>(resolve => { setTimeout(resolve, ms); }), 1_000, ms / 1_000 + 10);

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  directories = [];
  workers = [];
  useDataDir(mkdtempSync(join(tmpdir(), 'native-send-retry-')));
  fixture.post.mockReset().mockResolvedValue(accepted);
  fixture.ownerDm.mockReset().mockResolvedValue('om_owner_dm');
  fixture.patchCard.mockReset().mockResolvedValue(undefined);
  fixture.grant.mockReset().mockImplementation(async () => ({ ok: true, value: {
    tool: 'lark-cli', unionId: owner.unionId, expiresAt: Date.now() + 10 * MINUTE, grantedScopes: ['im:message.send_as_user'],
    variables: { LARKSUITE_CLI_APP_ID: app, LARKSUITE_CLI_USER_ACCESS_TOKEN: 'fixture-grant' },
  } }));
});

afterEach(() => {
  setActiveSessionsRegistry(originalRegistry);
  vi.useRealTimers();
  vi.restoreAllMocks();
  __testOnly_closeOutputDeliveryJournals();
  sessionStore.init(app, { owner: false });
  config.session.dataDir = originalDataDir;
  for (const directory of directories) rmSync(directory, { recursive: true, force: true });
});

function useDataDir(directory: string): string {
  directories.push(directory);
  config.session.dataDir = directory;
  sessionStore.init(app);
  return directory;
}

interface Turn {
  kind: Kind; ds: DaemonSession; output: any; target: FrozenSessionReplyTarget; sink: any; policy: SubstituteOwnerTurnPolicy;
  /** Messages the Bot posts itself. */
  botReply: ReturnType<typeof vi.fn>;
}

/** One finished CLI turn whose answer is ready to be sent as the owner. */
function finishedTurn(kind: Kind, sessionId = 'sess_native_retry', lastUuid = 'native-answer'): Turn {
  const group = kind.endsWith('group');
  const chatId = group ? 'oc_retry_group' : 'oc_retry_dm';
  const messageId = 'om_question';
  const transport = kind === 'native DM private Bot' ? 'private-bot' as const : 'platform' as const;
  const target: FrozenSessionReplyTarget = { mode: 'quote', rootMessageId: messageId };
  fixture.settings = {
    enabled: true, targetBotAppId: app, targets: [owner], enableDm: true, enableGroup: true,
    replyMode: 'quote', dmReplyMode: 'quote', nativeP2pEpoch: 0,
    ...(transport === 'platform' ? { transport: 'platform' } : { transport: 'plugin', nativeP2pEnabled: true }),
    ...(kind === 'Bot WS group' ? { inboundTransport: undefined } : {}),
  };
  registerBot({
    larkAppId: app, larkAppSecret: 'fixture-secret', cliId: 'claude-code', brand: 'feishu', plugins: [],
    replyCardMode: 'legacy', allowedUsers: [owner.openId],
    substituteMode: { enabled: true, targets: [owner], replyAsOwner: true },
  });
  const policy: SubstituteOwnerTurnPolicy = {
    personal: true, transport, personalOwner: owner, ownerSendSignature: '本条消息由AI回答',
    ...(kind === 'Bot WS group' ? {} : { personalBridge: { providerChatId: chatId, openChatId: chatId, source: {
      chatId, messageId, senderOpenId: guest, internal: true as const, prefixedRequest: true as const,
      replyTarget: target,
      ...(group ? { chatType: 'group' as const, chatMode: 'group' as const, nativeGroup: true as const } : {
        chatType: 'p2p' as const, chatMode: 'direct' as const, nativeP2p: true as const, nativeP2pEpoch: 0,
        p2pPeer: { chatId, peerOpenId: guest, isOwnerSelfChat: false as const, isExternal: false as const },
      }),
    } } }),
  };
  const worker = Object.assign(new EventEmitter(), {
    killed: false, pid: 42_424, connected: true, send: vi.fn(), kill: vi.fn(),
    stdout: new EventEmitter(), stderr: new EventEmitter(),
  });
  const ds = {
    larkAppId: app, chatId, chatType: group ? 'group' : 'p2p', scope: 'chat', workerGeneration: 1, worker,
    session: {
      sessionId, larkAppId: app, chatId, chatType: group ? 'group' : 'p2p', scope: 'chat', title: 'fixture',
      rootMessageId: messageId, cliId: 'claude-code', status: 'active', workingDir: config.session.dataDir, workerGeneration: 1,
      substituteOwnerSession: true,
      ...(kind === 'Bot WS group' ? {} : { substitutePersonalBridge: true }),
      ...(kind === 'native group' ? { nativeGroupSubstitute: true } : {}),
      replyTargets: { [messageId]: {
        rootMessageId: messageId, updatedAt: new Date().toISOString(), substitute: true,
        substituteOwnerDelivery: true, substituteOwnerPolicy: policy, quoteOnly: true,
      } },
    },
  } as unknown as DaemonSession;
  workers.push(ds);
  setActiveSessionsRegistry(new Map([[activeSessionKey(ds), ds]]));
  const sessionReply = vi.fn(async () => 'om_bot_notice');
  initWorkerPool({ sessionReply, getSessionWorkingDir: () => config.session.dataDir, getActiveCount: () => 1, closeSession: vi.fn() });
  return {
    kind, ds, target, policy, botReply: sessionReply,
    output: { type: 'final_output', sessionId, turnId: messageId, content: 'the generated answer', lastUuid },
    // The asker is an ordinary colleague: no talk permission on this Bot.
    sink: { kind: 'im', context: { target, requesterOpenId: guest, requesterIsBot: false }, chatId, chatType: group ? 'group' : 'p2p' },
  };
}

const deliver = (turn: Turn, alive = () => true) => drive(deliverDirect(
  turn.ds, turn.output, 'native-retry', outputDeliveryJournal(config.session.dataDir, app), turn.sink, alive));
const storedOutput = (turn: Turn) => outputDeliveryJournal(config.session.dataDir, app).read(outputSnapshot(app, turn.output).id);
const requests = () => fixture.post.mock.calls.map(([url, body]) => ({ url, body }));
const sentTexts = () => requests().map(request => JSON.stringify(request.body));
const useHandoff = (turn: Turn) => { turn.ds.initConfig = { finalOutputHandoff: { version: 2, token: 'handoff' } } as any; };
const withOutput = (turn: Turn, patch: object): Turn => ({ ...turn, output: { ...turn.output, ...patch } });
const withLiveCard = (turn: Turn) => {
  turn.ds.session.replyTargets!.om_question.ownerDmCardPublication = { messageId: 'om_live_card', ownerOpenId: owner.openId };
};
const allowGuest = () => { (getBot(app) as any).resolvedAllowedUsers = [owner.openId, guest]; };
const offline = () => Object.assign(new Error('offline'), { code: 'ENETUNREACH' });

/** Attach the session worker and let the daemon's own recovery pump run. */
async function recover(turn: Turn, ms = 40_000): Promise<void> {
  setupWorkerHandlers(turn.ds, turn.ds.worker as any, undefined, 1);
  await elapse(ms);
}

/** A row some earlier daemon accepted, tried and never settled. */
function leaveUnsettled(turn: Turn, ageMs: number, ownerSendFailure?: string): void {
  const journal = outputDeliveryJournal(config.session.dataDir, app);
  journal.rememberSink(turn.ds.session.sessionId, turn.output.turnId, turn.sink);
  const record = journal.accept({ ...outputSnapshot(app, turn.output), createdAt: Date.now() - ageMs }, turn.sink);
  const claim = journal.newOwner();
  journal.claim(record.id, claim);
  if (ownerSendFailure) journal.recordOwnerSendFailure(record.id, claim, ownerSendFailure);
  journal.block(record.id, claim, 'output_delivery_unconfirmed');
}

/** The three ways a daemon picks an unsettled answer up again. */
const RECOVERIES: Array<[string, (turn: Turn, ms?: number) => Promise<void>]> = [
  ['its live worker', recover],
  ['the durable handoff', (turn, ms) => { useHandoff(turn); return recover(turn, ms); }],
  ['a session without a worker', async (turn, ms = 40_000) => { turn.ds.worker = null as any; await elapse(ms); }],
];

/** The worker hands a journaled final to the daemon (durable reply handoff). */
async function deliverByHandoff(turn: Turn): Promise<void> {
  const { id, fingerprint } = outputSnapshot(app, turn.output);
  useHandoff(turn);
  outputDeliveryJournal(config.session.dataDir, app).rememberSink(turn.ds.session.sessionId, turn.output.turnId, turn.sink);
  setupWorkerHandlers(turn.ds, turn.ds.worker as any, undefined, 1);
  (turn.ds.worker as any).emit('message', { ...turn.output, handoff: { version: 2, token: 'handoff', id, fingerprint } });
  await elapse(40_000);
}

/** Kill the daemon inside the provider call, right after the provider journal took
 * Feishu's receipt, or after the turn was marked answered as well. The copied data
 * directory is exactly what such a process leaves behind: an attempt nobody will
 * ever settle. */
async function crash(turn: Turn, when: 'during the request' | 'after the receipt' | 'after the turn was marked answered',
  send: (alive: () => boolean) => Promise<unknown> = alive => deliver(turn, alive)): Promise<{ url: string; body: any }> {
  const survivor = mkdtempSync(join(tmpdir(), 'native-send-retry-restart-'));
  let alive = true;
  const die = () => {
    cpSync(config.session.dataDir, survivor, { recursive: true });
    alive = false;
  };
  if (when === 'during the request') {
    fixture.post.mockImplementationOnce(() => { die(); return new Promise(() => {}); });
  } else if (when === 'after the receipt') {
    const { confirmPersonalDelivery, effect } = OutputDeliveryJournal.prototype;
    vi.spyOn(OutputDeliveryJournal.prototype, 'confirmPersonalDelivery').mockImplementationOnce(function (this: OutputDeliveryJournal, ...args) {
      confirmPersonalDelivery.apply(this, args);
      die();
    });
    vi.spyOn(OutputDeliveryJournal.prototype, 'effect').mockImplementation(async function (this: OutputDeliveryJournal, ...args: any[]) {
      const receipt = await (effect as any).apply(this, args);
      if (args[2] === 'substitute-owner-final' && alive) die();
      return receipt;
    } as any);
  } else {
    vi.spyOn(OutputDeliveryJournal.prototype, 'complete').mockImplementationOnce(() => { die(); return false; });
  }
  await send(() => alive);
  const [original] = requests();
  // The dead daemon's lock files name a PID that is gone; here it is this test.
  for (const entry of readdirSync(survivor, { recursive: true }) as string[]) {
    if (entry.endsWith('.lock')) rmSync(join(survivor, entry), { recursive: true, force: true });
  }
  useDataDir(survivor);
  fixture.post.mockClear();
  return original;
}

/** The replacement daemon reattaches the session worker; its own pump does the rest. */
async function recoverAfterRestart(turn: Turn, options: {
  worker?: boolean; edit?: object; prepare?: (resumed: Turn) => void;
} = {}): Promise<Turn> {
  const resumed = finishedTurn(turn.kind, turn.ds.session.sessionId, turn.output.lastUuid);
  fixture.settings = { ...fixture.settings, ...options.edit };
  options.prepare?.(resumed);
  if (options.worker === false) resumed.ds.worker = null as any;
  else setupWorkerHandlers(resumed.ds, resumed.ds.worker as any, undefined, 1);
  await elapse(40_000);
  return resumed;
}

describe('owner answers survive a failed provider request', () => {
  const faults: Array<[string, () => unknown]> = [
    ['a dropped connection', () => { throw Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }); }],
    ['HTTP 503', () => ({ status: 503, json: null })],
    ['rate limit 99991400', () => ({ status: 400, json: { code: 99991400, msg: 'limited' } })],
  ];
  for (const kind of ALL) {
    it.each(faults)(`${kind}: resends after %s with the same uuid and body`, async (_name, fault) => {
      const turn = finishedTurn(kind);
      fixture.post.mockImplementationOnce(async () => fault());
      await expect(deliver(turn)).resolves.toEqual({ owned: true, messageId: 'om_answer' });
      expect(fixture.post).toHaveBeenCalledTimes(2);
      expect(requests()[1]).toEqual(requests()[0]);
      expect(requests()[0].body.uuid).toMatch(/^bm1_/);
      expect(fixture.ownerDm).not.toHaveBeenCalled();
      expect(storedOutput(turn)?.ownerSendFailure).toBeUndefined();
    });
  }

  it.each(ALL)('%s: the durable handoff resends too, for an asker without talk permission', async kind => {
    const turn = finishedTurn(kind);
    fixture.post.mockResolvedValueOnce({ status: 503, json: null });
    await deliverByHandoff(turn);
    expect(requests()).toHaveLength(2);
    expect(requests()[1]).toEqual(requests()[0]);
    expect(storedOutput(turn)).toMatchObject({ state: 'settled', receipt: { messageId: 'om_answer' } });
  });

  it.each(NATIVE)('%s: a failure report stays under the Bot\'s own permissions', async kind => {
    const turn = finishedTurn(kind);
    turn.output.turnFailed = true;
    await deliverByHandoff(turn);
    expect(fixture.post).not.toHaveBeenCalled();
    expect(turn.botReply).not.toHaveBeenCalled();
  });

  it.each(NATIVE)('%s: a rejection that cannot succeed later is not resent', async kind => {
    const turn = finishedTurn(kind);
    fixture.post.mockResolvedValue({ status: 200, json: { code: 230002, msg: 'not in chat' } });
    expect((await deliver(turn)).messageId).toBeUndefined();
    expect(fixture.post).toHaveBeenCalledOnce();
  });
});

describe('owner answers survive a daemon that dies during the provider request', () => {
  it.each(ALL)('%s: the next daemon finishes the same request', async kind => {
    const turn = finishedTurn(kind);
    const original = await crash(turn, 'during the request');
    await elapse(2 * MINUTE);
    const resumed = await recoverAfterRestart(turn);
    expect(requests()).toEqual([original]);
    expect(storedOutput(resumed)).toMatchObject({ state: 'settled', receipt: { messageId: 'om_answer' } });
    await elapse(40_000);
    expect(fixture.post).toHaveBeenCalledOnce();
    expect(fixture.ownerDm).not.toHaveBeenCalled();
  });

  it.each(ALL)('%s: a handed-off answer is finished by the next daemon as well', async kind => {
    const turn = finishedTurn(kind);
    const original = await crash(turn, 'during the request', () => deliverByHandoff(turn));
    turn.ds.worker!.killed = true;
    await elapse(2 * MINUTE);
    const resumed = await recoverAfterRestart(turn, { prepare: useHandoff });
    expect(requests()).toEqual([original]);
    expect(storedOutput(resumed)).toMatchObject({ state: 'settled', receipt: { messageId: 'om_answer' } });
  });

  it.each(NATIVE)('%s: a signature naming the model still yields the same request after the session moved on', async kind => {
    const turn = finishedTurn(kind);
    turn.policy.ownerSendSignature = 'answered by {{model}}';
    turn.ds.session.model = 'model-before';
    const original = await crash(turn, 'during the request');
    expect(JSON.stringify(original.body)).toContain('model-before');
    await elapse(2 * MINUTE);
    await recoverAfterRestart(turn, { prepare: resumed => {
      resumed.policy.ownerSendSignature = 'answered by {{model}}';
      resumed.ds.session.model = 'model-after';
    } });
    expect(requests()).toEqual([original]);
  });

  it('a session without a live worker is recovered as well', async () => {
    const turn = finishedTurn('native group');
    const original = await crash(turn, 'during the request');
    await elapse(2 * MINUTE);
    await recoverAfterRestart(turn, { worker: false });
    expect(requests()).toEqual([original]);
  });

  it.each(ALL)('%s: past the provider dedupe window nothing is resent and the owner is told once', async kind => {
    const turn = finishedTurn(kind);
    await crash(turn, 'during the request');
    vi.setSystemTime(Date.now() + 61 * MINUTE);
    const resumed = await recoverAfterRestart(turn);
    await elapse(40_000);
    expect(fixture.post).not.toHaveBeenCalled();
    expect(fixture.ownerDm).toHaveBeenCalledOnce();
    expect(storedOutput(resumed)).toMatchObject({ state: 'settled', receipt: { status: 'suppressed' } });
  });

  it.each(ALL.flatMap(kind => ['direct', 'handed-off'].flatMap(path =>
    (['after the receipt', 'after the turn was marked answered'] as const).flatMap(when =>
      [2, 61, 3 * 24 * 60].map(minutes => [kind, path, when, minutes] as const)))))(
    '%s: a %s answer whose daemon died %s is settled as delivered %i minutes later', async (kind, path, when, minutes) => {
      const turn = finishedTurn(kind);
      const handoff = path === 'handed-off';
      await crash(turn, when, handoff ? () => deliverByHandoff(turn) : undefined);
      vi.restoreAllMocks();
      turn.ds.worker!.killed = true;
      vi.setSystemTime(Date.now() + minutes * MINUTE);
      const resumed = await recoverAfterRestart(turn, { prepare: handoff ? useHandoff : undefined });
      expect(fixture.post).not.toHaveBeenCalled();
      expect(fixture.ownerDm).not.toHaveBeenCalled();
      expect(storedOutput(resumed)).toMatchObject({ state: 'settled', receipt: { status: 'delivered', messageId: 'om_answer' } });
    });

  it('adopts a delivered personal-outbox receipt after the session moves chats', async () => {
    const turn = finishedTurn('native DM');
    await crash(turn, 'after the receipt');
    vi.restoreAllMocks();
    turn.ds.worker!.killed = true;
    vi.setSystemTime(Date.now() + 61 * MINUTE);
    const resumed = await recoverAfterRestart(turn, { prepare: next => {
      next.ds.chatId = next.ds.session.chatId = 'oc_rehomed_after_receipt';
      setActiveSessionsRegistry(new Map([[activeSessionKey(next.ds), next.ds]]));
    } });
    expect(fixture.post).not.toHaveBeenCalled();
    expect({ dms: fixture.ownerDm.mock.calls.length, stored: storedOutput(resumed) }).toMatchObject({
      dms: 0, stored: { state: 'settled', receipt: { status: 'delivered', messageId: 'om_answer' } },
    });
  });

  it('repairs a personal-only native-platform thread receipt after the retry window', async () => {
    const asThread = (turn: Turn): void => {
      const target = { mode: 'thread' as const, rootMessageId: 'om_question' };
      turn.target = target;
      turn.policy.personalBridge!.source!.replyTarget = target;
      turn.ds.scope = turn.ds.session.scope = 'thread';
      turn.ds.session.rootMessageId = 'om_question';
      turn.sink.context.target = target;
      setActiveSessionsRegistry(new Map([[activeSessionKey(turn.ds), turn.ds]]));
    };
    const turn = finishedTurn('native DM');
    asThread(turn);
    new PersonalSubstituteNativeP2pStore(config.session.dataDir).ensureOwner(app, owner.openId, 0, Date.now());
    await crash(turn, 'after the receipt');
    vi.restoreAllMocks();
    turn.ds.worker!.killed = true;
    vi.setSystemTime(Date.now() + 61 * MINUTE);
    const store = new PersonalSubstituteNativeP2pStore(config.session.dataDir);
    expect(store.trackedThreads(app, owner.openId)).toEqual([]);
    const resumed = await recoverAfterRestart(turn, { prepare: asThread });
    expect(fixture.post).not.toHaveBeenCalled();
    expect(fixture.ownerDm).not.toHaveBeenCalled();
    expect(storedOutput(resumed)).toMatchObject({ state: 'settled', receipt: { status: 'delivered', messageId: 'om_answer' } });
    expect(store.trackedThreads(app, owner.openId)).toMatchObject([
      { thread: { rootMessageId: 'om_question' } },
    ]);
  });

  const foreign: Array<[string, (turn: Turn) => void]> = [
    ['a failure report', turn => { turn.output.turnFailed = true; }],
    ['an answer its native runner still has to acknowledge', turn => { turn.output.codexAppSettlement = {
      requestId: 'request', dispatchId: 'dispatch', seq: 1, generation: 'generation' }; }],
    ['an answer over a plugin, whose requests cannot be repeated', turn => { turn.policy.transport = 'plugin'; }],
    ['an answer the Bot gives in its own name', turn => {
      turn.ds.session.replyTargets!.om_question.substituteOwnerDelivery = undefined; }],
  ];
  it.each(foreign.flatMap(([name, edit]) => RECOVERIES.filter(([path]) => path !== 'the durable handoff')
    .map(([path, run]) => [name, path, edit, run] as const)))('leaves %s to the path that owns it (%s)', async (_name, _path, edit, run) => {
    const turn = finishedTurn('native group');
    edit(turn);
    leaveUnsettled(turn, 5 * MINUTE);
    await run(turn);
    expect(fixture.post).not.toHaveBeenCalled();
    expect(turn.botReply).not.toHaveBeenCalled();
    expect(fixture.ownerDm).not.toHaveBeenCalled();
  });

  it('keeps an answer in the Bot\'s own name from an asker it is not open to', async () => {
    const turn = finishedTurn('Bot WS group');
    turn.ds.session.replyTargets!.om_question.substituteOwnerDelivery = undefined;
    await deliverByHandoff(turn);
    expect(turn.botReply).not.toHaveBeenCalled();
    expect(fixture.post).not.toHaveBeenCalled();
  });

  it.each(ALL)('%s: a session that moved to another chat does not take the answer along', async kind => {
    const turn = finishedTurn(kind);
    turn.ds.chatId = turn.ds.session.chatId = 'oc_other_chat';
    setActiveSessionsRegistry(new Map([[activeSessionKey(turn.ds), turn.ds]]));
    await deliverByHandoff(turn);
    expect(fixture.post).not.toHaveBeenCalled();
    expect(turn.botReply).not.toHaveBeenCalled();
    // Without a recorded source, the chat check itself rejects the answer.
    expect(fixture.ownerDm).toHaveBeenCalledTimes(kind === 'Bot WS group' ? 0 : 1);
  });

  it.each(NATIVE)('%s: a handed-off answer past the dedupe window is reported instead of resent', async kind => {
    const turn = finishedTurn(kind);
    await crash(turn, 'during the request', () => deliverByHandoff(turn));
    turn.ds.worker!.killed = true;
    vi.setSystemTime(Date.now() + 61 * MINUTE);
    const resumed = await recoverAfterRestart(turn, { prepare: useHandoff });
    await elapse(40_000);
    expect(fixture.post).not.toHaveBeenCalled();
    expect(fixture.ownerDm).toHaveBeenCalledOnce();
    expect(storedOutput(resumed)?.state).toBe('settled');
  });

  it.each(NATIVE)('%s: stops resending while Feishu still remembers the first request', async kind => {
    const turn = finishedTurn(kind);
    await crash(turn, 'during the request');
    vi.setSystemTime(Date.now() + 59 * MINUTE + 15_000);
    await recoverAfterRestart(turn);
    expect(fixture.post).not.toHaveBeenCalled();
    expect(fixture.ownerDm).toHaveBeenCalledOnce();
  });

  it.each(NATIVE)('%s: a clock that was stepped back neither resends nor reports until it caught up', async kind => {
    const turn = finishedTurn(kind);
    const original = await crash(turn, 'during the request');
    vi.setSystemTime(Date.now() - 30 * MINUTE);
    await recoverAfterRestart(turn);
    expect(fixture.post).not.toHaveBeenCalled();
    expect(fixture.ownerDm).not.toHaveBeenCalled();
    vi.setSystemTime(Date.now() + 31 * MINUTE);
    await elapse(40_000);
    expect(requests()).toEqual([original]);
    expect(fixture.ownerDm).not.toHaveBeenCalled();
  });

  it('closes the live card in the owner DM instead of sending a message once resending is over', async () => {
    const turn = finishedTurn('native group');
    await crash(turn, 'during the request');
    vi.setSystemTime(Date.now() + 61 * MINUTE);
    const resumed = await recoverAfterRestart(turn, { prepare: withLiveCard });
    expect(fixture.patchCard).toHaveBeenCalledOnce();
    expect(fixture.patchCard.mock.calls[0][1]).toBe('om_live_card');
    expect(fixture.ownerDm).not.toHaveBeenCalled();
    expect(storedOutput(resumed)?.state).toBe('settled');
  });

  it.each(['native group', 'native DM'] as Kind[])('%s: repeats the first request byte for byte after the Bot lost the name its signature shows', async kind => {
    const turn = finishedTurn(kind);
    turn.policy.ownerSendSignature = 'answered by @{{bot}}';
    (getBot(app) as any).botName = 'Helper';
    const original = await crash(turn, 'during the request');
    expect(JSON.stringify(original.body)).toContain('Helper');
    await elapse(2 * MINUTE);
    await recoverAfterRestart(turn, { prepare: next => {
      next.policy.ownerSendSignature = 'answered by @{{bot}}';
      (getBot(app) as any).botName = undefined;
    } });
    expect(requests()).toEqual([original]);
  });

  it.each([
    ['the group switch', { enableGroup: false }],
    ['the owner', { targets: [{ openId: 'ou_next_owner', unionId: 'on_next_owner' }] }],
  ])('changing %s while the daemon was down keeps the answer back', async (_name, edit) => {
    const turn = finishedTurn('native group');
    await crash(turn, 'during the request');
    await elapse(2 * MINUTE);
    await recoverAfterRestart(turn, { edit });
    expect(fixture.post).not.toHaveBeenCalled();
  });
});

describe('an answer an earlier daemon left unsettled', () => {
  const cases = RECOVERIES.flatMap(([path, run]) => NATIVE.map(kind => [path, kind, run] as const));

  it.each(cases)('%s, %s: is still sent minutes later', async (_path, kind, run) => {
    const turn = finishedTurn(kind);
    leaveUnsettled(turn, 5 * MINUTE);
    await run(turn);
    expect(requests()).toHaveLength(1);
    expect(fixture.ownerDm).not.toHaveBeenCalled();
    expect(storedOutput(turn)).toMatchObject({ state: 'settled', receipt: { messageId: 'om_answer' } });
  });

  it.each(cases)('%s, %s: is only reported hours later', async (_path, kind, run) => {
    const turn = finishedTurn(kind);
    leaveUnsettled(turn, 5 * 60 * MINUTE);
    await run(turn, 80_000);
    expect(fixture.post).not.toHaveBeenCalled();
    expect(fixture.ownerDm).toHaveBeenCalledOnce();
    expect(storedOutput(turn)?.state).toBe('settled');
  });

  const anyKind = RECOVERIES.flatMap(([path, run]) => ALL.map(kind => [path, kind, run] as const));
  it.each(anyKind.flatMap(([path, kind, run]) => [undefined, 'lark_send_http_503'].map(failure => [path, kind, failure, run] as const)))(
    '%s, %s: ends without disturbing anyone days later (recorded failure: %s)', async (_path, kind, failure, run) => {
      const turn = finishedTurn(kind);
      allowGuest();
      leaveUnsettled(turn, 3 * DAY, failure);
      await run(turn);
      expect(fixture.post).not.toHaveBeenCalled();
      expect(fixture.ownerDm).not.toHaveBeenCalled();
      expect(turn.botReply).not.toHaveBeenCalled();
      expect(turn.ds.agentAttention).toBeUndefined();
      expect(storedOutput(turn)?.state).toBe('settled');
    });

  it.each(cases)('%s, %s: is withheld from an asker blocked in the meantime', async (_path, kind, run) => {
    const turn = finishedTurn(kind);
    leaveUnsettled(turn, 5 * MINUTE);
    (getBot(app) as any).resolvedBlockedUsers = [guest];
    await run(turn);
    expect(fixture.post).not.toHaveBeenCalled();
    expect(storedOutput(turn)?.state).toBe('rejected');
  });

  it.each(RECOVERIES.filter(([path]) => path !== 'the durable handoff'))(
    '%s: an answer from the future waits for the clock', async (_path, run) => {
      const turn = finishedTurn('native group');
      leaveUnsettled(turn, -30 * MINUTE);
      await run(turn);
      expect(fixture.post).not.toHaveBeenCalled();
      vi.setSystemTime(Date.now() + 31 * MINUTE);
      await elapse(40_000);
      expect(fixture.post).toHaveBeenCalledOnce();
      expect(fixture.ownerDm).not.toHaveBeenCalled();
    });

  // The CLI's own copy of a reply it still owes may come from an execution that
  // never finished; only the session contract can vouch for it.
  it.each([
    [5 * MINUTE, { state: 'rejected', dms: 0, copies: 1 }],
    [5 * 60 * MINUTE, { state: 'settled', dms: 1, copies: 0 }],
    [3 * DAY, { state: 'settled', dms: 0, copies: 0 }],
  ])('a required reply without execution proof is never sent (%i ms old)', async (age, expected) => {
    const turn = finishedTurn('native group');
    turn.sink.answerRequired = true;
    leaveUnsettled(turn, age);
    const copies = new WorkerOutputJournal(config.session.dataDir, app, turn.ds.session.sessionId);
    copies.save({ ...outputSnapshot(app, turn.output), createdAt: Date.now() - age });
    turn.ds.worker = null as any;
    await elapse(40_000);
    expect(fixture.post).not.toHaveBeenCalled();
    expect({ state: storedOutput(turn)?.state, dms: fixture.ownerDm.mock.calls.length, copies: copies.readPending().length })
      .toEqual(expected);
  });

  it('clears the CLI copy of an answer sent without its worker', async () => {
    const turn = finishedTurn('native group');
    leaveUnsettled(turn, 5 * MINUTE);
    const copies = new WorkerOutputJournal(config.session.dataDir, app, turn.ds.session.sessionId);
    copies.save({ ...outputSnapshot(app, turn.output), createdAt: Date.now() - 5 * MINUTE });
    turn.ds.worker = null as any;
    await elapse(40_000);
    expect(requests()).toHaveLength(1);
    expect(copies.readPending()).toEqual([]);
  });

  it('reports a batch of expired answers with one message, and a later one again', async () => {
    const turn = finishedTurn('native group');
    const expire = (index: number): Turn => {
      const id = `om_old_${index}`;
      const target = { mode: 'quote' as const, rootMessageId: id };
      const policy = structuredClone(turn.policy);
      Object.assign(policy.personalBridge!.source!, { messageId: id, replyTarget: target });
      turn.ds.session.replyTargets![id] = {
        ...turn.ds.session.replyTargets!.om_question, rootMessageId: id, substituteOwnerPolicy: policy };
      const old = { ...withOutput(turn, { turnId: id, lastUuid: `old-${index}` }),
        sink: { ...turn.sink, context: { ...turn.sink.context, target } } };
      leaveUnsettled(old, (1 + index) * 60 * MINUTE);
      return old;
    };
    const batch = [1, 2, 3, 4].map(expire);
    const told = vi.fn(async () => 'om_owner_dm');
    fixture.ownerDm.mockImplementation(told).mockRejectedValueOnce(offline());
    await recover(turn, 80_000);
    expect(told).toHaveBeenCalledOnce();
    expect(batch.map(old => storedOutput(old)?.state)).toEqual(batch.map(() => 'settled'));
    await elapse(20 * MINUTE);
    expire(5);
    await elapse(40_000);
    expect(told).toHaveBeenCalledTimes(2);
    expect(fixture.post).not.toHaveBeenCalled();
  });
});

describe('one turn is answered once', () => {
  it.each(NATIVE)('%s: a second copy of the final reuses the receipt', async kind => {
    const turn = finishedTurn(kind);
    await deliver(turn);
    const copy = withOutput(turn, { lastUuid: 'second-copy' });
    await expect(deliver(copy)).resolves.toEqual({ owned: true, messageId: 'om_answer' });
    expect(fixture.post).toHaveBeenCalledOnce();
    expect(storedOutput(copy)).toMatchObject({ state: 'settled', receipt: { messageId: 'om_answer' } });
  });

  it.each(NATIVE.flatMap(kind => [5, 61].map(minutes => [kind, minutes] as [Kind, number])))(
    '%s: an unsettled first copy adopts the receipt of the second %i minutes later', async (kind, minutes) => {
      const turn = finishedTurn(kind);
      const first = withOutput(turn, { lastUuid: 'first-copy' });
      leaveUnsettled(first, 0);
      await deliver(turn);
      vi.setSystemTime(Date.now() + minutes * MINUTE);
      await recover(turn);
      expect(fixture.post).toHaveBeenCalledOnce();
      expect(fixture.ownerDm).not.toHaveBeenCalled();
      expect(storedOutput(first)).toMatchObject({ state: 'settled', receipt: { status: 'delivered', messageId: 'om_answer' } });
    });

  it.each(NATIVE.flatMap(kind => [0, 61].map(minutes => [kind, minutes] as [Kind, number])))(
    '%s: what the CLI already sent for this turn is its answer (%i minutes)', async (kind, minutes) => {
      const turn = finishedTurn(kind);
      leaveUnsettled(turn, minutes * MINUTE);
      const ledger = new TurnSendLedger(config.session.dataDir);
      await drive(ledger.execute({ larkAppId: app, sessionId: turn.ds.session.sessionId, turnId: turn.output.turnId },
        'final', 'explicit', async () => 'om_explicit'));
      ledger.close();
      await recover(turn);
      expect(fixture.post).not.toHaveBeenCalled();
      expect(fixture.ownerDm).not.toHaveBeenCalled();
      expect(storedOutput(turn)).toMatchObject({ state: 'settled', receipt: { messageId: 'om_explicit' } });
    });

  const older = { lastUuid: 'attempt-1', dispatchAttempt: 1, content: 'the older answer' };
  const newer = { lastUuid: 'attempt-2', dispatchAttempt: 2, content: 'the newer answer' };
  it.each(NATIVE.flatMap(kind => [5, 300].map(minutes => [kind, minutes] as [Kind, number])))(
    '%s: a newer attempt replaces an older answer that never left %i minutes ago', async (kind, minutes) => {
      const turn = finishedTurn(kind);
      const [first, second] = [withOutput(turn, older), withOutput(turn, newer)];
      leaveUnsettled(first, minutes * MINUTE);
      leaveUnsettled(second, MINUTE);
      await recover(turn);
      expect(sentTexts()).toEqual([expect.stringContaining('the newer answer')]);
      expect(fixture.ownerDm).not.toHaveBeenCalled();
      expect([storedOutput(first)?.state, storedOutput(second)?.state]).toEqual(['settled', 'settled']);
    });

  it.each(NATIVE.flatMap(kind => ([['a failure report', { turnFailed: true }], ['CLI-internal text', { content: 'No response requested.' }]] as const)
    .map(([name, patch]) => [kind, name, patch] as const)))(
    '%s: a newer attempt that only has %s does not replace the answer', async (kind, _name, patch) => {
      const turn = finishedTurn(kind);
      const first = withOutput(turn, older);
      const second = withOutput({ ...turn, sink: { ...turn.sink, answerRequired: true, bridgeFinalExcludedTexts: ['No response requested.'] } },
        { ...newer, ...patch });
      leaveUnsettled(first, 5 * MINUTE);
      outputDeliveryJournal(config.session.dataDir, app).accept(outputSnapshot(app, second.output), second.sink);
      await recover(turn);
      expect(sentTexts()).toEqual([expect.stringContaining('the older answer')]);
      expect(storedOutput(first)).toMatchObject({ state: 'settled', receipt: { messageId: 'om_answer' } });
    });

  it('CLI-internal text is neither sent nor reported as a lost answer', async () => {
    const turn = finishedTurn('native group');
    Object.assign(turn.sink, { answerRequired: true, bridgeFinalExcludedTexts: ['No response requested.'] });
    turn.output.content = 'No response requested.';
    leaveUnsettled(turn, 61 * MINUTE);
    await recover(turn);
    expect(fixture.post).not.toHaveBeenCalled();
    expect(fixture.ownerDm).not.toHaveBeenCalled();
  });

  it.each(NATIVE)('%s: a later attempt adopts the receipt an earlier one got right before the daemon died', async kind => {
    const turn = finishedTurn(kind);
    await crash(withOutput(turn, older), 'after the receipt');
    const next = withOutput(finishedTurn(kind), newer);
    leaveUnsettled(next, 0);
    vi.setSystemTime(Date.now() + 61 * MINUTE);
    await recover(next);
    expect(fixture.post).not.toHaveBeenCalled();
    expect(fixture.ownerDm).not.toHaveBeenCalled();
    expect(storedOutput(next)).toMatchObject({ state: 'settled', receipt: { messageId: 'om_answer' } });
  });

  it.each(NATIVE)('%s: an older answer that may have arrived is not followed by a different one', async kind => {
    const turn = finishedTurn(kind);
    const original = await crash(withOutput(turn, older), 'during the request');
    const next = withOutput(finishedTurn(kind), newer);
    await deliver(next);
    await elapse(2 * MINUTE);
    await recover(next);
    expect(sentTexts()).toEqual([JSON.stringify(original.body)]);
    expect(fixture.ownerDm).not.toHaveBeenCalled();
    expect(storedOutput(next)).toMatchObject({ state: 'settled', receipt: { messageId: 'om_answer' } });
  });

  it.each(NATIVE.flatMap(kind => ['lost', 'answered'].map(fate => [kind, fate] as const)))(
    '%s: a newer attempt at a required reply leaves the turn to the older request (%s)', async (kind, fate) => {
      const turn = finishedTurn(kind);
      const ledger = new TurnSendLedger(config.session.dataDir);
      ledger.enableHandoffFence({ larkAppId: app, sessionId: turn.ds.session.sessionId, turnId: turn.output.turnId }, true);
      ledger.close();
      const first = withOutput(turn, older);
      if (fate === 'lost') {
        await crash(first, 'during the request', () => deliverByHandoff(first));
        turn.ds.worker!.killed = true;
      } else {
        await deliver(first);
        fixture.post.mockClear();
      }
      const next = withOutput(finishedTurn(kind), newer);
      await deliverByHandoff(next);
      await elapse(2 * MINUTE);
      expect(sentTexts()).toEqual(fate === 'lost' ? [expect.stringContaining('the older answer')] : []);
      expect(fixture.ownerDm).not.toHaveBeenCalled();
      expect(storedOutput(next)).toMatchObject({ state: 'settled', receipt: { messageId: 'om_answer' } });
    });

  it.each(NATIVE)('%s: a replayed copy of a lost answer is not reported a second time', async kind => {
    const turn = finishedTurn(kind);
    await crash(turn, 'during the request');
    vi.setSystemTime(Date.now() + 61 * MINUTE);
    const copy = withOutput(finishedTurn(kind), { lastUuid: 'replayed-copy' });
    await deliver(copy);
    await recover(copy);
    expect(fixture.ownerDm).toHaveBeenCalledOnce();
    vi.setSystemTime(Date.now() + 61 * MINUTE);
    await elapse(40_000);
    expect(storedOutput(copy)?.state).toBe('settled');
    expect(fixture.ownerDm).toHaveBeenCalledOnce();
    expect(fixture.post).not.toHaveBeenCalled();
  });

  it.each(NATIVE)('%s: the stalled request and its repeat may both be answered', async kind => {
    const turn = finishedTurn(kind);
    const answer: Array<(value: unknown) => void> = [];
    fixture.post.mockImplementation(() => new Promise(resolve => { answer.push(resolve); }));
    let alive = true;
    const stalled = deliverDirect(turn.ds, turn.output, 'stalled', outputDeliveryJournal(config.session.dataDir, app), turn.sink, () => alive);
    await vi.waitFor(async () => { await vi.advanceTimersByTimeAsync(10); expect(answer).toHaveLength(1); });
    // A frozen process: its lease runs out, its request timer has not fired.
    alive = false;
    vi.setSystemTime(Date.now() + 65_000);
    for (const entry of readdirSync(config.session.dataDir, { recursive: true }) as string[]) {
      if (entry.endsWith('.lock')) rmSync(join(config.session.dataDir, entry), { recursive: true, force: true });
    }
    setupWorkerHandlers(turn.ds, turn.ds.worker as any, undefined, 1);
    for (let step = 0; step < 80 && answer.length < 2; step++) {
      await vi.advanceTimersByTimeAsync(100);
      for (let io = 0; io < 40; io++) await fsp.access(config.session.dataDir);
    }
    expect(answer).toHaveLength(2);
    answer[0](accepted);
    await elapse(1_000);
    answer[1](accepted);
    await drive(stalled);
    await elapse(40_000);
    expect(requests()[1]).toEqual(requests()[0]);
    expect(fixture.post).toHaveBeenCalledTimes(2);
    expect(fixture.ownerDm).not.toHaveBeenCalled();
    expect(storedOutput(turn)).toMatchObject({ state: 'settled', receipt: { status: 'delivered', messageId: 'om_answer' } });
  });

  it.each(NATIVE)('%s: an empty reply recovered from the CLI record is delivered', async kind => {
    const turn = finishedTurn(kind);
    (getBot(app).config as any).imEmptyReplyRecovery = true;
    turn.output.lastUuid = 'im-recovery:om_question';
    Object.assign(turn.sink, { answerRequired: true, recoverEmptyReply: true });
    (turn.ds as any).lastCliInputTurnId = 'om_question';
    await deliverByHandoff(turn);
    expect(fixture.post).toHaveBeenCalledOnce();
    expect(storedOutput(turn)).toMatchObject({ state: 'settled', receipt: { messageId: 'om_answer' } });
  });
});

describe('a reply that finally fails reaches the owner', () => {
  it.each(NATIVE)('%s: stops after a bounded number of requests and messages the owner', async kind => {
    const turn = finishedTurn(kind);
    fixture.post.mockResolvedValue({ status: 503, json: null });
    expect((await deliver(turn)).messageId).toBeUndefined();
    expect(fixture.post).toHaveBeenCalledTimes(3);
    expect(new Set(requests().map(request => JSON.stringify(request))).size).toBe(1);
    expect(fixture.ownerDm).toHaveBeenCalledOnce();
    expect(fixture.ownerDm.mock.calls[0].slice(0, 2)).toEqual([app, owner.openId]);
    setupWorkerHandlers(turn.ds, turn.ds.worker as any, undefined, 1);
    await elapse(40_000);
    expect(fixture.post).toHaveBeenCalledTimes(3);
    expect(fixture.ownerDm).toHaveBeenCalledOnce();
  });

  it('keeps trying to tell the owner while the same outage blocks the notice', async () => {
    const turn = finishedTurn('native group');
    fixture.post.mockRejectedValue(new Error('offline'));
    fixture.ownerDm.mockRejectedValueOnce(new Error('offline'));
    await deliver(turn);
    expect(fixture.ownerDm).toHaveBeenCalledOnce();
    setupWorkerHandlers(turn.ds, turn.ds.worker as any, undefined, 1);
    await elapse(40_000);
    expect(fixture.ownerDm).toHaveBeenCalledTimes(2);
    const uuids = fixture.ownerDm.mock.calls.map(call => call[4]);
    expect(uuids[0]).toBeTruthy();
    expect(uuids[1]).toBe(uuids[0]);
    expect(storedOutput(turn)?.state).toBe('settled');
  });

  it('does not take a rate limit on the notice for a refusal', async () => {
    const turn = finishedTurn('native group');
    fixture.post.mockResolvedValue({ status: 503, json: null });
    fixture.ownerDm.mockRejectedValueOnce(Object.assign(new Error('limited'), { code: 99991400 }));
    await deliver(turn);
    await recover(turn);
    expect(fixture.ownerDm).toHaveBeenCalledTimes(2);
    expect(storedOutput(turn)?.state).toBe('settled');
  });

  it('tells the owner which question went unanswered', async () => {
    const turn = finishedTurn('native group');
    turn.policy.ownerDmCard = { chatType: 'group', questionSummary: 'when does the release ship' };
    fixture.post.mockResolvedValue({ status: 503, json: null });
    await deliver(turn);
    expect(fixture.ownerDm.mock.calls[0][2]).toContain('when does the release ship');
  });

  it('gives up telling an owner Feishu does not let the Bot message', async () => {
    const turn = finishedTurn('native group');
    fixture.post.mockResolvedValue({ status: 503, json: null });
    fixture.ownerDm.mockRejectedValue(Object.assign(new Error('refused'), { code: 230013 }));
    await deliver(turn);
    setupWorkerHandlers(turn.ds, turn.ds.worker as any, undefined, 1);
    await elapse(40_000);
    expect(fixture.ownerDm).toHaveBeenCalledOnce();
    expect(storedOutput(turn)?.state).toBe('settled');
  });

  it('leaves the message out when the live card in the owner DM already turns failed', async () => {
    const turn = finishedTurn('native group');
    withLiveCard(turn);
    fixture.post.mockResolvedValue({ status: 503, json: null });
    await deliver(turn);
    await recover(turn);
    expect(fixture.patchCard).toHaveBeenCalledOnce();
    expect(fixture.patchCard.mock.calls[0][1]).toBe('om_live_card');
    expect(fixture.ownerDm).not.toHaveBeenCalled();
    expect(storedOutput(turn)?.state).toBe('settled');
  });

  it.each(NATIVE)('%s: an outage that outlasts the live card\'s updates still ends in one notice', async kind => {
    const turn = finishedTurn(kind);
    withLiveCard(turn);
    const end = Date.now() + MINUTE;
    const told = vi.fn();
    const tell = async () => { if (Date.now() < end) throw offline(); told(); return 'om_told'; };
    fixture.post.mockRejectedValue(offline());
    fixture.patchCard.mockImplementation(tell);
    fixture.ownerDm.mockImplementation(tell);
    await deliver(turn);
    const updates = fixture.patchCard.mock.calls.length;
    expect(updates).toBeGreaterThan(1);
    expect(told).not.toHaveBeenCalled();
    await recover(turn, 3 * MINUTE);
    expect(told).toHaveBeenCalledOnce();
    // The card had its chance; recovery does not wait for it round after round.
    expect(fixture.patchCard).toHaveBeenCalledTimes(updates);
    expect(storedOutput(turn)?.state).toBe('settled');
  });

  it('messages the owner when the live card is gone', async () => {
    const turn = finishedTurn('native group');
    withLiveCard(turn);
    fixture.post.mockResolvedValue({ status: 503, json: null });
    fixture.patchCard.mockRejectedValue(new MessageWithdrawnError('om_live_card'));
    await deliver(turn);
    await recover(turn);
    expect(fixture.ownerDm).toHaveBeenCalledOnce();
  });

  it('tells whoever waits for a replaced card update about the one that replaced it', async () => {
    const turn = finishedTurn('native group');
    withLiveCard(turn);
    fixture.patchCard.mockRejectedValueOnce(offline());
    const outcomes = [showOutcomeOnCard(turn.ds, 'om_question', 'failed', 'lark_send_http_503'),
      showOutcomeOnCard(turn.ds, 'om_question', 'delivered')];
    await expect(drive(Promise.all(outcomes))).resolves.toEqual([true, true]);
  });

  it('does not wait for a card whose session closed', async () => {
    const turn = finishedTurn('native group');
    withLiveCard(turn);
    fixture.patchCard.mockRejectedValue(offline());
    const shown = showOutcomeOnCard(turn.ds, 'om_question', 'failed', 'lark_send_http_503');
    await elapse(1_000);
    turn.ds.session.status = 'closed';
    await expect(drive(shown)).resolves.toBe(false);
  });

  it.each([
    ['a person who is no longer the configured owner', { targets: [{ openId: 'ou_next_owner', unionId: 'on_next_owner' }] }],
    ['anyone once another Bot is the AI twin', { targetBotAppId: 'cli_next_twin' }],
  ])('never messages %s', async (_name, edit) => {
    const turn = finishedTurn('native group');
    fixture.settings = { ...fixture.settings, ...edit };
    await deliver(turn);
    expect(fixture.post).not.toHaveBeenCalled();
    expect(fixture.ownerDm).not.toHaveBeenCalled();
    expect(turn.ds.agentAttention?.kind).toBe('blocked');
  });

  it('re-checks the owner right before the message leaves', async () => {
    const turn = finishedTurn('native group');
    fixture.post.mockResolvedValue({ status: 503, json: null });
    const sent = vi.fn();
    fixture.ownerDm.mockImplementation(async (...args: any[]) => {
      fixture.settings = { ...fixture.settings, targets: [{ openId: 'ou_next_owner', unionId: 'on_next_owner' }] };
      args[6].beforeWrite();
      sent();
    });
    await deliver(turn);
    expect(fixture.ownerDm).toHaveBeenCalledOnce();
    expect(sent).not.toHaveBeenCalled();
  });
});

describe('a failure notice in a group the Bot itself is in', () => {
  /** Inbound over a plugin, so the group has the Bot as an ordinary member. */
  const bridgedGroup = (): Turn => {
    const turn = finishedTurn('native group');
    delete turn.policy.personalBridge!.source!.nativeGroup;
    delete turn.ds.session.nativeGroupSubstitute;
    fixture.settings = { ...fixture.settings, inboundTransport: 'plugin' };
    return turn;
  };
  const groups: Array<[string, () => Turn]> = [['a bridged group', bridgedGroup], ['a Bot WS group', () => finishedTurn('Bot WS group')]];
  const runs: Array<[string, (turn: Turn) => Promise<unknown>]> = [
    ['while sending', deliver],
    ['while sending a handed-off answer', deliverByHandoff],
    ...RECOVERIES.map(([path, run]) => [`recovered by ${path}`, async (turn: Turn) => {
      leaveUnsettled(turn, MINUTE, 'lark_send_http_503');
      await run(turn);
    }] as [string, (turn: Turn) => Promise<unknown>]),
  ];
  const cases = groups.flatMap(([group, make]) => runs.map(([when, run]) => [group, when, make, run] as const));

  it.each(cases)('%s, %s: goes to the owner when the Bot is not open to the asker', async (_group, _when, make, run) => {
    const turn = make();
    fixture.post.mockResolvedValue({ status: 503, json: null });
    await run(turn);
    expect(turn.botReply).not.toHaveBeenCalled();
    expect(fixture.ownerDm).toHaveBeenCalledOnce();
    expect(storedOutput(turn)?.state).toBe('settled');
  });

  it.each(cases)('%s, %s: answers an asker the Bot is open to', async (_group, _when, make, run) => {
    const turn = make();
    allowGuest();
    fixture.post.mockResolvedValue({ status: 503, json: null });
    await run(turn);
    expect(turn.botReply).toHaveBeenCalledOnce();
    expect(fixture.ownerDm).not.toHaveBeenCalled();
    expect(storedOutput(turn)?.state).toBe('settled');
  });

  it('does not bring an expired answer up in the group again', async () => {
    const turn = bridgedGroup();
    allowGuest();
    leaveUnsettled(turn, 5 * 60 * MINUTE);
    await recover(turn);
    expect(turn.botReply).not.toHaveBeenCalled();
    expect(fixture.ownerDm).toHaveBeenCalledOnce();
  });
});

describe('a local write that fails once', () => {
  const writes = { body: 'freezeTransport', claim: 'beginPersonalDelivery', receipt: 'confirmPersonalDelivery' } as const;
  it.each([
    ...NATIVE.map(kind => [kind, 'body', 1] as const),
    ...(['native group', 'native DM'] as const).flatMap(kind => [[kind, 'claim', 1], [kind, 'receipt', 2]] as const),
  ])('%s: losing the %s still ends in one delivered answer', async (kind, write, posts) => {
    const turn = finishedTurn(kind);
    const original = OutputDeliveryJournal.prototype[writes[write]] as (...args: any[]) => any;
    let failed = false;
    vi.spyOn(OutputDeliveryJournal.prototype, writes[write] as 'freezeTransport').mockImplementation(function (this: OutputDeliveryJournal, ...args: any[]) {
      if (!failed && (write !== 'body' || args.some(arg => arg === 'substitute-owner-request'))) {
        failed = true;
        throw new Error('database is locked');
      }
      return original.apply(this, args);
    } as any);
    await expect(deliver(turn)).resolves.toMatchObject({ messageId: 'om_answer' });
    expect(failed).toBe(true);
    expect(requests()).toHaveLength(posts);
    expect(new Set(requests().map(request => JSON.stringify(request))).size).toBe(1);
    expect(fixture.ownerDm).not.toHaveBeenCalled();
  });

  it('a request that no longer matches the recorded one is not tried again', async () => {
    const turn = finishedTurn('native group');
    const claim = vi.spyOn(OutputDeliveryJournal.prototype, 'beginPersonalDelivery')
      .mockImplementation(() => { throw new Error('output_effect_unknown'); });
    await deliver(turn);
    expect(claim).toHaveBeenCalledOnce();
    expect(fixture.post).not.toHaveBeenCalled();
  });
});

describe('an asker blocked while the answer is on its way', () => {
  const block = () => { (getBot(app) as any).resolvedBlockedUsers = [guest]; };
  const paths = [['directly', deliver], ['by handoff', deliverByHandoff]] as const;
  it.each(ALL.flatMap(kind => paths.map(([path, run]) => [kind, path, run] as const)))(
    '%s, sent %s: no further request leaves, and nobody is told it failed', async (kind, _path, run) => {
      const turn = finishedTurn(kind);
      fixture.post.mockImplementationOnce(async () => { block(); return { status: 503, json: null }; });
      await run(turn);
      await recover(turn);
      expect(fixture.post).toHaveBeenCalledOnce();
      expect(fixture.ownerDm).not.toHaveBeenCalled();
      expect(turn.botReply).not.toHaveBeenCalled();
      expect(['settled', 'rejected']).toContain(storedOutput(turn)?.state);
    });

  it.each(ALL)('%s: an answer finished after the block is not sent at all', async kind => {
    const turn = finishedTurn(kind);
    if (kind !== 'Bot WS group') withLiveCard(turn);
    block();
    await deliver(turn);
    expect(fixture.post).not.toHaveBeenCalled();
    expect(fixture.ownerDm).not.toHaveBeenCalled();
    // The progress card in the owner DM must not keep saying the answer is pending.
    expect(fixture.patchCard).toHaveBeenCalledTimes(kind === 'Bot WS group' ? 0 : 1);
    expect(['settled', 'rejected']).toContain(storedOutput(turn)?.state);
  });
});

describe('settings edited while the answer is being produced', () => {
  it.each([
    ['native group', { replyMode: 'thread' }],
    ['native DM', { dmReplyMode: 'thread' }],
    ['native DM', { dmReplyMode: 'plain' }],
    ['native DM private Bot', { dmReplyMode: 'thread' }],
  ] as Array<[Kind, object]>)('%s: %o keeps the reply form this turn started with', async (kind, edit) => {
    const turn = finishedTurn(kind);
    fixture.settings = { ...fixture.settings, ...edit };
    await expect(deliver(turn)).resolves.toMatchObject({ owned: true, messageId: 'om_answer' });
    expect(requests()).toHaveLength(1);
    expect(requests()[0].url.endsWith('/messages/om_question/reply')).toBe(true);
    expect(requests()[0].body.reply_in_thread).toBe(false);
  });

  const revocations: Array<[string, Kind, () => void]> = [
    ['the group switch', 'native group', () => { fixture.settings = { ...fixture.settings, enableGroup: false }; }],
    ['the DM switch', 'native DM', () => { fixture.settings = { ...fixture.settings, enableDm: false }; }],
    ['the DM switch', 'native DM private Bot', () => { fixture.settings = { ...fixture.settings, enableDm: false }; }],
    ['the whole feature', 'native group', () => { fixture.settings = { ...fixture.settings, enabled: false }; }],
    ['the owner', 'native DM', () => { fixture.settings = { ...fixture.settings, targets: [{ openId: 'ou_next_owner', unionId: 'on_next_owner' }] }; }],
  ];
  it.each(revocations)('changing %s between two attempts stops the resend (%s)', async (_name, kind, revoke) => {
    const turn = finishedTurn(kind);
    fixture.post.mockImplementationOnce(async () => { revoke(); return { status: 503, json: null }; });
    expect((await deliver(turn)).messageId).toBeUndefined();
    expect(fixture.post).toHaveBeenCalledOnce();
  });

  it('a withdrawn owner authorization between two attempts stops the resend', async () => {
    const turn = finishedTurn('native group');
    fixture.post.mockImplementationOnce(async () => {
      fixture.grant.mockResolvedValue({ ok: false, reason: 'not_authorized' });
      return { status: 503, json: null };
    });
    expect((await deliver(turn)).messageId).toBeUndefined();
    expect(fixture.post).toHaveBeenCalledOnce();
  });
});

describe('one question, two delivery paths', () => {
  it.each(['native group', 'native DM'] as Kind[])('%s: a replacement output waits for the request already in flight', async kind => {
    const first = finishedTurn(kind);
    const second: Turn = { ...first, output: { ...first.output, lastUuid: 'replayed-answer' } };
    let release!: (value: unknown) => void;
    fixture.post.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
    const both = Promise.all([
      deliverDirect(first.ds, first.output, 'first', outputDeliveryJournal(config.session.dataDir, app), first.sink, () => true),
      deliverDirect({ ...second.ds, session: { ...second.ds.session, sessionId: 'sess_second' } } as any,
        { ...second.output, sessionId: 'sess_second' }, 'second', outputDeliveryJournal(config.session.dataDir, app), second.sink, () => true),
    ]);
    await vi.waitFor(async () => { await vi.advanceTimersByTimeAsync(10); expect(fixture.post).toHaveBeenCalledOnce(); });
    // Just short of the sender's own timeout: still a live request.
    await vi.advanceTimersByTimeAsync(8_000);
    release(accepted);
    await expect(drive(both)).resolves.toEqual([
      { owned: true, messageId: 'om_answer' }, { owned: true, messageId: 'om_answer' },
    ]);
    expect(fixture.post).toHaveBeenCalledOnce();
  });

  it('two sessions that both fail to answer it share one notice', async () => {
    fixture.post.mockResolvedValue({ status: 503, json: null });
    const first = finishedTurn('native group');
    await deliver(first);
    await deliver(finishedTurn('native group', 'sess_second', 'second-answer'));
    // Feishu drops a repeated uuid.
    expect(new Set(fixture.ownerDm.mock.calls.map(call => call[4])).size).toBe(1);
  });

  it.each(['native group', 'native DM'] as Kind[])('%s: outwaiting the other session\'s repeat is not a failure', async kind => {
    const first = finishedTurn(kind);
    const second = finishedTurn(kind, 'sess_second', 'second-answer');
    Object.assign(second.ds, { scope: 'thread' });
    Object.assign(second.ds.session, { scope: 'thread', rootMessageId: 'om_second_root' });
    setActiveSessionsRegistry(new Map([first, second].map(turn => [activeSessionKey(turn.ds), turn.ds])));
    const answerIn = (ms: number, value: unknown) => () => new Promise(resolve => { setTimeout(() => resolve(value), ms); });
    fixture.post.mockImplementationOnce(answerIn(9_000, { status: 503, json: null })).mockImplementationOnce(answerIn(9_500, accepted));
    await Promise.all([deliver(first), deliver(second)]);
    await recover(second);
    expect(fixture.post).toHaveBeenCalledTimes(2);
    expect(fixture.ownerDm).not.toHaveBeenCalled();
    for (const turn of [first, second]) {
      expect(storedOutput(turn)).toMatchObject({ state: 'settled', receipt: { status: 'delivered', messageId: 'om_answer' } });
    }
  });
});
