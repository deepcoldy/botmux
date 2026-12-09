import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { config } from '../../src/config.js';
import { registerBot } from '../../src/bot-registry.js';
import * as store from '../../src/services/session-store.js';
import { runWorkflow } from '../../src/workflows/v3/runtime.js';
import { createBotmuxExecutionCapacityPort } from '../../src/workflows/v3/botmux-execution-capacity.js';
import { createBotmuxAttemptLeaseProvider } from '../../src/workflows/v3/botmux-attempt-lease.js';
import { loadAuthorizedV3Run } from '../../src/workflows/v3/run-envelope.js';
import { readJournal } from '../../src/workflows/v3/journal.js';
import { reconcileV3PendingGates } from '../../src/workflows/v3/daemon-run.js';
if (process.env.BOTMUX_FENCED_RUN !== '1') throw new Error('owned fence required');
const spec = JSON.parse(readFileSync(process.argv[2], 'utf8'));
registerBot({ larkAppId: spec.app, larkAppSecret: '', apiOnly: true, cliId: 'codex', executionConcurrency: { enabled: !spec.disabled, totalPerBot: 1, defaultPerInitiator: 10 } });
store.init(spec.app);
const runDir = join(spec.baseDir, spec.runId), journal = join(runDir, 'journal.ndjson');
const loaded = loadAuthorizedV3Run(runDir);
const { parseFrozenBotSnapshots } = await import('../../src/workflows/v3/bot-resolve.js');
const snapshots = parseFrozenBotSnapshots(loaded.botSnapshots, loaded.dag);
const provider = createBotmuxAttemptLeaseProvider();
const local = createBotmuxExecutionCapacityPort(spec.app, { leaseProvider: provider });
let calls = 0;
const pausePrefix = async (g: any) => {
  process.send?.({ kind: 'prefix', grant: g, sqlite: join(store.sessionStoreSqliteDir(spec.app), 'sessions.db'), journal: readJournal(journal) });
  await new Promise<void>(resolve => { if (spec.stage === 'seed-failure') process.on('message', (m: any) => { if (m?.kind === 'release-prefix') resolve(); }); });
};
const capacity = spec.stage.startsWith('seed') ? { ...local, async reserve(p: any, signal?: AbortSignal) {
  const g = await local.reserve(p, signal);
  if (spec.stage === 'seed-reserve') await pausePrefix(g);
  return g;
}, async createIntent(g: any) {
  await local.createIntent(g);
  // Pause only delivery of the real committed create result; owner exits before any lease.
  await pausePrefix(g);
}, async failUnexecuted(g: any, reason: string) {
  try { return await local.failUnexecuted(g, reason); }
  catch (error) {
    if (spec.stage !== 'seed-failure') throw error;
    process.send?.({ kind: 'rollback-fault', error: String(error) });
    return await new Promise<any>(() => {}); // withhold only the real SQL exception before owner exit
  }
} } : undefined;
process.on('message', (m: any) => { if (m?.kind === 'owned-exit') process.exit(0); });
const recovery = reconcileV3PendingGates(spec.baseDir, spec.app);
const outcome = await runWorkflow(loaded.dag, { ...(capacity ? { executionCapacity: capacity } : {}), attemptLeaseProvider: provider,
  resolveBotSnapshot: selector => snapshots.get(selector ?? '')!,
  runNode: async () => { calls++; throw new Error('COLD forbidden cancelled input replay'); },
  validateManifest: async () => { throw new Error('COLD forbidden manifest'); },
}, { baseDir: spec.baseDir, authorizedArtifacts: true, frozenBotSnapshots: snapshots, chatBinding: loaded.envelope.chatBinding });
writeFileSync(spec.output, JSON.stringify({ outcome, calls, recovery, ledger: store.readExecutionCapacityState(spec.app), journal: readJournal(journal), dataDir: config.session.dataDir }, null, 2));
process.exit(0);
