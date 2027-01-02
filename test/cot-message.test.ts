/**
 * Native CoT message (im.v1 message_cot) — unit tests.
 *
 * Covers the daemon-side bridge: create-on-first-update with AG-UI prologue,
 * cumulative segment list → one reasoning message (node) per segment,
 * latest-wins pumping, RUN_FINISHED terminal batch on finalize, per-turn
 * disable on API failure (handleCotThinkingUpdate returns false; thinking is
 * simply not displayed), and the explicit completion fallback when the
 * terminal batch fails.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { loadWorkerFunction } from './helpers/worker-function-harness.js';

const request = vi.fn();
vi.mock('../src/bot-registry.js', () => ({
  getBot: vi.fn(() => ({ config: { cotEnabled: true } })),
  getBotClient: vi.fn(() => ({ request })),
}));

import { mkdtempSync, existsSync, readdirSync, rmSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  handleCotThinkingUpdate, finalizeCotMessage, cotMessageFinishStatus, abortCotMessage, sweepOrphanCotMessages,
  settleCotMessageForShutdown, prepareCotMessageBeforeReply, deferCodexAppDetails, codexAppDetailsButton,
  openCodexAppDetails, handleCotThinkingSuperseded, setCotAppendRetryDelaysForTest,
} from '../src/im/lark/cot-message.js';
import { getBot } from '../src/bot-registry.js';
import { armSilentScheduledTurn } from '../src/core/silent-schedule-turns.js';
import { t, localeForBot } from '../src/i18n/index.js';
import { writeRoleReplyPrivately } from '../src/core/role-resolver.js';

// Orphan markers land under config.session.dataDir — point it at a tmp dir so
// tests never touch the packaged data directory.
const dataDir = mkdtempSync(join(tmpdir(), 'cot-test-'));
process.env.SESSION_DATA_DIR = dataDir;
const orphanDir = join(dataDir, 'cot-orphans');

const flush = async (): Promise<void> => {
  for (let i = 0; i < 10; i++) await Promise.resolve();
};

/** Default: a thread-scope (topic) session — scope undefined ≠ 'chat', with
 *  the topic root as rootMessageId, matching real topic sessions. */
const makeDs = (over: any = {}): any => ({
  larkAppId: 'app1',
  chatId: 'oc_chat1',
  ...over,
  session: { sessionId: 's1', rootMessageId: 'om_root1', ...(over.session ?? {}) },
});

const think = (text: string): any => ({ kind: 'thinking', text });
const say = (text: string): any => ({ kind: 'text', text });
/** Same source as the renderer, so the assertion is locale-independent. */
const placeholder = (): string => t('cot.thinking_placeholder', undefined, localeForBot('app1'));
const upd = (entries: any[], turnId = 'om_turn1'): any => ({ type: 'thinking_update', entries, turnId });

/** All PUT event batches flattened to { type, content, timestamp } records. */
function pushedEvents(): Array<{ type: string; content: any; timestamp: number }> {
  return request.mock.calls
    .filter(([req]) => req.method === 'PUT')
    .flatMap(([req]) => req.data.events.map((e: any) => ({
      type: e.event_type,
      content: JSON.parse(e.content),
      timestamp: e.timestamp,
    })));
}

beforeEach(() => {
  request.mockReset().mockImplementation(async (req: any) => {
    if (req.method === 'POST' && req.url === '/open-apis/im/v1/message_cot') {
      return { code: 0, data: { cot_id: 'cot1', message_id: 'om_cot_msg1' } };
    }
    return { code: 0, data: {} };
  });
  vi.mocked(getBot).mockClear().mockReturnValue({ config: { cotEnabled: true } } as any);
  rmSync(orphanDir, { recursive: true, force: true });
  rmSync(join(dataDir, 'roles'), { recursive: true, force: true });
});

import { setHideLocalAddressesResolver } from '../src/im/lark/local-address-switch.js';

describe('native personal-substitute CoT boundary', () => {
  it.each([
    { scene: 'native P2P', chatType: 'p2p', session: { substitutePersonalBridge: true } },
    { scene: 'native group', chatType: 'group', session: { nativeGroupSubstitute: true } },
  ])('never issues Bot CreateCOT for $scene, even when forced', async ({ chatType, session }) => {
    const ds = makeDs({ chatType, cotForced: true, session });
    expect(handleCotThinkingUpdate(ds, upd([think('private native progress')]))).toBe(false);
    await flush();
    expect(request).not.toHaveBeenCalled();
  });
});

describe('Codex App execution details on demand', () => {
  const main = () => makeDs({ workerGeneration: 1, streamCardId: 'om_card', streamCardNonce: 'nonce',
    currentTurnId: 'om_turn1', session: { status: 'active', cliId: 'codex-app' } });
  const tool = { kind: 'tool_call', id: 'tool', name: 'shell', args: '{"command":"bun test"}' };
  const result = { kind: 'tool_result', id: 'tool', result: 'verified' };
  const creates = () => request.mock.calls.filter(([r]) => r.method === 'POST' && r.url === '/open-apis/im/v1/message_cot').length;

  beforeEach(() => {
    vi.mocked(getBot).mockReturnValue({ config: { cotEnabled: false } } as any);
  });

  it.each([true, undefined])('automatically streams visible details once without a button (enabled=%s)', async enabled => {
    vi.mocked(getBot).mockReturnValue({ config: { cotEnabled: enabled } } as any);
    const ds = main();
    expect(deferCodexAppDetails(ds, upd([tool], 'om_prior'))).toBe('deferred');
    for (const msg of [upd([tool]), upd([tool, result])]) {
      expect(deferCodexAppDetails(ds, msg)).toBe('native');
      handleCotThinkingUpdate(ds, msg);
      expect(codexAppDetailsButton(ds)).toBeUndefined();
    }
    finalizeCotMessage(ds, 'om_turn1', 'completed');
    await flush();
    await flush();
    expect(creates()).toBe(1);
    expect(pushedEvents().filter(e => e.type === 'TOOL_CALL_RESULT')).toHaveLength(1);
  });

  it('keeps hidden turns and excluded chats silent with automatic details', async () => {
    for (const excluded of [true, false]) {
      vi.mocked(getBot).mockReturnValue({ config: { cotEnabled: true, noCotChats: excluded ? ['oc_chat1'] : [] } } as any);
      const ds = main();
      if (!excluded) ds.session.hiddenThinkingTurns = ['om_turn1'];
      const msg = upd([tool]);
      if (deferCodexAppDetails(ds, msg) === 'native') handleCotThinkingUpdate(ds, msg);
      expect(codexAppDetailsButton(ds)).toBeUndefined();
    }
    await flush();
    expect(creates()).toBe(0);
  });

  it('stays silent for implicit events after the card is gone until a real click', async () => {
    const ds = main();
    expect(deferCodexAppDetails(ds, upd([tool]))).toBe('refresh');
    const token = codexAppDetailsButton(ds)!.token;
    // A withdrawn/expired card clears its reference; the next worker event is
    // routed straight to the native publisher. cot stays off, so the retained
    // snapshot must not authorize an implicit bubble.
    ds.streamCardId = undefined;
    expect(handleCotThinkingUpdate(ds, upd([tool, result]))).toBe(false);
    await flush();
    await flush();
    expect(creates()).toBe(0);
    // The explicit click remains the only way to open the retained snapshot.
    expect(openCodexAppDetails(ds, token)).toBe('opening');
    await flush();
    await flush();
    expect(creates()).toBe(1);
  });

  it('stops implicit streaming after an automatic open when cot is switched off until clicked', async () => {
    vi.mocked(getBot).mockReturnValue({ config: { cotEnabled: true } } as any);
    const ds = main();
    // Slow first card: snapshot waits for the starting POST, then the settle
    // observer opens it automatically (no click authority).
    expect(deferCodexAppDetails(ds, upd([tool]), true)).toBe('refresh');
    const token = codexAppDetailsButton(ds)!.token;
    expect(openCodexAppDetails(ds, token, { manual: false })).toBe('opening');
    await flush();
    await flush();
    vi.mocked(getBot).mockReturnValue({ config: { cotEnabled: false } } as any);
    const update = upd([tool, result]);
    // The next event reveals the manual entry instead of streaming implicitly.
    expect(deferCodexAppDetails(ds, update, false)).toBe('refresh');
    handleCotThinkingUpdate(ds, update);
    await flush();
    await flush();
    expect(pushedEvents().filter(e => e.type === 'TOOL_CALL_RESULT')).toHaveLength(0);
    // A click must flush the snapshot even if the worker never updates again.
    expect(openCodexAppDetails(ds, token)).toBe('existing');
    await flush();
    await flush();
    expect(pushedEvents().filter(e => e.type === 'TOOL_CALL_RESULT')).toHaveLength(1);
    // Repeated clicks and cumulative updates must not duplicate it.
    expect(openCodexAppDetails(ds, token)).toBe('existing');
    handleCotThinkingUpdate(ds, update);
    await flush();
    await flush();
    expect(pushedEvents().filter(e => e.type === 'TOOL_CALL_RESULT')).toHaveLength(1);
  });

  it('rebuilds a clickable snapshot when the immediate automatic path is switched off', async () => {
    vi.mocked(getBot).mockReturnValue({ config: { cotEnabled: true } } as any);
    const ds = main();
    expect(deferCodexAppDetails(ds, upd([tool]), false)).toBe('native');
    handleCotThinkingUpdate(ds, upd([tool]));
    await flush();
    vi.mocked(getBot).mockReturnValue({ config: { cotEnabled: false } } as any);
    const update = upd([tool, result]);
    expect(deferCodexAppDetails(ds, update, false)).toBe('refresh');
    expect(codexAppDetailsButton(ds)).toBeTruthy();
    handleCotThinkingUpdate(ds, update);
    await flush();
    await flush();
    expect(pushedEvents().filter(e => e.type === 'TOOL_CALL_RESULT')).toHaveLength(0);
    const token = codexAppDetailsButton(ds)!.token;
    const latest = upd([tool, result, { ...tool, id: 'second' }]);
    deferCodexAppDetails(ds, latest);
    expect(openCodexAppDetails(ds, token)).toBe('existing');
    await flush();
    await flush();
    expect(creates()).toBe(1);
    expect(pushedEvents().filter(e => e.type === 'TOOL_CALL_START')).toHaveLength(2);
    expect(pushedEvents().filter(e => e.type === 'TOOL_CALL_RESULT')).toHaveLength(1);
  });

  it('waits for a click, creates once and streams later entries into the same bubble', async () => {
    const ds = main();
    expect(deferCodexAppDetails(ds, upd([tool]))).toBe('refresh');
    const { token, count } = codexAppDetailsButton(ds)!;
    expect(count).toBe(1);
    expect(creates()).toBe(0);
    expect(openCodexAppDetails(ds, token)).toBe('opening');
    expect(openCodexAppDetails(ds, token)).toBe('existing');
    const update = upd([tool, result, { ...tool, id: 'second' }]);
    expect(deferCodexAppDetails(ds, update)).toBe('native');
    expect(codexAppDetailsButton(ds)).toEqual({ token, count: 2 });
    handleCotThinkingUpdate(ds, update);
    finalizeCotMessage(ds, 'om_turn1', 'completed');
    await flush();
    await flush();
    expect(openCodexAppDetails(ds, token)).toBe('existing');
    expect(creates()).toBe(1);
    expect(pushedEvents().filter(e => e.type === 'TOOL_CALL_RESULT')).toHaveLength(1);
    expect(pushedEvents().at(-1)?.type).toBe('RUN_FINISHED');
  });

  it.each(['completed', 'failed', 'cancelled'] as const)('can first open after %s without reviving the turn', async status => {
    const ds = main();
    const msg = { ...upd([tool, result]), dispatchAttempt: 2 };
    ds.turnDispatchAttemptHighWater = { turnId: msg.turnId, dispatchAttempt: 2 };
    deferCodexAppDetails(ds, msg);
    const token = codexAppDetailsButton(ds)!.token;
    finalizeCotMessage(ds, msg.turnId, status, 2);
    ds.currentTurnId = undefined;
    ds.lastThinkingUpdate = undefined;
    ds.lastScreenStatus = 'idle';
    expect(handleCotThinkingUpdate(ds, msg)).toBe(false);
    expect(creates()).toBe(0);
    expect(codexAppDetailsButton(ds)?.token).toBe(token);
    expect(openCodexAppDetails(ds, token)).toBe('opening');
    await flush();
    await flush();
    expect(creates()).toBe(1);
    expect(pushedEvents().some(e => e.type === 'TOOL_CALL_RESULT')).toBe(true);
    if (status === 'completed') expect(pushedEvents().at(-1)?.type).toBe('RUN_FINISHED');
    else expect(request.mock.calls.at(-1)![0].params).toMatchObject({ reason: 'error' });
    expect(openCodexAppDetails(ds, token)).toBe('existing');
    expect(ds.currentTurnId).toBeUndefined();
    expect(ds.cotForced).toBeUndefined();
  });

  it('rejects old buttons across retries, newer turns, visibility changes and worker replacement', () => {
    const ds = main();
    deferCodexAppDetails(ds, upd([tool]));
    const first = codexAppDetailsButton(ds)!.token;
    ds.turnDispatchAttemptHighWater = { turnId: 'om_turn1', dispatchAttempt: 2 };
    expect(openCodexAppDetails(ds, first)).toBe('unavailable');
    deferCodexAppDetails(ds, { ...upd([tool]), dispatchAttempt: 2 });
    const second = codexAppDetailsButton(ds)!.token;
    expect(second).not.toBe(first);
    expect(openCodexAppDetails(ds, first)).toBe('unavailable');
    ds.currentTurnId = 'om_turn2';
    expect(openCodexAppDetails(ds, second)).toBe('unavailable');
    ds.currentTurnId = 'om_turn1';
    ds.session.hiddenThinkingTurns = ['om_turn1'];
    expect(openCodexAppDetails(ds, second)).toBe('unavailable');
    ds.session.hiddenThinkingTurns = [];
    ds.workerGeneration++;
    expect(openCodexAppDetails(ds, second)).toBe('unavailable');
    expect(creates()).toBe(0);
  });

  it('does not revive old snapshots or publish stale updates after retry or card turnover', () => {
    const ds = main();
    const msg = { ...upd([tool]), dispatchAttempt: 2 };
    ds.turnDispatchAttemptHighWater = { turnId: msg.turnId, dispatchAttempt: 2 };
    deferCodexAppDetails(ds, msg);
    const { token } = codexAppDetailsButton(ds)!;
    expect(deferCodexAppDetails(ds, { ...msg, dispatchAttempt: 1 })).toBe('deferred');
    expect(deferCodexAppDetails(ds, upd([tool], 'om_prior'))).toBe('deferred');
    expect(codexAppDetailsButton(ds)?.token).toBe(token);
    ds.streamCardTurnGeneration = 1;
    ds.currentTurnId = undefined;
    expect(codexAppDetailsButton(ds)).toBeUndefined();
    expect(openCodexAppDetails(ds, token)).toBe('unavailable');
    expect(creates()).toBe(0);
  });

  it('honors explicit display, filtered events and a superseded snapshot', () => {
    const ds = main();
    vi.mocked(getBot).mockReturnValue({ config: { cotEnabled: false, cotShowThinking: false } } as any);
    expect(deferCodexAppDetails(ds, upd([think('hidden')]))).toBe('deferred');
    expect(codexAppDetailsButton(ds)).toBeUndefined();
    ds.cotForced = true;
    expect(deferCodexAppDetails(ds, upd([tool]))).toBe('native');
    ds.cotForced = undefined;
    deferCodexAppDetails(ds, upd([tool]));
    const { token } = codexAppDetailsButton(ds)!;
    handleCotThinkingSuperseded(ds, { type: 'thinking_superseded', sessionId: 's1', turnId: 'om_turn1' });
    expect(openCodexAppDetails(ds, token)).toBe('unavailable');
    expect(deferCodexAppDetails(ds, upd([tool]))).toBe('deferred');
  });

  it('reports failed creation without retrying an uncertain POST', async () => {
    const ds = main();
    deferCodexAppDetails(ds, upd([tool]));
    const { token } = codexAppDetailsButton(ds)!;
    finalizeCotMessage(ds, 'om_turn1', 'completed');
    request.mockRejectedValueOnce(new Error('connection lost'));
    expect(openCodexAppDetails(ds, token)).toBe('opening');
    await flush();
    expect(openCodexAppDetails(ds, token)).toBe('unavailable');
    expect(creates()).toBe(1);
  });

  it('honors chat opt-outs, hidden output and other CLI modes', async () => {
    for (const cliId of ['codex', 'traex', 'claude-code']) {
      const ds = main();
      ds.session.cliId = cliId;
      expect(deferCodexAppDetails(ds, upd([tool]))).toBe('native');
      expect(codexAppDetailsButton(ds)).toBeUndefined();
    }
    const ds = main();
    deferCodexAppDetails(ds, upd([tool, result]));
    const token = codexAppDetailsButton(ds)!.token;
    vi.mocked(getBot).mockReturnValue({ config: { cotEnabled: false, noCotChats: [ds.chatId] } } as any);
    expect(openCodexAppDetails(ds, token)).toBe('unavailable');
    vi.mocked(getBot).mockReturnValue({ config: { cotEnabled: false, thinkingCardToolResult: false } } as any);
    expect(openCodexAppDetails(ds, token)).toBe('opening');
    await flush();
    expect(JSON.stringify(pushedEvents())).not.toContain('verified');
  });
});

// The local-address cases in this file are for bots that turned on
// BotConfig.hideLocalAddresses (default off; the off path is covered in
// test/local-address-egress.test.ts). The registry is mocked here, so the
// switch is answered directly.
setHideLocalAddressesResolver(() => true);

