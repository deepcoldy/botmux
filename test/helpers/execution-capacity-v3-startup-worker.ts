// Native external worker port only: no CLI, tmux, API or Session row.
// Session/runtime/execution identities come only from the actual pool envelopes.
import { appendFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { WorkerSessionEventScope } from '../../src/services/session-event-scope.js';
if (process.env.BOTMUX_FENCED_RUN !== '1' || process.env.BOTMUX_NO_CLAIM !== '1') throw new Error('startup worker requires owned repository fence');
const attemptDir = process.env.BOTMUX_GOAL_ATTEMPT_DIR;
if (!attemptDir) throw new Error('actual attempt binding missing from worker environment');
const trace = join(attemptDir, 'native-capacity-native-worker.ndjson');
const record = (event: Record<string, unknown>) => appendFileSync(trace, JSON.stringify({ pid: process.pid, at: Date.now(), ...event }) + '\n');
let scope: WorkerSessionEventScope | undefined, init: any, announced = false;
function send(event: any) {
  const binding = scope?.currentBinding();
  const execution = event.turnId && scope?.executionForTurn(event.turnId);
  process.send?.(binding && scope ? { ...event, sessionContract: scope.envelope({ bindingId: binding.bindingId, runtime: binding.runtime, ...(execution ? { execution } : {}) }) } : event);
}
function ready() {
  if (announced) return; announced = true;
  send({ type: 'ready', port: 39991, token: 'owned-startup-worker-token' }); // descriptor only; no listener
  send({ type: 'prompt_ready' });
}
record({ type: 'worker_boot', attemptDir });
process.on('disconnect', () => process.exit(0));
process.on('exit', code => record({ type: 'worker_exit', code }));
process.on('SIGINT', () => record({ type: 'worker_sigint' })); // existing pool close owns normal exit
process.on('message', (message: any) => {
  record({ type: 'worker_wire', wire: message });
  if (message.type === 'init' && !init) {
    init = message;
    if (message.sessionContract) {
      scope = new WorkerSessionEventScope(message.sessionContract.session, message.sessionContract.worker);
      const binding = scope.beginRuntime(undefined, `owned-native:${process.pid}`); scope.enterRuntime(binding);
      send({ type: 'runtime_binding_started', bindingId: binding.bindingId });
      send({ type: 'runtime_binding', bindingId: binding.bindingId, identity: { backend: 'pty', physicalId: `owned-native:${process.pid}`, proof: 'owned-child' } });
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
    record({ type: 'native_input', attemptId: message.turnId, content: message.content, execution: message.sessionCommand?.execution });
    send({ type: 'native_input_consumed', turnId: message.turnId });
    const content = JSON.stringify({ passed: true });
    writeFileSync(join(process.env.BOTMUX_GOAL_OUTPUT_DIR!, 'result.json'), content);
    writeFileSync(process.env.BOTMUX_GOAL_MANIFEST_PATH!, JSON.stringify({ schemaVersion: 1, status: 'ok', summary: 'owned native external result',
      files: [{ name: 'result', path: 'result.json', kind: 'json', bytes: Buffer.byteLength(content), sha256: createHash('sha256').update(content).digest('hex'), mime: 'application/json' }] }));
    send({ type: 'final_output', content: 'owned native external result', lastUuid: 'owned', turnId: message.turnId });
  }
  if (message.type === 'close') { record({ type: 'physical_exit_requested' }); setImmediate(() => process.exit(0)); }
});
