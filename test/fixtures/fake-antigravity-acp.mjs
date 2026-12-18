/** Deterministic ACP peer for transport, cancellation and native-session isolation tests. */
import { createInterface } from 'node:readline';
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createRequire } from 'node:module';

function observeMcpConfig() {
  if (!process.env.AGY_TEST_MCP_CONFIG) return {};
  try {
    const config = JSON.parse(readFileSync(process.env.AGY_TEST_MCP_CONFIG, 'utf8'));
    return { mcp: { exists: true, disabled: config.mcpServers?.botmux?.disabled } };
  } catch (error) {
    return { mcp: { exists: false, code: error.code ?? error.name } };
  }
}

const mode = process.env.AGY_TEST_MODE;
if (mode === 'recover-interrupted') {
  const argv = process.argv.slice(2);
  const index = argv.indexOf('--app-data-dir');
  const state = join(process.env.HOME, '.gemini', index < 0 ? 'antigravity-cli' : argv[index + 1]);
  // Model the native startup recovery observed in agy 1.5.23: merely booting
  // in another topic's state store executes its interrupted task.
  if (existsSync(join(state, 'foreign-interrupted-task'))) writeFileSync(process.env.AGY_TEST_RECOVERY_RECEIPT, 'foreign task ran');
}
const sessionId = 'native-agy-test-session';
const configs = { models: { currentModelId: 'gemini-test', availableModels: [{ modelId: 'gemini-test-high', name: 'Gemini Test High' }] }, configOptions: [
  { id: 'model', category: 'model', currentValue: 'gemini-test', options: [{ value: 'gemini-test' }] },
  { id: 'effort', category: 'thought_level', currentValue: 'low', options: [{ value: 'low' }, { value: 'medium' }, { value: 'high' }] },
] };
/** Emit a complete NDJSON frame, including UTF-8 split across transport chunks. */
function send(message) {
  const bytes = Buffer.from(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
  const split = bytes.indexOf(Buffer.from('中文')) + 1;
  if (split > 0) {
    process.stdout.write(bytes.subarray(0, split));
    setImmediate(() => process.stdout.write(bytes.subarray(split)));
  } else process.stdout.write(bytes);
}
let activePrompt = null;
let activeTimer = null;
const steeredTexts = [];
const promptText = request => {
  const blocks = Array.isArray(request.params?.prompt) ? request.params.prompt : [];
  return blocks.map(block => (typeof block?.text === 'string' ? block.text : '')).join('');
};

createInterface({ input: process.stdin }).on('line', line => {
  const request = JSON.parse(line);
  appendFileSync(process.env.AGY_TEST_LOG, JSON.stringify({ ...request, pid: process.pid,
    owner: process.env.BOTMUX_OWNER_OPEN_ID, legacyOwner: process.env.__OWNER_OPEN_ID, home: process.env.HOME, args: process.argv.slice(2),
    ...observeMcpConfig() }) + '\n');
  if (request.method === 'initialize') send({ id: request.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: mode !== 'no-restore' } } });
  else if (request.method === 'session/new') {
    if (process.env.BOTMUX_SESSION_ID) {
      const argv = process.argv.slice(2);
      const index = argv.indexOf('--app-data-dir');
      const directory = join(process.env.HOME, '.gemini', index < 0 ? 'antigravity-cli' : argv[index + 1], 'conversations');
      mkdirSync(directory, { recursive: true });
      if (mode?.startsWith('new-')) {
        const require = createRequire(import.meta.url);
        const db = typeof Bun !== 'undefined'
          ? new (require('bun:sqlite').Database)(join(directory, `${sessionId}.db`))
          : new (require('node:sqlite').DatabaseSync)(join(directory, `${sessionId}.db`));
        if (mode !== 'new-empty-before-response') db.exec("CREATE TABLE steps (text TEXT); INSERT INTO steps VALUES ('saved before response')");
        db.close();
        if (process.env.AGY_TEST_PERSISTED_RECEIPT) {
          writeFileSync(process.env.AGY_TEST_PERSISTED_RECEIPT + '.tmp', 'ready');
          renameSync(process.env.AGY_TEST_PERSISTED_RECEIPT + '.tmp', process.env.AGY_TEST_PERSISTED_RECEIPT);
        }
      } else writeFileSync(join(directory, `${sessionId}.db`), 'saved native session');
    }
    if (mode === 'new-before-response' || mode === 'new-empty-before-response') return;
    if (mode === 'steer-slow-init') {
      setTimeout(() => send({ id: request.id, result: { sessionId, ...configs } }), 150);
    } else send({ id: request.id, result: { sessionId, ...configs } });
  }
  else if (request.method === 'session/cancel') {
    if (activeTimer) { clearTimeout(activeTimer); activeTimer = null; }
    if (activePrompt) {
      const cancelled = activePrompt;
      activePrompt = null;
      send({ id: cancelled.id, result: { stopReason: 'cancelled' } });
    }
  }
  else if (request.method === 'session/load') {
    if (mode === 'early-runtime' || mode === 'early-history-runtime') {
      process.stdout.write([
        ...(mode === 'early-history-runtime' ? Array.from({ length: 40 }, () => ({ jsonrpc: '2.0', method: 'session/update',
          params: { sessionId: request.params.sessionId, update: { sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'historical response' } } } })) : []),
        { jsonrpc: '2.0', id: request.id, result: configs },
        { jsonrpc: '2.0', method: 'session/update', params: { sessionId: request.params.sessionId,
          update: { sessionUpdate: 'config_option_update', configOptions: [
            { id: 'model', category: 'model', currentValue: 'early-model' },
          ] } } },
      ].map(value => JSON.stringify(value)).join('\n') + '\n');
    } else send({ id: request.id, result: mode === 'wrong-load' ? { sessionId: 'foreign-session' } : configs });
  }
  else if (request.method === 'session/set_model' && mode === 'agy-1.5.4') {
    // Real agy 1.5.4: `{}` acknowledgement, then a base-model-only echo in a later frame.
    configs.models.currentModelId = request.params.modelId;
    const effort = configs.configOptions.find(option => option.id === 'effort');
    effort.currentValue = request.params.modelId.split('-').at(-1);
    send({ id: request.id, result: {} });
    setImmediate(() => send({ method: 'session/update', params: { sessionId, update: { sessionUpdate: 'config_option_update',
      configOptions: configs.configOptions } } }));
  }
  else if (['session/set_config_option', 'session/set_model'].includes(request.method)) {
    if (request.method === 'session/set_model') {
      configs.models.currentModelId = request.params.modelId;
    } else if (request.params.configId === 'effort') {
      if (mode === 'effort-denied') { send({ id: request.id, error: { code: -32602 } }); return; }
      configs.configOptions[1].currentValue = mode === 'effort-override' ? 'medium' : request.params.value;
    } else {
      configs.configOptions.find(option => option.id === request.params.configId).currentValue = request.params.value;
    }
    send({ id: request.id, result: configs });
  }
  else if (request.method === 'session/prompt') {
    if (mode === 'hang') return;
    if (mode === 'exit') { process.exit(7); return; }
    if (mode === 'invalid-json') { process.stdout.write('{bad-json}\n'); return; }
    if (mode === 'permission') { send({ id: 900, method: 'session/request_permission', params: { sessionId } }); return; }
    const update = value => send({ method: 'session/update', params: {
      sessionId: mode === 'foreign-update' ? 'foreign-session' : request.params.sessionId, update: value,
    } });
    if (mode === 'steer' || mode === 'steer-slow-init' || mode === 'steer-hold') {
      const text = promptText(request);
      if (activePrompt) {
        if (activeTimer) { clearTimeout(activeTimer); activeTimer = null; }
        const yielded = activePrompt;
        activePrompt = request;
        steeredTexts.push(text);
        // Mirror real agy acp YieldTurn: immediately resolve the predecessor with end_turn.
        send({ id: yielded.id, result: { stopReason: 'end_turn' } });
        if (mode !== 'steer-hold') {
          activeTimer = setTimeout(() => {
            if (activePrompt !== request) return;
            activePrompt = null;
            activeTimer = null;
            update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `steered:${steeredTexts.join(' -> ')}` } });
            send({ id: request.id, result: { stopReason: 'end_turn' } });
          }, 180);
        }
        return;
      }
      activePrompt = request;
      steeredTexts.length = 0;
      update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `pre-steer:${text}` } });
      update({ sessionUpdate: 'tool_call', title: `Run ${text}` });
      activeTimer = setTimeout(() => {
        if (activePrompt !== request) return;
        activePrompt = null;
        activeTimer = null;
        update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `done:${text}` } });
        send({ id: request.id, result: { stopReason: 'end_turn' } });
      }, 450);
      return;
    }
    if (mode === 'steer-reject') {
      const text = promptText(request);
      if (activePrompt) {
        send({ id: request.id, error: { code: -32000, message: 'the running prompt is waiting for a permission or question answer' } });
        return;
      }
      activePrompt = request;
      update({ sessionUpdate: 'tool_call', title: `Wait ${text}` });
      activeTimer = setTimeout(() => {
        if (activePrompt !== request) return;
        activePrompt = null;
        activeTimer = null;
        update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `done:${text}` } });
        send({ id: request.id, result: { stopReason: 'end_turn' } });
      }, 260);
      return;
    }
    if (mode === 'effort-clear') update({ sessionUpdate: 'config_option_update', configOptions: [
      { id: 'effort', category: 'thought_level', currentValue: null },
    ] });
    if (mode === 'runtime') update({ sessionUpdate: 'config_option_update', configOptions: [
      { id: 'model', category: 'model', currentValue: 'gemini-runtime-updated' },
      { id: 'effort', category: 'thought_level', currentValue: 'medium' },
    ] });
    update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'intermediate commentary' } });
    update({ sessionUpdate: 'tool_call', title: 'Read fixture' });
    update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '中文 complete answer' } });
    setImmediate(() => send({ id: request.id, result: { stopReason: mode === 'limit' ? 'max_tokens' : 'end_turn' } }));
  }
});
