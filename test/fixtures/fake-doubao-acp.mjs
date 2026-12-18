/** Deterministic Doubao ACP v1 peer for protocol and runner lifecycle tests. */
import { createInterface } from 'node:readline';
import { appendFileSync, existsSync, writeFileSync } from 'node:fs';

const mode = process.env.DOUBAO_TEST_MODE ?? '';
const sessionId = '38450922917357570';
const foreignSessionId = '98450922917357570';
const waitingPrompts = new Map();
const pendingPermissions = new Map();

let wire = Promise.resolve();
function send(message) {
  const bytes = Buffer.from(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
  const split = bytes.indexOf(Buffer.from('中文')) + 1;
  // Preserve frame order: a delayed UTF-8 continuation must not overtake the
  // next notification and corrupt the NDJSON stream.
  wire = wire.then(() => new Promise(resolve => {
    if (split > 0) {
      process.stdout.write(bytes.subarray(0, split));
      setImmediate(() => { process.stdout.write(bytes.subarray(split)); resolve(); });
    } else { process.stdout.write(bytes); resolve(); }
  }));
}
function update(sid, value) {
  send({ method: 'session/update', params: { sessionId: sid, update: value } });
}
function completePrompt(promptId, sid) {
  update(sid, { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'thinking aloud\n' } });
  update(sid, { sessionUpdate: 'plan', entries: [{ content: 'finish answer', status: 'in_progress' }] });
  update(sid, { sessionUpdate: 'agent_message_chunk', ...(mode === 'tool-no-message-id' ? {} : { messageId: 'draft' }), content: { type: 'text', text: 'draft text' } });
  update(sid, {
    sessionUpdate: 'tool_call', toolCallId: 'tool-1', title: 'Read fixture', status: 'pending',
    rawInput: { command: 'cat fixture.txt' },
  });
  update(sid, {
    sessionUpdate: 'tool_call_update', toolCallId: 'tool-1', title: 'Read fixture', status: 'completed',
    content: [{ type: 'content', content: { type: 'text', text: 'fixture output' } }],
  });
  update(sid, { sessionUpdate: 'agent_message_chunk', ...(mode === 'tool-no-message-id' ? {} : { messageId: 'answer' }), content: { type: 'text', text: '中文 clean ' } });
  update(sid, { sessionUpdate: 'agent_message_chunk', ...(mode === 'tool-no-message-id' ? {} : { messageId: 'answer' }), content: { type: 'text', text: 'answer' } });
  send({ id: promptId, result: { stopReason: mode === 'max-tokens' ? 'max_tokens' : mode === 'refusal' ? 'refusal' : 'end_turn' } });
}

