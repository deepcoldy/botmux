import { describe, expect, it, vi } from 'vitest';
import { loadWorkerFunction } from './helpers/worker-function-harness.js';

describe('native relay worker ownership fence', () => {
  it('withholds markers, attestation and runtime process ownership before payload proof', () => {
    const scope = {
      effectiveBackendType: 'tmux',
      backend: { getChildPid: vi.fn(() => 100), cliPid: 100 },
      lastInitConfig: { cliId: 'claude-code' },
      cliSpawnGeneration: 7,
      deferredNativeRelayOwnership: { panePid: 100, generation: 7, payloadPid: undefined as number | undefined },
      sessionId: 'session',
      cliPidMarker: '/unused/100',
      rpcEnginePidMarker: undefined,
      process: { env: {}, platform: 'linux' },
      withPidMarkerLock: vi.fn(),
      currentCliCredentialIsolated: false,
      readProcessStartIdentity: (pid: number) => `birth-${pid}`,
      readAttestedProcessStartIdentity: (pid: number) => `birth-${pid}`,
      send: vi.fn(),
    };
    const marker = loadWorkerFunction<() => void>('writeCliPidMarker', scope);
    const attest = loadWorkerFunction<(pid: number, engine?: number, opts?: { republishTurnOrigin: boolean }) => boolean>(
      'publishLocalProcessAttestation', scope,
    );
    const runtime = loadWorkerFunction<(binding: { physicalId: string }) => object>('runtimeIdentityForContract', scope);
    const binding = { physicalId: 'unverified-binding' };
    marker();
    expect(attest(100, undefined, { republishTurnOrigin: false })).toBe(false);
    expect(runtime(binding)).toEqual({ backend: 'tmux', physicalId: binding.physicalId, proof: 'opaque' });
    expect(scope.withPidMarkerLock).not.toHaveBeenCalled();
    expect(scope.send).not.toHaveBeenCalled();

    scope.deferredNativeRelayOwnership.payloadPid = 150;
    expect(attest(100, undefined, { republishTurnOrigin: false })).toBe(false);
    expect(runtime(binding)).toEqual({ backend: 'tmux', physicalId: binding.physicalId, proof: 'opaque' });
    expect(scope.send).not.toHaveBeenCalled();

    scope.backend.cliPid = 150;
    scope.cliPidMarker = '/unused/150';
    marker();
    expect(attest(150, undefined, { republishTurnOrigin: false })).toBe(true);
    expect(scope.withPidMarkerLock).toHaveBeenCalledExactlyOnceWith('/unused/150', expect.any(Function));
    expect(scope.send).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      type: 'local_process_attestation', cliPid: 150, cliProcStart: 'birth-150', cliSpawnGeneration: 7,
    }));
    expect(runtime(binding)).toEqual({ backend: 'tmux', physicalId: '150:birth-150', proof: 'process_start' });
  });
});
