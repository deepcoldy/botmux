import { appendFileSync, closeSync, existsSync, openSync, unlinkSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';

const log = value => process.env.ATOMCODE_TEST_LOG && appendFileSync(process.env.ATOMCODE_TEST_LOG, JSON.stringify({ at: Date.now(), ...value }) + '\n');
log({ pid: process.pid, ppid: process.ppid, args: process.argv.slice(2), owner: process.env.BOTMUX_OWNER_OPEN_ID, home: process.env.ATOMCODE_HOME });

const leaseFile = process.env.ATOMCODE_ACP_LEASE_FILE;
let holdsLease = false;
const acquireLease = () => {
  if (!leaseFile || holdsLease) return true;
  try {
    const fd = openSync(leaseFile, 'wx');
    closeSync(fd);
    holdsLease = true;
    return true;
  } catch (err) {
    if (err && err.code === 'EEXIST') return false;
    throw err;
  }
};
const releaseLease = () => {
  if (!leaseFile || !holdsLease) return;
  holdsLease = false;
  try { unlinkSync(leaseFile); } catch { /* already gone */ }
};
process.on('exit', releaseLease);
process.on('SIGTERM', () => { releaseLease(); process.exit(143); });
process.on('SIGINT', () => { releaseLease(); process.exit(130); });

const send = value => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...value }) + '\n');
const NUL = String.fromCharCode(0);
const skipPerms = process.argv.includes('--dangerously-skip-permissions');
const scenario = process.env.ATOMCODE_ACP_SCENARIO;
const resumeLeaseConflictCode = Number(process.env.ATOMCODE_ACP_RESUME_CONFLICT_CODE ?? '-32602');
const control = {
  configOptions: [
    {
      id: 'mode',
      name: 'Mode',
      category: 'mode',
      type: 'select',
      currentValue: skipPerms ? 'bypass' : 'build',
      options: [
        { value: 'build', name: 'Build' },
        { value: 'accept_edits', name: 'AcceptEdits' },
        { value: 'bypass', name: 'Auto' },
        { value: 'plan', name: 'Plan' },
      ],
    },
    {
      id: scenario === 'category-fallback' ? 'custom_effort_id' : 'reasoning_effort',
      name: 'Reasoning effort',
      category: 'thought_level',
      type: 'select',
      currentValue: scenario === 'category-fallback' || scenario === 'resume-clears-runtime' ? 'high' : 'off',
      options: [
        { value: 'off', name: 'Off (API default)' },
        { value: 'high', name: 'High' },
        { value: 'max', name: 'Max' },
      ],
    },
    ...(scenario === 'no-model-config' ? [] : [{
      id: scenario === 'category-fallback' ? 'custom_model_id' : 'model',
      name: 'Model',
      category: 'model',
      type: 'select',
      currentValue: 'demo-default',
      options: [
        { value: 'demo-default', name: 'demo-default' },
        { value: 'codingplan/glm-5', name: 'codingplan/glm-5' },
      ],
    }]),
  ],
};

let sessionId;
let promptId;
let promptText;
let sessionMemory = '';
let ignoreCancel = false;
// Defensive wire-shape toggle for the Ask-cancel settlement. AtomCode v5.2.9
// source shows Ask cancels degrade to declined/deny tool results and the turn
// continues (end_turn); a whole-turn `cancelled` only comes from the Cancel
// path. Forcing `cancelled` here exercises the defensive compatibility branch
// (the same shape qoder's success path handles), not a claimed AtomCode behavior.
const ucCancelStopReason = process.env.ATOMCODE_UC_CANCEL_STOP_REASON === 'cancelled' ? 'cancelled' : 'end_turn';
const update = u => send({ method: 'session/update', params: { sessionId, update: u } });
const complete = (text, stopReason = 'end_turn', messageId = 'm-final') => {
  const id = promptId;
  promptId = undefined;
  update({ sessionUpdate: 'agent_message_chunk', messageId, content: { type: 'text', text } });
  if (id !== undefined) send({ id, result: { stopReason } });
};
const replyPromptCancelled = (delayMs = 0) => {
  const idToCancel = promptId;
  if (idToCancel === undefined) return;
  promptId = undefined;
  // Deterministic signal that the prompt was settled cooperatively with
  // stopReason:'cancelled' (as opposed to the parent's 1500ms grace teardown).
  // The caller (session/cancel handler) has already appended cancel_received,
  // so the log ordering is cancel_received -> prompt_cancel_reply -> reply sent.
  const emitReply = () => {
    log({ event: 'prompt_cancel_reply', promptId: idToCancel });
    send({ id: idToCancel, result: { stopReason: 'cancelled' } });
  };
  if (delayMs > 0) {
    setTimeout(emitReply, delayMs);
  } else {
    emitReply();
  }
};

