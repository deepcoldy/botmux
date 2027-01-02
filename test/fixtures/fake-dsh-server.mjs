#!/usr/bin/env node
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
/**
 * Fake dsh SDK JSON-RPC server for dsh-runner tests.
 *
 * Speaks the deepseek-harness SDK runtime protocol over stdio
 * (newline-delimited JSON-RPC):
 *   - initialize  -> {serverInfo}
 *   - session/prompt -> {messageId}, then async notifications:
 *       session.event (tool/call, assistant/message, tool/result),
 *       session.status idle
 *   - shutdown -> {}
 *
 * Scenarios via FAKE_DSH_SCENARIO:
 *   happy (default) - full event stream with assistant text + usage
 *   reasoning       - real DSH reasoning, interim text, tool call/result, then final text + usage
 *   multi-step      - two assistant/message events; only the last is the final
 *                     answer, usage accumulates, and its two text blocks join
 *                     with no separator
 *   stale           - stale assistant/message + idle BEFORE this turn's
 *                     inbox receipt; the runner must drop them
 *   early-receipt   - receipt + events + idle are sent BEFORE the JSON-RPC
 *                     response (real async ordering)
 *   retry           - first session/prompt fails with a JSON-RPC error, the
 *                     second runs the happy path (preamble must survive)
 *   bad-prompt-ack  - first session/prompt returns no messageId, the second
 *                     runs the happy path (preamble must survive)
 *   bad-initialize  - initialize returns no server identity
 *   model-not-ready - the first two initialize calls fail with "has no configured
 *                     model" (a plugin provider still registering its models)
 *   initialize-error - every initialize fails with an unrelated JSON-RPC error
 *   initialize-timeout-once - the first process drops initialize, the next responds
 *   error           - session/prompt fails with a JSON-RPC error
 *   turn-error      - prompt accepted, but the turn ends with an LLM error
 *                     (like the real 401 path): no assistant/message, a
 *                     turn/end with reason.error — the runner must surface it
 *   empty           - tool calls only, no assistant text (empty final)
 *   hang            - never goes idle (exercises the turn watchdog)
 *   progressive     - tool progress outlasts the idle watchdog, then completes
 *   endless-progress - tool progress never completes (exercises the hard limit)
 *   unclaimed-progress - tool notifications without a matching inbox receipt
 *   subagent-yield  - parallel children yield Turn 1; session/wait joins Turn 2
 *   autonomous-goal - an autonomous native turn starts after Turn 1 settles
 */

const scenario = process.env.FAKE_DSH_SCENARIO ?? 'happy';
let finalText = process.env.FAKE_DSH_FINAL_TEXT ?? '你好，我是 dsh。';
const logPath = process.env.FAKE_DSH_LOG;

if (process.argv[2] === '--version') {
  if (process.env.FAKE_DSH_VERSION) console.log(process.env.FAKE_DSH_VERSION);
  process.exit(process.env.FAKE_DSH_VERSION ? 0 : 1);
}
if (process.argv[2] === 'plugin') {
  const args = process.argv.slice(2);
  if (logPath) appendFileSync(logPath, JSON.stringify({ plugin: args }) + '\n');
  if (args.includes('--save-exact') && !process.env.FAKE_DSH_SKIP_INSTALL) {
    const profile = join(process.env.DSH_HOME, 'profiles', args[2]);
    const manifestPath = join(profile, 'package.json');
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
    for (const spec of args.slice(args.indexOf('--save-exact') + 1)) {
      const at = spec.lastIndexOf('@');
      const name = spec.slice(0, at);
      const version = spec.slice(at + 1);
      manifest.dependencies[name] = version;
      const dir = join(profile, 'node_modules', name);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'package.json'), JSON.stringify({ name, version }));
    }
    writeFileSync(manifestPath, JSON.stringify(manifest));
  }
  process.exit(Number(process.env.FAKE_DSH_INSTALL_EXIT ?? 0));
}
const storeDir = process.env.FAKE_DSH_STORE;
const nativeFile = id => join(storeDir, encodeURIComponent(id) + '.json');
let restored = false;
let activeCwd = process.cwd();
const expectedEnv = process.env.FAKE_DSH_EXPECT_ENV_JSON
  ? JSON.parse(process.env.FAKE_DSH_EXPECT_ENV_JSON)
  : {};
const expectedAbsentEnv = (process.env.FAKE_DSH_EXPECT_ABSENT_ENV ?? '')
  .split(',')
  .map(name => name.trim())
  .filter(Boolean);

for (const [name, expected] of Object.entries(expectedEnv)) {
  if (process.env[name] !== expected) {
    process.stderr.write(`expected env ${name} to match test value\n`);
    process.exit(2);
  }
}
for (const name of expectedAbsentEnv) {
  if (process.env[name] !== undefined) {
    process.stderr.write(`expected env ${name} to be absent\n`);
    process.exit(2);
  }
}

const launch = {
  argv: process.argv.slice(2),
  cwd: process.cwd(),
  dshHome: process.env.DSH_HOME,
  sessionRoot: process.env.DSH_SESSION_ROOT,
  askTimeout: process.env.BOTMUX_DSH_ASK_TIMEOUT_MS,
};
if (process.argv.includes('--dump-config')) {
  if (logPath) appendFileSync(logPath, JSON.stringify({ dump: launch }) + '\n');
  if (process.env.FAKE_DSH_CONFIG_ERROR) {
    process.stdout.write(process.env.FAKE_DSH_CONFIG ?? '[]\n');
    process.stderr.write(process.env.FAKE_DSH_CONFIG_ERROR);
    process.exit(2);
  }
  process.stdout.write(process.env.FAKE_DSH_CONFIG ?? '[]\n');
  process.exit(0);
}
if (logPath) appendFileSync(logPath, JSON.stringify(launch) + '\n');

let inputBuffer = '';
let promptCount = 0;
let initializeCount = 0;
let lastPrompt;

let outputBatch;
function send(obj) {
  const line = JSON.stringify(obj) + '\n';
  if (outputBatch) outputBatch.push(line);
  else process.stdout.write(line);
}
function flushOutputBatch() {
  const lines = outputBatch;
  outputBatch = undefined;
  process.stdout.write(lines.join(''));
}

function notify(method, params) {
  send({ jsonrpc: '2.0', method, params });
}

