// TEST-OWNED process: opens the real production store on a second connection.
// It never starts a daemon/CLI, selects a fake winner, or writes outside fences.
import './require-fenced-data-dir.js';
import { randomUUID } from 'node:crypto';
import { realpathSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { config } from '../../src/config.js';
import * as store from '../../src/services/session-store.js';
import * as capacity from '../../src/services/execution-capacity.js';
import { readWorkerProcessStart } from '../../src/core/session-worker-identity.js';

if (process.env.BOTMUX_FENCED_RUN !== '1' || process.env.BOTMUX_NO_CLAIM !== '1') {
  throw new Error('post-fence child requires repository fenced-run and no-claim');
}
const args = JSON.parse(process.argv[2]);
if (args.mode === 'hold') {
  if (!process.send) throw new Error('owned hold requires IPC');
  process.on('message', () => {});
  process.send({ type: 'capacity-postfence-alive', pid: process.pid, procStart: readWorkerProcessStart(process.pid) });
} else {
  store.init(args.botId);
  const file = realpathSync(join(store.sessionStoreSqliteDir(args.botId, config.session.dataDir), 'sessions.db'));
  const read = () => store.readExecutionCapacityState(args.botId)!.records[args.sessionId];
  const before = read();
  if (before.token !== args.token) throw new Error('second store lost exact fixture token');
  let result: unknown = null, error: string | undefined;
  if (args.mode === 'fence') {
    result = capacity.beginExecutionCapacityRecovery(args.botId, args.sessionId, args.receipt, args.bootId) ?? null;
  } else if (args.mode === 'advance') {
    if (args.field === 'sessionBackend') {
      const row = store.getOwnedSession(args.sessionId)!;
      row.persistentBackendTarget = { ...row.persistentBackendTarget!, socketName: 'recovery-new-backend-socket' } as any;
      store.updateSession(row);
    } else {
      // Change one semantic field only. The production central writer also
      // advances its internal revision exactly once (never suppressed here).
      store.mutateExecutionCapacity(args.botId, (state, rows) => {
        const record = state.records[args.sessionId];
        switch (args.field) {
          case 'token': {
            record.token = randomUUID();
            // Token is also a projected field: commit the same one-field
            // advance there, rather than seeding an inconsistent fixture.
            const row = rows.get(args.sessionId);
            if (row?.executionCapacity) row.executionCapacity.token = record.token;
            break;
          }
          case 'ownerEpoch': record.ownerEpoch = randomUUID(); break;
          case 'revision': record.revision = (record.revision ?? 0) + 1; break;
          case 'generation': record.workerGeneration = args.value; break;
          case 'pid': record.workerPid = args.value; break;
          case 'procStart': record.workerProcStart = args.value; break;
          case 'backendKey': record.recoveryFence = { ...record.recoveryFence!, backendKey: 'recovery-new-external-target' }; break;
          case 'spawnIntent': record.spawnAttempted = true; break;
          default: throw new Error('unknown one-field production-store advance');
        }
      });
    }
  } else if (args.mode === 'old-operation') {
    const r = args.receipt;
    try {
      switch (args.operation) {
        case 'spawn': result = capacity.markExecutionCapacitySpawn(args.botId, args.sessionId, r.token, args.generation, r.ownerEpoch); break;
        case 'bind': result = capacity.bindExecutionCapacityWorker(args.botId, args.sessionId, r.token, args.generation, { pid: args.pid, procStart: args.procStart }, r.ownerEpoch); break;
        case 'dispatch': result = capacity.markExecutionCapacityDispatch(args.botId, args.sessionId, r.token, args.requestId, args.generation, { pid: args.pid, procStart: args.procStart, ownerEpoch: r.ownerEpoch }); break;
        case 'native': result = capacity.observeExecutionCapacityInput(args.botId, args.sessionId, args.turnId, args.generation, undefined, r.ownerEpoch); break;
        case 'terminal': result = capacity.settleExecutionCapacityTurn(args.botId, args.sessionId, args.turnId, args.generation, undefined, r.ownerEpoch); break;
        case 'idle': result = capacity.observeExecutionCapacityScreen(args.botId, args.sessionId, args.generation, 'idle', 0, { mainSettled: true, ownerEpoch: r.ownerEpoch }); break;
        case 'fail': result = capacity.failExecutionCapacityStart(args.botId, args.sessionId, r.token, 'old-start-failed', r.ownerEpoch); break;
        case 'teardown': result = capacity.releaseExecutionCapacityAfterTeardown(args.botId, args.sessionId, args.generation, r.token, r); break;
        default: throw new Error('unknown old-owner operation');
      }
    } catch (cause) { error = String(cause); }
  } else if (args.mode !== 'read') throw new Error('unknown post-fence child mode');
  // The acknowledgement comes from a fresh read after the actual API returned.
  const after = read(), row = store.getOwnedSession(args.sessionId);
  const stat = statSync(file);
  console.log('CAPACITY_POSTFENCE_COMMITTED ' + JSON.stringify({ pid: process.pid, execPath: process.execPath,
    node: process.version, file, dev: stat.dev, ino: stat.ino, mode: args.mode, field: args.field,
    operation: args.operation, before, after, row, result: result ?? null, error: error ?? null }));
}