describe('handleCotThinkingUpdate', () => {
  it('sanitizes native reasoning, tool titles and results while preserving execution args and event identities', async () => {
    const ds = makeDs({ workingDir: '/custom/project' });
    const args = JSON.stringify({ path: '/custom/project/src/index.ts', state: '/tmp/internal-state' });
    const entries = [think('协作说明：[协作技能](/home/alice/.agents/skills/a/SKILL.md)\nhttp://localhost:3000/report'),
      { kind: 'tool_call', id: 'call-identity', name: 'read', args },
      { kind: 'tool_result', id: 'call-identity', result: '/etc/private.json\nhttps://example.com/home/page?file=/tmp/x' }];
    handleCotThinkingUpdate(ds, upd(entries));
    await flush();
    const events = pushedEvents();
    const reasoning = events.find(event => event.type === 'REASONING_MESSAGE_CONTENT')!.content;
    expect(reasoning.delta).toContain('协作技能');
    expect(reasoning.delta).not.toContain('/home/alice/');
    expect(reasoning.delta).not.toContain('localhost');
    const tool = events.find(event => event.type === 'TOOL_CALL_START')!.content;
    expect(tool.title).toContain('src/index.ts');
    expect(tool.title).not.toContain('/custom/project/');
    expect(tool.toolCallId).toBe('call-identity');
    expect(events.find(event => event.type === 'TOOL_CALL_ARGS')!.content.delta).toBe(args);
    const result = JSON.parse(events.find(event => event.type === 'TOOL_CALL_RESULT')!.content.content);
    expect(result.code).not.toContain('/etc/');
    expect(result.code).toContain('https://example.com/home/page?file=/tmp/x');
    expect(entries[0].text).toContain('/home/alice/');
  });

  it('pushes reasoning, tool titles and results as written for a bot that has not turned on hideLocalAddresses', async () => {
    const restore = setHideLocalAddressesResolver(() => false);
    try {
      const ds = makeDs({ workingDir: '/custom/project' });
      const args = JSON.stringify({ path: '/custom/project/src/index.ts' });
      const entries = [think('协作说明：[协作技能](/home/alice/.agents/skills/a/SKILL.md)\nhttp://localhost:3000/report'),
        { kind: 'tool_call', id: 'call-off', name: 'read', args },
        { kind: 'tool_result', id: 'call-off', result: '/etc/private.json' }];
      handleCotThinkingUpdate(ds, upd(entries));
      await flush();
      const events = pushedEvents();
      const reasoning = events.find(event => event.type === 'REASONING_MESSAGE_CONTENT')!.content;
      expect(reasoning.delta).toContain('[协作技能](/home/alice/.agents/skills/a/SKILL.md)');
      expect(reasoning.delta).toContain('http://localhost:3000/report');
      expect(events.find(event => event.type === 'TOOL_CALL_START')!.content.title).toContain('/custom/project/src/index.ts');
      expect(events.find(event => event.type === 'TOOL_CALL_RESULT')!.content.content).toContain('/etc/private.json');
    } finally {
      restore();
    }
  });

  it.each([false, true])('keeps restored silent listener thinking and late updates local with cotForced=%s', async cotForced => {
    const ds = makeDs({ cotForced, session: JSON.parse(JSON.stringify({
      rootMessageId: 'ml:om_source', messageListenerRun: { sourceMessageId: 'om_source', replyMode: 'none' },
    })) });
    expect(handleCotThinkingUpdate(ds, upd([think('private task')]))).toBe(false);
    expect(finalizeCotMessage(ds, 'om_turn1', 'completed')).toBe(false);
    expect(handleCotThinkingUpdate(ds, upd([say('late progress')]))).toBe(false);
    await flush();
    expect(request).not.toHaveBeenCalled();
    expect(existsSync(orphanDir)).toBe(false);
  });

  it.each([false, true])('keeps hidden recovery turns quiet after restore with cotForced=%s', async cotForced => {
    const ds = makeDs({ cotForced, session: JSON.parse(JSON.stringify({ hiddenThinkingTurns: ['trg_recovery'] })) });
    handleCotThinkingUpdate(ds, upd([say('User work')], 'om_user'));
    await flush(); request.mockClear();
    expect(handleCotThinkingUpdate(ds, upd([say('Internal recovery')], 'trg_recovery'))).toBe(false);
    expect(finalizeCotMessage(ds, 'trg_recovery', 'completed')).toBe(false);
    expect(handleCotThinkingUpdate(ds, upd([say('Late update')], 'trg_recovery'))).toBe(false);
    await flush(); expect(request).not.toHaveBeenCalled();
    expect(finalizeCotMessage(ds, 'om_user', 'completed')).toBe(true);
    await flush(); expect(pushedEvents().some(e => e.type === 'RUN_FINISHED')).toBe(true);
    expect(handleCotThinkingUpdate(ds, upd([say('Next user reply')], 'om_next'))).toBe(true);
  });

  it.each([false, true])('keeps silent scheduled thinking quiet with cotForced=%s', async (cotForced) => {
    const ds = makeDs({ cotForced });
    armSilentScheduledTurn(ds, 'schedule:quiet');

    expect(handleCotThinkingUpdate(ds, upd([think('private check')], 'schedule:quiet'))).toBe(false);
    expect(finalizeCotMessage(ds, 'schedule:quiet', 'completed')).toBe(false);
    // Late thinking after terminal must remain silent as well.
    expect(handleCotThinkingUpdate(ds, upd([think('late check')], 'schedule:quiet'))).toBe(false);
    await flush();
    expect(request).not.toHaveBeenCalled();
    expect(existsSync(orphanDir)).toBe(false);

    // The same session can still answer an ordinary human turn.
    expect(handleCotThinkingUpdate(ds, upd([think('human reply')], 'om_human'))).toBe(true);
    await flush();
    expect(request.mock.calls.filter(([req]) => req.method === 'POST')).toHaveLength(1);
  });

  it('does not supersede a normal bubble when a silent scheduled update overlaps', async () => {
    const ds = makeDs();
    handleCotThinkingUpdate(ds, upd([think('human work')], 'om_human'));
    await flush();
    request.mockClear();
    armSilentScheduledTurn(ds, 'schedule:quiet');
    expect(handleCotThinkingUpdate(ds, upd([think('quiet check')], 'schedule:quiet'))).toBe(false);
    await flush();
    expect(request).not.toHaveBeenCalled();
    expect(finalizeCotMessage(ds, 'om_human', 'completed')).toBe(true);
    await flush();
    expect(pushedEvents().some(event => event.type === 'RUN_FINISHED')).toBe(true);
  });

  it('topic session: creates INSIDE the topic (root anchor + reply_in_thread), sends the AG-UI prologue', async () => {
    const ds = makeDs();
    expect(handleCotThinkingUpdate(ds, upd([think('step 1')]))).toBe(true);
    await flush();
    const create = request.mock.calls.find(([req]) => req.method === 'POST')![0];
    expect(create.params).toEqual({ receive_id_type: 'chat_id' });
    // origin_message_id alone parents the bubble but leaves it at chat level
    // (outside the topic) — reply_in_thread is what actually threads it.
    expect(create.data).toEqual({ receive_id: 'oc_chat1', origin_message_id: 'om_root1', reply_in_thread: true });
    const events = pushedEvents();
    expect(events.map(e => e.type)).toEqual([
      'RUN_STARTED', 'REASONING_START',
      'REASONING_MESSAGE_START', 'REASONING_MESSAGE_CONTENT', 'REASONING_MESSAGE_END',
    ]);
    expect(events[3].content.delta).toBe('step 1');
  });

  it('topic session with a synthetic (non om_) turn id still threads via the topic root', async () => {
    const ds = makeDs();
    handleCotThinkingUpdate(ds, upd([think('x')], 'sched-123'));
    await flush();
    const create = request.mock.calls.find(([req]) => req.method === 'POST')![0];
    expect(create.data).toEqual({ receive_id: 'oc_chat1', origin_message_id: 'om_root1', reply_in_thread: true });
  });

  it('chat-scope session: anchors to the triggering message WITHOUT reply_in_thread (a plain-group anchor must not spawn a topic)', async () => {
    const ds = makeDs({ scope: 'chat' });
    handleCotThinkingUpdate(ds, upd([think('x')]));
    await flush();
    const create = request.mock.calls.find(([req]) => req.method === 'POST')![0];
    expect(create.data).toEqual({ receive_id: 'oc_chat1', origin_message_id: 'om_turn1' });
  });

  it('chat-scope session skips origin_message_id for synthetic turn ids', async () => {
    const ds = makeDs({ scope: 'chat' });
    handleCotThinkingUpdate(ds, upd([think('x')], 'sched-123'));
    await flush();
    const create = request.mock.calls.find(([req]) => req.method === 'POST')![0];
    expect(create.data).toEqual({ receive_id: 'oc_chat1' });
  });

  it('chat-scope turn folded into a topic (per-turn thread reply target) threads into that topic', async () => {
    const ds = makeDs({ scope: 'chat', session: { replyTargets: { om_turn1: { rootMessageId: 'om_fold_root' } } } });
    handleCotThinkingUpdate(ds, upd([think('x')]));
    await flush();
    const create = request.mock.calls.find(([req]) => req.method === 'POST')![0];
    expect(create.data).toEqual({ receive_id: 'oc_chat1', origin_message_id: 'om_fold_root', reply_in_thread: true });
  });

  it('uses the FROZEN per-turn context, so a pruned live entry cannot flatten the bubble', async () => {
    // replyTargets is capped at 32 (REPLY_TARGETS_MAX) while turnReplyContexts
    // holds 256, and the live entry is written at message-arrival while the
    // bubble is created on the turn's first thinking_update. On a busy session
    // the live entry can be pruned in that window: the frozen context still
    // says {thread, om_fold} where resolveSessionReplyTarget has degraded to
    // {plain} — which would resurrect this very bug in the fold-back case.
    const ds = makeDs({
      scope: 'chat',
      currentReplyTarget: { rootMessageId: 'om_other', turnId: 'om_other_turn', updatedAt: new Date().toISOString() },
      session: {
        // Live per-turn entry for om_turn1 is GONE (pruned); only the frozen one remains.
        replyTargets: {},
        turnReplyContexts: { om_turn1: { target: { mode: 'thread', rootMessageId: 'om_fold_root' } } },
        currentReplyTarget: { rootMessageId: 'om_other', turnId: 'om_other_turn', updatedAt: new Date().toISOString() },
      },
    });
    handleCotThinkingUpdate(ds, upd([think('x')]));
    await flush();
    const create = request.mock.calls.find(([req]) => req.method === 'POST')![0];
    expect(create.data).toEqual({ receive_id: 'oc_chat1', origin_message_id: 'om_fold_root', reply_in_thread: true });
  });

  it('degrades to a chat-level bubble when the thread anchor is not an om_ message id', async () => {
    // session.rootMessageId is NOT always a message id on a thread-scope
    // session: a silent new-topic schedule stores `schedule-run:<task>:<uuid>`,
    // and `schedule add --topic --root-msg-id <any string>` is unvalidated (the
    // cross-thread fire path anchors it verbatim without probing, so it does
    // not self-heal). Feishu rejects a non-om_ origin and a failed create kills
    // thinking for the WHOLE turn — a chat-level bubble is strictly better.
    for (const bad of ['schedule-run:task1:uuid1', 'oc_chat1']) {
      request.mockClear();
      const ds = makeDs({ session: { rootMessageId: bad } });
      handleCotThinkingUpdate(ds, upd([think('x')], 'schedule:task1:uuid1'));
      await flush();
      const create = request.mock.calls.find(([req]) => req.method === 'POST')![0];
      expect(create.data, `non-om_ anchor ${bad} must not reach Feishu`)
        .toEqual({ receive_id: 'oc_chat1' });
    }
  });

  it('chat-scope quote-only reply target anchors to the quote WITHOUT reply_in_thread', async () => {
    const ds = makeDs({ scope: 'chat', session: { replyTargets: { om_turn1: { rootMessageId: 'om_quote_tgt', quoteOnly: true } } } });
    handleCotThinkingUpdate(ds, upd([think('x')]));
    await flush();
    const create = request.mock.calls.find(([req]) => req.method === 'POST')![0];
    expect(create.data).toEqual({ receive_id: 'oc_chat1', origin_message_id: 'om_quote_tgt' });
  });

  it('pushes each new thinking entry as its own reasoning message (one node per entry)', async () => {
    const ds = makeDs();
    handleCotThinkingUpdate(ds, upd([think('seg A')]));
    await flush();
    handleCotThinkingUpdate(ds, upd([think('seg A'), think('seg B'), think('seg C')]));
    await flush();
    const contents = pushedEvents().filter(e => e.type === 'REASONING_MESSAGE_CONTENT');
    expect(contents.map(e => e.content.delta)).toEqual(['seg A', 'seg B', 'seg C']);
    // Distinct messageIds → distinct nodes; already-sent segments never resent.
    const ids = contents.map(e => e.content.messageId);
    expect(new Set(ids).size).toBe(3);
    // Each node is opened and closed around its content.
    const types = pushedEvents().map(e => e.type).filter(t => t.startsWith('REASONING_MESSAGE'));
    expect(types).toEqual([
      'REASONING_MESSAGE_START', 'REASONING_MESSAGE_CONTENT', 'REASONING_MESSAGE_END',
      'REASONING_MESSAGE_START', 'REASONING_MESSAGE_CONTENT', 'REASONING_MESSAGE_END',
      'REASONING_MESSAGE_START', 'REASONING_MESSAGE_CONTENT', 'REASONING_MESSAGE_END',
    ]);
  });

  it('maps tool entries to TOOL_CALL_* events with icon, args, and code-style result', async () => {
    const ds = makeDs();
    handleCotThinkingUpdate(ds, upd([
      think('let me check'),
      { kind: 'tool_call', id: 'toolu_1', name: 'Bash', args: '{"command":"ls"}' },
      { kind: 'tool_result', id: 'toolu_1', result: 'file-a\nfile-b' },
      { kind: 'tool_call', id: 'toolu_2', name: 'Grep', args: '' },
    ]));
    await flush();
    const events = pushedEvents();
    const start1 = events.find(e => e.type === 'TOOL_CALL_START' && e.content.toolCallId === 'toolu_1')!;
    expect(start1.content.icon).toBe('bash');
    expect(start1.content.toolCallName).toBe('Bash');
    // Category label PLUS the concrete command — the renderer ignores
    // TOOL_CALL_ARGS, so the title is the only place the command shows up.
    expect(start1.content.title).toContain('ls');
    expect(start1.content.title).not.toContain('{'); // never the raw JSON blob
    expect(start1.content.parentMessageId).toBeDefined(); // attached to the preceding thinking node
    const args = events.find(e => e.type === 'TOOL_CALL_ARGS')!;
    expect(args.content).toEqual({
      toolCallId: 'toolu_1',
      delta: '{"command":"ls"}',
      parentMessageId: start1.content.parentMessageId,
    });
    const end1 = events.find(e => e.type === 'TOOL_CALL_END' && e.content.toolCallId === 'toolu_1')!;
    expect(end1.content).toEqual({
      toolCallId: 'toolu_1',
      parentMessageId: start1.content.parentMessageId,
    });
    const result = events.find(e => e.type === 'TOOL_CALL_RESULT')!;
    expect(result.content.toolCallId).toBe('toolu_1');
    expect(result.content.parentMessageId).toBe(start1.content.parentMessageId);
    expect(result.content.status).toBe('done');
    // Shell output is tagged `bash` so the block highlights instead of
    // reading「plaintext」(the renderer never infers this on its own).
    expect(JSON.parse(result.content.content)).toEqual({ type: 'code', language: 'bash', code: 'file-a\nfile-b' });
    // Empty args → no TOOL_CALL_ARGS event, but START/END still sent.
    const start2 = events.find(e => e.type === 'TOOL_CALL_START' && e.content.toolCallId === 'toolu_2')!;
    expect(start2.content.icon).toBe('search');
    expect(events.filter(e => e.type === 'TOOL_CALL_ARGS').length).toBe(1);
    expect(events.filter(e => e.type === 'TOOL_CALL_END').map(e => e.content.toolCallId)).toEqual(['toolu_1', 'toolu_2']);
  });

  it('renders interim assistant narration (text entries) as exposed TEXT_MESSAGE nodes, in transcript order', async () => {
    const ds = makeDs();
    // Extended thinking OFF is Claude Code's default: the turn carries text
    // blocks and tool calls, no thinking at all. Mid-turn narration must use
    // TEXT_MESSAGE_* (not REASONING_MESSAGE_*) so it surfaces outside the fold,
    // and following tools hang under that text node without a placeholder.
    handleCotThinkingUpdate(ds, upd([
      say('先看一眼配置'),
      { kind: 'tool_call', id: 'x1', name: 'Read', args: '{"file_path":"/a/b.json"}' },
      { kind: 'tool_result', id: 'x1', result: '{}' },
      say('确认了，改这里'),
    ]));
    await flush();
    const events = pushedEvents();
    const textStarts = events.filter(e => e.type === 'TEXT_MESSAGE_START');
    expect(textStarts.map(e => e.content.role)).toEqual(['assistant', 'assistant']);
    const deltas = events.filter(e => e.type === 'TEXT_MESSAGE_CONTENT').map(e => e.content.delta);
    expect(deltas).toEqual(['先看一眼配置', '确认了，改这里']);
    expect(events.filter(e => e.type === 'REASONING_MESSAGE_CONTENT')).toEqual([]);
    const start = events.find(e => e.type === 'TOOL_CALL_START')!;
    expect(start.content.parentMessageId).toBe(textStarts[0].content.messageId);
    expect(deltas).not.toContain(placeholder());
  });

  it('opens with a placeholder reasoning node when the turn starts straight into tooling', async () => {
    const ds = makeDs();
    handleCotThinkingUpdate(ds, upd([
      { kind: 'tool_call', id: 'p1', name: 'Bash', args: '{"command":"ls"}' },
      { kind: 'tool_result', id: 'p1', result: 'a' },
      { kind: 'tool_call', id: 'p2', name: 'Bash', args: '{"command":"pwd"}' },
    ]));
    await flush();
    const events = pushedEvents();
    // Placeholder is emitted BEFORE the first tool node, once only...
    const deltas = events.filter(e => e.type === 'REASONING_MESSAGE_CONTENT').map(e => e.content.delta);
    expect(deltas).toEqual([placeholder()]);
    expect(events.findIndex(e => e.type === 'REASONING_MESSAGE_START'))
      .toBeLessThan(events.findIndex(e => e.type === 'TOOL_CALL_START'));
    // ...and every tool node hangs under it, including the second one.
    const parents = events.filter(e => e.type === 'TOOL_CALL_START').map(e => e.content.parentMessageId);
    expect(parents).toHaveLength(2);
    expect(new Set(parents).size).toBe(1);
    expect(parents[0]).toBeDefined();
  });

  it('never inserts the placeholder when real thinking leads the turn', async () => {
    const ds = makeDs();
    handleCotThinkingUpdate(ds, upd([
      think('先想清楚'),
      { kind: 'tool_call', id: 'q1', name: 'Bash', args: '{"command":"ls"}' },
    ]));
    await flush();
    const deltas = pushedEvents().filter(e => e.type === 'REASONING_MESSAGE_CONTENT').map(e => e.content.delta);
    expect(deltas).toEqual(['先想清楚']);
  });

  it('inserts the placeholder only once across incremental updates of the same turn', async () => {
    const ds = makeDs();
    handleCotThinkingUpdate(ds, upd([{ kind: 'tool_call', id: 'i1', name: 'Bash', args: '' }]));
    await flush();
    // Cumulative list grows; the already-sent entries are not re-pushed, and
    // the placeholder must not reappear ahead of the newly arrived tool.
    handleCotThinkingUpdate(ds, upd([
      { kind: 'tool_call', id: 'i1', name: 'Bash', args: '' },
      { kind: 'tool_result', id: 'i1', result: 'ok' },
      { kind: 'tool_call', id: 'i2', name: 'Bash', args: '' },
    ]));
    await flush();
    const deltas = pushedEvents().filter(e => e.type === 'REASONING_MESSAGE_CONTENT').map(e => e.content.delta);
    expect(deltas).toEqual([placeholder()]);
  });

  /**
   * The title is the ONLY carrier the Feishu CoT renderer draws for a tool
   * call: a live A/B showed a node with full TOOL_CALL_ARGS and a control
   * node with no args event at all rendering identically. Each case below is
   * a real shape harvested from on-disk transcripts, not an invented one.
   */
  it('carries the tool subject in the title across both CLIs\' arg shapes', async () => {
    const ds = makeDs({ workingDir: '/root/iserver/botmux' });
    const titleOf = (id: string): string =>
      pushedEvents().find(e => e.type === 'TOOL_CALL_START' && e.content.toolCallId === id)!.content.title;

    handleCotThinkingUpdate(ds, upd([
      // Claude Bash — by far the most common call (~1900 in local transcripts).
      { kind: 'tool_call', id: 't1', name: 'Bash', args: '{"command":"git log --oneline -5","description":"recent commits"}' },
      // Claude file ops key off file_path, not command.
      { kind: 'tool_call', id: 't2', name: 'Read', args: '{"file_path":"/root/iserver/botmux/src/daemon.ts","limit":50}' },
      // Codex local_shell_call: command is argv; the script is the last element.
      { kind: 'tool_call', id: 't3', name: 'shell', args: '{"command":["bash","-lc","pnpm run build"]}' },
      // Codex custom_tool_call ships a RAW non-JSON string — must not be dropped.
      { kind: 'tool_call', id: 't4', name: 'exec', args: 'await tools.exec_command({ cmd: "free -h" })' },
      // Multi-line script collapses to one line (the title never wraps).
      { kind: 'tool_call', id: 't5', name: 'Bash', args: '{"command":"line one\\nline two\\n  line three"}' },
    ]));
    await flush();

    expect(titleOf('t1')).toContain('git log --oneline -5');
    expect(titleOf('t1')).not.toContain('recent commits'); // description is not the subject
    expect(titleOf('t2')).toContain('src/daemon.ts');
    expect(titleOf('t2')).not.toContain('/root/');
    expect(titleOf('t3')).toContain('pnpm run build');
    expect(titleOf('t3')).not.toContain('bash'); // argv boilerplate stripped
    expect(titleOf('t4')).toContain('free -h');
    expect(titleOf('t5')).toBe('执行命令 · line one line two line three');
  });

  it('falls back to the bare category label when no subject can be extracted', async () => {
    const ds = makeDs();
    const titleOf = (id: string): string =>
      pushedEvents().find(e => e.type === 'TOOL_CALL_START' && e.content.toolCallId === id)!.content.title;

    handleCotThinkingUpdate(ds, upd([
      { kind: 'tool_call', id: 'n1', name: 'TaskList', args: '' },            // no args at all
      { kind: 'tool_call', id: 'n2', name: 'TaskUpdate', args: '{"taskId":"1","status":"done"}' }, // no known field
      { kind: 'tool_call', id: 'n3', name: 'Bash', args: '{"command":"   "}' },  // whitespace-only
      { kind: 'tool_call', id: 'n4', name: 'Bash', args: '{"command":' },        // truncated/invalid JSON
    ]));
    await flush();

    // Degrades to exactly today's rendering — never '[object Object]' or a
    // dangling separator.
    expect(titleOf('n1')).toBe('任务管理');
    expect(titleOf('n2')).toBe('任务管理');
    expect(titleOf('n3')).toBe('执行命令');
    expect(titleOf('n4')).toBe('执行命令'); // broken JSON fragment never shown
    for (const id of ['n1', 'n2', 'n3', 'n4']) {
      expect(titleOf(id)).not.toContain('·');
      expect(titleOf(id)).not.toContain('object Object');
    }
  });

  /**
   * The renderer echoes `language` verbatim and never auto-detects (verified
   * live: a bogus value prints as-is; Python content with no language set
   * still reads "plaintext"). So the mapping must be a whitelist, and an
   * unmapped tool must omit the field rather than pass an extension through.
   */
  it('tags result code blocks with a whitelisted language, omitting it when unknown', async () => {
    const ds = makeDs();
    const resultFor = (id: string): any =>
      JSON.parse(pushedEvents().find(e => e.type === 'TOOL_CALL_RESULT' && e.content.toolCallId === id)!.content.content);

    handleCotThinkingUpdate(ds, upd([
      { kind: 'tool_call', id: 'g1', name: 'Bash', args: '{"command":"ls -la"}' },
      { kind: 'tool_result', id: 'g1', result: 'total 0' },
      { kind: 'tool_call', id: 'g2', name: 'Read', args: '{"file_path":"/a/b/daemon.ts"}' },
      { kind: 'tool_result', id: 'g2', result: 'export const x = 1;' },
      { kind: 'tool_call', id: 'g3', name: 'Read', args: '{"file_path":"/a/b/conf.yml"}' },
      { kind: 'tool_result', id: 'g3', result: 'key: value' },
      // Extension with no whitelist entry: must NOT leak "wat" as the label.
      { kind: 'tool_call', id: 'g4', name: 'Read', args: '{"file_path":"/a/b/notes.wat"}' },
      { kind: 'tool_result', id: 'g4', result: 'blah' },
      // No file, no shell → no language at all (renders as plaintext).
      { kind: 'tool_call', id: 'g5', name: 'TaskUpdate', args: '{"taskId":"1"}' },
      { kind: 'tool_result', id: 'g5', result: 'Updated task #1' },
    ]));
    await flush();

    expect(resultFor('g1')).toEqual({ type: 'code', language: 'bash', code: 'total 0' });
    expect(resultFor('g2').language).toBe('typescript');
    expect(resultFor('g3').language).toBe('yaml');
    // Unmapped / inapplicable → field absent entirely, never a bogus label.
    expect(resultFor('g4')).toEqual({ type: 'code', code: 'blah' });
    expect(resultFor('g5')).toEqual({ type: 'code', code: 'Updated task #1' });
    expect(resultFor('g4').language).toBeUndefined();
    expect(resultFor('g5').language).toBeUndefined();
  });

  /**
   * Regression: truncation is a rendering concern and must not feed logic.
   * The first version resolved the language off the DISPLAY string, so any
   * path longer than the 80-char title cap lost its extension to the ellipsis
   * and silently fell back to plaintext.
   */
  it('detects the language from the untruncated path, not the shortened title', async () => {
    const ds = makeDs({ workingDir: '/root/iserver/botmux' });
    const longPath = '/root/iserver/botmux/src/very/deeply/nested/directory/structure/that/goes/on/module.ts';
    expect(longPath.length).toBeGreaterThan(80); // the case only bites past the cap
    handleCotThinkingUpdate(ds, upd([
      { kind: 'tool_call', id: 'L', name: 'Read', args: JSON.stringify({ file_path: longPath }) },
      { kind: 'tool_result', id: 'L', result: 'export const x = 1;' },
    ]));
    await flush();
    const title = pushedEvents().find(e => e.type === 'TOOL_CALL_START')!.content.title as string;
    const body = JSON.parse(pushedEvents().find(e => e.type === 'TOOL_CALL_RESULT')!.content.content);
    expect(title.endsWith('…')).toBe(true);   // still bounded for layout
    expect(title).not.toContain('.ts');        // extension really is cut from the title
    expect(body.language).toBe('typescript');  // …yet detection still sees it
  });

  /**
   * The transcript layer hard-cuts args at 600 chars, so a Write/Edit whose
   * `content` dwarfs the path arrives as unparseable JSON. The leading
   * `"file_path":"…"` survives that cut, so recover it rather than showing a
   * bare label.
   */
  it('recovers a subject by regex when oversized args arrive truncated', async () => {
    const ds = makeDs({ workingDir: '/root/iserver/botmux' });
    const path = '/root/iserver/botmux/src/core/worker-pool.ts';
    const full = JSON.stringify({ file_path: path, content: 'x'.repeat(2000) });
    const truncated = full.slice(0, 600); // exactly what truncateForCot does
    expect(() => JSON.parse(truncated)).toThrow(); // precondition: really broken

    handleCotThinkingUpdate(ds, upd([
      { kind: 'tool_call', id: 'W', name: 'Write', args: truncated },
      { kind: 'tool_result', id: 'W', result: 'ok' },
      // A value cut mid-string must NOT be shown half-rendered.
      { kind: 'tool_call', id: 'W2', name: 'Write', args: '{"file_path":"/a/b/unterminat' },
      { kind: 'tool_result', id: 'W2', result: 'ok' },
    ]));
    await flush();
    const titleOf = (id: string): string =>
      pushedEvents().find(e => e.type === 'TOOL_CALL_START' && e.content.toolCallId === id)!.content.title;
    const bodyOf = (id: string): any =>
      JSON.parse(pushedEvents().find(e => e.type === 'TOOL_CALL_RESULT' && e.content.toolCallId === id)!.content.content);

    expect(titleOf('W')).toContain('src/core/worker-pool.ts');
    expect(titleOf('W')).not.toContain('/root/');
    expect(titleOf('W')).not.toContain('{');       // never the JSON fragment
    expect(bodyOf('W').language).toBe('typescript'); // recovery feeds detection too
    // Incomplete pair → no match → bare label, exactly as before.
    expect(titleOf('W2')).toBe('编辑文件');
    expect(bodyOf('W2').language).toBeUndefined();
  });

  it('keeps sub-agent and fetch style calls honest', async () => {
    const ds = makeDs();
    handleCotThinkingUpdate(ds, upd([
      // description/prompt are the only identifying fields a Task call has.
      { kind: 'tool_call', id: 'T', name: 'TaskCreate', args: JSON.stringify({ subject: '跑一遍回归', activeForm: '跑回归' }) },
      { kind: 'tool_result', id: 'T', result: 'created' },
      { kind: 'tool_call', id: 'A', name: 'Agent', args: JSON.stringify({ description: 'Find the auth flow', subagent_type: 'Explore' }) },
      { kind: 'tool_result', id: 'A', result: 'found' },
      // A .json URL must not label fetched prose as json.
      { kind: 'tool_call', id: 'F', name: 'WebFetch', args: JSON.stringify({ url: 'https://example.com/api/spec.json' }) },
      { kind: 'tool_result', id: 'F', result: 'The page describes…' },
      // execute_* is not a shell despite containing "exec".
      { kind: 'tool_call', id: 'S', name: 'execute_sql', args: JSON.stringify({ query: 'select 1' }) },
      { kind: 'tool_result', id: 'S', result: '1' },
    ]));
    await flush();
    const titleOf = (id: string): string =>
      pushedEvents().find(e => e.type === 'TOOL_CALL_START' && e.content.toolCallId === id)!.content.title;
    const bodyOf = (id: string): any =>
      JSON.parse(pushedEvents().find(e => e.type === 'TOOL_CALL_RESULT' && e.content.toolCallId === id)!.content.content);

    expect(titleOf('T')).toContain('跑一遍回归');
    expect(titleOf('A')).toContain('Find the auth flow');
    expect(bodyOf('F').language).toBeUndefined(); // not "json"
    expect(bodyOf('S').language).toBeUndefined(); // not "bash"
  });

  it('does not highlight search results by the pattern\'s extension', async () => {
    const ds = makeDs();
    handleCotThinkingUpdate(ds, upd([
      // A pattern ending in an extension says what to FIND; the result is a
      // match list, not a file of that type.
      { kind: 'tool_call', id: 'G', name: 'Grep', args: JSON.stringify({ pattern: 'readme\\.md' }) },
      { kind: 'tool_result', id: 'G', result: 'docs/readme.md:1:# Title' },
      { kind: 'tool_call', id: 'B', name: 'Glob', args: JSON.stringify({ pattern: 'src/**/*.ts' }) },
      { kind: 'tool_result', id: 'B', result: 'src/daemon.ts\nsrc/worker.ts' },
    ]));
    await flush();
    const bodyOf = (id: string): any =>
      JSON.parse(pushedEvents().find(e => e.type === 'TOOL_CALL_RESULT' && e.content.toolCallId === id)!.content.content);
    const titleOf = (id: string): string =>
      pushedEvents().find(e => e.type === 'TOOL_CALL_START' && e.content.toolCallId === id)!.content.title;
    expect(bodyOf('G').language).toBeUndefined(); // not "markdown"
    expect(bodyOf('B').language).toBeUndefined(); // not "typescript"
    // The pattern still shows in the title — only the highlight is suppressed.
    expect(titleOf('G')).toContain('readme');
    expect(titleOf('B')).toContain('src/**/*.ts');
  });

  it('bounds an overlong command so the title stays one readable line', async () => {
    const ds = makeDs();
    const long = `echo ${'x'.repeat(500)}`;
    handleCotThinkingUpdate(ds, upd([
      { kind: 'tool_call', id: 'L1', name: 'Bash', args: JSON.stringify({ command: long }) },
    ]));
    await flush();
    const title = pushedEvents().find(e => e.type === 'TOOL_CALL_START')!.content.title as string;
    expect(title.length).toBeLessThan(120);
    expect(title.endsWith('…')).toBe(true);
    expect(title).toContain('echo xxx');
    // The untruncated args still go out on the wire — cheap, and a future
    // client may render them.
    const args = pushedEvents().find(e => e.type === 'TOOL_CALL_ARGS')!;
    expect(args.content.delta).toContain('x'.repeat(500));
  });

  /**
   * 转写层在 args 截断前从完整 input 提取 `subject`，渲染层优先用它；解析
   * args 只是给尚未升级、只发 args 的旧世代 worker 的回退。
   */
  it('prefers the transcript-provided subject over parsing args', async () => {
    const ds = makeDs();
    handleCotThinkingUpdate(ds, upd([
      // args 已被截成解析不出的残片，但 subject 完整。
      { kind: 'tool_call', id: 'S1', name: 'Bash', args: '{"command":', subject: 'git log --oneline' },
    ]));
    await flush();
    const title = pushedEvents().find(e => e.type === 'TOOL_CALL_START')!.content.title as string;
    expect(title).toContain('git log --oneline');
    expect(title).not.toContain('{');
  });

  it('bounds a long subject for the title but resolves the language from its full form', async () => {
    const ds = makeDs({ workingDir: '/root/iserver/botmux' });
    const longPath = '/root/iserver/botmux/src/very/deeply/nested/directory/structure/that/goes/on/module.ts';
    expect(longPath.length).toBeGreaterThan(80);
    handleCotThinkingUpdate(ds, upd([
      { kind: 'tool_call', id: 'S2', name: 'Read', args: '', subject: longPath },
      { kind: 'tool_result', id: 'S2', result: 'export const x = 1;' },
    ]));
    await flush();
    const title = pushedEvents().find(e => e.type === 'TOOL_CALL_START')!.content.title as string;
    expect(title.endsWith('…')).toBe(true);
    expect(title).not.toContain('.ts');
    const body = JSON.parse(pushedEvents().find(e => e.type === 'TOOL_CALL_RESULT')!.content.content);
    expect(body.language).toBe('typescript');
  });

  it('legacy tool-output opt-out still settles the tool without publishing its result', async () => {
    vi.mocked(getBot).mockReturnValue({ config: { cotEnabled: true, thinkingCardToolResult: false } } as any);
    const ds = makeDs();
    handleCotThinkingUpdate(ds, upd([
      { kind: 'tool_call', id: 'hidden-result', name: 'Bash', args: '{"command":"echo example"}' },
      { kind: 'tool_result', id: 'hidden-result', result: 'private-result-body' },
    ]));
    await flush();
    const result = pushedEvents().find(e => e.type === 'TOOL_CALL_RESULT')!;
    expect(JSON.parse(result.content.content)).toEqual({ type: 'text', text: '✓ 已完成' });
    expect(JSON.stringify(pushedEvents())).not.toContain('private-result-body');
  });

  it('an empty tool result is also closed with the marker rather than left pending', async () => {
    const ds = makeDs();
    handleCotThinkingUpdate(ds, upd([
      { kind: 'tool_call', id: 'E1', name: 'Bash', args: '{"command":"true"}' },
      { kind: 'tool_result', id: 'E1', result: '' },
    ]));
    await flush();
    const result = pushedEvents().find(e => e.type === 'TOOL_CALL_RESULT')!;
    expect(result.content.toolCallId).toBe('E1');
    expect(JSON.parse(result.content.content)).toEqual({ type: 'text', text: '✓ 已完成' });
  });

  it('renders compact group and milestone titles once, retaining the edit label', async () => {
    const ds = makeDs();
    const tools = t('cot.compact.tools', {}, localeForBot(ds.larkAppId));
    const build = t('cot.compact.build', {}, localeForBot(ds.larkAppId));
    handleCotThinkingUpdate(ds, upd([
      { kind: 'tool_call', id: 'group', name: tools, args: '', subject: '× 10', compact: true },
      { kind: 'tool_call', id: 'build', name: 'shell', args: '', subject: build, compact: true },
      { kind: 'tool_call', id: 'edit', name: 'apply_patch', args: '', subject: 'view.ts', compact: true },
    ]));
    await flush();
    expect(pushedEvents().filter(e => e.type === 'TOOL_CALL_START').map(e => e.content.title))
      .toEqual([tools + ' × 10', build, t('cot.tool.write', {}, localeForBot(ds.larkAppId)) + ' · view.ts']);
  });

  it.each([[true, false], [false, false], [true, true], [false, true]])('reports a silent detailed command failure (show=%s, capped=%s)', async (show, capped) => {
    vi.mocked(getBot).mockReturnValue({ config: { cotEnabled: true, thinkingCardToolResult: show } } as any);
    const ds = makeDs();
    const call = { kind: 'tool_call', id: 'silent', name: 'shell', args: '{"command":"false"}' };
    const failure = { kind: 'tool_result', id: 'silent', result: '', failed: true };
    if (capped) {
      handleCotThinkingUpdate(ds, upd([call]));
      await flush();
      const scope = { thinkingCapNoted: true, thinkingEntries: [call, { kind: 'thinking', text: '…' }] };
      loadWorkerFunction('completeCotToolResultsAfterCap', scope)([failure]);
      handleCotThinkingUpdate(ds, upd(scope.thinkingEntries));
    } else {
      handleCotThinkingUpdate(ds, upd([call, failure]));
    }
    await flush();
    const result = pushedEvents().find(e => e.type === 'TOOL_CALL_RESULT')?.content.content;
    expect(result).toContain('✗');
    expect(result).not.toContain('✓');
  });

  it.each([true, false])('keeps compact failures and missing results distinct from success (show results: %s)', async show => {
    vi.mocked(getBot).mockReturnValue({ config: { cotEnabled: true, thinkingCardToolResult: show } } as any);
    handleCotThinkingUpdate(makeDs(), upd([
      { kind: 'tool_call', id: 'first', name: 'shell', args: '', compact: true },
      { kind: 'tool_result', id: 'first', result: '✗ 3s\nError: private', compactStatus: 'failed' },
      { kind: 'tool_call', id: 'second', name: 'shell', args: '', compact: true },
      { kind: 'tool_result', id: 'second', result: '', compactStatus: 'unknown' },
    ]));
    await flush();
    const results = pushedEvents().filter(e => e.type === 'TOOL_CALL_RESULT').map(e => e.content.content);
    expect(results).toHaveLength(2);
    expect(results[0]).toContain('✗');
    expect(results[0].includes('private')).toBe(show);
    expect(results[1]).toContain('未收到执行结果');
    expect(results.join('')).not.toContain('✓');
  });

  it('does not duplicate the failure marker for a compact Claude result', async () => {
    vi.mocked(getBot).mockReturnValue({ config: { cotEnabled: true, thinkingCardToolResult: true } } as any);
    handleCotThinkingUpdate(makeDs(), upd([
      { kind: 'tool_call', id: 'first', name: 'shell', args: '', compact: true },
      { kind: 'tool_result', id: 'first', result: '✗ 3s\nError: private', failed: true, compactStatus: 'failed' },
    ]));
    await flush();
    const result = pushedEvents().find(e => e.type === 'TOOL_CALL_RESULT')!;
    const body = JSON.stringify(result.content);
    expect(body.match(/✗/g)).toHaveLength(1);
    expect(body).toContain('Error: private');
    expect(body).not.toContain(t('cot.compact.failed', undefined, localeForBot('app1')));
  });

  it('coalesces bursts to the latest entry list (single in-flight pump)', async () => {
    const ds = makeDs();
    let release: () => void = () => {};
    request.mockImplementation(async (req: any) => {
      if (req.method === 'POST') return { code: 0, data: { cot_id: 'cot1', message_id: 'om_cot_msg1' } };
      if (req.data.events.some((e: any) => e.event_type === 'RUN_STARTED')) {
        // Block the prologue push; updates pile up meanwhile.
        return new Promise((r) => { release = () => r({ code: 0, data: {} }); });
      }
      return { code: 0, data: {} };
    });
    handleCotThinkingUpdate(ds, upd([think('v1')]));
    await flush();
    handleCotThinkingUpdate(ds, upd([think('v1'), think('v2')]));
    handleCotThinkingUpdate(ds, upd([think('v1'), think('v2'), think('v3')]));
    release();
    await flush();
    const deltas = pushedEvents().filter(e => e.type === 'REASONING_MESSAGE_CONTENT').map(e => e.content.delta);
    expect(deltas).toEqual(['v1', 'v2', 'v3']); // one batch, nothing pushed twice
    expect(request.mock.calls.filter(([req]) => req.method === 'PUT').length).toBe(2); // prologue + one segment batch
  });

  it('disables the turn after a create failure (thinking not displayed)', async () => {
    const ds = makeDs();
    request.mockRejectedValueOnce(new Error('99991672 missing scope'));
    expect(handleCotThinkingUpdate(ds, upd([think('step 1')]))).toBe(true); // creating (optimistic)
    await flush();
    expect(handleCotThinkingUpdate(ds, upd([think('step 1'), think('more')]))).toBe(false); // disabled
    // A NEW turn retries from scratch.
    expect(handleCotThinkingUpdate(ds, upd([think('fresh')], 'om_turn2'))).toBe(true);
    await flush();
    expect(request.mock.calls.filter(([req]) => req.method === 'POST' && req.url === '/open-apis/im/v1/message_cot').length).toBe(2);
  });

  it('does nothing when explicitly disabled or apiOnly; absent config means ON (default)', () => {
    const ds = makeDs();
    vi.mocked(getBot).mockReturnValue({ config: { cotEnabled: false } } as any);
    expect(handleCotThinkingUpdate(ds, upd([think('x')]))).toBe(false);
    vi.mocked(getBot).mockReturnValue({ config: { cotEnabled: true, apiOnly: true } } as any);
    expect(handleCotThinkingUpdate(ds, upd([think('x')]))).toBe(false);
    expect(request).not.toHaveBeenCalled();
    // Default ON: a bot that never touched the field streams CoT.
    vi.mocked(getBot).mockReturnValue({ config: {} } as any);
    expect(handleCotThinkingUpdate(ds, upd([think('x')]))).toBe(true);
  });

  it('cotForced (/cot show) overrides both switches for the session, but never apiOnly', () => {
    const ds = makeDs();
    ds.cotForced = true;
    vi.mocked(getBot).mockReturnValue({ config: { cotEnabled: false, noCotChats: ['oc_chat1'] } } as any);
    expect(handleCotThinkingUpdate(ds, upd([think('x')]))).toBe(true);
    vi.mocked(getBot).mockReturnValue({ config: { apiOnly: true } } as any);
    expect(handleCotThinkingUpdate(ds, upd([think('x')]))).toBe(false);
  });

  it.each([false, true])('private replies suppress thinking and tool output even with cotForced=%s', async cotForced => {
    const ds = makeDs({
      cotForced,
      session: { larkAppId: 'app1', chatId: 'oc_chat1', chatType: 'group', scope: 'thread' },
    });
    const update = upd([
      think('private reasoning'),
      { kind: 'tool_call', id: 'tool1', name: 'Bash', args: '{"command":"cat secret.txt"}' },
      { kind: 'tool_result', id: 'tool1', result: 'private output' },
    ]);
    writeRoleReplyPrivately('app1', 'oc_chat1', true);
    expect(handleCotThinkingUpdate(ds, update)).toBe(false);
    await flush();
    expect(request).not.toHaveBeenCalled();

    writeRoleReplyPrivately('app1', 'oc_chat1', false);
    expect(handleCotThinkingUpdate(ds, update)).toBe(true);
    await flush();
    expect(pushedEvents().some(event => event.type === 'TOOL_CALL_RESULT')).toBe(true);
  });

  it('does nothing when the chat is muted via noCotChats (/cot off)', () => {
    const ds = makeDs();
    vi.mocked(getBot).mockReturnValue({ config: { cotEnabled: true, noCotChats: ['oc_chat1'] } } as any);
    expect(handleCotThinkingUpdate(ds, upd([think('x')]))).toBe(false);
    expect(request).not.toHaveBeenCalled();
    // A different chat with the same bot config stays enabled.
    const other = makeDs();
    other.chatId = 'oc_other';
    expect(handleCotThinkingUpdate(other, upd([think('x')]))).toBe(true);
  });
});

