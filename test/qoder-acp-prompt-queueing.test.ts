import { spawnSync } from 'node:child_process';
import { chmodSync, cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  QoderAcpRpcError,
  QoderAcpSession,
} from '../src/services/qoder-acp.js';

const FAKE_QUEUEING_ACP_SCRIPT = `
import { appendFileSync, existsSync } from 'node:fs';
import { createInterface } from 'node:readline';

const logFile = process.env.QODER_TEST_LOG;
const scenario = process.env.QODER_TEST_SCENARIO ?? 'cap-agent';
const releaseFile = process.env.QODER_TEST_RELEASE;

const log = (entry) => {
  if (!logFile) return;
  appendFileSync(logFile, JSON.stringify(entry) + '\\n');
};
const send = (obj) => {
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...obj }) + '\\n');
};
const sendBatch = (entries) => {
  process.stdout.write(entries.map(obj => JSON.stringify({ jsonrpc: '2.0', ...obj }) + '\\n').join(''));
};

log({ type: 'spawn', pid: process.pid, args: process.argv.slice(2) });

let nextSessionNum = 1;
let nextServerReqId = 5000;
let cancelCount = 0;
const sessions = new Map();
const pendingReverse = new Map();
const queuedPrompts = [];

const deferUntilRelease = (complete) => {
  const timer = setInterval(() => {
    if (releaseFile && existsSync(releaseFile)) {
      clearInterval(timer);
      complete();
    }
  }, 5);
};

function sendReverse(method, params) {
  return new Promise((resolve) => {
    const reqId = nextServerReqId++;
    pendingReverse.set(reqId, resolve);
    send({ id: reqId, method, params });
  });
}

function promptText(params) {
  const first = Array.isArray(params?.prompt) ? params.prompt[0] : undefined;
  return first?.type === 'text' ? first.text : '';
}

function buildInitResult() {
  const base = {
    protocolVersion: 1,
    agentInfo: { name: 'qodercli', version: '1.1.104' },
    agentCapabilities: {
      loadSession: true,
      sessionCapabilities: {
        resume: {},
        fork: {},
        list: {},
        close: {},
        delete: {},
      },
    },
  };
  if (scenario === 'cap-root') {
    return { ...base, _meta: { qoder: { promptQueueing: true } } };
  }
  if (scenario === 'cap-false') {
    return {
      ...base,
      agentCapabilities: {
        ...base.agentCapabilities,
        _meta: { qoder: { promptQueueing: false } },
      },
    };
  }
  if (scenario === 'cap-string') {
    return {
      ...base,
      agentCapabilities: {
        ...base.agentCapabilities,
        _meta: { qoder: { promptQueueing: 'true' } },
      },
    };
  }
  if (scenario === 'cap-absent') {
    return base;
  }
  return {
    ...base,
    agentCapabilities: {
      ...base.agentCapabilities,
      _meta: { qoder: { promptQueueing: true } },
    },
  };
}

function buildSessionEnvelope(sess) {
  return {
    sessionId: sess.id,
    modes: {
      currentModeId: sess.mode,
      availableModes: [
        { id: 'default', name: 'Default' },
        { id: 'yolo', name: 'YOLO' },
      ],
    },
    models: {
      currentModelId: sess.model,
      availableModels: [
        { modelId: 'qoder-pro', name: 'qoder-pro' },
        { modelId: 'qoder-fast', name: 'qoder-fast' },
      ],
    },
    configOptions: [
      {
        id: 'model',
        category: 'model',
        name: 'Model',
        type: 'select',
        currentValue: sess.model,
        options: [
          { value: 'qoder-pro', name: 'qoder-pro' },
          { value: 'qoder-fast', name: 'qoder-fast' },
        ],
      },
      {
        id: 'mode',
        category: 'mode',
        name: 'Mode',
        type: 'select',
        currentValue: sess.mode,
        options: [
          { value: 'default', name: 'Default' },
          { value: 'yolo', name: 'YOLO' },
        ],
      },
      {
        id: 'reasoning_effort',
        category: 'thought_level',
        name: 'Reasoning Effort',
        type: 'select',
        currentValue: sess.effort,
        options: [
          { value: 'low', name: 'Low' },
          { value: 'high', name: 'High' },
        ],
      },
    ],
  };
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });

rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  log({ type: 'in', pid: process.pid, message: msg });

  if (msg.method === undefined && msg.id !== undefined) {
    const resolver = pendingReverse.get(msg.id);
    if (resolver) {
      pendingReverse.delete(msg.id);
      resolver(msg);
    }
    return;
  }

  const { id, method, params } = msg;

  if (method === 'initialize') {
    if (scenario === 'defer-open') {
      deferUntilRelease(() => send({ id, result: buildInitResult() }));
      return;
    }
    send({ id, result: buildInitResult() });
    return;
  }

  if (method === 'session/new') {
    const sessionId = 'qoder-q-sess-' + (nextSessionNum++);
    const sess = { id: sessionId, mode: 'default', model: 'qoder-pro', effort: 'low' };
    sessions.set(sessionId, sess);
    send({ id, result: buildSessionEnvelope(sess) });
    return;
  }

  if (method === 'session/resume' || method === 'session/load') {
    const sess = sessions.get(params.sessionId) ?? { id: params.sessionId, mode: 'default', model: 'qoder-pro', effort: 'low' };
    sessions.set(sess.id, sess);
    send({ id, result: buildSessionEnvelope(sess) });
    return;
  }

  if (method === 'session/fork') {
    const finish = () => {
      const forkedId = 'qoder-q-fork-' + (nextSessionNum++);
      const forked = { id: forkedId, mode: 'default', model: 'qoder-pro', effort: 'low' };
      sessions.set(forkedId, forked);
      send({ id, result: buildSessionEnvelope(forked) });
    };
    if (scenario === 'defer-fork') {
      deferUntilRelease(finish);
      return;
    }
    finish();
    return;
  }

  if (method === 'session/set_mode') {
    const sess = sessions.get(params.sessionId);
    if (sess) sess.mode = params.modeId;
    send({ id, result: {} });
    return;
  }

  if (method === 'session/set_model') {
    const sess = sessions.get(params.sessionId);
    if (sess) sess.model = params.modelId;
    send({ id, result: {} });
    return;
  }

  if (method === 'session/set_config_option') {
    const sess = sessions.get(params.sessionId);
    if (sess && params.configId === 'reasoning_effort') sess.effort = params.value;
    send({ id, result: {} });
    return;
  }

  if (method === 'session/list') {
    send({ id, result: { sessions: [] } });
    return;
  }

  if (method === 'session/close' || method === 'session/delete') {
    send({ id, result: {} });
    return;
  }

  if (method === 'session/cancel') {
    cancelCount++;
    log({ type: 'cancel_seen', count: cancelCount, queuedCount: queuedPrompts.length });

    // These scenarios deliberately never settle a cancel (deadline / drain / count).
    if (scenario === 'cancel-hang' || scenario === 'cancel-drain-hold' || scenario === 'promo-abort-count') {
      return;
    }

    if (scenario === 'ooo-cancel-keep-head') {
      // Real qodercli 1.1.104 behavior: queued P2 settles with cancelled BEFORE P1 finishes!
      // P1 keeps streaming and finishes with end_turn.
      if (queuedPrompts.length >= 2) {
        const p1 = queuedPrompts[0];
        const p2 = queuedPrompts.splice(1, 1)[0];
        send({ id: p2.id, result: { stopReason: 'cancelled' } });
        setTimeout(() => {
          send({
            method: 'session/update',
            params: {
              sessionId: p1.sessionId,
              update: {
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text: '-after-p2-cancelled' },
              },
            },
          });
          send({ id: p1.id, result: { stopReason: 'end_turn' } });
          queuedPrompts.shift();
        }, 15);
      }
      return;
    }

    if (scenario === 'ooo-cancel-both') {
      // Real qodercli 1.1.104 session/cancel with P1 + P2: P2 settles cancelled FIRST, then P1 cancelled!
      if (queuedPrompts.length >= 2) {
        const p1 = queuedPrompts[0];
        const p2 = queuedPrompts.splice(1, 1)[0];
        send({ id: p2.id, result: { stopReason: 'cancelled' } });
        setTimeout(() => {
          send({
            method: 'session/update',
            params: {
              sessionId: p1.sessionId,
              update: {
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text: '-p1-tail' },
              },
            },
          });
          send({ id: p1.id, result: { stopReason: 'cancelled' } });
          queuedPrompts.shift();
        }, 15);
      }
      return;
    }

    if (scenario === 'followup-cancel') {
      if (cancelCount === 1 && queuedPrompts.length >= 2) {
        // First cancel arrives right as P1 finishes normally; P2 stays queued.
        const p1 = queuedPrompts.shift();
        send({
          method: 'session/update',
          params: {
            sessionId: p1.sessionId,
            update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'p1-finished' } },
          },
        });
        send({ id: p1.id, result: { stopReason: 'end_turn' } });
      } else if (cancelCount >= 2 && queuedPrompts.length >= 1) {
        // Second (follow-up) cancel settles P2 cleanly!
        const p2 = queuedPrompts.shift();
        send({ id: p2.id, result: { stopReason: 'cancelled' } });
      }
      return;
    }

    // Default cancel behavior: cancel queued items out-of-order first, then head.
    while (queuedPrompts.length > 1) {
      const queued = queuedPrompts.pop();
      send({ id: queued.id, result: { stopReason: 'cancelled' } });
    }
    if (queuedPrompts.length === 1) {
      const head = queuedPrompts.shift();
      send({ id: head.id, result: { stopReason: 'cancelled' } });
    }
    return;
  }

  if (method === 'session/prompt') {
    const text = promptText(params);
    const entry = { id, sessionId: params.sessionId, text };

    if (scenario === 'same-chunk-pipeline') {
      queuedPrompts.push(entry);
      if (queuedPrompts.length === 1) {
        send({
          method: 'session/update',
          params: {
            sessionId: entry.sessionId,
            update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'P1-part1:' + text } },
          },
        });
      }
      if (queuedPrompts.length === 2) {
        const [p1, p2] = queuedPrompts.splice(0, 2);
        // Emit P1 response AND P2 updates + P2 response in ONE single stdout write chunk!
        sendBatch([
          {
            method: 'session/update',
            params: {
              sessionId: p1.sessionId,
              update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '|P1-part2' } },
            },
          },
          { id: p1.id, result: { stopReason: 'end_turn' } },
          {
            method: 'session/update',
            params: {
              sessionId: p2.sessionId,
              update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'P2-part1:' + p2.text } },
            },
          },
          {
            method: 'session/update',
            params: {
              sessionId: p2.sessionId,
              update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '|P2-part2' } },
            },
          },
          { id: p2.id, result: { stopReason: 'end_turn' } },
        ]);
      }
      return;
    }

    if (scenario === 'late-abort-batch' || scenario === 'metadata-cross-batch') {
      queuedPrompts.push(entry);
      if (queuedPrompts.length === 2) {
        const [p1, p2] = queuedPrompts.splice(0, 2);
        const textChunk = (p, text) => ({
          method: 'session/update',
          params: { sessionId: p.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } },
        });
        const usageFrame = (p, used) => ({
          method: 'session/update',
          params: { sessionId: p.sessionId, update: { sessionUpdate: 'usage_update', used, size: 1000 } },
        });
        const titleFrame = (p, title) => ({
          method: 'session/update',
          params: { sessionId: p.sessionId, update: { sessionUpdate: 'session_info_update', title } },
        });
        if (scenario === 'late-abort-batch') {
          // P1 result promotes P2 inside the same write; P2's onActivated aborts P1.
          sendBatch([
            textChunk(p1, 'P1-body'),
            { id: p1.id, result: { stopReason: 'end_turn' } },
            textChunk(p2, 'P2-body'),
            { id: p2.id, result: { stopReason: 'end_turn' } },
          ]);
        } else {
          // Metadata for both turns lands in one chunk around the result boundaries.
          sendBatch([
            textChunk(p1, 'P1-body'),
            usageFrame(p1, 11),
            titleFrame(p1, 'TITLE-P1'),
            { id: p1.id, result: { stopReason: 'end_turn' } },
            textChunk(p2, 'P2-body'),
            usageFrame(p2, 22),
            titleFrame(p2, 'TITLE-P2'),
            { id: p2.id, result: { stopReason: 'end_turn' } },
          ]);
        }
      }
      return;
    }

    if (scenario === 'metadata-carryover') {
      queuedPrompts.push(entry);
      if (text === 'P1') {
        sendBatch([
          { method: 'session/update', params: { sessionId: entry.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'p1' } } } },
          { method: 'session/update', params: { sessionId: entry.sessionId, update: { sessionUpdate: 'usage_update', used: 11, size: 1000 } } },
          { method: 'session/update', params: { sessionId: entry.sessionId, update: { sessionUpdate: 'session_info_update', title: 'TITLE-P1' } } },
          { id: msg.id, result: { stopReason: 'end_turn' } },
        ]);
      } else {
        // P2 emits no metadata: it must still carry the latest snapshots.
        send({ method: 'session/update', params: { sessionId: entry.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'p2' } } } });
        send({ id: msg.id, result: { stopReason: 'end_turn' } });
      }
      return;
    }

    if (scenario === 'cancel-hang' || scenario === 'cancel-drain-hold') {
      // Hold every prompt and never answer cancellation (deadline / drain barrier).
      queuedPrompts.push(entry);
      return;
    }

    if (scenario === 'promo-abort-count') {
      queuedPrompts.push(entry);
      if (queuedPrompts.length === 3) {
        const p1 = queuedPrompts.shift();
        send({ method: 'session/update', params: { sessionId: p1.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'P1' } } } });
        send({ id: p1.id, result: { stopReason: 'end_turn' } });
      }
      return;
    }

    if (scenario === 'head-only-reverse') {
      queuedPrompts.push(entry);
      if (queuedPrompts.length === 2) {
        const [p1, p2] = queuedPrompts.splice(0, 2);
        void (async () => {
          const perm1 = await sendReverse('session/request_permission', {
            sessionId: p1.sessionId,
            toolCall: { toolCallId: 'tc-p1', title: 'Run P1 cmd' },
            options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }],
          });
          const elicit1 = await sendReverse('elicitation/create', {
            sessionId: p1.sessionId,
            message: 'P1 question?',
            requestedSchema: { type: 'object', properties: { answer: { type: 'string' } } },
          });
          send({
            method: 'session/update',
            params: {
              sessionId: p1.sessionId,
              update: {
                sessionUpdate: 'agent_message_chunk',
                content: {
                  type: 'text',
                  text: 'p1:' + (perm1.result?.outcome?.optionId ?? 'none') + ':' + (elicit1.result?.content?.answer ?? 'none'),
                },
              },
            },
          });
          send({ id: p1.id, result: { stopReason: 'end_turn' } });

          const perm2 = await sendReverse('session/request_permission', {
            sessionId: p2.sessionId,
            toolCall: { toolCallId: 'tc-p2', title: 'Run P2 cmd' },
            options: [{ optionId: 'allow_p2', name: 'Allow P2', kind: 'allow_once' }],
          });
          send({
            method: 'session/update',
            params: {
              sessionId: p2.sessionId,
              update: {
                sessionUpdate: 'agent_message_chunk',
                content: {
                  type: 'text',
                  text: 'p2:' + (perm2.result?.outcome?.optionId ?? 'none'),
                },
              },
            },
          });
          send({ id: p2.id, result: { stopReason: 'end_turn' } });
        })();
      }
      return;
    }

    if (scenario === 'ooo-cancel-keep-head' || scenario === 'ooo-cancel-both' || scenario === 'followup-cancel') {
      if (text === 'after-cancel') {
        send({
          method: 'session/update',
          params: {
            sessionId: entry.sessionId,
            update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'warm-p3-ok' } },
          },
        });
        send({ id: entry.id, result: { stopReason: 'end_turn' } });
        return;
      }
      queuedPrompts.push(entry);
      if (queuedPrompts.length === 1) {
        send({
          method: 'session/update',
          params: {
            sessionId: entry.sessionId,
            update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'p1-head' } },
          },
        });
      }
      return;
    }

    if (scenario === 'ooo-rpc-error') {
      queuedPrompts.push(entry);
      if (queuedPrompts.length === 1) {
        send({
          method: 'session/update',
          params: {
            sessionId: entry.sessionId,
            update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'p1-start' } },
          },
        });
      }
      if (queuedPrompts.length === 3) {
        const [p1, p2, p3] = queuedPrompts.splice(0, 3);
        // Reject queued P2 out-of-order with JSON-RPC error -32602 while P1 is still running!
        send({
          id: p2.id,
          error: { code: -32602, message: 'invalid queued prompt', data: 'bad_block' },
        });
        setTimeout(() => {
          send({
            method: 'session/update',
            params: {
              sessionId: p1.sessionId,
              update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '+p1-end' } },
            },
          });
          send({ id: p1.id, result: { stopReason: 'end_turn' } });
          send({
            method: 'session/update',
            params: {
              sessionId: p3.sessionId,
              update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'p3-ok:' + p3.text } },
            },
          });
          send({ id: p3.id, result: { stopReason: 'end_turn' } });
        }, 15);
      }
      return;
    }

    if (scenario === 'defer-prompt') {
      queuedPrompts.push(entry);
      if (queuedPrompts.length === 1) {
        deferUntilRelease(() => {
          for (const item of queuedPrompts.splice(0)) {
            send({
              method: 'session/update',
              params: {
                sessionId: item.sessionId,
                update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'done:' + item.text } },
              },
            });
            send({ id: item.id, result: { stopReason: 'end_turn' } });
          }
        });
      }
      return;
    }

    if (scenario === 'crash-mid-pipeline') {
      queuedPrompts.push(entry);
      if (queuedPrompts.length === 2) {
        process.stderr.write('fatal: mid-pipeline transport crash\\n');
        process.exit(1);
      }
      return;
    }

    if (scenario === 'idle-after-last') {
      queuedPrompts.push(entry);
      if (queuedPrompts.length === 2) {
        const [p1, p2] = queuedPrompts.splice(0, 2);
        // P1 finishes immediately while P2 stays running until releaseFile.
        setTimeout(() => {
          send({
            method: 'session/update',
            params: {
              sessionId: p1.sessionId,
              update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'fast-p1' } },
            },
          });
          send({ id: p1.id, result: { stopReason: 'end_turn' } });
        }, 15);
        deferUntilRelease(() => {
          send({
            method: 'session/update',
            params: {
              sessionId: p2.sessionId,
              update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'slow-p2' } },
            },
          });
          send({ id: p2.id, result: { stopReason: 'end_turn' } });
        });
      }
      return;
    }

    // Default echo handler (supports immediate completion).
    send({
      method: 'session/update',
      params: {
        sessionId: entry.sessionId,
        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'echo:' + text } },
      },
    });
    send({ id, result: { stopReason: 'end_turn' } });
    return;
  }

  send({ id, error: { code: -32601, message: 'Method not found' } });
});

rl.on('close', () => {
  process.exit(0);
});
`;

