/** Receiver-owned capacity over the existing boot-bound Workflow IPC protocol.
 * Request/response signatures cover exact bytes. A sender's local busy table is
 * never an authority, and a caller-supplied "closed" is never a stop proof. */
import { createHash } from 'node:crypto';
import { readFileSync, realpathSync } from 'node:fs';
import { join, resolve, relative, isAbsolute } from 'node:path';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { loopbackFetchImpl } from '../../core/loopback-fetch.js';
import { freezeOwnedExecutionCreatorBirth, consumeOwnedRunBirthAuthorization, executionCapacityOwnedBotId, readExecutionCapacityState } from '../../services/session-store.js';
import { createBotmuxExecutionCapacityPort, executionCapacityLeaseIdentity, v3ExecutionCapacityEnabled } from './botmux-execution-capacity.js';
import { createBotmuxAttemptLeaseProvider } from './botmux-attempt-lease.js';
import { loadAuthorizedV3Run } from './run-envelope.js';
import { openV3WorkerAttempts } from './attempt-ledger.js';
import { readJournal } from './journal.js';
import { readExecutionCapacityPreparation, parseExecutionCapacityPreparation } from './execution-capacity-preparation.js';
import { exactRollbackGrant, publishExecutionCapacityRollback, readExecutionCapacityRollback, rollbackReceipt, pendingExecutionCapacitySenderRollbacks } from './execution-capacity-rollback.js';
import { readExecutionCapacitySettlement, writeExecutionCapacitySettlement } from './execution-capacity-settlement.js';
import { logger } from '../../utils/logger.js';
import { createWorkflowDaemonIpcNonceStore, loadWorkflowDaemonIpcSecret, workflowDaemonIpcHeaders, verifyWorkflowDaemonIpcRequest, verifyWorkflowDaemonIpcResponse, signWorkflowDaemonIpcResponse, generateWorkflowDaemonIpcNonce, type WorkflowDaemonIpcTarget } from './daemon-ipc-auth.js';
import type { OnlineDaemonInfo } from '../../utils/daemon-discovery.js';
import type { AttemptLeaseProvider, AttemptLeaseBinding, ExecutionCapacityPort, ExecutionCapacityGrant, ExecutionCapacityPreparation, ExecutionCapacityRollbackResult } from './runtime-host-contract.js';
export const EXECUTION_CAPACITY_IPC_PREFIX = '/__capacity-ipc/v1';
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));
export interface CapacityIpcAuthority {
  receiverBot: string; bootInstanceId: string; baseDir: string;
  secret(): string; leaseProvider?: AttemptLeaseProvider;
  /** Receiver-local verification of actual socket/current event/action. Never deserialize a handle. */
  authorizeBirth?: (req: IncomingMessage, input: { runId: string; binding: import('./grill-state.js').RunChatBinding; turnId?: string; action?: RunBirthRequestAction }) => Promise<import('../../services/run-birth-authorization.js').ReceiverRunBirthAuthorization | undefined>;
}
export type RunBirthRequestAction = { kind: 'approve-dag' } | { kind: 'saved-workflow-run'; workflowId: string; revisionId: string; rawParams?: Record<string, import('../shared/params.js').RawParamInput> };
/** Installed once with the receiver's owned store and actual daemon boot. */
export function createExecutionCapacityIpcHandler(authority: CapacityIpcAuthority) {
  if (executionCapacityOwnedBotId() !== authority.receiverBot) throw new Error('capacity IPC requires the receiver-owned store');
  const provider = authority.leaseProvider ?? createBotmuxAttemptLeaseProvider();
  const port = createBotmuxExecutionCapacityPort(authority.receiverBot, { leaseProvider: provider });
  const nonces = createWorkflowDaemonIpcNonceStore();
  const requests = new Map<string, { controller: AbortController; grant?: ExecutionCapacityGrant; error?: string }>();
  function authorizedRun(runId: unknown, sourceBot: unknown) {
    if (typeof runId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(runId)) throw new Error('invalid capacity run');
    const runDir = join(authority.baseDir, runId);
    const loaded = loadAuthorizedV3Run(runDir, { expectedRunId: runId });
    const source = loaded.envelope.chatBinding?.larkAppId ?? authority.receiverBot;
    if (sourceBot !== source) throw new Error('capacity source mismatch');
    // The receiving app must actually be one of the authorized executors.
    const snapshots = loaded.botSnapshots;
    const hasReceiver = (value: unknown): boolean => !!value && typeof value === 'object' && (
      (value as { larkAppId?: unknown }).larkAppId === authority.receiverBot || Object.values(value).some(hasReceiver));
    if (!hasReceiver(snapshots)) throw new Error('receiver is not an authorized executor');
    return { runDir, loaded };
  }
  function exactPreparation(raw: unknown, sourceBot: unknown): ExecutionCapacityPreparation {
    const prepared = parseExecutionCapacityPreparation(raw);
    if (prepared?.subject?.receiverBot !== authority.receiverBot || prepared.subject.kind !== 'v3_attempt') throw new Error('capacity receiver mismatch');
    const { runDir } = authorizedRun(prepared.subject.runId, sourceBot);
    const attemptId = prepared.subject.attemptId;
    if (typeof attemptId !== 'string' || !/^[A-Za-z0-9._#-]+(?:\/[A-Za-z0-9._#-]+)*\/attempts\/[0-9]{3,}$/.test(attemptId)) throw new Error('invalid capacity attempt');
    const attemptDir = resolve(runDir, attemptId);
    const rel = relative(realpathSync(runDir), realpathSync(attemptDir));
    if (isAbsolute(rel) || rel.startsWith('..') || realpathSync(attemptDir) !== attemptDir || prepared.subject.attemptDir !== attemptDir) throw new Error('capacity attempt path mismatch');
    const subjectId = JSON.stringify(['v3_attempt', authority.receiverBot, prepared.subject.runId, attemptId, attemptDir]);
    if (prepared.subject.subjectId !== subjectId || prepared.requestId !== subjectId) throw new Error('capacity subject identity mismatch');
    const stored = readExecutionCapacityPreparation({ runId: prepared.subject.runId!, attemptId, attemptDir });
    if (!stored || digest(stored) !== digest(prepared)) throw new Error('capacity prepared input mismatch');
    return prepared;
  }
  function exactGrant(raw: unknown, sourceBot: unknown, allowSettled = false, allowRollback = false) {
    const grant = raw as ExecutionCapacityGrant;
    if (!grant || grant.receiverBot !== authority.receiverBot || typeof grant.subjectId !== 'string') throw new Error('capacity grant receiver mismatch');
    const row = readExecutionCapacityState(authority.receiverBot)?.records[grant.subjectId];
    if (!row?.subject?.runId) throw new Error('capacity grant missing');
    authorizedRun(row.subject.runId, sourceBot);
    if (allowRollback && (readExecutionCapacityRollback(grant)?.status === 'released'
      || (!row.token && row.ownerEpoch === grant.ownerEpoch && row.stopProof === rollbackReceipt(grant) && row.history.some(input => input.id === grant.requestId && input.outcome === 'not_started')))) return { grant, row, settled: false };
    if (row.token !== grant.token || row.ownerEpoch !== grant.ownerEpoch || !row.inFlight.some(input => input.id === grant.requestId)) {
      if (allowSettled && !row.token && row.terminalProof && row.history.some(input => input.id === grant.requestId)) return { grant, row, settled: true };
      throw new Error('capacity exact token/owner epoch changed');
    }
    return { grant, row, settled: false };
  }
  const bindingFor = (row: ReturnType<typeof exactGrant>['row']): AttemptLeaseBinding => ({ runId: row.subject!.runId!, attemptId: row.subject!.attemptId!, attemptDir: row.subject!.attemptDir! });
  function durableTerminal(row: ReturnType<typeof exactGrant>['row'], claimed: unknown) {
    const path = join(authority.baseDir, row.subject!.runId!, 'journal.ndjson');
    const events = readJournal(path);
    const attemptId = row.subject!.attemptId;
    if (openV3WorkerAttempts(events).some(attempt => attempt.attemptId === attemptId)
      || !events.some(event => 'attemptId' in event && event.attemptId === attemptId && ['nodeSucceeded', 'nodeFailed', 'nodeBlocked', 'nodeCancelled', 'nodeAttemptDrained'].includes(event.type))) throw new Error('workflow terminal is not durable');
    const bytes = readFileSync(path);
    if (typeof claimed !== 'string') throw new Error('workflow terminal proof mismatch');
    // A later journal append may follow the sender's durable terminal. Accept
    // the authenticated digest of that exact immutable line-complete prefix,
    // never an arbitrary client assertion or a different attempt's verdict.
    for (let end = bytes.length; end > 0; end = bytes.lastIndexOf(10, end - 2) + 1) {
      const prefix = bytes.subarray(0, end);
      if (createHash('sha256').update(prefix).digest('hex') !== claimed) continue;
      const prefixEvents = prefix.toString('utf8').trim().split('\n').map(line => JSON.parse(line));
      if (prefixEvents.some(event => event.attemptId === attemptId && ['nodeSucceeded', 'nodeFailed', 'nodeBlocked', 'nodeCancelled', 'nodeAttemptDrained'].includes(event.type))) return claimed;
    }
    throw new Error('workflow terminal proof mismatch');
  }
  function finishReleasedSettlement(row: ReturnType<typeof exactGrant>['row']): boolean {
    const intent = readExecutionCapacitySettlement(bindingFor(row));
    if (!intent || intent.status === 'finalized') return true;
    if (row.ownerEpoch !== intent.grant.ownerEpoch || row.terminalProof !== intent.terminalProof
      || !row.history.some(input => input.id === intent.grant.requestId)) throw new Error('durable settlement SQL acknowledgement changed');
    // Missing token acknowledges SQL only: the ledger row is already released
    // (empty token + terminalProof). The lost tail is only the settlement status
    // flip (the original finalize callback failed after the SQL commit). Finish
    // that durable tail synchronously and only then answer 200, so the remote
    // client's onFinalized ACK means "finalized is on disk", never "finalization
    // was scheduled". A journal-proof/write failure throws and is mapped to 409,
    // leaving the exact proof retained for the client's retry loop.
    durableTerminal(row, intent.terminalProof);
    writeExecutionCapacitySettlement({ ...intent, status: 'finalized' });
    return true;
  }
  return async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    let secret: string;
    try { secret = authority.secret(); } catch { res.writeHead(503); res.end(); return; }
    const verified = await verifyWorkflowDaemonIpcRequest(req, { secret, target: { larkAppId: authority.receiverBot, bootInstanceId: authority.bootInstanceId }, nonceStore: nonces, maxBodyBytes: 1024 * 1024 });
    if (!verified.ok) { res.writeHead(verified.httpStatus, { 'content-type': 'application/json' }); res.end(JSON.stringify({ ok: false, error: verified.reason })); return; }
    const reply = (status: number, body: unknown) => {
      const raw = JSON.stringify(body);
      res.writeHead(status, { 'content-type': 'application/json', 'x-botmux-workflow-ipc-response-signature': signWorkflowDaemonIpcResponse({ secret, requestNonce: verified.nonce, method: 'POST', pathWithQuery: req.url!, status, body: raw, target: verified.target }) });
      res.end(raw);
    };
    try {
      if (executionCapacityOwnedBotId() !== authority.receiverBot) throw new Error('capacity receiver authority changed');
      const operation = req.url?.slice(`${EXECUTION_CAPACITY_IPC_PREFIX}/`.length);
      const body = JSON.parse(verified.bodyRaw) as Record<string, unknown>;
      if (operation === 'check') {
        if (body.receiverBot !== authority.receiverBot) return reply(503, { ok: false, error: 'capacity receiver configuration unavailable' });
        return reply(200, { ok: true, receiverBot: authority.receiverBot, enabled: v3ExecutionCapacityEnabled(authority.receiverBot) });
      }
      if (operation === 'birth') {
        if (body.sourceBot !== authority.receiverBot || typeof body.runId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(body.runId)) throw new Error('run birth receiver/source mismatch');
        const binding = body.binding as import('./grill-state.js').RunChatBinding | undefined;
        if (!binding || binding.larkAppId !== authority.receiverBot || typeof binding.chatId !== 'string') throw new Error('run birth binding unavailable');
        const authorization = await authority.authorizeBirth?.(req, { runId: body.runId, binding,
          turnId: typeof body.turnId === 'string' ? body.turnId : undefined, action: body.action as RunBirthRequestAction | undefined });
        const { receiverRunBirthEvidence } = await import('../../services/run-birth-authorization.js');
        const evidence = authorization && receiverRunBirthEvidence(authorization);
        const birth = evidence ? consumeOwnedRunBirthAuthorization(authorization!, evidence.context)
          : freezeOwnedExecutionCreatorBirth(authority.receiverBot, `v3_run:${body.runId}`, undefined, undefined, 'run_authorization_creator_unattributed');
        return reply(200, { ok: true, reference: birth.reference });
      }
      if (operation === 'reserve' || operation === 'cancel' || operation === 'recover' || operation === 'rollback') {
        const prepared = exactPreparation(body.prepared, body.sourceBot);
        const id = prepared.requestId;
        if (operation === 'rollback') {
          let settled = await port.recoverUnexecuted!(prepared);
          const rollbacks: ExecutionCapacityRollbackResult[] = [];
          if (settled) for (const duty of pendingExecutionCapacitySenderRollbacks(prepared)) {
            // Re-acknowledge each original exact token through receiver authority.
            // The caller must never turn our file status into its own ACK.
            const result = await port.failUnexecuted(duty.grant, duty.reason);
            rollbacks.push(result);
            if (result.status === 'retained') settled = false;
          }
          return reply(200, { ok: true, settled, rollbacks, requestId: id, subjectId: prepared.subject.subjectId });
        }
        if (operation === 'recover') {
          const row = readExecutionCapacityState(authority.receiverBot)?.records[prepared.subject.subjectId];
          if (!row) throw new Error('capacity recovery subject missing');
          if (!row.token && row.terminalProof) {
            const finished = finishReleasedSettlement(row);
            return reply(finished ? 200 : 202, { ok: true, settled: finished, pending: !finished });
          }
          const proof = durableTerminal(row, body.proof);
          const grant = { receiverBot: authority.receiverBot, subjectId: row.sessionId, requestId: id, token: row.token!, ownerEpoch: row.ownerEpoch! };
          return reply(port.complete(grant, proof) ? 200 : 202, { ok: true, pending: true });
        }
        if (operation === 'cancel') {
          requests.get(id)?.controller.abort();
          const settled = await port.recoverUnexecuted!(prepared);
          return reply(200, { ok: true, settled, requestId: id, subjectId: prepared.subject.subjectId });
        }
        if (!v3ExecutionCapacityEnabled(authority.receiverBot)) return reply(503, { ok: false, error: 'capacity receiver policy disabled' });
        let pending = requests.get(id);
        if (!pending) {
          pending = { controller: new AbortController() }; requests.set(id, pending);
          const entry = pending;
          void port.reserve(prepared, entry.controller.signal).then(grant => { entry.grant = grant; }, error => { entry.error = String(error); });
        }
        await Promise.resolve();
        if (pending.error) return reply(409, { ok: false, error: pending.error });
        return pending.grant ? reply(200, { ok: true, grant: pending.grant }) : reply(202, { ok: true, waiting: true, requestId: id });
      }
      if (!['create', 'bind', 'spawn', 'init', 'input', 'native', 'main', 'complete', 'fail', 'reconcile'].includes(operation ?? '')) return reply(404, { ok: false, error: 'unknown capacity operation' });
      const { grant, row, settled } = exactGrant(body.grant, body.sourceBot, operation === 'complete', operation === 'fail');
      if (settled) {
        const finished = finishReleasedSettlement(row);
        return reply(finished ? 200 : 202, { ok: true, settled: finished, pending: !finished });
      }
      const binding = bindingFor(row);
      if (operation === 'create') await port.createIntent(grant);
      else if (operation === 'bind') {
        const lookup = provider.lookup?.(binding);
        if (lookup?.status !== 'present' || digest(lookup.acquisition) !== digest(body.acquisition)) throw new Error('exact provider lease binding unavailable');
        await port.bind(grant, lookup.acquisition);
      } else if (operation === 'spawn' || operation === 'init' || operation === 'input') {
        const lookup = provider.lookup?.(binding);
        if (lookup?.status !== 'present' || executionCapacityLeaseIdentity(lookup.acquisition) !== row.leaseIdentity) throw new Error('exact provider lease is not present or binding changed');
        await port.beforeDispatch(grant, operation);
      } else if (operation === 'native') port.nativeAccepted(grant);
      else if (operation === 'main') port.mainTerminal(grant);
      else if (operation === 'reconcile') {
        const prepared = readExecutionCapacityPreparation(binding);
        exactPreparation(prepared, body.sourceBot);
        await port.reconciliationRequired!(grant, String(body.reason ?? ''));
      }
      else if (operation === 'fail') {
        const result = await port.failUnexecuted(grant, String(body.reason ?? 'remote_preparation_failed'));
        return reply(200, { ok: true, rollback: result });
      } else {
        const proof = durableTerminal(row, body.proof);
        // Deliberately ignore any body "closed"/PID/provider state. The receiver
        // itself probes/drains the exact registered physical lease in complete.
        return reply(port.complete(grant, proof) ? 200 : 202, { ok: true, pending: true });
      }
      reply(200, { ok: true, authorization: { receiverBot: grant.receiverBot, subjectId: grant.subjectId, requestId: grant.requestId, token: grant.token, ownerEpoch: grant.ownerEpoch, operation } });
    } catch (error) { reply(409, { ok: false, error: String(error) }); }
  };
}

export async function postExecutionCapacityBirth(input: {
  daemon: OnlineDaemonInfo; runId: string; binding: import('./grill-state.js').RunChatBinding; turnId?: string; action?: RunBirthRequestAction;
  secret?: string; fetchImpl?: typeof fetch;
}): Promise<import('./runtime-host-contract.js').ExecutionCreatorBirthReference> {
  if (input.daemon.executionCapacityIpcProtocol !== 'v1' || !input.daemon.bootInstanceId) throw new Error('receiver birth adapter is not installed');
  const target = { larkAppId: input.daemon.larkAppId, ipcPort: input.daemon.ipcPort, bootInstanceId: input.daemon.bootInstanceId };
  const path = `${EXECUTION_CAPACITY_IPC_PREFIX}/birth`; const nonce = generateWorkflowDaemonIpcNonce();
  const bodyRaw = JSON.stringify({ sourceBot: input.binding.larkAppId, runId: input.runId, binding: input.binding, turnId: input.turnId, action: input.action });
  const secret = input.secret ?? loadWorkflowDaemonIpcSecret();
  const response = await (input.fetchImpl ?? loopbackFetchImpl)(`http://127.0.0.1:${target.ipcPort}${path}`, { method: 'POST', headers: { 'content-type': 'application/json', ...workflowDaemonIpcHeaders({ secret, method: 'POST', pathWithQuery: path, bodyRaw, target, nonce }) }, body: bodyRaw, signal: AbortSignal.timeout(5000) });
  const raw = await response.text();
  if (!verifyWorkflowDaemonIpcResponse({ secret, requestNonce: nonce, method: 'POST', pathWithQuery: path, status: response.status, body: raw, target, signature: response.headers.get('x-botmux-workflow-ipc-response-signature') })) throw new Error('run birth response authentication failed');
  const result = JSON.parse(raw);
  if (response.status !== 200 || result.ok !== true || result.reference?.receiverBot !== target.larkAppId || result.reference.birthId !== `v3_run:${input.runId}` || typeof result.reference.nonce !== 'string') throw new Error('run birth receiver reference unavailable');
  return result.reference;
}

export function createRemoteExecutionCapacityPort(input: {
  daemon: Pick<OnlineDaemonInfo, 'larkAppId' | 'ipcPort' | 'bootInstanceId'> & { executionCapacityIpcProtocol?: string };
  secret?: string; fetchImpl?: typeof fetch;
  /** Discovery may refresh settlement only, never replay a dispatch. */
  rediscover?: () => OnlineDaemonInfo | null | undefined;
}): ExecutionCapacityPort {
  if (input.daemon.executionCapacityIpcProtocol !== 'v1' || !input.daemon.bootInstanceId) throw new Error('receiver does not advertise execution capacity IPC v1');
  const target: WorkflowDaemonIpcTarget = { larkAppId: input.daemon.larkAppId, ipcPort: input.daemon.ipcPort, bootInstanceId: input.daemon.bootInstanceId };
  const secret = () => input.secret ?? loadWorkflowDaemonIpcSecret();
  const origins = new Map<string, string>();
  const recovered = new Set<string>();
  const pending = new Map<string, Promise<void>>();
  async function call(operation: string, body: unknown, destination = target): Promise<{ status: number; body: any }> {
    const path = `${EXECUTION_CAPACITY_IPC_PREFIX}/${operation}`; const raw = JSON.stringify(body); const nonce = generateWorkflowDaemonIpcNonce(); const key = secret();
    const response = await (input.fetchImpl ?? loopbackFetchImpl)(`http://127.0.0.1:${destination.ipcPort}${path}`, { method: 'POST', headers: { 'content-type': 'application/json', ...workflowDaemonIpcHeaders({ secret: key, method: 'POST', pathWithQuery: path, bodyRaw: raw, target: destination, nonce }) }, body: raw, signal: AbortSignal.timeout(5000) });
    const result = await response.text();
    if (!verifyWorkflowDaemonIpcResponse({ secret: key, requestNonce: nonce, method: 'POST', pathWithQuery: path, status: response.status, body: result, target: destination, signature: response.headers.get('x-botmux-workflow-ipc-response-signature') })) throw new Error('capacity receiver response authentication failed');
    const parsed = JSON.parse(result);
    if (!response.ok || parsed.ok !== true) throw new Error(parsed.error ?? 'capacity receiver rejected request');
    return { status: response.status, body: parsed };
  }
  const sourceFor = (grant: ExecutionCapacityGrant) => {
    if (grant.receiverBot !== target.larkAppId) throw new Error('capacity grant receiver/source unavailable');
    if (!origins.has(grant.subjectId)) {
      // A fresh boot-bound adapter must recover the original immutable source,
      // not reinterpret an old grant as a new subject or lose its owner epoch.
      const [kind, receiverBot, runId, attemptId, attemptDir] = JSON.parse(grant.subjectId);
      if (kind !== 'v3_attempt' || receiverBot !== grant.receiverBot) throw new Error('capacity grant identity mismatch');
      const prepared = readExecutionCapacityPreparation({ runId, attemptId, attemptDir });
      if (!prepared || prepared.subject.subjectId !== grant.subjectId || prepared.requestId !== grant.requestId) throw new Error('capacity grant preparation unavailable');
      origins.set(grant.subjectId, (prepared.snapshot.chatBinding as { larkAppId?: string } | undefined)?.larkAppId ?? target.larkAppId);
    }
    return origins.get(grant.subjectId)!;
  };
  let settlementTarget = target;
  let receiverEnabled: boolean | undefined;
  async function resolveReceiver(receiver: string): Promise<boolean> {
    // A mixed local/remote DAG may ask this target-bound port about its local
    // legacy source. That is not a response from the wrong remote authority.
    if (receiver !== target.larkAppId) return false;
    const response = await call('check', { receiverBot: receiver });
    const enabled: unknown = response.body.enabled;
    if (response.status !== 200 || response.body.receiverBot !== receiver || typeof enabled !== 'boolean') {
      throw new Error('capacity receiver policy response is unavailable');
    }
    receiverEnabled = enabled;
    return enabled;
  }
  async function reconcile(operation: 'complete' | 'recover' | 'fail' | 'rollback', body: unknown) {
    try { return await call(operation, body, settlementTarget); }
    catch (error) {
      // One authenticated refresh per round, with the unchanged exact payload.
      // A 401 or lost response is never permission to replay input/init/spawn.
      const fresh = input.rediscover?.();
      if (!fresh || fresh.larkAppId !== target.larkAppId || fresh.executionCapacityIpcProtocol !== 'v1' || !fresh.bootInstanceId
        || (fresh.bootInstanceId === settlementTarget.bootInstanceId && fresh.ipcPort === settlementTarget.ipcPort)) throw error;
      const candidate = { larkAppId: fresh.larkAppId, ipcPort: fresh.ipcPort, bootInstanceId: fresh.bootInstanceId };
      const response = await call(operation, body, candidate);
      settlementTarget = candidate; // only after authenticating the exact response
      return response;
    }
  }
  async function settle(operation: 'complete' | 'recover', body: unknown, key: string, finalize: () => void) {
    let reported = false;
    for (;;) {
      try {
        const response = await reconcile(operation, body);
        if (response.status === 200) { recovered.add(key); finalize(); return; }
      } catch (error) {
        if (!reported) logger.warn(`[capacity] ${key} settlement pending; exact proof retained for retry: ${String(error)}`);
        reported = true;
      }
      // Retain retry responsibility without keeping a retiring daemon alive.
      await new Promise<void>(resolve => { const timer = setTimeout(resolve, 1000); timer.unref(); });
    }
  }
  const authorized = async (grant: ExecutionCapacityGrant, operation: string, detail: Record<string, unknown> = {}) => {
    const response = await call(operation, { sourceBot: sourceFor(grant), grant, ...detail });
    const expected = { receiverBot: grant.receiverBot, subjectId: grant.subjectId, requestId: grant.requestId, token: grant.token, ownerEpoch: grant.ownerEpoch, operation };
    if (response.status !== 200 || digest(response.body.authorization) !== digest(expected)) throw new Error('exact capacity authorization was not confirmed');
  };
  const observe = (grant: ExecutionCapacityGrant, operation: string) => {
    const previous = pending.get(grant.token) ?? Promise.resolve();
    const next = previous.then(() => authorized(grant, operation)); pending.set(grant.token, next); void next.catch(() => {});
  };
  return {
    // Before the first authenticated check, fail closed rather than treating a
    // sender-local disabled/stale value as receiver authority.
    enabled: receiver => receiver === target.larkAppId && (receiverEnabled ?? true),
    resolveReceiver,
    async validateReceiver(receiver) {
      if (!await resolveReceiver(receiver)) throw new Error('capacity receiver policy disabled');
    },
    async reserve(prepared, signal) {
      if (prepared.subject.receiverBot !== target.larkAppId) throw new Error('capacity receiver mismatch');
      const sourceBot = (prepared.snapshot.chatBinding as { larkAppId?: string } | undefined)?.larkAppId ?? target.larkAppId;
      origins.set(prepared.subject.subjectId, sourceBot);
      for (;;) {
        if (signal?.aborted) { await call('cancel', { sourceBot, prepared }); throw new Error('capacity request cancelled'); }
        const response = await call('reserve', { sourceBot, prepared });
        if (response.status === 200) {
          const grant = response.body.grant as ExecutionCapacityGrant;
          if (!grant || grant.receiverBot !== target.larkAppId || grant.subjectId !== prepared.subject.subjectId || grant.requestId !== prepared.requestId || typeof grant.token !== 'string' || typeof grant.ownerEpoch !== 'string') throw new Error('capacity receiver grant identity mismatch');
          if (signal?.aborted) { await call('cancel', { sourceBot, prepared }); throw new Error('capacity request cancelled'); }
          return grant;
        }
        if (response.status !== 202) throw new Error('capacity receiver did not grant or queue');
        await sleep(50);
      }
    },
    createIntent: grant => authorized(grant, 'create'),
    bind: (grant, acquisition) => authorized(grant, 'bind', { acquisition }),
    beforeDispatch: (grant, phase) => authorized(grant, phase),
    nativeAccepted: grant => observe(grant, 'native'),
    mainTerminal: grant => observe(grant, 'main'),
    outerClosed() { /* Receiver-owned physical probe, never a client assertion. */ },
    reconciliationRequired: (grant, reason) => authorized(grant, 'reconcile', { reason }),
    complete(grant, proof, finalize) {
      const key = `complete:${grant.token}`;
      if (!pending.has(key)) {
        const task = (async () => {
          await (pending.get(grant.token) ?? Promise.resolve()).catch(() => {});
          await settle('complete', { sourceBot: sourceFor(grant), grant: { ...grant }, proof }, key, () => finalize?.());
        })();
        pending.set(key, task); void task.catch(error => { pending.delete(key); logger.warn(`[capacity] ${key} preparation failed; caller must reconcile: ${String(error)}`); });
      }
      return false;
    },
    recoverClosed(binding, proof, finalize) {
      const key = `recover:${binding.runId}:${binding.attemptId}`;
      if (recovered.has(key)) return true;
      if (!pending.has(key)) {
        const task = (async () => {
          const prepared = readExecutionCapacityPreparation(binding);
          if (!prepared || prepared.subject.receiverBot !== target.larkAppId) throw new Error('capacity recovery binding mismatch');
          const sourceBot = (prepared.snapshot.chatBinding as { larkAppId?: string } | undefined)?.larkAppId ?? target.larkAppId;
          origins.set(prepared.subject.subjectId, sourceBot);
          await settle('recover', { sourceBot, prepared, proof }, key, finalize);
        })();
        pending.set(key, task); void task.catch(error => { pending.delete(key); logger.warn(`[capacity] ${key} preparation failed; caller must reconcile: ${String(error)}`); });
      }
      return false;
    },
    async failUnexecuted(grant, reason) {
      const sourceBot = sourceFor(grant);
      publishExecutionCapacityRollback(grant, reason, 'pending', 'sender');
      const response = await reconcile('fail', { sourceBot, grant, reason });
      const result = response.body.rollback;
      if (response.status !== 200 || !result || !['released', 'already_released', 'retained'].includes(result.status)
        || digest(result.grant) !== digest(exactRollbackGrant(grant))) throw new Error('exact rollback acknowledgement unavailable');
      if (result.status !== 'retained') publishExecutionCapacityRollback(grant, reason, 'released', 'sender');
      return result;
    },
    async recoverUnexecuted(prepared) {
      const sourceBot = (prepared.snapshot.chatBinding as { larkAppId?: string } | undefined)?.larkAppId ?? target.larkAppId;
      const duties = pendingExecutionCapacitySenderRollbacks(prepared);
      const response = await reconcile('rollback', { sourceBot, prepared });
      if (response.status !== 200 || response.body.requestId !== prepared.requestId || response.body.subjectId !== prepared.subject.subjectId
        || typeof response.body.settled !== 'boolean') throw new Error('exact rollback recovery acknowledgement unavailable');
      if (response.body.settled && duties.length) {
        if (!Array.isArray(response.body.rollbacks)) throw new Error('exact sender rollback acknowledgements unavailable');
        for (const duty of duties) {
          const matching = response.body.rollbacks.filter((result: ExecutionCapacityRollbackResult) => result
            && (result.status === 'released' || result.status === 'already_released')
            && digest(result.grant) === digest(exactRollbackGrant(duty.grant)));
          if (matching.length !== 1) throw new Error('exact sender rollback acknowledgement changed');
        }
        // Only this already-authenticated, exact-grant response closes sender duty.
        for (const duty of duties) publishExecutionCapacityRollback(duty.grant, duty.reason, 'released', 'sender');
      }
      return response.body.settled;
    },
  };
}
