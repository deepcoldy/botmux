import { Readable } from 'node:stream';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { ChildProcess } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { basename, join } from 'node:path';
import type { AttemptLeaseAcquisition, AttemptLeaseBinding, AttemptLeaseProvider } from '../../src/workflows/v3/runtime-host-contract.js';

const fileFor = (binding: AttemptLeaseBinding) => join(binding.attemptDir, 'native-capacity-external-lease.json');
export const NATIVE_RECEIVER_BOOT_ID = createHash('sha256').update('native-capacity-owned-receiver-boot').digest('base64url');
const sameBinding = (a: AttemptLeaseBinding, b: AttemptLeaseBinding) =>
  a.runId === b.runId && a.attemptId === b.attemptId && a.attemptDir === b.attemptDir;
function lookup(binding: AttemptLeaseBinding): ReturnType<NonNullable<AttemptLeaseProvider['lookup']>> {
  const path = fileFor(binding);
  if (!existsSync(path)) return { status: 'absent' };
  try {
    const row = JSON.parse(readFileSync(path, 'utf8'));
    if (!sameBinding(row.binding, binding)) return { status: 'unknown' };
    return { status: 'present', acquisition: row.acquisition };
  } catch { return { status: 'unknown' }; }
}
/** External backend/lease IO fixture only. Capacity is never counted here: both
 * receiver processes use their unmodified SessionStore and capacity adapter. */
export function nativeExternalLeaseProvider(onAcquire: (binding: AttemptLeaseBinding) => void = () => {}): AttemptLeaseProvider {
  return {
    acquire(binding) {
      onAcquire(binding);
      if (existsSync(fileFor(binding))) throw new Error('fixture external lease duplicate acquisition');
      const acquisition: AttemptLeaseAcquisition = { auditKind: 'attemptLease', hostToken: { fixture: 'native-capacity-backend', ...binding } };
      mkdirSync(binding.attemptDir, { recursive: true });
      writeFileSync(fileFor(binding), JSON.stringify({ binding, acquisition, closed: false })); return acquisition;
    },
    lookup,
    closeBeforeExecution(binding, _acquisition) { closeNativeExternalLease(binding); },
    drainExternallyOwned(binding) {
      if (!existsSync(fileFor(binding))) return { status: 'closed', finalizeAfterProof() {} };
      const row = JSON.parse(readFileSync(fileFor(binding), 'utf8'));
      return sameBinding(row.binding, binding) && row.closed === true
        ? { status: 'closed', finalizeAfterProof() {} } : { status: 'pending' };
    },
    cleanupSettled() {}, // retain exact synthetic external IO receipt for evidence
  };
}
export function closeNativeExternalLease(binding: AttemptLeaseBinding): void {
  const path = fileFor(binding);
  if (!existsSync(path)) throw new Error('cannot close absent fixture backend');
  const row = JSON.parse(readFileSync(path, 'utf8'));
  if (!sameBinding(row.binding, binding)) throw new Error('fixture backend ownership changed');
  writeFileSync(path, JSON.stringify({ ...row, closed: true }));
}
/** Mock only the external network transport. Each Response contains exact raw
 * status/headers/body emitted by the real receiving capacity IPC handler in a
 * fresh native process; no synthesized quota/API result or socket is used. */
