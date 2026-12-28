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

function send(obj) {
  process.stdout.write(JSON.stringify(obj) + '\n');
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
