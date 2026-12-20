import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { constants } from 'node:os';
import { appendBytedcliInvocation, type BytedcliInvocationIo, type BytedcliInvocationRecord } from '../core/bytedcli-invocation-audit.js';
import { bytedcliAuditCommand } from '../core/bytedcli-audit-command.js';
import { bytedcliAuditDataDirFromRoot } from '../core/bytedcli-audit-lock.js';

/** Observe a generated identity wrapper without taking over its identity decisions. */
export async function runBytedcliAuditRunner(args: readonly string[], io?: BytedcliInvocationIo): Promise<number> {
  const [root, sessionId, botAppId, mode, executable, ...argv] = args;
  // A governed wrapper may run with a stripped environment lacking SESSION_DATA_DIR
  // (the wrapper contract is exercised with PATH/HOME only); recover the dataDir
  // from the fixed `<dataDir>/bytedcli-audit/<session>` root layout.
  const dataDir = process.env.SESSION_DATA_DIR || (root ? bytedcliAuditDataDirFromRoot(root) : undefined);
  if (!root || !sessionId || !executable || !dataDir || !['user', 'native'].includes(mode ?? '')) return 77;
  const started = Date.now();
  const base: BytedcliInvocationRecord = {
    schema: 'botmux.bytedcli-invocation.v1', phase: 'intent', requestId: randomUUID(),
    sessionId, botAppId: botAppId ?? '', timestamp: new Date().toISOString(), command: bytedcliAuditCommand(argv),
    executionMode: mode as 'user' | 'native', executionIdentity: mode === 'native' ? 'machine' : 'none',
  };
  try { appendBytedcliInvocation(root, base, io, dataDir, true); }
  catch { process.stderr.write('bytedcli: invocation audit unavailable; command was not executed\n'); return 77; }
  let identity = base.executionIdentity, actorOpenId: string | undefined, turnId: string | undefined;
  let dispatched = mode === 'native';
  let marker = '', selected = false;
  const child = spawn(executable, argv, { stdio: ['inherit', 'inherit', 'inherit', 'pipe'] });
  child.stdio[3]?.on('data', (data: Buffer) => {
    if (selected) return;
    marker += data.toString('utf8');
    if (marker.length > 2048) { selected = true; return; }
    const parts = marker.split('\n');
    if (parts.length < 4) return;
    selected = true;
    if (parts[0] === 'user') { identity = 'actor'; actorOpenId = parts[1] || undefined; }
    else if (parts[0] === 'machine') identity = 'machine';
    turnId = parts[2] || undefined; dispatched = true;
  });
  const signals = ['SIGINT', 'SIGTERM', 'SIGHUP'] as const;
  const forward = (signal: NodeJS.Signals) => { child.kill(signal); };
  const handlers = signals.map(signal => { const handler = () => forward(signal); process.on(signal, handler); return handler; });
  let spawnError = false;
  const result = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(resolve => {
    child.once('error', () => { spawnError = true; });
    // Exit does not wait for descendants that inherited stdout or the marker fd.
    child.once('exit', (code, signal) => resolve({ code, signal }));
    child.once('close', (code, signal) => { if (spawnError) resolve({ code, signal }); });
  });
  signals.forEach((signal, index) => process.off(signal, handlers[index]!));
  // Only the governed ('user') chain emits the fd3 identity marker; native
  // calls never do. Bun can deliver an already-buffered fd3 'data' event after
  // child 'exit' for commands finishing within one turn (e.g. instant --help).
  // The marker is written before exec, so one real macrotask yield lets the
  // deterministic identity signal land before the result record is built.
  // Node orders these events first; setImmediate is not faked by unit timers.
  // Must run before destroy(), which discards the pending event.
  if (mode === 'user' && !selected) await new Promise<void>(resolve => setImmediate(resolve));
  child.stdio[3]?.destroy();
  const exitCode = result.code ?? (result.signal ? 128 + (constants.signals[result.signal] ?? 0) : 127);
  try {
    appendBytedcliInvocation(root, { ...base, phase: 'result', timestamp: new Date().toISOString(),
      executionIdentity: identity, ...(actorOpenId ? { actorOpenId } : {}), ...(turnId ? { turnId } : {}),
      dispatched: dispatched && !spawnError, outcome: result.signal ? 'unknown' : exitCode === 0 ? 'completed' : spawnError || !dispatched ? 'rejected' : 'failed',
      success: result.signal ? null : exitCode === 0, exitCode, ...(result.signal ? { signal: result.signal } : {}),
      durationMs: Date.now() - started }, io, dataDir, true);
  } catch { process.stderr.write('bytedcli: invocation audit result unavailable; intent retained\n'); }
  return exitCode;
}

