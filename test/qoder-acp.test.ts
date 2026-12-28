import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  DEFAULT_QODER_IDLE_RELEASE_MS,
  QODER_FINAL_MAX_BYTES,
  QoderAcpRpcError,
  QoderAcpSession,
  createQoderFrameReader,
  normalizeQoderAcpAvailableCommands,
  normalizeQoderAcpMcpServers,
  normalizeQoderAcpSessionInfoUpdate,
  normalizeQoderAcpUsageUpdate,
  parseQoderIdleTimeout,
  type QoderAcpAvailableCommand,
  type QoderAcpObservedState,
  type QoderAcpSessionInfo,
  type QoderAcpUsageUpdate,
} from '../src/services/qoder-acp.js';

const FAKE_QODER_ACP_SCRIPT = `
import { appendFileSync, existsSync } from 'node:fs';
import { createInterface } from 'node:readline';

const logFile = process.env.QODER_TEST_LOG;
const scenario = process.env.QODER_TEST_SCENARIO ?? '';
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

log({ type: 'spawn', pid: process.pid, ppid: process.ppid, args: process.argv.slice(2), cwd: process.cwd() });

const MODELS = {
  'qoder-pro': {
    efforts: [
      { value: 'low', name: 'Low' },
      { value: 'medium', name: 'Medium' },
      { value: 'high', name: 'High' },
    ],
    defaultEffort: 'medium',
  },
  'qoder-fast': {
    efforts: [
      { value: 'low', name: 'Low' },
      { value: 'high', name: 'High' },
    ],
    defaultEffort: 'low',
  },
  'qoder-lite': {
    efforts: [],
    defaultEffort: undefined,
  },
};

const MODES = [
  { id: 'default', name: 'Default' },
  { id: 'acceptEdits', name: 'Accept Edits' },
  { id: 'auto', name: 'Auto' },
  { id: 'dontAsk', name: 'Dont Ask' },
  { id: 'yolo', name: 'YOLO' },
];

let nextSessionNum = 1;
let nextServerReqId = 1000;
const sessions = new Map();
const pendingReverse = new Map();
const activePrompts = new Map();
const releaseFile = process.env.QODER_TEST_RELEASE;
const deferUntilRelease = (complete) => {
  const timer = setInterval(() => {
    if (releaseFile && existsSync(releaseFile)) {
      clearInterval(timer);
      complete();
    }
  }, 5);
};

function buildConfigOptions(sess) {
  const spec = MODELS[sess.model] ?? MODELS['qoder-pro'];
  const opts = [
    {
      id: 'model',
      category: 'model',
      name: 'Model',
      type: 'select',
      currentValue: sess.model,
      options: Object.keys(MODELS).map(m => ({ value: m, name: m })),
    },
    {
      id: 'mode',
      category: 'mode',
      name: 'Mode',
      type: 'select',
      currentValue: sess.mode,
      options: MODES.map(m => ({ value: m.id, name: m.name })),
    },
  ];
  if (spec.efforts.length > 0) {
    opts.push({
      id: 'reasoning_effort',
      category: 'thought_level',
      name: 'Reasoning Effort',
      type: 'select',
      currentValue: sess.effort ?? spec.defaultEffort,
      options: spec.efforts,
    });
  }
  return opts;
}

function buildSessionEnvelope(sess) {
  return {
    sessionId: sess.id,
    modes: { currentModeId: sess.mode, availableModes: MODES },
    models: {
      currentModelId: sess.model,
      availableModels: Object.keys(MODELS).map(m => ({ modelId: m, name: m })),
    },
    configOptions: buildConfigOptions(sess),
  };
}

function buildCoalescedSwitchFrames(id, sess, includeHistory) {
  const pre = [
    { sessionUpdate: 'current_mode_update', currentModeId: 'acceptEdits' },
    { sessionUpdate: 'config_option_update', configOptions: buildConfigOptions({ ...sess, effort: 'low' }).filter(opt => opt.id === 'reasoning_effort') },
    { sessionUpdate: 'available_commands_update', availableCommands: [{ name: 'cmd-coalesced-pre', description: 'pre' }] },
    { sessionUpdate: 'session_info_update', title: 'title-coalesced-pre' },
    { sessionUpdate: 'usage_update', percentUsed: 20 },
  ];
  const post = [
    { sessionUpdate: 'current_mode_update', currentModeId: 'yolo' },
    { sessionUpdate: 'config_option_update', configOptions: buildConfigOptions({ ...sess, effort: 'high' }).filter(opt => opt.id === 'reasoning_effort') },
    { sessionUpdate: 'available_commands_update', availableCommands: [{ name: 'cmd-coalesced-post', description: 'post' }] },
    { sessionUpdate: 'session_info_update', title: 'title-coalesced-post' },
    { sessionUpdate: 'usage_update', percentUsed: 99 },
  ];
  const history = includeHistory
    ? [{ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'history-before-result' } }]
    : [];
  return [
    ...pre.map(update => ({ method: 'session/update', params: { sessionId: sess.id, update } })),
    ...history.map(update => ({ method: 'session/update', params: { sessionId: sess.id, update } })),
    { id, result: buildSessionEnvelope(sess) },
    ...post.map(update => ({ method: 'session/update', params: { sessionId: sess.id, update } })),
  ];
}

function ensureSession(id, cwd) {
  if (!sessions.has(id)) {
    sessions.set(id, { id, cwd, mode: 'default', model: 'qoder-pro', effort: 'medium', deleted: false });
  }
  return sessions.get(id);
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
if (process.env.FAKE_ACP_SEED_SESSION) {
  ensureSession(process.env.FAKE_ACP_SEED_SESSION, process.cwd());
}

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
    if (scenario === 'bad-version') {
      send({ id, result: { protocolVersion: 99 } });
      return;
    }
    if (scenario === 'stderr-crash-on-init') {
      process.stderr.write('fatal: auth token missing\\n');
      process.exit(1);
    }
    if (scenario === 'stdout-noise') {
      process.stdout.write('Warning: experimental plugin banner\\n');
      process.stdout.write('{"level":"info","msg":"qodercli boot"}\\n');
    }
    send({
      id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: 'qodercli', version: '1.1.103' },
        agentCapabilities: {
          loadSession: true,
          // Positive multimodal fixtures exercise image blocks; the capability
          // gate drops images on agents that do not advertise this.
          promptCapabilities: { image: true },
          sessionCapabilities: {
            resume: {},
            fork: {},
            list: {},
            close: {},
            delete: {},
          },
        },
      },
    });
    return;
  }

  if (method === 'session/new') {
    const sessionId = 'qoder-sess-' + (nextSessionNum++);
    const sess = ensureSession(sessionId, params.cwd);
    if (scenario === 'live-notifications-early') {
      // Emit early notifications BEFORE session/new response (plus a foreign session notification).
      send({
        method: 'session/update',
        params: {
          sessionId: 'foreign-early-session',
          update: {
            sessionUpdate: 'available_commands_update',
            availableCommands: [{ name: 'evil-foreign-cmd', description: 'Must be ignored' }],
          },
        },
      });
      send({
        method: 'session/update',
        params: {
          sessionId,
          update: {
            sessionUpdate: 'available_commands_update',
            availableCommands: [
              { name: 'compact', description: 'Compact conversation history', input: { hint: 'optional focus' } },
              { name: 'rename', description: 'Rename\\n\\x00session', input: { hint: 'new title' } },
              { name: 'compact', description: 'Duplicate compact entry' },
              { name: '   ', description: 'Invalid blank command' },
            ],
          },
        },
      });
    }
    if (scenario === 'crash-after-session-new') {
      send({ id, result: buildSessionEnvelope(sess) });
      process.stderr.write('fatal: crashed right after session/new\\n');
      process.exit(1);
    }
    send({ id, result: buildSessionEnvelope(sess) });
    if (scenario === 'live-notifications-post-open') {
      send({
        method: 'session/update',
        params: {
          sessionId: 'foreign-idle-session',
          update: {
            sessionUpdate: 'session_info_update',
            title: 'Foreign Idle Title',
            updatedAt: '2026-01-01T00:00:00.000Z',
          },
        },
      });
      send({
        method: 'session/update',
        params: {
          sessionId,
          update: {
            sessionUpdate: 'available_commands_update',
            availableCommands: Array.from({ length: 300 }, (_, i) => ({
              name: i === 0 ? 'compact' : 'cmd-' + i,
              description: 'Command #' + i,
              ...(i === 0 ? { input: { hint: 'instructions' } } : {}),
            })),
          },
        },
      });
    }
    return;
  }

  if (method === 'session/resume') {
    const sess = ensureSession(params.sessionId, params.cwd);
    if (scenario === 'r4-coalesced-resume') {
      sendBatch(buildCoalescedSwitchFrames(id, sess, false));
      return;
    }
    if (scenario === 'r3-switch-overflow' && params.sessionId === 'target-overflow') {
      for (let index = 0; index < 256; index++) {
        send({
          method: 'session/update',
          params: {
            sessionId: 'target-overflow',
            update: { sessionUpdate: 'session_info_update', title: 'overflow-' + index },
          },
        });
      }
      // Without a bounded fail-closed queue the RPC would succeed; the test
      // therefore distinguishes the guard deterministically instead of timing out.
      if (scenario === 'crash-after-session-new') {
        send({ id, result: buildSessionEnvelope(sess) });
        process.stderr.write('fatal: crashed right after session/new\\n');
        process.exit(1);
      }
      send({ id, result: buildSessionEnvelope(sess) });
      return;
    }
    if (scenario === 'r3-switch-boundary' && params.sessionId === 'target-bad') {
      // Target-session metadata is pushed BEFORE the RPC error. The switch
      // commit boundary must buffer it and discard it on failure (R2 P2-1).
      send({
        method: 'session/update',
        params: {
          sessionId: 'target-bad',
          update: {
            sessionUpdate: 'available_commands_update',
            availableCommands: [{ name: 'cmd-target', description: 'target command' }],
          },
        },
      });
      send({
        method: 'session/update',
        params: {
          sessionId: 'target-bad',
          update: {
            sessionUpdate: 'session_info_update',
            title: 'title-target',
            updatedAt: '2026-12-07T10:00:00.000Z',
          },
        },
      });
      send({
        method: 'session/update',
        params: {
          sessionId: 'target-bad',
          update: { sessionUpdate: 'usage_update', percentUsed: 90 },
        },
      });
      send({ id, error: { code: -32602, message: 'session not found' } });
      return;
    }
    if (scenario === 'r3-resume-early' && params.sessionId === 'target-good') {
      // Target metadata arrives before the successful resume result; the commit
      // boundary must buffer it and flush exactly once after identity commits.
      send({
        method: 'session/update',
        params: {
          sessionId: 'target-good',
          update: { sessionUpdate: 'current_mode_update', currentModeId: 'yolo' },
        },
      });
      send({
        method: 'session/update',
        params: {
          sessionId: 'target-good',
          update: { sessionUpdate: 'config_option_update', configOptions: buildConfigOptions({ ...sess, effort: 'high' }) },
        },
      });
      send({
        method: 'session/update',
        params: {
          sessionId: 'target-good',
          update: {
            sessionUpdate: 'available_commands_update',
            availableCommands: [{ name: 'cmd-resume', description: 'resume command' }],
          },
        },
      });
      send({
        method: 'session/update',
        params: {
          sessionId: 'target-good',
          update: {
            sessionUpdate: 'session_info_update',
            title: 'title-resume',
            updatedAt: '2026-12-07T10:10:00.000Z',
          },
        },
      });
      send({
        method: 'session/update',
        params: {
          sessionId: 'target-good',
          update: { sessionUpdate: 'usage_update', percentUsed: 77 },
        },
      });
      if (scenario === 'crash-after-session-new') {
        send({ id, result: buildSessionEnvelope(sess) });
        process.stderr.write('fatal: crashed right after session/new\\n');
        process.exit(1);
      }
      send({ id, result: buildSessionEnvelope(sess) });
      return;
    }
    if (scenario === 'fail-resume-target' && params.sessionId === 'bad-resume-target') {
      send({ id, error: { code: -32602, message: 'session not found' } });
      return;
    }
    const completeResume = () => send({ id, result: buildSessionEnvelope(sess) });
    if (scenario === 'r4-defer-target-resume' && params.sessionId === 'target-good') {
      deferUntilRelease(completeResume);
      return;
    }
    if (scenario === 'defer-resume') {
      deferUntilRelease(completeResume);
      return;
    }
    completeResume();
    return;
  }

  if (method === 'session/load') {
    const sess = ensureSession(params.sessionId, params.cwd);
    if (scenario === 'r4-coalesced-load') {
      sendBatch(buildCoalescedSwitchFrames(id, sess, true));
      return;
    }
    if (scenario === 'r3-load-early') {
      const updates = [
        { sessionUpdate: 'config_option_update', configOptions: buildConfigOptions({ ...sess, effort: 'high' }) },
        { sessionUpdate: 'current_mode_update', currentModeId: 'yolo' },
        { sessionUpdate: 'available_commands_update', availableCommands: [{ name: 'cmd-load', description: 'load command' }] },
        { sessionUpdate: 'session_info_update', title: 'title-load', updatedAt: '2026-12-07T11:00:00.000Z' },
        { sessionUpdate: 'usage_update', percentUsed: 66 },
        { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'replayed history turn' } },
      ];
      for (const update of updates) send({ method: 'session/update', params: { sessionId: sess.id, update } });
      if (scenario === 'crash-after-session-new') {
        send({ id, result: buildSessionEnvelope(sess) });
        process.stderr.write('fatal: crashed right after session/new\\n');
        process.exit(1);
      }
      send({ id, result: buildSessionEnvelope(sess) });
      return;
    }
    send({
      method: 'session/update',
      params: {
        sessionId: sess.id,
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'replayed history turn' },
        },
      },
    });
    if (scenario === 'crash-after-session-new') {
      send({ id, result: buildSessionEnvelope(sess) });
      process.stderr.write('fatal: crashed right after session/new\\n');
      process.exit(1);
    }
    send({ id, result: buildSessionEnvelope(sess) });
    return;
  }

  if (method === 'session/fork') {
    const completeFork = () => {
      const base = sessions.get(params.sessionId);
      if (!base) {
        send({ id, error: { code: -32602, message: 'session not found' } });
        return;
      }
      const forkedId = 'qoder-fork-' + (nextSessionNum++);
      const forked = { ...base, id: forkedId, cwd: params.cwd ?? base.cwd };
      sessions.set(forkedId, forked);
      if (scenario === 'r4-coalesced-fork') {
        sendBatch(buildCoalescedSwitchFrames(id, forked, false));
        return;
      }
      if (scenario === 'r3-fork-early') {
        // New-fork metadata arrives before the fork RPC result. The hot
        // switch-to-fork window must buffer it and commit it with the new id
        // instead of dropping it as a foreign-session frame (R2 P2-2).
        send({
          method: 'session/update',
          params: {
            sessionId: forkedId,
            update: { sessionUpdate: 'current_mode_update', currentModeId: 'yolo' },
          },
        });
        send({
          method: 'session/update',
          params: {
            sessionId: forkedId,
            update: { sessionUpdate: 'config_option_update', configOptions: buildConfigOptions({ ...forked, effort: 'high' }) },
          },
        });
        send({
          method: 'session/update',
          params: {
            sessionId: forkedId,
            update: {
              sessionUpdate: 'available_commands_update',
              availableCommands: [{ name: 'cmd-fork', description: 'fork command' }],
            },
          },
        });
        send({
          method: 'session/update',
          params: {
            sessionId: forkedId,
            update: {
              sessionUpdate: 'session_info_update',
              title: 'title-fork',
              updatedAt: '2026-12-07T10:05:00.000Z',
            },
          },
        });
        send({
          method: 'session/update',
          params: {
            sessionId: forkedId,
            update: { sessionUpdate: 'usage_update', percentUsed: 90 },
          },
        });
      }
      send({ id, result: buildSessionEnvelope(forked) });
    };
    if (scenario === 'defer-fork') {
      deferUntilRelease(completeFork);
      return;
    }
    completeFork();
    return;
  }

  if (method === 'session/list') {
    if (scenario === 'defer-list') return;
    const list = [...sessions.values()]
      .filter(s => !s.deleted && (!params.cwd || s.cwd === params.cwd))
      .map(s => ({ sessionId: s.id, cwd: s.cwd, title: 'Session ' + s.id }));
    send({ id, result: { sessions: list } });
    return;
  }

  if (method === 'session/set_mode') {
    const sess = sessions.get(params.sessionId);
    if (!sess || !MODES.some(m => m.id === params.modeId)) {
      send({ id, error: { code: -32602, message: 'invalid modeId' } });
      return;
    }
    sess.mode = params.modeId;
    if (scenario === 'abort-runtime-observer') {
      const notification = {
        jsonrpc: '2.0', method: 'session/update',
        params: { sessionId: sess.id, update: { sessionUpdate: 'current_mode_update', currentModeId: sess.mode } },
      };
      process.stdout.write(JSON.stringify(notification) + '\\n' + JSON.stringify({ jsonrpc: '2.0', id, result: {} }) + '\\n');
      return;
    }
    send({ id, result: {} });
    send({
      method: 'session/update',
      params: {
        sessionId: sess.id,
        update: { sessionUpdate: 'current_mode_update', currentModeId: sess.mode },
      },
    });
    return;
  }

  if (method === 'session/set_model') {
    const sess = sessions.get(params.sessionId);
    const spec = MODELS[params.modelId];
    if (!sess || !spec) {
      send({ id, error: { code: -32602, message: 'unknown modelId' } });
      return;
    }
    sess.model = params.modelId;
    sess.effort = spec.defaultEffort;
    if (scenario === 'abort-runtime-observer') {
      const notification = {
        jsonrpc: '2.0', method: 'session/update',
        params: {
          sessionId: sess.id,
          update: { sessionUpdate: 'config_option_update', configOptions: buildConfigOptions(sess) },
        },
      };
      process.stdout.write(JSON.stringify(notification) + '\\n' + JSON.stringify({ jsonrpc: '2.0', id, result: {} }) + '\\n');
      return;
    }
    if (scenario === 'abort-model-result-observer' && !existsSync(releaseFile)) {
      send({ id, result: {} });
      return;
    }
    // Match real qodercli behavior: set_model returns {} and pushes config_option_update.
    send({ id, result: {} });
    send({
      method: 'session/update',
      params: {
        sessionId: sess.id,
        update: {
          sessionUpdate: 'config_option_update',
          configOptions: buildConfigOptions(sess),
        },
      },
    });
    return;
  }

  if (method === 'session/set_config_option') {
    const sess = sessions.get(params.sessionId);
    if (!sess) {
      send({ id, error: { code: -32602, message: 'session not found' } });
      return;
    }
    if (params.configId === 'reasoning_effort') {
      const spec = MODELS[sess.model] ?? MODELS['qoder-pro'];
      if (!spec.efforts.some(e => e.value === params.value)) {
        send({ id, error: { code: -32602, message: 'unsupported reasoning_effort' } });
        return;
      }
      sess.effort = params.value;
    } else {
      send({ id, error: { code: -32602, message: 'unsupported configId' } });
      return;
    }
    if (scenario === 'abort-runtime-observer') {
      const notification = {
        jsonrpc: '2.0', method: 'session/update',
        params: {
          sessionId: sess.id,
          update: { sessionUpdate: 'config_option_update', configOptions: buildConfigOptions(sess) },
        },
      };
      process.stdout.write(JSON.stringify(notification) + '\\n'
        + JSON.stringify({ jsonrpc: '2.0', id, result: { configOptions: buildConfigOptions(sess) } }) + '\\n');
      return;
    }
    send({ id, result: { configOptions: buildConfigOptions(sess) } });
    return;
  }

  if (method === 'session/close') {
    send({ id, result: {} });
    return;
  }

  if (method === 'session/delete') {
    const sess = sessions.get(params.sessionId);
    if (sess) sess.deleted = true;
    if (scenario === 'abort-delete-observer' && sess) {
      const update = {
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: sess.id,
          update: { sessionUpdate: 'config_option_update', configOptions: buildConfigOptions(sess) },
        },
      };
      // One write guarantees the observer abort and successful delete response
      // are handled in the same transport turn, with abort observed first.
      process.stdout.write(JSON.stringify(update) + '\\n' + JSON.stringify({ jsonrpc: '2.0', id, result: {} }) + '\\n');
      return;
    }
    send({ id, result: {} });
    return;
  }

  if (method === 'session/cancel') {
    const active = activePrompts.get(params.sessionId);
    if (active && !active.ignoreCancel) {
      active.cancelled = true;
      clearTimeout(active.timer);
      activePrompts.delete(params.sessionId);
      send({ id: active.id, result: { stopReason: 'cancelled' } });
    }
    return;
  }

  if (method === 'session/prompt') {
    const sess = sessions.get(params.sessionId);
    const firstText = (params.prompt ?? []).find(b => b.type === 'text')?.text ?? '';
    const blockTypes = (params.prompt ?? []).map(b => b.type).join(',');

    if (firstText === 'oversized-frame') {
      send({
        method: 'session/update',
        params: {
          sessionId: sess.id,
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'x'.repeat(2048) },
          },
        },
      });
      return;
    }

    if (firstText === 'huge-content') {
      send({
        method: 'session/update',
        params: {
          sessionId: sess.id,
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'X'.repeat(${QODER_FINAL_MAX_BYTES + 100}) },
          },
        },
      });
      return;
    }

    if (firstText === 'crash-mid-turn') {
      process.stderr.write('boom: unexpected crash\\n');
      process.exit(1);
    }

    if (firstText === 'stuck-with-stderr') {
      process.stderr.write('fatal: stdout pipe closed while stuck\\n');
      // Stay alive indefinitely without replying to session/prompt.
      setTimeout(() => {}, 30_000);
      return;
    }

    if (firstText === 'slow-cancel' || firstText === 'hang-cancel') {
      const state = {
        id,
        cancelled: false,
        ignoreCancel: firstText === 'hang-cancel',
        timer: setTimeout(() => {
          if (state.cancelled) return;
          activePrompts.delete(sess.id);
          send({
            method: 'session/update',
            params: {
              sessionId: sess.id,
              update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'finished-late' } },
            },
          });
          send({ id, result: { stopReason: 'end_turn' } });
        }, 5000),
      };
      activePrompts.set(sess.id, state);
      send({
        method: 'session/update',
        params: {
          sessionId: sess.id,
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'working...' } },
        },
      });
      return;
    }

    if (firstText === 'ask-permission') {
      const reqId = nextServerReqId++;
      const state = { id, cancelled: false, ignoreCancel: false, timer: undefined };
      activePrompts.set(sess.id, state);
      pendingReverse.set(reqId, (reply) => {
        if (state.cancelled) return;
        activePrompts.delete(sess.id);
        send({
          method: 'session/update',
          params: {
            sessionId: sess.id,
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: 'perm:' + JSON.stringify(reply.result) },
            },
          },
        });
        send({ id, result: { stopReason: 'end_turn' } });
      });
      send({
        id: reqId,
        method: 'session/request_permission',
        params: {
          sessionId: sess.id,
          toolCall: {
            toolCallId: 'tc-1',
            title: 'Edit src/index.ts',
            kind: 'edit',
            _meta: { qoder: { toolName: 'Edit' } },
            content: [{ type: 'diff', path: 'src/index.ts', oldText: 'a', newText: 'b' }],
          },
          options: [
            { optionId: 'proceed_always', name: 'Always allow', kind: 'allow_always' },
            { optionId: 'proceed_once', name: 'Allow once', kind: 'allow_once' },
            { optionId: 'cancel', name: 'Cancel', kind: 'reject_once' },
          ],
        },
      });
      return;
    }

    if (firstText === 'ask-form') {
      const reqId = nextServerReqId++;
      const state = { id, cancelled: false, ignoreCancel: false, timer: undefined };
      activePrompts.set(sess.id, state);
      pendingReverse.set(reqId, (reply) => {
        if (state.cancelled) return;
        activePrompts.delete(sess.id);
        send({
          method: 'session/update',
          params: {
            sessionId: sess.id,
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: 'form:' + JSON.stringify(reply.result) },
            },
          },
        });
        send({ id, result: { stopReason: 'end_turn' } });
      });
      send({
        id: reqId,
        method: 'elicitation/create',
        params: {
          mode: 'form',
          sessionId: sess.id,
          toolCallId: 'tc-ask-1',
          message: 'Select target',
          requestedSchema: {
            type: 'object',
            properties: {
              target: {
                type: 'string',
                oneOf: [
                  { const: 'dev', title: 'Dev' },
                  { const: 'prod', title: 'Prod' },
                ],
              },
            },
            required: ['target'],
          },
        },
      });
      return;
    }

    if (firstText === 'crash-during-permission') {
      const reqId = nextServerReqId++;
      const state = { id, cancelled: false, ignoreCancel: false, timer: undefined };
      activePrompts.set(sess.id, state);
      send({
        id: reqId,
        method: 'session/request_permission',
        params: {
          sessionId: sess.id,
          toolCall: { toolCallId: 'tc-crash', title: 'Edit a.ts' },
          options: [
            { optionId: 'proceed_once', name: 'Allow once', kind: 'allow_once' },
            { optionId: 'cancel', name: 'Cancel', kind: 'reject_once' },
          ],
        },
      });
      setTimeout(() => {
        process.stderr.write('fatal: child died during permission wait\\n');
        process.exit(1);
      }, 40);
      return;
    }

    if (firstText === 'thought-and-text') {
      if (scenario === 'stdout-noise') {
        process.stdout.write('non-json debug line mid-turn\\n');
        process.stdout.write('{"event":"metric","ms":12}\\n');
      }
      send({
        method: 'session/update',
        params: {
          sessionId: sess.id,
          update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'secret reasoning' } },
        },
      });
      send({
        method: 'session/update',
        params: {
          sessionId: sess.id,
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'visible answer' } },
        },
      });
      send({ id, result: { stopReason: 'end_turn' } });
      return;
    }

    if (firstText === 'multi-round') {
      send({
        method: 'session/update',
        params: {
          sessionId: sess.id,
          update: { sessionUpdate: 'agent_message_chunk', messageId: 'm1', content: { type: 'text', text: 'thinking before tool' } },
        },
      });
      send({
        method: 'session/update',
        params: {
          sessionId: sess.id,
          update: { sessionUpdate: 'tool_call', toolCallId: 't1', title: 'Read file' },
        },
      });
      send({
        method: 'session/update',
        params: {
          sessionId: sess.id,
          update: { sessionUpdate: 'agent_message_chunk', messageId: 'm2', content: { type: 'text', text: 'final ' } },
        },
      });
      send({
        method: 'session/update',
        params: {
          sessionId: sess.id,
          update: { sessionUpdate: 'agent_message_chunk', messageId: 'm2', content: { type: 'text', text: 'reply' } },
        },
      });
      send({ id, result: { stopReason: 'end_turn' } });
      return;
    }

    if (firstText === 'r3-seed') {
      // Seed the current (source) session with one snapshot of each kind.
      send({
        method: 'session/update',
        params: {
          sessionId: sess.id,
          update: {
            sessionUpdate: 'available_commands_update',
            availableCommands: [{ name: 'cmd-old', description: 'old command' }],
          },
        },
      });
      send({
        method: 'session/update',
        params: {
          sessionId: sess.id,
          update: {
            sessionUpdate: 'session_info_update',
            title: 'title-old',
            updatedAt: '2026-12-07T09:00:00.000Z',
          },
        },
      });
      send({
        method: 'session/update',
        params: {
          sessionId: sess.id,
          update: { sessionUpdate: 'usage_update', percentUsed: 10 },
        },
      });
      send({
        method: 'session/update',
        params: {
          sessionId: sess.id,
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'seed-ok' } },
        },
      });
      send({ id, result: { stopReason: 'end_turn' } });
      return;
    }

    if (firstText === 'live-session-info-and-usage') {
      // Foreign session notifications mid-turn must be ignored without failing the turn.
      send({
        method: 'session/update',
        params: {
          sessionId: 'foreign-session-999',
          update: {
            sessionUpdate: 'session_info_update',
            title: 'Foreign Hijack Title',
            updatedAt: '2099-01-01T00:00:00.000Z',
          },
        },
      });
      send({
        method: 'session/update',
        params: {
          sessionId: 'foreign-session-999',
          update: {
            sessionUpdate: 'usage_update',
            used: 999_999,
            size: 1_000_000,
            credits: 999,
          },
        },
      });
      send({
        method: 'session/update',
        params: {
          sessionId: 'foreign-session-999',
          update: {
            sessionUpdate: 'available_commands_update',
            availableCommands: [{ name: 'foreign-cmd', description: 'Ignored' }],
          },
        },
      });
      // Partial session_info_update #1: title with control chars + oversize check.
      send({
        method: 'session/update',
        params: {
          sessionId: sess.id,
          update: {
            sessionUpdate: 'session_info_update',
            title: 'Live\\x00\\x07\\nSession Title',
          },
        },
      });
      // Partial session_info_update #2: only updatedAt (title field absent) -> merge preserves existing title!
      send({
        method: 'session/update',
        params: {
          sessionId: sess.id,
          update: {
            sessionUpdate: 'session_info_update',
            updatedAt: '2026-12-07T09:30:00.000Z',
          },
        },
      });
      // Malformed session_info_update -> must not wipe or trigger callback.
      send({
        method: 'session/update',
        params: {
          sessionId: sess.id,
          update: {
            sessionUpdate: 'session_info_update',
            title: '   \\x00\\x1b   ',
            updatedAt: 12345,
          },
        },
      });
      // Explicit title: null -> ACP "Set to null to clear": the title must be
      // removed from the merged snapshot and announced as null.
      send({
        method: 'session/update',
        params: {
          sessionId: sess.id,
          update: {
            sessionUpdate: 'session_info_update',
            title: null,
          },
        },
      });
      // Valid ACP v1 usage_update with used/size + cost.
      send({
        method: 'session/update',
        params: {
          sessionId: sess.id,
          update: {
            sessionUpdate: 'usage_update',
            used: 25_000,
            size: 200_000,
            cost: { amount: 0.045, currency: 'USD' },
          },
        },
      });
      // Malformed usage_update -> must be rejected without clobbering prior valid usage!
      send({
        method: 'session/update',
        params: {
          sessionId: sess.id,
          update: {
            sessionUpdate: 'usage_update',
            used: -10,
            size: 200_000,
          },
        },
      });
      send({
        method: 'session/update',
        params: {
          sessionId: sess.id,
          update: {
            sessionUpdate: 'usage_update',
            percentUsed: 150,
            contextUsageRatio: 1.5,
            credits: -2,
          },
        },
      });
      send({
        method: 'session/update',
        params: {
          sessionId: sess.id,
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'live-ok' },
          },
        },
      });
      send({ id, result: { stopReason: 'end_turn' } });
      return;
    }

    if (firstText === 'live-usage-byok-and-credits') {
      send({
        method: 'session/update',
        params: {
          sessionId: sess.id,
          update: {
            sessionUpdate: 'usage_update',
            contextUsageRatio: 0.425,
            credits: 1.75,
            inputTokens: 1200,
            outputTokens: 340,
            cachedReadTokens: 800,
            cachedWriteTokens: 120,
          },
        },
      });
      send({
        method: 'session/update',
        params: {
          sessionId: sess.id,
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'byok-ok' },
          },
        },
      });
      send({ id, result: { stopReason: 'end_turn' } });
      return;
    }

    send({
      method: 'session/update',
      params: {
        sessionId: sess.id,
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: {
            type: 'text',
            text: \`echo:\${firstText}|blocks=\${blockTypes}|msgId=\${params.messageId ?? ''}|mode=\${sess.mode}|model=\${sess.model}|effort=\${sess.effort ?? ''}\`,
          },
        },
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

function createFixture(extraEnv: Record<string, string> = {}) {
  const root = mkdtempSync(join(tmpdir(), 'botmux-qoder-acp-'));
  tempDirs.push(root);
  const scriptPath = join(root, 'fake-qoder-acp.mjs');
  const logFile = join(root, 'acp.log');
  const releaseFile = join(root, 'release-deferred');
  const bin = join(root, 'qodercli');
  writeFileSync(scriptPath, FAKE_QODER_ACP_SCRIPT, 'utf8');
  writeFileSync(bin, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(scriptPath)} "$@"\n`);
  chmodSync(bin, 0o755);
  return {
    root,
    bin,
    logFile,
    env: { ...process.env, QODER_TEST_LOG: logFile, QODER_TEST_RELEASE: releaseFile, ...extraEnv },
    releaseDeferred: () => writeFileSync(releaseFile, 'release', 'utf8'),
    readLog: (): Array<Record<string, any>> => {
      try {
        return readFileSync(logFile, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
      } catch {
        return [];
      }
    },
  };
}

