// A TEST-OWNED importer, never a daemon/worker/CLI. Each invocation owns a new
// process and therefore a distinct production session-store SQLite connection.
import './require-fenced-data-dir.js';
import { realpathSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { config } from '../../src/config.js';
import * as store from '../../src/services/session-store.js';
import { markExecutionCapacitySpawn, markExecutionCapacityDispatch, observeExecutionCapacityInput } from '../../src/services/execution-capacity.js';
import { readWorkerProcessStart } from '../../src/core/session-worker-identity.js';

if (process.env.BOTMUX_FENCED_RUN !== '1' || process.env.BOTMUX_NO_CLAIM !== '1') {
  throw new Error('RECOVERY child requires repository fenced-run and no-claim');
}
const args = JSON.parse(process.argv[2]);
if (args.mode === 'hold') {
  if (!process.send) throw new Error('hold fixture requires owned IPC');
  process.on('message', () => {});
  process.send({ type: 'capacity-owned-alive', pid: process.pid, procStart: readWorkerProcessStart(process.pid) });
} else {
  store.init(args.botId);
  const file = realpathSync(join(store.sessionStoreSqliteDir(args.botId, config.session.dataDir), 'sessions.db'));
  const read = () => store.readExecutionCapacityState(args.botId)!.records[args.sessionId];
  const before = read();
  if (before.token !== args.token) throw new Error('RECOVERY child lost fixture token');
  if (args.mode === 'spawn') {
    markExecutionCapacitySpawn(args.botId, args.sessionId, args.token, args.generation);
  } else if (args.mode === 'attempted' || args.mode === 'submitted') {
    markExecutionCapacityDispatch(args.botId, args.sessionId, args.token, args.requestId, args.generation);
    if (args.mode === 'submitted') observeExecutionCapacityInput(args.botId, args.sessionId, args.turnId, args.generation);
  } else if (args.mode !== 'read') throw new Error('unknown RECOVERY child operation');
  // Reading after the API returns is a committed acknowledgement, not a mock ACK.
  const after = read();
  const stat = statSync(file);
  console.log('CAPACITY_STORE_COMMITTED ' + JSON.stringify({ pid: process.pid, execPath: process.execPath,
    node: process.version, file, dev: stat.dev, ino: stat.ino, mode: args.mode, before, after }));
}