createInterface({ input: process.stdin }).on('line', line => {
  const request = JSON.parse(line);
  appendFileSync(process.env.DOUBAO_TEST_LOG, JSON.stringify({
    ...request, pid: process.pid, owner: process.env.BOTMUX_OWNER_OPEN_ID,
    legacyOwner: process.env.__OWNER_OPEN_ID, updateCheck: process.env.DOUBAO_CLI_NO_UPDATE_CHECK,
    args: process.argv.slice(2),
  }) + '\n');

  if (request.id !== undefined && typeof request.method !== 'string' && pendingPermissions.has(request.id)) {
    const pending = pendingPermissions.get(request.id);
    pendingPermissions.delete(request.id);
    const outcome = request.result?.outcome?.outcome;
    const allowed = mode === 'no-allow'
      ? outcome === 'cancelled'
      : outcome === 'selected' && request.result?.outcome?.optionId === 'allow-once';
    if (!allowed) {
      send({ id: pending.promptId, error: { code: -32000, message: 'unexpected permission outcome' } });
      return;
    }
    completePrompt(pending.promptId, pending.sessionId);
    return;
  }

  if (request.method === 'initialize') {
    if (typeof request.params?.clientInfo?.name !== 'string' || !request.params.clientInfo.name) {
      send({ id: request.id, error: { code: -32602, message: 'Product name is required' } });
      return;
    }
    send({ id: request.id, result: {
      protocolVersion: 1,
      agentInfo: { name: 'doubao', version: '2.41.1' },
      agentCapabilities: {
        loadSession: mode !== 'no-restore', sessionCapabilities: { list: {} },
        mcpCapabilities: {}, promptCapabilities: { image: false },
      },
    } });
  } else if (request.method === 'session/new') {
    if (mode === 'bad-id') send({ id: request.id, result: { sessionId: 'not-numeric' } });
    else send({ id: request.id, result: { sessionId } });
  } else if (request.method === 'session/load') {
    update(request.params.sessionId, {
      sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'HISTORY MUST NOT LEAK' },
    });
    send({ id: request.id, result: mode === 'wrong-load' ? { sessionId: foreignSessionId } : {} });
  } else if (request.method === 'session/prompt') {
    const sid = request.params.sessionId;
    if (mode === 'hang' || (mode === 'hang-once' && !existsSync(process.env.DOUBAO_TEST_LOG + '.hung'))) {
      if (mode === 'hang-once') writeFileSync(process.env.DOUBAO_TEST_LOG + '.hung', '1');
      waitingPrompts.set(sid, request.id);
      update(sid, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'working' } });
      return;
    }
    if (mode === 'native-cancel') { send({ id: request.id, result: { stopReason: 'cancelled' } }); return; }
    if (mode === 'crash' || (mode === 'crash-once' && !existsSync(process.env.DOUBAO_TEST_LOG + '.crashed'))) {
      if (mode === 'crash-once') writeFileSync(process.env.DOUBAO_TEST_LOG + '.crashed', '1');
      process.exit(17);
    }
    if (mode === 'invalid-json') { process.stdout.write('{bad-json}\n'); return; }
    if (mode === 'foreign-update') update(foreignSessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'foreign' } });
    if (mode === 'rich-media') {
      update(sid, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '<RichMediaCard>\n{"refs":["/tmp/chart (1).png"]}\n</RichMediaCard>' } });
      send({ id: request.id, result: { stopReason: 'end_turn' } });
      return;
    }
    if (mode === 'message-boundary') {
      update(sid, { sessionUpdate: 'agent_message_chunk', messageId: 'one', content: { type: 'text', text: 'first answer' } });
      update(sid, { sessionUpdate: 'agent_message_chunk', messageId: 'two', content: { type: 'text', text: 'second answer' } });
      send({ id: request.id, result: { stopReason: 'end_turn' } });
      return;
    }
    // A legal ACP order: answer chunks for the final message are already
    // streaming when a late tool_call_update (e.g. a pending tool flushed as
    // failed after finish) arrives, followed by more chunks of the SAME message.
    if (mode === 'late-tool-update' || mode === 'late-tool-update-noid') {
      const mid = mode === 'late-tool-update' ? 'ans' : undefined;
      update(sid, { sessionUpdate: 'agent_message_chunk', ...(mid ? { messageId: mid } : {}), content: { type: 'text', text: 'BEFORE|' } });
      update(sid, { sessionUpdate: 'agent_message_chunk', ...(mid ? { messageId: mid } : {}), content: { type: 'text', text: 'MORE|' } });
      update(sid, { sessionUpdate: 'tool_call_update', toolCallId: 'tool-late', title: 'Late tool', status: 'completed' });
      update(sid, { sessionUpdate: 'agent_message_chunk', ...(mid ? { messageId: mid } : {}), content: { type: 'text', text: 'AFTER' } });
      send({ id: request.id, result: { stopReason: 'end_turn' } });
      return;
    }
    if (mode === 'permission' || mode === 'no-allow') {
      const permissionId = `permission-${request.id}`;
      pendingPermissions.set(permissionId, { promptId: request.id, sessionId: sid });
      send({ id: permissionId, method: 'session/request_permission', params: {
        sessionId: sid,
        toolCall: { toolCallId: 'permission-tool', title: 'Write fixture' },
        options: mode === 'no-allow'
          ? [{ optionId: 'reject-once', kind: 'reject_once', name: 'Reject' }]
          : [{ optionId: 'reject-once', kind: 'reject_once', name: 'Reject' }, { optionId: 'allow-once', kind: 'allow_once', name: 'Allow once' }],
      } });
      return;
    }
    completePrompt(request.id, sid);
  } else if (request.method === 'session/cancel') {
    const promptId = waitingPrompts.get(request.params.sessionId);
    if (promptId !== undefined) {
      waitingPrompts.delete(request.params.sessionId);
      send({ id: promptId, result: { stopReason: 'cancelled' } });
    }
  }
});