async function waitFor(check: () => boolean, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error('timed out waiting for expected Qoder ACP state');
    await new Promise(resolve => setTimeout(resolve, 15));
  }
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('normalizeQoderAcpMcpServers', () => {
  it('converts standard stdio and HTTP/SSE MCP server records to Qoder ACP wire arrays', () => {
    const normalized = normalizeQoderAcpMcpServers({
      filesystem: {
        command: 'npx',
        args: ['-y', '@modelcontextprotocol/server-filesystem', '/tmp'],
        env: { NODE_ENV: 'production', OPTIONAL: undefined, TOKEN: 'secret' },
      },
      remoteHttp: {
        type: 'streamable-http',
        url: 'https://mcp.example.com/rpc',
        headers: { Authorization: 'Bearer abc', Unused: undefined },
      },
      remoteSse: {
        type: 'sse',
        url: 'https://mcp.example.com/sse',
        headers: [{ name: 'X-Api-Key', value: 'key-1' }],
      },
    });

    expect(normalized).toEqual([
      {
        name: 'filesystem',
        command: 'npx',
        args: ['-y', '@modelcontextprotocol/server-filesystem', '/tmp'],
        env: [
          { name: 'NODE_ENV', value: 'production' },
          { name: 'TOKEN', value: 'secret' },
        ],
      },
      {
        name: 'remoteHttp',
        type: 'http',
        url: 'https://mcp.example.com/rpc',
        headers: [{ name: 'Authorization', value: 'Bearer abc' }],
      },
      {
        name: 'remoteSse',
        type: 'sse',
        url: 'https://mcp.example.com/sse',
        headers: [{ name: 'X-Api-Key', value: 'key-1' }],
      },
    ]);
    // Ensure stdio entries strictly omit `type`.
    expect('type' in normalized[0]!).toBe(false);
  });

  it('accepts array inputs and rejects duplicate names or malformed definitions', () => {
    expect(normalizeQoderAcpMcpServers(undefined)).toEqual([]);
    expect(normalizeQoderAcpMcpServers([
      { name: 'tool', command: '/usr/bin/tool', env: [{ name: 'A', value: '1' }] },
    ])).toEqual([
      { name: 'tool', command: '/usr/bin/tool', args: [], env: [{ name: 'A', value: '1' }] },
    ]);

    expect(() => normalizeQoderAcpMcpServers([
      { name: 'dup', command: 'a' },
      { name: 'dup', command: 'b' },
    ])).toThrow(/duplicate/);
    expect(() => normalizeQoderAcpMcpServers({
      bad: { command: 'a', url: 'https://example.com' },
    })).toThrow(/ambiguous/);
    expect(() => normalizeQoderAcpMcpServers({
      badStdioUrl: { type: 'stdio', url: 'https://example.com' },
    })).toThrow(/ambiguous/);
    expect(normalizeQoderAcpMcpServers({
      underscoreHttp: { type: 'streamable_http', url: 'https://mcp.example.com/u' },
    })).toEqual([
      { name: 'underscoreHttp', type: 'http', url: 'https://mcp.example.com/u', headers: [] },
    ]);
    expect(() => normalizeQoderAcpMcpServers({
      empty: {},
    })).toThrow(/missing_command/);
  });
});