function sessionEvent(sessionId, event) {
  notify('session.event', { sessionId, event });
}

function sendInboxReceipt(sessionId, messageId) {
  sessionEvent(sessionId, {
    type: 'agent/inbox/spliced',
    data: { inserted: [{ id: messageId, role: 'user' }] },
  });
}

function runHappyTurn(sessionId, messageId) {
  sendInboxReceipt(sessionId, messageId);
  const callId = 'call_test_1';
  sessionEvent(sessionId, {
    type: 'tool/call',
    data: { callId, name: 'bash', arguments: '{"command":"echo hi"}' },
  });
  sessionEvent(sessionId, {
    type: 'assistant/message',
    data: {
      message: {
        role: 'assistant',
        content: [
          { type: 'reasoning', text: 'thinking...' },
          { type: 'text', text: finalText },
        ],
      },
      usage: { inputTokens: 100, outputTokens: 42, cacheReadTokens: 10, reasoningTokens: 8 },
    },
  });
  sessionEvent(sessionId, {
    type: 'tool/result',
    data: {
      message: {
        source: { callId },
        content: [{ type: 'tool-result', content: [{ type: 'text', text: 'hi\n' }], isError: false }],
      },
    },
  });
  notify('session.status', { sessionId, status: 'idle' });
}

function runReasoningTurn(sessionId, messageId) {
  sendInboxReceipt(sessionId, messageId);
  const callId = 'call_cot_1';
  const args = '{"command":"echo cot-probe"}';
  sessionEvent(sessionId, {
    type: 'assistant/message',
    data: {
      message: {
        role: 'assistant',
        content: [
          { type: 'reasoning', text: '先确认命令' },
          { type: 'text', text: '先执行一下命令。' },
          { type: 'tool-call', id: callId, name: 'bash', arguments: args },
        ],
      },
    },
  });
  sessionEvent(sessionId, {
    type: 'tool/call',
    data: { callId, name: 'bash', arguments: args },
  });
  sessionEvent(sessionId, {
    type: 'tool/result',
    data: {
      message: {
        role: 'tool', source: { kind: 'tool', callId }, toolCallId: callId,
        content: [{ type: 'text', text: 'cot-probe\n' }], isError: false,
      },
    },
  });
  sessionEvent(sessionId, {
    type: 'assistant/message',
    data: {
      message: {
        role: 'assistant',
        content: [
          { type: 'reasoning', text: '输出已确认' },
          { type: 'text', text: finalText },
        ],
      },
      usage: { inputTokens: 100, outputTokens: 42, cacheReadTokens: 10, reasoningTokens: 8 },
    },
  });
  notify('session.status', { sessionId, status: 'idle' });
}

function runMultiStepTurn(sessionId, messageId) {
  sendInboxReceipt(sessionId, messageId);
  const callId = 'call_multi_1';
  sessionEvent(sessionId, {
    type: 'tool/call',
    data: { callId, name: 'bash', arguments: '{"command":"ls"}' },
  });
  sessionEvent(sessionId, {
    type: 'assistant/message',
    data: {
      message: { role: 'assistant', content: [{ type: 'text', text: '中间步骤的阶段性文本' }] },
      usage: { inputTokens: 100, outputTokens: 20, cacheReadTokens: 5, cacheWriteTokens: 3 },
    },
  });
  sessionEvent(sessionId, {
    type: 'tool/result',
    data: {
      message: {
        source: { callId },
        content: [{ type: 'tool-result', content: [], isError: false }],
      },
    },
  });
  sessionEvent(sessionId, {
    type: 'assistant/message',
    data: {
      // Two text blocks in one message concatenate with no separator.
      message: { role: 'assistant', content: [{ type: 'text', text: '你好，' }, { type: 'text', text: '我是 dsh。' }] },
      usage: { inputTokens: 50, outputTokens: 30, cacheReadTokens: 2, cacheWriteTokens: 1 },
    },
  });
  notify('session.status', { sessionId, status: 'idle' });
}

function assistantText(sessionId, turn, text, usage) {
  sessionEvent(sessionId, {
    type: 'assistant/message',
    data: {
      turn, step: 1,
      message: { role: 'assistant', content: [{ type: 'text', text }] },
      ...(usage ? { usage } : {}),
    },
  });
}

function nativeTurnStart(sessionId, turn) {
  sessionEvent(sessionId, { type: 'turn/start', data: { turn } });
}

function nativeTurnEnd(sessionId, turn, reason = { kind: 'completed' }) {
  sessionEvent(sessionId, { type: 'turn/end', data: { turn, reason } });
}

function userMessage(sessionId, id, source = { kind: 'user' }) {
  sessionEvent(sessionId, { type: 'user/message', data: { id, source } });
}

function waitForGate(path, callback) {
  if (!path) {
    setTimeout(callback, 50);
    return;
  }
  const poll = setInterval(() => {
    if (!existsSync(path)) return;
    clearInterval(poll);
    callback();
  }, 20);
}

let subagentWaitRequest;
let subagentFinalized = false;
const runtimeChildren = new Set();

function maybeCompleteSubagentWait(msg, sessionId) {
  if (!subagentWaitRequest || !subagentFinalized || runtimeChildren.size > 0) return;
  const request = subagentWaitRequest;
  subagentWaitRequest = undefined;
  if (logPath) appendFileSync(logPath, JSON.stringify({ waitCompleted: sessionId }) + '\n');
  send({ jsonrpc: '2.0', id: request.id, result: {} });
}