for await (const line of createInterface({ input: process.stdin })) {
  const message = JSON.parse(line);
  log({ message });
  const { method, id, params } = message;
  if (method === 'initialize') {
    const initDelay = Number(process.env.ATOMCODE_ACP_INIT_DELAY_MS ?? '0');
    if (initDelay > 0) {
      await new Promise(resolve => setTimeout(resolve, initDelay));
    }
    send({
      id,
      result: {
        protocolVersion: scenario === 'version' ? 2 : 1,
        agentInfo: { name: 'atomcode', title: 'AtomCode', version: '5.2.9' },
        agentCapabilities: {
          loadSession: true,
          // Current OnlyLoops advertises the custom system-prompt channel; the
          // OSC 7501 timing suite drives that runner with this fixture. AtomCode
          // ignores the unknown _meta field.
          _meta: { appendSystemPrompt: true },
          sessionCapabilities: scenario === 'load' ? { close: {} } : { resume: {}, close: {} },
        },
      },
    });
  } else if (method === 'session/new') {
    acquireLease();
    sessionId = 'acp-fixture-session-1';
    if (scenario === 'early-runtime') {
      const updated = structuredClone(control);
      updated.configOptions.find(o => o.id === 'model').currentValue = 'codingplan/glm-5';
      updated.configOptions.find(o => o.id === 'reasoning_effort').currentValue = 'high';
      const foreign = structuredClone(control);
      foreign.configOptions.find(o => o.id === 'model').currentValue = 'foreign-model';
      // Emit response + notifications in a single stdout write so they share one chunk.
      process.stdout.write(
        JSON.stringify({ jsonrpc: '2.0', id, result: { sessionId, ...control } }) + '\n'
        + JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'acp-foreign', update: { sessionUpdate: 'config_option_update', configOptions: foreign.configOptions } } }) + '\n'
        + JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: { sessionUpdate: 'config_option_update', configOptions: updated.configOptions } } }) + '\n',
      );
      control.configOptions = updated.configOptions;
    } else if (scenario === 'pre-response-early-update') {
      const older = structuredClone(control);
      older.configOptions.find(o => o.id === 'model').currentValue = 'older-pre-response-model';
      older.configOptions.find(o => o.id === 'reasoning_effort').currentValue = 'high';
      // Notification arrives BEFORE session/new response: response must win in wire order.
      process.stdout.write(
        JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: { sessionUpdate: 'config_option_update', configOptions: older.configOptions } } }) + '\n'
        + JSON.stringify({ jsonrpc: '2.0', id, result: { sessionId, ...control } }) + '\n',
      );
    } else {
      send({ id, result: { sessionId, ...control } });
    }
    update({ sessionUpdate: 'available_commands_update', availableCommands: [{ name: 'compact', description: 'Compact' }] });
  } else if (method === 'session/resume' || method === 'session/load') {
    if (scenario === 'unknown-session') {
      send({ id, error: { code: -32602, message: 'Invalid params', data: `unknown session \`${params.sessionId}\`` } });
      continue;
    }
    if (scenario === 'crash-during-lease-wait') {
      log({ event: 'resume_lease_busy', pid: process.pid, sessionId: params.sessionId });
      send({
        id,
        error: {
          code: -32602,
          message: 'Invalid params',
          data: 'session is active in another atomcode process; close it before resuming',
        },
      });
      setTimeout(() => process.exit(8), 25);
      continue;
    }
    if (!acquireLease()) {
      log({ event: 'resume_lease_busy', pid: process.pid, sessionId: params.sessionId });
      send({
        id,
        error: {
          code: resumeLeaseConflictCode,
          message: 'Invalid params',
          data: 'session is active in another atomcode process; close it before resuming',
        },
      });
      continue;
    }
    sessionId = params.sessionId;
    update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'STALE REPLAY MUST BE IGNORED' } });
    if (scenario === 'resume-coalesced-update') {
      const updated = structuredClone(control);
      updated.configOptions.find(o => o.id === 'model').currentValue = 'codingplan/glm-5';
      updated.configOptions.find(o => o.id === 'reasoning_effort').currentValue = 'high';
      process.stdout.write(
        JSON.stringify({ jsonrpc: '2.0', id, result: control }) + '\n'
        + JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: { sessionUpdate: 'config_option_update', configOptions: updated.configOptions } } }) + '\n',
      );
      control.configOptions = updated.configOptions;
    } else if (scenario === 'resume-clears-runtime') {
      // Simulate resumed connection exposing only mode (model & reasoning_effort omitted).
      const modeOnly = { configOptions: control.configOptions.filter(o => o.id === 'mode') };
      send({ id, result: modeOnly });
    } else {
      send({ id, result: { ...(scenario === 'resume-mismatch' ? { sessionId: 'acp-other' } : {}), ...control } });
    }
  } else if (method === 'session/set_config_option') {
    const opt = control.configOptions.find(o => o.id === params.configId);
    if (!opt || !opt.options.some(o => o.value === params.value)) {
      send({ id, error: { code: -32602, message: 'Invalid params', data: `invalid ${params.configId}=${params.value}` } });
    } else {
      opt.currentValue = scenario === 'server-clamp-effort' && params.configId === 'reasoning_effort'
        ? 'high'
        : params.value;
      if (scenario === 'set-option-post-update') {
        const after = structuredClone(control);
        after.configOptions.find(o => o.id === 'model').currentValue = 'codingplan/glm-5';
        after.configOptions.find(o => o.id === 'reasoning_effort').currentValue = 'max';
        // Response carries `{}` (empty) on model or older state on effort, followed in the SAME stdout chunk by a newer update.
        process.stdout.write(
          JSON.stringify({ jsonrpc: '2.0', id, result: params.configId === 'model' ? {} : control }) + '\n'
          + JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: { sessionUpdate: 'config_option_update', configOptions: after.configOptions } } }) + '\n',
        );
        control.configOptions = after.configOptions;
      } else {
        update({ sessionUpdate: 'config_option_update', configOptions: control.configOptions });
        send({ id, result: control });
      }
    }
  } else if (method === 'session/close') {
    const closeDelay = Number(process.env.ATOMCODE_ACP_CLOSE_DELAY_MS ?? '0');
    if (closeDelay > 0) {
      await new Promise(resolve => setTimeout(resolve, closeDelay));
    }
    if (scenario === 'close-late-update') {
      const stale = structuredClone(control);
      const modelOpt = stale.configOptions.find(o => o.id === 'model');
      if (modelOpt) modelOpt.currentValue = 'late-close-model';
      update({ sessionUpdate: 'config_option_update', configOptions: stale.configOptions });
    }
    releaseLease();
    log({ event: 'close_done', pid: process.pid });
    send({ id, result: {} });
  } else if (method === 'session/cancel') {
    log({ event: 'cancel_received', pid: process.pid });
    if (ignoreCancel) continue;
    const cancelDelay = Number(process.env.ATOMCODE_ACP_CANCEL_DELAY_MS ?? '0');
    replyPromptCancelled(cancelDelay);
  } else if (method === 'session/prompt') {
    promptId = id;
    promptText = params.prompt[0].text;
    ignoreCancel = false;
    if (promptText === 'hang') continue;
    if (promptText === 'hang-unresponsive') {
      ignoreCancel = true;
      continue;
    }
    if (promptText.startsWith('remember:')) {
      sessionMemory = promptText.slice('remember:'.length);
      complete(`remembered:${sessionMemory}`);
      continue;
    }
    if (promptText === 'recall') {
      complete(`recalled:${sessionMemory}`);
      continue;
    }
    if (promptText === 'crash-with-stderr') {
      process.stderr.write('Error: authentication failed (401 invalid token)\n');
      process.exit(4);
    }
    if (promptText === 'crash-with-telemetry-and-stderr') {
      process.stderr.write('Telemetry is disabled via --no-telemetry\nNotice: telemetry opt-out active\nError: EPERM opening config.toml\n');
      process.exit(5);
    }
    if (promptText === 'crash-with-huge-stderr') {
      process.stderr.write('A'.repeat(24 * 1024) + '\nTAIL_DIAGNOSTIC_MARKER_999\n');
      process.exit(6);
    }
    if (promptText === 'stdout-noise') {
      process.stdout.write('WARN: stray non-JSON stdout banner\n');
      process.stdout.write('not valid json {broken\n');
      complete('survived-stdout-noise');
      continue;
    }
    if (promptText === 'idle-stdout-noise-after-turn') {
      complete('ok-before-idle-noise');
      setTimeout(() => process.stdout.write('stray non-JSON idle warning\n'), 20);
      continue;
    }
    if (promptText.startsWith('wait-file:')) {
      const target = promptText.slice('wait-file:'.length);
      const timer = setInterval(() => {
        if (existsSync(target)) {
          clearInterval(timer);
          complete('wait-file-released');
        }
      }, 20);
      continue;
    }
    if (promptText === 'hang-with-cot') {
      // Emit an unclosed tool call plus a boundary-less thought stuck in the
      // buffer, then hang until the runner cancels: a cancelled turn must not
      // flush a settling tool_result nor drain the trailing thought buffer.
      update({ sessionUpdate: 'agent_thought_chunk', messageId: 'm-hang', content: { type: 'text', text: '挂起前的思考' } });
      update({ sessionUpdate: 'tool_call', toolCallId: 'tc-hang', title: 'bash', status: 'in_progress', rawInput: { command: 'sleep 999' } });
      update({ sessionUpdate: 'agent_thought_chunk', messageId: 'm-hang-2', content: { type: 'text', text: '未到边界的尾部思考' } });
      continue;
    }
    if (promptText === 'stream-then-slow-cancel') {
      update({ sessionUpdate: 'agent_message_chunk', messageId: 'm-stream', content: { type: 'text', text: 'chunk1' } });
      setTimeout(() => {
        update({ sessionUpdate: 'agent_message_chunk', messageId: 'm-stream', content: { type: 'text', text: 'chunk2' } });
      }, 30);
      continue;
    }
    if (promptText === 'crash') process.exit(4);
    if (promptText === 'detached-grandchild-crash' || promptText === 'detached-grandchild-hang') {
      const sleeper = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 15000)'], {
        detached: true,
        stdio: ['ignore', 'inherit', 'inherit'],
      });
      sleeper.unref();
      log({ event: 'grandchild_spawned', pid: process.pid, grandchildPid: sleeper.pid });
      if (promptText === 'detached-grandchild-crash') process.exit(9);
      continue;
    }
    if (promptText === 'invalid-json') { process.stdout.write('{"jsonrpc":"1.0","corrupt":true}\n'); continue; }
    if (promptText === 'idle-exit-after-turn') {
      complete('ok-before-idle-exit');
      setTimeout(() => process.exit(7), 30);
      continue;
    }
    if (promptText === 'idle-garbage-after-turn') {
      complete('ok-before-idle-garbage');
      setTimeout(() => process.stdout.write('{"jsonrpc":"1.0","corrupt":true}\n'), 30);
      continue;
    }
    if (promptText === 'idle-request-after-turn') {
      complete('ok-before-idle-request');
      setTimeout(() => send({ id: 'idle-req-1', method: 'session/request_permission', params: { sessionId } }), 30);
      continue;
    }
    if (promptText === 'refusal') { complete('refused', 'refusal'); continue; }
    if (promptText === '/compact') {
      complete('compact requested; the next request continues on the compacted context');
      continue;
    }
    if (promptText === 'multi-round') {
      update({ sessionUpdate: 'agent_thought_chunk', messageId: 'm1', content: { type: 'text', text: 'internal thought' } });
      update({ sessionUpdate: 'agent_message_chunk', messageId: 'm1', content: { type: 'text', text: 'intermediate text' } });
      update({ sessionUpdate: 'tool_call', toolCallId: 'tc1', title: 'bash', status: 'in_progress' });
      update({ sessionUpdate: 'agent_message_chunk', messageId: 'm2', content: { type: 'text', text: 'final ' } });
      update({ sessionUpdate: 'agent_message_chunk', messageId: 'm2', content: { type: 'text', text: 'answer' } });
      send({ id: promptId, result: { stopReason: 'end_turn' } });
      continue;
    }
    if (promptText === 'cot-rich') {
      update({ sessionUpdate: 'agent_thought_chunk', messageId: 'm1', content: { type: 'text', text: '先检查' } });
      update({ sessionUpdate: 'agent_thought_chunk', messageId: 'm1', content: { type: 'text', text: '命令输出。\n' } });
      update({ sessionUpdate: 'agent_message_chunk', messageId: 'm1', content: { type: 'text', text: '准备执行检查命令。' } });
      update({
        sessionUpdate: 'tool_call',
        toolCallId: 'tc-bash',
        title: 'bash',
        kind: 'execute',
        status: 'in_progress',
        rawInput: { command: 'echo hello-cot' },
      });
      update({
        sessionUpdate: 'tool_call_update',
        toolCallId: 'tc-bash',
        status: 'in_progress',
        content: [{ type: 'content', content: { type: 'text', text: 'still running' } }],
      });
      update({
        sessionUpdate: 'tool_call_update',
        toolCallId: 'tc-bash',
        status: 'completed',
        content: [{ type: 'content', content: { type: 'text', text: 'hello-cot\n' } }],
      });
      update({
        sessionUpdate: 'plan',
        entries: [
          { content: '检查输出', priority: 'low', status: 'completed' },
          { content: '汇总结果', priority: 'low', status: 'in_progress' },
        ],
      });
      update({ sessionUpdate: 'agent_thought_chunk', messageId: 'm2', content: { type: 'text', text: '输出已确认' } });
      update({ sessionUpdate: 'agent_message_chunk', messageId: 'm2', content: { type: 'text', text: '最终答复' } });
      const idToFinish = promptId;
      promptId = undefined;
      if (idToFinish !== undefined) send({ id: idToFinish, result: { stopReason: 'end_turn' } });
      continue;
    }
    if (promptText === 'ask-form') {
      send({
        id: 'form-1',
        method: 'elicitation/create',
        params: {
          sessionId,
          mode: 'form',
          message: 'Which option?',
          requestedSchema: {
            type: 'object',
            properties: { answer: { type: 'string', title: 'Pick', enum: ['A', 'B'] } },
            required: ['answer'],
          },
        },
      });
      continue;
    }
    if (promptText === 'ask-permission') {
      send({
        id: 'perm-1',
        method: 'session/request_permission',
        params: {
          sessionId,
          toolCall: { toolCallId: 'tc-perm', title: 'bash', rawInput: { command: 'ls' } },
          options: [
            { optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' },
            { optionId: 'reject_once', name: 'Reject once', kind: 'reject_once' },
          ],
        },
      });
      continue;
    }
    if (promptText === 'cancel-stop-reason') {
      // Settle the turn with stopReason:'cancelled' WITHOUT any session/cancel
      // notification or local abort — the defensive wire shape of an Ask cancel
      // whose interaction result made the agent end the turn as cancelled.
      complete('cancel-stop-reason-body', 'cancelled');
      continue;
    }
    if (promptText === 'malformed-prompt-json') {
      // Return a truncated, unparseable JSON object as the ONLY prompt response.
      // The session must fail closed (protocol error) instead of leaving the
      // no-timeout prompt RPC pending forever.
      process.stdout.write(`{"jsonrpc":"2.0","id":${JSON.stringify(promptId)},"result":{"stopReason":"end_turn"` + '\n');
      promptId = undefined;
      continue;
    }
    if (promptText === 'ask-form-user-cancel') {
      send({
        id: 'form-uc-1',
        method: 'elicitation/create',
        params: {
          sessionId,
          mode: 'form',
          message: 'Confirm action?',
          requestedSchema: {
            type: 'object',
            properties: { answer: { type: 'string', title: 'Only choice', enum: ['Proceed'] } },
            required: ['answer'],
          },
        },
      });
      continue;
    }
    if (promptText === 'ask-permission-user-cancel') {
      send({
        id: 'perm-uc-1',
        method: 'session/request_permission',
        params: {
          sessionId,
          toolCall: { toolCallId: 'tc-perm-uc', title: 'edit', kind: 'edit', rawInput: { path: 'a.ts' } },
          options: [
            { optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' },
          ],
        },
      });
      continue;
    }
    if (promptText === 'ask-both') {
      send({
        id: 'form-1',
        method: 'elicitation/create',
        params: {
          sessionId,
          mode: 'form',
          message: 'Which option?',
          requestedSchema: {
            type: 'object',
            properties: { answer: { type: 'string', title: 'Pick', enum: ['A', 'B'] } },
            required: ['answer'],
          },
        },
      });
      send({
        id: 'perm-1',
        method: 'session/request_permission',
        params: {
          sessionId,
          toolCall: { toolCallId: 'tc-perm', title: 'bash', rawInput: { command: 'ls' } },
          options: [
            { optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' },
            { optionId: 'reject_once', name: 'Reject once', kind: 'reject_once' },
          ],
        },
      });
      continue;
    }
    if (promptText === 'ask-form-close-stdin') {
      send({
        id: 'form-1',
        method: 'elicitation/create',
        params: {
          sessionId,
          mode: 'form',
          message: 'Which option?',
          requestedSchema: {
            type: 'object',
            properties: { answer: { type: 'string', title: 'Pick', enum: ['A', 'B'] } },
            required: ['answer'],
          },
        },
      });
      // Keep the process alive after closing stdin so the parent's abort exercises
      // writing into a broken/closed stdin pipe without crashing or stalling.
      setTimeout(() => {}, 15_000);
      process.stdin.destroy();
      log({ event: 'stdin_closed', pid: process.pid });
      continue;
    }
    if (promptText === 'unknown-client-method') {
      send({ id: 'unk-1', method: 'client/unsupported', params: { sessionId } });
      continue;
    }
    if (promptText === 'big-ascii-8m') {
      // One chunk whose decoded text is exactly at the content cap: the wire
      // frame is larger than the text due to the JSON-RPC envelope.
      update({ sessionUpdate: 'agent_message_chunk', messageId: 'm-big', content: { type: 'text', text: 'a'.repeat(8_000_000) } });
      send({ id: promptId, result: { stopReason: 'end_turn' } });
      continue;
    }
    if (promptText === 'big-quotes-4m') {
      // 4 M raw characters, each escaped to two wire bytes by JSON.stringify:
      // decoded content stays at 4 MB while the frame approaches 8 MB.
      update({ sessionUpdate: 'agent_message_chunk', messageId: 'm-big', content: { type: 'text', text: '"'.repeat(4_000_000) } });
      send({ id: promptId, result: { stopReason: 'end_turn' } });
      continue;
    }
    if (promptText === 'big-nul-2m8') {
      // 2.8 M control chars: only 2.8 MB decoded (well under the content cap),
      // but each NUL serializes to a six-byte \u0000 escape (~16.8 MB wire).
      // Must pass: the frame cap is derived from the 6x content-cap ratio.
      update({ sessionUpdate: 'agent_message_chunk', messageId: 'm-big', content: { type: 'text', text: NUL.repeat(2_800_000) } });
      send({ id: promptId, result: { stopReason: 'end_turn' } });
      continue;
    }
    if (promptText === 'over-content') {
      // Two chunks under one messageId accumulating past the 8 MB decoded cap.
      update({ sessionUpdate: 'agent_message_chunk', messageId: 'm-big', content: { type: 'text', text: 'a'.repeat(8_000_000) } });
      update({ sessionUpdate: 'agent_message_chunk', messageId: 'm-big', content: { type: 'text', text: 'b' } });
      send({ id: promptId, result: { stopReason: 'end_turn' } });
      continue;
    }
    if (promptText === 'oversized-frame') {
      // 8.1 M NUL chars: decoded text is past the content cap and the six-byte
      // escaping pushes the wire frame (~48.6 MB) past the derived line cap;
      // the reader must reject the frame itself before content accumulation.
      update({ sessionUpdate: 'agent_message_chunk', messageId: 'm-big', content: { type: 'text', text: NUL.repeat(8_100_000) } });
      send({ id: promptId, result: { stopReason: 'end_turn' } });
      continue;
    }
    if (promptText === 'runtime-update') {
      const modelOpt = control.configOptions.find(o => o.id === 'model');
      const effortOpt = control.configOptions.find(o => o.id === 'reasoning_effort');
      if (modelOpt) modelOpt.currentValue = 'codingplan/glm-5';
      if (effortOpt) effortOpt.currentValue = 'max';
      update({ sessionUpdate: 'config_option_update', configOptions: structuredClone(control.configOptions) });
      if (effortOpt) effortOpt.currentValue = 'off';
      update({ sessionUpdate: 'config_option_update', configOptions: structuredClone(control.configOptions) });
      complete('runtime-updated');
      continue;
    }
    if (promptText === 'runtime-edge-values') {
      const modelOpt = control.configOptions.find(o => o.category === 'model');
      const effortOpt = control.configOptions.find(o => o.category === 'thought_level');
      // 1. Oversized model (>256 chars) must clear model instead of forwarding invalid string.
      if (modelOpt) modelOpt.currentValue = 'm'.repeat(300);
      if (effortOpt) effortOpt.currentValue = 'off';
      update({ sessionUpdate: 'config_option_update', configOptions: structuredClone(control.configOptions) });
      // 2. Valid model restored, then cleared by empty string.
      if (modelOpt) modelOpt.currentValue = 'codingplan/glm-5';
      update({ sessionUpdate: 'config_option_update', configOptions: structuredClone(control.configOptions) });
      if (modelOpt) modelOpt.currentValue = '   ';
      update({ sessionUpdate: 'config_option_update', configOptions: structuredClone(control.configOptions) });
      complete('runtime-edge-done');
      continue;
    }
    const mode = control.configOptions.find(o => o.id === 'mode')?.currentValue ?? 'unknown';
    const model = control.configOptions.find(o => o.id === 'model')?.currentValue ?? 'none';
    const effort = control.configOptions.find(o => o.id === 'reasoning_effort')?.currentValue ?? 'none';
    complete(`echo:${promptText}|mode=${mode}|model=${model}|effort=${effort}`);
  } else if (id === 'form-1') {
    if (message.result?.action === 'cancel') {
      // Record the unparked interaction cancellation but keep the prompt pending:
      // the cancelled prompt reply is released only by the session/cancel handler
      // below, establishing a deterministic cancel_received -> reply ordering
      // instead of racing a fixed-yield timer against frame delivery.
      log({ event: 'interaction_cancelled', id, result: message.result });
    } else {
      complete(`form:${JSON.stringify(message.result)}`);
    }
  } else if (id === 'perm-1') {
    if (message.result?.outcome?.outcome === 'cancelled') {
      // Same deterministic ordering as form-1: wait for session/cancel.
      log({ event: 'interaction_cancelled', id, result: message.result });
    } else {
      complete(`perm:${JSON.stringify(message.result)}`);
    }
  } else if (id === 'form-uc-1') {
    complete(`form-uc:${JSON.stringify(message.result)}`, ucCancelStopReason);
  } else if (id === 'perm-uc-1') {
    complete(`perm-uc:${JSON.stringify(message.result)}`, ucCancelStopReason);
  } else if (id === 'unk-1') {
    complete(`unsupported:${message.error?.code}`);
  }
}