describe('finalizeCotMessage', () => {
  it('sends the terminal batch (RUN_FINISHED auto-completes) and swallows late updates', async () => {
    const ds = makeDs();
    handleCotThinkingUpdate(ds, upd([think('step 1')]));
    await flush();
    expect(finalizeCotMessage(ds, 'om_turn1', 'completed')).toBe(true);
    await flush();
    const types = pushedEvents().map(e => e.type);
    expect(types.slice(-2)).toEqual(['REASONING_END', 'RUN_FINISHED']);
    expect(pushedEvents().at(-1)!.content.status).toBe('done');
    // Late update for the settled turn: still owned (true), but no new pushes.
    const putCount = request.mock.calls.length;
    expect(handleCotThinkingUpdate(ds, upd([think('step 1'), think('late')]))).toBe(true);
    await flush();
    expect(request.mock.calls.length).toBe(putCount);
    // Repeat finalize is a no-op.
    finalizeCotMessage(ds, 'om_turn1', 'completed');
    await flush();
    expect(request.mock.calls.length).toBe(putCount);
  });

  it.each(['failed', 'cancelled', 'ambiguous'] as const)('closes %s terminals through the error endpoint', async status => {
    const ds = makeDs();
    handleCotThinkingUpdate(ds, upd([think('step 1')]));
    await flush();
    finalizeCotMessage(ds, 'om_turn1', status);
    await flush();
    expect(pushedEvents().some(event => event.type === 'RUN_FINISHED')).toBe(false);
    const complete = request.mock.calls.filter(([req]) => String(req.url).includes('/message_cot/complete/'));
    expect(complete).toHaveLength(1);
    expect(complete[0][0].params).toEqual({ message_id: 'om_cot_msg1', reason: 'error' });
    expect(existsSync(join(orphanDir, 'cot1.json'))).toBe(false);
    const calls = request.mock.calls.length;
    finalizeCotMessage(ds, 'om_turn1', status);
    abortCotMessage(ds);
    await settleCotMessageForShutdown(ds);
    await flush();
    expect(request.mock.calls.length).toBe(calls);
  });

  it('reports the first finish status for the exact turn and attempt', () => {
    const ds = makeDs();
    expect(cotMessageFinishStatus(ds, { turnId: 'om_turn1', dispatchAttempt: 1 })).toBeUndefined();
    finalizeCotMessage(ds, 'om_turn1', 'failed', 1);
    expect(cotMessageFinishStatus(ds, { turnId: 'om_turn1', dispatchAttempt: 1 })).toBe('interrupted');
    finalizeCotMessage(ds, 'om_turn1', 'completed', 1);
    expect(cotMessageFinishStatus(ds, { turnId: 'om_turn1', dispatchAttempt: 1 })).toBe('interrupted');
    finalizeCotMessage(ds, 'om_turn1', 'completed', 2);
    expect(cotMessageFinishStatus(ds, { turnId: 'om_turn1', dispatchAttempt: 2 })).toBe('done');
    expect(cotMessageFinishStatus(ds, { turnId: 'om_other', dispatchAttempt: 1 })).toBeUndefined();
  });

  it('returns false for unknown turns and disabled states', async () => {
    const ds = makeDs();
    expect(finalizeCotMessage(ds, 'om_never_seen', 'completed')).toBe(false);
    request.mockRejectedValueOnce(new Error('boom'));
    handleCotThinkingUpdate(ds, upd([think('x')]));
    await flush(); // create fails → disabled
    expect(finalizeCotMessage(ds, 'om_turn1', 'completed')).toBe(false);
  });

  it.each(['completed', 'failed', 'cancelled'] as const)(
    'does not create an uncloseable bubble when thinking_update arrives after %s finalizeCotMessage in legacy mode',
    async status => {
      const ds = makeDs();
      expect(finalizeCotMessage(ds, 'om_turn1', status, 1)).toBe(false);
      expect(handleCotThinkingUpdate(ds, { ...upd([think('late after idle')], 'om_turn1'), dispatchAttempt: 1 })).toBe(false);
      await flush();
      expect(request).not.toHaveBeenCalled();

      // A retry attempt (dispatchAttempt 2) of the same turn still creates and finishes normally.
      expect(handleCotThinkingUpdate(ds, { ...upd([think('retry attempt')], 'om_turn1'), dispatchAttempt: 2 })).toBe(true);
      await flush();
      expect(request.mock.calls.filter(([req]) => req.method === 'POST')).toHaveLength(1);
      expect(finalizeCotMessage(ds, 'om_turn1', 'completed', 2)).toBe(true);
      await flush();
      expect(pushedEvents().at(-1)!.type).toBe('RUN_FINISHED');
    },
  );

  it('does not supersede a newer active turn when a late thinking_update arrives for an already-finalized older turn', async () => {
    const ds = makeDs();
    expect(finalizeCotMessage(ds, 'om_turn1', 'completed')).toBe(false);
    expect(handleCotThinkingUpdate(ds, upd([think('turn 2 active')], 'om_turn2'))).toBe(true);
    await flush();
    request.mockClear();

    expect(handleCotThinkingUpdate(ds, upd([think('stale turn 1')], 'om_turn1'))).toBe(false);
    await flush();
    expect(request).not.toHaveBeenCalled();

    expect(finalizeCotMessage(ds, 'om_turn2', 'completed')).toBe(true);
    await flush();
    expect(pushedEvents().at(-1)!.type).toBe('RUN_FINISHED');
  });

  it('preserves unified mode late bubble creation after a previous turn settled', async () => {
    vi.mocked(getBot).mockReturnValue({ config: { cotEnabled: true, replyCardNativeCot: true } } as any);
    const ds = makeDs();
    expect(handleCotThinkingUpdate(ds, upd([think('turn 1')], 'om_turn1'), 'unified')).toBe(true);
    await flush();
    expect(finalizeCotMessage(ds, 'om_turn1', 'completed')).toBe(true);
    await flush();
    request.mockClear();

    // Turn 2 finishes before emitting thinking, then unified reply prepares its bubble.
    expect(finalizeCotMessage(ds, 'om_turn2', 'completed')).toBe(false);
    expect(handleCotThinkingUpdate(ds, upd([think('turn 2')], 'om_turn2'), 'unified')).toBe(true);
    await flush();
    expect(request.mock.calls.filter(([req]) => req.method === 'POST')).toHaveLength(1);
    expect(pushedEvents().at(-1)!.type).toBe('RUN_FINISHED');
  });

  it('unified mode swallows a late update for an early-finalized older turn without disrupting the live newer turn', async () => {
    vi.mocked(getBot).mockReturnValue({ config: { cotEnabled: true, replyCardNativeCot: true } } as any);
    // The daemon's current turn is the newer T2, which owns the live CoT state.
    const ds = makeDs({ currentTurnId: 'om_turn2' });
    // The newer turn already owns a live unified CoT bubble and has not finalized.
    expect(handleCotThinkingUpdate(ds, upd([think('turn 2 active')], 'om_turn2'), 'unified')).toBe(true);
    await flush();
    expect(request.mock.calls.filter(([req]) => req.method === 'POST')).toHaveLength(1);
    request.mockClear();

    // The older turn's terminal was processed before any of its own thinking created a state.
    expect(finalizeCotMessage(ds, 'om_turn1', 'completed')).toBe(false);
    // Its stale late update must be rejected: no new request and turn 2 stays the live state.
    expect(handleCotThinkingUpdate(ds, upd([think('stale turn 1')], 'om_turn1'), 'unified')).toBe(false);
    await flush();
    expect(request).not.toHaveBeenCalled();

    // The live newer turn still settles its own bubble exactly once.
    expect(finalizeCotMessage(ds, 'om_turn2', 'completed')).toBe(true);
    await flush();
    const terminalEvents = pushedEvents().filter(event => event.type === 'RUN_FINISHED');
    expect(terminalEvents).toHaveLength(1);
    expect(pushedEvents().at(-1)!.type).toBe('RUN_FINISHED');
  });

  it('unified mode 补建当前轮的早终结更新，同时把仍活跃的旧轮气泡按顶替收口', async () => {
    vi.mocked(getBot).mockReturnValue({ config: { cotEnabled: true, replyCardNativeCot: true } } as any);
    // Type-ahead admits T2 while T1 is still running: currentTurnId is T2 but
    // the single live CotState still belongs to T1.
    const ds = makeDs({ currentTurnId: 'om_turn2' });
    expect(handleCotThinkingUpdate(ds, upd([think('turn 1 live')], 'om_turn1'), 'unified')).toBe(true);
    await flush();
    expect(request.mock.calls.filter(([req]) => req.method === 'POST')).toHaveLength(1);

    // T2's terminal lands before any T2 thinking state exists (key -> earlyTerminals).
    expect(finalizeCotMessage(ds, 'om_turn2', 'completed')).toBe(false);
    // T2's own late unified update must not be swallowed by the live-T1 guard:
    // the normal replacement settles T1 as superseded, and T2's state is born
    // with the recorded terminal status so its bubble is created and closed at once.
    expect(handleCotThinkingUpdate(ds, upd([think('turn 2 late')], 'om_turn2'), 'unified')).toBe(true);
    for (let i = 0; i < 60; i++) await Promise.resolve();

    // Both timelines create one bubble and each emits exactly one RUN_FINISHED.
    expect(request.mock.calls.filter(([req]) => req.method === 'POST')).toHaveLength(2);
    const terminalEvents = pushedEvents().filter(event => event.type === 'RUN_FINISHED');
    expect(terminalEvents).toHaveLength(2);
  });

  it('unified 同 turn 较旧 dispatchAttempt 的迟到更新被拦截，活跃的较新 retry 继续收口一次', async () => {
    vi.mocked(getBot).mockReturnValue({ config: { cotEnabled: true, replyCardNativeCot: true } } as any);
    // Same turnId across attempts; the daemon's current-turn authority is the turn itself.
    const ds = makeDs({ currentTurnId: 'om_turn1' });
    // Attempt 1 finalizes before any of its thinking creates a state.
    expect(finalizeCotMessage(ds, 'om_turn1', 'completed', 1)).toBe(false);
    // Retry attempt 2 creates the live unified CoT bubble.
    expect(handleCotThinkingUpdate(ds, { ...upd([think('retry 2 live')], 'om_turn1'), dispatchAttempt: 2 }, 'unified')).toBe(true);
    await flush();
    expect(request.mock.calls.filter(([req]) => req.method === 'POST')).toHaveLength(1);
    request.mockClear();

    // The late update from the OLD attempt 1 must be swallowed: no request,
    // and the live attempt-2 state must not be retired/replaced.
    expect(handleCotThinkingUpdate(ds, { ...upd([think('stale attempt 1')], 'om_turn1'), dispatchAttempt: 1 }, 'unified')).toBe(false);
    await flush();
    expect(request).not.toHaveBeenCalled();

    // The live attempt 2 keeps accepting updates and settles exactly once.
    expect(handleCotThinkingUpdate(ds, { ...upd([think('retry 2 more')], 'om_turn1'), dispatchAttempt: 2 }, 'unified')).toBe(true);
    await flush();
    expect(finalizeCotMessage(ds, 'om_turn1', 'completed', 2)).toBe(true);
    await flush();
    const terminalEvents = pushedEvents().filter(event => event.type === 'RUN_FINISHED');
    expect(terminalEvents).toHaveLength(1);
    expect(pushedEvents().at(-1)!.type).toBe('RUN_FINISHED');
  });

  it('unified 同 turn 较新 dispatchAttempt 的早终结补建放行，旧 attempt 活跃气泡按顶替收口', async () => {
    vi.mocked(getBot).mockReturnValue({ config: { cotEnabled: true, replyCardNativeCot: true } } as any);
    const ds = makeDs({ currentTurnId: 'om_turn1' });
    // Attempt 1 owns the live bubble.
    expect(handleCotThinkingUpdate(ds, { ...upd([think('attempt 1 live')], 'om_turn1'), dispatchAttempt: 1 }, 'unified')).toBe(true);
    await flush();
    expect(request.mock.calls.filter(([req]) => req.method === 'POST')).toHaveLength(1);

    // The newer attempt 2 finalizes before its own thinking state exists.
    expect(finalizeCotMessage(ds, 'om_turn1', 'completed', 2)).toBe(false);
    // Its late update is the newer timeline: the guard must not block it;
    // attempt 1 is settled as superseded and attempt 2 补建-and-closes.
    expect(handleCotThinkingUpdate(ds, { ...upd([think('attempt 2 late')], 'om_turn1'), dispatchAttempt: 2 }, 'unified')).toBe(true);
    for (let i = 0; i < 60; i++) await Promise.resolve();

    expect(request.mock.calls.filter(([req]) => req.method === 'POST')).toHaveLength(2);
    const terminalEvents = pushedEvents().filter(event => event.type === 'RUN_FINISHED');
    expect(terminalEvents).toHaveLength(2);
  });

  it('preserves success when falling back after a failed terminal batch', async () => {
    const ds = makeDs();
    handleCotThinkingUpdate(ds, upd([think('step 1')]));
    await flush();
    request.mockImplementation(async (req: any) => {
      if (req.method === 'PUT') throw new Error('terminal update unavailable');
      return { code: 0, data: {} };
    });
    finalizeCotMessage(ds, 'om_turn1', 'completed');
    await flush();
    const complete = request.mock.calls.find(([req]) => String(req.url).includes('/message_cot/complete/'));
    expect(complete).toBeTruthy();
    expect(complete![0].params).toEqual({ message_id: 'om_cot_msg1', reason: 'done' });
  });

  it('retries successful completion after Feishu rejects the fallback', async () => {
    const ds = makeDs();
    handleCotThinkingUpdate(ds, upd([think('first')]));
    await flush();
    request.mockImplementation(async req => {
      if (req.method === 'PUT') throw new Error('terminal update unavailable');
      return { code: 123, msg: 'completion rejected' };
    });

    finalizeCotMessage(ds, 'om_turn1', 'completed');
    await flush();
    const completes = () => request.mock.calls.filter(([req]) => req.url === '/open-apis/im/v1/message_cot/complete/cot1');
    expect(completes().map(([req]) => req.params.reason)).toEqual(['done']);
    expect(existsSync(join(orphanDir, 'cot1.json'))).toBe(true);

    request.mockResolvedValue({ code: 0 });
    await sweepOrphanCotMessages('app1');
    expect(completes().map(([req]) => req.params.reason)).toEqual(['done', 'done']);
    expect(existsSync(join(orphanDir, 'cot1.json'))).toBe(false);
  });

  it('closes a bubble disabled mid-turn (push failure before terminal) at finalize', async () => {
    const ds = makeDs();
    handleCotThinkingUpdate(ds, upd([think('step 1')]));
    await flush(); // created ok
    request.mockRejectedValueOnce(new Error('network blip'));
    handleCotThinkingUpdate(ds, upd([think('step 1'), think('step 2')]));
    await flush(); // push fails → disabled, no finishStatus
    expect(finalizeCotMessage(ds, 'om_turn1', 'completed')).toBe(false);
    await flush();
    const complete = request.mock.calls.find(([req]) => String(req.url).includes('/message_cot/complete/'));
    expect(complete).toBeTruthy();
    expect(existsSync(join(orphanDir, 'cot1.json'))).toBe(false);
  });
});