function runSubagentYieldTurn(sessionId, messageId) {
  sendInboxReceipt(sessionId, messageId);
  nativeTurnStart(sessionId, 1);
  for (const childSessionId of ['child-a', 'child-b']) {
    runtimeChildren.add(childSessionId);
    notify('subagent.started', { parentSessionId: sessionId, childSessionId });
  }
  notify('subagent.started', { parentSessionId: 'session-other', childSessionId: 'child-foreign' });
  assistantText(sessionId, 1, '正在等待两个子任务完成后汇总', {
    inputTokens: 10, outputTokens: 5, cacheReadTokens: 1, cacheWriteTokens: 2,
  });
  nativeTurnEnd(sessionId, 1);
  notify('session.status', { sessionId, status: 'idle' });
  if (logPath) appendFileSync(logPath, JSON.stringify({ subagentYielded: sessionId }) + '\n');
  if (process.env.FAKE_DSH_SUBAGENT_STALL === '1') {
    let count = 0;
    setInterval(() => {
      notify('subagent.started', { parentSessionId: sessionId, childSessionId: `child-stall-${++count}` });
    }, 90);
    return;
  }

  waitForGate(process.env.FAKE_DSH_SUBAGENT_RELEASE, () => {
    runtimeChildren.delete('child-a');
    notify('subagent.finished', {
      provider: 'spawn', agentId: 'child-a', parentSessionId: sessionId, childSessionId: 'child-a',
      status: 'ok', stopReason: 'completed',
    });
    // Duplicate and orphan completions must not create a negative count or
    // settle the root before its actual final turn.
    notify('subagent.finished', {
      provider: 'spawn', agentId: 'child-a', parentSessionId: sessionId, childSessionId: 'child-a',
      status: 'ok', stopReason: 'completed',
    });
    notify('subagent.finished', {
      provider: 'spawn', agentId: 'orphan', parentSessionId: sessionId, childSessionId: 'orphan',
      status: 'error', stopReason: 'error',
    });
    notify('subagent.finished', {
      provider: 'spawn', agentId: 'foreign', parentSessionId: 'session-other', childSessionId: 'child-b',
      status: 'error', stopReason: 'error',
    });
    runtimeChildren.delete('child-b');
    if (process.env.FAKE_DSH_OMIT_FINISHED !== '1') {
      notify('subagent.finished', {
        provider: 'spawn', agentId: 'child-b', parentSessionId: sessionId, childSessionId: 'child-b',
        status: process.env.FAKE_DSH_SUBAGENT_SECOND_STATUS ?? 'ok',
        stopReason: process.env.FAKE_DSH_SUBAGENT_SECOND_STATUS === 'error' ? 'error' : 'completed',
      });
    }
    notify('session.status', { sessionId, status: 'running' });
    nativeTurnStart(sessionId, 2);
    if (process.env.FAKE_DSH_SUBAGENT_NO_ROOT_TEXT !== '1') {
      assistantText(sessionId, 2, '两个子任务已结束，这是最终汇总。', {
        inputTokens: 20, outputTokens: 7, cacheReadTokens: 3, cacheWriteTokens: 4,
      });
    }
    nativeTurnEnd(sessionId, 2);
    notify('session.status', { sessionId, status: 'idle' });
    subagentFinalized = true;
    if (logPath) appendFileSync(logPath, JSON.stringify({ subagentFinalized: sessionId }) + '\n');
    for (const request of pendingNativeWaits) maybeCompleteSubagentWait(request, sessionId);
  });
}

const pendingNativeWaits = new Set();
let goalAutonomousFinished = false;
let deferredGoalUser;

function emitUserNativeTurn(sessionId, messageId, turn = 3) {
  notify('session.status', { sessionId, status: 'running' });
  nativeTurnStart(sessionId, turn);
  userMessage(sessionId, messageId);
  assistantText(sessionId, turn, finalText, {
    inputTokens: 100, outputTokens: 42, cacheReadTokens: 10, reasoningTokens: 8,
  });
  nativeTurnEnd(sessionId, turn);
  notify('session.status', { sessionId, status: 'idle' });
}

function runGoalUserTurn(sessionId, messageId, turn = 3) {
  sendInboxReceipt(sessionId, messageId);
  const run = () => emitUserNativeTurn(sessionId, messageId, turn);
  if (goalAutonomousFinished) run();
  else deferredGoalUser = run;
}

function runImmediateUserTurn(sessionId, messageId, turn = 3) {
  sendInboxReceipt(sessionId, messageId);
  emitUserNativeTurn(sessionId, messageId, turn);
}

function runGoalRaceInitial(sessionId, messageId) {
  sendInboxReceipt(sessionId, messageId);
  nativeTurnStart(sessionId, 1);
  userMessage(sessionId, messageId);
  assistantText(sessionId, 1, '首轮 Goal 过渡答复', {
    inputTokens: 100, outputTokens: 42, cacheReadTokens: 10, cacheWriteTokens: 1,
  });
  nativeTurnEnd(sessionId, 1);
  notify('session.status', { sessionId, status: 'idle' });
}

function runGoalUserRace(sessionId, messageId) {
  // The user's durable inbox receipt precedes an older, already-scheduled Goal
  // turn. Only the later user/message identifies the user's actual native turn.
  sendInboxReceipt(sessionId, messageId);
  notify('session.status', { sessionId, status: 'running' });
  nativeTurnStart(sessionId, 2);
  userMessage(sessionId, 'goal-round-2', { kind: 'goal', goalId: 'goal-1', revision: 1, round: 2 });
  assistantText(sessionId, 2, '旧 Goal 的最终答复', {
    inputTokens: 20, outputTokens: 7, cacheReadTokens: 2, cacheWriteTokens: 3,
  });
  nativeTurnEnd(sessionId, 2);
  notify('session.status', { sessionId, status: 'idle' });
  nativeTurnStart(sessionId, 3);
  userMessage(sessionId, messageId);
  // A stale idle before the user's own terminal must not settle Turn 3.
  notify('session.status', { sessionId, status: 'idle' });
  assistantText(sessionId, 3, '新用户自己的最终答复', {
    inputTokens: 30, outputTokens: 8, cacheReadTokens: 4, cacheWriteTokens: 1,
  });
  // Nor may a late assistant from the already-finished Goal replace that text.
  assistantText(sessionId, 2, 'LATE_OLD_ASSISTANT', {
    inputTokens: 999, outputTokens: 999,
  });
  nativeTurnEnd(sessionId, 3);
  notify('session.status', { sessionId, status: 'idle' });
  if (logPath) appendFileSync(logPath, JSON.stringify({ raceCompleted: true }) + '\n');
}