export function nativeReceiverFetch(child: ChildProcess): typeof fetch {
  let sequence = 0;
  const pending = new Map<number, { resolve(response: Response): void; reject(error: Error): void; cleanup(): void }>();
  child.on('message', message => {
    const result = message as any; if (result?.kind !== 'response') return;
    const operation = pending.get(result.id); if (!operation) return;
    pending.delete(result.id); operation.cleanup();
    if (result.error) operation.reject(new Error(result.error));
    else operation.resolve(new Response(result.body, { status: result.status, headers: result.headers }));
  });
  child.on('close', () => {
    for (const operation of pending.values()) { operation.cleanup(); operation.reject(new Error('owned receiver transport closed')); }
    pending.clear();
  });
  return (async (url: string | URL | Request, init?: RequestInit) => {
    if (!child.connected || typeof init?.body !== 'string') throw new Error('owned receiver transport unavailable');
    const id = ++sequence;
    return await new Promise<Response>((resolve, reject) => {
      const abort = () => { pending.delete(id); reject(new Error('owned receiver transport aborted')); };
      const cleanup = () => init.signal?.removeEventListener('abort', abort);
      pending.set(id, { resolve, reject, cleanup });
      init.signal?.addEventListener('abort', abort, { once: true });
      if (init.signal?.aborted) { abort(); return; }
      child.send({ kind: 'request', id, url: String(url), method: init.method, headers: Object.fromEntries(new Headers(init.headers)), body: init.body }, error => {
        if (error) { pending.delete(id); cleanup(); reject(error); }
      });
    });
  }) as typeof fetch;
}
async function receiverServer() {
  if (process.env.BOTMUX_FENCED_RUN !== '1' || process.env.BOTMUX_NO_CLAIM !== '1') throw new Error('receiver fixture requires repository fences');
  const [app, runBase, evidence] = process.argv.slice(3);
  if (!app || !runBase || !evidence) throw new Error('receiver fixture arguments missing');
  const { registerBot } = await import('../../src/bot-registry.js');
  const store = await import('../../src/services/session-store.js');
  const { config } = await import('../../src/config.js');
  const { createExecutionCapacityIpcHandler } = await import('../../src/workflows/v3/execution-capacity-ipc.js');
  registerBot({ larkAppId: app, larkAppSecret: '', apiOnly: true, cliId: 'codex',
    executionConcurrency: { enabled: process.env.CAPACITY_DISABLED !== '1', totalPerBot: 1, defaultPerInitiator: 1, maxWaitMs: 600000 } });
  store.init(app);
  const leaseProvider = process.env.REAL_WORKER_LEASE === '1'
    ? (await import('../../src/workflows/v3/botmux-attempt-lease.js')).createBotmuxAttemptLeaseProvider()
    : nativeExternalLeaseProvider();
  const bootInstanceId = process.env.RESTORE_BOOT === '1' ? createHash('sha256').update(`native-capacity-owned-restored-boot:${process.pid}`).digest('base64url') : NATIVE_RECEIVER_BOOT_ID;
  const handler = createExecutionCapacityIpcHandler({ receiverBot: app, bootInstanceId,
    baseDir: runBase, secret: () => 'native-capacity-synthetic-ipc-secret', leaseProvider });
  const transportPort = 12345; // transport descriptor only: no bind/listen/network
  process.send?.({ kind: 'ready', app, port: transportPort, bootInstanceId, runtime: process.version, dataDir: config.session.dataDir,
    sqliteDir: store.sessionStoreSqliteDir(app), processId: process.pid });
  process.on('message', async message => {
    const wire = message as any;
    if (wire?.kind === 'request') {
      const request = Object.assign(Readable.from([Buffer.from(wire.body)]), { method: wire.method,
        url: new URL(wire.url).pathname, headers: wire.headers, socket: { remoteAddress: '127.0.0.1', localPort: transportPort } }) as unknown as IncomingMessage;
      let status = 0, headers: Record<string, string> = {}, body = '', ended = false;
      const response = { writeHead(code: number, values: Record<string, string> = {}) { status = code; headers = values; },
        end(value = '') { body = String(value); ended = true; } } as unknown as ServerResponse;
      try {
        await handler(request, response);
        if (!ended || !status) throw new Error('native receiving handler did not emit a terminal response');
        process.send?.({ kind: 'response', id: wire.id, status, headers, body });
      } catch (error) { process.send?.({ kind: 'response', id: wire.id, error: String(error) }); }
      return;
    }
    if (wire?.kind !== 'stop') return;
    mkdirSync(evidence, { recursive: true });
    const db = join(store.sessionStoreSqliteDir(app), 'sessions.db'); const files: Record<string, unknown> = {};
    for (const suffix of ['', '-wal', '-shm']) {
      const source = db + suffix; if (!existsSync(source)) continue;
      const bytes = readFileSync(source); const sha256 = createHash('sha256').update(bytes).digest('hex');
      const copy = join(evidence, 'sessions.db' + suffix); copyFileSync(source, copy);
      if (createHash('sha256').update(readFileSync(copy)).digest('hex') !== sha256) throw new Error('receiver SQLite copy differs');
      files[basename(copy)] = { sha256, bytes: bytes.length };
    }
    writeFileSync(join(evidence, 'receiver.json'), JSON.stringify({ app, runtime: process.version, files,
      ledger: store.readExecutionCapacityState(app), ordinaryRows: store.listSessions().length }, null, 2));
    process.exit(0);
  });
}
if (process.argv[2] === '--receiver-server') {
  void receiverServer().catch(error => { console.error(error); process.exit(1); });
}

// Read-only native test carrier; returns actual current receiver-owned SQLite
// query output and process identity through the already-owned test IPC channel.
process.on('message', async (wire: any) => {
  if (wire?.kind !== 'independent-capacity-query') return;
  const capacity = await import('../../src/services/execution-capacity.js');
  const identity = await import('../../src/core/session-marker.js');
  process.send?.({ kind: 'independent-capacity-query-result', id: wire.id,
    pid: process.pid, birth: identity.readProcessStartIdentity(process.pid),
    snapshot: capacity.queryExecutionCapacity(process.argv[3]) });
});
