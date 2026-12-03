import './helpers/require-fenced-data-dir.js';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { spawnTsScript } from './helpers/ts-runner.js';
import { makeManualCliRunEnvelope, artifactRef, publishRunEnvelopeOnce } from '../src/workflows/v3/run-envelope.js';
import { serializeFrozenBotSnapshots } from '../src/workflows/v3/bot-resolve.js';
import { appendEventDurable, readJournal } from '../src/workflows/v3/journal.js';
import { openDatabaseSyncOrThrow } from '../src/services/sqlite-compat.js';
import { reconcileV3PendingGates } from '../src/workflows/v3/daemon-run.js';
const sleep = (ms: number) => new Promise<void>(r => setTimeout(r, ms));
for (const cut of ['create', 'reserve', 'failure'] as const) for (const disabled of [false, true]) it(`COLD-NODISPATCH-${cut}-policy-${disabled ? 'off' : 'on'}: fresh facade discovers cancelled real scheduler prefix without replay`, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cold-recovery-')); const app = 'cold_recovery_local', runId = 'cold-recovery'; const baseDir = join(dir, 'runs'), runDir = join(baseDir, runId); mkdirSync(runDir, { recursive: true });
  const env = { ...process.env, SESSION_DATA_DIR: dir, BOTMUX_GLOBAL_CONFIG_FILE: join(dir, 'global.json') }; writeFileSync(env.BOTMUX_GLOBAL_CONFIG_FILE, '{}');
  writeFileSync(join(runDir, 'dag.json'), JSON.stringify({ runId, nodes: [{ id: 'work', type: 'goal', bot: 'target', goal: 'original cancelled exact input', depends: [], inputs: [] }] }));
  writeFileSync(join(runDir, 'bots.snapshot.json'), JSON.stringify(serializeFrozenBotSnapshots(new Map([['target', { larkAppId: app, cliId: 'codex', workingDir: dir }]]))));
  publishRunEnvelopeOnce(runDir, makeManualCliRunEnvelope({ runId, createdAt: new Date().toISOString(), authorizedAt: new Date().toISOString(), chatBinding: { larkAppId: app, chatId: 'oc_cold_recovery' }, artifacts: { dag: artifactRef(runDir, 'dag.json'), botSnapshots: artifactRef(runDir, 'bots.snapshot.json') } }));
  const children: any[] = [], joins: Promise<number | null>[] = [];
  const launch = (stage: string, off = false) => { const spec = join(dir, `${stage}.json`), output = join(dir, `${stage}-result.json`); writeFileSync(spec, JSON.stringify({ app, runId, baseDir, stage, disabled: off, output }));
    const child = spawnTsScript(join(process.cwd(), 'test/helpers/execution-capacity-cold-runtime.ts'), [spec], { cwd: process.cwd(), env, stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
    let stderr = ''; child.stdout!.resume(); child.stderr!.on('data', b => stderr += String(b)); const done = new Promise<number | null>(resolve => child.once('close', resolve)); children.push(child); joins.push(done); return { child, done, output, stderr: () => stderr }; };
  try {
    const seed = launch(cut === 'create' ? 'seed' : `seed-${cut}`);
    const prefix: any = await new Promise((resolve, reject) => { const timer = setTimeout(() => reject(new Error(`seed prefix bound ${seed.stderr()}`)), 10000); seed.child.on('message', m => { if ((m as any)?.kind === 'prefix') { clearTimeout(timer); resolve(m); } }); });
    const journal = join(runDir, 'journal.ndjson');
    expect(prefix.journal.filter((e: any) => ['nodeDispatched', 'nodeWorkerFenceArmed'].includes(e.type))).toEqual([]);
    const request = join(runDir, 'work#001/attempts/001/execution-capacity-request.json'), digest = createHash('sha256').update(readFileSync(request)).digest('hex');
    const writer = cut === 'failure' ? openDatabaseSyncOrThrow(prefix.sqlite) : undefined;
    try {
      writer?.exec(`CREATE TRIGGER cold_release_fault BEFORE UPDATE ON executing_session_capacity WHEN instr(OLD.value, '${prefix.grant.token}') > 0 AND instr(NEW.value, '${prefix.grant.token}') = 0 BEGIN SELECT RAISE(ABORT, 'COLD_RELEASE_FAULT'); END`);
      appendEventDurable(journal, { type: 'runCancelRequested', cancelRequestId: 'cold-recovery-cancel', by: 'fixture-controller' });
      if (cut === 'failure') {
        const fault = new Promise<any>((resolve, reject) => { const timer = setTimeout(() => reject(new Error('real cold fault cut not reached')), 5000); seed.child.on('message', (m: any) => { if (m?.kind === 'rollback-fault') { clearTimeout(timer); resolve(m); } }); });
        seed.child.send({ kind: 'release-prefix' });
        expect((await fault).error).toMatch(/COLD_RELEASE_FAULT/);
        const duty = join(runDir, 'work#001/attempts/001', `execution-capacity-rollback-${createHash('sha256').update(prefix.grant.token).digest('hex')}.json`);
        expect(existsSync(duty), 'actual failed caller must publish rollback before owner exit').toBe(true);
        expect(JSON.parse(readFileSync(duty, 'utf8'))).toMatchObject({ status: 'pending', grant: prefix.grant });
      }
      seed.child.send({ kind: 'owned-exit' }); expect(await seed.done).toBe(0);
    } finally { writer?.exec('DROP TRIGGER IF EXISTS cold_release_fault'); writer?.close(); }
    const sql = openDatabaseSyncOrThrow(prefix.sqlite, { readOnly: true });
    try { expect(JSON.parse((sql.prepare('SELECT value FROM executing_session_capacity WHERE id=1').get() as any).value).records[prefix.grant.subjectId].token).toBe(prefix.grant.token); } finally { sql.close(); }
    const cold = launch('recover', disabled); expect(await Promise.race([cold.done, sleep(10000).then(() => cold.stderr() || 'timeout')])).toBe(0);
    const result = JSON.parse(readFileSync(cold.output, 'utf8'));
    expect(result.outcome).toMatchObject({ reason: 'terminal', runStatus: 'cancelled' }); expect(result.calls).toBe(0);
    expect(result.ledger.records[prefix.grant.subjectId].token, 'cold real facade must settle undispatched original').toBeUndefined();
    expect(result.ledger.records[prefix.grant.subjectId].history).toMatchObject([{ id: prefix.grant.requestId, outcome: 'not_started' }]);
    expect(createHash('sha256').update(readFileSync(request)).digest('hex')).toBe(digest);
    expect(readJournal(journal).filter(e => ['nodeDispatched', 'nodeWorkerFenceArmed', 'nodeAttemptDrained'].includes(e.type))).toEqual([]);
  } finally { for (const c of children) if (c.exitCode === null) c.kill('SIGKILL'); await Promise.all(joins); rmSync(dir, { recursive: true, force: true }); }
}, 25000);
it('DAEMON-terminal-undispatched: cold scan retains a cancelled preparation duty but skips a clean terminal control', () => {
  const base = mkdtempSync(join(tmpdir(), 'cold-daemon-'));
  try {
    for (const enrolled of [false, true]) {
      const runId = enrolled ? 'enrolled' : 'clean', dir = join(base, runId); mkdirSync(dir);
      writeFileSync(join(dir, 'dag.json'), JSON.stringify({ runId, nodes: [{ id: 'work', type: 'goal', goal: 'cancelled before dispatch' }] }));
      writeFileSync(join(dir, 'bots.snapshot.json'), JSON.stringify(serializeFrozenBotSnapshots(new Map([['', { larkAppId: 'cold_daemon', cliId: 'codex', workingDir: base }]]))));
      publishRunEnvelopeOnce(dir, makeManualCliRunEnvelope({ runId, createdAt: new Date().toISOString(), authorizedAt: new Date().toISOString(), chatBinding: { larkAppId: 'cold_daemon', chatId: 'oc_cold' }, artifacts: { dag: artifactRef(dir, 'dag.json'), botSnapshots: artifactRef(dir, 'bots.snapshot.json') } }));
      const journal = join(dir, 'journal.ndjson'); appendEventDurable(journal, { type: 'runStarted', runId }); appendEventDurable(journal, { type: 'runCancelRequested', cancelRequestId: 'cancel', by: 'fixture' }); appendEventDurable(journal, { type: 'runCancelled', cancelRequestId: 'cancel', by: 'fixture' });
      if (enrolled) {
        // Preparation is the real durable producer; no invented ledger grant.
        const attemptDir = join(dir, 'work#001/attempts/001');
        prepareExecutionCapacityRequest({ receiverBot: 'cold_daemon', runId, attemptId: 'work#001/attempts/001', attemptDir, input: 'cancelled before dispatch', snapshot: { runDir: dir } });
      }
    }
    const recovered = reconcileV3PendingGates(base, 'cold_daemon'); expect(recovered.find(r => r.runId === 'enrolled')).toMatchObject({ resume: true, repost: [] }); expect(recovered.find(r => r.runId === 'clean')).toBeUndefined();
  } finally { rmSync(base, { recursive: true, force: true }); }
});
import { prepareExecutionCapacityRequest } from '../src/workflows/v3/execution-capacity-preparation.js';
