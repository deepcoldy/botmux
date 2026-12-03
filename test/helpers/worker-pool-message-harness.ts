import { readFileSync } from 'node:fs';
import ts from 'typescript';
import { scheduledSessionRun, settleScheduledSessionRun } from '../../src/core/scheduled-send.js';
import { parseScheduledTurnId } from '../../src/core/scheduled-turn-provenance.js';
import { clearWebhookToolCredential, forgetWebhookGitPreDispatchProcesses } from '../../src/core/webhook-tool-credential.js';
import { loadWorkerPoolFunction } from './worker-pool-function-harness.js';

// Execute the pool's actual IPC branches without starting a daemon/fleet.
export function loadWorkerPoolMessageHandlers(names: string[], scope: Record<string, unknown>, asynchronous = false) {
  if (!('config' in scope)) scope.config = { terminalEffortWriteback: false };
  if (!('collectSessionTurnGarbage' in scope)) scope.collectSessionTurnGarbage = () => {};
  if (!('cb' in scope)) scope.cb = {};
  if (!('settleScheduledSessionRun' in scope)) scope.settleScheduledSessionRun = settleScheduledSessionRun;
  // The sliced branches run under a raw `with (scope)`: module-level imports in
  // worker-pool.ts are not in scope, so every free binding the branch references
  // must be injected here. Master's scheduled-run branches call these two.
  if (!('scheduledSessionRun' in scope)) scope.scheduledSessionRun = scheduledSessionRun;
  if (!('parseScheduledTurnId' in scope)) scope.parseScheduledTurnId = parseScheduledTurnId;
  // The turn_terminal branch revokes a webhook turn's per-turn credential and
  // its Git pre-dispatch anchors (PR #4055); these module imports are not in
  // the sliced branch's scope and must be injected like the other free bindings.
  if (!('clearWebhookToolCredential' in scope)) scope.clearWebhookToolCredential = clearWebhookToolCredential;
  if (!('forgetWebhookGitPreDispatchProcesses' in scope)) scope.forgetWebhookGitPreDispatchProcesses = forgetWebhookGitPreDispatchProcesses;
  if (!('settleScheduledRunBinding' in scope)) scope.settleScheduledRunBinding = loadWorkerPoolFunction('settleScheduledRunBinding', scope);
  if (!('scheduledRunTriggerForWorker' in scope)) scope.scheduledRunTriggerForWorker = loadWorkerPoolFunction('scheduledRunTriggerForWorker', scope);
  // PR #4050's turn_terminal branch clears Remote Runner timing via this local
  // worker-pool function; extracted IPC clauses run under a plain `with(scope)`
  // and cannot see module-scope declarations, so wire the real implementation.
  if (!('clearRemoteTurnTiming' in scope)) scope.clearRemoteTurnTiming = loadWorkerPoolFunction('clearRemoteTurnTiming', scope);
  // PR #4408's native_input_consumed / prompt_submitted_input / screen-frame
  // clauses report input identity through observeCapacity. The sliced branch
  // runs under a plain `with(scope)` and cannot see the module-scope function;
  // the function harness resolver supplies its WeakMap/Map containers and
  // flushCapacityObservations. Fixture sessions without a capacity token hit
  // observeCapacity's immediate no-op return.
  if (!('observeCapacity' in scope)) scope.observeCapacity = loadWorkerPoolFunction('observeCapacity', scope);
  const pool = ts.createSourceFile('worker-pool.ts', readFileSync(new URL('../../src/core/worker-pool.ts', import.meta.url), 'utf8'), ts.ScriptTarget.Latest, true);
  const clauses: string[] = [];
  function visit(node: ts.Node) {
    if (ts.isCaseClause(node) && ts.isStringLiteral(node.expression) && names.includes(node.expression.text)) clauses.push(node.getText(pool));
    ts.forEachChild(node, visit);
  }
  visit(pool);
  if (clauses.length !== names.length) throw new Error('pool IPC handler missing');
  const code = ts.transpileModule(`${asynchronous ? 'async ' : ''}function handle(msg: any) { switch (msg.type) { ${clauses.join('\n')} } }`, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None },
  }).outputText;
  return new Function('scope', `with (scope) { ${code}; return handle; }`)(scope);
}

