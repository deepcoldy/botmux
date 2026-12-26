/**
 * Controllable harness — NOT a real model run.
 *
 * Proves a groupless headless session accepts a second turn on the same
 * session id, delivers it to the same live worker that saw the first prompt,
 * and that the result store can be read back. The "model" is a local function
 * over that worker transcript. Feishu client methods throw if called.
 *
 * Real CLI login and a real model reply were not exercised.
 */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { config } from '../src/config.js';
import { createHeadlessSession } from '../src/core/session-manager.js';
import { triggerSessionTurn } from '../src/core/trigger-session.js';
import type { DaemonSession } from '../src/core/types.js';
import { lookup, recordCompleted } from '../src/services/async-trigger-store.js';
import { readHeadlessSession } from '../src/services/headless-session-store.js';

const state = vi.hoisted(() => ({
  rows: new Map<string, any>(),
  forks: [] as any[],
  sends: [] as any[],
  feishuCalls: [] as string[],
  apiOnly: true,
  onSend: undefined as undefined | (() => void),
  onUpdateSession: undefined as undefined | ((row: any) => void),
}));
const appId = 'local_harness';

vi.mock('../src/bot-registry.js', async importOriginal => ({
  ...await importOriginal<Record<string, unknown>>(),
  getBot: () => ({
    config: {
      larkAppId: 'local_harness',
      apiOnly: state.apiOnly,
      localIdentity: true,
      cliId: 'codex',
      backendType: 'pty',
      lang: 'zh',
    },
  }),
  effectiveDefaultWorkingDir: () => undefined,
}));
vi.mock('../src/services/session-store.js', async importOriginal => ({
  ...await importOriginal<Record<string, unknown>>(),
  createSession: (chatId: string, rootMessageId: string, title: string) => {
    const row = { sessionId: `session-${state.rows.size + 1}`, chatId, rootMessageId, title, status: 'active' };
    state.rows.set(row.sessionId, row);
    return row;
  },
  getSession: (id: string) => state.rows.get(id),
  getOwnedSession: (id: string) => state.rows.get(id),
  updateSession: (row: any) => {
    state.onUpdateSession?.(row);
    state.rows.set(row.sessionId, row);
  },
  closeSession: () => {},
}));
vi.mock('../src/core/worker-pool.js', async importOriginal => ({
  ...await importOriginal<Record<string, unknown>>(),
  forkWorker: (ds: any, input: any, options: any) => {
    state.forks.push({ ds, input, options });
    ds.worker = { killed: false, pid: 4242 };
    ds.hasHistory = true;
    ds.session.cliSessionId = 'harness-cli-session';
    for (const waiter of ds.pendingWaitPromises?.values() ?? []) waiter.resolve('harness done');
  },
  sendWorkerInput: (ds: any, input: any) => {
    state.sends.push({ ds, input });
    state.onSend?.();
    for (const waiter of ds.pendingWaitPromises?.values() ?? []) waiter.resolve('harness done');
    return true;
  },
  getCurrentCliVersion: () => 'test',
}));
vi.mock('../src/services/message-queue.js', () => ({ ensureQueue: vi.fn() }));
vi.mock('../src/services/groups-store.js', async importOriginal => ({
  ...await importOriginal<Record<string, unknown>>(),
  isInChat: vi.fn(async () => { state.feishuCalls.push('isInChat'); throw new Error('feishu isInChat'); }),
}));
vi.mock('../src/im/lark/client.js', () => ({
  getChatMode: async () => { state.feishuCalls.push('getChatMode'); throw new Error('feishu getChatMode'); },
  getMessageChatId: async () => { state.feishuCalls.push('getMessageChatId'); throw new Error('feishu getMessageChatId'); },
  sendMessage: async () => { state.feishuCalls.push('sendMessage'); throw new Error('feishu sendMessage'); },
  replyMessage: async () => { state.feishuCalls.push('replyMessage'); throw new Error('feishu replyMessage'); },
}));

function promptText(input: any): string {
  return typeof input === 'string' ? input : String(input?.content ?? '');
}