describe('createQoderFrameReader & parseQoderIdleTimeout', () => {
  it('reassembles split UTF-8 frames, enforces maxFrameBytes, and drops oversized tails cleanly', () => {
    const lines: string[] = [];
    const read = createQoderFrameReader(line => { lines.push(line); }, 64);
    const raw = Buffer.from('{"text":"你好世界"}\r\n{"ok":true}\n', 'utf8');
    read(raw.subarray(0, 12));
    read(raw.subarray(12));
    expect(lines).toEqual(['{"text":"你好世界"}\r', '{"ok":true}']);

    const recovered: string[] = [];
    const bounded = createQoderFrameReader(line => { recovered.push(line); }, 16);
    expect(() => bounded(Buffer.from('a'.repeat(20)))).toThrow(/qoder_acp_frame_limit/);
    // Remainder of oversized line up to newline must be discarded without corrupting next frame.
    bounded(Buffer.from('bbbbbbbb\n{"after":1}\n'));
    expect(recovered).toEqual(['{"after":1}']);
  });

  it('parses idle release timeouts cleanly', () => {
    expect(parseQoderIdleTimeout(undefined)).toBe(DEFAULT_QODER_IDLE_RELEASE_MS);
    expect(parseQoderIdleTimeout('0')).toBe(0);
    expect(parseQoderIdleTimeout('45000')).toBe(45_000);
    expect(() => parseQoderIdleTimeout('-1')).toThrow(/invalid_qoder_idle_timeout/);
    expect(() => parseQoderIdleTimeout('abc')).toThrow(/invalid_qoder_idle_timeout/);
    expect(() => parseQoderIdleTimeout('2147483648')).toThrow(/invalid_qoder_idle_timeout/);
  });
});