function runAutonomousGoalTurn(sessionId, messageId) {
  sendInboxReceipt(sessionId, messageId);
  nativeTurnStart(sessionId, 1);
  assistantText(sessionId, 1, '首轮 Goal 过渡答复', {
    inputTokens: 100, outputTokens: 42, cacheReadTokens: 10, cacheWriteTokens: 1,
  });
  nativeTurnEnd(sessionId, 1);
  notify('session.status', { sessionId, status: 'idle' });
  if (logPath) appendFileSync(logPath, JSON.stringify({ goalInitialIdle: sessionId }) + '\n');

  waitForGate(process.env.FAKE_DSH_AUTONOMOUS_RELEASE, () => {
    // A same-named turn on another session is never this runner's continuation.
    nativeTurnStart('session-other', 2);
    assistantText('session-other', 2, 'FOREIGN_AUTONOMOUS_OUTPUT');
    notify('session.status', { sessionId: 'session-other', status: 'idle' });
    notify('session.status', { sessionId, status: 'running' });
    nativeTurnStart(sessionId, 2);
    nativeTurnStart(sessionId, 2); // duplicate start is idempotent
    assistantText(sessionId, 2, process.env.FAKE_DSH_AUTONOMOUS_HANG === '1'
      ? '自主轮次尚未完成的残片' : 'Goal 自主续跑最终答复', {
      inputTokens: 20, outputTokens: 7, cacheReadTokens: 2, cacheWriteTokens: 3,
    });
    if (logPath) appendFileSync(logPath, JSON.stringify({ autonomousStarted: sessionId }) + '\n');
    if (process.env.FAKE_DSH_AUTONOMOUS_HANG === '1') return;
    waitForGate(process.env.FAKE_DSH_AUTONOMOUS_FINISH, () => {
      nativeTurnEnd(sessionId, 2, process.env.FAKE_DSH_AUTONOMOUS_ABORT === '1'
        ? { kind: 'aborted', reason: { kind: 'user' } } : { kind: 'completed' });
      notify('session.status', { sessionId, status: 'idle' });
      if (logPath) appendFileSync(logPath, JSON.stringify({ autonomousEnded: sessionId }) + '\n');
      if (process.env.FAKE_DSH_AUTONOMOUS_ABORT !== '1') {
        nativeTurnStart(sessionId, 1);
        assistantText(sessionId, 1, 'LATE_OLD_OUTPUT');
        nativeTurnEnd(sessionId, 1);
        notify('session.status', { sessionId, status: 'idle' });
      }
      goalAutonomousFinished = true;
      const deferred = deferredGoalUser;
      deferredGoalUser = undefined;
      deferred?.();
    });
  });
}

function runPersistentGoalInitial(sessionId, messageId) {
  runGoalRaceInitial(sessionId, messageId);
  setTimeout(() => {
    notify('session.status', { sessionId, status: 'running' });
    nativeTurnStart(sessionId, 2);
    userMessage(sessionId, 'goal-round-2', { kind: 'goal', goalId: 'goal-1', revision: 1, round: 2 });
    assistantText(sessionId, 2, 'GOAL_ROUND_2', {
      inputTokens: 20, outputTokens: 7, cacheReadTokens: 2, cacheWriteTokens: 3,
    });
    nativeTurnEnd(sessionId, 2);
    notify('session.status', { sessionId, status: 'idle' });
  }, 50);
}

function runPersistentGoalUserTurn(sessionId, messageId) {
  sendInboxReceipt(sessionId, messageId);
  emitUserNativeTurn(sessionId, messageId, 3);
  setTimeout(() => {
    notify('session.status', { sessionId, status: 'running' });
    nativeTurnStart(sessionId, 4);
    userMessage(sessionId, 'goal-round-4', { kind: 'goal', goalId: 'goal-1', revision: 1, round: 4 });
    assistantText(sessionId, 4, 'GOAL_ROUND_4', {
      inputTokens: 30, outputTokens: 9, cacheReadTokens: 4, cacheWriteTokens: 1,
    });
    nativeTurnEnd(sessionId, 4);
    notify('session.status', { sessionId, status: 'idle' });
    if (logPath) appendFileSync(logPath, JSON.stringify({ persistentGoalRoundFour: sessionId }) + '\n');
  }, 50);
}

function runLateGoalInitial(sessionId, messageId) {
  sendInboxReceipt(sessionId, messageId);
  nativeTurnStart(sessionId, 1);
  userMessage(sessionId, messageId);
  assistantText(sessionId, 1, '首轮 Goal 过渡答复', {
    inputTokens: 100, outputTokens: 42, cacheReadTokens: 10, cacheWriteTokens: 1,
  });
  sessionEvent(sessionId, {
    type: 'goal/change',
    data: {
      operation: 'create',
      goal: { id: 'goal-1', revision: 1, objective: 'persist across users', phase: 'active', maxGoalRounds: 8 },
      roundsStarted: 0,
    },
  });
  nativeTurnEnd(sessionId, 1);
  notify('session.status', { sessionId, status: 'idle' });
}

function runLateGoalUserTurn(sessionId, messageId) {
  sendInboxReceipt(sessionId, messageId);
  emitUserNativeTurn(sessionId, messageId, 2);
  setTimeout(() => {
    notify('session.status', { sessionId, status: 'running' });
    nativeTurnStart(sessionId, 3);
    userMessage(sessionId, 'goal-round-2', { kind: 'goal', goalId: 'goal-1', revision: 1, round: 2 });
    assistantText(sessionId, 3, 'LATE_GOAL_ROUND_2', {
      inputTokens: 20, outputTokens: 7, cacheReadTokens: 2, cacheWriteTokens: 3,
    });
    nativeTurnEnd(sessionId, 3);
    notify('session.status', { sessionId, status: 'idle' });
  }, 50);
}