/** Stand-in for the CLI process. It only knows what that worker was given. */
function harnessAnswer(transcript: string[]): string {
  const remembered = transcript.join('\n').match(/CODEWORD=([A-Za-z0-9_-]+)/)?.[1];
  const asking = /codeword/i.test(transcript.at(-1) ?? '');
  return asking && remembered ? remembered : 'unknown';
}

let root: string;
let previousDataDir: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'headless-multiturn-'));
  previousDataDir = config.session.dataDir;
  config.session.dataDir = root;
  state.rows.clear();
  state.forks.length = 0;
  state.sends.length = 0;
  state.feishuCalls.length = 0;
  state.apiOnly = true;
  state.onSend = undefined;
  state.onUpdateSession = undefined;
});
afterEach(() => {
  config.session.dataDir = previousDataDir;
  rmSync(root, { recursive: true, force: true });
});

it('continues one headless session for a second turn and reads the harness result', async () => {
  const activeSessions = new Map<string, DaemonSession>();
  const created = await createHeadlessSession(activeSessions, undefined, {
    larkAppId: appId,
    title: 'harness',
    workingDir: root,
  });
  expect(created.ok).toBe(true);
  if (!created.ok) throw new Error(created.error);

  const first = await triggerSessionTurn({
    source: { type: 'headless', requestId: created.headlessId },
    target: { kind: 'turn', botId: appId, sessionId: created.sessionId },
    envelope: { format: 'text', sourceName: 'headless-harness', trusted: false },
    instruction: 'Remember CODEWORD=apricot',
    options: { asyncReturnSessionId: true },
  }, { larkAppId: appId, activeSessions });
  expect(first.ok).toBe(true);
  expect(first.target?.sessionId).toBe(created.sessionId);
  expect(state.forks).toHaveLength(1);
  expect(state.forks[0].options.resume).toBe(false);
  expect(promptText(state.forks[0].input)).toContain('CODEWORD=apricot');

  const second = await triggerSessionTurn({
    source: { type: 'headless', requestId: created.headlessId },
    target: { kind: 'turn', botId: appId, sessionId: created.sessionId },
    envelope: { format: 'text', sourceName: 'headless-harness', trusted: false },
    instruction: 'What codeword did I give you?',
    options: { asyncReturnSessionId: true },
  }, { larkAppId: appId, activeSessions });
  expect(second.ok).toBe(true);
  expect(second.target?.sessionId).toBe(created.sessionId);
  expect(second.target?.chatId?.startsWith('headless_')).toBe(true);
  expect(state.forks).toHaveLength(1);
  expect(state.sends).toHaveLength(1);
  expect(state.sends[0].ds).toBe(state.forks[0].ds);
  expect(state.sends[0].ds.session.cliSessionId).toBe('harness-cli-session');
  expect(promptText(state.sends[0].input)).toContain('What codeword did I give you?');

  const transcript = [promptText(state.forks[0].input), promptText(state.sends[0].input)];
  const answer = harnessAnswer(transcript);
  expect(answer).toBe('apricot');

  const pending = lookup(created.sessionId, second.triggerId);
  expect(pending?.result.status).toBe('pending');
  recordCompleted(created.sessionId, second.triggerId!, answer, Date.now(), appId);
  const stored = lookup(created.sessionId, second.triggerId);
  expect(stored?.result.status).toBe('completed');
  if (stored?.result.status === 'completed') expect(stored.result.content).toBe('apricot');
  expect(state.feishuCalls).toEqual([]);
});

function setCallerTurn(turnId: string): void {
  const markers = join(root, '.botmux-cli-pids');
  mkdirSync(markers, { recursive: true });
  writeFileSync(join(markers, String(process.pid)), JSON.stringify({ sessionId: 'parent', turnId }));
}

function humanEntry(senderOpenId: string) {
  return { senderOpenId, participants: [{ openId: senderOpenId, isBot: false }] };
}