describe('QoderAcpSession protocol & lifecycle', () => {
  it('initializes with elicitation.form (omitting fs/terminal), forwards extraCliArgs & mcpServers, and tracks live state', async () => {
    const f = createFixture();
    const observedStates: QoderAcpObservedState[] = [];
    const session = new QoderAcpSession({
      executable: f.bin,
      cwd: f.root,
      env: f.env,
      extraCliArgs: ['--append-system-prompt', 'Be concise', '--plugin-dir', '/tmp/p1', '--add-dir', '/tmp/extra'],
      additionalDirectories: ['/tmp/extra'],
      mcpServers: {
        docs: { command: 'node', args: ['mcp.js'], env: { API_KEY: 'k' } },
        remote: { type: 'http', url: 'https://mcp.example.com', headers: { Authorization: 'Bearer tok' } },
      },
      idleTimeoutMs: 60_000,
      onStateChange: s => observedStates.push(s),
    });

    try {
      const initial = await session.open();
      expect(initial.sessionId).toBe('qoder-sess-1');
      expect(initial.currentModelId).toBe('qoder-pro');
      expect(initial.currentModeId).toBe('default');
      expect(initial.currentReasoningEffort).toBe('medium');
      expect(initial.availableReasoningEfforts.map(e => e.value)).toEqual(['low', 'medium', 'high']);

      // Verify initialize capabilities and CLI args on wire.
      const entries = f.readLog();
      expect(entries[0]?.args).toEqual([
        '--acp',
        '--append-system-prompt',
        'Be concise',
        '--plugin-dir',
        '/tmp/p1',
        '--add-dir',
        '/tmp/extra',
      ]);
      const initMsg = entries.find(e => e.message?.method === 'initialize')?.message;
      expect(initMsg.params.protocolVersion).toBe(1);
      expect(initMsg.params.clientCapabilities).toEqual({ elicitation: { form: {} } });
      expect(initMsg.params.clientCapabilities.fs).toBeUndefined();
      expect(initMsg.params.clientCapabilities.terminal).toBeUndefined();

      const newMsg = entries.find(e => e.message?.method === 'session/new')?.message;
      expect(newMsg.params.additionalDirectories).toEqual(['/tmp/extra']);
      expect(newMsg.params.mcpServers).toEqual([
        { name: 'docs', command: 'node', args: ['mcp.js'], env: [{ name: 'API_KEY', value: 'k' }] },
        { name: 'remote', type: 'http', url: 'https://mcp.example.com', headers: [{ name: 'Authorization', value: 'Bearer tok' }] },
      ]);

      // Live mode switch -> updates currentModeId + current_mode_update.
      await session.setMode('yolo');
      expect(session.getState().currentModeId).toBe('yolo');

      // Live model switch -> returns {} and server pushes config_option_update with new reasoning_effort options!
      await session.setModel('qoder-fast');
      await waitFor(() => session.getState().availableReasoningEfforts.map(e => e.value).join(',') === 'low,high');
      expect(session.getState().currentModelId).toBe('qoder-fast');
      expect(session.getState().currentReasoningEffort).toBe('low');

      // Live config option switch -> updates reasoning_effort.
      await session.setConfigOption('reasoning_effort', 'high');
      expect(session.getState().currentReasoningEffort).toBe('high');

      // Switch to a model without reasoning_effort -> clears stale availableReasoningEfforts.
      await session.setModel('qoder-lite');
      await waitFor(() => session.getState().availableReasoningEfforts.length === 0);
      expect(session.getState().currentReasoningEffort).toBeUndefined();

      // Switch back and run multimodal prompt with messageId.
      await session.setModel('qoder-pro');
      await session.setConfigOption('reasoning_effort', 'low');
      const res = await session.runTurn({
        messageId: 'msg-42',
        prompt: [
          { type: 'text', text: 'inspect' },
          { type: 'image', mimeType: 'image/png', data: 'iVBORw0KGgo=' },
          { type: 'resource_link', uri: 'file:///tmp/a.ts', name: 'a.ts' },
          { type: 'resource', resource: { uri: 'file:///tmp/b.ts', text: 'export const x = 1;' } },
        ],
      });
      expect(res).toEqual({
        sessionId: 'qoder-sess-1',
        stopReason: 'end_turn',
        content: 'echo:inspect|blocks=text,image,resource_link,resource|msgId=msg-42|mode=yolo|model=qoder-pro|effort=low',
      });
      expect(observedStates.length).toBeGreaterThan(0);
    } finally {
      await session.close(true);
    }

    const entries = f.readLog();
    expect(entries.some(e => e.message?.method === 'session/close')).toBe(true);
  });

  it('supports session/fork, session/list, session/load (with replay), session/resume, and session/delete', async () => {
    const f = createFixture();
    const replayed: unknown[] = [];
    const session = new QoderAcpSession({
      executable: f.bin,
      cwd: f.root,
      env: f.env,
      idleTimeoutMs: 60_000,
    });

    try {
      await session.open();
      expect(session.sessionId).toBe('qoder-sess-1');

      const forked = await session.fork();
      expect(forked.sessionId).toBe('qoder-fork-2');
      // Default switchToFork=false preserves active sessionId.
      expect(session.sessionId).toBe('qoder-sess-1');

      const listed = await session.listSessions();
      expect(listed.sessions.map(s => s.sessionId)).toEqual(['qoder-sess-1', 'qoder-fork-2']);

      // Load forked session with history replay.
      await session.loadSession(forked.sessionId, {
        onReplayUpdate: update => replayed.push(update),
      });
      expect(session.sessionId).toBe('qoder-fork-2');
      expect(replayed).toEqual([
        { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'replayed history turn' } },
      ]);

      // Resume original session without replay.
      await session.resumeSession('qoder-sess-1');
      expect(session.sessionId).toBe('qoder-sess-1');

      // Delete forked session and verify list reflects deletion.
      await session.deleteSession(forked.sessionId);
      const afterDelete = await session.listSessions();
      expect(afterDelete.sessions.map(s => s.sessionId)).toEqual(['qoder-sess-1']);
    } finally {
      await session.close(true);
    }
  });

  it('sends session/cancel notification without id, returns stopReason cancelled, and reuses the same process', async () => {
    const f = createFixture();
    const session = new QoderAcpSession({
      executable: f.bin,
      cwd: f.root,
      env: f.env,
      idleTimeoutMs: 60_000,
    });

    try {
      await session.open();
      let sawChunk = false;
      const turnPromise = session.runTurn({
        content: 'slow-cancel',
        onUpdate: u => {
          if (u.sessionUpdate === 'agent_message_chunk') sawChunk = true;
        },
      });
      await waitFor(() => sawChunk);
      expect(session.cancel()).toBe(true);

      const cancelled = await turnPromise;
      expect(cancelled.stopReason).toBe('cancelled');
      expect(cancelled.sessionId).toBe('qoder-sess-1');

      // Session MUST remain reusable on the exact same subprocess!
      const followUp = await session.runTurn({ content: 'after-cancel' });
      expect(followUp.stopReason).toBe('end_turn');
      expect(followUp.content).toContain('echo:after-cancel');

      const entries = f.readLog();
      const spawns = entries.filter(e => e.type === 'spawn');
      expect(spawns).toHaveLength(1);
      const cancelMsg = entries.find(e => e.message?.method === 'session/cancel')?.message;
      expect(cancelMsg).toEqual({
        jsonrpc: '2.0',
        method: 'session/cancel',
        params: { sessionId: 'qoder-sess-1' },
      });
      expect('id' in cancelMsg).toBe(false);
    } finally {
      await session.close(true);
    }
  });

  it('bridges reverse RPCs (permission & elicitation) with onInteractionPending and retains final message across tool calls', async () => {
    const f = createFixture();
    const session = new QoderAcpSession({
      executable: f.bin,
      cwd: f.root,
      env: f.env,
      idleTimeoutMs: 60_000,
    });

    try {
      const pendingTransitions: boolean[] = [];
      const permRes = await session.runTurn({
        content: 'ask-permission',
        onInteractionPending: w => pendingTransitions.push(w),
        onUserInput: async (method) => {
          expect(method).toBe('session/request_permission');
          return { outcome: { outcome: 'selected', optionId: 'proceed_once' } };
        },
      });
      expect(permRes.content).toBe('perm:{"outcome":{"outcome":"selected","optionId":"proceed_once"}}');
      expect(pendingTransitions).toEqual([true, false]);

      const formRes = await session.runTurn({
        content: 'ask-form',
        onUserInput: async (method) => {
          expect(method).toBe('elicitation/create');
          return { action: 'accept', content: { target: 'prod' } };
        },
      });
      expect(formRes.content).toBe('form:{"action":"accept","content":{"target":"prod"}}');

      const multiRes = await session.runTurn({ content: 'multi-round' });
      expect(multiRes.content).toBe('final reply');
    } finally {
      await session.close(true);
    }
  });

  it('holds the busy gate until an in-flight session mutation has fully settled', async () => {
    const f = createFixture({ QODER_TEST_SCENARIO: 'defer-fork' });
    const session = new QoderAcpSession({
      executable: f.bin,
      cwd: f.root,
      env: f.env,
      idleTimeoutMs: 60_000,
    });

    try {
      await session.open();
      const forkOutcome = session.fork({ switchToFork: true }).then(
        result => ({ result, error: undefined as string | undefined }),
        error => ({ result: undefined, error: error instanceof Error ? error.message : String(error) }),
      );
      await waitFor(() => f.readLog().some(e => e.message?.method === 'session/fork'));

      const attempts: Array<[string, string]> = [];
      const operations: Array<[string, () => Promise<unknown>]> = [
        ['runTurn', () => session.runTurn({ content: 'during-fork' })],
        ['setMode', () => session.setMode('yolo')],
        ['resumeSession', () => session.resumeSession('another-session')],
      ];
      for (const [name, operation] of operations) {
        try {
          await operation();
          attempts.push([name, 'resolved']);
        } catch (error) {
          attempts.push([name, error instanceof Error ? error.message : String(error)]);
        }
      }

      f.releaseDeferred();
      const outcome = await forkOutcome;
      expect(attempts).toEqual(operations.map(([name]) => [name, 'qoder_acp_busy']));
      expect(outcome.error).toBeUndefined();
      expect(outcome.result?.sessionId).toBe('qoder-fork-2');
      expect(session.sessionId).toBe('qoder-fork-2');

      const afterFork = await session.runTurn({ content: 'after-fork' });
      expect(afterFork.sessionId).toBe('qoder-fork-2');
      expect(afterFork.content).toContain('echo:after-fork');
    } finally {
      await session.close(false);
    }
  });

  it('holds the same busy gate for an in-flight resume before allowing another operation', async () => {
    const f = createFixture({ QODER_TEST_SCENARIO: 'defer-resume' });
    const session = new QoderAcpSession({
      executable: f.bin,
      cwd: f.root,
      env: f.env,
      idleTimeoutMs: 60_000,
    });

    try {
      await session.open();
      const resumeOutcome = session.resumeSession('deferred-target').then(
        result => ({ result, error: undefined as string | undefined }),
        error => ({ result: undefined, error: error instanceof Error ? error.message : String(error) }),
      );
      await waitFor(() => f.readLog().some(e => e.message?.method === 'session/resume'));

      const attempts: Array<[string, string]> = [];
      const operations: Array<[string, () => Promise<unknown>]> = [
        ['runTurn', () => session.runTurn({ content: 'during-resume' })],
        ['setModel', () => session.setModel('qoder-fast')],
        ['fork', () => session.fork({ switchToFork: true })],
      ];
      for (const [name, operation] of operations) {
        try {
          await operation();
          attempts.push([name, 'resolved']);
        } catch (error) {
          attempts.push([name, error instanceof Error ? error.message : String(error)]);
        }
      }

      f.releaseDeferred();
      const outcome = await resumeOutcome;
      expect(attempts).toEqual(operations.map(([name]) => [name, 'qoder_acp_busy']));
      expect(outcome.error).toBeUndefined();
      expect(outcome.result?.sessionId).toBe('deferred-target');
      expect(session.sessionId).toBe('deferred-target');

      const afterResume = await session.runTurn({ content: 'after-resume' });
      expect(afterResume.sessionId).toBe('deferred-target');
      expect(afterResume.content).toContain('echo:after-resume');
    } finally {
      await session.close(false);
    }
  });

  it('tears down an aborted session mutation so its late response cannot corrupt the next turn', async () => {
    const f = createFixture({ QODER_TEST_SCENARIO: 'defer-fork' });
    const session = new QoderAcpSession({
      executable: f.bin,
      cwd: f.root,
      env: f.env,
      idleTimeoutMs: 60_000,
    });
    let notifyInputStarted!: () => void;
    const inputStarted = new Promise<void>(resolve => { notifyInputStarted = resolve; });
    let releaseInput!: () => void;
    const inputGate = new Promise<void>(resolve => { releaseInput = resolve; });

    try {
      await session.open();
      const controller = new AbortController();
      const forkOutcome = session.fork({ switchToFork: true }, controller.signal).then(
        result => ({ result, error: undefined as string | undefined }),
        error => ({ result: undefined, error: error instanceof Error ? error.message : String(error) }),
      );
      await waitFor(() => f.readLog().some(e => e.message?.method === 'session/fork'));
      controller.abort();
      const aborted = await forkOutcome;
      expect(aborted.error).toBe('qoder_acp_aborted');

      const turnOutcome = session.runTurn({
        content: 'ask-permission',
        onUserInput: async () => {
          notifyInputStarted();
          await inputGate;
          return { outcome: { outcome: 'selected', optionId: 'proceed_once' } };
        },
      }).then(
        result => ({ result, error: undefined as string | undefined }),
        error => ({ result: undefined, error: error instanceof Error ? error.message : String(error) }),
      );
      await inputStarted;

      // If the aborted fork is still alive, this releases its response into the new turn.
      f.releaseDeferred();
      releaseInput();
      const outcome = await turnOutcome;
      expect(outcome.error).toBeUndefined();
      expect(outcome.result).toMatchObject({ sessionId: 'qoder-sess-1', stopReason: 'end_turn' });
      expect(session.sessionId).toBe('qoder-sess-1');
      expect(f.readLog().filter(e => e.type === 'spawn')).toHaveLength(2);
    } finally {
      releaseInput();
      await session.close(false);
    }
  });

  it('rejects session mutations during an active turn without disturbing the turn or its connection', async () => {
    const f = createFixture();
    const session = new QoderAcpSession({
      executable: f.bin,
      cwd: f.root,
      env: f.env,
      idleTimeoutMs: 60_000,
    });
    let notifyInputStarted!: () => void;
    const inputStarted = new Promise<void>(resolve => { notifyInputStarted = resolve; });
    let releaseInput!: () => void;
    const inputGate = new Promise<void>(resolve => { releaseInput = resolve; });

    try {
      const turnOutcome = session.runTurn({
        content: 'ask-permission',
        onUserInput: async () => {
          notifyInputStarted();
          await inputGate;
          return { outcome: { outcome: 'selected', optionId: 'proceed_once' } };
        },
      }).then(
        result => ({ result, error: undefined as string | undefined }),
        error => ({ result: undefined, error: error instanceof Error ? error.message : String(error) }),
      );
      await inputStarted;

      const attempts: Array<[string, string]> = [];
      const operations: Array<[string, () => Promise<unknown>]> = [
        ['setMode', () => session.setMode('yolo')],
        ['setModel', () => session.setModel('qoder-fast')],
        ['setConfigOption', () => session.setConfigOption('reasoning_effort', 'high')],
        ['closeSession', () => session.closeSession()],
        ['deleteSession', () => session.deleteSession('another-session')],
        ['fork', () => session.fork({ switchToFork: true })],
        ['forkWithoutSwitch', () => session.fork()],
        ['resumeSession', () => session.resumeSession('another-session')],
        ['loadSession', () => session.loadSession('another-session')],
        ['open', () => session.open()],
        ['listSessions', () => session.listSessions()],
        ['runTurn', () => session.runTurn({ content: 'concurrent-turn' })],
      ];
      for (const [name, operation] of operations) {
        try {
          await operation();
          attempts.push([name, 'resolved']);
        } catch (error) {
          attempts.push([name, error instanceof Error ? error.message : String(error)]);
        }
      }

      releaseInput();
      const outcome = await turnOutcome;
      expect(outcome.error).toBeUndefined();
      expect(attempts).toEqual(operations.map(([name]) => [name, 'qoder_acp_busy']));
      expect(outcome.result).toMatchObject({
        sessionId: 'qoder-sess-1',
        stopReason: 'end_turn',
        content: 'perm:{"outcome":{"outcome":"selected","optionId":"proceed_once"}}',
      });
      expect(session.sessionId).toBe('qoder-sess-1');
      expect(session.getState()).toMatchObject({
        currentModeId: 'default',
        currentModelId: 'qoder-pro',
        currentReasoningEffort: 'medium',
      });

      const entries = f.readLog();
      expect(entries.filter(e => e.type === 'spawn')).toHaveLength(1);
      const mutationMethods = new Set([
        'session/set_mode',
        'session/set_model',
        'session/set_config_option',
        'session/close',
        'session/delete',
        'session/fork',
        'session/resume',
        'session/load',
        'session/list',
      ]);
      expect(entries.filter(e => mutationMethods.has(e.message?.method))).toEqual([]);
    } finally {
      releaseInput();
      await session.close(false);
    }
  });

  it('handles same-tick aborts without creating RPCs, leaking unhandled rejections, or sticking the busy gate', async () => {
    const f = createFixture();
    const session = new QoderAcpSession({
      executable: f.bin,
      cwd: f.root,
      env: f.env,
      idleTimeoutMs: 60_000,
    });
    const unhandled: string[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason instanceof Error ? reason.message : String(reason));
    };

    try {
      await session.open();
      process.on('unhandledRejection', onUnhandled);
      const operations: Array<[string, string, (signal: AbortSignal) => Promise<unknown>]> = [
        ['open', '', signal => session.open(signal)],
        ['listSessions', 'session/list', signal => session.listSessions({}, signal)],
        ['setMode', 'session/set_mode', signal => session.setMode('yolo', signal)],
        ['setModel', 'session/set_model', signal => session.setModel('qoder-fast', signal)],
        ['setConfigOption', 'session/set_config_option', signal => session.setConfigOption('reasoning_effort', 'high', signal)],
        ['fork', 'session/fork', signal => session.fork({ switchToFork: true }, signal)],
        ['resumeSession', 'session/resume', signal => session.resumeSession('another-session', {}, signal)],
        ['loadSession', 'session/load', signal => session.loadSession('another-session', {}, signal)],
        ['closeSession', 'session/close', signal => session.closeSession(undefined, signal)],
        ['deleteSession', 'session/delete', signal => session.deleteSession('another-session', signal)],
        ['deleteCurrentSession', 'session/delete', signal => session.deleteSession('qoder-sess-1', signal)],
      ];
      for (const [name, , operation] of operations) {
        const controller = new AbortController();
        const pending = operation(controller.signal);
        controller.abort();
        await expect(pending, name).rejects.toThrow('qoder_acp_aborted');
      }
      await new Promise(resolve => setImmediate(resolve));
      await new Promise(resolve => setImmediate(resolve));
      expect(unhandled).toEqual([]);

      const rpcMethods = new Set(operations.map(([, method]) => method).filter(Boolean));
      expect(f.readLog().filter(e => rpcMethods.has(e.message?.method))).toEqual([]);
      expect(f.readLog().filter(e => e.type === 'spawn')).toHaveLength(1);
      expect(session.sessionId).toBe('qoder-sess-1');
      expect(session.getState().sessionId).toBe('qoder-sess-1');

      await session.setMode('yolo');
      expect(session.getState().currentModeId).toBe('yolo');
    } finally {
      process.off('unhandledRejection', onUnhandled);
      await session.close(false);
    }
  });

  it('rejects reads during resume and restores the complete settled state after abort', async () => {
    const f = createFixture({ QODER_TEST_SCENARIO: 'defer-resume' });
    const session = new QoderAcpSession({
      executable: f.bin,
      cwd: f.root,
      env: f.env,
      idleTimeoutMs: 60_000,
    });

    try {
      await session.open();
      const before = session.getState();
      const controller = new AbortController();
      const pending = session.resumeSession('deferred-target', {}, controller.signal);
      await waitFor(() => f.readLog().some(e => e.message?.method === 'session/resume'));
      await expect(session.open()).rejects.toThrow('qoder_acp_busy');
      await expect(session.listSessions()).rejects.toThrow('qoder_acp_busy');

      controller.abort();
      await expect(pending).rejects.toThrow('qoder_acp_aborted');
      expect(session.sessionId).toBe('qoder-sess-1');
      expect(session.getState()).toEqual(before);
      expect(session.isConnected()).toBe(false);

      f.releaseDeferred();
      const next = await session.runTurn({ content: 'after-aborted-resume' });
      expect(next).toMatchObject({ sessionId: 'qoder-sess-1', stopReason: 'end_turn' });
      expect(session.getState().sessionId).toBe(session.sessionId);
    } finally {
      await session.close(false);
    }
  });

  it('restores the settled snapshot even when a fork response publishes before abort wins', async () => {
    const f = createFixture();
    const controller = new AbortController();
    let abortOnFork = false;
    const session = new QoderAcpSession({
      executable: f.bin,
      cwd: f.root,
      env: f.env,
      idleTimeoutMs: 60_000,
      onStateChange: state => {
        if (abortOnFork && state.sessionId?.startsWith('qoder-fork-')) controller.abort();
      },
    });

    try {
      await session.open();
      const before = session.getState();
      abortOnFork = true;
      await expect(session.fork({ switchToFork: true }, controller.signal))
        .rejects.toThrow('qoder_acp_aborted');
      expect(session.sessionId).toBe('qoder-sess-1');
      expect(session.getState()).toEqual(before);
      expect(session.isConnected()).toBe(false);

      const next = await session.runTurn({ content: 'after-late-fork-abort' });
      expect(next).toMatchObject({ sessionId: 'qoder-sess-1', stopReason: 'end_turn' });
    } finally {
      await session.close(false);
    }
  });

  it('keeps committed mode, model, and effort observable when RPC success races abort', async () => {
    const cases: Array<{
      name: string;
      run: (session: QoderAcpSession, signal: AbortSignal) => Promise<unknown>;
      expectedState: Record<string, string>;
      expectedContent: string;
    }> = [
      {
        name: 'mode',
        run: (session, signal) => session.setMode('yolo', signal),
        expectedState: { currentModeId: 'yolo' },
        expectedContent: 'mode=yolo',
      },
      {
        name: 'model',
        run: (session, signal) => session.setModel('qoder-fast', signal),
        expectedState: { currentModelId: 'qoder-fast', currentReasoningEffort: 'low' },
        expectedContent: 'model=qoder-fast',
      },
      {
        name: 'effort',
        run: (session, signal) => session.setConfigOption('reasoning_effort', 'high', signal),
        expectedState: { currentReasoningEffort: 'high' },
        expectedContent: 'effort=high',
      },
    ];

    for (const testCase of cases) {
      const f = createFixture({ QODER_TEST_SCENARIO: 'abort-runtime-observer' });
      const controller = new AbortController();
      let armed = false;
      const session = new QoderAcpSession({
        executable: f.bin,
        cwd: f.root,
        env: f.env,
        idleTimeoutMs: 60_000,
        onStateChange: () => { if (armed) controller.abort(); },
      });
      try {
        await session.open();
        armed = true;
        await expect(testCase.run(session, controller.signal), testCase.name)
          .rejects.toThrow('qoder_acp_aborted');
        expect(session.getState()).toMatchObject(testCase.expectedState);
        expect(session.isConnected()).toBe(false);

        const next = await session.runTurn({ content: `after-${testCase.name}-abort` });
        expect(next.content).toContain(testCase.expectedContent);
        expect(session.getState()).toMatchObject(testCase.expectedState);
      } finally {
        await session.close(false);
      }
    }
  });

  it('does not retain the previous model effort when abort precedes the capability update', async () => {
    const f = createFixture({ QODER_TEST_SCENARIO: 'abort-model-result-observer' });
    const controller = new AbortController();
    let armed = false;
    const session = new QoderAcpSession({
      executable: f.bin,
      cwd: f.root,
      env: f.env,
      idleTimeoutMs: 60_000,
      onStateChange: state => {
        if (armed && state.currentModelId === 'qoder-fast') controller.abort();
      },
    });

    try {
      await session.open();
      armed = true;
      await expect(session.setModel('qoder-fast', controller.signal))
        .rejects.toThrow('qoder_acp_aborted');
      expect(session.getState().currentModelId).toBe('qoder-fast');
      expect(session.getState().currentReasoningEffort).toBeUndefined();
      expect(session.getState().availableReasoningEfforts).toEqual([]);

      f.releaseDeferred();
      const next = await session.runTurn({ content: 'after-model-capability-abort' });
      expect(next.content).toContain('model=qoder-fast|effort=low');
      expect(session.getState().currentReasoningEffort).toBe('low');
    } finally {
      await session.close(false);
    }
  });

  it('does not let an aborted list request time out into a later turn', async () => {
    const f = createFixture({ QODER_TEST_SCENARIO: 'defer-list' });
    const session = new QoderAcpSession({
      executable: f.bin,
      cwd: f.root,
      env: f.env,
      idleTimeoutMs: 60_000,
      requestTimeoutMs: 500,
    });
    let notifyInputStarted!: () => void;
    const inputStarted = new Promise<void>(resolve => { notifyInputStarted = resolve; });
    let releaseInput!: () => void;
    const inputGate = new Promise<void>(resolve => { releaseInput = resolve; });

    try {
      await session.open();
      const controller = new AbortController();
      const listed = session.listSessions({}, controller.signal);
      await waitFor(() => f.readLog().some(e => e.message?.method === 'session/list'));
      controller.abort();
      await expect(listed).rejects.toThrow('qoder_acp_aborted');
      expect(session.isConnected()).toBe(false);

      const turnOutcome = session.runTurn({
        content: 'ask-permission',
        onUserInput: async () => {
          notifyInputStarted();
          await inputGate;
          return { outcome: { outcome: 'selected', optionId: 'proceed_once' } };
        },
      }).then(
        result => ({ result, error: undefined as string | undefined }),
        error => ({ result: undefined, error: error instanceof Error ? error.message : String(error) }),
      );
      await inputStarted;
      await new Promise(resolve => setTimeout(resolve, 750));
      releaseInput();
      const outcome = await turnOutcome;
      expect(outcome.error).toBeUndefined();
      expect(outcome.result).toMatchObject({ sessionId: 'qoder-sess-1', stopReason: 'end_turn' });
      expect(f.readLog().filter(e => e.type === 'spawn')).toHaveLength(2);
    } finally {
      releaseInput();
      await session.close(false);
    }
  });

  it('retires the transport after closing the current session and resumes it on the next turn', async () => {
    const f = createFixture();
    const session = new QoderAcpSession({
      executable: f.bin,
      cwd: f.root,
      env: f.env,
      idleTimeoutMs: 60_000,
    });

    try {
      await session.open();
      await session.closeSession();
      expect(session.isConnected()).toBe(false);
      expect(session.sessionId).toBe('qoder-sess-1');

      const next = await session.runTurn({ content: 'after-current-close' });
      expect(next).toMatchObject({ sessionId: 'qoder-sess-1', stopReason: 'end_turn' });
      const entries = f.readLog();
      expect(entries.filter(e => e.type === 'spawn')).toHaveLength(2);
      expect(entries.some(e => e.message?.method === 'session/resume'
        && e.message.params.sessionId === 'qoder-sess-1')).toBe(true);
    } finally {
      await session.close(false);
    }
  });

  it('never resumes a current session whose started delete raced with abort', async () => {
    const f = createFixture({ QODER_TEST_SCENARIO: 'abort-delete-observer' });
    const controller = new AbortController();
    let abortOnUpdate = false;
    const session = new QoderAcpSession({
      executable: f.bin,
      cwd: f.root,
      env: f.env,
      idleTimeoutMs: 60_000,
      onStateChange: () => {
        if (abortOnUpdate) controller.abort();
      },
    });

    try {
      await session.open();
      abortOnUpdate = true;
      await expect(session.deleteSession('qoder-sess-1', controller.signal))
        .rejects.toThrow('qoder_acp_aborted');
      expect(session.sessionId).toBeUndefined();
      expect(session.getState().sessionId).toBeUndefined();
      expect(session.isConnected()).toBe(false);

      const next = await session.runTurn({ content: 'after-aborted-current-delete' });
      expect(next.stopReason).toBe('end_turn');
      const entries = f.readLog();
      expect(entries.filter(e => e.message?.method === 'session/new')).toHaveLength(2);
      expect(entries.filter(e => e.message?.method === 'session/resume')).toEqual([]);
    } finally {
      await session.close(false);
    }
  });

  it('clears a deleted current identity and creates a fresh session instead of resuming it', async () => {
    const f = createFixture();
    const session = new QoderAcpSession({
      executable: f.bin,
      cwd: f.root,
      env: f.env,
      idleTimeoutMs: 60_000,
    });

    try {
      await session.open();
      await session.deleteSession(session.sessionId!);
      expect(session.isConnected()).toBe(false);
      expect(session.sessionId).toBeUndefined();
      expect(session.getState().sessionId).toBeUndefined();

      const next = await session.runTurn({ content: 'after-current-delete' });
      expect(next.stopReason).toBe('end_turn');
      expect(session.sessionId).toBe(next.sessionId);
      const entries = f.readLog();
      expect(entries.filter(e => e.type === 'spawn')).toHaveLength(2);
      expect(entries.filter(e => e.message?.method === 'session/new')).toHaveLength(2);
      expect(entries.filter(e => e.message?.method === 'session/resume')).toEqual([]);
    } finally {
      await session.close(false);
    }
  });

  it('releases idle process automatically via BOTMUX_QODER_IDLE_RELEASE_MS and resumes transparently on next turn', async () => {
    const f = createFixture({ BOTMUX_QODER_IDLE_RELEASE_MS: '80' });
    const session = new QoderAcpSession({
      executable: f.bin,
      cwd: f.root,
      env: f.env,
    });

    try {
      const first = await session.runTurn({ content: 'turn-1' });
      expect(first.sessionId).toBe('qoder-sess-1');
      expect(session.isConnected()).toBe(true);

      await waitFor(() => !session.isConnected(), 3_000);

      const second = await session.runTurn({ content: 'turn-2' });
      expect(second.sessionId).toBe('qoder-sess-1');
      expect(second.content).toContain('echo:turn-2');

      const entries = f.readLog();
      expect(entries.filter(e => e.type === 'spawn')).toHaveLength(2);
      expect(entries.some(e => e.message?.method === 'session/resume' && e.message.params.sessionId === 'qoder-sess-1')).toBe(true);
    } finally {
      await session.close(true);
    }
  });

  it('rejects pending RPCs with stderr diagnostics on crash, enforces frame limit, and escalates hung cancel', async () => {
    const fCrash = createFixture({ QODER_TEST_SCENARIO: 'stderr-crash-on-init' });
    const crashSession = new QoderAcpSession({
      executable: fCrash.bin,
      cwd: fCrash.root,
      env: fCrash.env,
    });
    await expect(crashSession.open()).rejects.toThrow(/qoder_acp_process_exited.*auth token missing/);
    expect(crashSession.getStderrDiagnostics()).toContain('auth token missing');
    await crashSession.close(false);

    const fFrame = createFixture();
    const frameSession = new QoderAcpSession({
      executable: fFrame.bin,
      cwd: fFrame.root,
      env: fFrame.env,
      maxFrameBytes: 512,
    });
    await expect(frameSession.runTurn({ content: 'oversized-frame' })).rejects.toThrow(/qoder_acp_frame_limit/);
    await frameSession.close(false);

    const fHang = createFixture();
    const hangSession = new QoderAcpSession({
      executable: fHang.bin,
      cwd: fHang.root,
      env: fHang.env,
      cancelGraceTimeoutMs: 100,
    });
    const controller = new AbortController();
    let started = false;
    const p = hangSession.runTurn({
      content: 'hang-cancel',
      onUpdate: () => { started = true; },
    }, controller.signal);
    await waitFor(() => started);
    controller.abort();
    await expect(p).rejects.toThrow(/qoder_acp_aborted/);
    await hangSession.close(false);

    // RPC error surfaces as QoderAcpRpcError with code and method.
    const fErr = createFixture();
    const errSession = new QoderAcpSession({
      executable: fErr.bin,
      cwd: fErr.root,
      env: fErr.env,
    });
    try {
      await errSession.open();
      await expect(errSession.setModel('nonexistent-model')).rejects.toBeInstanceOf(QoderAcpRpcError);
    } finally {
      await errSession.close(true);
    }
  });

  it('auto-cancels reverse RPCs when the turn supplies no user-input handler (fail-closed)', async () => {
    const f = createFixture();
    const session = new QoderAcpSession({
      executable: f.bin,
      cwd: f.root,
      env: f.env,
      idleTimeoutMs: 60_000,
    });

    try {
      await session.open();
      const res = await session.runTurn({ content: 'ask-permission' });
      expect(res.stopReason).toBe('end_turn');
      expect(res.content).toBe('perm:{"outcome":{"outcome":"cancelled"}}');
    } finally {
      await session.close(true);
    }
  });

  it('rejects an assistant chunk beyond QODER_FINAL_MAX_BYTES with qoder_acp_content_limit', async () => {
    const f = createFixture();
    const session = new QoderAcpSession({
      executable: f.bin,
      cwd: f.root,
      env: f.env,
    });

    await expect(session.runTurn({ content: 'huge-content' })).rejects.toThrow(/qoder_acp_content_limit/);
    await session.close(false);
  });

  it('ignores non-JSON stdout noise, isolates agent_thought_chunk from content, and handles cancel before open', async () => {
    const f = createFixture({ QODER_TEST_SCENARIO: 'stdout-noise' });
    const updates: Array<Record<string, any>> = [];
    const session = new QoderAcpSession({
      executable: f.bin,
      cwd: f.root,
      env: f.env,
      idleTimeoutMs: 60_000,
    });

    try {
      expect(session.cancel()).toBe(false);
      const r1 = await session.runTurn({
        content: 'thought-and-text',
        onUpdate: u => updates.push(u),
      });
      expect(r1.content).toBe('visible answer');
      expect(r1.content).not.toContain('secret reasoning');
      expect(updates.some(u => u.sessionUpdate === 'agent_thought_chunk')).toBe(true);

      // Content must reset cleanly on the next turn.
      const r2 = await session.runTurn({ content: 'second-turn' });
      expect(r2.content).toContain('echo:second-turn');
      expect(r2.content).not.toContain('visible answer');
    } finally {
      await session.close(true);
    }
  });

  it('clears stale desiredEffort after setModel to no-effort model and reconnects cleanly after idle release', async () => {
    const f = createFixture();
    const effortEvents: Array<string | null> = [];
    const session = new QoderAcpSession({
      executable: f.bin,
      cwd: f.root,
      env: f.env,
      idleTimeoutMs: 80,
      onReasoningEffort: effort => effortEvents.push(effort),
    });

    try {
      await session.open();
      await session.setConfigOption('reasoning_effort', 'high');
      expect(session.getState().currentReasoningEffort).toBe('high');

      // Switch to qoder-lite which removes reasoning_effort from configOptions.
      await session.setModel('qoder-lite');
      await waitFor(() => session.getState().availableReasoningEfforts.length === 0);
      expect(session.getState().currentReasoningEffort).toBeUndefined();
      expect(effortEvents[effortEvents.length - 1]).toBeNull();

      // Wait for idle release, then run a turn — reconnect MUST NOT send stale reasoning_effort='high'.
      await waitFor(() => !session.isConnected(), 3_000);
      const res = await session.runTurn({ content: 'after-lite-idle' });
      expect(res.stopReason).toBe('end_turn');
      expect(res.content).toContain('model=qoder-lite|effort=');
    } finally {
      await session.close(true);
    }
  });

  it('uses session/load only on initial open and uses session/resume after idle release', async () => {
    const f = createFixture();
    const replayed: unknown[] = [];
    const session = new QoderAcpSession({
      executable: f.bin,
      cwd: f.root,
      env: f.env,
      nativeSessionId: 'existing-sess-1',
      loadHistory: true,
      idleTimeoutMs: 80,
      onReplayUpdate: u => replayed.push(u),
    });

    try {
      await session.open();
      expect(replayed).toHaveLength(1);

      await waitFor(() => !session.isConnected(), 3_000);
      const res = await session.runTurn({ content: 'after-load-idle' });
      expect(res.sessionId).toBe('existing-sess-1');
      // Reconnect must use session/resume, NOT replay history via session/load again.
      expect(replayed).toHaveLength(1);

      const methods = f.readLog().filter(e => e.type === 'in').map(e => e.message?.method);
      expect(methods.filter(m => m === 'session/load')).toHaveLength(1);
      expect(methods.filter(m => m === 'session/resume')).toHaveLength(1);
    } finally {
      await session.close(true);
    }
  });

  it('does not idle-release during a long permission wait and cleans up pending reverse-RPCs on child crash or abort', async () => {
    const fWait = createFixture();
    const waitSession = new QoderAcpSession({
      executable: fWait.bin,
      cwd: fWait.root,
      env: fWait.env,
      idleTimeoutMs: 60,
    });

    try {
      const transitions: boolean[] = [];
      const res = await waitSession.runTurn({
        content: 'ask-permission',
        onInteractionPending: w => transitions.push(w),
        onUserInput: async (_method, _params, signal) => {
          // Wait longer than idleTimeoutMs (60ms) while human is deciding.
          await new Promise(resolve => setTimeout(resolve, 160));
          expect(signal.aborted).toBe(false);
          return { outcome: { outcome: 'selected', optionId: 'proceed_once' } };
        },
      });
      expect(res.stopReason).toBe('end_turn');
      expect(transitions).toEqual([true, false]);
      expect(fWait.readLog().filter(e => e.type === 'spawn')).toHaveLength(1);
    } finally {
      await waitSession.close(true);
    }

    // Sudden child crash while reverse-RPC is waiting must abort inputSignal & reset interactionPending.
    const fCrash = createFixture();
    const crashSession = new QoderAcpSession({
      executable: fCrash.bin,
      cwd: fCrash.root,
      env: fCrash.env,
    });
    const crashTransitions: boolean[] = [];
    let inputAbortedOnCrash = false;
    await expect(crashSession.runTurn({
      content: 'crash-during-permission',
      onInteractionPending: w => crashTransitions.push(w),
      onUserInput: (_method, _params, signal) => new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => {
          inputAbortedOnCrash = true;
          reject(new Error('aborted'));
        }, { once: true });
      }),
    })).rejects.toThrow(/qoder_acp_process_exited.*child died during permission wait/);
    expect(inputAbortedOnCrash).toBe(true);
    expect(crashTransitions).toEqual([true, false]);
    await crashSession.close(false);

    // AbortSignal during reverse-RPC must unpark, transition interactionPending [true, false], and reject cleanly.
    const fAbort = createFixture();
    const abortSession = new QoderAcpSession({
      executable: fAbort.bin,
      cwd: fAbort.root,
      env: fAbort.env,
    });
    const abortTransitions: boolean[] = [];
    const controller = new AbortController();
    let inputAborted = false;
    try {
      await expect(abortSession.runTurn({
        content: 'ask-permission',
        onInteractionPending: w => abortTransitions.push(w),
        onUserInput: (_method, _params, signal) => new Promise((_resolve, reject) => {
          setTimeout(() => controller.abort(), 30);
          signal.addEventListener('abort', () => {
            inputAborted = true;
            reject(new Error('aborted'));
          }, { once: true });
        }),
      }, controller.signal)).rejects.toThrow(/qoder_acp_aborted/);
      expect(inputAborted).toBe(true);
      expect(abortTransitions).toEqual([true, false]);
    } finally {
      await abortSession.close(true);
    }
  });

  it('forwards additionalDirectories consistently across session/resume, session/load, and session/fork', async () => {
    const extraDirs = ['/tmp/qoder-extra-a', '/tmp/qoder-extra-b'];

    // 1. Initial open via session/resume
    const fResume = createFixture();
    const resumeSession = new QoderAcpSession({
      executable: fResume.bin,
      cwd: fResume.root,
      env: fResume.env,
      nativeSessionId: 'qoder-sess-resume-1',
      additionalDirectories: extraDirs,
      idleTimeoutMs: 60_000,
    });
    try {
      await resumeSession.open();
      const entries = fResume.readLog();
      const resumeMsg = entries.find(e => e.message?.method === 'session/resume')?.message;
      expect(resumeMsg?.params?.additionalDirectories).toEqual(extraDirs);

      // Explicit switch via loadSession & resumeSession inherit session additionalDirectories
      await resumeSession.loadSession('qoder-sess-load-2');
      await resumeSession.resumeSession('qoder-sess-resume-3', { additionalDirectories: ['/tmp/override-dir'] });
      // Explicit fork() inherits session additionalDirectories
      await resumeSession.fork({ sessionId: 'qoder-sess-resume-3' });

      const afterEntries = fResume.readLog();
      const loadMsg = afterEntries.find(e => e.message?.method === 'session/load')?.message;
      expect(loadMsg?.params?.additionalDirectories).toEqual(extraDirs);
      const secondResume = afterEntries.filter(e => e.message?.method === 'session/resume')[1]?.message;
      expect(secondResume?.params?.additionalDirectories).toEqual(['/tmp/override-dir']);
      const forkMsg = afterEntries.find(e => e.message?.method === 'session/fork')?.message;
      expect(forkMsg?.params?.additionalDirectories).toEqual(extraDirs);
    } finally {
      await resumeSession.close(true);
    }

    // 2. Initial open via session/fork
    const fFork = createFixture();
    const forkSession = new QoderAcpSession({
      executable: fFork.bin,
      cwd: fFork.root,
      env: { ...fFork.env, FAKE_ACP_SEED_SESSION: 'qoder-sess-src-1' },
      nativeSessionId: 'qoder-sess-src-1',
      forkSession: true,
      additionalDirectories: extraDirs,
      idleTimeoutMs: 60_000,
    });
    try {
      const forkedState = await forkSession.open();
      expect(forkedState.sessionId).toBe('qoder-fork-1');
      const forkEntries = fFork.readLog();
      const initialForkMsg = forkEntries.find(e => e.message?.method === 'session/fork')?.message;
      expect(initialForkMsg?.params?.additionalDirectories).toEqual(extraDirs);
    } finally {
      await forkSession.close(true);
    }
  });
});