function runAutonomousSubagentInitial(sessionId, messageId) {
  runGoalRaceInitial(sessionId, messageId);
  setTimeout(() => {
    notify('session.status', { sessionId, status: 'running' });
    nativeTurnStart(sessionId, 2);
    userMessage(sessionId, 'goal-round-2', { kind: 'goal', goalId: 'goal-1', revision: 1, round: 2 });
    for (const childSessionId of ['child-a', 'child-b']) {
      notify('subagent.started', { parentSessionId: sessionId, childSessionId });
    }
    assistantText(sessionId, 2, '自主 Goal 正在等待子任务', {
      inputTokens: 20, outputTokens: 7, cacheReadTokens: 2, cacheWriteTokens: 3,
    });
    nativeTurnEnd(sessionId, 2);
    notify('session.status', { sessionId, status: 'idle' });
    if (logPath) appendFileSync(logPath, JSON.stringify({ autonomousSubagentYielded: sessionId }) + '\n');
    waitForGate(process.env.FAKE_DSH_AUTONOMOUS_SUBAGENT_RELEASE, () => {
      for (const childSessionId of ['child-a', 'child-b']) {
        notify('subagent.finished', { parentSessionId: sessionId, childSessionId, status: 'ok' });
      }
      notify('session.status', { sessionId, status: 'running' });
      nativeTurnStart(sessionId, 3);
      userMessage(sessionId, 'goal-round-3', { kind: 'goal', goalId: 'goal-1', revision: 1, round: 3 });
      assistantText(sessionId, 3, '自主 Goal 子任务最终汇总', {
        inputTokens: 30, outputTokens: 9, cacheReadTokens: 4, cacheWriteTokens: 1,
      });
      nativeTurnEnd(sessionId, 3);
      notify('session.status', { sessionId, status: 'idle' });
      if (logPath) appendFileSync(logPath, JSON.stringify({ autonomousSubagentFinalized: sessionId }) + '\n');
      for (const request of pendingNativeWaits) {
        send({ jsonrpc: '2.0', id: request.id, result: {} });
        pendingNativeWaits.delete(request);
      }
    });
  }, 50);
}

let deferredAdversarialUser;

function runAdversarialInterveneInitial(sessionId, messageId) {
  sendInboxReceipt(sessionId, messageId);
  nativeTurnStart(sessionId, 1);
  userMessage(sessionId, messageId);
  assistantText(sessionId, 1, 'ADV_ORIGIN_FINAL', {
    inputTokens: 5, outputTokens: 2, cacheReadTokens: 1, cacheWriteTokens: 1,
  });
  sessionEvent(sessionId, {
    type: 'goal/change', data: { operation: 'create', goal: { id: 'adv-goal', revision: 1 } },
  });
  nativeTurnEnd(sessionId, 1);
  notify('session.status', { sessionId, status: 'idle' });
  setTimeout(() => {
    const timed = process.env.FAKE_DSH_ADV_TIMER_CHAIN === '1';
    if (timed) outputBatch = [];
    notify('session.status', { sessionId, status: 'running' });
    nativeTurnStart(sessionId, 2);
    userMessage(sessionId, 'adv-goal-round-2', { kind: 'goal', goalId: 'adv-goal', round: 2 });
    notify('subagent.started', { parentSessionId: sessionId, childSessionId: 'adv-child' });
    assistantText(sessionId, 2, 'ADV_GOAL_TRANSITION', {
      inputTokens: 20, outputTokens: 7, cacheReadTokens: 2, cacheWriteTokens: 3,
    });
    nativeTurnEnd(sessionId, 2);
    notify('session.status', { sessionId, status: 'idle' });
    if (logPath) appendFileSync(logPath, JSON.stringify({ advAutonomousYielded: true }) + '\n');
    if (timed) {
      const emitSummary = turn => {
        notify('session.status', { sessionId, status: 'running' });
        nativeTurnStart(sessionId, turn);
        userMessage(sessionId, `adv-timer-goal-${turn}`, {
          kind: 'goal', goalId: 'adv-goal', round: turn,
        });
        assistantText(sessionId, turn, `ADV_TIMER_SUMMARY_${turn}`, {
          inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0,
        });
        nativeTurnEnd(sessionId, turn);
        notify('session.status', { sessionId, status: 'idle' });
      };
      // End the control stream exactly at the deadline. In the merge case
      // also send late frames to expose a runner that resets its budget.
      const merge = process.env.FAKE_DSH_ADV_TIMER_NO_MERGE !== '1';
      for (let at = 100; at <= 2_200; at += 100) {
        if (at === 800) notify('fixture/clock', { at: 799 });
        notify('fixture/clock', { at });
        if (!merge && at === 800) break;
        notify('subagent.started', {
          parentSessionId: sessionId, childSessionId: 'adv-keepalive-' + at,
        });
        if (merge && at === 600) emitSummary(3);
        if (merge && at === 1_200) emitSummary(4);
      }
      flushOutputBatch();
      return;
    }
    waitForGate(process.env.FAKE_DSH_ADV_RELEASE, () => {
      notify('subagent.finished', {
        parentSessionId: sessionId, childSessionId: 'adv-child', status: 'ok', stopReason: 'completed',
      });
      notify('session.status', { sessionId, status: 'running' });
      const goalSummaryTurn = process.env.FAKE_DSH_ADV_SUMMARY_BEFORE_USER === '1' ? 3 : 4;
      nativeTurnStart(sessionId, goalSummaryTurn);
      userMessage(sessionId, `adv-goal-round-${goalSummaryTurn}`, {
        kind: 'goal', goalId: 'adv-goal', round: goalSummaryTurn,
      });
      assistantText(sessionId, goalSummaryTurn, 'ADV_GOAL_SUMMARY', {
        inputTokens: 30, outputTokens: 9, cacheReadTokens: 4, cacheWriteTokens: 1,
      });
      nativeTurnEnd(sessionId, goalSummaryTurn);
      notify('session.status', { sessionId, status: 'idle' });
      const deferredUser = deferredAdversarialUser;
      deferredAdversarialUser = undefined;
      deferredUser?.();
      for (const request of pendingNativeWaits) {
        send({ jsonrpc: '2.0', id: request.id, result: {} });
        pendingNativeWaits.delete(request);
      }
      if (logPath) appendFileSync(logPath, JSON.stringify({ advSummaryReleased: true }) + '\n');
    });
  }, 50);
}

function runAdversarialInterveneUser(sessionId, messageId) {
  sendInboxReceipt(sessionId, messageId);
  if (process.env.FAKE_DSH_ADV_SUMMARY_BEFORE_USER === '1') {
    deferredAdversarialUser = () => emitUserNativeTurn(sessionId, messageId, 4);
    return;
  }
  emitUserNativeTurn(sessionId, messageId, 3);
}