it.each([
  { liveness: 'live' as const, mode: 'plain' as const },
  { liveness: 'live' as const, mode: 'wait' as const },
  { liveness: 'dormant' as const, mode: 'plain' as const },
  { liveness: 'dormant' as const, mode: 'wait' as const },
])('overwrites headless origin on a $liveness $mode follow-up', async ({ liveness, mode }) => {
  state.apiOnly = false;
  const activeSessions = new Map<string, DaemonSession>();
  const created = await createHeadlessSession(activeSessions, undefined, {
    larkAppId: appId,
    title: 'origin matrix',
    workingDir: root,
  });
  expect(created.ok).toBe(true);
  if (!created.ok) throw new Error(created.error);

  state.rows.set('parent', {
    sessionId: 'parent',
    larkAppId: appId,
    replyTargets: { om_first: humanEntry('ou_first'), om_second: humanEntry('ou_second') },
  });

  setCallerTurn('om_first');
  const first = await triggerSessionTurn({
    source: { type: 'headless', requestId: created.headlessId },
    target: { kind: 'turn', botId: appId, sessionId: created.sessionId },
    envelope: { format: 'text', sourceName: 'headless-harness', trusted: false },
    instruction: 'first dispatch',
    options: { asyncReturnSessionId: true },
  }, { larkAppId: appId, activeSessions, callerPid: process.pid });
  expect(first.ok).toBe(true);
  expect(readHeadlessSession(created.headlessId)).toMatchObject({
    originSessionId: 'parent', originTurnId: 'om_first', originOpenId: 'ou_first',
  });

  const target = state.forks[0].ds as DaemonSession;
  if (liveness === 'dormant') target.worker = undefined;
  setCallerTurn('om_second');
  const second = await triggerSessionTurn({
    source: { type: 'headless', requestId: created.headlessId },
    target: { kind: 'turn', botId: appId, sessionId: created.sessionId },
    envelope: { format: 'text', sourceName: 'headless-harness', trusted: false },
    instruction: 'second dispatch',
    options: mode === 'wait' ? { waitForFinalOutput: true, timeoutMs: 1000 } : {},
  }, { larkAppId: appId, activeSessions, callerPid: process.pid });
  expect(second.ok, JSON.stringify(second)).toBe(true);
  if (mode === 'wait') expect(second.action).toBe('completed');

  const expected = {
    latestTriggerId: second.triggerId,
    originSessionId: 'parent',
    originTurnId: 'om_second',
    originOpenId: 'ou_second',
  };
  expect(readHeadlessSession(created.headlessId)).toMatchObject(expected);
  expect(target.session.headless).toMatchObject(expected);
  expect(state.feishuCalls).toEqual([]);
});

it('uses the admission-time origin when the parent turn changes during acceptance', async () => {
  state.apiOnly = false;
  const activeSessions = new Map<string, DaemonSession>();
  const created = await createHeadlessSession(activeSessions, undefined, {
    larkAppId: appId,
    title: 'origin acceptance snapshot',
    workingDir: root,
  });
  expect(created.ok).toBe(true);
  if (!created.ok) throw new Error(created.error);
  state.rows.set('parent', {
    sessionId: 'parent',
    larkAppId: appId,
    replyTargets: {
      om_first: humanEntry('ou_first'),
      om_caller: humanEntry('ou_caller'),
      om_intervention: humanEntry('ou_intervention'),
    },
  });

  setCallerTurn('om_first');
  const first = await triggerSessionTurn({
    source: { type: 'headless', requestId: created.headlessId },
    target: { kind: 'turn', botId: appId, sessionId: created.sessionId },
    envelope: { format: 'text', sourceName: 'headless-harness', trusted: false },
    instruction: 'first dispatch',
    options: { asyncReturnSessionId: true },
  }, { larkAppId: appId, activeSessions, callerPid: process.pid });
  expect(first.ok).toBe(true);

  setCallerTurn('om_caller');
  state.onSend = () => setCallerTurn('om_intervention');
  const accepted = await triggerSessionTurn({
    source: { type: 'headless', requestId: created.headlessId },
    target: { kind: 'turn', botId: appId, sessionId: created.sessionId },
    envelope: { format: 'text', sourceName: 'headless-harness', trusted: false },
    instruction: 'accepted during intervention',
  }, { larkAppId: appId, activeSessions, callerPid: process.pid });
  expect(accepted.ok).toBe(true);

  const expected = {
    latestTriggerId: accepted.triggerId,
    originSessionId: 'parent',
    originTurnId: 'om_caller',
    originOpenId: 'ou_caller',
  };
  expect(readHeadlessSession(created.headlessId)).toMatchObject(expected);
  expect(state.forks[0].ds.session.headless).toMatchObject(expected);
});

