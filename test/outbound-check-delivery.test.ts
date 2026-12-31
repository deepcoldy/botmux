// Drives the real delivery functions and real hook commands; only Lark is faked.
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';

const replyToDocCommentMock = vi.fn(async () => {});
const uploadFileMock = vi.fn(async () => 'file_key');
const sendOwnerMock = vi.hoisted(() => vi.fn());
const botConfig = vi.hoisted(() => ({ current: {} as Record<string, unknown> }));

vi.mock('../src/core/substitute-owner-reply.js', async importOriginal => ({
  ...await importOriginal<typeof import('../src/core/substitute-owner-reply.js')>(),
  sendSubstituteOwnerFinal: sendOwnerMock,
}));
vi.mock('../src/im/lark/client.js', () => ({
  getMessageDetail: vi.fn(async () => ({ items: [] })),
  updateMessage: vi.fn(async () => {}),
  uploadFile: (...args: any[]) => (uploadFileMock as any)(...args),
  uploadImage: vi.fn(async () => 'img_key'),
  addReaction: vi.fn(async () => 'reaction_id'),
  removeReaction: vi.fn(async () => {}),
  sendUserMessage: vi.fn(async () => {}),
  deleteMessage: vi.fn(async () => {}),
  getChatInfo: vi.fn(),
  resolveAllowedUsersWithMap: vi.fn(async () => ({ resolved: [], map: new Map(), entryStatus: new Map() })),
  MessageWithdrawnError: class MessageWithdrawnError extends Error {},
  MessageUpdateExpiredError: class MessageUpdateExpiredError extends Error {},
}));
vi.mock('../src/im/lark/doc-comment.js', () => ({
  replyToDocComment: (...args: any[]) => (replyToDocCommentMock as any)(...args),
  chunkCommentText: (content: string) => [content],
  unsubscribeDocFile: vi.fn(async () => {}),
  addCommentReactionChecked: vi.fn(async () => ({ ok: true, identity: 'tenant' as const })),
  removeCommentReaction: vi.fn(async () => {}),
}));
vi.mock('../src/bot-registry.js', () => ({
  normalizeCostDisplay: () => 'off',
  resolveCostDisplay: () => 'off',
  DEFAULT_COST_DISPLAY: 'off',
  getBot: vi.fn(() => ({
    config: { larkAppId: 'cli_test', larkAppSecret: 'secret', cliId: 'claude-code', replyCardMode: 'legacy', ...botConfig.current },
    resolvedAllowedUsers: [], botOpenId: 'ou_bot', botName: 'TestBot',
  })),
  getAllBots: vi.fn(() => []),
  getBotClient: vi.fn(),
  getBotBrand: vi.fn(() => undefined),
  resolveBrandLabel: vi.fn(() => undefined),
  getOwnerOpenId: vi.fn(() => undefined),
  resolveUsageDisplay: vi.fn(() => 'footer'),
  normalizeUsageDisplay: vi.fn(() => 'footer'),
  resolveShowUsageQuota: vi.fn(() => true),
  resolveReplyDelivery: vi.fn(() => 'transcript'),
}));
vi.mock('../src/config.js', async () => {
  const { mkdtempSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join: joinPath } = await import('node:path');
  return {
    config: {
      web: { externalHost: 'localhost' },
      dashboard: { externalHost: 'localhost', port: 7891 },
      session: { dataDir: mkdtempSync(joinPath(tmpdir(), 'outbound-check-')) },
      daemon: { backendType: 'tmux', cliId: 'claude-code' },
    },
  };
});
vi.mock('../src/core/cost-calculator.js', () => ({
  getSessionTokenUsage: vi.fn(() => null),
  getSessionUsageWithContext: vi.fn(() => ({ snapshot: { context: null, tokens: null, turnTokens: null } })),
  getSessionUsageSnapshot: vi.fn(() => ({ context: null, tokens: null })),
}));
vi.mock('../src/services/session-store.js', () => ({
  getSession: vi.fn(() => undefined),
  registerSessionBridgeSendMarkerCleanupFence: vi.fn(),
  cleanupSessionBridgeSendMarkers: vi.fn(),
  cleanupSessionBridgeSendMarkersNow: vi.fn(),
  closeSession: vi.fn(),
  updateSession: vi.fn(),
  createSession: vi.fn(),
  updateSessionPid: vi.fn(),
}));
vi.mock('../src/services/session-lifecycle-hooks.js', () => ({
  emitSessionLifecycleHook: vi.fn(() => true),
  emitSessionStateTransitionHook: vi.fn(() => true),
  setSessionLifecycleShutdown: vi.fn(),
}));
vi.mock('@larksuiteoapi/node-sdk', () => ({
  Client: class {},
  WSClient: class { start() {} },
  EventDispatcher: class { register() {} },
  LoggerLevel: { info: 2 },
}));

import { config } from '../src/config.js';
import { onFinalOutputDeliverySettled } from '../src/core/final-output-delivery-drain.js';
import { checkOutboundText } from '../src/core/outbound-check.js';
import { turnFinalText } from '../src/core/turn-outcome.js';
import type { DaemonSession } from '../src/core/types.js';
import { setVisitorPolicyResolver } from '../src/core/guest-guard/visitor-policy-switch.js';
import {
  initWorkerPool,
  __testOnly_deliverDirectFinalOutputWithJournal as deliverDirect,
  __testOnly_deliverFinalOutput as deliverFinalOutput,
  __testOnly_setupWorkerHandlers as setupWorkerHandlers,
} from '../src/core/worker-pool.js';
import { t } from '../src/i18n/index.js';
import { OutputDeliveryJournal, outputDeliveryJournal } from '../src/services/output-delivery-journal.js';
import { FinalOutputHandoffStore, type StoredFinalOutput } from '../src/services/final-output-handoff-store.js';
import { finalOutputSnapshot } from '../src/services/final-output-handoff.js';
import type { HookConfig } from '../src/services/hook-runner.js';
import { __testOnly_closeSkillFeedbackStores } from '../src/services/skill-feedback-store.js';
import { outputSnapshot } from '../src/services/universal-output-handoff.js';
import type { WorkerToDaemon } from '../src/types.js';
import { logger } from '../src/utils/logger.js';

const dataDir = config.session.dataDir;
const hookDir = `${dataDir}-hook`;
const callsFile = join(hookDir, 'calls.jsonl');
const SECRET = 'token hunter2-original-body';
const NOTICE = t('worker.outbound_check_blocked', undefined, 'zh');
type FinalOutput = Extract<WorkerToDaemon, { type: 'final_output' }>;

