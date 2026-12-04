import { unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { loadWorkerFunction } from './worker-function-harness.js';
import { RELAY_ORIGIN_CAPABILITY_BASENAME, revokeManagedOriginCapabilityFile, revokeManagedOriginScopedCapabilityFile,
  managedOriginCapabilityPath, managedOriginScopedCapabilityPath } from '../../src/core/managed-origin-capability.js';

/** Drive the production turn-revocation closure with only its durable inputs.
 * Used by the real host-read child fixture, not as a substitute implementation. */
export function revokeProtectedTurnForTest(input: {
  dataDir: string; sessionId: string; channelId: string; token: string; turnId: string; dispatchAttempt: number;
}): void {
  process.env.SESSION_DATA_DIR = input.dataDir;
  const revoked = { token: input.token, turnId: input.turnId, dispatchAttempt: input.dispatchAttempt };
  const scope: Record<string, unknown> = {
    sandboxRelayCapability: revoked,
    sandboxRelayOutbox: undefined,
    sandboxPolicyCapability: undefined,
    publishedOriginContractScope: undefined,
    currentVcMeetingImTurnOrigin: undefined,
    sessionId: input.sessionId,
    workerSessionEventScope: undefined,
    readIsolationOriginChannelId: input.channelId,
    send: () => undefined,
    join, unlinkSync, RELAY_ORIGIN_CAPABILITY_BASENAME,
    revokeManagedOriginCapabilityFile,
    revokeManagedOriginScopedCapabilityFile: (path: string) => revokeManagedOriginScopedCapabilityFile(path,
      process.env.BOTMUX_TEST_UNLINK_FAILURE === '1'
        ? () => { throw new Error('synthetic scoped unlink failure'); }
        : unlinkSync),
    managedOriginCapabilityPath, managedOriginScopedCapabilityPath,
  };
  scope.unlinkManagedOriginCapabilityFiles = loadWorkerFunction('unlinkManagedOriginCapabilityFiles', scope);
  const complete = loadWorkerFunction('completeManagedTurnOriginRevocation', scope);
  complete(revoked, input.turnId, input.dispatchAttempt);
}