describe('orphan markers & sweep (daemon restart mid-turn)', () => {
  it('writes a marker on create and removes it when the turn settles normally', async () => {
    const ds = makeDs();
    handleCotThinkingUpdate(ds, upd([think('step 1')]));
    await flush();
    expect(existsSync(join(orphanDir, 'cot1.json'))).toBe(true);
    finalizeCotMessage(ds, 'om_turn1', 'completed');
    await flush();
    expect(existsSync(join(orphanDir, 'cot1.json'))).toBe(false);
  });

  it('sweep completes leftover bubbles and consumes markers (even broken ones)', async () => {
    mkdirSync(orphanDir, { recursive: true });
    writeFileSync(join(orphanDir, 'cot_prev.json'), JSON.stringify({ larkAppId: 'app1', cotId: 'cot_prev', messageId: 'om_prev' }));
    writeFileSync(join(orphanDir, 'broken.json'), 'not json');
    await sweepOrphanCotMessages('app1');
    const complete = request.mock.calls.find(([req]) => String(req.url).includes('/message_cot/complete/cot_prev'));
    expect(complete).toBeTruthy();
    expect(complete![0].params).toEqual({ message_id: 'om_prev', reason: 'error' });
    expect(readdirSync(orphanDir)).toEqual([]);
  });

  it('sweep leaves sibling bots\' markers alone (shared dataDir, per-bot daemons)', async () => {
    mkdirSync(orphanDir, { recursive: true });
    writeFileSync(join(orphanDir, 'cot_mine.json'), JSON.stringify({ larkAppId: 'app1', cotId: 'cot_mine', messageId: 'om_mine' }));
    writeFileSync(join(orphanDir, 'cot_theirs.json'), JSON.stringify({ larkAppId: 'app_other', cotId: 'cot_theirs', messageId: 'om_theirs' }));
    await sweepOrphanCotMessages('app1');
    // Own marker: closed and consumed. Sibling's: untouched on disk, no API
    // call — its own daemon must close it (this one has no client for it).
    expect(request.mock.calls.some(([req]) => String(req.url).includes('cot_mine'))).toBe(true);
    expect(request.mock.calls.some(([req]) => String(req.url).includes('cot_theirs'))).toBe(false);
    expect(readdirSync(orphanDir)).toEqual(['cot_theirs.json']);
  });

  it('sweep is a no-op without a marker directory', async () => {
    await expect(sweepOrphanCotMessages('app1')).resolves.toBeUndefined();
    expect(request).not.toHaveBeenCalled();
  });

  it('sweep annotates the bubble as interrupted BEFORE completing it', async () => {
    mkdirSync(orphanDir, { recursive: true });
    writeFileSync(join(orphanDir, 'cot_prev.json'), JSON.stringify({ larkAppId: 'app1', cotId: 'cot_prev', messageId: 'om_prev' }));
    await sweepOrphanCotMessages('app1');
    // Order is forced by the API, not cosmetic preference: appending after a
    // complete is rejected with "COT already in terminal state", so a note
    // pushed afterwards would silently never render.
    const kinds = request.mock.calls.map(([req]) => req.method === 'PUT' ? 'note' : 'complete');
    expect(kinds).toEqual(['note', 'complete']);
    const note = pushedEvents();
    expect(note.some(e => e.type === 'REASONING_MESSAGE_CONTENT' && /重启/.test(e.content.delta))).toBe(true);
    expect(note.some(e => e.type === 'RUN_FINISHED')).toBe(false);
  });

  it('sweep still completes the bubble when the interrupted note fails', async () => {
    mkdirSync(orphanDir, { recursive: true });
    writeFileSync(join(orphanDir, 'cot_prev.json'), JSON.stringify({ larkAppId: 'app1', cotId: 'cot_prev', messageId: 'om_prev' }));
    request.mockImplementation(async (req: any) => {
      if (req.method === 'PUT') throw new Error('append boom');
      return { code: 0, data: {} };
    });
    await sweepOrphanCotMessages('app1');
    // A failed note must never strand the bubble: an unannotated closed bubble
    // beats one spinning on「执行中」forever.
    expect(request.mock.calls.some(([req]) => String(req.url).includes('/message_cot/complete/cot_prev'))).toBe(true);
    expect(readdirSync(orphanDir)).toEqual([]);
  });
});

describe('settleCotMessageForShutdown (graceful daemon restart)', () => {
  it('annotates the live bubble as interrupted and clears its marker', async () => {
    const ds = makeDs();
    handleCotThinkingUpdate(ds, upd([think('step 1')]));
    await flush();
    expect(existsSync(join(orphanDir, 'cot1.json'))).toBe(true);
    await settleCotMessageForShutdown(ds);
    const evs = pushedEvents();
    expect(evs.some(e => e.type === 'REASONING_MESSAGE_CONTENT' && /重启/.test(e.content.delta))).toBe(true);
    expect(evs.some(e => e.type === 'RUN_FINISHED')).toBe(false);
    expect(request.mock.calls.some(([req]) => req.method === 'POST'
      && String(req.url).includes('/message_cot/complete/') && req.params.reason === 'error')).toBe(true);
    // Marker cleared → the next generation's sweep must not annotate it twice.
    expect(existsSync(join(orphanDir, 'cot1.json'))).toBe(false);
  });

  it('is idempotent and never double-settles against abort/finalize', async () => {
    const ds = makeDs();
    handleCotThinkingUpdate(ds, upd([think('step 1')]));
    await flush();
    await settleCotMessageForShutdown(ds);
    const calls = request.mock.calls.length;
    await settleCotMessageForShutdown(ds);
    abortCotMessage(ds);
    finalizeCotMessage(ds, 'om_turn1', 'completed');
    await flush();
    expect(request.mock.calls.length).toBe(calls);
  });

  it('no-ops when the session never created a bubble', async () => {
    const ds = makeDs();
    await settleCotMessageForShutdown(ds);
    expect(request).not.toHaveBeenCalled();
  });

  it('leaves an already-finishing turn to its own pump (no second RUN_FINISHED)', async () => {
    // The pump may be parked on an await with its `!state.settled` check
    // already passed. Claiming the turn here would put a SECOND terminal batch
    // on the wire — the bubble would show two "finished" events.
    const ds = makeDs();
    handleCotThinkingUpdate(ds, upd([think('step 1')]));
    await flush();
    finalizeCotMessage(ds, 'om_turn1', 'completed'); // sets finishStatus; pump in flight
    await settleCotMessageForShutdown(ds);           // shutdown fires into that window
    await flush();
    const terminal = request.mock.calls.filter(([req]) =>
      req.method === 'PUT' && req.data.events.some((e: any) => e.event_type === 'RUN_FINISHED'));
    expect(terminal.length).toBe(1);
    // The pump still owns cleanup, so nothing is left spinning.
    expect(existsSync(join(orphanDir, 'cot1.json'))).toBe(false);
  });

  it('terminates a disabled bubble instead of appending to it', async () => {
    const ds = makeDs();
    request.mockImplementationOnce(async () => ({ code: 0, data: { cot_id: 'cot1', message_id: 'om_cot_msg1' } }))
      .mockImplementationOnce(async () => { throw new Error('prologue boom'); });
    handleCotThinkingUpdate(ds, upd([think('step 1')]));
    await flush();
    request.mockClear().mockImplementation(async () => ({ code: 0, data: {} }));
    await settleCotMessageForShutdown(ds);
    // Pushes are already failing for this turn — go straight to complete.
    expect(request.mock.calls.every(([req]) => req.method === 'POST')).toBe(true);
    expect(request.mock.calls.some(([req]) => String(req.url).includes('/message_cot/complete/'))).toBe(true);
  });
});