/** `answer` is JavaScript run with `body` (the payload) and `n` (how many times this hook ran before). */
function gate(answer: string, extra: Partial<HookConfig> = {}): void {
  const script = join(hookDir, 'gate.cjs');
  writeFileSync(script, `
    const fs = require('node:fs');
    const calls = ${JSON.stringify(callsFile)};
    const n = fs.existsSync(calls) ? fs.readFileSync(calls, 'utf8').trim().split('\\n').length : 0;
    const raw = fs.readFileSync(0, 'utf8');
    fs.appendFileSync(calls, raw + '\\n');
    const body = JSON.parse(raw);
    const reply = value => console.log(JSON.stringify(value));
    ${answer}
  `);
  writeFileSync(join(dataDir, 'hooks.json'), JSON.stringify([
    { event: 'outbound.submit', mode: 'sync', command: `${process.execPath} ${script}`, ...extra },
  ]));
}
const hookCalls = (): any[] => existsSync(callsFile)
  ? readFileSync(callsFile, 'utf8').trim().split('\n').map(line => JSON.parse(line)) : [];

let turn = 0;
function makeDs(overrides: Record<string, unknown> = {}, session: Record<string, unknown> = {}): DaemonSession {
  const worker = Object.assign(new EventEmitter(), {
    killed: false, send: vi.fn(), kill: vi.fn(), pid: 42424, stdout: new EventEmitter(), stderr: new EventEmitter(),
  });
  return {
    session: {
      sessionId: 'sid-outbound', rootMessageId: 'om_root', chatId: 'oc_chat', title: 'fixture', status: 'active',
      createdAt: Date.now(), updatedAt: Date.now(), pid: null, chatType: 'group', scope: 'thread', cliId: 'claude-code', ...session,
    },
    larkAppId: 'cli_test', chatId: 'oc_chat', chatType: 'group', scope: 'thread', workingDir: '/tmp/work', worker,
    spawnedAt: Date.now(), lastMessageAt: Date.now(), hasHistory: false, ...overrides,
  } as unknown as DaemonSession;
}
const finalMsg = (overrides: Partial<FinalOutput> = {}): FinalOutput => {
  const id = `om_turn_${++turn}`;
  return { type: 'final_output', sessionId: 'sid-outbound', turnId: id, lastUuid: `lu-${id}`, content: SECRET, ...overrides };
};
function pool(sessionReply = vi.fn(async () => 'om_sent')) {
  initWorkerPool({ sessionReply, getSessionWorkingDir: () => '/tmp', getActiveCount: () => 1, closeSession: vi.fn() });
  return sessionReply as ReturnType<typeof vi.fn>;
}
const deliver = (ds: DaemonSession, msg: FinalOutput) => new Promise<{ owned: boolean; messageId?: string }>(resolve => {
  deliverFinalOutput(ds, msg, 't', 0, (owned, messageId) => resolve({ owned, messageId }));
});
const deliverV1 = (
  ds: DaemonSession,
  msg: FinalOutput,
  store: FinalOutputHandoffStore,
  record: StoredFinalOutput,
  owned: () => boolean,
  beforeEffect: () => void,
) => new Promise<{ owned: boolean; messageId?: string }>(resolve => {
  deliverFinalOutput(ds, msg, 't', 0, (owned, messageId) => resolve({ owned, messageId }), owned,
    record.target, undefined, undefined, { omitImages: false }, {
      record, store, suppressed: false,
      control: { owns: () => owned() && store.owns(record.intentId, record.claim!), beforeEffect },
    });
});
const sentBodies = (reply: ReturnType<typeof vi.fn>): string[] => reply.mock.calls.map(call => String(call[1]));