function runAdversarialResumeOrigin(sessionId, messageId) {
  sendInboxReceipt(sessionId, messageId);
  nativeTurnStart(sessionId, 1);
  userMessage(sessionId, messageId);
  assistantText(sessionId, 1, 'ADV_RESUME_ORIGIN', {
    inputTokens: 5, outputTokens: 2, cacheReadTokens: 1, cacheWriteTokens: 1,
  });
  sessionEvent(sessionId, {
    type: 'goal/change', data: { operation: 'create', goal: { id: 'adv-resume-goal', revision: 1 } },
  });
  nativeTurnEnd(sessionId, 1);
  notify('session.status', { sessionId, status: 'idle' });
}

function runAdversarialResumeUserThenGoal(sessionId, messageId) {
  sendInboxReceipt(sessionId, messageId);
  emitUserNativeTurn(sessionId, messageId, 2);
  setTimeout(() => {
    notify('session.status', { sessionId, status: 'running' });
    nativeTurnStart(sessionId, 3);
    userMessage(sessionId, 'adv-resume-goal-round', { kind: 'goal', goalId: 'adv-resume-goal', round: 2 });
    assistantText(sessionId, 3, 'ADV_RESUMED_GOAL_FINAL', {
      inputTokens: 20, outputTokens: 7, cacheReadTokens: 2, cacheWriteTokens: 3,
    });
    nativeTurnEnd(sessionId, 3);
    notify('session.status', { sessionId, status: 'idle' });
    if (logPath) appendFileSync(logPath, JSON.stringify({ advResumedGoalCompleted: true }) + '\n');
    if (process.env.FAKE_DSH_ADV_EXTRA_B_FOLLOWUP === '1') {
      setTimeout(() => {
        notify('session.status', { sessionId, status: 'running' });
        nativeTurnStart(sessionId, 4);
        userMessage(sessionId, 'adv-user-b-native-continuation');
        assistantText(sessionId, 4, 'ADV_VALID_B_CONTINUATION', {
          inputTokens: 2, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0,
        });
        nativeTurnEnd(sessionId, 4);
        notify('session.status', { sessionId, status: 'idle' });
        if (logPath) appendFileSync(logPath, JSON.stringify({ advValidBContinuationCompleted: true }) + '\n');
      }, 100);
    }
  }, 50);
}

/** Stale notifications from a previous turn arrive BEFORE this turn's
 *  receipt; the runner must drop them and only own what follows the receipt. */
function runStaleTurn(sessionId, messageId) {
  sessionEvent(sessionId, {
    type: 'assistant/message',
    data: {
      message: { role: 'assistant', content: [{ type: 'text', text: 'STALE' }] },
      usage: { inputTokens: 999, outputTokens: 999 },
    },
  });
  notify('session.status', { sessionId, status: 'idle' });
  sendInboxReceipt(sessionId, messageId);
  sessionEvent(sessionId, {
    type: 'assistant/message',
    data: {
      message: { role: 'assistant', content: [{ type: 'text', text: finalText }] },
      usage: { inputTokens: 10, outputTokens: 5 },
    },
  });
  notify('session.status', { sessionId, status: 'idle' });
}

/** A turn that fails at the LLM call (mirrors the real 401 path): no
 *  assistant/message, just a turn/end with an error reason. */
function runTurnErrorTurn(sessionId, messageId) {
  sendInboxReceipt(sessionId, messageId);
  sessionEvent(sessionId, { type: 'turn/start', data: { turn: 1 } });
  sessionEvent(sessionId, {
    type: 'turn/end',
    data: { turn: 1, reason: { kind: 'error', error: { message: 'Authentication Fails', code: 'AUTH', status: 401 } } },
  });
  notify('session.status', { sessionId, status: 'idle' });
}

function runEmptyTurn(sessionId, messageId) {
  sendInboxReceipt(sessionId, messageId);
  sessionEvent(sessionId, {
    type: 'tool/call',
    data: { callId: 'call_empty', name: 'bash', arguments: '{}' },
  });
  sessionEvent(sessionId, {
    type: 'tool/result',
    data: {
      message: {
        source: { callId: 'call_empty' },
        content: [{ type: 'tool-result', content: [], isError: false }],
      },
    },
  });
  notify('session.status', { sessionId, status: 'idle' });
}

function runProgressiveTurn(sessionId, messageId, endless = false) {
  sendInboxReceipt(sessionId, messageId);
  let count = 0;
  const interval = setInterval(() => {
    const callId = `call_progress_${++count}`;
    sessionEvent(sessionId, {
      type: 'tool/call',
      data: { callId, name: 'bash', arguments: '{"command":"echo progress"}' },
    });
    sessionEvent(sessionId, {
      type: 'tool/result',
      data: {
        message: {
          source: { callId },
          content: [{ type: 'tool-result', content: [], isError: false }],
        },
      },
    });
    if (count === 9 && !endless) {
      clearInterval(interval);
      sessionEvent(sessionId, {
        type: 'assistant/message',
        data: { message: { role: 'assistant', content: [{ type: 'text', text: finalText }] } },
      });
      notify('session.status', { sessionId, status: 'idle' });
    }
  }, 90);
}

function runUnclaimedProgress(sessionId) {
  let count = 0;
  setInterval(() => {
    sessionEvent(sessionId, {
      type: 'tool/call',
      data: { callId: `unclaimed_${++count}`, name: 'bash', arguments: '{}' },
    });
  }, 90);
}