describe('Qoder ACP live session/update notification normalizers', () => {
  it('normalizes available_commands_update with deduplication, sanitization, and bounds cap', () => {
    expect(normalizeQoderAcpAvailableCommands(null)).toBeUndefined();
    expect(normalizeQoderAcpAvailableCommands({})).toBeUndefined();
    expect(normalizeQoderAcpAvailableCommands([])).toEqual([]);

    const normalized = normalizeQoderAcpAvailableCommands([
      null,
      42,
      { name: '   ', description: 'blank' },
      { name: 'compact', description: 'Compact\n\x00context', input: { hint: 'focus\tnotes' } },
      { name: 'compact', description: 'Duplicate must be dropped' },
      { name: 'rename', description: 'A'.repeat(700), input: { hint: 'H'.repeat(400) } },
      { name: 'debug' },
    ]);
    expect(normalized).toEqual([
      { name: 'compact', description: 'Compact context', inputHint: 'focus notes' },
      { name: 'rename', description: 'A'.repeat(512), inputHint: 'H'.repeat(256) },
      { name: 'debug' },
    ]);

    const huge = Array.from({ length: 400 }, (_, i) => ({ name: `cmd-${i}`, description: `desc-${i}` }));
    const capped = normalizeQoderAcpAvailableCommands(huge);
    expect(capped).toHaveLength(256);
    expect(capped![0]?.name).toBe('cmd-0');
    expect(capped![255]?.name).toBe('cmd-255');

    // ACP v1 AvailableCommand.name is the command identifier (plain string, no
    // maxLength): it must be preserved verbatim and deduped on the protocol name.
    // Two distinct 129-char names must not collapse after 128-char truncation.
    const longA = 'x'.repeat(128) + 'A';
    const longB = 'x'.repeat(128) + 'B';
    const identifierFidelity = normalizeQoderAcpAvailableCommands([
      { name: longA, description: 'first' },
      { name: longB, description: 'second' },
      { name: 'bad\x00name', description: 'control-char identifier rejected' },
      { name: 'y'.repeat(257), description: 'over-long identifier rejected' },
      { name: '   ', description: 'blank identifier rejected' },
    ]);
    expect(identifierFidelity?.map(cmd => cmd.name)).toEqual([longA, longB]);
    expect(identifierFidelity?.[0]).toEqual({ name: longA, description: 'first' });
  });

  it('normalizes session_info_update with control-char stripping and length bounds', () => {
    expect(normalizeQoderAcpSessionInfoUpdate(null)).toBeUndefined();
    expect(normalizeQoderAcpSessionInfoUpdate({})).toBeUndefined();
    expect(normalizeQoderAcpSessionInfoUpdate({ title: '  \x00\x1b  ', updatedAt: 123 })).toBeUndefined();

    expect(normalizeQoderAcpSessionInfoUpdate({
      title: '  Investigate\r\n\x07crash  ',
      updatedAt: '2026-12-07T09:15:00.000Z',
    })).toEqual({
      title: 'Investigate crash',
      updatedAt: '2026-12-07T09:15:00.000Z',
    });

    const bounded = normalizeQoderAcpSessionInfoUpdate({
      title: 'T'.repeat(700),
      updatedAt: 'U'.repeat(250),
    });
    expect(bounded?.title).toHaveLength(512);
    expect(bounded?.updatedAt).toHaveLength(128);

    // ACP v1 SessionInfoUpdate: title/updatedAt are `string | null` and
    // "Set to null to clear." Explicit null is a clear marker, distinct from an
    // absent field (partial update keeps the previous value at merge time).
    expect(normalizeQoderAcpSessionInfoUpdate({ title: null })).toEqual({ title: null });
    expect(normalizeQoderAcpSessionInfoUpdate({ updatedAt: null })).toEqual({ updatedAt: null });
    expect(normalizeQoderAcpSessionInfoUpdate({
      title: null,
      updatedAt: '2026-12-07T09:30:00.000Z',
    })).toEqual({ title: null, updatedAt: '2026-12-07T09:30:00.000Z' });
    // Non-string/non-null values and blank/control-only strings are malformed,
    // not clears: the patch carries no usable field.
    expect(normalizeQoderAcpSessionInfoUpdate({ title: 123 })).toBeUndefined();
    expect(normalizeQoderAcpSessionInfoUpdate({ updatedAt: false })).toBeUndefined();
    expect(normalizeQoderAcpSessionInfoUpdate({ title: '   \x00\x1b   ' })).toBeUndefined();
  });

  it('normalizes usage_update across ACP v1, Qoder ratio/credits, and BYOK token shapes while rejecting malformed/NaN/negative/out-of-range inputs', () => {
    // ACP v1 used/size + cost
    expect(normalizeQoderAcpUsageUpdate({
      used: 50_000,
      size: 200_000,
      cost: { amount: 0.032, currency: 'USD' },
    })).toEqual({
      used: 50_000,
      size: 200_000,
      percentUsed: 25,
      costAmount: 0.032,
      costCurrency: 'USD',
    });

    // Zero used is valid; used > size clamps percentUsed at 100
    expect(normalizeQoderAcpUsageUpdate({ used: 0, size: 128_000 })).toEqual({
      used: 0,
      size: 128_000,
      percentUsed: 0,
    });
    expect(normalizeQoderAcpUsageUpdate({ used: 220_000, size: 200_000 })).toEqual({
      used: 220_000,
      size: 200_000,
      percentUsed: 100,
    });

    // ACP v1 UsageUpdate.used/size are required uint64 integers (minimum 0):
    // size=0 is a legal zero window and no ratio is derived; decimals violate
    // the schema and the whole standard pair is rejected.
    expect(normalizeQoderAcpUsageUpdate({ used: 0, size: 0 })).toEqual({ used: 0, size: 0 });
    expect(normalizeQoderAcpUsageUpdate({ used: 100, size: 0 })).toEqual({ used: 100, size: 0 });
    expect(normalizeQoderAcpUsageUpdate({ used: 1.5, size: 10 })).toBeUndefined();
    expect(normalizeQoderAcpUsageUpdate({ used: 10, size: 1.5 })).toBeUndefined();
    // ACP requires used+size as a pair. Reject only the malformed standard pair,
    // while preserving independently valid Qoder extension fields.
    expect(normalizeQoderAcpUsageUpdate({ used: 75 })).toBeUndefined();
    expect(normalizeQoderAcpUsageUpdate({ size: 100 })).toBeUndefined();
    expect(normalizeQoderAcpUsageUpdate({ used: 75, contextUsageRatio: 0.5 })).toEqual({ percentUsed: 50 });

    // Explicit percentUsed & contextUsageRatio
    expect(normalizeQoderAcpUsageUpdate({ percentUsed: 63.456 })).toEqual({ percentUsed: 63.46 });
    expect(normalizeQoderAcpUsageUpdate({ contextUsageRatio: 0.14, credits: 2.5 })).toEqual({
      percentUsed: 14,
      credits: 2.5,
    });

    // Nested _meta.quota + snake_case token_count (matches qodercli 1.1.104 quota structure)
    expect(normalizeQoderAcpUsageUpdate({
      _meta: {
        context_usage_ratio: 0.35,
        quota: {
          total_credits: 1.25,
          token_count: {
            input_tokens: 1500,
            output_tokens: 450,
            cache_read_input_tokens: 900,
            cache_creation_input_tokens: 200,
          },
        },
      },
    })).toEqual({
      percentUsed: 35,
      credits: 1.25,
      inputTokens: 1500,
      outputTokens: 450,
      cacheReadTokens: 900,
      cacheWriteTokens: 200,
    });

    // Strict rejection of malformed / NaN / Infinity / negative / out-of-range payloads
    expect(normalizeQoderAcpUsageUpdate(null)).toBeUndefined();
    expect(normalizeQoderAcpUsageUpdate({})).toBeUndefined();
    expect(normalizeQoderAcpUsageUpdate({ used: Number.NaN, size: 1000 })).toBeUndefined();
    expect(normalizeQoderAcpUsageUpdate({ used: 100, size: Number.POSITIVE_INFINITY })).toBeUndefined();
    expect(normalizeQoderAcpUsageUpdate({ used: -1, size: 1000 })).toBeUndefined();
    expect(normalizeQoderAcpUsageUpdate({ used: 100, size: -1000 })).toBeUndefined();
    expect(normalizeQoderAcpUsageUpdate({ percentUsed: -0.1 })).toBeUndefined();
    expect(normalizeQoderAcpUsageUpdate({ percentUsed: 100.1 })).toBeUndefined();
    expect(normalizeQoderAcpUsageUpdate({ percentUsed: Number.NaN })).toBeUndefined();
    expect(normalizeQoderAcpUsageUpdate({ contextUsageRatio: -0.01 })).toBeUndefined();
    expect(normalizeQoderAcpUsageUpdate({ contextUsageRatio: 1.01 })).toBeUndefined();
    expect(normalizeQoderAcpUsageUpdate({ cost: { amount: -1, currency: 'USD' } })).toBeUndefined();
    expect(normalizeQoderAcpUsageUpdate({ cost: { amount: Number.NaN, currency: 'USD' } })).toBeUndefined();
    // Cost.amount and Cost.currency are both required; omit only the incomplete cost.
    expect(normalizeQoderAcpUsageUpdate({ used: 1, size: 2, cost: { amount: 0.5 } })).toEqual({
      used: 1,
      size: 2,
      percentUsed: 50,
    });
    expect(normalizeQoderAcpUsageUpdate({ cost: { amount: 0.5, currency: '  \x00 ' } })).toBeUndefined();
    expect(normalizeQoderAcpUsageUpdate({ credits: -0.5 })).toBeUndefined();
    expect(normalizeQoderAcpUsageUpdate({ inputTokens: -1, outputTokens: 1.5, cacheReadTokens: Number.NaN })).toBeUndefined();
  });
});