describe('abortCotMessage (worker died without turn_terminal)', () => {
  it('settles a live bubble as interrupted and clears its marker', async () => {
    const ds = makeDs();
    handleCotThinkingUpdate(ds, upd([think('step 1')]));
    await flush();
    expect(existsSync(join(orphanDir, 'cot1.json'))).toBe(true);
    abortCotMessage(ds);
    await flush();
    expect(pushedEvents().some(event => event.type === 'RUN_FINISHED')).toBe(false);
    expect(pushedEvents().some(event => event.content.delta === t('cot.worker_disconnected', {}, localeForBot('app1')))).toBe(true);
    const complete = request.mock.calls.find(([req]) => String(req.url).includes('/message_cot/complete/'));
    expect(complete?.[0].params).toEqual({ message_id: 'om_cot_msg1', reason: 'error' });
    expect(request.mock.calls.at(-1)).toBe(complete);
    expect(existsSync(join(orphanDir, 'cot1.json'))).toBe(false);
    // Idempotent: a repeat abort (or a late finalize) pushes nothing new.
    const calls = request.mock.calls.length;
    abortCotMessage(ds);
    finalizeCotMessage(ds, 'om_turn1', 'completed');
    await flush();
    expect(request.mock.calls.length).toBe(calls);
  });

  it('closes a disabled-but-created bubble via explicit complete', async () => {
    const ds = makeDs();
    handleCotThinkingUpdate(ds, upd([think('step 1')]));
    await flush();
    request.mockRejectedValueOnce(new Error('network blip'));
    handleCotThinkingUpdate(ds, upd([think('step 1'), think('step 2')]));
    await flush(); // push fails → disabled, bubble still open
    abortCotMessage(ds);
    await flush();
    const complete = request.mock.calls.find(([req]) => String(req.url).includes('/message_cot/complete/'));
    expect(complete).toBeTruthy();
    expect(existsSync(join(orphanDir, 'cot1.json'))).toBe(false);
  });

  it('is a no-op when the session has no live CoT state', () => {
    abortCotMessage(makeDs());
    expect(request).not.toHaveBeenCalled();
  });
});

describe('superseded turn (type-ahead: next turn starts before the previous one is finalized)', () => {
  it('finishes the previous live bubble as done when a newer turn\'s thinking arrives', async () => {
    const ds = makeDs();
    expect(handleCotThinkingUpdate(ds, upd([think('turn one')], 'om_t1'))).toBe(true);
    await flush();
    expect(handleCotThinkingUpdate(ds, upd([think('turn two')], 'om_t2'))).toBe(true);
    await flush();
    const evs = pushedEvents();
    const finished = evs.filter(e => e.type === 'RUN_FINISHED');
    // 旧气泡先被按 done 收尾……
    expect(finished.map(e => e.content)).toEqual([{ threadId: 's1', runId: 'om_t1', status: 'done' }]);
    // ……且收尾批次在新 turn 的 RUN_STARTED 之前落地。
    const idxFinishT1 = evs.findIndex(e => e.type === 'RUN_FINISHED' && e.content.runId === 'om_t1');
    const idxStartT2 = evs.findIndex(e => e.type === 'RUN_STARTED' && e.content.runId === 'om_t2');
    expect(idxFinishT1).toBeGreaterThan(-1);
    expect(idxStartT2).toBeGreaterThan(idxFinishT1);
    // 迟到的 t1 terminal：仍能按 turnId 找到它（返回 true），但不会再发第二个 RUN_FINISHED。
    expect(finalizeCotMessage(ds, 'om_t1', 'completed')).toBe(true);
    await flush();
    expect(pushedEvents().filter(e => e.type === 'RUN_FINISHED' && e.content.runId === 'om_t1')).toHaveLength(1);
    // 当前 turn 照常收尾。
    expect(finalizeCotMessage(ds, 'om_t2', 'completed')).toBe(true);
    await flush();
    expect(pushedEvents().filter(e => e.type === 'RUN_FINISHED').map(e => e.content.runId)).toEqual(['om_t1', 'om_t2']);
  });

  it('a superseded bubble whose pushes had failed is closed via the explicit complete endpoint', async () => {
    const ds = makeDs();
    expect(handleCotThinkingUpdate(ds, upd([think('turn one')], 'om_t1'))).toBe(true);
    await flush();
    // 第二次推送失败 → 该轮 disabled，但气泡已存在。
    request.mockImplementationOnce(async () => { throw new Error('boom'); });
    handleCotThinkingUpdate(ds, upd([think('turn one'), think('more')], 'om_t1'));
    await flush();
    handleCotThinkingUpdate(ds, upd([think('turn two')], 'om_t2'));
    await flush();
    const complete = request.mock.calls.find(([req]) => typeof req.url === 'string' && req.url.includes('/message_cot/complete/'));
    expect(complete).toBeDefined();
    expect(complete![0].params ?? complete![0].data).toMatchObject({ reason: 'error' });
  });
});

describe('starting work card and thinking publication order', () => {
  it('waits for a delayed work card before creating the bubble and preserves buffered output', async () => {
    const { trackStartingCardPublication } = await import('../src/core/starting-card-publication.js');
    const ds = makeDs();
    let finish!: () => void;
    trackStartingCardPublication(ds, new Promise<void>(resolve => { finish = resolve; }));
    handleCotThinkingUpdate(ds, upd([think('first')]));
    handleCotThinkingUpdate(ds, upd([think('first'), say('second')]));
    finalizeCotMessage(ds, 'om_turn1', 'completed');
    await flush();
    expect(request).not.toHaveBeenCalled();
    finish(); await flush(); await flush();
    expect(request.mock.calls.filter(([req]) => req.url === '/open-apis/im/v1/message_cot' && req.method === 'POST')).toHaveLength(1);
    const events = pushedEvents();
    expect(events.some(e => e.content.delta === 'second')).toBe(true);
    expect(events.some(e => e.type === 'RUN_FINISHED')).toBe(true);
  });
  it('does not let a failed card POST block thinking or another session', async () => {
    const { trackStartingCardPublication } = await import('../src/core/starting-card-publication.js');
    const ds = makeDs(), other = makeDs({session:{sessionId:'other'}});
    let reject!: (e: Error) => void;
    const post = new Promise<void>((_, r) => { reject = r; });
    trackStartingCardPublication(ds, post).catch(() => {});
    handleCotThinkingUpdate(ds, upd([think('pending')]));
    handleCotThinkingUpdate(other, upd([think('independent')], 'om_other'));
    await flush(); expect(request.mock.calls.filter(([r]) => r.method === 'POST')).toHaveLength(1);
    reject(new Error('card failed')); await flush(); await flush();
    expect(request.mock.calls.filter(([r]) => r.method === 'POST')).toHaveLength(2);
  });
  it('drops a superseded not-yet-visible bubble instead of placing it below the successor card', async () => {
    const { trackStartingCardPublication } = await import('../src/core/starting-card-publication.js');
    const ds = makeDs(); let finish!: () => void;
    trackStartingCardPublication(ds, new Promise<void>(resolve => { finish = resolve; }));
    handleCotThinkingUpdate(ds, upd([think('old')], 'om_old'));
    handleCotThinkingUpdate(ds, upd([think('new')], 'om_new'));
    finish(); await flush(); await flush();
    expect(request.mock.calls.filter(([r]) => r.method === 'POST')).toHaveLength(1);
    expect(pushedEvents().some(e => e.content.delta === 'old')).toBe(false);
    expect(pushedEvents().some(e => e.content.delta === 'new')).toBe(true);
  });
  it('follows a pending successor card started while the predecessor POST settles', async () => {
    const { trackStartingCardPublication } = await import('../src/core/starting-card-publication.js');
    const ds = makeDs(); let first!: () => void, second!: () => void;
    const a = new Promise<void>(resolve => { first = resolve; });
    const b = new Promise<void>(resolve => { second = resolve; });
    trackStartingCardPublication(ds, a.then(() => { trackStartingCardPublication(ds, b); }));
    handleCotThinkingUpdate(ds, upd([think('new')]));
    first(); await flush(); expect(request).not.toHaveBeenCalled();
    second(); await flush(); await flush();
    expect(request.mock.calls.filter(([r]) => r.method === 'POST')).toHaveLength(1);
  });
  it('keeps waiting for another card after one publication rejects', async () => {
    const { trackStartingCardPublication } = await import('../src/core/starting-card-publication.js');
    const ds = makeDs();
    let fail!: (error: Error) => void;
    let finish!: () => void;
    const first = trackStartingCardPublication(ds, new Promise<void>((_, reject) => { fail = reject; }));
    trackStartingCardPublication(ds, new Promise<void>(resolve => { finish = resolve; }));
    handleCotThinkingUpdate(ds, upd([think('buffered')]));
    fail(new Error('first card failed'));
    await expect(first).rejects.toThrow('first card failed');
    await flush();
    expect(request).not.toHaveBeenCalled();
    finish(); await flush(); await flush();
    expect(request.mock.calls.filter(([req]) => req.method === 'POST')).toHaveLength(1);
    expect(pushedEvents().some(event => event.content.delta === 'buffered')).toBe(true);
  });
  it('does not publish a stopped turn after its pending card finishes', async () => {
    const { trackStartingCardPublication } = await import('../src/core/starting-card-publication.js');
    const ds = makeDs();
    let finish!: () => void;
    trackStartingCardPublication(ds, new Promise<void>(resolve => { finish = resolve; }));
    handleCotThinkingUpdate(ds, upd([think('cancelled')]));
    abortCotMessage(ds);
    finish(); await flush(); await flush();
    expect(request).not.toHaveBeenCalled();
  });
  it('drops a predecessor when the current turn changes before its next thinking update', async () => {
    const { trackStartingCardPublication } = await import('../src/core/starting-card-publication.js');
    const ds = makeDs({ currentTurnId: 'om_turn1' });
    let finish!: () => void;
    trackStartingCardPublication(ds, new Promise<void>(resolve => { finish = resolve; }));
    handleCotThinkingUpdate(ds, upd([think('old')]));
    ds.currentTurnId = 'om_turn2';
    finish(); await flush(); await flush();
    expect(request).not.toHaveBeenCalled();
  });
  it('bounds a stuck card without blocking turn settlement or publishing a detached bubble', async () => {
    const { trackStartingCardPublication } = await import('../src/core/starting-card-publication.js');
    vi.useFakeTimers();
    try {
      const ds = makeDs(); let finish!: () => void;
      trackStartingCardPublication(ds, new Promise<void>(resolve => { finish = resolve; }));
      handleCotThinkingUpdate(ds, upd([think('buffered')]));
      await vi.advanceTimersByTimeAsync(15_000);
      expect(request).not.toHaveBeenCalled();
      finish(); await flush();
      expect(request).not.toHaveBeenCalled();
    } finally { vi.useRealTimers(); }
  });
});


describe('CoT stop policy', () => {
  function stopPolicy() {
    vi.mocked(getBot).mockReturnValue({ config: { cotEnabled: true, topicUnavailablePolicy: 'stop' } } as any);
    let unavailable = false;
    request.mockImplementation(async (req: any) => {
      if (req.method === 'GET') {
        const id = req.url.split('/').at(-1);
        return { code: 0, data: { items: [{ message_id: id, deleted: id === 'om_root1' && unavailable,
          ...(id === 'om_cot_msg1' ? { root_id: 'om_root1' } : {}) }] } };
      }
      if (req.method === 'POST' && req.url === '/open-apis/im/v1/message_cot') {
        return { code: 0, data: { cot_id: 'cot1', message_id: 'om_cot_msg1' } };
      }
      return { code: 0, data: {} };
    });
    return (value: boolean) => { unavailable = value; };
  }
  it.each(['legacy', 'stop'] as const)('limits strict business-response handling to the %s policy', async policy => {
    stopPolicy();
    vi.mocked(getBot).mockReturnValue({ config: { cotEnabled: true, topicUnavailablePolicy: policy } } as any);
    const ds = makeDs(); handleCotThinkingUpdate(ds, upd([think('first')]));
    await vi.waitFor(() => expect(pushedEvents().some(e => e.content.delta === 'first')).toBe(true));
    const original = request.getMockImplementation()!;
    request.mockImplementation(async (req: any) => req.method === 'GET'
      ? original(req) : { code: 230011, msg: 'withdrawn' });
    handleCotThinkingUpdate(ds, upd([think('first'), think('next')]));
    if (policy === 'stop') {
      await vi.waitFor(() => expect(handleCotThinkingUpdate(ds, upd([think('first'), think('next')]))).toBe(false));
    } else {
      await flush();
      expect(handleCotThinkingUpdate(ds, upd([think('first'), think('next')]))).toBe(true);
    }
    await settleCotMessageForShutdown(ds);
    expect(existsSync(join(orphanDir, 'cot1.json'))).toBe(policy === 'stop');
    if (policy === 'legacy') expect(request.mock.calls.some(([r]) => r.method === 'GET')).toBe(false);
  });

  it.each([
    ['completed', 'done'],
    ['failed', 'error'],
  ] as const)('uses the %s turn outcome after Feishu rejects a progress update', async (status, reason) => {
    stopPolicy();
    const ds = makeDs({ session: { cliId: 'claude-code', backendType: 'tmux' } });
    handleCotThinkingUpdate(ds, upd([think('first')]));
    await vi.waitFor(() => expect(pushedEvents().some(e => e.content.delta === 'first')).toBe(true));

    const original = request.getMockImplementation()!;
    request.mockImplementation(async req => req.method === 'PUT' ? { code: 123, msg: 'append rejected' } : original(req));
    const next = upd([think('first'), think('second')]);
    handleCotThinkingUpdate(ds, next);
    await vi.waitFor(() => expect(handleCotThinkingUpdate(ds, next)).toBe(false));

    const completes = () => request.mock.calls.filter(([req]) => req.url === '/open-apis/im/v1/message_cot/complete/cot1');
    expect(completes()).toHaveLength(0);
    finalizeCotMessage(ds, 'om_turn1', status);
    await vi.waitFor(() => expect(existsSync(join(orphanDir, 'cot1.json'))).toBe(false));
    expect(completes().map(([req]) => req.params)).toEqual([{ message_id: 'om_cot_msg1', reason }]);

    finalizeCotMessage(ds, 'om_turn1', status);
    await flush();
    expect(completes()).toHaveLength(1);
  });

  it('does not create a thinking bubble for a withdrawn source topic', async () => {
    const unavailable = stopPolicy(); unavailable(true);
    const ds = makeDs(); handleCotThinkingUpdate(ds, upd([think('private')]));
    await vi.waitFor(() => expect(handleCotThinkingUpdate(ds, upd([think('private')]))).toBe(false));
    expect(request.mock.calls.every(([req]) => req.method === 'GET')).toBe(true);
    expect(existsSync(orphanDir)).toBe(false);
  });
  it('blocks append and completion and retains the marker until the original topic can be observed', async () => {
    const unavailable = stopPolicy(); const ds = makeDs();
    handleCotThinkingUpdate(ds, upd([think('first')]));
    await vi.waitFor(() => expect(pushedEvents().some(e => e.content.delta === 'first')).toBe(true));
    unavailable(true); request.mockClear();
    handleCotThinkingUpdate(ds, upd([think('first'), think('second')]));
    await vi.waitFor(() => expect(handleCotThinkingUpdate(ds, upd([think('first'), think('second')]))).toBe(false));
    await settleCotMessageForShutdown(ds);
    expect(request.mock.calls.every(([req]) => req.method === 'GET')).toBe(true);
    expect(existsSync(join(orphanDir, 'cot1.json'))).toBe(true);
    await sweepOrphanCotMessages('app1');
    expect(existsSync(join(orphanDir, 'cot1.json'))).toBe(true);
    expect(request.mock.calls.every(([req]) => req.method === 'GET')).toBe(true);
    unavailable(false); request.mockClear(); await sweepOrphanCotMessages('app1');
    expect(request.mock.calls.filter(([req]) => req.method !== 'GET').map(([req]) => req.method)).toEqual(['PUT', 'POST']);
    expect(existsSync(join(orphanDir, 'cot1.json'))).toBe(false);
  });
  it('does not degrade an unproven thread anchor to a top-level bubble', async () => {
    stopPolicy(); const ds = makeDs({ session: { rootMessageId: 'unproven-thread' } });
    handleCotThinkingUpdate(ds, upd([think('private')], 'scheduled'));
    await vi.waitFor(() => expect(handleCotThinkingUpdate(ds, upd([think('private')], 'scheduled'))).toBe(false));
    expect(request).not.toHaveBeenCalled();
  });
  it('does not consume the recovery marker when a write loses the race after a successful check', async () => {
    stopPolicy(); const ds = makeDs();
    handleCotThinkingUpdate(ds, upd([think('first')]));
    await vi.waitFor(() => expect(pushedEvents().some(e => e.content.delta === 'first')).toBe(true));
    const original = request.getMockImplementation()!;
    request.mockImplementation(async (req: any) => req.method === 'GET'
      ? original(req) : { code: 230011, msg: 'withdrawn' });
    await settleCotMessageForShutdown(ds);
    expect(existsSync(join(orphanDir, 'cot1.json'))).toBe(true);
  });

  it('keeps an orphan marker when the provider reports withdrawal after the root lookup', async () => {
    stopPolicy(); mkdirSync(orphanDir, { recursive: true });
    writeFileSync(join(orphanDir, 'cot1.json'), JSON.stringify({ larkAppId: 'app1', cotId: 'cot1', messageId: 'om_cot_msg1' }));
    const original = request.getMockImplementation()!;
    request.mockImplementation(async (req: any) => req.method === 'GET'
      ? original(req) : { code: 230011, msg: 'withdrawn' });
    await sweepOrphanCotMessages('app1');
    expect(existsSync(join(orphanDir, 'cot1.json'))).toBe(true);
    expect(request.mock.calls.filter(([req]) => req.method !== 'GET').map(([req]) => req.method)).toEqual(['PUT']);
  });

  it('brackets interleaved thinking and text with REASONING_START/END and mounts tools to the latest parent', async () => {
    const ds = makeDs();
    handleCotThinkingUpdate(ds, upd([
      think('先分析问题'),
      say('我先查看构建脚本'),
      { kind: 'tool_call', id: 't1', name: 'Read', args: '{"file_path":"package.json"}' },
      { kind: 'tool_result', id: 't1', result: '{}' },
      think('再确认依赖关系'),
    ]));
    await flush();
    finalizeCotMessage(ds, 'om_turn1', 'completed');
    await flush();

    const events = pushedEvents();
    const types = events.map(e => e.type);
    expect(types).toEqual([
      'RUN_STARTED',
      'REASONING_START',
      'REASONING_MESSAGE_START',
      'REASONING_MESSAGE_CONTENT',
      'REASONING_MESSAGE_END',
      'REASONING_END',
      'TEXT_MESSAGE_START',
      'TEXT_MESSAGE_CONTENT',
      'TEXT_MESSAGE_END',
      'TOOL_CALL_START',
      'TOOL_CALL_ARGS',
      'TOOL_CALL_END',
      'TOOL_CALL_RESULT',
      'REASONING_START',
      'REASONING_MESSAGE_START',
      'REASONING_MESSAGE_CONTENT',
      'REASONING_MESSAGE_END',
      'REASONING_END',
      'RUN_FINISHED',
    ]);
    const textStart = events.find(e => e.type === 'TEXT_MESSAGE_START')!;
    const toolStart = events.find(e => e.type === 'TOOL_CALL_START')!;
    expect(toolStart.content.parentMessageId).toBe(textStart.content.messageId);
  });

  it('sanitizes local addresses in exposed TEXT_MESSAGE_CONTENT deltas', async () => {
    const ds = makeDs({ workingDir: '/custom/project' });
    handleCotThinkingUpdate(ds, upd([
      say('正在查看 /Users/alice/secret/config.ts 和 http://localhost:3000/status'),
    ]));
    await flush();
    const delta = pushedEvents().find(e => e.type === 'TEXT_MESSAGE_CONTENT')!.content.delta;
    expect(delta).not.toContain('/Users/alice/secret/config.ts');
    expect(delta).not.toContain('http://localhost:3000/status');
  });

  it('chunks oversized text deltas under Feishu 4096-byte event ceiling without splitting surrogate pairs', async () => {
    const ds = makeDs();
    const longText = '进度更新🚀'.repeat(900); // > 8KB UTF-8, includes 4-byte emoji surrogate pairs
    handleCotThinkingUpdate(ds, upd([say(longText)]));
    await flush();
    const putEvents = request.mock.calls
      .filter(([req]) => req.method === 'PUT')
      .flatMap(([req]) => req.data.events as Array<{ event_type: string; content: string }>);
    const contentEvents = putEvents.filter(e => e.event_type === 'TEXT_MESSAGE_CONTENT');
    expect(contentEvents.length).toBeGreaterThan(1);
    for (const ev of contentEvents) {
      expect(Buffer.byteLength(ev.content, 'utf8')).toBeLessThanOrEqual(4096);
    }
    const reassembled = contentEvents.map(e => JSON.parse(e.content).delta).join('');
    expect(reassembled).toBe(longText);
  });

  it('filters bridge sentinels from text entries and avoids creating an empty bubble for sentinel-only batches', async () => {
    const ds = makeDs();
    expect(handleCotThinkingUpdate(ds, upd([say('BOTMUX_NOTHING_TO_SEND')]))).toBe(false);
    expect(handleCotThinkingUpdate(ds, upd([say('BOTMUX_NO_REPLY\n\nBOTMUX_NOTHING_TO_SEND')]))).toBe(false);
    await flush();
    expect(request).not.toHaveBeenCalled();

    // Mixed prose + trailing sentinel keeps only the prose.
    expect(handleCotThinkingUpdate(ds, upd([say('已检查完毕\n\nBOTMUX_NOTHING_TO_SEND')]))).toBe(true);
    await flush();
    const deltas = pushedEvents().filter(e => e.type === 'TEXT_MESSAGE_CONTENT').map(e => e.content.delta);
    expect(deltas).toEqual(['已检查完毕']);
  });

  it('strips stacked trailing memory citations and citation-before-sentinel from CoT text entries (#5562)', async () => {
    const oai = '<oai-mem-citation>\n<citation_entries>MEMORY.md:10</citation_entries>\n<rollout_ids>1</rollout_ids>\n</oai-mem-citation>';
    const trae = '<trae-mem-citation>\n<citation_entries>MEMORY.md:12</citation_entries>\n<rollout_ids>2</rollout_ids>\n</trae-mem-citation>';

    const ds = makeDs();
    // Citation before sentinel leaves no visible prose and creates no bubble.
    expect(handleCotThinkingUpdate(ds, upd([say(`${trae}\n\nBOTMUX_NOTHING_TO_SEND`)]))).toBe(false);
    await flush();
    expect(request).not.toHaveBeenCalled();

    // Stacked citations and citation-before-sentinel after prose leave only clean prose.
    expect(handleCotThinkingUpdate(ds, upd([
      say(`步骤一完成\n\n${oai}\n${trae}`),
      say(`步骤二完成\n\n${trae}\n\nBOTMUX_NOTHING_TO_SEND`),
    ]))).toBe(true);
    await flush();
    const deltas = pushedEvents().filter(e => e.type === 'TEXT_MESSAGE_CONTENT').map(e => e.content.delta);
    expect(deltas).toEqual(['步骤一完成', '步骤二完成']);
  });

  it('creates no CoT bubble and no orphan marker for a thinking-only turn when cotShowThinking is false', async () => {
    vi.mocked(getBot).mockReturnValue({ config: { cotEnabled: true, cotShowThinking: false } } as any);
    const ds = makeDs();
    expect(handleCotThinkingUpdate(ds, upd([think('内部推理 1')]))).toBe(false);
    expect(handleCotThinkingUpdate(ds, upd([think('内部推理 1'), think('内部推理 2')]))).toBe(false);
    expect(finalizeCotMessage(ds, 'om_turn1', 'completed')).toBe(false);
    await flush();
    expect(request).not.toHaveBeenCalled();
    expect(existsSync(orphanDir)).toBe(false);
  });

  it('defers bubble creation until a non-thinking entry arrives and omits placeholder reasoning when cotShowThinking is false', async () => {
    vi.mocked(getBot).mockReturnValue({ config: { cotEnabled: true, cotShowThinking: false } } as any);
    const ds = makeDs();
    expect(handleCotThinkingUpdate(ds, upd([think('先想一下')]))).toBe(false);
    expect(request).not.toHaveBeenCalled();

    expect(handleCotThinkingUpdate(ds, upd([
      think('先想一下'),
      { kind: 'tool_call', id: 'c1', name: 'Bash', args: '{"command":"ls"}' },
      { kind: 'tool_result', id: 'c1', result: 'ok' },
      think('再想一下'),
      say('已完成目录扫描'),
    ]))).toBe(true);
    await flush();
    finalizeCotMessage(ds, 'om_turn1', 'completed');
    await flush();

    const events = pushedEvents();
    expect(events.some(e => e.type.startsWith('REASONING_'))).toBe(false);
    const toolStart = events.find(e => e.type === 'TOOL_CALL_START')!;
    expect(toolStart.content.parentMessageId).toBeUndefined();
    expect(events.filter(e => e.type === 'TEXT_MESSAGE_CONTENT').map(e => e.content.delta)).toEqual(['已完成目录扫描']);
    expect(events.at(-1)?.type).toBe('RUN_FINISHED');
  });

  it('skips new thinking entries without empty PUT calls when cotShowThinking is toggled off mid-turn', async () => {
    const cfg: any = { cotEnabled: true, cotShowThinking: true };
    vi.mocked(getBot).mockImplementation(() => ({ config: cfg }) as any);
    const ds = makeDs();
    handleCotThinkingUpdate(ds, upd([say('第一步')]));
    await flush();
    const putCountBefore = request.mock.calls.filter(([req]) => req.method === 'PUT').length;

    cfg.cotShowThinking = false;
    handleCotThinkingUpdate(ds, upd([say('第一步'), think('隐藏推理')]));
    await flush();
    const putCountAfter = request.mock.calls.filter(([req]) => req.method === 'PUT').length;
    expect(putCountAfter).toBe(putCountBefore);

    finalizeCotMessage(ds, 'om_turn1', 'completed');
    await flush();
    expect(pushedEvents().at(-1)?.type).toBe('RUN_FINISHED');
  });

  it('redacts local addresses across chunk boundaries and keeps post-redaction chunks under 4096 bytes', async () => {
    const ds = makeDs({ workingDir: '/custom/project' });
    // Put a local URL right across the 3600-byte split point, plus repeated short paths that expand when redacted.
    const prefix = `${'a'.repeat(3570)} `;
    const straddling = `${prefix}http://localhost:3000/boundary-secret ` + '/tmp/x '.repeat(80);
    handleCotThinkingUpdate(ds, upd([say(straddling)]));
    await flush();
    const putEvents = request.mock.calls
      .filter(([req]) => req.method === 'PUT')
      .flatMap(([req]) => req.data.events as Array<{ event_type: string; content: string }>);
    const contentEvents = putEvents.filter(e => e.event_type === 'TEXT_MESSAGE_CONTENT');
    expect(contentEvents.length).toBeGreaterThan(1);
    for (const ev of contentEvents) {
      expect(Buffer.byteLength(ev.content, 'utf8')).toBeLessThanOrEqual(4096);
    }
    const joined = contentEvents.map(e => JSON.parse(e.content).delta).join('');
    expect(joined).not.toContain('http://localhost:3000/boundary-secret');
    expect(joined).not.toContain('/tmp/x');
  });

  it('preserves literal BOTMUX_NOTHING_TO_SEND in adopt mode', async () => {
    const ds = makeDs({ session: { adoptedFrom: { tmuxTarget: 'ext:0.0' } } });
    expect(handleCotThinkingUpdate(ds, upd([say('BOTMUX_NOTHING_TO_SEND')]))).toBe(true);
    await flush();
    expect(pushedEvents().filter(e => e.type === 'TEXT_MESSAGE_CONTENT').map(e => e.content.delta))
      .toEqual(['BOTMUX_NOTHING_TO_SEND']);
  });

  it('brackets interrupted notice with REASONING_START/END during shutdown and worker disconnect when reasoning span is closed', async () => {
    const ds1 = makeDs();
    handleCotThinkingUpdate(ds1, upd([say('正在扫描')]));
    await flush();
    await settleCotMessageForShutdown(ds1);
    const ev1 = pushedEvents();
    const shutdownStart = ev1.findIndex(e => e.type === 'REASONING_START');
    const shutdownEnd = ev1.findIndex(e => e.type === 'REASONING_END');
    expect(shutdownStart).toBeGreaterThan(-1);
    expect(shutdownEnd).toBeGreaterThan(shutdownStart);

    request.mockClear();
    const ds2 = makeDs();
    handleCotThinkingUpdate(ds2, upd([say('正在扫描')]));
    await flush();
    abortCotMessage(ds2);
    await flush();
    const ev2 = pushedEvents();
    const abortStart = ev2.findIndex(e => e.type === 'REASONING_START');
    const abortEnd = ev2.findIndex(e => e.type === 'REASONING_END');
    expect(abortStart).toBeGreaterThan(-1);
    expect(abortEnd).toBeGreaterThan(abortStart);
  });

  it('keeps the unified prepareCotMessageBeforeReply ordering barrier when cotShowThinking is false while skipping thinking entries', async () => {
    vi.mocked(getBot).mockReturnValue({ config: { cotEnabled: true, replyCardNativeCot: true, cotShowThinking: false } } as any);
    const ds = makeDs();
    const active = await prepareCotMessageBeforeReply(ds, { turnId: 'om_turn1' });
    expect(active).toBe(true);
    handleCotThinkingUpdate(ds, upd([think('内部推理'), say('公开进度')]), 'unified');
    await flush();
    const events = pushedEvents();
    expect(events.some(e => e.type.startsWith('REASONING_'))).toBe(false);
    expect(events.filter(e => e.type === 'TEXT_MESSAGE_CONTENT').map(e => e.content.delta)).toEqual(['公开进度']);
  });
});

