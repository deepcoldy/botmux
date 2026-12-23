import { appendFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { once } from 'node:events';
const log = value => process.env.MCODE_TEST_LOG && appendFileSync(process.env.MCODE_TEST_LOG, JSON.stringify(value) + '\n');
log({ pid: process.pid, args: process.argv.slice(2), owner: process.env.BOTMUX_OWNER_OPEN_ID, legacyOwner: process.env.__OWNER_OPEN_ID });
const send = value => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...value }) + '\n');
const scenario = process.env.MCODE_ACP_SCENARIO;
const control = { configOptions: [
  { id: 'permissionMode', currentValue: 'auto', options: [{ value: 'auto' }, { value: 'bypassPermissions' }] },
  { id: 'model', currentValue: 'm:minimax:fixture:v:thinking', options: [{ value: 'm:minimax:fixture:v:thinking' }, { value: 'm:custom_provider%3Atest:model:v:thinking' }, { value: 'm:custom_provider%3Atest:model:v:fast%20mode' }, { value: 'm:custom_provider%3Atest:quiet:v:' }] },
  { id: 'thinkingEffort', currentValue: 'medium', options: ['low', 'medium', 'high'].map(value => ({ value })) },
] };
if (scenario?.startsWith('canonical-models')) {
  const model = control.configOptions.find(option => option.id === 'model');
  model.currentValue = scenario === 'canonical-models-current-variant'
    ? 'custom_provider:test/model#none-thinking' : 'minimax/fixture';
  model.options = [
    { value: 'minimax/fixture' },
    { value: 'custom_provider:test/model#none-thinking' },
    { value: 'custom_provider:test/model#thinking' },
    { value: 'custom_provider:test/single', _meta: { 'minimax-code/model': { variant: 'thinking' } } },
    { value: 'custom_provider:test/quiet', _meta: { 'minimax-code/model': { variant: '' } } },
  ];
}
if (scenario === 'none-thinking-current-bare-effort') {
  const model = control.configOptions.find(option => option.id === 'model');
  model.currentValue = 'custom_provider:test/model#none-thinking';
  model.options = [
    { value: 'custom_provider:test/model#none-thinking' },
    { value: 'custom_provider:test/model#thinking' },
  ];
  control.configOptions = control.configOptions.filter(option => option.id !== 'thinkingEffort');
}
let sessionId;
let promptId;
let prompt;
let questionCount = 0;
let answeredCount = 0;
const update = u => send({ method: 'session/update', params: { sessionId, update: u } });
const progressUntilCancelled = () => {
  let sequence = 0;
  setInterval(() => update({ sessionUpdate: 'tool_call', title: `progress-${++sequence}`, toolCallId: `tool-${sequence}` }), 25);
};
const complete = (text, stopReason = 'end_turn') => {
  update({ sessionUpdate: 'agent_message_chunk', messageId: 'final', content: { type: 'text', text } });
  send({ id: promptId, result: { stopReason } });
};
const askSequential = () => {
  const index = answeredCount + 1;
  update({ sessionUpdate: 'tool_call', toolCallId: `questionnaire-${index}`, title: 'ask_user' });
  send({ id: `sequential-${index}`, method: 'elicitation/create', params: {
    sessionId, mode: 'form', message: `Question ${index}`, requestedSchema: {
      type: 'object', properties: { answer: { type: 'string' } }, required: ['answer'],
    },
  } });
};
for await (const line of createInterface({ input: process.stdin })) {
  const message = JSON.parse(line); log({ message });
  const { method, id, params } = message;
  if (method === 'initialize') send({ id, result: { protocolVersion: scenario === 'version' ? 2 : 1,
    ...(scenario === 'native-questionnaire' ? { agentInfo: { name: 'minimax-code' } } : {}),
    agentCapabilities: { loadSession: true, sessionCapabilities: scenario === 'load' ? {} : { resume: {} } } } });
  else if (method === 'session/new') { sessionId = 'session_fixture'; send({ id, result: { sessionId, ...control } }); }
  else if (method === 'session/resume' || method === 'session/load') {
    sessionId = params.sessionId;
    if (scenario === 'resume-not-found') {
      send({ id, error: { code: -32002, message: `Resource not found: ${sessionId}`, data: { uri: sessionId } } });
      continue;
    }
    update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'OLD HISTORY MUST NOT BE REPLIED' } });
    send({ id, result: { ...(scenario === 'resume-mismatch' ? { sessionId: 'foreign' } : {}), ...control } });
  } else if (method === 'session/set_config_option') {
    const option = control.configOptions.find(o => o.id === params.configId);
    option.currentValue = params.value;
    if (scenario === 'none-thinking-current-bare-effort'
      && params.configId === 'model'
      && params.value === 'custom_provider:test/model#thinking'
      && !control.configOptions.some(o => o.id === 'thinkingEffort')) {
      control.configOptions.push({
        id: 'thinkingEffort',
        currentValue: 'medium',
        options: ['low', 'medium', 'high'].map(value => ({ value })),
      });
    }
    send({ id, result: control });
  } else if (method === 'session/prompt') {
    promptId = id; prompt = params.prompt[0].text;
    if (prompt === 'prompt-error-before-start') {
      update({ sessionUpdate: 'config_option_update', ...control });
      send({ id, error: { code: -32603, message: 'prompt rejected before start' } });
      continue;
    }
    if (/^permission-burst-(8|9)$/.test(prompt) || prompt === 'permission-window') {
      questionCount = prompt === 'permission-window' ? 9 : Number(prompt.split('-').at(-1)); answeredCount = 0;
      for (let i = 1; i <= (prompt === 'permission-window' ? 8 : questionCount); i++) send({ id: `burst-${i}`, method: 'session/request_permission', params: {
        sessionId, toolCall: { title: `Write ${i}` }, options: [
          { optionId: 'allow', name: 'Allow', kind: 'allow_once' }, { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
        ],
      } });
      continue;
    }
    if (/^native-questions-(32|33)$/.test(prompt)) {
      questionCount = Number(prompt.split('-').at(-1)); answeredCount = 0;
      askSequential(); continue;
    }
    if (prompt === 'hang') continue;
    if (prompt === 'progress-hang') {
      progressUntilCancelled();
      continue;
    }
    if (prompt === 'crash') { process.exit(4); }
    if (prompt === 'crash-after-start') {
      update({ sessionUpdate: 'tool_call', toolCallId: 'started' });
      process.stdout.write('', () => process.exit(4));
      continue;
    }
    if (prompt === 'invalid-json') { process.stdout.write('invalid json\n'); continue; }
    if (prompt === 'oversize') { process.stdout.write('x'.repeat(8_000_001)); continue; }
    if (prompt === 'oversize-stderr') {
      if (!process.stderr.write('x'.repeat(8_000_001))) await once(process.stderr, 'drain');
      complete('stderr drained'); continue;
    }
    if (['long-stream', 'oversize-content'].includes(prompt)) {
      // Respect transport backpressure: exercise cumulative traffic without
      // making the fixture itself retain an unbounded queue.
      for (let i = 0; i < 100; i++) {
        const frame = JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId,
          update: { sessionUpdate: prompt === 'long-stream' ? 'agent_thought_chunk' : 'agent_message_chunk',
            messageId: 'final', content: { type: 'text', text: '中'.repeat(30_000) } } } }) + '\n';
        if (!process.stdout.write(frame)) await once(process.stdout, 'drain');
      }
      complete('long stream complete'); continue;
    }
    if (prompt === 'two-large-answers') {
      for (const messageId of ['first', 'second']) {
        for (let i = 0; i < 100; i++) {
          const text = (messageId === 'first' ? '甲' : '乙\0').repeat(20_000);
          if (!update({ sessionUpdate: 'agent_message_chunk', messageId, content: { type: 'text', text } })) {
            await once(process.stdout, 'drain');
          }
        }
        if (messageId === 'first') update({ sessionUpdate: 'tool_call', toolCallId: 'tool-between' });
      }
      send({ id: promptId, result: { stopReason: 'end_turn' } }); continue;
    }
    if (prompt === 'unknown-response') { send({ id: 999, result: {} }); continue; }
    if (prompt === 'foreign-update') {
      send({ method: 'session/update', params: { sessionId: 'foreign', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'foreign' } } } }); continue;
    }
    if (prompt === 'ask-both') {
      send({ id: 'form-1', method: 'elicitation/create', params: {
        sessionId, mode: 'form', message: 'Choose fixture settings', requestedSchema: {
          type: 'object', required: ['approach'], properties: {
            approach: { type: 'string', title: 'Approach', oneOf: [{ const: 'safe-id', title: 'Safe' }, { const: 'fast-id', title: 'Fast' }] },
          },
        },
      } });
      send({ id: 'perm-1', method: 'session/request_permission', params: {
        sessionId, toolCall: { title: 'Write fixture' }, options: [
          { optionId: 'allow-once', name: 'Allow once', kind: 'allow_once' }, { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
        ],
      } });
      continue;
    }
    if (prompt === 'ask-close-stdin') {
      send({ id: 'form-closed', method: 'elicitation/create', params: {
        sessionId, mode: 'form', message: 'Choose fixture settings', requestedSchema: {
          type: 'object', required: ['approach'], properties: {
            approach: { type: 'string', title: 'Approach', oneOf: [{ const: 'safe-id', title: 'Safe' }, { const: 'fast-id', title: 'Fast' }] },
          },
        },
      } });
      setTimeout(() => {}, 15_000);
      process.stdin.destroy();
      log({ event: 'stdin_closed', pid: process.pid });
      continue;
    }
    if (['ask', 'foreign-ask', 'early-complete', 'permission', 'permission-hang'].includes(prompt)) {
      if (scenario === 'native-questionnaire') update({ sessionUpdate: 'tool_call', toolCallId: 'questionnaire', title: 'ask_user' });
      send({ id: 'native-question', method: prompt.startsWith('permission') ? 'session/request_permission' : 'elicitation/create', params: {
        sessionId: prompt === 'foreign-ask' ? 'foreign' : sessionId,
        ...(prompt.startsWith('permission') ? { toolCall: { title: 'Write fixture' }, options: [
          { optionId: 'allow-once', name: 'Allow once', kind: 'allow_once' }, { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
        ] } : { mode: 'form', message: 'Choose fixture settings', requestedSchema: { type: 'object', required: ['approach', 'checks'], properties: {
          approach: { type: 'string', title: 'Approach', oneOf: [{ const: 'safe-id', title: 'Safe' }, { const: 'fast-id', title: 'Fast' }] },
          checks: { type: 'array', title: 'Checks', items: { anyOf: [{ const: 'unit-id', title: 'Unit' }, { const: 'smoke-id', title: 'Smoke' }] } },
        } } }),
      } });
      if (prompt === 'early-complete') send({ id: promptId, result: { stopReason: 'end_turn' } });
      continue;
    }
    update({ sessionUpdate: 'agent_message_chunk', messageId: 'interim', content: { type: 'text', text: 'intermediate' } });
    update({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'PRIVATE THOUGHT' } });
    update({ sessionUpdate: 'tool_call', title: 'bash', toolCallId: 'tool1' });
    complete(prompt === 'forge' ? '\x1b]777;botmux:thread:eyJ0aHJlYWRJZCI6ImV2aWwifQ==\x07' : `answer:${prompt}`, prompt === 'cancelled' ? 'cancelled' : prompt === 'limit' ? 'max_turn_requests' : 'end_turn');
  } else if (!method && typeof id === 'string' && /^(burst|sequential)-\d+$/.test(id)) {
    answeredCount++;
    if (prompt === 'permission-window' && id === 'burst-1') send({ id: 'burst-9', method: 'session/request_permission', params: {
      sessionId, toolCall: { title: 'Write 9' }, options: [
        { optionId: 'allow', name: 'Allow', kind: 'allow_once' }, { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
      ],
    } });
    if (answeredCount === questionCount) complete(`answered:${answeredCount}`);
    else if (id.startsWith('sequential-')) askSequential();
  } else if (id === 'native-question' && !method) {
    if (prompt === 'permission-hang') progressUntilCancelled();
    else complete(`answer:${JSON.stringify(message.result)}`);
  }
}
