import './helpers/require-fenced-data-dir.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadWorkerFunction } from './helpers/worker-function-harness.js';
import { ActiveTurnAuthority } from '../src/core/active-turn-authority.js';
import { CodexAppTurnDispatchQueue } from '../src/utils/codex-app-turn-dispatch.js';
import { CodexAppControlRecordApplicationGate } from '../src/utils/codex-app-control.js';
import { resolveBytedcliAuthority, type BytedcliAuthorityDependencies } from '../src/core/bytedcli-broker-authority.js';
import { parseBytedcliOperation } from '../src/core/bytedcli-operation-policy.js';
import { readProcessStartIdentity } from '../src/utils/process-identity.js';
import type { TrustedCaller } from '../src/types.js';

const roots: string[] = [];
afterEach(() => { vi.useRealTimers(); roots.splice(0).forEach(root => rmSync(root, { recursive: true, force: true })); });

function authorityFixture(caller: TrustedCaller) {
  const start = readProcessStartIdentity(process.pid)!;
  const sessionId = 's-codex-listener-recovery';
  const ds: any = {
    session: { sessionId, status: 'active', backendType: 'tmux' },
    larkAppId: 'cli_listener_probe', chatId: 'oc_listener_probe', workerGeneration: 7,
    worker: { pid: process.pid, killed: false },
    localProcessAttestation: { backendType: 'tmux', workerGeneration: 7, cliPid: process.pid, cliProcStart: start },
    managedTurnOrigin: {
      capability: 'ca'.repeat(32), turnId: 'om_observed', identityTurnId: 'om_observed',
      trustedCaller: caller, callerOpenId: caller.requestUserOpenId,
      preexistingProcessIdentities: [`${process.pid}:${start}`],
    },
  };
  const dataDir = mkdtempSync(join(tmpdir(), 'codex-listener-recovery-')); roots.push(dataDir);
  const requested: string[] = [];
  const policy = { enabled: true, tools: ['bytedcli'], bytecloudExecution: 'read-machine-write-actor', credentialSource: 'local' };
  const deps: BytedcliAuthorityDependencies = {
    daemonBootId: 'boot', dataDir, findSession: id => id === sessionId ? ds : undefined,
    policy: () => policy, contains: () => true, canTalk: () => true,
    identity: async (_app, id) => { requested.push(id); return { openId: id, type: 'user', email: `${id}@example.test` }; },
    unionIdentity: async () => undefined, schedule: () => undefined, authEpoch: () => 0, bindingKey: () => 'binding',
  };
  const operation = parseBytedcliOperation(['codebase', 'mr', 'create', '--repo', 'ns/repo', '--head', 'feature', '--base', 'master', '--title', 'demo']);
  const authorize = () => resolveBytedcliAuthority(deps, sessionId, { pid: process.pid, procStart: start }, operation);
  return { requested, authorize };
}

async function recoverCaller(observedByListener: boolean): Promise<TrustedCaller> {
  const trustedCaller: TrustedCaller = { requestLarkAppId: 'cli_listener_probe', requestUserOpenId: 'ou_observed',
    senderType: 'user', ...(observedByListener ? { observedByListener: true as const } : {}) };
  const entry = { state: 'prepared', dispatchId: 'dispatch-observed', turnId: 'om_observed', dispatchAttempt: 3,
    requesterOpenId: 'ou_observed', requesterIsBot: false, deliverySink: 'lark', trustedCaller };
  const queue = new CodexAppTurnDispatchQueue(); queue.restore([entry]);
  const authority = new ActiveTurnAuthority();
  const scope: Record<string, any> = {
    currentBotmuxTurnId: 'om_finished', currentBotmuxDispatchAttempt: 2,
    queuedTypeAheadTurns: [], activeTurnAuthority: authority,
    codexAppGenerationCommits: [{ generation: 'g1', committedThrough: 41 }], codexAppRecoveredDispatches: [entry],
    codexAppTurnDispatchQueue: queue, codexAppControlProven: true,
    codexAppControlRecordApplicationGate: new CodexAppControlRecordApplicationGate(),
    codexAppControlStateValue: { status: 'active', identities: [{ generation: 'g1' }] },
    lastInitConfig: { cliId: 'codex-app', larkAppId: 'cli_listener_probe', managedOriginAckGeneration: 5 },
    markerQueuedTurnStillLive: () => true, workerSessionEventScope: { isExecutionSettled: () => false },
    setCaptureIdentity: (turnId: string, attempt: number, caller: string) => {
      scope.currentBotmuxTurnId = turnId; scope.currentBotmuxDispatchAttempt = attempt; scope.turnCallerOpenId = caller;
    },
    markerIdentityTurnId: (id: string) => id,
    publishSandboxRelayCapability: vi.fn(() => {
      scope.publishedCaller = authority.snapshot()?.caller;
      scope.sandboxRelayCapability = { turnId: scope.currentBotmuxTurnId, dispatchAttempt: scope.currentBotmuxDispatchAttempt,
        applied: new Promise(resolve => setTimeout(() => resolve(true), 100)) };
      return true;
    }),
  };
  scope.adoptInitialActiveTurn = loadWorkerFunction('adoptInitialActiveTurn', scope);
  for (const name of ['activeAuthorityMatchesMarker', 'confirmCodexAppSubmittedOrigin', 'takeCodexAppSubmittedTurn']) {
    scope[name] = loadWorkerFunction(name, scope);
  }
  const submitted = scope.takeCodexAppSubmittedTurn('om_observed', 'g1', 42);
  await vi.advanceTimersByTimeAsync(100);
  await expect(submitted).resolves.toBe(true);
  return scope.publishedCaller;
}

describe('Codex App recovered caller provenance reaches broker authorization', () => {
  it('keeps a listener-observed human behind the missing-binding actor fence', async () => {
    vi.useFakeTimers();
    const original = authorityFixture({ requestLarkAppId: 'cli_listener_probe', requestUserOpenId: 'ou_observed',
      senderType: 'user', observedByListener: true });
    await expect(original.authorize()).resolves.toMatchObject({ ok: false, errorCode: 'actor_required' });
    expect(original.requested).toEqual([]);

    const recoveredCaller = await recoverCaller(true);
    expect(recoveredCaller).toMatchObject({ observedByListener: true, senderType: 'user', requestUserOpenId: 'ou_observed' });
    const recovered = authorityFixture(recoveredCaller);
    await expect(recovered.authorize()).resolves.toMatchObject({ ok: false, errorCode: 'actor_required' });
    expect(recovered.requested).toEqual([]);
  });

  it('does not block an ordinary direct human successor', async () => {
    vi.useFakeTimers();
    const recoveredCaller = await recoverCaller(false);
    expect(recoveredCaller).not.toHaveProperty('observedByListener');
    const direct = authorityFixture(recoveredCaller);
    await expect(direct.authorize()).resolves.toMatchObject({ ok: true, authority: {
      actor: { credentialOpenId: 'ou_observed' }, personalAuthOpenId: 'ou_observed',
    } });
  });
});