function handleLine(line) {
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    return;
  }
  if (msg.method === 'initialize') {
    if (logPath) appendFileSync(logPath, JSON.stringify({ initialize: msg.params }) + '\n');
    initializeCount++;
    if (scenario === 'initialize-timeout-once') {
      const attempt = join(storeDir, '.first-initialize');
      mkdirSync(storeDir, { recursive: true });
      if (!existsSync(attempt)) {
        writeFileSync(attempt, '');
        return;
      }
    }
    if (scenario === 'model-not-ready' && initializeCount <= 2) {
      send({
        jsonrpc: '2.0',
        id: msg.id,
        error: { code: -32000, message: `pi-ai provider "${msg.params?.provider}" has no configured model "${msg.params?.model}"` },
      });
      return;
    }
    if (scenario === 'initialize-error') {
      send({ jsonrpc: '2.0', id: msg.id, error: { code: -32000, message: 'boom' } });
      return;
    }
    if (scenario === 'bad-initialize') {
      send({ jsonrpc: '2.0', id: msg.id, result: {} });
      return;
    }
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: { serverInfo: { name: 'fake-dsh', version: '0.0.1' } },
    });
    return;
  }
  if (msg.method === 'session/resume') {
    if (logPath) appendFileSync(logPath, JSON.stringify({ resume: msg.params }) + '\n');
    if (process.env.FAKE_DSH_RESUME_ERROR) {
      send({ jsonrpc: '2.0', id: msg.id, error: { code: -32000, message: process.env.FAKE_DSH_RESUME_ERROR } });
      return;
    }
    try {
      const stored = JSON.parse(readFileSync(nativeFile(msg.params.sessionId), 'utf8'));
      finalText = stored.memory;
      activeCwd = stored.cwd;
      restored = true;
      const reply = () => {
        send({ jsonrpc: '2.0', id: msg.id, result: {} });
        // Old output must never be forwarded as the next turn's answer.
        sessionEvent(msg.params.sessionId, { type: 'assistant/message', data: {
          message: { content: [{ type: 'text', text: 'STALE RESUME OUTPUT' }] },
        } });
        notify('session.status', { sessionId: msg.params.sessionId, status: 'idle' });
        if (process.env.FAKE_DSH_ADV_GOAL_ON_RESUME === '1') {
          setTimeout(() => {
            const sessionId = msg.params.sessionId;
            notify('session.status', { sessionId, status: 'running' });
            nativeTurnStart(sessionId, 3);
            userMessage(sessionId, 'adv-goal-resume-without-user', {
              kind: 'goal', goalId: 'adv-resume-goal', round: 2,
            });
            assistantText(sessionId, 3, 'ADV_GOAL_AFTER_RESUME_WITHOUT_USER', {
              inputTokens: 20, outputTokens: 7, cacheReadTokens: 2, cacheWriteTokens: 3,
            });
            nativeTurnEnd(sessionId, 3);
            notify('session.status', { sessionId, status: 'idle' });
            if (logPath) appendFileSync(logPath, JSON.stringify({ advGoalAfterResumeWithoutUserCompleted: true }) + '\n');
          }, 100);
        }
      };
      const delay = Number(process.env.FAKE_DSH_RESUME_DELAY_MS ?? 0);
      if (delay) setTimeout(reply, delay); else reply();
    } catch (err) {
      const error = err?.code === 'ENOENT'
        ? { code: -32603, message: `session ${JSON.stringify(msg.params.sessionId)} not found` }
        : { code: -32000, message: String(err) };
      send({ jsonrpc: '2.0', id: msg.id, error });
    }
    return;
  }
  if (msg.method === 'session/working-directory/get') {
    send({ jsonrpc: '2.0', id: msg.id, result: { cwd: activeCwd } });
    return;
  }
  if (msg.method === 'session/working-directory/set') {
    if (logPath) appendFileSync(logPath, JSON.stringify({ setCwd: msg.params }) + '\n');
    if (process.env.FAKE_DSH_CWD_ERROR) {
      send({ jsonrpc: '2.0', id: msg.id, error: { code: -32000, message: process.env.FAKE_DSH_CWD_ERROR } });
    } else if (process.env.FAKE_DSH_CWD_BAD_RESULT) {
      // The SDK reports a cwd that does not exist on disk: post-set
      // canonicalization must fail closed instead of accepting the sync.
      send({ jsonrpc: '2.0', id: msg.id, result: { cwd: `/tmp/dsh-cwd-bad-result-${process.pid}-${Date.now()}` } });
    } else {
      activeCwd = msg.params.path;
      const file = nativeFile(msg.params.sessionId);
      writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, 'utf8')), cwd: activeCwd }));
      send({ jsonrpc: '2.0', id: msg.id, result: { cwd: activeCwd } });
    }
    return;
  }
  if (msg.method === 'session/wait') {
    if (logPath) appendFileSync(logPath, JSON.stringify({ wait: msg.params }) + '\n');
    if (process.env.FAKE_DSH_ADV_EXIT_ON_WAIT === '1') {
      setTimeout(() => process.exit(0), 20);
      return;
    }
    if (process.env.FAKE_DSH_WAIT_HANG === '1') {
      // Hold the RPC without producing periodic subagent events: this isolates
      // the intervention path rather than re-arming the next turn's wait.
      return;
    }
    if (process.env.FAKE_DSH_WAIT_UNSUPPORTED === '1') {
      send({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'Method not found' } });
      return;
    }
    if (scenario === 'autonomous-subagent' || scenario === 'adv-intervene') {
      pendingNativeWaits.add(msg);
      return;
    }
    if (scenario !== 'subagent-yield') {
      send({ jsonrpc: '2.0', id: msg.id, result: {} });
      return;
    }
    pendingNativeWaits.add(msg);
    subagentWaitRequest = msg;
    maybeCompleteSubagentWait(msg, msg.params.sessionId);
    return;
  }
  if (msg.method === 'botmux/test-barrier' && process.env.BOTMUX_TEST_READY_FLUSH_BARRIER === '1') {
    if (typeof msg.params?.nonce !== 'string') {
      send({ jsonrpc: '2.0', id: msg.id, error: { code: -32602, message: 'nonce must be a string' } });
      return;
    }
    // The runner serializes this request after the prompt ACK operation. Logging
    // before the ACK gives the parent an exact downstream checkpoint: every
    // earlier prompt on that chain has already been appended to this same log.
    if (logPath) appendFileSync(logPath, JSON.stringify({ readyFlushBarrier: msg.params.nonce }) + '\n');
    send({ jsonrpc: '2.0', id: msg.id, result: {} });
    return;
  }
  if (msg.method === 'session/prompt') {
    lastPrompt = msg;
    if (logPath) appendFileSync(logPath, JSON.stringify({ prompt: msg.params }) + '\n');
    if (scenario === 'bad-prompt-ack' && promptCount === 0) {
      promptCount++;
      send({ jsonrpc: '2.0', id: msg.id, result: {} });
      return;
    }
    if (scenario === 'error' || (scenario === 'retry' && promptCount === 0)) {
      promptCount++;
      send({
        jsonrpc: '2.0',
        id: msg.id,
        error: { code: -32000, message: 'boom' },
      });
      return;
    }
    promptCount++;
    const messageId = `msg-${msg.id}`;
    const sessionId = msg.params?.sessionId ?? 'unknown';
    if (storeDir && !restored) {
      mkdirSync(storeDir, { recursive: true });
      if (existsSync(nativeFile(sessionId))) {
        send({ jsonrpc: '2.0', id: msg.id, error: { code: -32000, message: 'Native session already exists; resume required' } });
        return;
      }
      writeFileSync(nativeFile(sessionId), JSON.stringify({ memory: msg.params.contentBlocks[0].text, cwd: activeCwd }));
      restored = true;
      if (scenario === 'durable-before-ack') return;
    }
    if (scenario === 'early-receipt') {
      // Notifications BEFORE the JSON-RPC response (real async ordering:
      // the real server emits the spliced receipt before returning the ACK).
      if (logPath) appendFileSync(logPath, JSON.stringify({ phase: 'notifications' }) + '\n');
      runHappyTurn(sessionId, messageId);
      send({ jsonrpc: '2.0', id: msg.id, result: { messageId } });
      if (logPath) appendFileSync(logPath, JSON.stringify({ phase: 'response' }) + '\n');
      return;
    }
    // A runtime that is slow to accept the prompt (a loaded host): the ACK and
    // everything after it arrive FAKE_DSH_PROMPT_ACK_DELAY_MS late.
    const ackDelayMs = Number(process.env.FAKE_DSH_PROMPT_ACK_DELAY_MS ?? 0);
    if (ackDelayMs > 0) {
      setTimeout(() => acceptPrompt(msg, sessionId, messageId), ackDelayMs);
      return;
    }
    acceptPrompt(msg, sessionId, messageId);
    return;
  }
  if (msg.method === 'shutdown') {
    if (lastPrompt && process.env.FAKE_DSH_SHUTDOWN_COMPLETES_TURN === '1') {
      runHappyTurn(lastPrompt.params.sessionId, `msg-${lastPrompt.id}`);
    }
    const finish = () => {
      send({ jsonrpc: '2.0', id: msg.id, result: {} });
      setTimeout(() => process.exit(0), 50);
    };
    const delay = Number(process.env.FAKE_DSH_SHUTDOWN_DELAY_MS ?? 0);
    if (delay) setTimeout(finish, delay); else finish();
  }
}