describe('outbound.submit gate on automatically forwarded text', () => {
  beforeEach(() => {
    botConfig.current = {};
    replyToDocCommentMock.mockClear();
    sendOwnerMock.mockReset();
    uploadFileMock.mockClear();
    for (const dir of [dataDir, hookDir]) {
      rmSync(dir, { recursive: true, force: true });
      mkdirSync(dir, { recursive: true });
    }
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await __testOnly_closeSkillFeedbackStores();
  });
  afterAll(() => {
    for (const dir of [dataDir, hookDir]) rmSync(dir, { recursive: true, force: true });
  });

  it('does nothing without a matching hook', async () => {
    gate(`reply({ decision: 'deny' });`, { filter: { larkAppId: 'cli_other' } });
    const ds = makeDs();
    expect(checkOutboundText(ds, 'om_x', 'final', SECRET)).toBeUndefined();
    const reply = pool();
    expect(await deliver(ds, finalMsg())).toEqual({ owned: true, messageId: 'om_sent' });
    expect(sentBodies(reply)[0]).toContain(SECRET);
    expect(hookCalls()).toEqual([]);
  });

  it('sends allowed text unchanged and tells the hook where it is going', async () => {
    gate(`reply({ decision: 'allow' });`);
    const reply = pool();
    const msg = finalMsg({ content: `${'x'.repeat(2_000)} ${SECRET}` });
    expect(await deliver(makeDs(), msg)).toEqual({ owned: true, messageId: 'om_sent' });
    expect(sentBodies(reply)[0]).toContain(SECRET);
    expect(hookCalls()).toEqual([expect.objectContaining({
      event: 'outbound.submit', outputKind: 'final', content: msg.content,
      sessionId: 'sid-outbound', larkAppId: 'cli_test', chatId: 'oc_chat', turnId: msg.turnId,
    })]);
  });

  it('sends the replacement instead of the original', async () => {
    gate(`reply({ decision: 'allow', content: body.content.replace('hunter2-original-body', '[masked]') });`);
    const reply = pool();
    const ds = makeDs();
    const msg = finalMsg();
    expect(await deliver(ds, msg)).toEqual({ owned: true, messageId: 'om_sent' });
    expect(reply).toHaveBeenCalledTimes(1);
    expect(sentBodies(reply)[0]).toContain('token [masked]');
    expect(sentBodies(reply)[0]).not.toContain('hunter2');
    expect(ds.lastBridgeEmittedUuid).toBe(`sid-outbound:${msg.lastUuid}`);
  });

  it('posts a bare notice for denied text and settles the turn as delivered', async () => {
    gate(`reply({ decision: 'deny', reason: 'rule-17' });`);
    const reply = pool();
    const lines: string[] = [];
    for (const level of ['info', 'warn', 'error', 'debug'] as const) {
      vi.spyOn(logger, level).mockImplementation((line: unknown) => { lines.push(String(line)); });
    }
    const ds = makeDs();
    const msg = finalMsg();
    expect(await deliver(ds, msg)).toEqual({ owned: true, messageId: 'om_sent' });
    expect(reply).toHaveBeenCalledTimes(1);
    expect(sentBodies(reply)[0]).toContain(NOTICE);
    expect(sentBodies(reply)[0]).not.toMatch(/hunter2|rule-17/);
    expect(ds.lastBridgeEmittedUuid).toBe(`sid-outbound:${msg.lastUuid}`);
    expect(lines.filter(line => line.includes('rule-17'))).toHaveLength(1);
    expect(lines.join('\n')).not.toContain('hunter2');
  });

  it.each([
    ['timeout', `setTimeout(() => {}, 10_000);`, { timeoutMs: 300 }],
    ['no output', ``, {}],
    ['text that is not a verdict', `console.log('looks fine');`, {}],
    ['a crash', `console.error(body.content); process.exit(1);`, {}],
    ['an empty replacement', `reply({ decision: 'allow', content: ' ' });`, {}],
    ['a replacement of the wrong type', `reply({ decision: 'allow', content: 1 });`, {}],
  ])('follows onError when the hook gives %s', async (_label, answer, extra) => {
    const lines: string[] = [];
    vi.spyOn(logger, 'warn').mockImplementation((line: unknown) => { lines.push(String(line)); });
    gate(answer, extra);
    const reply = pool();
    expect((await deliver(makeDs(), finalMsg())).owned).toBe(true);
    expect(sentBodies(reply).at(-1)).toContain(SECRET);
    gate(answer, { ...extra, onError: 'deny' });
    expect((await deliver(makeDs(), finalMsg())).owned).toBe(true);
    expect(sentBodies(reply).at(-1)).toContain(NOTICE);
    expect(sentBodies(reply).at(-1)).not.toContain('hunter2');
    expect(lines.filter(line => line.includes('outbound.submit'))).toHaveLength(2);
    expect(lines.join('\n')).not.toContain('hunter2');
  });

  it('keeps the first verdict across delivery retries', async () => {
    gate(`reply(n === 0 ? { decision: 'deny' } : { decision: 'allow' });`);
    const reply = pool(vi.fn().mockRejectedValueOnce(new Error('network')).mockResolvedValue('om_retry') as any);
    expect(await deliver(makeDs(), finalMsg())).toEqual({ owned: true, messageId: 'om_retry' });
    expect(reply).toHaveBeenCalledTimes(2);
    for (const body of sentBodies(reply)) {
      expect(body).toContain(NOTICE);
      expect(body).not.toContain('hunter2');
    }
    expect(hookCalls()).toHaveLength(1);
  }, 20_000);

  it('still withholds a denied text when the hook config disappears before the retry', async () => {
    gate(`reply({ decision: 'deny' });`);
    const reply = pool(vi.fn(async () => 'om_retry').mockImplementationOnce(async () => {
      writeFileSync(join(dataDir, 'hooks.json'), '{ broken');
      throw new Error('network');
    }) as any);
    expect((await deliver(makeDs(), finalMsg())).owned).toBe(true);
    expect(reply).toHaveBeenCalledTimes(2);
    expect(sentBodies(reply).join('\n')).not.toContain('hunter2');
  }, 20_000);

  it('keeps and records a saved denial when the hook config breaks before the resend', async () => {
    gate(`reply({ decision: 'deny' });`);
    const msg = finalMsg();
    const sink = { kind: 'im' as const, chatId: 'oc_chat', chatType: 'group' as const,
      context: { target: { mode: 'thread' as const, rootMessageId: 'om_root' } } } as any;
    const first = new OutputDeliveryJournal(dataDir, 'cli_test');
    let alive = true;
    pool(vi.fn(async () => { alive = false; throw Object.assign(new Error('refused'), { code: 'ECONNREFUSED' }); }) as any);
    await deliverDirect(makeDs(), msg, 't', first, sink, () => alive);
    first.close();
    expect(hookCalls()).toHaveLength(1);
    writeFileSync(join(dataDir, 'hooks.json'), '{ broken');

    const now = Date.now.bind(Date);
    vi.spyOn(Date, 'now').mockImplementation(() => now() + 60_000);
    const second = new OutputDeliveryJournal(dataDir, 'cli_test');
    const reply = pool();
    const ds = makeDs();
    expect((await deliverDirect(ds, msg, 't', second, sink, () => true)).owned).toBe(true);
    second.close();
    expect(sentBodies(reply)).toEqual([expect.stringContaining(NOTICE)]);
    expect(turnFinalText(ds, msg.turnId, dataDir)).toBe(NOTICE);
  }, 20_000);

  it('keeps the first verdict after a daemon restart', async () => {
    gate(`reply(n === 0 ? { decision: 'deny' } : { decision: 'allow' });`);
    const msg = finalMsg();
    const sink = { kind: 'im' as const, chatId: 'oc_chat', chatType: 'group' as const,
      context: { target: { mode: 'thread' as const, rootMessageId: 'om_root' } } } as any;
    const first = new OutputDeliveryJournal(dataDir, 'cli_test');
    let alive = true;
    pool(vi.fn(async () => { alive = false; throw Object.assign(new Error('ack lost'), { code: 'ETIMEDOUT' }); }) as any);
    expect((await deliverDirect(makeDs(), msg, 't', first, sink, () => alive)).owned).toBe(false);
    first.close();

    const now = Date.now.bind(Date);
    vi.spyOn(Date, 'now').mockImplementation(() => now() + 60_000); // past the journal's retry delay
    const second = new OutputDeliveryJournal(dataDir, 'cli_test');
    const reply = pool();
    try {
      expect((await deliverDirect(makeDs(), msg, 't', second, sink, () => true)).owned).toBe(true);
    } finally { second.close(); }
    expect(sentBodies(reply)[0]).toContain(NOTICE);
    expect(hookCalls()).toHaveLength(1);
  }, 20_000);

  it('does not let a transport frozen before hook configuration override a later denial', async () => {
    const msg = finalMsg();
    const sink = { kind: 'im' as const, chatId: 'oc_chat', chatType: 'group' as const,
      context: { target: { mode: 'thread' as const, rootMessageId: 'om_root' } } } as any;
    const outputId = outputSnapshot('cli_test', msg as any).id;
    const first = new OutputDeliveryJournal(dataDir, 'cli_test');
    let alive = true;
    pool(vi.fn(async () => { alive = false; throw Object.assign(new Error('refused'), { code: 'ECONNREFUSED' }); }) as any);
    await deliverDirect(makeDs(), msg, 't', first, sink, () => alive);
    expect(first.readTransport(outputId, 'outbound-check')).toBeUndefined();
    first.close();

    gate(`reply({ decision: 'deny' });`);
    const now = Date.now.bind(Date);
    vi.spyOn(Date, 'now').mockImplementation(() => now() + 60_000);
    const second = new OutputDeliveryJournal(dataDir, 'cli_test');
    const reply = pool();
    const ds = makeDs();
    try {
      expect((await deliverDirect(ds, msg, 't', second, sink, () => true)).owned).toBe(true);
      expect(second.readTransport(outputId, 'outbound-check')?.content).toBe(NOTICE);
    } finally { second.close(); }
    expect(sentBodies(reply)).toEqual([expect.stringContaining(NOTICE)]);
    expect(sentBodies(reply).join('\n')).not.toContain(SECRET);
    expect(turnFinalText(ds, msg.turnId, dataDir)).toBe(NOTICE);
  }, 20_000);

  it('does not persist an async-only observation as an allow verdict', async () => {
    gate(`reply({ decision: 'deny' });`, { mode: 'async' });
    const msg = finalMsg();
    const sink = { kind: 'im' as const, chatId: 'oc_chat', chatType: 'group' as const,
      context: { target: { mode: 'thread' as const, rootMessageId: 'om_root' } } } as any;
    const outputId = outputSnapshot('cli_test', msg as any).id;
    const first = new OutputDeliveryJournal(dataDir, 'cli_test');
    let alive = true;
    pool(vi.fn(async () => { alive = false; throw Object.assign(new Error('refused'), { code: 'ECONNREFUSED' }); }) as any);
    await deliverDirect(makeDs(), msg, 't', first, sink, () => alive);
    await vi.waitFor(() => expect(hookCalls()).toHaveLength(1), { timeout: 5_000 });
    const savedAfterObserver = first.readTransport(outputId, 'outbound-check');
    first.close();

    gate(`reply({ decision: 'deny' });`, { mode: 'sync' });
    const now = Date.now.bind(Date);
    vi.spyOn(Date, 'now').mockImplementation(() => now() + 60_000);
    const second = new OutputDeliveryJournal(dataDir, 'cli_test');
    const reply = pool();
    try {
      expect((await deliverDirect(makeDs(), msg, 't', second, sink, () => true)).owned).toBe(true);
    } finally { second.close(); }
    expect(savedAfterObserver).toBeUndefined();
    expect(hookCalls()).toHaveLength(2);
    expect(sentBodies(reply)).toEqual([expect.stringContaining(NOTICE)]);
    expect(sentBodies(reply).join('\n')).not.toContain(SECRET);
  }, 20_000);

  it('does not cache an async-only observation for an in-memory retry', async () => {
    gate(`reply({ decision: 'deny' });`, { mode: 'async' });
    const reply = pool(vi.fn()
      .mockImplementationOnce(async () => {
        gate(`reply({ decision: 'deny' });`, { mode: 'sync' });
        throw new Error('network');
      })
      .mockResolvedValue('om_retry') as any);
    expect((await deliver(makeDs(), finalMsg())).owned).toBe(true);
    expect(hookCalls()).toHaveLength(2);
    expect(sentBodies(reply).at(-1)).toContain(NOTICE);
    expect(sentBodies(reply).at(-1)).not.toContain(SECRET);
  }, 20_000);

  it('rebuilds an unchecked adaptive bubble when a retry adds a denial', async () => {
    botConfig.current = { adaptiveReplies: true };
    const reply = pool(vi.fn()
      .mockImplementationOnce(async () => {
        gate(`reply({ decision: 'deny' });`);
        throw new Error('network');
      })
      .mockResolvedValue('om_retry') as any);
    expect((await deliver(makeDs(), finalMsg())).owned).toBe(true);
    expect(sentBodies(reply)[0]).toContain(SECRET);
    expect(sentBodies(reply)[1]).toContain(NOTICE);
    expect(sentBodies(reply)[1]).not.toContain(SECRET);
    expect(hookCalls()).toHaveLength(1);
  }, 20_000);

  it('does not reuse a reply file frozen before a later long replacement', async () => {
    botConfig.current = { cliId: 'minimax' };
    const msg = finalMsg({ content: `${SECRET}\n${'x'.repeat(31_000)}` });
    const sink = { kind: 'im' as const, chatId: 'oc_chat', chatType: 'group' as const,
      context: { target: { mode: 'thread' as const, rootMessageId: 'om_root' } } } as any;
    uploadFileMock.mockImplementationOnce(async () => 'file_original');
    const first = new OutputDeliveryJournal(dataDir, 'cli_test');
    let alive = true;
    pool(vi.fn(async () => { alive = false; throw Object.assign(new Error('refused'), { code: 'ECONNREFUSED' }); }) as any);
    await deliverDirect(makeDs({}, { cliId: 'minimax' }), msg, 't', first, sink, () => alive);
    first.close();

    gate(`reply({ decision: 'allow', content: 'CLEAN_REPLACEMENT\\n' + 'y'.repeat(31_000) });`);
    uploadFileMock.mockImplementationOnce(async () => 'file_clean');
    const now = Date.now.bind(Date);
    vi.spyOn(Date, 'now').mockImplementation(() => now() + 60_000);
    const second = new OutputDeliveryJournal(dataDir, 'cli_test');
    const reply = pool();
    try {
      expect((await deliverDirect(makeDs({}, { cliId: 'minimax' }), msg, 't', second, sink, () => true)).owned).toBe(true);
    } finally { second.close(); }
    expect(uploadFileMock).toHaveBeenCalledTimes(2);
    expect(String(uploadFileMock.mock.calls[1][1].bytes)).toContain('CLEAN_REPLACEMENT');
    expect(String(uploadFileMock.mock.calls[1][1].bytes)).not.toContain(SECRET);
    expect(sentBodies(reply)).toEqual([expect.stringContaining('file_clean')]);
    expect(sentBodies(reply).join('\n')).not.toContain('file_original');
  }, 20_000);

  it('keeps a denied V1 handoff verdict when the process stops before rendering', async () => {
    gate(`reply(n === 0 ? { decision: 'deny' } : { decision: 'allow' });`);
    const msg = finalMsg();
    const snapshot = finalOutputSnapshot('cli_test', {
      sessionId: msg.sessionId, turnId: msg.turnId, lastUuid: msg.lastUuid, content: msg.content,
    });
    const target = { mode: 'thread' as const, rootMessageId: 'om_root' };
    const first = new FinalOutputHandoffStore(dataDir, 'cli_test');
    const accepted = first.accept(snapshot, target, 'ou_actor');
    const claimed = first.claim(accepted.intentId)!;
    let owned = true;
    const render = vi.spyOn(first, 'freezeTransport').mockImplementation(() => {
      owned = false;
      throw new Error('process stopped before rendering');
    });
    pool();
    const firstDone = deliverV1(makeDs(), msg, first, claimed, () => owned, () => {});
    await vi.waitFor(() => expect(render).toHaveBeenCalledTimes(1), { timeout: 5_000 });
    await new Promise(resolve => setTimeout(resolve, 50));
    expect(first.read(snapshot.intentId)?.state).toBe('prepared');
    expect(first.read(snapshot.intentId)?.transport).toBeUndefined();
    first.close();

    const second = new FinalOutputHandoffStore(dataDir, 'cli_test');
    const prior = second.read(snapshot.intentId)!;
    const recovered = second.claim(prior.intentId, (prior.leaseUntil ?? 0) + 1, 60_000)!;
    const reply = pool();
    try {
      const outcome = await deliverV1(makeDs(), msg, second, recovered, () => true,
        () => second.attempting(recovered.intentId, recovered.claim!));
      expect(outcome).toEqual({ owned: true, messageId: 'om_sent' });
      expect(hookCalls()).toHaveLength(1);
      expect(sentBodies(reply)).toEqual([expect.stringContaining(NOTICE)]);
      expect(sentBodies(reply).join('\n')).not.toContain(SECRET);
    } finally {
      second.close();
      expect(await firstDone).toEqual({ owned: false, messageId: undefined });
    }
  }, 20_000);

  it('replaces a pre-effect unchecked V1 transport when a later retry adds a denial', async () => {
    const msg = finalMsg();
    const snapshot = finalOutputSnapshot('cli_test', {
      sessionId: msg.sessionId, turnId: msg.turnId, lastUuid: msg.lastUuid, content: msg.content,
    });
    const target = { mode: 'thread' as const, rootMessageId: 'om_root' };
    const first = new FinalOutputHandoffStore(dataDir, 'cli_test');
    const accepted = first.accept(snapshot, target, 'ou_actor');
    const claimed = first.claim(accepted.intentId)!;
    let owned = true;
    const firstReply = pool();
    const firstDone = deliverV1(makeDs(), msg, first, claimed, () => owned, () => {
      owned = false;
      throw new Error('process stopped before provider effect');
    });
    await vi.waitFor(() => expect(first.read(snapshot.intentId)?.transport).toBeDefined(), { timeout: 5_000 });
    await new Promise(resolve => setTimeout(resolve, 50));
    expect(firstReply).not.toHaveBeenCalled();
    first.close();

    gate(`reply({ decision: 'deny' });`);
    const second = new FinalOutputHandoffStore(dataDir, 'cli_test');
    const prior = second.read(snapshot.intentId)!;
    const recovered = second.claim(prior.intentId, (prior.leaseUntil ?? 0) + 1, 60_000)!;
    const reply = pool();
    try {
      const outcome = await deliverV1(makeDs(), msg, second, recovered, () => true,
        () => second.attempting(recovered.intentId, recovered.claim!));
      expect(outcome).toEqual({ owned: true, messageId: 'om_sent' });
      expect(hookCalls()).toHaveLength(1);
      expect(sentBodies(reply)).toEqual([expect.stringContaining(NOTICE)]);
      expect(sentBodies(reply).join('\n')).not.toContain(SECRET);
    } finally {
      second.close();
      expect(await firstDone).toEqual({ owned: false, messageId: undefined });
    }
  }, 20_000);

  it('does not reuse an unchecked V1 plain-text fallback after a saved denial', async () => {
    const msg = finalMsg();
    const snapshot = finalOutputSnapshot('cli_test', {
      sessionId: msg.sessionId, turnId: msg.turnId, lastUuid: msg.lastUuid, content: msg.content,
    });
    const target = { mode: 'thread' as const, rootMessageId: 'om_root' };
    const first = new FinalOutputHandoffStore(dataDir, 'cli_test');
    const accepted = first.accept(snapshot, target, 'ou_actor');
    const claimed = first.claim(accepted.intentId)!;
    first.freezeTransport(snapshot.intentId, claimed.claim!, {
      content: SECRET, msgType: 'text', providerUuid: 'uuid-unchecked-text',
    });
    first.close();

    gate(`reply({ decision: 'deny' });`);
    const second = new FinalOutputHandoffStore(dataDir, 'cli_test');
    const prior = second.read(snapshot.intentId)!;
    const recovered = second.claim(prior.intentId, (prior.leaseUntil ?? 0) + 1, 60_000)!;
    const reply = pool();
    try {
      expect(await deliverV1(makeDs(), msg, second, recovered, () => true,
        () => second.attempting(recovered.intentId, recovered.claim!))).toEqual({ owned: true, messageId: 'om_sent' });
      expect(sentBodies(reply)).toEqual([expect.stringContaining(NOTICE)]);
      expect(sentBodies(reply).join('\n')).not.toContain(SECRET);
      expect(second.read(snapshot.intentId)?.transport?.outboundChecked).toBe(true);
    } finally { second.close(); }
  }, 20_000);

  it.each(['card', 'document comment'])('does not post a %s when the session closes while the hook is running', async kind => {
    gate(`setTimeout(() => reply({ decision: 'allow' }), 500);`);
    const reply = pool();
    const msg = finalMsg();
    const ds = makeDs(kind === 'card' ? {} : {
      docCommentTurns: new Map([[msg.turnId, { fileToken: 'doc_token', fileType: 'docx', commentId: 'c1' }]]),
    });
    const done = deliver(ds, msg);
    await vi.waitFor(() => expect(hookCalls()).toHaveLength(1), { timeout: 5_000 });
    ds.session.status = 'closed';
    await done;
    expect(reply).not.toHaveBeenCalled();
    expect(replyToDocCommentMock).not.toHaveBeenCalled();
  }, 20_000);

  it('covers answers posted as document comments', async () => {
    gate(`reply({ decision: 'allow', content: 'clean answer' });`);
    pool();
    const msg = finalMsg();
    const ds = makeDs({ docCommentTurns: new Map([[msg.turnId, { fileToken: 'doc_token', fileType: 'docx', commentId: 'c1' }]]) });
    expect((await deliver(ds, msg)).owned).toBe(true);
    expect((replyToDocCommentMock.mock.calls as any[])[0][3]).toBe('clean answer');
  });

  it('never posts the notice under a person\'s name', async () => {
    gate(`reply({ decision: 'deny' });`);
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    const reply = pool();
    const msg = finalMsg();
    const ds = makeDs({ scope: 'chat' }, { scope: 'chat', replyTargets: { [msg.turnId]: {
      rootMessageId: 'om_root', substitute: true, substituteOwnerDelivery: true, updatedAt: new Date().toISOString(),
    } } });
    expect((await deliver(ds, msg)).owned).toBe(false);
    expect(sendOwnerMock).not.toHaveBeenCalled();
    expect(sentBodies(reply)).toEqual([expect.stringContaining('outbound_check_blocked')]);
    expect(warn.mock.calls.filter(([line]) => String(line).includes('retrying'))).toEqual([]);
  });

  const adopted = { adoptedFrom: { tmuxTarget: '0:1.0', originalCliPid: 1, sessionId: 'x', cliId: 'claude-code', cwd: '/tmp' } };

  it.each([
    ['the session closed', (ds: DaemonSession) => { ds.session.status = 'closed'; }],
    ['another worker took over', (ds: DaemonSession) => { ds.worker = Object.assign(new EventEmitter(), { killed: false, send: vi.fn() }) as any; }],
    ['the session moved to another chat', (ds: DaemonSession) => { ds.chatId = 'oc_other'; }],
    ['the session moved to another topic', (ds: DaemonSession) => { ds.session.rootMessageId = 'om_other_root'; }],
  ])('does not post a follow-up when %s while the hook is running', async (_label, change) => {
    gate(`setTimeout(() => reply({ decision: 'allow' }), 300);`);
    botConfig.current = { followUpReply: true };
    const reply = pool();
    const ds = makeDs(adopted);
    const worker = ds.worker as any;
    setupWorkerHandlers(ds, worker);
    const settled = new Promise<void>(resolve => { const off = onFinalOutputDeliverySettled(() => { off(); resolve(); }); });
    worker.emit('message', { type: 'absorbed_reply', turnId: 'om_moved', answer: SECRET, replyUuid: 'r1', source: 'text' });
    await vi.waitFor(() => expect(hookCalls()).toHaveLength(1), { timeout: 5_000 });
    change(ds);
    await settled;
    await new Promise(resolve => setTimeout(resolve, 50));
    expect(reply).not.toHaveBeenCalled();
    expect(worker.send).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'absorbed_reply_delivered' }));
  });

  it('keeps a graceful shutdown waiting from the check through the post of a follow-up', async () => {
    gate(`reply({ decision: 'allow' });`);
    botConfig.current = { followUpReply: true };
    pool();
    const ds = makeDs(adopted);
    const worker = ds.worker as any;
    setupWorkerHandlers(ds, worker);
    const stillPending: number[] = [];
    const off = onFinalOutputDeliverySettled(target => { stillPending.push(target.finalOutputDeliveriesInFlight?.size ?? 0); });
    try {
      worker.emit('message', { type: 'absorbed_reply', turnId: 'om_drain', answer: SECRET, replyUuid: 'r1', source: 'text' });
      await vi.waitFor(() => expect(stillPending).toHaveLength(2), { timeout: 5_000 });
      expect(stillPending).toEqual([1, 0]);
    } finally { off(); worker.removeAllListeners(); }
  });

  it('does not ask about a follow-up that is never posted because the owner answers in person', async () => {
    gate(`reply({ decision: 'allow' });`);
    botConfig.current = { followUpReply: true };
    const reply = pool();
    const ds = makeDs(adopted, { replyTargets: { om_owner: { rootMessageId: 'om_root', substitute: true, substituteOwnerDelivery: true,
      substituteOwnerPolicy: { personal: true, personalOwner: { openId: 'ou_owner' } }, updatedAt: new Date().toISOString() } } });
    const worker = ds.worker as any;
    setupWorkerHandlers(ds, worker);
    worker.emit('message', { type: 'absorbed_reply', turnId: 'om_owner', answer: SECRET, replyUuid: 'r1', source: 'text' });
    await new Promise(resolve => setTimeout(resolve, 500));
    expect(hookCalls()).toEqual([]);
    expect(reply).not.toHaveBeenCalled();
  });

  it('records what was posted, not the original, when a follow-up is the turn\'s answer', async () => {
    gate(`reply({ decision: 'deny' });`);
    botConfig.current = { followUpReply: true };
    pool();
    const ds = makeDs(adopted);
    const worker = ds.worker as any;
    setupWorkerHandlers(ds, worker);
    worker.emit('message', { type: 'absorbed_reply', turnId: 'om_answer', answer: SECRET, replyUuid: 'r1', source: 'text', turnReply: true });
    await vi.waitFor(() => expect(worker.send).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'absorbed_reply_delivered' })), { timeout: 5_000 });
    expect(turnFinalText(ds, 'om_answer', dataDir)).toBe(NOTICE);
  });

  it('records what was posted, not the original, for a durably delivered final', async () => {
    gate(`reply({ decision: 'deny' });`);
    const reply = pool();
    const ds = makeDs({ initConfig: { finalOutputHandoff: { version: 2, token: 'tok', frozenImOnly: true } } });
    const worker = ds.worker as any;
    const msg = finalMsg();
    outputDeliveryJournal(dataDir, 'cli_test').rememberSink('sid-outbound', msg.turnId, { kind: 'im', chatId: 'oc_chat', chatType: 'group',
      answerRequired: true, context: { target: { mode: 'thread', rootMessageId: 'om_root' } } } as any);
    const snapshot = outputSnapshot('cli_test', msg as any);
    setupWorkerHandlers(ds, worker);
    worker.emit('message', { ...msg, handoff: { version: 2, token: 'tok', id: snapshot.id, fingerprint: snapshot.fingerprint } });
    await vi.waitFor(() => expect(worker.send).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'final_output_settled' })), { timeout: 8_000 });
    expect(sentBodies(reply)).toEqual([expect.stringContaining(NOTICE)]);
    expect(turnFinalText(ds, msg.turnId, dataDir)).toBe(NOTICE);
  }, 20_000);

  it.each([
    ['the original text', `reply({ decision: 'allow' });`],
    ['the replacement', `reply({ decision: 'allow', content: 'now ' + body.content });`],
  ])('masks credentials in %s before it is saved or recorded for a Bot with a visitor policy', async (_label, answer) => {
    onTestFinished(setVisitorPolicyResolver(() => true));
    gate(answer);
    const reply = pool();
    const ds = makeDs({ initConfig: { finalOutputHandoff: { version: 2, token: 'tok', frozenImOnly: true } } });
    const worker = ds.worker as any;
    const key = 'abcdEFGH1234567890abcdEFGH12345';
    const msg = finalMsg({ content: `use Bearer ${key}` });
    const journal = outputDeliveryJournal(dataDir, 'cli_test');
    journal.rememberSink('sid-outbound', msg.turnId, { kind: 'im', chatId: 'oc_chat', chatType: 'group',
      answerRequired: true, context: { target: { mode: 'thread', rootMessageId: 'om_root' } } } as any);
    const snapshot = outputSnapshot('cli_test', msg as any);
    setupWorkerHandlers(ds, worker);
    worker.emit('message', { ...msg, handoff: { version: 2, token: 'tok', id: snapshot.id, fingerprint: snapshot.fingerprint } });
    await vi.waitFor(() => expect(worker.send).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'final_output_settled' })), { timeout: 8_000 });
    const saved = journal.readTransport(snapshot.id, 'outbound-check')?.content;
    expect(saved).toContain('use Bearer');
    for (const text of [saved, turnFinalText(ds, msg.turnId, dataDir), ...sentBodies(reply)]) expect(text).not.toContain(key);
    expect(turnFinalText(ds, msg.turnId, dataDir)).toBe(saved);
  }, 20_000);

  it.each(['sync', 'async'] as const)('never hands meeting output to a %s hook', async mode => {
    gate(`reply({ decision: 'deny' });`, { mode });
    const ds = makeDs({ scope: 'chat' }, { scope: 'chat', vcMeetingReceiver: { meetingId: 'm1', listenerAppId: 'cli_test' } });
    expect(checkOutboundText(ds, 'om_meeting', 'final', SECRET)).toBeUndefined();
  });

  it('covers follow-up replies posted while the turn is still running', async () => {
    gate(`setTimeout(() => reply({ decision: 'deny' }), 300);`);
    botConfig.current = { followUpReply: true };
    const reply = pool();
    const ds = makeDs(adopted);
    const worker = ds.worker as any;
    setupWorkerHandlers(ds, worker);
    try {
      worker.emit('message', { type: 'absorbed_reply', turnId: 'om_follow', answer: SECRET, replyUuid: 'r1', source: 'text' });
      await vi.waitFor(() => expect(hookCalls()).toHaveLength(1), { timeout: 5_000 });
      expect(ds.finalOutputDeliveriesInFlight?.size).toBe(1); // a graceful shutdown waits for it
      await vi.waitFor(() => expect(worker.send).toHaveBeenCalledWith(
        expect.objectContaining({ type: 'absorbed_reply_delivered', replyUuid: 'r1' })), { timeout: 5_000 });
      expect(sentBodies(reply)).toEqual([expect.stringContaining(NOTICE)]);
      expect(sentBodies(reply)[0]).not.toContain('hunter2');
      expect(hookCalls()[0]).toMatchObject({ outputKind: 'follow_up', turnId: 'om_follow' });
    } finally { worker.removeAllListeners(); }
  });

  it('drops an older progress whose check finishes after a newer progress', async () => {
    gate(`setTimeout(() => reply({ decision: 'allow' }), body.content === 'OLD_PROGRESS' ? 300 : 0);`);
    botConfig.current = { followUpReply: true };
    const reply = pool();
    const ds = makeDs(adopted);
    const worker = ds.worker as any;
    setupWorkerHandlers(ds, worker);
    try {
      worker.emit('message', { type: 'absorbed_reply', turnId: 'om_order', answer: 'OLD_PROGRESS', replyUuid: 'old', source: 'text', progress: true });
      worker.emit('message', { type: 'absorbed_reply', turnId: 'om_order', answer: 'NEW_PROGRESS', replyUuid: 'new', source: 'text', progress: true });
      await vi.waitFor(() => expect(reply).toHaveBeenCalledTimes(1), { timeout: 5_000 });
      await new Promise(resolve => setTimeout(resolve, 500));
      expect(sentBodies(reply)).toEqual([expect.stringContaining('NEW_PROGRESS')]);
      expect(sentBodies(reply).join('\n')).not.toContain('OLD_PROGRESS');
    } finally { worker.removeAllListeners(); }
  });

  it('honours followUpReply being disabled while a progress check is running', async () => {
    gate(`setTimeout(() => reply({ decision: 'allow' }), 300);`);
    botConfig.current = { followUpReply: true };
    const reply = pool();
    const ds = makeDs(adopted);
    const worker = ds.worker as any;
    setupWorkerHandlers(ds, worker);
    try {
      worker.emit('message', { type: 'absorbed_reply', turnId: 'om_policy', answer: 'POLICY_TEXT', replyUuid: 'p1', source: 'text', progress: true });
      await vi.waitFor(() => expect(hookCalls()).toHaveLength(1), { timeout: 5_000 });
      botConfig.current = { followUpReply: false };
      await new Promise(resolve => setTimeout(resolve, 500));
      expect(reply).not.toHaveBeenCalled();
    } finally { worker.removeAllListeners(); }
  });

  it('rebuilds an unchecked Antigravity background final when a retry adds a denial', async () => {
    botConfig.current = { cliId: 'antigravity', followUpReply: true, replyDelivery: 'send' };
    const reply = pool(vi.fn()
      .mockImplementationOnce(async () => {
        gate(`reply({ decision: 'deny' });`);
        throw new Error('network');
      })
      .mockResolvedValue('om_retry') as any);
    const msg = finalMsg({ antigravityBackgroundReplyUuid: 'bg-cache' });
    expect((await deliver(makeDs({}, { cliId: 'antigravity' }), msg)).owned).toBe(true);
    expect(sentBodies(reply)[0]).toContain(SECRET);
    expect(sentBodies(reply)[1]).toContain(NOTICE);
    expect(sentBodies(reply)[1]).not.toContain(SECRET);
    expect(hookCalls()).toHaveLength(1);
  }, 20_000);

  it('supersedes an older background preview whose check finishes after a newer one', async () => {
    gate(`setTimeout(() => reply({ decision: 'allow' }), body.content === 'OLD_BACKGROUND' ? 400 : 0);`);
    botConfig.current = { cliId: 'antigravity', followUpReply: true, replyDelivery: 'send' };
    const reply = pool();
    const ds = makeDs({}, { cliId: 'antigravity' });
    const worker = ds.worker as any;
    setupWorkerHandlers(ds, worker);
    try {
      worker.emit('message', { type: 'absorbed_reply', turnId: 'om_bg_order', answer: 'OLD_BACKGROUND', replyUuid: 'old', source: 'text', progress: true, backgroundProgress: true });
      worker.emit('message', { type: 'absorbed_reply', turnId: 'om_bg_order', answer: 'NEW_BACKGROUND', replyUuid: 'new', source: 'text', progress: true, backgroundProgress: true });
      await vi.waitFor(() => expect(reply).toHaveBeenCalledTimes(1), { timeout: 5_000 });
      await new Promise(resolve => setTimeout(resolve, 600));
      expect(sentBodies(reply)).toEqual([expect.stringContaining('NEW_BACKGROUND')]);
      expect(sentBodies(reply).join('\n')).not.toContain('OLD_BACKGROUND');
      expect(worker.send).toHaveBeenCalledWith(expect.objectContaining({ type: 'absorbed_reply_skipped', replyUuid: 'old' }));
    } finally { worker.removeAllListeners(); }
  }, 20_000);

  it('supersedes a gated background preview when a newer one arrives after hooks are removed', async () => {
    gate(`setTimeout(() => reply({ decision: 'allow' }), 400);`);
    botConfig.current = { cliId: 'antigravity', followUpReply: true, replyDelivery: 'send' };
    const reply = pool();
    const ds = makeDs({}, { cliId: 'antigravity' });
    const worker = ds.worker as any;
    setupWorkerHandlers(ds, worker);
    try {
      worker.emit('message', { type: 'absorbed_reply', turnId: 'om_bg_unhook', answer: 'OLD_BACKGROUND', replyUuid: 'old', source: 'text', progress: true, backgroundProgress: true });
      await vi.waitFor(() => expect(hookCalls()).toHaveLength(1), { timeout: 5_000 });
      writeFileSync(join(dataDir, 'hooks.json'), '[]');
      worker.emit('message', { type: 'absorbed_reply', turnId: 'om_bg_unhook', answer: 'NEW_BACKGROUND', replyUuid: 'new', source: 'text', progress: true, backgroundProgress: true });
      await vi.waitFor(() => expect(reply).toHaveBeenCalledTimes(1), { timeout: 5_000 });
      await new Promise(resolve => setTimeout(resolve, 600));
      expect(sentBodies(reply)).toEqual([expect.stringContaining('NEW_BACKGROUND')]);
      expect(sentBodies(reply).join('\n')).not.toContain('OLD_BACKGROUND');
      expect(worker.send).toHaveBeenCalledWith(expect.objectContaining({ type: 'absorbed_reply_skipped', replyUuid: 'old' }));
    } finally { worker.removeAllListeners(); }
  }, 20_000);

  it('does not retry an old background preview after a newer one posted during provider backoff', async () => {
    gate(`reply({ decision: 'allow' });`);
    botConfig.current = { cliId: 'antigravity', followUpReply: true, replyDelivery: 'send' };
    const reply = pool(vi.fn()
      .mockImplementationOnce(async () => { throw new Error('network'); })
      .mockImplementation(async () => 'om_sent') as any);
    const ds = makeDs({}, { cliId: 'antigravity' });
    const worker = ds.worker as any;
    setupWorkerHandlers(ds, worker);
    try {
      worker.emit('message', { type: 'absorbed_reply', turnId: 'om_bg_backoff', answer: 'OLD_BACKGROUND', replyUuid: 'old', source: 'text', progress: true, backgroundProgress: true });
      await vi.waitFor(() => expect(reply).toHaveBeenCalledTimes(1), { timeout: 5_000 });
      worker.emit('message', { type: 'absorbed_reply', turnId: 'om_bg_backoff', answer: 'NEW_BACKGROUND', replyUuid: 'new', source: 'text', progress: true, backgroundProgress: true });
      await vi.waitFor(() => expect(reply).toHaveBeenCalledTimes(2), { timeout: 5_000 });
      await new Promise(resolve => setTimeout(resolve, 5_500));
      const bodies = sentBodies(reply);
      expect(bodies).toHaveLength(2);
      expect(bodies[0]).toContain('OLD_BACKGROUND');
      expect(bodies[1]).toContain('NEW_BACKGROUND');
      expect(worker.send).toHaveBeenCalledWith(expect.objectContaining({ type: 'absorbed_reply_skipped', replyUuid: 'old' }));
    } finally { worker.removeAllListeners(); }
  }, 20_000);

  it('honours followUpReply being disabled while a background preview check is running', async () => {
    gate(`setTimeout(() => reply({ decision: 'allow' }), 300);`);
    botConfig.current = { cliId: 'antigravity', followUpReply: true, replyDelivery: 'send' };
    const reply = pool();
    const ds = makeDs({}, { cliId: 'antigravity' });
    const worker = ds.worker as any;
    setupWorkerHandlers(ds, worker);
    try {
      worker.emit('message', { type: 'absorbed_reply', turnId: 'om_bg_policy', answer: 'BG_POLICY_PROBE', replyUuid: 'bg-policy', source: 'text', progress: true, backgroundProgress: true });
      await vi.waitFor(() => expect(hookCalls()).toHaveLength(1), { timeout: 5_000 });
      botConfig.current = { cliId: 'antigravity', followUpReply: false, replyDelivery: 'send' };
      await new Promise(resolve => setTimeout(resolve, 500));
      expect(reply).not.toHaveBeenCalled();
      expect(worker.send).toHaveBeenCalledWith(expect.objectContaining({ type: 'absorbed_reply_skipped', replyUuid: 'bg-policy' }));
    } finally { worker.removeAllListeners(); }
  }, 20_000);

  it.each(['preview', 'final'] as const)('covers an Antigravity background answer sent as a %s', async stage => {
    gate(`reply({ decision: 'allow', content: 'clean answer' });`);
    botConfig.current = { cliId: 'antigravity', followUpReply: true };
    const reply = pool();
    const ds = makeDs({}, { cliId: 'antigravity' });
    if (stage === 'final') {
      expect((await deliver(ds, finalMsg({ antigravityBackgroundReplyUuid: 'bg-1' }))).owned).toBe(true);
    } else {
      const worker = ds.worker as any;
      setupWorkerHandlers(ds, worker);
      worker.emit('message', { type: 'absorbed_reply', turnId: 'om_bg', answer: `${'x'.repeat(30_000)} ${SECRET}`, replyUuid: 'bg-1', source: 'text',
        progress: true, backgroundProgress: true, antigravityPreservedFinal: true });
      await vi.waitFor(() => expect(worker.send).toHaveBeenCalledWith(
        expect.objectContaining({ type: 'absorbed_reply_delivered' })), { timeout: 5_000 });
      worker.removeAllListeners();
    }
    expect(uploadFileMock).not.toHaveBeenCalled(); // a long original would also go out as an attachment
    expect(sentBodies(reply)).toEqual([expect.stringContaining('clean answer')]);
    expect(sentBodies(reply)[0]).not.toContain('hunter2');
  });
});