it('uses one immutable origin for a fresh session row and its sidecar', async () => {
  state.apiOnly = false;
  const activeSessions = new Map<string, DaemonSession>();
  const headlessId = 'hl_fresh_origin';
  state.rows.set('parent', {
    sessionId: 'parent',
    larkAppId: appId,
    replyTargets: {
      om_fresh_caller: humanEntry('ou_fresh_caller'),
      om_fresh_intervention: humanEntry('ou_fresh_intervention'),
    },
  });
  setCallerTurn('om_fresh_caller');
  let switched = false;
  state.onUpdateSession = row => {
    if (!switched && row.headless?.id === headlessId && row.headless.latestTriggerId) {
      switched = true;
      setCallerTurn('om_fresh_intervention');
    }
  };

  const response = await triggerSessionTurn({
    source: { type: 'headless', requestId: headlessId },
    target: { kind: 'turn', botId: appId, chatId: `headless_${headlessId}` },
    envelope: { format: 'text', sourceName: 'headless-harness', trusted: false },
    instruction: 'fresh direct dispatch',
    options: { asyncReturnSessionId: true },
  }, { larkAppId: appId, activeSessions, callerPid: process.pid });
  expect(response.ok).toBe(true);
  expect(switched).toBe(true);
  const sessionId = response.target?.sessionId;
  if (!sessionId) throw new Error('fresh dispatch did not return a session id');

  const expected = {
    latestTriggerId: response.triggerId,
    originSessionId: 'parent',
    originTurnId: 'om_fresh_caller',
    originOpenId: 'ou_fresh_caller',
  };
  expect(state.rows.get(sessionId)?.headless).toMatchObject(expected);
  expect(readHeadlessSession(headlessId)).toMatchObject(expected);
});

it('does not record the child as its own origin when addressed by chatId only', async () => {
  state.apiOnly = false;
  const activeSessions = new Map<string, DaemonSession>();
  const created = await createHeadlessSession(activeSessions, undefined, {
    larkAppId: appId,
    title: 'self origin',
    workingDir: root,
  });
  expect(created.ok).toBe(true);
  if (!created.ok) throw new Error(created.error);

  state.rows.set('parent', {
    sessionId: 'parent',
    larkAppId: appId,
    replyTargets: { om_parent: humanEntry('ou_parent') },
  });

  setCallerTurn('om_parent');
  const first = await triggerSessionTurn({
    source: { type: 'headless', requestId: created.headlessId },
    target: { kind: 'turn', botId: appId, sessionId: created.sessionId },
    envelope: { format: 'text', sourceName: 'headless-harness', trusted: false },
    instruction: 'first dispatch',
    options: { asyncReturnSessionId: true },
  }, { larkAppId: appId, activeSessions, callerPid: process.pid });
  expect(first.ok).toBe(true);

  // The calling process now runs inside the child's own tree. Address the
  // existing session by its headless chatId (no target.sessionId), so the
  // entry snapshot cannot know the resolved child session id.
  const markers = join(root, '.botmux-cli-pids');
  mkdirSync(markers, { recursive: true });
  writeFileSync(
    join(markers, String(process.pid)),
    JSON.stringify({ sessionId: created.sessionId, turnId: 'om_self' }),
  );
  const second = await triggerSessionTurn({
    source: { type: 'headless', requestId: created.headlessId },
    target: { kind: 'turn', botId: appId, chatId: `headless_${created.headlessId}` },
    envelope: { format: 'text', sourceName: 'headless-harness', trusted: false },
    instruction: 'self dispatch',
  }, { larkAppId: appId, activeSessions, callerPid: process.pid });
  expect(second.ok, JSON.stringify(second)).toBe(true);

  // The trigger itself is still recorded, but self-attribution is cleared.
  expect(readHeadlessSession(created.headlessId)).toMatchObject({
    latestTriggerId: second.triggerId,
  });
  expect(readHeadlessSession(created.headlessId)).not.toHaveProperty('originSessionId');
  const target = state.forks[0]?.ds as DaemonSession | undefined;
  expect(target?.session.headless).not.toHaveProperty('originSessionId');
});