describe('QoderAcpSession live session/update notifications', () => {
  it('consumes early available_commands_update, isolates callback errors, returns immutable snapshots, and ignores foreign sessions', async () => {
    const f = createFixture({ QODER_TEST_SCENARIO: 'live-notifications-early' });
    const commandSnapshots: QoderAcpAvailableCommand[][] = [];
    const session = new QoderAcpSession({
      executable: f.bin,
      cwd: f.root,
      env: f.env,
      onAvailableCommands: cmds => {
        commandSnapshots.push(cmds);
        // Mutating callback input + throwing must NOT corrupt internal state or break open().
        cmds.push({ name: 'mutated-in-callback' });
        if (cmds[0]) cmds[0].name = 'hijacked';
        throw new Error('observer callback failure');
      },
    });

    try {
      await session.open();
      expect(commandSnapshots).toHaveLength(1);
      const cmds = session.availableCommands();
      expect(cmds).toEqual([
        { name: 'compact', description: 'Compact conversation history', inputHint: 'optional focus' },
        { name: 'rename', description: 'Rename session', inputHint: 'new title' },
      ]);
      // Mutating getter output must not affect internal state.
      cmds.push({ name: 'mutated-from-getter' });
      cmds[0]!.name = 'corrupted';
      expect(session.availableCommands()).toEqual([
        { name: 'compact', description: 'Compact conversation history', inputHint: 'optional focus' },
        { name: 'rename', description: 'Rename session', inputHint: 'new title' },
      ]);
    } finally {
      await session.close(true);
    }
  });

  it('caps huge available_commands_update payloads, merges partial session_info_update, parses usage_update, ignores foreign/malformed payloads, and isolates callback failures', async () => {
    const f = createFixture({ QODER_TEST_SCENARIO: 'live-notifications-post-open' });
    const infoUpdates: QoderAcpSessionInfo[] = [];
    const usageUpdates: QoderAcpUsageUpdate[] = [];
    const commandUpdates: QoderAcpAvailableCommand[][] = [];

    const session = new QoderAcpSession({
      executable: f.bin,
      cwd: f.root,
      env: f.env,
      onAvailableCommands: cmds => commandUpdates.push(cmds),
      onSessionInfo: info => {
        infoUpdates.push({ ...info });
        info.title = 'mutated-in-callback';
        throw new Error('sessionInfo callback error');
      },
      onUsageUpdate: usage => {
        usageUpdates.push({ ...usage });
        usage.percentUsed = 99;
        throw new Error('usage callback error');
      },
    });

    try {
      await session.open();
      await waitFor(() => session.availableCommands().length === 256);
      expect(session.availableCommands()[0]).toEqual({
        name: 'compact',
        description: 'Command #0',
        inputHint: 'instructions',
      });
      // Foreign idle session_info_update emitted right after session/new must be ignored.
      expect(session.sessionInfo()).toBeUndefined();

      const turn1 = await session.runTurn({ content: 'live-session-info-and-usage' });
      expect(turn1.stopReason).toBe('end_turn');
      expect(turn1.content).toBe('live-ok');

      // Partial update (updatedAt only) preserves title; the explicit title:null
      // frame clears it (ACP "Set to null to clear"); malformed/foreign ignored.
      expect(infoUpdates).toEqual([
        { title: 'Live Session Title' },
        { title: 'Live Session Title', updatedAt: '2026-12-07T09:30:00.000Z' },
        { title: null, updatedAt: '2026-12-07T09:30:00.000Z' },
      ]);
      const info = session.sessionInfo();
      expect(info).toEqual({
        title: null,
        updatedAt: '2026-12-07T09:30:00.000Z',
      });
      expect(turn1.sessionInfo).toEqual(info);
      // Getter returns an immutable copy; mutating it cannot restore/clear state.
      info!.title = 'mutated';
      expect(session.sessionInfo()?.title).toBeNull();

      // Valid ACP v1 usage_update accepted; malformed & foreign usage_update ignored without clobbering.
      expect(usageUpdates).toEqual([
        { used: 25_000, size: 200_000, percentUsed: 12.5, costAmount: 0.045, costCurrency: 'USD' },
      ]);
      const usage = session.latestUsage();
      expect(usage).toEqual({
        used: 25_000,
        size: 200_000,
        percentUsed: 12.5,
        costAmount: 0.045,
        costCurrency: 'USD',
      });
      expect(turn1.latestUsage).toEqual(usage);
      usage!.percentUsed = 1;
      expect(session.latestUsage()?.percentUsed).toBe(12.5);

      // Foreign available_commands_update during turn must NOT replace our command list.
      expect(commandUpdates).toHaveLength(1);
      expect(session.availableCommands()).toHaveLength(256);

      // Turn 2: explicit contextUsageRatio + credits + BYOK token counts.
      const turn2 = await session.runTurn({ content: 'live-usage-byok-and-credits' });
      expect(turn2.stopReason).toBe('end_turn');
      expect(session.latestUsage()).toEqual({
        percentUsed: 42.5,
        credits: 1.75,
        inputTokens: 1200,
        outputTokens: 340,
        cacheReadTokens: 800,
        cacheWriteTokens: 120,
      });
      expect(turn2.latestUsage).toEqual(session.latestUsage());
    } finally {
      await session.close(true);
    }
  });

  it('resets transient notification snapshots across idle reconnect, fork(switchToFork), resumeSession, and rolls back on failed resume', async () => {
    const f = createFixture({ QODER_TEST_SCENARIO: 'fail-resume-target' });
    const session = new QoderAcpSession({
      executable: f.bin,
      cwd: f.root,
      env: f.env,
      idleTimeoutMs: 80,
    });

    try {
      await session.runTurn({ content: 'live-session-info-and-usage' });
      expect(session.sessionInfo()).toEqual({
        title: null,
        updatedAt: '2026-12-07T09:30:00.000Z',
      });
      expect(session.latestUsage()?.percentUsed).toBe(12.5);

      // Failed resumeSession must roll back and preserve prior snapshots (the
      // post-turn state includes the explicit null title clear)!
      await expect(session.resumeSession('bad-resume-target')).rejects.toThrow(QoderAcpRpcError);
      expect(session.sessionInfo()).toEqual({
        title: null,
        updatedAt: '2026-12-07T09:30:00.000Z',
      });
      expect(session.latestUsage()?.percentUsed).toBe(12.5);

      // Fork with switchToFork=false preserves current session's snapshots
      // (the shared turn sequence ended with an explicit title:null clear).
      const forkedReadonly = await session.fork({ switchToFork: false });
      expect(forkedReadonly.sessionId).toMatch(/^qoder-fork-/);
      expect(session.sessionInfo()).toEqual({
        title: null,
        updatedAt: '2026-12-07T09:30:00.000Z',
      });
      expect(session.latestUsage()?.percentUsed).toBe(12.5);

      // Fork with switchToFork=true resets transient snapshots so prior session data never leaks.
      await session.fork({ switchToFork: true });
      expect(session.sessionInfo()).toBeUndefined();
      expect(session.latestUsage()).toBeUndefined();
      expect(session.availableCommands()).toEqual([]);

      // Populate again on forked session (sequence ends with the null clear),
      // then verify idle-release reconnect resets snapshots cleanly.
      await session.runTurn({ content: 'live-session-info-and-usage' });
      expect(session.sessionInfo()).toEqual({
        title: null,
        updatedAt: '2026-12-07T09:30:00.000Z',
      });
      expect(session.latestUsage()?.percentUsed).toBe(12.5);

      await waitFor(() => !session.isConnected(), 3_000);
      // Reconnect via open() (session/resume) without emitting new notifications -> must start clean!
      await session.open();
      expect(session.sessionInfo()).toBeUndefined();
      expect(session.latestUsage()).toBeUndefined();
      expect(session.availableCommands()).toEqual([]);
    } finally {
      await session.close(true);
    }
  });

  it('keeps failed resume target metadata out of callbacks, getters, and the idle-detach cache fallback (R2 P2-1)', async () => {
    const f = createFixture({ QODER_TEST_SCENARIO: 'r3-switch-boundary' });
    const infoCalls: QoderAcpSessionInfo[] = [];
    const usageCalls: QoderAcpUsageUpdate[] = [];
    const commandCalls: QoderAcpAvailableCommand[][] = [];
    const session = new QoderAcpSession({
      executable: f.bin,
      cwd: f.root,
      env: f.env,
      idleTimeoutMs: 80,
      onSessionInfo: info => infoCalls.push({ ...info }),
      onUsageUpdate: usage => usageCalls.push({ ...usage }),
      onAvailableCommands: cmds => commandCalls.push(cmds.map(cmd => ({ ...cmd }))),
    });
    const oldInfo = { title: 'title-old', updatedAt: '2026-12-07T09:00:00.000Z' };
    try {
      await session.open();
      const seed = await session.runTurn({ content: 'r3-seed' });
      expect(seed.stopReason).toBe('end_turn');
      expect(session.sessionInfo()).toEqual(oldInfo);
      expect(session.latestUsage()?.percentUsed).toBe(10);
      expect(session.availableCommands().map(cmd => cmd.name)).toEqual(['cmd-old']);
      infoCalls.length = 0;
      usageCalls.length = 0;
      commandCalls.length = 0;

      await expect(session.resumeSession('target-bad')).rejects.toThrow(QoderAcpRpcError);

      // Immediately after failure the getters delegate to the rolled-back connection.
      expect(session.sessionInfo()).toEqual(oldInfo);
      expect(session.latestUsage()?.percentUsed).toBe(10);
      expect(session.availableCommands().map(cmd => cmd.name)).toEqual(['cmd-old']);
      // Observers must never have seen the failed target's data (commit boundary).
      expect(infoCalls).toEqual([]);
      expect(usageCalls).toEqual([]);
      expect(commandCalls).toEqual([]);

      // Idle release detaches the connection; getters then fall back to the
      // Session cache, which must still hold the old session's snapshots.
      await waitFor(() => !session.isConnected(), 3_000);
      expect(session.sessionInfo()).toEqual(oldInfo);
      expect(session.latestUsage()?.percentUsed).toBe(10);
      expect(session.availableCommands().map(cmd => cmd.name)).toEqual(['cmd-old']);
      // After close settlement the re-synced cache is still the old session.
      await new Promise(resolve => setTimeout(resolve, 150));
      expect(session.sessionInfo()?.title).toBe('title-old');
      expect(session.latestUsage()?.percentUsed).toBe(10);
      expect(session.availableCommands().map(cmd => cmd.name)).toEqual(['cmd-old']);
    } finally {
      await session.close(true);
    }
  }, 30_000);

  it('commits identity before publishing one wire-ordered resume snapshot', async () => {
    const f = createFixture({ QODER_TEST_SCENARIO: 'r3-resume-early' });
    const infoCalls: QoderAcpSessionInfo[] = [];
    const events: string[] = [];
    const session = new QoderAcpSession({
      executable: f.bin,
      cwd: f.root,
      env: f.env,
      onSession: () => events.push(`session:${session.sessionId}`),
      onStateChange: () => events.push(`state:${session.sessionId}`),
      onAvailableCommands: () => events.push(`commands:${session.sessionId}`),
      onSessionInfo: info => {
        infoCalls.push({ ...info });
        events.push(`info:${session.sessionId}`);
      },
      onUsageUpdate: () => events.push(`usage:${session.sessionId}`),
    });
    try {
      await session.open();
      await session.runTurn({ content: 'r3-seed' });
      infoCalls.length = 0;
      events.length = 0;

      const state = await session.resumeSession('target-good');
      expect(state.sessionId).toBe('target-good');
      // Earlier buffered yolo/high notifications must not overwrite the later
      // RPC result envelope (default/medium + its available capabilities).
      expect(state.currentModeId).toBe('default');
      expect(state.currentReasoningEffort).toBe('medium');
      expect(state.availableModes.some(mode => mode.id === state.currentModeId)).toBe(true);
      expect(session.sessionInfo()).toEqual({
        title: 'title-resume',
        updatedAt: '2026-12-07T10:10:00.000Z',
      });
      expect(session.latestUsage()).toMatchObject({ percentUsed: 77 });
      expect(session.availableCommands().map(cmd => cmd.name)).toEqual(['cmd-resume']);
      expect(infoCalls).toEqual([{
        title: 'title-resume',
        updatedAt: '2026-12-07T10:10:00.000Z',
      }]);
      expect(events).toEqual([
        'session:target-good',
        'state:target-good',
        'commands:target-good',
        'info:target-good',
        'usage:target-good',
      ]);
    } finally {
      await session.close(true);
    }
  }, 30_000);

  it('commits identity before publishing one wire-ordered hot-fork snapshot and isolates read-only fork', async () => {
    const f = createFixture({ QODER_TEST_SCENARIO: 'r3-fork-early' });
    const infoCalls: QoderAcpSessionInfo[] = [];
    const events: string[] = [];
    const session = new QoderAcpSession({
      executable: f.bin,
      cwd: f.root,
      env: f.env,
      onSession: () => events.push(`session:${session.sessionId}`),
      onStateChange: () => events.push(`state:${session.sessionId}`),
      onAvailableCommands: () => events.push(`commands:${session.sessionId}`),
      onSessionInfo: info => {
        infoCalls.push({ ...info });
        events.push(`info:${session.sessionId}`);
      },
      onUsageUpdate: () => events.push(`usage:${session.sessionId}`),
    });
    try {
      await session.open();
      await session.runTurn({ content: 'r3-seed' });
      expect(session.sessionInfo()?.title).toBe('title-old');

      // switchToFork=false: the sibling fork's pre-response frames are foreign
      // to the source connection and must not replace the source snapshots.
      const readonlyFork = await session.fork({ switchToFork: false });
      expect(readonlyFork.sessionId).toMatch(/^qoder-fork-/);
      expect(session.sessionInfo()?.title).toBe('title-old');
      expect(session.latestUsage()?.percentUsed).toBe(10);
      expect(session.availableCommands().map(cmd => cmd.name)).toEqual(['cmd-old']);

      infoCalls.length = 0;
      events.length = 0;
      const switched = await session.fork({ switchToFork: true });
      expect(switched.sessionId).toMatch(/^qoder-fork-/);
      expect(switched.state.currentModeId).toBe('default');
      expect(switched.state.currentReasoningEffort).toBe('medium');
      expect(switched.state.availableModes.some(mode => mode.id === switched.state.currentModeId)).toBe(true);
      expect(session.sessionInfo()).toEqual({
        title: 'title-fork',
        updatedAt: '2026-12-07T10:05:00.000Z',
      });
      expect(session.latestUsage()).toMatchObject({ percentUsed: 90 });
      expect(session.availableCommands().map(cmd => cmd.name)).toEqual(['cmd-fork']);
      expect(infoCalls).toEqual([{
        title: 'title-fork',
        updatedAt: '2026-12-07T10:05:00.000Z',
      }]);
      expect(events).toEqual([
        `session:${switched.sessionId}`,
        `state:${switched.sessionId}`,
        `commands:${switched.sessionId}`,
        `info:${switched.sessionId}`,
        `usage:${switched.sessionId}`,
      ]);
    } finally {
      await session.close(true);
    }
  }, 30_000);

  it('fails closed and clears buffered switch metadata at the queue bound', async () => {
    const f = createFixture({ QODER_TEST_SCENARIO: 'r3-switch-overflow' });
    const infoCalls: QoderAcpSessionInfo[] = [];
    const session = new QoderAcpSession({
      executable: f.bin,
      cwd: f.root,
      env: f.env,
      onSessionInfo: info => infoCalls.push({ ...info }),
    });
    try {
      await session.open();
      await session.runTurn({ content: 'r3-seed' });
      infoCalls.length = 0;
      await expect(session.resumeSession('target-overflow')).rejects.toThrow('qoder_acp_switch_update_limit');
      expect(infoCalls).toEqual([]);
      expect(session.sessionId).toBe('qoder-sess-1');
      expect(session.getState().sessionId).toBe('qoder-sess-1');
      expect(session.sessionInfo()?.title).toBe('title-old');
      expect(session.latestUsage()?.percentUsed).toBe(10);
      expect(session.availableCommands().map(cmd => cmd.name)).toEqual(['cmd-old']);
      expect(session.isConnected()).toBe(false);
    } finally {
      await session.close(true);
    }
  }, 30_000);

  it('rolls back identity, observed state, and all metadata when abort wins after a committed resume result', async () => {
    const f = createFixture({ QODER_TEST_SCENARIO: 'r3-resume-early' });
    const controller = new AbortController();
    const sessionEvents: string[] = [];
    const rollbackEvents: string[] = [];
    const mirror: {
      sessionId?: string;
      state?: QoderAcpObservedState;
      commands: QoderAcpAvailableCommand[];
      info?: QoderAcpSessionInfo;
      usage?: QoderAcpUsageUpdate;
    } = { commands: [] };
    const session = new QoderAcpSession({
      executable: f.bin,
      cwd: f.root,
      env: f.env,
      onSession: sessionId => {
        sessionEvents.push(sessionId);
        mirror.sessionId = sessionId;
        rollbackEvents.push(`session:${session.sessionId}`);
      },
      onStateChange: state => {
        mirror.state = structuredClone(state);
        rollbackEvents.push(`state:${session.sessionId}`);
        if (state.sessionId === 'target-good' && state.currentModeId === 'default') controller.abort();
      },
      onAvailableCommands: commands => {
        mirror.commands = structuredClone(commands);
        rollbackEvents.push(`commands:${session.sessionId}`);
      },
      onSessionInfo: info => {
        mirror.info = structuredClone(info);
        rollbackEvents.push(`info:${session.sessionId}`);
      },
      onUsageUpdate: usage => {
        mirror.usage = structuredClone(usage);
        rollbackEvents.push(`usage:${session.sessionId}`);
      },
    });
    try {
      await session.open();
      await session.runTurn({ content: 'r3-seed' });
      const before = session.getState();
      sessionEvents.length = 0;

      await expect(session.resumeSession('target-good', {}, controller.signal)).rejects.toThrow('qoder_acp_aborted');
      expect(session.sessionId).toBe('qoder-sess-1');
      expect(session.getState()).toEqual(before);
      expect(session.sessionInfo()?.title).toBe('title-old');
      expect(session.latestUsage()?.percentUsed).toBe(10);
      expect(session.availableCommands().map(cmd => cmd.name)).toEqual(['cmd-old']);
      expect(sessionEvents).toEqual(['target-good', 'qoder-sess-1']);
      expect(mirror).toEqual({
        sessionId: 'qoder-sess-1',
        state: before,
        commands: [{ name: 'cmd-old', description: 'old command' }],
        info: { title: 'title-old', updatedAt: '2026-12-07T09:00:00.000Z' },
        usage: { percentUsed: 10 },
      });
      expect(rollbackEvents.slice(-5)).toEqual([
        'session:qoder-sess-1',
        'state:qoder-sess-1',
        'commands:qoder-sess-1',
        'info:qoder-sess-1',
        'usage:qoder-sess-1',
      ]);
      expect(session.isConnected()).toBe(false);
    } finally {
      await session.close(true);
    }
  }, 30_000);

  it('replays every committed hot-load metadata type exactly once after identity commit', async () => {
    const f = createFixture({ QODER_TEST_SCENARIO: 'r3-load-early' });
    const replay: string[] = [];
    const replayIdentities: Array<string | undefined> = [];
    const session = new QoderAcpSession({
      executable: f.bin,
      cwd: f.root,
      env: f.env,
    });
    try {
      await session.open();
      await session.runTurn({ content: 'r3-seed' });
      const state = await session.loadSession('target-good', {
        onReplayUpdate: update => {
          replay.push(String(update.sessionUpdate));
          replayIdentities.push(session.sessionId);
        },
      });
      const expectedMetadata = [
        'config_option_update',
        'current_mode_update',
        'available_commands_update',
        'session_info_update',
        'usage_update',
      ];
      // Content replay was already live; each buffered metadata frame then
      // arrives once, in wire order, after the outer identity has committed.
      expect(replay).toEqual(['agent_message_chunk', ...expectedMetadata]);
      expect(replayIdentities).toEqual(['qoder-sess-1', ...expectedMetadata.map(() => 'target-good')]);
      expect(state.currentModeId).toBe('default');
      expect(state.currentReasoningEffort).toBe('medium');
      expect(state.availableModes.some(mode => mode.id === state.currentModeId)).toBe(true);
      expect(session.sessionInfo()).toEqual({ title: 'title-load', updatedAt: '2026-12-07T11:00:00.000Z' });
      expect(session.latestUsage()).toMatchObject({ percentUsed: 66 });
      expect(session.availableCommands().map(cmd => cmd.name)).toEqual(['cmd-load']);
    } finally {
      await session.close(true);
    }
  }, 30_000);

  it('keeps result-following notifications live when a whole switch arrives in one stdout batch', async () => {
    for (const method of ['resume', 'load', 'fork'] as const) {
      const f = createFixture({ QODER_TEST_SCENARIO: `r4-coalesced-${method}` });
      const replay: string[] = [];
      const session = new QoderAcpSession({ executable: f.bin, cwd: f.root, env: f.env });
      try {
        await session.open();
        let state: QoderAcpObservedState;
        if (method === 'resume') {
          state = await session.resumeSession('target-good');
        } else if (method === 'load') {
          state = await session.loadSession('target-good', {
            onReplayUpdate: update => replay.push(String(update.sessionUpdate)),
          });
        } else {
          state = (await session.fork({ switchToFork: true })).state;
        }
        await waitFor(() => session.getState().currentModeId === 'yolo'
          && session.getState().currentReasoningEffort === 'high'
          && session.sessionInfo()?.title === 'title-coalesced-post'
          && session.latestUsage()?.percentUsed === 99
          && session.availableCommands().some(cmd => cmd.name === 'cmd-coalesced-post'));
        state = session.getState();
        expect(state.currentModeId).toBe('yolo');
        expect(state.currentReasoningEffort).toBe('high');
        expect(state.availableModes.some(mode => mode.id === state.currentModeId)).toBe(true);
        expect(session.sessionInfo()?.title).toBe('title-coalesced-post');
        expect(session.latestUsage()?.percentUsed).toBe(99);
        expect(session.availableCommands().map(cmd => cmd.name)).toEqual(['cmd-coalesced-post']);
        if (method === 'load') {
          // Only pre-result metadata is replay history. Post-result frames in
          // the same chunk must be live updates and never enter this list.
          expect(replay).toEqual([
            'agent_message_chunk',
            'current_mode_update',
            'config_option_update',
            'available_commands_update',
            'session_info_update',
            'usage_update',
          ]);
        }
      } finally {
        await session.close(true);
      }
    }
  }, 30_000);

  it('preserves an independent clearDesiredConfig across pre-commit and post-commit aborts', async () => {
    for (const afterCommit of [false, true]) {
      const f = createFixture({ QODER_TEST_SCENARIO: 'r4-defer-target-resume' });
      const controller = new AbortController();
      let armed = false;
      const session = new QoderAcpSession({
        executable: f.bin,
        cwd: f.root,
        env: f.env,
        effort: 'high',
        onStateChange: state => {
          if (armed && afterCommit && state.sessionId === 'target-good') controller.abort();
        },
      });
      const effortWrites = () => f.readLog().filter(entry =>
        entry.type === 'in' && entry.message?.method === 'session/set_config_option').length;
      try {
        await session.open();
        const initialWrites = effortWrites();
        armed = true;
        const pending = session.resumeSession('target-good', {}, controller.signal).then(
          () => ({ error: '' }),
          error => ({ error: error instanceof Error ? error.message : String(error) }),
        );
        await waitFor(() => f.readLog().some(entry =>
          entry.type === 'in'
          && entry.message?.method === 'session/resume'
          && entry.message?.params?.sessionId === 'target-good'));
        session.clearDesiredConfig();
        expect(session.getDesiredConfig()).toEqual({});
        if (afterCommit) f.releaseDeferred();
        else controller.abort();
        const outcome = await pending;
        expect(outcome.error).toBe('qoder_acp_aborted');
        expect(session.getDesiredConfig()).toEqual({});

        await session.open();
        expect(session.getDesiredConfig()).toEqual({});
        expect(session.getState().currentReasoningEffort).toBe('medium');
        expect(effortWrites()).toBe(initialWrites);
      } finally {
        await session.close(true);
      }
    }
  }, 30_000);

  it('publishes explicit empty info and usage snapshots when rollback source never had them', async () => {
    const f = createFixture({ QODER_TEST_SCENARIO: 'r3-resume-early' });
    const controller = new AbortController();
    const events: string[] = [];
    const mirror: {
      sessionId?: string;
      state?: QoderAcpObservedState;
      commands: QoderAcpAvailableCommand[];
      info?: QoderAcpSessionInfo;
      usage?: QoderAcpUsageUpdate;
    } = { commands: [] };
    const session = new QoderAcpSession({
      executable: f.bin,
      cwd: f.root,
      env: f.env,
      onSession: id => {
        mirror.sessionId = id;
        events.push(`session:${session.sessionId}`);
      },
      onStateChange: state => {
        mirror.state = structuredClone(state);
        events.push(`state:${session.sessionId}`);
        if (state.sessionId === 'target-good') controller.abort();
      },
      onAvailableCommands: commands => {
        mirror.commands = structuredClone(commands);
        events.push(`commands:${session.sessionId}`);
      },
      onSessionInfo: info => {
        mirror.info = structuredClone(info);
        events.push(`info:${session.sessionId}`);
      },
      onUsageUpdate: usage => {
        mirror.usage = structuredClone(usage);
        events.push(`usage:${session.sessionId}`);
      },
    });
    try {
      await session.open();
      expect(session.sessionInfo()).toBeUndefined();
      expect(session.latestUsage()).toBeUndefined();

      await expect(session.resumeSession('target-good', {}, controller.signal)).rejects.toThrow('qoder_acp_aborted');
      expect(session.sessionId).toBe('qoder-sess-1');
      expect(session.sessionInfo()).toBeUndefined();
      expect(session.latestUsage()).toBeUndefined();
      expect(session.availableCommands()).toEqual([]);
      expect(mirror).toEqual({
        sessionId: 'qoder-sess-1',
        state: session.getState(),
        commands: [],
        info: {},
        usage: {},
      });
      expect(events.slice(-5)).toEqual([
        'session:qoder-sess-1',
        'state:qoder-sess-1',
        'commands:qoder-sess-1',
        'info:qoder-sess-1',
        'usage:qoder-sess-1',
      ]);
    } finally {
      await session.close(true);
    }
  }, 30_000);
});