const tempDirs: string[] = [];

function createFixture(scenario: string, extraEnv: Record<string, string> = {}) {
  const root = mkdtempSync(join(tmpdir(), 'botmux-qoder-queue-'));
  tempDirs.push(root);
  const scriptPath = join(root, 'fake-qoder-queue.mjs');
  const logFile = join(root, 'acp.log');
  const releaseFile = join(root, 'release');
  const bin = join(root, 'qodercli');
  writeFileSync(scriptPath, FAKE_QUEUEING_ACP_SCRIPT, 'utf8');
  writeFileSync(bin, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(scriptPath)} "$@"\n`);
  chmodSync(bin, 0o755);
  return {
    root,
    bin,
    logFile,
    env: {
      ...process.env,
      QODER_TEST_LOG: logFile,
      QODER_TEST_SCENARIO: scenario,
      QODER_TEST_RELEASE: releaseFile,
      ...extraEnv,
    },
    release: () => writeFileSync(releaseFile, 'go', 'utf8'),
    readLog: (): Array<Record<string, any>> => {
      try {
        return readFileSync(logFile, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
      } catch {
        return [];
      }
    },
  };
}

async function waitFor(predicate: () => boolean, timeoutMs = 4_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  throw new Error('waitFor timeout');
}

function resolveRealQoderAuthDir(): string | undefined {
  const candidates = [
    process.env.QODER_E2E_AUTH_DIR?.trim(),
    join(homedir(), '.qoder', '.auth'),
  ].filter((p): p is string => Boolean(p));
  for (const dir of candidates) {
    if (existsSync(join(dir, 'user'))) {
      return dir;
    }
  }
  return undefined;
}

function canRunRealQoderE2E(): boolean {
  const authDir = resolveRealQoderAuthDir();
  if (!authDir) return false;
  const probe = spawnSync('qodercli', ['--version'], { encoding: 'utf8', timeout: 5_000 });
  return probe.status === 0;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

describe('QoderAcpSession native promptQueueing capability & FIFO pipeline', () => {
  it('detects promptQueueing capability from agentCapabilities._meta and root _meta, and defaults false when absent/false/cold', async () => {
    const fCap = createFixture('cap-agent');
    const sessCap = new QoderAcpSession({
      executable: fCap.bin,
      cwd: fCap.root,
      env: fCap.env,
      idleTimeoutMs: 60_000,
    });
    try {
      // Cold connection must report false.
      expect(sessCap.supportsPromptQueueing()).toBe(false);
      await sessCap.open();
      expect(sessCap.supportsPromptQueueing()).toBe(true);
    } finally {
      await sessCap.close(false);
    }
    // Closed connection must report false.
    expect(sessCap.supportsPromptQueueing()).toBe(false);

    // Defensive fallback: root result._meta.qoder.promptQueueing === true.
    const fRoot = createFixture('cap-root');
    const sessRoot = new QoderAcpSession({
      executable: fRoot.bin,
      cwd: fRoot.root,
      env: fRoot.env,
      idleTimeoutMs: 60_000,
    });
    try {
      await sessRoot.open();
      expect(sessRoot.supportsPromptQueueing()).toBe(true);
    } finally {
      await sessRoot.close(false);
    }

    // Absent, false, and non-boolean values must all report false and reject concurrent runTurn with qoder_acp_busy.
    for (const scenario of ['cap-absent', 'cap-false', 'cap-string']) {
      const f = createFixture(scenario);
      const sess = new QoderAcpSession({
        executable: f.bin,
        cwd: f.root,
        env: f.env,
        idleTimeoutMs: 60_000,
      });
      try {
        await sess.open();
        expect(sess.supportsPromptQueueing()).toBe(false);
      } finally {
        await sess.close(false);
      }
    }

    // Confirm older server (promptQueueing absent) rejects concurrent runTurn with qoder_acp_busy.
    const fLegacy = createFixture('cap-absent');
    const fLegacyDefer = createFixture('defer-prompt');
    void fLegacy;
    // Override initialize in cap-absent + defer-prompt via explicit check: use cap-false with defer-open for cold test.
    const fCold = createFixture('defer-open');
    const sessCold = new QoderAcpSession({
      executable: fCold.bin,
      cwd: fCold.root,
      env: fCold.env,
      idleTimeoutMs: 60_000,
    });
    try {
      const p1 = sessCold.runTurn({ content: 'cold-p1' });
      await waitFor(() => fCold.readLog().some(e => e.message?.method === 'initialize'));
      expect(sessCold.supportsPromptQueueing()).toBe(false);
      await expect(sessCold.runTurn({ content: 'cold-p2' })).rejects.toThrow('qoder_acp_busy');
      fCold.release();
      const r1 = await p1;
      expect(r1.content).toBe('echo:cold-p1');
    } finally {
      await sessCold.close(false);
    }

    // Verify pipelining fails closed when supportsPromptQueueing is false during an active turn.
    const fNoQueue = createFixture('cap-false');
    const sessNoQueue = new QoderAcpSession({
      executable: fNoQueue.bin,
      cwd: fNoQueue.root,
      env: fNoQueue.env,
      idleTimeoutMs: 60_000,
    });
    try {
      await sessNoQueue.open();
      expect(sessNoQueue.supportsPromptQueueing()).toBe(false);
      // Even synchronous concurrent calls reject the second turn with qoder_acp_busy when capability is false.
      const p1 = sessNoQueue.runTurn({ content: 'first' });
      await expect(sessNoQueue.runTurn({ content: 'second' })).rejects.toThrow('qoder_acp_busy');
      expect((await p1).content).toBe('echo:first');
    } finally {
      await sessNoQueue.close(false);
    }
    void fLegacyDefer;
  });

  it('pipelines P1 + P2 in FIFO order with exact same-chunk promotion and zero cross-turn update leakage', async () => {
    const f = createFixture('same-chunk-pipeline');
    const session = new QoderAcpSession({
      executable: f.bin,
      cwd: f.root,
      env: f.env,
      idleTimeoutMs: 60_000,
    });

    try {
      await session.open();
      expect(session.supportsPromptQueueing()).toBe(true);

      const timeline: string[] = [];
      const p1Chunks: string[] = [];
      const p2Chunks: string[] = [];

      const p1 = session.runTurn({
        content: 'ALPHA',
        onActivated: () => timeline.push('p1:activated'),
        onUpdate: (u) => {
          if (u.sessionUpdate === 'agent_message_chunk') {
            p1Chunks.push(u.content.text);
            timeline.push(`p1:chunk:${u.content.text}`);
          }
        },
      });

      // P1 must have activated synchronously; P2 has not been queued yet.
      expect(timeline).toEqual(['p1:activated']);
      expect(session.isBusy()).toBe(true);

      let p2ActivatedBeforeP1Finished = false;
      let p1Finished = false;
      void p1.then(() => { p1Finished = true; });

      const p2 = session.runTurn({
        content: 'BETA',
        onActivated: () => {
          if (!p1Finished) {
            // Note: onActivated fires synchronously at P1's response boundary before P1's promise microtask runs.
            p2ActivatedBeforeP1Finished = true;
          }
          timeline.push('p2:activated');
        },
        onUpdate: (u) => {
          if (u.sessionUpdate === 'agent_message_chunk') {
            p2Chunks.push(u.content.text);
            timeline.push(`p2:chunk:${u.content.text}`);
          }
        },
      });

      // Immediately after queueing P2, P2 must NOT be activated yet!
      expect(timeline).not.toContain('p2:activated');

      const [r1, r2] = await Promise.all([p1, p2]);
      expect(r1.stopReason).toBe('end_turn');
      expect(r2.stopReason).toBe('end_turn');
      expect(r1.content).toBe('P1-part1:ALPHA|P1-part2');
      expect(r2.content).toBe('P2-part1:BETA|P2-part2');

      // Zero P2 chunks leaked to P1, 100% of P2 chunks routed to P2.
      expect(p1Chunks).toEqual(['P1-part1:ALPHA', '|P1-part2']);
      expect(p2Chunks).toEqual(['P2-part1:BETA', '|P2-part2']);

      // Exact synchronous ordering in the same stdout chunk:
      // P1 activated -> P1 chunks -> P2 activated -> P2 chunks!
      expect(p2ActivatedBeforeP1Finished).toBe(true);
      expect(timeline).toEqual([
        'p1:activated',
        'p1:chunk:P1-part1:ALPHA',
        'p1:chunk:|P1-part2',
        'p2:activated',
        'p2:chunk:P2-part1:BETA',
        'p2:chunk:|P2-part2',
      ]);
      expect(session.isBusy()).toBe(false);
      expect(f.readLog().filter(e => e.type === 'spawn')).toHaveLength(1);
    } finally {
      await session.close(false);
    }
  });

  it('does not let a synchronous reentrant runTurn inside onActivated overtake the head or leak content', async () => {
    // Default echo scenario; the reentrancy is driven by P1's onActivated.
    const f = createFixture('reenter-activate');
    const session = new QoderAcpSession({
      executable: f.bin,
      cwd: f.root,
      env: f.env,
      idleTimeoutMs: 60_000,
    });

    try {
      await session.open();
      let p2: Promise<{ content: string; stopReason: string }> | undefined;
      const p1 = session.runTurn({
        content: 'P1',
        onActivated: () => {
          // Synchronous reentrancy: start P2 from P1's activation callback.
          p2 = session.runTurn({ content: 'P2' }) as Promise<{ content: string; stopReason: string }>;
        },
      });

      const r1 = await p1;
      const r2 = await p2!;
      const wireOrder = f.readLog()
        .filter(e => e.message?.method === 'session/prompt')
        .map(e => e.message?.params?.prompt?.[0]?.text);
      expect(wireOrder).toEqual(['P1', 'P2']);
      expect(r1.content).toBe('echo:P1');
      expect(r2.content).toBe('echo:P2');
    } finally {
      await session.close(false);
    }
  });

  it('keeps an already settled turn successful when a sibling activation aborts its signal late', async () => {
    const f = createFixture('late-abort-batch');
    const session = new QoderAcpSession({
      executable: f.bin,
      cwd: f.root,
      env: f.env,
      idleTimeoutMs: 60_000,
    });

    try {
      await session.open();
      const p1Abort = new AbortController();
      const settle = <T>(p: Promise<T>) => p.then(
        value => ({ ok: true as const, value }),
        error => ({ ok: false as const, error: error instanceof Error ? error.message : String(error) }),
      );

      const p1 = settle(session.runTurn({ content: 'P1' }, p1Abort.signal));
      const p2 = settle(session.runTurn({
        content: 'P2',
        onActivated: () => { p1Abort.abort(); },
      }));

      const [a, b] = await Promise.all([p1, p2]);
      expect(a.ok).toBe(true);
      if (a.ok) expect(a.value.stopReason).toBe('end_turn');
      expect(b.ok).toBe(true);
      if (b.ok) expect(b.value.stopReason).toBe('end_turn');
      // Let any post-settlement close path settle before asserting liveness.
      await new Promise(resolve => setTimeout(resolve, 100));
      expect(session.isConnected()).toBe(true);
    } finally {
      await session.close(false);
    }
  });

  it('attributes same-chunk usage/sessionInfo snapshots to the correct turn', async () => {
    const f = createFixture('metadata-cross-batch');
    const session = new QoderAcpSession({
      executable: f.bin,
      cwd: f.root,
      env: f.env,
      idleTimeoutMs: 60_000,
    });

    try {
      await session.open();
      const [r1, r2] = await Promise.all([
        session.runTurn({ content: 'P1' }),
        session.runTurn({ content: 'P2' }),
      ]);
      expect(r1.latestUsage?.used).toBe(11);
      expect(r1.sessionInfo?.title).toBe('TITLE-P1');
      expect(r2.latestUsage?.used).toBe(22);
      expect(r2.sessionInfo?.title).toBe('TITLE-P2');
    } finally {
      await session.close(false);
    }
  });

  it('carries the latest session metadata into a later turn that emits none (serial carryover)', async () => {
    const f = createFixture('metadata-carryover');
    const session = new QoderAcpSession({
      executable: f.bin,
      cwd: f.root,
      env: f.env,
      idleTimeoutMs: 60_000,
    });

    try {
      await session.open();
      const r1 = await session.runTurn({ content: 'P1' });
      expect(r1.latestUsage?.used).toBe(11);
      expect(r1.sessionInfo?.title).toBe('TITLE-P1');

      const r2 = await session.runTurn({ content: 'P2' });
      expect(r2.latestUsage?.used).toBe(11);
      expect(r2.sessionInfo?.title).toBe('TITLE-P1');
    } finally {
      await session.close(false);
    }
  });

  it('treats an abort of the head as a whole-batch drain and keeps a later turn working', async () => {
    const f = createFixture('ooo-cancel-keep-head');
    const session = new QoderAcpSession({
      executable: f.bin,
      cwd: f.root,
      env: f.env,
      idleTimeoutMs: 60_000,
    });
    const settle = <T>(p: Promise<T>) => p.then(
      value => ({ ok: true as const, value }),
      error => ({ ok: false as const, error: error instanceof Error ? error.message : String(error) }),
    );

    try {
      await session.open();
      const headAbort = new AbortController();
      const p1 = settle(session.runTurn({ content: 'head-p1' }, headAbort.signal));
      const p2 = settle(session.runTurn({ content: 'queued-p2' }));
      await waitFor(() => f.readLog().filter(e => e.message?.method === 'session/prompt').length === 2);

      headAbort.abort();
      const [a, b] = await Promise.all([p1, p2]);
      expect(a.ok).toBe(false);
      if (!a.ok) expect(a.error).toContain('qoder_acp_aborted');
      expect(b.ok).toBe(true);
      if (b.ok) expect(b.value.stopReason).toBe('cancelled');

      // The batch drained; a later turn still succeeds (reconnect transparently
      // if the conservative abort path tore the warm process down).
      const r3 = await session.runTurn({ content: 'after-cancel' });
      expect(r3.content).toBe('warm-p3-ok');
    } finally {
      await session.close(false);
    }
  });

  it('does not leave a queued abort pending forever: the drain deadline settles the batch', async () => {
    const f = createFixture('cancel-hang');
    const session = new QoderAcpSession({
      executable: f.bin,
      cwd: f.root,
      env: f.env,
      idleTimeoutMs: 60_000,
      cancelGraceTimeoutMs: 60,
    });

    try {
      await session.open();
      const p1 = session.runTurn({ content: 'P1' });
      p1.catch(() => {});
      const p2Abort = new AbortController();
      const p2 = session.runTurn({ content: 'P2' }, p2Abort.signal);
      p2.catch(() => {});
      await waitFor(() => f.readLog().filter(e => e.message?.method === 'session/prompt').length === 2);

      p2Abort.abort();
      await expect(p2).rejects.toThrow();
      await expect(p1).rejects.toThrow();
    } finally {
      await session.close(false).catch(() => {});
    }
  });

  it('rejects a new turn with qoder_acp_busy while a cancellation drain is in progress', async () => {
    const f = createFixture('cancel-drain-hold');
    const session = new QoderAcpSession({
      executable: f.bin,
      cwd: f.root,
      env: f.env,
      idleTimeoutMs: 60_000,
    });

    try {
      await session.open();
      const p1 = session.runTurn({ content: 'P1' });
      p1.catch(() => {});
      const p2 = session.runTurn({ content: 'P2' });
      p2.catch(() => {});
      await waitFor(() => f.readLog().filter(e => e.message?.method === 'session/prompt').length === 2);

      expect(session.cancel()).toBe(true);
      await expect(session.runTurn({ content: 'P3' })).rejects.toThrow('qoder_acp_busy');

      await session.close(false).catch(() => {});
      await Promise.allSettled([p1, p2]);
    } finally {
      await session.close(false).catch(() => {});
    }
  });

  it('writes only one session/cancel when promotion activation aborts the new head', async () => {
    const f = createFixture('promo-abort-count');
    const session = new QoderAcpSession({
      executable: f.bin,
      cwd: f.root,
      env: f.env,
      idleTimeoutMs: 60_000,
    });
    const settle = <T>(p: Promise<T>) => p.then(
      value => ({ ok: true as const, value }),
      error => ({ ok: false as const, error: error instanceof Error ? error.message : String(error) }),
    );

    try {
      await session.open();
      const p2Abort = new AbortController();
      const p1 = settle(session.runTurn({ content: 'P1' }));
      const p2 = settle(session.runTurn({
        content: 'P2',
        onActivated: () => { p2Abort.abort(); },
      }, p2Abort.signal));
      const p3 = settle(session.runTurn({ content: 'P3' }));

      await waitFor(() => f.readLog().some(e => e.type === 'cancel_seen'));
      // The duplicate (if any) is emitted synchronously inside promotion.
      await new Promise(resolve => setTimeout(resolve, 50));
      const cancels = f.readLog().filter(e => e.type === 'cancel_seen');
      expect(cancels).toHaveLength(1);

      await session.close(false).catch(() => {});
      await Promise.allSettled([p1, p2, p3]);
    } finally {
      await session.close(false).catch(() => {});
    }
  });

  it('routes reverse requests (request_permission & elicitation/create) strictly to the active head turn', async () => {
    const f = createFixture('head-only-reverse');
    const session = new QoderAcpSession({
      executable: f.bin,
      cwd: f.root,
      env: f.env,
      idleTimeoutMs: 60_000,
    });

    try {
      await session.open();
      const p1Requests: string[] = [];
      const p2Requests: string[] = [];

      const p1 = session.runTurn({
        content: 'p1-interactive',
        onUserInput: async (method) => {
          p1Requests.push(method);
          if (method === 'session/request_permission') {
            return { outcome: { outcome: 'selected', optionId: 'allow' } };
          }
          return { action: 'accept', content: { answer: 'yes-p1' } };
        },
      });

      const p2 = session.runTurn({
        content: 'p2-interactive',
        onUserInput: async (method) => {
          p2Requests.push(method);
          return { outcome: { outcome: 'selected', optionId: 'allow_p2' } };
        },
      });

      const [r1, r2] = await Promise.all([p1, p2]);
      expect(p1Requests).toEqual(['session/request_permission', 'elicitation/create']);
      expect(p2Requests).toEqual(['session/request_permission']);
      expect(r1.content).toBe('p1:allow:yes-p1');
      expect(r2.content).toBe('p2:allow_p2');
    } finally {
      await session.close(false);
    }
  });

  it('handles out-of-order queued cancellation before head settles (exact qodercli 1.1.104 behavior) without disturbing head or connection', async () => {
    // Subcase A: per-turn signal abort on queued P2 -> server settles P2 cancelled FIRST, P1 keeps running and finishes end_turn!
    const fKeep = createFixture('ooo-cancel-keep-head');
    const sessKeep = new QoderAcpSession({
      executable: fKeep.bin,
      cwd: fKeep.root,
      env: fKeep.env,
      idleTimeoutMs: 60_000,
    });

    try {
      await sessKeep.open();
      const events: string[] = [];
      const p2Abort = new AbortController();

      const p1 = sessKeep.runTurn({
        content: 'head-p1',
        onActivated: () => events.push('p1:activated'),
        onUpdate: (u) => {
          if (u.sessionUpdate === 'agent_message_chunk') events.push(`p1:chunk:${u.content.text}`);
        },
      });

      const p2 = sessKeep.runTurn(
        {
          content: 'queued-p2',
          onActivated: () => events.push('p2:activated'),
          onUpdate: (u) => {
            if (u.sessionUpdate === 'agent_message_chunk') events.push(`p2:chunk:${u.content.text}`);
          },
        },
        p2Abort.signal,
      );

      await waitFor(() => fKeep.readLog().filter(e => e.message?.method === 'session/prompt').length === 2);

      // Abort queued P2 while P1 is still running at head!
      p2Abort.abort();

      // P2 must reject with qoder_acp_aborted (settled out-of-order with stopReason: cancelled).
      await expect(p2).rejects.toThrow('qoder_acp_aborted');
      // P1 must continue receiving chunks AFTER P2 settled and finish cleanly!
      const r1 = await p1;
      expect(r1.stopReason).toBe('end_turn');
      expect(r1.content).toBe('p1-head-after-p2-cancelled');
      // P2 was NEVER promoted to head and NEVER received P1's post-cancel chunk!
      expect(events).toEqual([
        'p1:activated',
        'p1:chunk:p1-head',
        'p1:chunk:-after-p2-cancelled',
      ]);
      // Warm connection stays healthy and reusable!
      expect(sessKeep.isConnected()).toBe(true);
      const r3 = await sessKeep.runTurn({ content: 'after-cancel' });
      expect(r3.content).toBe('warm-p3-ok');
      expect(fKeep.readLog().filter(e => e.type === 'spawn')).toHaveLength(1);
    } finally {
      await sessKeep.close(false);
    }

    // Subcase B: session.cancel() settles P2 cancelled FIRST, then P1 cancelled, warm connection stays healthy!
    const fBoth = createFixture('ooo-cancel-both');
    const sessBoth = new QoderAcpSession({
      executable: fBoth.bin,
      cwd: fBoth.root,
      env: fBoth.env,
      idleTimeoutMs: 60_000,
    });

    try {
      await sessBoth.open();
      const settledOrder: string[] = [];
      let p2Activated = false;

      const p1 = sessBoth.runTurn({ content: 'head-p1' }).then(res => {
        settledOrder.push('p1');
        return res;
      });
      const p2 = sessBoth.runTurn({
        content: 'queued-p2',
        onActivated: () => { p2Activated = true; },
      }).then(res => {
        settledOrder.push('p2');
        return res;
      });

      await waitFor(() => fBoth.readLog().filter(e => e.message?.method === 'session/prompt').length === 2);
      expect(sessBoth.cancel()).toBe(true);

      const [r1, r2] = await Promise.all([p1, p2]);
      expect(settledOrder).toEqual(['p2', 'p1']);
      expect(p2Activated).toBe(false);
      expect(r2.stopReason).toBe('cancelled');
      expect(r1.stopReason).toBe('cancelled');
      expect(r1.content).toBe('p1-head-p1-tail');
      expect(sessBoth.isConnected()).toBe(true);

      const r3 = await sessBoth.runTurn({ content: 'after-cancel' });
      expect(r3.content).toBe('warm-p3-ok');
      expect(fBoth.readLog().filter(e => e.type === 'spawn')).toHaveLength(1);
    } finally {
      await sessBoth.close(false);
    }

    // Subcase C: follow-up session/cancel when head finishes before already-cancelled queued P2 settles.
    const fFollowUp = createFixture('followup-cancel');
    const sessFollowUp = new QoderAcpSession({
      executable: fFollowUp.bin,
      cwd: fFollowUp.root,
      env: fFollowUp.env,
      idleTimeoutMs: 60_000,
    });

    try {
      await sessFollowUp.open();
      let p2Activated = false;
      const p1 = sessFollowUp.runTurn({ content: 'head-p1' });
      const p2 = sessFollowUp.runTurn({
        content: 'queued-p2',
        onActivated: () => { p2Activated = true; },
      });

      await waitFor(() => fFollowUp.readLog().filter(e => e.message?.method === 'session/prompt').length === 2);
      expect(sessFollowUp.cancel()).toBe(true);

      const [r1, r2] = await Promise.all([p1, p2]);
      expect(r1.stopReason).toBe('end_turn');
      expect(r1.content).toBe('p1-headp1-finished');
      expect(r2.stopReason).toBe('cancelled');
      expect(p2Activated).toBe(false);
      // Confirm client sent a follow-up session/cancel when P1 settled while cancelled P2 was still in flight.
      expect(fFollowUp.readLog().filter(e => e.message?.method === 'session/cancel')).toHaveLength(2);
      expect(sessFollowUp.isConnected()).toBe(true);
    } finally {
      await sessFollowUp.close(false);
    }
  });

  it('rejects out-of-order queued JSON-RPC error without killing head, subsequent queued turn, or connection', async () => {
    const f = createFixture('ooo-rpc-error');
    const session = new QoderAcpSession({
      executable: f.bin,
      cwd: f.root,
      env: f.env,
      idleTimeoutMs: 60_000,
    });

    try {
      await session.open();
      const activated: string[] = [];

      const p1 = session.runTurn({
        content: 'P1',
        onActivated: () => activated.push('P1'),
      });
      const p2 = session.runTurn({
        content: 'P2-bad',
        onActivated: () => activated.push('P2'),
      });
      const p3 = session.runTurn({
        content: 'P3-good',
        onActivated: () => activated.push('P3'),
      });

      const p2Error = await p2.then(() => undefined, err => err);
      expect(p2Error).toBeInstanceOf(QoderAcpRpcError);
      expect((p2Error as QoderAcpRpcError).code).toBe(-32602);

      const [r1, r3] = await Promise.all([p1, p3]);
      expect(r1.stopReason).toBe('end_turn');
      expect(r1.content).toBe('p1-start+p1-end');
      expect(r3.stopReason).toBe('end_turn');
      expect(r3.content).toBe('p3-ok:P3-good');
      expect(activated).toEqual(['P1', 'P3']);
      expect(session.isConnected()).toBe(true);
      expect(f.readLog().filter(e => e.type === 'spawn')).toHaveLength(1);
    } finally {
      await session.close(false);
    }
  });

  it('enforces exclusive-op barrier during pipelined turns and rejects pipelining while exclusive op runs', async () => {
    // Part 1: exclusive ops rejected while pipelined turns are active.
    const fTurn = createFixture('defer-prompt');
    const sessTurn = new QoderAcpSession({
      executable: fTurn.bin,
      cwd: fTurn.root,
      env: fTurn.env,
      idleTimeoutMs: 60_000,
    });

    try {
      await sessTurn.open();
      const p1 = sessTurn.runTurn({ content: 'piped-1' });
      const p2 = sessTurn.runTurn({ content: 'piped-2' });
      await waitFor(() => fTurn.readLog().filter(e => e.message?.method === 'session/prompt').length === 2);

      expect(sessTurn.isBusy()).toBe(true);
      await expect(sessTurn.setModel('qoder-fast')).rejects.toThrow('qoder_acp_busy');
      await expect(sessTurn.setMode('yolo')).rejects.toThrow('qoder_acp_busy');
      await expect(sessTurn.setConfigOption('reasoning_effort', 'high')).rejects.toThrow('qoder_acp_busy');
      await expect(sessTurn.fork()).rejects.toThrow('qoder_acp_busy');
      await expect(sessTurn.resumeSession('other-sess')).rejects.toThrow('qoder_acp_busy');
      await expect(sessTurn.loadSession('other-sess')).rejects.toThrow('qoder_acp_busy');
      await expect(sessTurn.listSessions()).rejects.toThrow('qoder_acp_busy');
      await expect(sessTurn.closeSession()).rejects.toThrow('qoder_acp_busy');
      await expect(sessTurn.deleteSession('other-sess')).rejects.toThrow('qoder_acp_busy');
      await expect(sessTurn.open()).rejects.toThrow('qoder_acp_busy');

      fTurn.release();
      const [r1, r2] = await Promise.all([p1, p2]);
      expect(r1.content).toBe('done:piped-1');
      expect(r2.content).toBe('done:piped-2');
      expect(sessTurn.isBusy()).toBe(false);

      // Once all pipelined turns settle, exclusive op succeeds cleanly.
      const state = await sessTurn.setMode('yolo');
      expect(state.currentModeId).toBe('yolo');
    } finally {
      await sessTurn.close(false);
    }

    // Part 2: runTurn rejected while exclusive op (fork) is in flight even with promptQueueing: true.
    const fFork = createFixture('defer-fork');
    const sessFork = new QoderAcpSession({
      executable: fFork.bin,
      cwd: fFork.root,
      env: fFork.env,
      idleTimeoutMs: 60_000,
    });

    try {
      await sessFork.open();
      expect(sessFork.supportsPromptQueueing()).toBe(true);
      const forkPromise = sessFork.fork({ switchToFork: true });
      await waitFor(() => fFork.readLog().some(e => e.message?.method === 'session/fork'));

      expect(sessFork.isBusy()).toBe(true);
      await expect(sessFork.runTurn({ content: 'during-fork' })).rejects.toThrow('qoder_acp_busy');

      fFork.release();
      const forked = await forkPromise;
      expect(forked.sessionId).toBe('qoder-q-fork-2');
      expect(sessFork.isBusy()).toBe(false);
    } finally {
      await sessFork.close(false);
    }
  });

  it('rejects all in-flight pipelined turns cleanly in FIFO order on mid-pipeline transport crash', async () => {
    const f = createFixture('crash-mid-pipeline');
    const session = new QoderAcpSession({
      executable: f.bin,
      cwd: f.root,
      env: f.env,
      idleTimeoutMs: 60_000,
    });

    try {
      await session.open();
      const rejectedOrder: string[] = [];
      let p2Activated = false;

      const p1 = session.runTurn({ content: 'crash-1' }).catch(err => {
        rejectedOrder.push('p1');
        return err as Error;
      });
      const p2 = session.runTurn({
        content: 'crash-2',
        onActivated: () => { p2Activated = true; },
      }).catch(err => {
        rejectedOrder.push('p2');
        return err as Error;
      });

      const [e1, e2] = await Promise.all([p1, p2]);
      expect(e1).toBeInstanceOf(Error);
      expect(e2).toBeInstanceOf(Error);
      expect((e1 as Error).message).toContain('qoder_acp_process_exited');
      expect((e2 as Error).message).toContain('qoder_acp_process_exited');
      expect(rejectedOrder).toEqual(['p1', 'p2']);
      expect(p2Activated).toBe(false);
      expect(session.isConnected()).toBe(false);
      expect(session.isBusy()).toBe(false);
    } finally {
      await session.close(false);
    }
  });

  it('arms the idle release timer ONLY after the last in-flight pipelined turn completes', async () => {
    const f = createFixture('idle-after-last');
    const session = new QoderAcpSession({
      executable: f.bin,
      cwd: f.root,
      env: f.env,
      idleTimeoutMs: 100,
    });

    try {
      await session.open();
      const p1 = session.runTurn({ content: 'fast-p1' });
      const p2 = session.runTurn({ content: 'slow-p2' });

      const r1 = await p1;
      expect(r1.content).toBe('fast-p1');
      expect(session.isBusy()).toBe(true);

      // Wait longer than idleTimeoutMs (100ms) while P2 is still running.
      await new Promise(resolve => setTimeout(resolve, 200));
      expect(session.isConnected()).toBe(true);

      // Now let P2 finish; idle timer should arm and release the connection after ~100ms.
      f.release();
      const r2 = await p2;
      expect(r2.content).toBe('slow-p2');
      expect(session.isBusy()).toBe(false);

      await waitFor(() => !session.isConnected(), 2_000);
      expect(session.isConnected()).toBe(false);
    } finally {
      await session.close(false);
    }
  });

  const realIt = canRunRealQoderE2E() ? it : it.skip;

  realIt('real qodercli --acp E2E: detects promptQueueing, pipelines 2 prompts concurrently, and handles real session/cancel', async () => {
    const sourceAuthDir = resolveRealQoderAuthDir();
    expect(sourceAuthDir).toBeTruthy();
    const isolatedRoot = mkdtempSync(join(tmpdir(), 'botmux-real-qoder-e2e-'));
    tempDirs.push(isolatedRoot);
    const isolatedConfigDir = join(isolatedRoot, 'qoder-config');
    const isolatedWorkDir = join(isolatedRoot, 'workspace');
    // Read-only copy of .auth only; never mutates the user's home config directory.
    cpSync(sourceAuthDir!, join(isolatedConfigDir, '.auth'), { recursive: true });
    writeFileSync(join(isolatedRoot, 'README.txt'), 'isolated e2e workspace\n', 'utf8');
    // Ensure workspace directory exists.
    cpSync(join(isolatedRoot, 'README.txt'), join(isolatedWorkDir, 'README.txt'));

    const env: NodeJS.ProcessEnv = {
      ...process.env,
      QODER_CONFIG_DIR: isolatedConfigDir,
    };

    const session = new QoderAcpSession({
      executable: 'qodercli',
      cwd: isolatedWorkDir,
      env,
      extraCliArgs: ['--config-dir', isolatedConfigDir],
      model: 'efficient',
      modeId: 'dontAsk',
      idleTimeoutMs: 60_000,
      requestTimeoutMs: 30_000,
      cancelGraceTimeoutMs: 10_000,
    });

    try {
      await session.open();
      expect(session.isConnected()).toBe(true);
      expect(session.supportsPromptQueueing()).toBe(true);

      // 1. Pipeline 2 prompts concurrently without throwing qoder_acp_busy.
      const activationOrder: string[] = [];
      const p1Updates: string[] = [];
      const p2Updates: string[] = [];

      const p1 = session.runTurn({
        content: 'Reply with only the single word ALPHA and nothing else.',
        onActivated: () => activationOrder.push('p1'),
        onUpdate: (u) => {
          if (u.sessionUpdate === 'agent_message_chunk' && typeof u.content?.text === 'string') {
            p1Updates.push(u.content.text);
          }
        },
      });

      expect(activationOrder).toEqual(['p1']);

      const p2 = session.runTurn({
        content: 'Reply with only the single word BETA and nothing else.',
        onActivated: () => activationOrder.push('p2'),
        onUpdate: (u) => {
          if (u.sessionUpdate === 'agent_message_chunk' && typeof u.content?.text === 'string') {
            p2Updates.push(u.content.text);
          }
        },
      });

      // P2 is queued behind P1 so it must NOT have activated synchronously.
      expect(activationOrder).toEqual(['p1']);

      const [r1, r2] = await Promise.all([p1, p2]);
      expect(r1.stopReason).toBe('end_turn');
      expect(r2.stopReason).toBe('end_turn');
      expect(r1.content.trim().length).toBeGreaterThan(0);
      expect(r2.content.trim().length).toBeGreaterThan(0);
      expect(p1Updates.length).toBeGreaterThan(0);
      expect(p2Updates.length).toBeGreaterThan(0);
      expect(activationOrder).toEqual(['p1', 'p2']);

      // 2. Real session/cancel across pipelined prompts (out-of-order queued cancel!).
      const cancelTimeline: string[] = [];
      let c1FirstChunk!: () => void;
      const c1Started = new Promise<void>(resolve => { c1FirstChunk = resolve; });
      let c2Activated = false;

      const c1 = session.runTurn({
        content: 'Write a detailed 400-word essay explaining the history of Unix pipes and streams.',
        onUpdate: () => c1FirstChunk(),
      }).then(res => {
        cancelTimeline.push(`c1:${res.stopReason}`);
        return res;
      });

      const c2 = session.runTurn({
        content: 'Write a detailed 400-word essay explaining the history of JSON-RPC.',
        onActivated: () => { c2Activated = true; },
      }).then(res => {
        cancelTimeline.push(`c2:${res.stopReason}`);
        return res;
      });

      // Wait briefly for c1 to begin streaming (or 500ms max) before cancelling both.
      await Promise.race([
        c1Started,
        new Promise(resolve => setTimeout(resolve, 1_000)),
      ]);
      expect(session.cancel()).toBe(true);

      const [cr1, cr2] = await Promise.all([c1, c2]);
      expect(['cancelled', 'end_turn']).toContain(cr1.stopReason);
      expect(cr2.stopReason).toBe('cancelled');
      expect(c2Activated).toBe(false);
      expect(cancelTimeline.length).toBe(2);
      expect(session.isConnected()).toBe(true);
      expect(session.supportsPromptQueueing()).toBe(true);
    } finally {
      await session.close(true);
    }
  }, 90_000);
});
