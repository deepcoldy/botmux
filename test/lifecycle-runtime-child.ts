// Production shared runtime + production pool; only external worker port fake.
import { appendFileSync, chmodSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { registerBot } from '../src/bot-registry.js';
import * as store from '../src/services/session-store.js';
import { runWorkflow } from '../src/workflows/v3/shared-node-runtime.js';
import { createEphemeralPool } from '../src/workflows/v3/ephemeral-pool.js';
import { createRemoteExecutionCapacityPort } from '../src/workflows/v3/execution-capacity-ipc.js';
import { createBotmuxAttemptLeaseProvider } from '../src/workflows/v3/botmux-attempt-lease.js';
import { readAndValidateManifest } from '../src/workflows/v3/manifest.js';
import { validateDag } from '../src/workflows/v3/dag.js';
import { spawnTsScript } from './helpers/ts-runner.js';
const spec = JSON.parse(readFileSync(process.argv[2]!, 'utf8'));
registerBot({ larkAppId: spec.source, larkAppSecret: '', apiOnly: true, cliId: 'claude-code', executionConcurrency: { enabled: false } });
registerBot({ larkAppId: spec.receiver, larkAppSecret: '', apiOnly: true, cliId: 'claude-code', executionConcurrency: { enabled: !spec.policyOff, totalPerBot: 1, defaultPerInitiator: 10 } });
store.init(spec.source);
if (spec.faultEvent) (globalThis as any).__botmuxProbeAfterDurableAppend = (path: string, event: any) => {
  if (event.type !== spec.faultEvent || event.attemptId !== spec.attemptId) return;
  appendFileSync(spec.faultTrace, JSON.stringify({ kind: 'durable_append_return_boundary', event, path, action: spec.faultAction, at: Date.now() }) + '\n');
  if (spec.faultAction === 'next_write_eacces') chmodSync(path, 0o400);
  else process.exit(77);
};
const children: any[] = [];
const capacity = createRemoteExecutionCapacityPort({ daemon: spec.daemon, secret: spec.secret });
const pool = createEphemeralPool({ executionCapacity: capacity, resolveLarkAppSecret: () => 'synthetic-private-secret', workerPath: process.cwd(), quiesceMs: 1, manifestPollMs: 10, manifestSettleMs: 1,
  factory: { spawn(opts) {
    const child = spawnTsScript(join(process.cwd(), 'test/lifecycle-fake-worker.ts'), [], { cwd: process.cwd(), env: { ...opts.env, PROBE_NATIVE_TRACE_PATH: spec.nativeTrace, ...(spec.launch ? { PROBE_CRASH_ON_ATTEMPT: spec.crashMatch } : {}) }, stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
    children.push(child); child.stdout?.on('data', chunk => process.stdout.write(chunk)); child.stderr?.on('data', chunk => process.stderr.write(chunk));
    child.on('message', (event: any) => { if (spec.launch && event.type === 'probe_native_received') process.exit(78); });
    return { send: (message: unknown) => child.send(message as never), on: (event: any, callback: any) => child.on(event, callback), kill: (signal?: NodeJS.Signals) => child.kill(signal), get pid() { return child.pid; }, stdout: child.stdout, stderr: child.stderr } as any;
  } } });
try {
  const outcome = await runWorkflow(validateDag(spec.dag), { runNode: pool.runNode, resolveBotSnapshot: selector => spec.snapshots[selector ?? ''], attemptLeaseProvider: createBotmuxAttemptLeaseProvider(), executionCapacity: capacity, validateManifest: async (path, dir) => { try { return { ok: true, manifest: await readAndValidateManifest(path, dir) }; } catch (error) { return { ok: false, problems: [String(error)] }; } } }, { baseDir: spec.baseDir, authorizedArtifacts: true, frozenBotSnapshots: new Map(Object.entries(spec.snapshots)) as any, chatBinding: { larkAppId: spec.source, chatId: 'private-origin' }, perBotConcurrency: 2, perCliConcurrency: 2 });
  console.log('LIFECYCLE_RUNTIME_OUTCOME', JSON.stringify(outcome));
} catch (error) { console.log('LIFECYCLE_RUNTIME_ERROR', String(error)); process.exitCode = 79; }
// Preserve receiver completion's asynchronous work for its first actual HTTP.
await new Promise(resolve => setTimeout(resolve, 300));