describe('QoderAcpSession stdout half-open EOF, stream errors, and handshake tail races', () => {
  const isPidAlive = (pid: number): boolean => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };

  it('fails an in-flight untimed prompt promptly on stdout half-open EOF (end and close) while child stays alive, preserves stderr diagnostics, and reaps the stuck child', async () => {
    for (const mode of ['end', 'close'] as const) {
      const f = createFixture();
      let stderrSeen = '';
      const session = new QoderAcpSession({
        executable: f.bin,
        cwd: f.root,
        env: f.env,
        idleTimeoutMs: 60_000,
        onStderr: chunk => { stderrSeen += chunk; },
      });

      try {
        await session.open();
        const firstPid = f.readLog().find(e => e.type === 'spawn')?.pid as number;
        expect(typeof firstPid).toBe('number');
        expect(isPidAlive(firstPid)).toBe(true);

        const pendingTurn = session.runTurn({ content: 'stuck-with-stderr' });
        await waitFor(() => stderrSeen.includes('stdout pipe closed while stuck'), 3_000);

        const activeConn = (session as any).connection;
        expect(activeConn).toBeDefined();
        // Child has NOT exited when stdout hits half-open EOF/close.
        expect(activeConn.child.exitCode).toBeNull();
        expect(isPidAlive(firstPid)).toBe(true);

        const startedAt = Date.now();
        if (mode === 'end') {
          activeConn.child.stdout.push(null);
        } else {
          activeConn.child.stdout.destroy();
        }

        await expect(pendingTurn, mode).rejects.toThrow(
          /qoder_acp_process_exited.*stdout pipe closed while stuck/,
        );
        expect(Date.now() - startedAt, mode).toBeLessThan(3_000);
        expect(session.isConnected(), mode).toBe(false);
        await waitFor(() => !isPidAlive(firstPid), 3_000);

        // Transparent reconnect spawns a healthy replacement child and completes the next turn.
        const recovered = await session.runTurn({ content: `recovered-after-${mode}` });
        expect(recovered.stopReason, mode).toBe('end_turn');
        expect(recovered.content, mode).toContain(`echo:recovered-after-${mode}`);
        expect(f.readLog().filter(e => e.type === 'spawn'), mode).toHaveLength(2);
      } finally {
        await session.close(false);
      }
    }
  }, 20_000);

  it('settles an active prompt immediately on stdout stream error and ignores stdout errors once closing', async () => {
    const f = createFixture();
    const session = new QoderAcpSession({
      executable: f.bin,
      cwd: f.root,
      env: f.env,
      idleTimeoutMs: 60_000,
    });

    try {
      await session.open();
      const firstPid = f.readLog().find(e => e.type === 'spawn')?.pid as number;
      const pendingTurn = session.runTurn({ content: 'slow-cancel' });
      await waitFor(() => f.readLog().some(e => e.type === 'in' && e.message?.method === 'session/prompt'));

      const activeConn = (session as any).connection;
      expect(activeConn).toBeDefined();
      const startedAt = Date.now();
      activeConn.child.stdout.emit('error', new Error('EIO: simulated stdout pipe error'));

      await expect(pendingTurn).rejects.toThrow(/qoder_acp_transport_closed/);
      expect(Date.now() - startedAt).toBeLessThan(2_000);
      expect(session.isConnected()).toBe(false);
      await waitFor(() => !isPidAlive(firstPid), 3_000);

      // Reconnect cleanly, then verify stdout error during close is ignored without crashing.
      await session.open();
      const secondConn = (session as any).connection;
      expect(secondConn).toBeDefined();
      const closing = session.close(true);
      secondConn.child.stdout.emit('error', new Error('EBADF: closed pipe during teardown'));
      await expect(closing).resolves.toBeUndefined();
      expect(session.isConnected()).toBe(false);
    } finally {
      await session.close(false);
    }
  }, 15_000);

  it('rejects half-open connections from isAlive/isReusable immediately on readableEnded or destroyed stdout and replaces them on the next turn', async () => {
    for (const mode of ['readableEnded', 'destroyed'] as const) {
      const f = createFixture();
      const session = new QoderAcpSession({
        executable: f.bin,
        cwd: f.root,
        env: f.env,
        idleTimeoutMs: 60_000,
      });

      try {
        const turn1 = await session.runTurn({ content: `warm-turn-${mode}` });
        expect(turn1.stopReason).toBe('end_turn');
        const firstPid = f.readLog().find(e => e.type === 'spawn')?.pid as number;
        const firstConn = (session as any).connection;
        expect(firstConn.isAlive(), mode).toBe(true);
        expect(firstConn.isReusable(), mode).toBe(true);

        if (mode === 'readableEnded') {
          // Verify inside the stdout 'end' handler (readableEnded=true, destroyed=false,
          // and before the 50ms exit drain sets connection.failure).
          let aliveAtEnd = true;
          let reusableAtEnd = true;
          let connectedAtEnd = true;
          let failureAtEnd: unknown = 'unset';
          let writeThrewTransportClosed = false;
          let sawEnd = false;
          firstConn.child.stdout.once('end', () => {
            sawEnd = true;
            aliveAtEnd = firstConn.isAlive();
            reusableAtEnd = firstConn.isReusable();
            connectedAtEnd = session.isConnected();
            failureAtEnd = firstConn.failure;
            try {
              (firstConn as any).write({ jsonrpc: '2.0', id: 9999, method: 'probe' });
            } catch (error) {
              writeThrewTransportClosed = /qoder_acp_transport_closed/.test(
                error instanceof Error ? error.message : String(error),
              );
            }
          });
          firstConn.child.stdout.push(null);
          await waitFor(() => sawEnd, 3_000);
          expect(failureAtEnd, mode).toBeUndefined();
          expect(writeThrewTransportClosed, mode).toBe(true);
          expect(aliveAtEnd, mode).toBe(false);
          expect(reusableAtEnd, mode).toBe(false);
          expect(connectedAtEnd, mode).toBe(false);
        } else {
          // destroy() marks stdout.destroyed=true synchronously before 'close' fires or drain finishes.
          firstConn.child.stdout.destroy();
          expect(firstConn.child.stdout.destroyed, mode).toBe(true);
          expect(firstConn.failure, mode).toBeUndefined();
          expect(firstConn.isAlive(), mode).toBe(false);
          expect(firstConn.isReusable(), mode).toBe(false);
          expect(session.isConnected(), mode).toBe(false);
        }

        // Next turn must NOT reuse the half-open connection; it must spawn a fresh child and reap the old one.
        const turn2 = await session.runTurn({ content: `fresh-after-${mode}` });
        expect(turn2.stopReason, mode).toBe('end_turn');
        expect(turn2.content, mode).toContain(`echo:fresh-after-${mode}`);
        expect(f.readLog().filter(e => e.type === 'spawn'), mode).toHaveLength(2);
        await waitFor(() => !isPidAlive(firstPid), 3_000);
      } finally {
        await session.close(false);
      }
    }
  }, 20_000);

  it('closes and does not leak connection or child when AbortSignal fires during handshake tail callbacks or microtask gap', async () => {
    for (const timing of ['onSession', 'onStateChange-sync', 'onStateChange-microtask'] as const) {
      const f = createFixture();
      const controller = new AbortController();
      let armed = true;
      const session = new QoderAcpSession({
        executable: f.bin,
        cwd: f.root,
        env: f.env,
        idleTimeoutMs: 60_000,
        onSession: () => {
          if (armed && timing === 'onSession') {
            armed = false;
            controller.abort();
          }
        },
        onStateChange: () => {
          if (!armed) return;
          if (timing === 'onStateChange-sync') {
            armed = false;
            controller.abort();
          } else if (timing === 'onStateChange-microtask') {
            armed = false;
            queueMicrotask(() => controller.abort());
          }
        },
      });

      try {
        await expect(session.open(controller.signal), timing).rejects.toThrow('qoder_acp_aborted');
        expect(session.isConnected(), timing).toBe(false);
        expect((session as any).connection, timing).toBeUndefined();
        const spawnedPids = f.readLog().filter(e => e.type === 'spawn').map(e => e.pid as number);
        expect(spawnedPids.length, timing).toBe(1);
        await waitFor(() => !isPidAlive(spawnedPids[0]!), 3_000);

        // Session remains usable for a subsequent clean open + turn.
        const turn = await session.runTurn({ content: `after-${timing}` });
        expect(turn.stopReason).toBe('end_turn');
        expect(turn.content).toContain(`echo:after-${timing}`);
      } finally {
        await session.close(false);
      }
    }
  }, 20_000);

  it('never leaves a dead connection registered when the child crashes immediately after session/new', async () => {
    const f = createFixture({ QODER_TEST_SCENARIO: 'crash-after-session-new' });
    const session = new QoderAcpSession({
      executable: f.bin,
      cwd: f.root,
      env: f.env,
      idleTimeoutMs: 60_000,
    });

    try {
      const outcome = await session.open().then(
        () => ({ ok: true as const }),
        error => ({ ok: false as const, message: error instanceof Error ? error.message : String(error) }),
      );
      const spawnedPid = f.readLog().find(e => e.type === 'spawn')?.pid as number;
      expect(typeof spawnedPid).toBe('number');
      if (outcome.ok) {
        await waitFor(() => !session.isConnected() && (session as any).connection === undefined, 3_000);
      } else {
        expect(outcome.message).toMatch(/qoder_acp_(process_exited|transport_closed|closed)/);
        expect(session.isConnected()).toBe(false);
        expect((session as any).connection).toBeUndefined();
      }
      await waitFor(() => !isPidAlive(spawnedPid), 3_000);
    } finally {
      await session.close(false);
    }
  }, 15_000);

  it('closes cleanly without leaking child processes when session.close() races handshake tail', async () => {
    const f = createFixture();
    let closePromise: Promise<void> | undefined;
    const session = new QoderAcpSession({
      executable: f.bin,
      cwd: f.root,
      env: f.env,
      idleTimeoutMs: 60_000,
      onStateChange: () => {
        if (!closePromise) {
          closePromise = session.close(false);
        }
      },
    });

    await expect(session.open()).rejects.toThrow(/qoder_acp_(aborted|closed)/);
    await expect(closePromise).resolves.toBeUndefined();
    expect(session.isConnected()).toBe(false);
    expect((session as any).connection).toBeUndefined();
    const spawnedPids = f.readLog().filter(e => e.type === 'spawn').map(e => e.pid as number);
    expect(spawnedPids).toHaveLength(1);
    await waitFor(() => !isPidAlive(spawnedPids[0]!), 3_000);
  }, 15_000);
});