function acceptPrompt(msg, sessionId, messageId) {
  if (scenario === 'adv-foreign-overflow') {
    for (let i = 0; i < 1001; i++) {
      sessionEvent('session-foreign', { type: 'goal/change', data: { operation: 'update', index: i } });
    }
    send({ jsonrpc: '2.0', id: msg.id, result: { messageId } });
    setImmediate(() => runHappyTurn(sessionId, messageId));
    return;
  }
  if (process.env.FAKE_DSH_COALESCE_EVENTS === '1' && promptCount > 1) {
    // ACK is first on the wire, but every notification shares the same stdout
    // write. This deterministically exercises the kernel-coalescing boundary.
    outputBatch = [];
    send({ jsonrpc: '2.0', id: msg.id, result: { messageId } });
    if (scenario === 'goal-user-race') runGoalUserRace(sessionId, messageId);
    else if (scenario === 'autonomous-goal') runGoalUserTurn(sessionId, messageId);
    else if (scenario === 'subagent-yield') runImmediateUserTurn(sessionId, messageId);
    else runHappyTurn(sessionId, messageId);
    flushOutputBatch();
    return;
  }
  send({ jsonrpc: '2.0', id: msg.id, result: { messageId } });
  if (scenario === 'hang') return;
  // Notifications land after the enqueue receipt, like the real server.
  setImmediate(() => {
    if (scenario === 'empty') runEmptyTurn(sessionId, messageId);
    else if (scenario === 'reasoning') runReasoningTurn(sessionId, messageId);
    else if (scenario === 'multi-step') runMultiStepTurn(sessionId, messageId);
    else if (scenario === 'stale') runStaleTurn(sessionId, messageId);
    else if (scenario === 'turn-error') runTurnErrorTurn(sessionId, messageId);
    else if (scenario === 'progressive' || scenario === 'endless-progress') {
      runProgressiveTurn(sessionId, messageId, scenario === 'endless-progress');
    }
    else if (scenario === 'unclaimed-progress') runUnclaimedProgress(sessionId);
    else if (scenario === 'subagent-yield' && promptCount === 1) runSubagentYieldTurn(sessionId, messageId);
    else if (scenario === 'subagent-yield') runImmediateUserTurn(sessionId, messageId);
    else if (scenario === 'autonomous-goal' && promptCount === 1) runAutonomousGoalTurn(sessionId, messageId);
    else if (scenario === 'autonomous-goal') runGoalUserTurn(sessionId, messageId);
    else if (scenario === 'persistent-goal' && promptCount === 1) runPersistentGoalInitial(sessionId, messageId);
    else if (scenario === 'persistent-goal') runPersistentGoalUserTurn(sessionId, messageId);
    else if (scenario === 'late-goal' && promptCount === 1) runLateGoalInitial(sessionId, messageId);
    else if (scenario === 'late-goal') runLateGoalUserTurn(sessionId, messageId);
    else if (scenario === 'autonomous-subagent') runAutonomousSubagentInitial(sessionId, messageId);
    else if (scenario === 'adv-intervene' && promptCount === 1) runAdversarialInterveneInitial(sessionId, messageId);
    else if (scenario === 'adv-intervene') runAdversarialInterveneUser(sessionId, messageId);
    else if (scenario === 'adv-resume' && process.env.FAKE_DSH_ADV_RESUMED === '1') runAdversarialResumeUserThenGoal(sessionId, messageId);
    else if (scenario === 'adv-resume') runAdversarialResumeOrigin(sessionId, messageId);
    else if (scenario === 'goal-user-race' && promptCount === 1) runGoalRaceInitial(sessionId, messageId);
    else if (scenario === 'goal-user-race') runGoalUserRace(sessionId, messageId);
    else runHappyTurn(sessionId, messageId);
  });
}

process.stdin.setEncoding('utf8');
process.stdin.on('data', chunk => {
  inputBuffer += chunk;
  for (;;) {
    const idx = inputBuffer.indexOf('\n');
    if (idx < 0) break;
    const line = inputBuffer.slice(0, idx).trim();
    inputBuffer = inputBuffer.slice(idx + 1);
    if (line) handleLine(line);
  }
});
process.stdin.on('end', () => process.exit(0));
