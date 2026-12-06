// External worker port only. No CLI, tmux, service or ordinary Session row.
// Copied from lifecycle-fake-worker; only terminal manifest/cancel I/O varies.
import { appendFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { WorkerSessionEventScope } from '../src/services/session-event-scope.js';
let scope: WorkerSessionEventScope | undefined; let init: any; let announced = false;
const trace = process.env.PROBE_NATIVE_TRACE_PATH!;
function send(event: any) {
  const binding = scope?.currentBinding();
  process.send?.(binding && scope ? { ...event, sessionContract: scope.envelope({ bindingId: binding.bindingId, runtime: binding.runtime, ...(event.turnId && scope.executionForTurn(event.turnId) ? { execution: scope.executionForTurn(event.turnId) } : {}) }) } : event);
}
function ready() { if (announced) return; announced = true; send({ type: 'ready', port: 39991, token: 'synthetic-worker-token' }); send({ type: 'prompt_ready' }); }
process.on('disconnect', () => process.exit(0));
process.on('SIGINT', () => { /* existing cancel close message owns normal exit */ });
process.on('message', (message: any) => {
  if (message.type === 'init' && !init) {
    init = message;
    if (message.sessionContract) {
      scope = new WorkerSessionEventScope(message.sessionContract.session, message.sessionContract.worker);
      const binding = scope.beginRuntime(undefined, `private-native:${process.pid}`); scope.enterRuntime(binding);
      send({ type: 'runtime_binding_started', bindingId: binding.bindingId });
      send({ type: 'runtime_binding', bindingId: binding.bindingId, identity: { backend: 'pty', physicalId: `private-native:${process.pid}`, proof: 'private-child' } });
    } else ready();
  }
  if (message.type === 'runtime_contract_assigned') {
    scope?.assign(message.bindingId, message.runtime);
    for (const execution of message.executions ?? []) scope?.rememberExecution(execution);
    for (const state of message.admissionStates ?? []) scope?.noteAdmission(state);
    ready();
  }
  if (message.type === 'raw_input') {
    if (message.sessionCommand?.execution) scope?.rememberExecution(message.sessionCommand.execution);
    appendFileSync(trace, JSON.stringify({ type: 'native_input', pid: process.pid, attemptId: message.turnId, attemptDir: process.env.BOTMUX_GOAL_ATTEMPT_DIR, content: message.content, ack: false, at: Date.now() }) + '\n');
    if (process.env.PROBE_CRASH_ON_ATTEMPT && message.turnId.includes(process.env.PROBE_CRASH_ON_ATTEMPT)) {
      process.send?.({ type: 'probe_native_received', attemptId: message.turnId }); return;
    }
    const outputDir = process.env.BOTMUX_GOAL_OUTPUT_DIR!;
    const content = JSON.stringify({ done: true }); writeFileSync(join(outputDir, 'result.json'), content);
    const verdict = process.env.SETTLEMENT_VERDICT;
    const manifest = verdict === 'failed' || verdict === 'blocked'
      ? { schemaVersion: 1, status: 'fail', summary: 'private terminal failure', files: [], error: { code: 'SETTLEMENT_NATIVE_FAILURE', message: 'external worker failure', retryable: verdict === 'blocked' } }
      : { schemaVersion: 1, status: 'ok', summary: 'private external worker result', files: [{ name: 'result', path: 'result.json', kind: 'json', bytes: Buffer.byteLength(content), sha256: createHash('sha256').update(content).digest('hex'), mime: 'application/json' }] };
    writeFileSync(process.env.BOTMUX_GOAL_MANIFEST_PATH!, JSON.stringify(manifest));
    // No native ACK: the independent native receipt remains UNKNOWN at sender.
    send({ type: 'final_output', content: 'external private result', lastUuid: 'private', turnId: message.turnId });
  }
  if (message.type === 'close') {
    appendFileSync(trace, JSON.stringify({ type: 'physical_exit_requested', pid: process.pid, at: Date.now() }) + '\n');
    setImmediate(() => process.exit(0));
  }
});