describe('AG-UI event ordering and tool call parent binding', () => {
  it('assigns strictly monotonic timestamps across a same-millisecond batch and full turn lifecycle', async () => {
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(1_700_000_000_000);
    try {
      const ds = makeDs();
      handleCotThinkingUpdate(ds, upd([
        say('先跑 codemode 检查状态'),
        { kind: 'tool_call', id: 'cm_1', name: 'codemode', args: '{"code":"return 1"}' },
        { kind: 'tool_result', id: 'cm_1', result: '1' },
      ]));
      await flush();
      finalizeCotMessage(ds, 'om_turn1', 'completed');
      await flush();

      const events = pushedEvents();
      expect(events.map(e => e.type)).toEqual([
        'RUN_STARTED',
        'TEXT_MESSAGE_START',
        'TEXT_MESSAGE_CONTENT',
        'TEXT_MESSAGE_END',
        'TOOL_CALL_START',
        'TOOL_CALL_ARGS',
        'TOOL_CALL_END',
        'TOOL_CALL_RESULT',
        'RUN_FINISHED',
      ]);
      for (let i = 1; i < events.length; i++) {
        expect(events[i].timestamp).toBeGreaterThan(events[i - 1].timestamp);
      }
      // Reversing and sorting by timestamp alone must recover the exact wire sequence.
      const reordered = [...events].reverse().sort((a, b) => a.timestamp - b.timestamp);
      expect(reordered.map(e => e.type)).toEqual(events.map(e => e.type));
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('propagates parentMessageId across all TOOL_CALL_* events and keeps cross-batch tool_result bound to its originating text node', async () => {
    const ds = makeDs();
    const batch1 = [
      say('第一步'),
      { kind: 'tool_call', id: 'c1', name: 'codemode', args: '{"code":"step1()"}' },
    ];
    handleCotThinkingUpdate(ds, upd(batch1));
    await flush();

    const batch2 = [
      ...batch1,
      say('第二步'),
      { kind: 'tool_result', id: 'c1', result: 'ok' },
    ];
    handleCotThinkingUpdate(ds, upd(batch2));
    await flush();

    const events = pushedEvents();
    const textStarts = events.filter(e => e.type === 'TEXT_MESSAGE_START');
    expect(textStarts).toHaveLength(2);
    const firstTextId = textStarts[0].content.messageId;
    const secondTextId = textStarts[1].content.messageId;
    expect(firstTextId).not.toBe(secondTextId);

    const toolEvents = events.filter(e => e.type.startsWith('TOOL_CALL_') && e.content.toolCallId === 'c1');
    expect(toolEvents.map(e => e.type)).toEqual([
      'TOOL_CALL_START',
      'TOOL_CALL_ARGS',
      'TOOL_CALL_END',
      'TOOL_CALL_RESULT',
    ]);
    for (const event of toolEvents) {
      expect(event.content.parentMessageId).toBe(firstTextId);
    }
    const toolEnd = toolEvents.find(e => e.type === 'TOOL_CALL_END')!;
    expect(toolEnd.content.status).toBeUndefined();
    const toolResult = toolEvents.find(e => e.type === 'TOOL_CALL_RESULT')!;
    expect(toolResult.content.status).toBe('done');
  });

  it('emits AG-UI compliant sequence for cotShowThinking=false with hidden thinking, narration, and fast codemode call/result', async () => {
    vi.mocked(getBot).mockReturnValue({ config: { cotEnabled: true, cotShowThinking: false } } as any);
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(1_700_000_000_500);
    try {
      const ds = makeDs();
      handleCotThinkingUpdate(ds, upd([
        think('内部推理步骤'),
        say('先用 codemode 核对当前状态'),
        { kind: 'tool_call', id: 'cm_fast', name: 'codemode', args: '{"code":"status()"}' },
        { kind: 'tool_result', id: 'cm_fast', result: 'healthy' },
      ]));
      await flush();
      finalizeCotMessage(ds, 'om_turn1', 'completed');
      await flush();

      const events = pushedEvents();
      expect(events.some(e => e.type.startsWith('REASONING_'))).toBe(false);
      expect(events.map(e => e.type)).toEqual([
        'RUN_STARTED',
        'TEXT_MESSAGE_START',
        'TEXT_MESSAGE_CONTENT',
        'TEXT_MESSAGE_END',
        'TOOL_CALL_START',
        'TOOL_CALL_ARGS',
        'TOOL_CALL_END',
        'TOOL_CALL_RESULT',
        'RUN_FINISHED',
      ]);
      for (let i = 1; i < events.length; i++) {
        expect(events[i].timestamp).toBeGreaterThan(events[i - 1].timestamp);
      }
      const textId = events.find(e => e.type === 'TEXT_MESSAGE_START')!.content.messageId;
      for (const event of events.filter(e => e.type.startsWith('TOOL_CALL_'))) {
        expect(event.content.parentMessageId).toBe(textId);
      }
      expect(events.find(e => e.type === 'TOOL_CALL_END')!.content.status).toBeUndefined();
      expect(events.find(e => e.type === 'TOOL_CALL_RESULT')!.content.status).toBe('done');
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('omits parentMessageId on all TOOL_CALL_* events when cotShowThinking is false and no preceding text exists', async () => {
    vi.mocked(getBot).mockReturnValue({ config: { cotEnabled: true, cotShowThinking: false } } as any);
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(1_700_000_001_000);
    try {
      const ds = makeDs();
      handleCotThinkingUpdate(ds, upd([
        { kind: 'tool_call', id: 'np_1', name: 'codemode', args: '{"code":"1"}' },
        { kind: 'tool_result', id: 'np_1', result: '1' },
      ]));
      await flush();

      const events = pushedEvents();
      for (let i = 1; i < events.length; i++) {
        expect(events[i].timestamp).toBeGreaterThan(events[i - 1].timestamp);
      }
      const toolEvents = events.filter(e => e.type.startsWith('TOOL_CALL_'));
      expect(toolEvents.map(e => e.type)).toEqual([
        'TOOL_CALL_START',
        'TOOL_CALL_ARGS',
        'TOOL_CALL_END',
        'TOOL_CALL_RESULT',
      ]);
      for (const event of toolEvents) {
        expect('parentMessageId' in event.content).toBe(false);
      }
      expect(toolEvents.find(e => e.type === 'TOOL_CALL_RESULT')!.content.status).toBe('done');
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('shows codemode script preview in title and renders script + output blocks in TOOL_CALL_RESULT without mis-tagging output language', async () => {
    const ds = makeDs();
    const script = 'const file = "config.ts";\nreturn { ok: true, file }; // config.ts';
    handleCotThinkingUpdate(ds, upd([
      say('执行 codemode 检查'),
      { kind: 'tool_call', id: 'cm_vis', name: 'codemode', args: JSON.stringify({ code: script }) },
      { kind: 'tool_result', id: 'cm_vis', result: '{"ok":true,"file":"config.ts"}' },
    ]));
    await flush();

    const events = pushedEvents();
    const start = events.find(e => e.type === 'TOOL_CALL_START' && e.content.toolCallId === 'cm_vis')!;
    expect(start.content.title).toContain('const file = "config.ts"; return { ok: true, file };');
    const result = events.find(e => e.type === 'TOOL_CALL_RESULT' && e.content.toolCallId === 'cm_vis')!;
    expect(result.content.status).toBe('done');
    expect(JSON.parse(result.content.content)).toEqual([
      { type: 'code', language: 'javascript', code: script },
      { type: 'code', code: '{"ok":true,"file":"config.ts"}' },
    ]);
  });

  it('shows only the javascript script block when codemode returns empty output while preserving done status', async () => {
    const ds = makeDs();
    const script = 'await ping();';
    handleCotThinkingUpdate(ds, upd([
      { kind: 'tool_call', id: 'cm_empty', name: 'codemode', args: JSON.stringify({ code: script }) },
      { kind: 'tool_result', id: 'cm_empty', result: '' },
    ]));
    await flush();

    const result = pushedEvents().find(e => e.type === 'TOOL_CALL_RESULT' && e.content.toolCallId === 'cm_empty')!;
    expect(result.content.status).toBe('done');
    expect(JSON.parse(result.content.content)).toEqual({
      type: 'code',
      language: 'javascript',
      code: script,
    });
  });

  it('does not infer output language from a code/comment subject that merely ends in an extension', async () => {
    // Negative: the global `code` subject field can be a script whose trailing
    // comment mentions `agent.py` (with or without a space after #); stdout must
    // not be tagged python. Source-field distinction: only path fields count.
    for (const code of ['# see agent.py', '#agent.py', 'const x = 1 // script.py']) {
      const dsCode = makeDs();
      const id = `code_${code.length}`;
      handleCotThinkingUpdate(dsCode, upd([
        { kind: 'tool_call', id, name: 'run_code', args: JSON.stringify({ code }) },
        { kind: 'tool_result', id, result: 'ok' },
      ]));
      await flush();
      const codeResult = pushedEvents().find(e => e.type === 'TOOL_CALL_RESULT' && e.content.toolCallId === id)!;
      const codeBlock = JSON.parse(codeResult.content.content);
      expect(codeBlock.language, `code=${code}`).toBeUndefined();
      expect(codeBlock.code).toBe('ok');
    }

    // Positive controls: genuine path fields name the language, including a
    // path that contains spaces.
    const dsPath = makeDs();
    handleCotThinkingUpdate(dsPath, upd([
      { kind: 'tool_call', id: 'write_py', name: 'Write', args: JSON.stringify({ file_path: '/repo/my file.py', content: 'print(1)' }) },
      { kind: 'tool_result', id: 'write_py', result: 'written' },
    ]));
    await flush();
    const pathResult = pushedEvents().find(e => e.type === 'TOOL_CALL_RESULT' && e.content.toolCallId === 'write_py')!;
    expect(JSON.parse(pathResult.content.content).language).toBe('python');
  });

  it('preserves language for a truncated long path via the full subject and for a bare path arg', async () => {
    // Compat: a >600-char path cuts the args JSON but the transcript supplied
    // the full subject; the extension must still resolve (regression in a393).
    const longPath = `/root/iserver/botmux/src/${'very/deep/nested/directory/structure/that/goes/on/'.repeat(14)}module.ts`;
    expect(longPath.length).toBeGreaterThan(600);
    const dsLong = makeDs();
    handleCotThinkingUpdate(dsLong, upd([
      { kind: 'tool_call', id: 'long', name: 'Read', args: `{"file_path":"${longPath}`, subject: longPath },
      { kind: 'tool_result', id: 'long', result: 'export const x = 1;' },
    ]));
    await flush();
    const longBlock = JSON.parse(pushedEvents().find(e => e.type === 'TOOL_CALL_RESULT' && e.content.toolCallId === 'long')!.content.content);
    expect(longBlock.language).toBe('typescript');

    // Bare non-JSON path argument (legacy) still highlights.
    const dsBare = makeDs();
    handleCotThinkingUpdate(dsBare, upd([
      { kind: 'tool_call', id: 'bare', name: 'Read', args: '/repo/bare.py' },
      { kind: 'tool_result', id: 'bare', result: 'ok' },
    ]));
    await flush();
    const bareBlock = JSON.parse(pushedEvents().find(e => e.type === 'TOOL_CALL_RESULT' && e.content.toolCallId === 'bare')!.content.content);
    expect(bareBlock.language).toBe('python');
  });

  it('recovers codemode script from truncated JSON args including escaped backslashes and ignores malformed fragments', async () => {
    const ds = makeDs();
    handleCotThinkingUpdate(ds, upd([
      { kind: 'tool_call', id: 'cm_trunc', name: 'codemode', args: '{"code":"const a = 1;\\nconsole.log(\\"hi\\");\\nreturn a…' },
      { kind: 'tool_result', id: 'cm_trunc', result: '1' },
      { kind: 'tool_call', id: 'cm_slash', name: 'codemode', args: '{"code":"const p = \\"a\\\\u12\\"\\\\…' },
      { kind: 'tool_result', id: 'cm_slash', result: 'ok' },
      { kind: 'tool_call', id: 'cm_broken', name: 'codemode', args: '{"code":' },
      { kind: 'tool_result', id: 'cm_broken', result: 'done' },
      { kind: 'tool_call', id: 'cm_exec_broken', name: 'codemode_exec', args: '{"code":' },
      { kind: 'tool_result', id: 'cm_exec_broken', result: 'plain' },
    ]));
    await flush();

    const truncResult = pushedEvents().find(e => e.type === 'TOOL_CALL_RESULT' && e.content.toolCallId === 'cm_trunc')!;
    expect(JSON.parse(truncResult.content.content)).toEqual([
      { type: 'code', language: 'javascript', code: 'const a = 1;\nconsole.log("hi");\nreturn a…' },
      { type: 'code', code: '1' },
    ]);

    const slashResult = pushedEvents().find(e => e.type === 'TOOL_CALL_RESULT' && e.content.toolCallId === 'cm_slash')!;
    expect(JSON.parse(slashResult.content.content)).toEqual([
      { type: 'code', language: 'javascript', code: 'const p = "a\\u12"\\…' },
      { type: 'code', code: 'ok' },
    ]);

    const brokenResult = pushedEvents().find(e => e.type === 'TOOL_CALL_RESULT' && e.content.toolCallId === 'cm_broken')!;
    expect(JSON.parse(brokenResult.content.content)).toEqual({ type: 'code', code: 'done' });
    expect(brokenResult.content.content).not.toContain('{"code":');

    const execBrokenResult = pushedEvents().find(e => e.type === 'TOOL_CALL_RESULT' && e.content.toolCallId === 'cm_exec_broken')!;
    expect(JSON.parse(execBrokenResult.content.content)).toEqual({ type: 'code', code: 'plain' });
  });

  it('omits both codemode script and output when thinkingCardToolResult is false', async () => {
    vi.mocked(getBot).mockReturnValue({ config: { cotEnabled: true, thinkingCardToolResult: false } } as any);
    const ds = makeDs();
    handleCotThinkingUpdate(ds, upd([
      { kind: 'tool_call', id: 'cm_priv', name: 'codemode', args: JSON.stringify({ code: 'const secret = "top-secret-script";' }) },
      { kind: 'tool_result', id: 'cm_priv', result: 'top-secret-output' },
    ]));
    await flush();

    const result = pushedEvents().find(e => e.type === 'TOOL_CALL_RESULT' && e.content.toolCallId === 'cm_priv')!;
    expect(result.content.status).toBe('done');
    expect(JSON.parse(result.content.content)).toEqual({
      type: 'text',
      text: t('cot.tool.result_done', undefined, localeForBot('app1')),
    });
    expect(result.content.content).not.toContain('top-secret-script');
    expect(result.content.content).not.toContain('top-secret-output');
  });

  it('redacts local addresses in codemode script and output and keeps serialized events under 4096 bytes', async () => {
    const ds = makeDs({ workingDir: '/custom/project' });
    const hugeScript = [
      'const url = "http://localhost:3000/internal";',
      'const secret = "/Users/alice/secret.env";',
      ...Array.from({ length: 65 }, (_, i) => `const 中文变量_${i} = "测试🚀\\"行${i}\\" /tmp/secret_${i}";`),
      'return url;',
    ].join('\n');
    const hugeResult = [
      '/etc/shadow',
      ...Array.from({ length: 50 }, (_, i) => `结果行_${i}: "值🚀" /tmp/out_${i}`),
    ].join('\n');
    const rawArgs = JSON.stringify({ code: hugeScript });

    handleCotThinkingUpdate(ds, upd([
      say('运行大脚本'),
      { kind: 'tool_call', id: 'cm_big', name: 'codemode', args: rawArgs },
      { kind: 'tool_result', id: 'cm_big', result: hugeResult },
    ]));
    await flush();

    const rawEvents = request.mock.calls
      .filter(([req]) => req.method === 'PUT')
      .flatMap(([req]) => req.data.events as Array<{ event_type: string; content: string; timestamp: number }>);
    const argsEvents = rawEvents.filter(e => e.event_type === 'TOOL_CALL_ARGS');
    const resultEvent = rawEvents.find(e => e.event_type === 'TOOL_CALL_RESULT')!;

    expect(argsEvents.length).toBeGreaterThan(1);
    const loneSurrogate = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
    for (const ev of [...argsEvents, resultEvent]) {
      expect(Buffer.byteLength(ev.content, 'utf8')).toBeLessThanOrEqual(4096);
    }
    const reassembledArgs = argsEvents.map(e => {
      const delta = JSON.parse(e.content).delta as string;
      expect(delta).not.toMatch(loneSurrogate);
      return delta;
    }).join('');
    expect(reassembledArgs).toBe(rawArgs);

    const parsedOuter = JSON.parse(resultEvent.content);
    const blocks = JSON.parse(parsedOuter.content);
    expect(Array.isArray(blocks)).toBe(true);
    expect(blocks).toHaveLength(2);
    expect(blocks[0].type).toBe('code');
    expect(blocks[0].language).toBe('javascript');
    expect(blocks[0].code.length).toBeGreaterThan(0);
    expect(blocks[1].type).toBe('code');
    expect(blocks[1].code.length).toBeGreaterThan(0);
    // Redacted in both blocks; no lone UTF-16 surrogates from truncation.
    const combined = `${blocks[0].code}\n${blocks[1].code}`;
    expect(combined).not.toContain('localhost:3000');
    expect(combined).not.toContain('/Users/alice/secret.env');
    expect(combined).not.toContain('/etc/shadow');
    expect(combined).not.toMatch(loneSurrogate);
  });

  it('keeps TOOL_CALL_RESULT under 4096 bytes when truncation cuts a remote Markdown reference-link definition', async () => {
    const ds = makeDs({ workingDir: '/custom/project' });
    const links = '[a][r] '.repeat(120);
    const pad = 'x'.repeat(1320);
    const scriptWithRefDef = `${links}\n${pad}\n\n[r]: https://example.com/very/long/remote/path`;
    const output = 'y'.repeat(2000);

    handleCotThinkingUpdate(ds, upd([
      { kind: 'tool_call', id: 'cm_reflink', name: 'codemode', args: JSON.stringify({ code: scriptWithRefDef }) },
      { kind: 'tool_result', id: 'cm_reflink', result: output },
    ]));
    await flush();

    const resultEvent = request.mock.calls
      .filter(([req]) => req.method === 'PUT')
      .flatMap(([req]) => req.data.events as Array<{ event_type: string; content: string }>)
      .find(e => e.event_type === 'TOOL_CALL_RESULT')!;
    expect(Buffer.byteLength(resultEvent.content, 'utf8')).toBeLessThanOrEqual(4096);
    const blocks = JSON.parse(JSON.parse(resultEvent.content).content);
    expect(Array.isArray(blocks)).toBe(true);
    expect(blocks).toHaveLength(2);
    expect(blocks[0].code.length).toBeGreaterThan(0);
    expect(blocks[1].code.length).toBeGreaterThan(0);
  });

  it('stops remaining chunks of a multi-chunk apiAppend once settleCotMessageForShutdown claims the bubble', async () => {
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(1_700_000_000_000);
    try {
      const ds = makeDs();
      let releaseChunk1!: () => void;
      const seenRequests: Array<{ method: string; url: string; events?: Array<{ event_type: string; timestamp: number }> }> = [];
      let holdingChunk1 = false;
      request.mockImplementation(async (req: any) => {
        if (req.method === 'POST' && req.url === '/open-apis/im/v1/message_cot') {
          return { code: 0, data: { cot_id: 'cot1', message_id: 'om_cot_msg1' } };
        }
        seenRequests.push({ method: req.method, url: req.url, events: req.data?.events });
        if (req.method === 'PUT' && req.data.events.length === 50 && !holdingChunk1) {
          holdingChunk1 = true;
          return new Promise(resolve => { releaseChunk1 = () => resolve({ code: 0, data: {} }); });
        }
        return { code: 0, data: {} };
      });

      // 15 tool calls + results = 60 events → splits into chunk 1 (50) + chunk 2 (10).
      const entries = Array.from({ length: 15 }, (_, i) => ([
        { kind: 'tool_call' as const, id: `tc_${i}`, name: 'Bash', args: '{"command":"echo hi"}' },
        { kind: 'tool_result' as const, id: `tc_${i}`, result: 'hi' },
      ])).flat();
      handleCotThinkingUpdate(ds, upd(entries));
      await flush();
      expect(holdingChunk1).toBe(true);

      await settleCotMessageForShutdown(ds);
      releaseChunk1();
      await flush();

      const completeIdx = seenRequests.findIndex(r => r.url.includes('/complete/'));
      expect(completeIdx).toBeGreaterThan(-1);
      // No PUT may be dispatched after complete.
      expect(seenRequests.slice(completeIdx + 1).some(r => r.method === 'PUT')).toBe(false);
      // All emitted events must have strictly monotonic timestamps.
      const allEvents = seenRequests.filter(r => r.method === 'PUT').flatMap(r => r.events ?? []);
      for (let i = 1; i < allEvents.length; i++) {
        expect(allEvents[i].timestamp).toBeGreaterThan(allEvents[i - 1].timestamp);
      }
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('continues sending remaining 50-event chunks after a legacy non-zero business reject on the first chunk', async () => {
    // Regression: a strict delivery boolean must not abort the shared
    // best-effort apiAppend chunk loop. Legacy mode tolerates non-zero codes
    // for ordinary batches; all chunks (and sentCount advancement) must still
    // happen so later entries are not silently dropped.
    const ds = makeDs();
    let batchChunks = 0;
    let rejectedFirst = false;
    request.mockImplementation(async (req: any) => {
      if (req.method === 'POST' && req.url === '/open-apis/im/v1/message_cot') {
        return { code: 0, data: { cot_id: 'cot1', message_id: 'om_cot_msg1' } };
      }
      if (req.method === 'PUT' && req.data?.events?.length >= 50) {
        batchChunks++;
        if (!rejectedFirst) {
          rejectedFirst = true;
          return { code: 230099, msg: 'legacy tolerated reject' };
        }
      }
      return { code: 0, data: {} };
    });
    // 30 call/result pairs produce well over 50 events -> >=2 chunks.
    const entries = Array.from({ length: 30 }, (_, i) => ([
      { kind: 'tool_call' as const, id: `tc_${i}`, name: 'Bash', args: '{"command":"echo hi"}' },
      { kind: 'tool_result' as const, id: `tc_${i}`, result: 'hi' },
    ])).flat();
    handleCotThinkingUpdate(ds, upd(entries));
    await flush();
    expect(batchChunks).toBeGreaterThanOrEqual(2);
    // The final tool result of the batch must still be on the wire.
    const all = request.mock.calls.filter(([r]) => r.method === 'PUT').flatMap(([r]) => r.data.events as any[]);
    expect(all.some(e => e.event_type === 'TOOL_CALL_RESULT' && e.content.includes('tc_29'))).toBe(true);
  });

  it('rewrites configured sidebar link domains in CoT thinking/text before protocol-safe chunking', async () => {
    const { mergeDashboardConfig, invalidateGlobalConfigCache } = await import('../src/global-config.js');
    const { sidebarWebUrlAppLink } = await import('../src/im/lark/lark-hosts.js');
    vi.mocked(getBot).mockReturnValue({ config: { cotEnabled: true, brand: 'lark' } } as any);
    try {
      mergeDashboardConfig({ sidebarLinkDomains: ['.internal.example'] });
      invalidateGlobalConfigCache();
      const target = 'https://ci.internal.example/jobs/42';
      // Exceed Feishu's external 4096-byte event ceiling before URL expansion:
      // multiple events remain necessary even if the internal chunk budget moves.
      const longText = `${'a'.repeat(5000)} see ${target} and https://example.org/foo_bar`;
      const ds = makeDs();
      handleCotThinkingUpdate(ds, upd([think(longText), say(`Done [job](${target})`)]));
      await flush();

      const events = pushedEvents();
      const reasoningDeltas = events.filter(e => e.type === 'REASONING_MESSAGE_CONTENT');
      expect(reasoningDeltas.length).toBeGreaterThanOrEqual(2);
      for (const e of reasoningDeltas) {
        expect(Buffer.byteLength(JSON.stringify(e.content), 'utf8')).toBeLessThanOrEqual(4096);
      }
      const joinedReasoning = reasoningDeltas.map(e => e.content.delta).join('');
      const expectedAppLink = sidebarWebUrlAppLink(target, 'lark');
      expect(joinedReasoning).toContain(expectedAppLink);
      // Non-matching URL stays raw in CoT (onlySidebar mode).
      expect(joinedReasoning).toContain('https://example.org/foo_bar');

      const textDelta = events.filter(e => e.type === 'TEXT_MESSAGE_CONTENT').map(e => e.content.delta).join('');
      expect(textDelta).toBe(`Done [job](${expectedAppLink})`);
    } finally {
      mergeDashboardConfig({ sidebarLinkDomains: undefined });
      invalidateGlobalConfigCache();
      vi.mocked(getBot).mockReturnValue({ config: { cotEnabled: true } } as any);
    }
  });
  it('closes the previous segment bubble and opens a fresh bubble when cotSegment advances, then finalizes cleanly', async () => {
    let createdCount = 0;
    request.mockImplementation(async (req: any) => {
      if (req.method === 'POST' && req.url === '/open-apis/im/v1/message_cot') {
        createdCount += 1;
        return { code: 0, data: { cot_id: `cot_seg_${createdCount}`, message_id: `om_cot_seg_${createdCount}` } };
      }
      return { code: 0, data: {} };
    });

    const ds = makeDs();
    handleCotThinkingUpdate(ds, upd([say('seg 0 step 1')]));
    await flush();
    expect(createdCount).toBe(1);

    // Advance to segment 1 for the same turn: segment 0 receives RUN_FINISHED and segment 1 creates a new bubble.
    handleCotThinkingUpdate(ds, { ...upd([say('seg 1 step 1')]), cotSegment: 1 });
    await flush();
    await flush();
    expect(createdCount).toBe(2);

    const putCalls = request.mock.calls
      .map(([req]: any[]) => req)
      .filter((req: any) => req.method === 'PUT' && req.url === '/open-apis/im/v1/message_cot');
    const seg0Finished = putCalls.some((req: any) =>
      req.data.cot_id === 'cot_seg_1'
      && req.data.events.some((e: any) => e.event_type === 'RUN_FINISHED'));
    expect(seg0Finished).toBe(true);

    // Finalizing the turn settles the active segment 1 bubble.
    expect(finalizeCotMessage(ds, 'om_turn1', 'completed')).toBe(true);
    await flush();
    const seg1Finished = request.mock.calls
      .map(([req]: any[]) => req)
      .filter((req: any) => req.method === 'PUT' && req.url === '/open-apis/im/v1/message_cot')
      .some((req: any) =>
        req.data.cot_id === 'cot_seg_2'
        && req.data.events.some((e: any) => e.event_type === 'RUN_FINISHED'));
    expect(seg1Finished).toBe(true);

    // A late update for segment 2 after turn finalization must not spawn a zombie bubble.
    expect(handleCotThinkingUpdate(ds, { ...upd([say('too late seg 2')]), cotSegment: 2 })).toBe(false);
    await flush();
    expect(createdCount).toBe(2);
  });

  it('renders dedicated subagent and swarm labels and task icons', async () => {
    const ds = makeDs();
    handleCotThinkingUpdate(ds, upd([
      { kind: 'tool_call', id: 'sub1', name: 'invoke_subagent', args: JSON.stringify({ Role: '财务视觉质检', TypeName: 'research' }), subject: '财务视觉质检 (research)' },
      { kind: 'tool_result', id: 'sub1', result: 'ok' },
      { kind: 'tool_call', id: 'sw1', name: 'swarm', args: JSON.stringify({ action: 'add', name: 'billing-auditor' }), subject: 'add billing-auditor' },
      { kind: 'tool_result', id: 'sw1', result: 'ok' },
    ]));
    await flush();
    const starts = pushedEvents().filter(e => e.type === 'TOOL_CALL_START');
    const subStart = starts.find(e => e.content.toolCallId === 'sub1')!.content;
    const swStart = starts.find(e => e.content.toolCallId === 'sw1')!.content;
    expect(subStart.icon).toBe('task');
    expect(subStart.title).toBe('子代理 · 财务视觉质检 (research)');
    expect(swStart.icon).toBe('task');
    expect(swStart.title).toBe('Swarm 协作 · add billing-auditor');
  });
  it('skips CoT creation for non-Lark virtual chatIds such as schedule-private:*', async () => {
    const ds = makeDs({ chatId: 'schedule-private:52c23661' });
    expect(handleCotThinkingUpdate(ds, upd([think('scheduled step')]))).toBe(false);
    await flush();
    expect(request).not.toHaveBeenCalled();
    expect(existsSync(orphanDir) ? readdirSync(orphanDir) : []).toEqual([]);
  });

  it('retries transient PUT timeouts and socket errors instead of disabling CoT for the rest of the turn', async () => {
    setCotAppendRetryDelaysForTest([0, 0]);
    try {
      const ds = makeDs();
      let putAttempts = 0;
      request.mockImplementation(async (req: any) => {
        if (req.method === 'POST' && req.url === '/open-apis/im/v1/message_cot') {
          return { code: 0, data: { cot_id: 'cot1', message_id: 'om_cot_msg1' } };
        }
        if (req.method === 'PUT') {
          putAttempts++;
          if (putAttempts === 2) {
            const timeoutErr = Object.assign(new Error('timeout of 15000ms exceeded'), { code: 'ECONNABORTED' });
            throw timeoutErr;
          }
          if (putAttempts === 3) {
            const socketErr = Object.assign(new Error('Socket is closed'), { code: 'ERR_SOCKET_CLOSED' });
            throw socketErr;
          }
        }
        return { code: 0, data: {} };
      });

      expect(handleCotThinkingUpdate(ds, upd([think('step 1')]))).toBe(true);
      await flush();
      await flush();
      // Subsequent update must still succeed (turn was NOT disabled after transient failures).
      expect(handleCotThinkingUpdate(ds, upd([think('step 1'), say('step 2 after recovery')]))).toBe(true);
      await flush();
      await flush();
      expect(pushedEvents().some(e => e.type === 'TEXT_MESSAGE_CONTENT' && e.content.delta === 'step 2 after recovery')).toBe(true);
    } finally {
      setCotAppendRetryDelaysForTest();
    }
  });

  it('still disables CoT cleanly once transient PUT retries are exhausted', async () => {
    setCotAppendRetryDelaysForTest([0, 0]);
    try {
      const ds = makeDs();
      let putAttempts = 0;
      request.mockImplementation(async (req: any) => {
        if (req.method === 'POST' && req.url === '/open-apis/im/v1/message_cot') {
          return { code: 0, data: { cot_id: 'cot1', message_id: 'om_cot_msg1' } };
        }
        if (req.method === 'PUT') {
          putAttempts++;
          if (putAttempts >= 2) {
            throw Object.assign(new Error('timeout of 15000ms exceeded'), { code: 'ECONNABORTED' });
          }
        }
        return { code: 0, data: {} };
      });

      handleCotThinkingUpdate(ds, upd([think('step 1')]));
      await flush();
      await flush();
      // 1 prologue PUT + 1 initial entry PUT + 2 retries = 4 total PUT calls before giving up.
      expect(putAttempts).toBe(4);
      expect(handleCotThinkingUpdate(ds, upd([think('step 1'), say('too late')]))).toBe(false);
    } finally {
      setCotAppendRetryDelaysForTest();
    }
  });

  it('retries rate-limit and gateway HTTP status errors with the stable error shape', async () => {
    setCotAppendRetryDelaysForTest([0, 0]);
    try {
      const ds = makeDs();
      let putAttempts = 0;
      request.mockImplementation(async (req: any) => {
        if (req.method === 'POST' && req.url === '/open-apis/im/v1/message_cot') {
          return { code: 0, data: { cot_id: 'cot1', message_id: 'om_cot_msg1' } };
        }
        if (req.method === 'PUT') {
          putAttempts++;
          if (putAttempts === 2) {
            throw Object.assign(new Error('Request failed with status code 502'), {
              response: { status: 502 },
            });
          }
          if (putAttempts === 3) {
            throw Object.assign(new Error('Request failed with status code 429'), { status: 429 });
          }
        }
        return { code: 0, data: {} };
      });

      expect(handleCotThinkingUpdate(ds, upd([think('step 1')]))).toBe(true);
      await flush();
      await flush();
      // 1 prologue + 1 initial entry + 2 retries = 4 PUTs, then success.
      expect(putAttempts).toBe(4);
      expect(handleCotThinkingUpdate(ds, upd([think('step 1'), say('step 2 after recovery')]))).toBe(true);
      await flush();
      await flush();
    } finally {
      setCotAppendRetryDelaysForTest();
    }
  });

  it('retries a resolved transient business code in a legacy (non-recovery) session', async () => {
    // Legacy sessions have no recovery binding, so assertCotResponse() swallows
    // a non-zero body code; apiAppend must still retry the known transient code
    // through the resolved-response path instead of accepting the rejected batch.
    setCotAppendRetryDelaysForTest([0, 0]);
    try {
      const ds = makeDs({ session: { cliId: 'claude-code' } });
      let putAttempts = 0;
      request.mockImplementation(async (req: any) => {
        if (req.method === 'POST' && req.url === '/open-apis/im/v1/message_cot') {
          return { code: 0, data: { cot_id: 'cot1', message_id: 'om_cot_msg1' } };
        }
        if (req.method === 'PUT') {
          putAttempts++;
          if (putAttempts === 2) return { code: 99991400, msg: 'frequency limit' };
        }
        return { code: 0, data: {} };
      });

      expect(handleCotThinkingUpdate(ds, upd([think('step 1')]))).toBe(true);
      await flush();
      await flush();
      // 1 prologue + 1 initial entry + 1 retry = 3 PUTs, then accepted.
      expect(putAttempts).toBe(3);
      expect(handleCotThinkingUpdate(ds, upd([think('step 1'), say('step 2 after recovery')]))).toBe(true);
      await flush();
      await flush();
    } finally {
      setCotAppendRetryDelaysForTest();
    }
  });

  it('retries a resolved transient business code in a recovery-bound session', async () => {
    setCotAppendRetryDelaysForTest([0, 0]);
    try {
      vi.mocked(getBot).mockReturnValue({ config: { cotEnabled: true, cliId: 'antigravity' } } as any);
      const ds = makeDs({
        session: { status: 'active', cliId: 'antigravity', backendType: 'tmux', cliSessionId: 'native1' },
      });
      let putAttempts = 0;
      request.mockImplementation(async (req: any) => {
        if (req.method === 'POST' && req.url === '/open-apis/im/v1/message_cot') {
          return { code: 0, data: { cot_id: 'cot1', message_id: 'om_cot_msg1' } };
        }
        if (req.method === 'PUT') {
          putAttempts++;
          if (putAttempts === 2) return { code: 10011, msg: 'busy' };
        }
        return { code: 0, data: {} };
      });

      expect(handleCotThinkingUpdate(ds, upd([think('step 1')]))).toBe(true);
      await flush();
      await flush();
      // assertCotResponse throws for the recovery binding; the wrapped code is
      // classified and retried: 1 prologue + 1 entry + 1 retry = 3 PUTs.
      expect(putAttempts).toBe(3);
      expect(handleCotThinkingUpdate(ds, upd([think('step 1'), say('step 2 after recovery')]))).toBe(true);
      await flush();
      await flush();
    } finally {
      setCotAppendRetryDelaysForTest();
    }
  });

  it('retries HTTP 400 responses carrying the nested frequency-limit code', async () => {
    // Legacy gateway surfaces 99991400 as HTTP 400 with response.data.code.
    setCotAppendRetryDelaysForTest([0, 0]);
    try {
      const ds = makeDs();
      let putAttempts = 0;
      request.mockImplementation(async (req: any) => {
        if (req.method === 'POST' && req.url === '/open-apis/im/v1/message_cot') {
          return { code: 0, data: { cot_id: 'cot1', message_id: 'om_cot_msg1' } };
        }
        if (req.method === 'PUT') {
          putAttempts++;
          if (putAttempts === 2) {
            throw Object.assign(new Error('Request failed with status code 400'), {
              response: { status: 400, data: { code: 99991400, msg: 'frequency limit' } },
            });
          }
        }
        return { code: 0, data: {} };
      });

      expect(handleCotThinkingUpdate(ds, upd([think('step 1')]))).toBe(true);
      await flush();
      await flush();
      expect(putAttempts).toBe(3);
    } finally {
      setCotAppendRetryDelaysForTest();
    }
  });

  it('keeps legacy best-effort tolerance after transient-code retries are exhausted', async () => {
    setCotAppendRetryDelaysForTest([0, 0]);
    try {
      const ds = makeDs({ session: { cliId: 'claude-code' } });
      let putAttempts = 0;
      request.mockImplementation(async (req: any) => {
        if (req.method === 'POST' && req.url === '/open-apis/im/v1/message_cot') {
          return { code: 0, data: { cot_id: 'cot1', message_id: 'om_cot_msg1' } };
        }
        if (req.method === 'PUT') {
          putAttempts++;
          if (putAttempts >= 2 && putAttempts <= 4) return { code: 99991400, msg: 'frequency limit' };
        }
        return { code: 0, data: {} };
      });

      handleCotThinkingUpdate(ds, upd([think('step 1')]));
      await flush();
      await flush();
      // 1 prologue + 3 entry attempts (initial + 2 retries), then legacy break.
      expect(putAttempts).toBe(4);
      // The turn is not disabled in legacy mode: later updates still pump.
      expect(handleCotThinkingUpdate(ds, upd([think('step 1'), say('step 2')]))).toBe(true);
      await flush();
      await flush();
    } finally {
      setCotAppendRetryDelaysForTest();
    }
  });

  it('does not retry deterministic HTTP 4xx append failures', async () => {
    setCotAppendRetryDelaysForTest([0, 0]);
    try {
      const ds = makeDs();
      let putAttempts = 0;
      request.mockImplementation(async (req: any) => {
        if (req.method === 'POST' && req.url === '/open-apis/im/v1/message_cot') {
          return { code: 0, data: { cot_id: 'cot1', message_id: 'om_cot_msg1' } };
        }
        if (req.method === 'PUT') {
          putAttempts++;
          if (putAttempts === 2) {
            throw Object.assign(new Error('Request failed with status code 400'), {
              response: { status: 400 },
            });
          }
        }
        return { code: 0, data: {} };
      });

      handleCotThinkingUpdate(ds, upd([think('step 1')]));
      await flush();
      await flush();
      // Only the prologue and the single failed entry attempt: no retry.
      expect(putAttempts).toBe(2);
      expect(handleCotThinkingUpdate(ds, upd([think('step 1'), say('too late')]))).toBe(false);
    } finally {
      setCotAppendRetryDelaysForTest();
    }
  });

  it('keeps the terminal cap ellipsis visible when cotShowThinking is false', async () => {
    vi.mocked(getBot).mockReturnValue({ config: { cotEnabled: true, cotShowThinking: false } } as any);
    const ds = makeDs();
    handleCotThinkingUpdate(ds, upd([think('hidden reasoning'), say('visible step'), think('…')]));
    await flush();
    const events = pushedEvents();
    expect(events.some(e => e.type === 'REASONING_MESSAGE_CONTENT')).toBe(false);
    const texts = events.filter(e => e.type === 'TEXT_MESSAGE_CONTENT').map(e => e.content.delta);
    expect(texts).toEqual(['visible step', '…']);
  });

  it('closes an open reasoning span before the cap ellipsis after a live thinking hide', async () => {
    vi.mocked(getBot).mockReturnValue({ config: { cotEnabled: true } } as any);
    const ds = makeDs();
    handleCotThinkingUpdate(ds, upd([think('reasoning')]));
    await flush();
    vi.mocked(getBot).mockReturnValue({ config: { cotEnabled: true, cotShowThinking: false } } as any);
    // Cumulative snapshot: only the new terminal marker (index 1) is pumped.
    handleCotThinkingUpdate(ds, upd([think('reasoning'), think('…')]));
    await flush();
    const events = pushedEvents();
    const ellipsisContent = events.findIndex(e =>
      e.type === 'TEXT_MESSAGE_CONTENT' && e.content.delta === '…');
    expect(ellipsisContent).toBeGreaterThanOrEqual(0);
    expect(events.slice(0, ellipsisContent).some(e => e.type === 'REASONING_END')).toBe(true);
    // The ellipsis must not reopen a reasoning node.
    expect(events.slice(ellipsisContent).some(e => e.type.startsWith('REASONING_'))).toBe(false);
  });

  it('admits a cap-only hidden-thinking snapshot so the ellipsis notice is not dropped before create', async () => {
    vi.mocked(getBot).mockReturnValue({ config: { cotEnabled: true, cotShowThinking: false } } as any);
    const ds = makeDs();
    const accepted = handleCotThinkingUpdate(ds, upd([think('hidden reasoning'), think('…')]));
    expect(accepted).toBe(true);
    await flush();
    const creates = request.mock.calls.filter(([req]) => req.method === 'POST').length;
    expect(creates).toBe(1);
    const events = pushedEvents();
    expect(events.some(e => e.type === 'REASONING_MESSAGE_CONTENT')).toBe(false);
    expect(events.filter(e => e.type === 'TEXT_MESSAGE_CONTENT').map(e => e.content.delta)).toEqual(['…']);
  });

  it('renders simplified MCP server/tool titles, friendly i18n labels, toolSummary priority, secret redaction, and prototype-safe names', async () => {
    const ds = makeDs();
    handleCotThinkingUpdate(ds, upd([
      {
        kind: 'tool_call',
        id: 'mcp-normal',
        name: 'mcp_dataworks_dataworks_query',
        args: JSON.stringify({ query: 'SELECT 1' }),
      },
      {
        kind: 'tool_call',
        id: 'mcp-compact',
        name: 'mcp_dataworks_dataworks_query',
        args: '',
        subject: 'SELECT 1',
        compact: true,
      },
      {
        kind: 'tool_call',
        id: 'mcp-search',
        name: 'mcp_serena_find_symbol',
        args: JSON.stringify({ query: 'parseToolName' }),
      },
      {
        kind: 'tool_call',
        id: 'summary-prio',
        name: 'default_api:run_command',
        args: JSON.stringify({
          CommandLine: 'OPENAI_API_KEY=sk-proj-secret12345678 bun test',
          toolSummary: '运行核心单测',
        }),
      },
      {
        kind: 'tool_call',
        id: 'secret-redact',
        name: 'Bash',
        args: JSON.stringify({
          command: 'curl -H "Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.secret" https://api.test/v1?token=abc123',
        }),
      },
      {
        kind: 'tool_call',
        id: 'ns-strip',
        name: 'default_api:custom_deploy',
        args: JSON.stringify({ subject: 'prod' }),
      },
      {
        kind: 'tool_call',
        id: 'proto-safe',
        name: 'constructor',
        args: JSON.stringify({ subject: 'safe' }),
      },
    ]));
    await flush();

    const startOf = (id: string) =>
      pushedEvents().find(e => e.type === 'TOOL_CALL_START' && e.content.toolCallId === id)!.content;

    expect(startOf('mcp-normal').title).toBe('dataworks/query · SELECT 1');
    expect(startOf('mcp-normal').icon).toBe('default');

    expect(startOf('mcp-compact').title).toBe('dataworks/query SELECT 1');

    expect(startOf('mcp-search').title).toBe('serena/find_symbol · parseToolName');
    expect(startOf('mcp-search').icon).toBe('search');

    expect(startOf('summary-prio').title).toBe('执行命令 · 运行核心单测');
    expect(startOf('summary-prio').icon).toBe('bash');

    expect(startOf('secret-redact').title).toContain('Bearer [REDACTED]');
    expect(startOf('secret-redact').title).toContain('token=[REDACTED]');
    expect(startOf('secret-redact').title).not.toContain('eyJhbGciOiJIUzI1NiJ9');
    expect(startOf('secret-redact').title).not.toContain('abc123');

    expect(startOf('ns-strip').title).toBe('调用 custom_deploy · prod');

    expect(startOf('proto-safe').title).toBe('调用 constructor · safe');
    expect(startOf('proto-safe').icon).toBe('default');
  });
});

describe('replyCardShowTools gate on the native CoT bubble', () => {
  const tool = { kind: 'tool_call', id: 'c1', name: 'Bash', args: '{"command":"ls"}' };
  const result = { kind: 'tool_result', id: 'c1', result: 'ok' };
  const hidden = { cotEnabled: true, cotShowThinking: false, replyCardShowTools: false };

  it('keeps a legacy tool-only turn unchanged when replyCardShowTools is false', async () => {
    vi.mocked(getBot).mockReturnValue({ config: hidden } as any);
    const ds = makeDs();
    expect(handleCotThinkingUpdate(ds, upd([tool, result]))).toBe(true);
    await flush();
    finalizeCotMessage(ds, 'om_turn1', 'completed');
    await flush();
    const events = pushedEvents();
    expect(events.filter(e => e.type === 'TOOL_CALL_START')).toHaveLength(1);
    expect(events.filter(e => e.type === 'TOOL_CALL_RESULT')).toHaveLength(1);
    expect(events.some(e => e.type.startsWith('REASONING_'))).toBe(false);
  });

  it('keeps legacy narration and every tool node when replyCardShowTools is false', async () => {
    vi.mocked(getBot).mockReturnValue({ config: hidden } as any);
    const ds = makeDs();
    expect(handleCotThinkingUpdate(ds, upd([think('内部推理'), tool, result, say('公开进度')]))).toBe(true);
    await flush();
    finalizeCotMessage(ds, 'om_turn1', 'completed');
    await flush();

    const events = pushedEvents();
    expect(events.filter(e => e.type === 'TOOL_CALL_START')).toHaveLength(1);
    expect(events.filter(e => e.type === 'TOOL_CALL_RESULT')).toHaveLength(1);
    expect(events.filter(e => e.type === 'TEXT_MESSAGE_CONTENT').map(e => e.content.delta)).toEqual(['公开进度']);
    expect(events.some(e => e.type.startsWith('REASONING_'))).toBe(false);
  });

  it('keeps Codex App legacy details visible when the unified tool preference is off', () => {
    vi.mocked(getBot).mockReturnValue({ config: { cotEnabled: false, replyCardShowTools: false } } as any);
    const ds = makeDs({ workerGeneration: 1, streamCardId: 'om_card', streamCardNonce: 'nonce',
      currentTurnId: 'om_turn1', session: { status: 'active', cliId: 'codex-app' } });
    expect(deferCodexAppDetails(ds, upd([tool]))).toBe('refresh');
    expect(codexAppDetailsButton(ds)?.count).toBe(1);
  });

  it('creates no CoT message and no PUT for a tool-only unified turn when thinking and tools are both hidden', async () => {
    vi.mocked(getBot).mockReturnValue({ config: { ...hidden, replyCardNativeCot: true } } as any);
    const ds = makeDs();
    // The unified ordering barrier probe must not create a bubble on its own.
    expect(await prepareCotMessageBeforeReply(ds, { turnId: 'om_turn1' })).toBe(false);
    await flush();
    expect(request).not.toHaveBeenCalled();

    // The update is accepted (the turn's state already exists) but nothing is
    // published: no visible entry means no bubble and no PUT.
    expect(handleCotThinkingUpdate(ds, upd([think('内部推理'), tool, result]), 'unified')).toBe(true);
    await flush();
    finalizeCotMessage(ds, 'om_turn1', 'completed');
    await flush();
    expect(request).not.toHaveBeenCalled();
    expect(existsSync(orphanDir)).toBe(false);
  });

  it('creates the bubble for narration that arrives after the unified barrier probe was skipped', async () => {
    vi.mocked(getBot).mockReturnValue({ config: { ...hidden, replyCardNativeCot: true } } as any);
    const ds = makeDs();
    expect(await prepareCotMessageBeforeReply(ds, { turnId: 'om_turn1' })).toBe(false);
    await flush();
    expect(request).not.toHaveBeenCalled();

    expect(handleCotThinkingUpdate(ds, upd([think('内部推理'), say('公开进度')]), 'unified')).toBe(true);
    await flush();
    finalizeCotMessage(ds, 'om_turn1', 'completed');
    await flush();

    const events = pushedEvents();
    expect(events.filter(e => e.type === 'TEXT_MESSAGE_CONTENT').map(e => e.content.delta)).toEqual(['公开进度']);
    expect(events.some(e => e.type.startsWith('TOOL_CALL_'))).toBe(false);
    expect(events.some(e => e.type.startsWith('REASONING_'))).toBe(false);
    expect(events.at(-1)?.type).toBe('RUN_FINISHED');
  });

  it('keeps the tool nodes when replyCardShowTools is unset', async () => {
    const ds = makeDs();
    handleCotThinkingUpdate(ds, upd([say('先跑一步'), tool]));
    await flush();
    finalizeCotMessage(ds, 'om_turn1', 'completed');
    await flush();
    expect(pushedEvents().some(e => e.type === 'TOOL_CALL_START')).toBe(true);
  });

  it('lets an explicit /cot show summon hidden tools on the unified native channel', async () => {
    vi.mocked(getBot).mockReturnValue({ config: { ...hidden, replyCardNativeCot: true } } as any);
    const ds = makeDs({ cotForced: true, currentTurnId: 'om_turn1' });
    handleCotThinkingUpdate(ds, upd([tool, result]), 'unified');
    await flush();
    finalizeCotMessage(ds, 'om_turn1', 'completed');
    await flush();
    const events = pushedEvents();
    expect(events.some(e => e.type === 'TOOL_CALL_START')).toBe(true);
    expect(events.some(e => e.type === 'TOOL_CALL_RESULT')).toBe(true);
  });

  it('does not emit an orphaned result when unified tools reopen after a hidden call', async () => {
    const config = { ...hidden, replyCardNativeCot: true };
    vi.mocked(getBot).mockReturnValue({ config } as any);
    const ds = makeDs({ currentTurnId: 'om_turn1' });
    handleCotThinkingUpdate(ds, upd([say('开始'), tool]), 'unified');
    await flush();
    config.replyCardShowTools = true;
    handleCotThinkingUpdate(ds, upd([say('开始'), tool, result]), 'unified');
    await flush();
    expect(pushedEvents().filter(e => e.content.toolCallId === 'c1')).toHaveLength(0);

    // Reopening still applies to genuinely new calls; the old suppressed ID does
    // not turn this into a per-turn freeze.
    const nextTool = { ...tool, id: 'c2' };
    const nextResult = { ...result, id: 'c2' };
    handleCotThinkingUpdate(ds, upd([say('开始'), tool, result, nextTool, nextResult]), 'unified');
    await flush();
    const nextEvents = pushedEvents().filter(e => e.content.toolCallId === 'c2');
    expect(nextEvents.map(e => e.type)).toEqual([
      'TOOL_CALL_START', 'TOOL_CALL_ARGS', 'TOOL_CALL_END', 'TOOL_CALL_RESULT',
    ]);
  });

  it('keeps a pre-create hidden call suppressed when unified tools reopen', async () => {
    const config = { ...hidden, replyCardNativeCot: true };
    vi.mocked(getBot).mockReturnValue({ config } as any);
    const ds = makeDs({ currentTurnId: 'om_turn1' });
    expect(await prepareCotMessageBeforeReply(ds, { turnId: 'om_turn1' })).toBe(false);
    handleCotThinkingUpdate(ds, upd([tool]), 'unified');
    await flush();
    expect(request).not.toHaveBeenCalled();

    config.replyCardShowTools = true;
    handleCotThinkingUpdate(ds, upd([tool, result]), 'unified');
    await flush();
    // Reopening must not replay the old pair or create an empty bubble just for
    // its suppressed RESULT.
    expect(request).not.toHaveBeenCalled();
    expect(pushedEvents().filter(e => e.content.toolCallId === 'c1')).toHaveLength(0);

    const nextTool = { ...tool, id: 'c2' };
    const nextResult = { ...result, id: 'c2' };
    handleCotThinkingUpdate(ds, upd([tool, result, nextTool, nextResult]), 'unified');
    await flush();
    expect(pushedEvents().filter(e => e.content.toolCallId === 'c1')).toHaveLength(0);
    expect(pushedEvents().filter(e => e.content.toolCallId === 'c2').map(e => e.type)).toEqual([
      'TOOL_CALL_START', 'TOOL_CALL_ARGS', 'TOOL_CALL_END', 'TOOL_CALL_RESULT',
    ]);
  });

  it('does not replay a fully hidden pre-create pair after unified tools reopen', async () => {
    const config = { ...hidden, replyCardNativeCot: true };
    vi.mocked(getBot).mockReturnValue({ config } as any);
    const ds = makeDs({ currentTurnId: 'om_turn1' });
    expect(await prepareCotMessageBeforeReply(ds, { turnId: 'om_turn1' })).toBe(false);
    handleCotThinkingUpdate(ds, upd([tool, result]), 'unified');
    await flush();
    config.replyCardShowTools = true;
    handleCotThinkingUpdate(ds, upd([tool, result]), 'unified');
    await flush();
    expect(request).not.toHaveBeenCalled();
    expect(pushedEvents().filter(e => e.content.toolCallId === 'c1')).toHaveLength(0);
  });

  it('settles a unified call already emitted when tools close before its result', async () => {
    const config = { ...hidden, replyCardNativeCot: true, replyCardShowTools: true };
    vi.mocked(getBot).mockReturnValue({ config } as any);
    const ds = makeDs({ currentTurnId: 'om_turn1' });
    handleCotThinkingUpdate(ds, upd([say('开始'), tool]), 'unified');
    await flush();
    config.replyCardShowTools = false;
    handleCotThinkingUpdate(ds, upd([say('开始'), tool, result]), 'unified');
    await flush();
    const events = pushedEvents().filter(e => e.content.toolCallId === 'c1');
    expect(events.map(e => e.type)).toEqual([
      'TOOL_CALL_START', 'TOOL_CALL_ARGS', 'TOOL_CALL_END', 'TOOL_CALL_RESULT',
    ]);
    const resultEvent = events.find(e => e.type === 'TOOL_CALL_RESULT')!;
    expect(resultEvent.content.status).toBe('done');
    // Closing the switch settles the existing node without expanding new output.
    expect(JSON.parse(resultEvent.content.content).type).toBe('text');
  });

  it('does not replay a first hidden unified CALL without a barrier state', async () => {
    const config = { ...hidden, replyCardNativeCot: true };
    vi.mocked(getBot).mockReturnValue({ config } as any);
    const ds = makeDs({ currentTurnId: 'om_turn1' });
    expect(handleCotThinkingUpdate(ds, upd([tool]), 'unified')).toBe(true);
    await flush();
    expect(request).not.toHaveBeenCalled();
    config.replyCardShowTools = true;
    handleCotThinkingUpdate(ds, upd([tool, result]), 'unified');
    await flush();
    expect(request).not.toHaveBeenCalled();
    expect(pushedEvents().filter(e => e.content.toolCallId === 'c1')).toHaveLength(0);
  });

  it('replays a consumed hidden pair exactly once on explicit /cot show', async () => {
    const config = { ...hidden, replyCardNativeCot: true };
    vi.mocked(getBot).mockReturnValue({ config } as any);
    const ds = makeDs({ currentTurnId: 'om_turn1' });
    expect(await prepareCotMessageBeforeReply(ds, { turnId: 'om_turn1' })).toBe(false);
    handleCotThinkingUpdate(ds, upd([tool, result]), 'unified');
    await flush();
    expect(request).not.toHaveBeenCalled();

    ds.cotForced = true;
    handleCotThinkingUpdate(ds, upd([tool, result]), 'unified');
    await flush();
    handleCotThinkingUpdate(ds, upd([tool, result]), 'unified');
    await flush();
    expect(pushedEvents().filter(e => e.content.toolCallId === 'c1').map(e => e.type)).toEqual([
      'TOOL_CALL_START', 'TOOL_CALL_ARGS', 'TOOL_CALL_END', 'TOOL_CALL_RESULT',
    ]);
  });

  it('replays only tools on /cot show without duplicating visible narration', async () => {
    const config = { ...hidden, replyCardNativeCot: true };
    vi.mocked(getBot).mockReturnValue({ config } as any);
    const ds = makeDs({ currentTurnId: 'om_turn1' });
    handleCotThinkingUpdate(ds, upd([say('公开进度'), tool, result]), 'unified');
    await flush();
    expect(pushedEvents().some(e => e.type === 'TOOL_CALL_START')).toBe(false);

    ds.cotForced = true;
    handleCotThinkingUpdate(ds, upd([say('公开进度'), tool, result]), 'unified');
    await flush();
    handleCotThinkingUpdate(ds, upd([say('公开进度'), tool, result]), 'unified');
    await flush();
    expect(pushedEvents().filter(e => e.type === 'TEXT_MESSAGE_CONTENT').map(e => e.content.delta)).toEqual(['公开进度']);
    expect(pushedEvents().filter(e => e.content.toolCallId === 'c1').map(e => e.type)).toEqual([
      'TOOL_CALL_START', 'TOOL_CALL_ARGS', 'TOOL_CALL_END', 'TOOL_CALL_RESULT',
    ]);
  });
});

