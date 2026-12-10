import { describe, expect, it, vi } from 'vitest';
import { loadWorkerFunction } from './helpers/worker-function-harness.js';
import { workerSubmitHarness } from './helpers/worker-submit-harness.js';
import { diagnoseBackendSubmitFailure, shouldWaitThroughBusyTurn } from '../src/services/submit-failure-diagnosis.js';

// Regression for the overlap seam found in independent review of PR #5041:
// the argv start gate's boolean "holds" conflated "still cold (hold)" with
// "the store row was just recorded (confirmed)". When the deferred receipt
// read missed the row commit but the gate's fresh read saw it (or the chain
// was armed without a recheck), the chain fell through and emitted
// submit_unconfirmed even though submission was proven. The verdict is now
// tri-state and a positive confirmation finalizes instead of warning.

function wireChainScope(h: ReturnType<typeof workerSubmitHarness>) {
  const scope: Record<string, any> = h.scope;
  scope.SUBMIT_DEFERRED_RECHECK_MS = 5;
  scope.SUBMIT_DEFERRED_RECHECK_MAX_ATTEMPTS = 2;
  scope.diagnoseBackendSubmitFailure = diagnoseBackendSubmitFailure;
  scope.shouldWaitThroughBusyTurn = shouldWaitThroughBusyTurn;
  scope.dropFailedBridgeMark = vi.fn();
  scope.effectiveBackendType = 'pty';
  scope.lastPtyActivityAtMs = Date.now();
  return scope;
}

describe('argv start gate → submit warning chain', () => {
  it('finalizes (no submit_unconfirmed terminal) when the gate verdict is confirmed', async () => {
    const h = workerSubmitHarness();
    const scope = wireChainScope(h);

    const onConfirmed = vi.fn();
    const argvStartGate = vi.fn(() => ({ holds: false, confirmed: { cliSessionId: 'ses_opencode_1' } }));

    // Settlement's own receipt read stays absent (the read gap); the gate is
    // the read that positively sees the committed user row.
    const recheck = async () => false;

    h.schedule(
      'hello from argv',
      recheck,
      'transcript',
      'argv-bridge',
      undefined,
      1,
      { turnId: 'om_turn', dispatchAttempt: 1 },
      'failed',
      false,
      onConfirmed,
      { argvStartGate },
    );

    await new Promise((resolve) => setTimeout(resolve, 300));

    expect(argvStartGate).toHaveBeenCalled();
    expect(onConfirmed).toHaveBeenCalledWith('ses_opencode_1');
    const terminals = scope.emitTurnTerminal.mock.calls.map((c: unknown[]) => c[2]);
    expect(terminals).not.toContain('submit_unconfirmed');
  });

  it('still re-arms silently while the verdict is hold', async () => {
    const h = workerSubmitHarness();
    const scope = wireChainScope(h);

    const argvStartGate = vi.fn(() => ({ holds: true }));

    h.schedule(
      'hello from argv',
      async () => false,
      'transcript',
      'argv-bridge',
      undefined,
      1,
      { turnId: 'om_turn', dispatchAttempt: 1 },
      'failed',
      false,
      vi.fn(),
      { argvStartGate },
    );

    await new Promise((resolve) => setTimeout(resolve, 200));

    // Held: no terminal and the chain kept polling (more than one gate call).
    expect(scope.emitTurnTerminal).not.toHaveBeenCalled();
    expect(argvStartGate.mock.calls.length).toBeGreaterThan(1);
  });

  it('the real evaluator returns confirmed + latches when the durable store records', () => {
    const h = workerSubmitHarness();
    const scope: Record<string, any> = h.scope;
    scope.spawnArgvNeedsWorkingSeed = true;
    scope.spawnArgvInitialPromptBusy = false;
    scope.spawnArgvTurnStartEvidenceSeen = false;
    scope.spawnArgvTurnStartRecordedCliSessionId = undefined;
    scope.spawnArgvTurnStartEvidenceDeadlineMs = Date.now() + 90_000;
    scope.lastSpawnArgvDurableInitialPrompt = true;
    scope.lastSpawnArgvDurableInitialPromptSubmission = { baseline: 100, content: 'hello from argv' };
    scope.lastPtyOutputAtMs = Date.now();
    scope.SPAWN_ARGV_DURABLE_QUIET_FAILOPEN_MS = 90_000;
    scope.SPAWN_ARGV_TURN_START_EVIDENCE_GRACE_MS = 90_000;
    scope.spawnArgvSubmissionEvidence = undefined;
    scope.cliAdapter.findInitialPromptArgSubmission = () => ({ submitted: true, cliSessionId: 'ses_real_1' });

    const evaluate = loadWorkerFunction<() => { holds: boolean; confirmed?: { cliSessionId?: string } }>(
      'evaluateSpawnArgvTurnStartGate',
      scope,
    );

    const verdict = evaluate();
    expect(verdict.holds).toBe(false);
    expect(verdict.confirmed).toEqual({ cliSessionId: 'ses_real_1' });
    expect(scope.spawnArgvTurnStartEvidenceSeen).toBe(true);
    expect(scope.persistCliSessionId).toHaveBeenCalledWith('ses_real_1');
    // The boolean wrapper used by markPromptReady still means "do not hold".
    const holds = loadWorkerFunction<() => boolean>('spawnArgvTurnStartGateHolds', scope);
    expect(holds()).toBe(false);
  });

  it('the reattach downgrade (boolean cleared, object left) no longer probes as durable', () => {
    const h = workerSubmitHarness();
    const scope: Record<string, any> = h.scope;
    scope.spawnArgvNeedsWorkingSeed = true;
    scope.spawnArgvInitialPromptBusy = false;
    scope.spawnArgvTurnStartEvidenceSeen = false;
    scope.spawnArgvTurnStartEvidenceDeadlineMs = Date.now() + 90_000;
    // Post-reattach state: boolean cleared but the submission object lingers.
    scope.lastSpawnArgvDurableInitialPrompt = false;
    scope.lastSpawnArgvDurableInitialPromptSubmission = { baseline: 100, content: 'hello from argv' };
    scope.lastPtyOutputAtMs = Date.now();
    scope.SPAWN_ARGV_DURABLE_QUIET_FAILOPEN_MS = 90_000;
    scope.spawnArgvSubmissionEvidence = undefined;
    const probe = vi.fn(() => ({ submitted: false }));
    scope.cliAdapter.findInitialPromptArgSubmission = probe;

    const holds = loadWorkerFunction<() => boolean>('spawnArgvTurnStartGateHolds', scope);
    // No Pi bridge and no hidden evidence → historical first-idle behavior (false).
    expect(holds()).toBe(false);
    // The stale object must not drive a store probe.
    expect(probe).not.toHaveBeenCalled();
  });
});
