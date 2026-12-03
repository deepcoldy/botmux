import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { observeClaudeColdStart } from '../src/core/claude-cold-start-diagnostics.js';
import { evaluateWorkerAdmission } from '../src/core/worker-budget.js';

const worker = { pid: 1001 };
const workerGeneration = 4;
const turnId = 'om_fixture_inbound';
const processAttestation = { cliSpawnGeneration: 1, cliPid: 1002, cliProcStart: '98765', backendType: 'tmux' };
const ready = {
  cliSpawnGeneration: 1,
  evidence: 'program-status',
  processBirth: { pid: processAttestation.cliPid, start: processAttestation.cliProcStart },
} as const;
const pressure = evaluateWorkerAdmission({
  totalMemoryBytes: 16 * 2 ** 30,
  availableMemoryBytes: 10 * 2 ** 30,
  totalMemorySource: 'cgroup-v2',
  availableMemorySource: 'cgroup-v2',
  memoryFullAvg10Source: 'cgroup-v2',
  warnings: [],
});

function setup(birth = processAttestation.cliProcStart) {
  const log = vi.fn();
  const proc = vi.fn(() => birth);
  let clock = 24;
  const trace = observeClaudeColdStart({
    sessionId: 'session-1', turnId, dispatchAttempt: 2, worker, workerGeneration,
    admissionStartedAt: 10, admittedAt: 14, decision: pressure, afterMarginalRetry: false,
  }, log, proc, () => clock)!;
  return { log, proc, trace, at: (ms: number) => { clock = ms; } };
}

describe('local Claude cold-start timing', () => {
  it.each([false, true])('joins a prompt carrying the exact cached birth in either arrival order (%s)', readyFirst => {
    const { log, proc, trace, at } = setup();
    expect(log).toHaveBeenCalledOnce();
    expect(proc).not.toHaveBeenCalled();
    if (readyFirst) {
      at(48);
      trace.prompt(worker, workerGeneration, ready);
      expect(log).toHaveBeenCalledOnce();
      expect(proc).not.toHaveBeenCalled();
      at(70);
      trace.process(worker, workerGeneration, processAttestation);
    } else {
      trace.process(worker, workerGeneration, processAttestation);
      at(48);
      trace.prompt(worker, workerGeneration, ready);
    }
    trace.prompt(worker, workerGeneration, ready);
    trace.process(worker, workerGeneration, processAttestation);
    trace.exit(worker, workerGeneration);
    expect(proc).toHaveBeenCalledExactlyOnceWith(processAttestation.cliPid);
    expect(log).toHaveBeenCalledTimes(2);
    expect(log).toHaveBeenLastCalledWith(expect.objectContaining({
      stage: 'prompt-ready', workerPid: worker.pid, workerGeneration, cliSpawnGeneration: 1,
      admissionCheckMs: 4, admissionToForkMs: 10, forkToPromptReadyMs: 24,
      attestedPid: processAttestation.cliPid, attestedStart: processAttestation.cliProcStart,
      readinessEvidence: 'program-status', turnHash: createHash('sha256').update(turnId).digest('hex'),
    }));
    expect(JSON.stringify(log.mock.calls)).not.toContain(turnId);
  });

  it.each([false, true])('censors a prompt without a cached birth even if a separate attestation exists (%s)', readyFirst => {
    const { log, proc, trace } = setup();
    const { processBirth: _missing, ...promptWithoutBirth } = ready;
    if (!readyFirst) trace.process(worker, workerGeneration, processAttestation);
    trace.prompt(worker, workerGeneration, promptWithoutBirth);
    trace.process(worker, workerGeneration, processAttestation);
    trace.prompt(worker, workerGeneration, ready);
    trace.exit(worker, workerGeneration);
    expect(log).toHaveBeenCalledTimes(2);
    expect(log).toHaveBeenLastCalledWith(expect.objectContaining({ stage: 'unresolved', reason: 'prompt-birth-unverified' }));
    expect(proc).not.toHaveBeenCalled();
    expect(trace.pending()).toBe(false);
  });

  it.each([false, true])('cannot borrow a different pid or birth from the same native generation (%s)', readyFirst => {
    const { log, proc, trace } = setup();
    const wrongBirth = readyFirst ? { ...ready.processBirth, start: '12345' } : { ...ready.processBirth, pid: 3456 };
    if (!readyFirst) trace.process(worker, workerGeneration, processAttestation);
    trace.prompt(worker, workerGeneration, { ...ready, processBirth: wrongBirth });
    trace.process(worker, workerGeneration, processAttestation);
    trace.prompt(worker, workerGeneration, ready);
    trace.exit(worker, workerGeneration);
    expect(log).toHaveBeenCalledTimes(2);
    expect(log).toHaveBeenLastCalledWith(expect.objectContaining({ stage: 'unresolved', reason: 'prompt-birth-unverified' }));
    expect(proc).not.toHaveBeenCalled();
  });

  it('ignores stale Worker evidence and records one unresolved in-worker replacement', () => {
    const { log, proc, trace } = setup();
    trace.process(worker, workerGeneration, processAttestation);
    trace.prompt({ pid: worker.pid }, workerGeneration, ready);
    trace.prompt(worker, workerGeneration + 1, ready);
    trace.prompt(worker, workerGeneration, { ...ready, cliSpawnGeneration: 2 });
    expect(log).toHaveBeenCalledOnce();
    expect(proc).not.toHaveBeenCalled();

    trace.process(worker, workerGeneration, { ...processAttestation, cliSpawnGeneration: 2 });
    trace.prompt(worker, workerGeneration, ready);
    trace.process(worker, workerGeneration, processAttestation);
    trace.exit(worker, workerGeneration);
    expect(log).toHaveBeenCalledTimes(2);
    expect(log).toHaveBeenLastCalledWith(expect.objectContaining({ stage: 'unresolved', reason: 'native-replaced' }));
    expect(proc).not.toHaveBeenCalled();
  });

  it.each([
    [{ backendType: 'pty' }, 'native-not-direct'],
    [{ statuslineReattach: true }, 'native-not-direct'],
    [{ cliPid: 3456 }, 'native-replaced'],
    [{ cliProcStart: '12345' }, 'native-replaced'],
  ] as const)('records one unresolved outcome when the current attestation changes (%j)', (change, reason) => {
    const { log, proc, trace } = setup();
    trace.process(worker, workerGeneration, processAttestation);
    trace.process(worker, workerGeneration, { ...processAttestation, ...change });
    trace.process(worker, workerGeneration, { ...processAttestation, ...change });
    trace.prompt(worker, workerGeneration, ready);
    trace.exit(worker, workerGeneration);
    expect(log).toHaveBeenCalledTimes(2);
    expect(log).toHaveBeenLastCalledWith(expect.objectContaining({ stage: 'unresolved', reason }));
    expect(proc).not.toHaveBeenCalled();
  });

  it.each([false, true])('records one unresolved outcome after birth mismatch or failed lookup (%s)', throws => {
    const { log, proc, trace } = setup('12345');
    if (throws) proc.mockImplementationOnce(() => { throw new Error('private lookup detail'); });
    trace.process(worker, workerGeneration, processAttestation);
    trace.prompt(worker, workerGeneration, ready);
    trace.process(worker, workerGeneration, processAttestation);
    trace.prompt(worker, workerGeneration, ready);
    trace.exit(worker, workerGeneration);
    expect(log).toHaveBeenCalledTimes(2);
    expect(log).toHaveBeenLastCalledWith(expect.objectContaining({ stage: 'unresolved', reason: 'native-birth-unverified' }));
    expect(log.mock.lastCall?.[0]).not.toHaveProperty('attestedStart');
    expect(JSON.stringify(log.mock.calls)).not.toContain('private lookup detail');
    expect(proc).toHaveBeenCalledExactlyOnceWith(processAttestation.cliPid);
    expect(trace.pending()).toBe(false);
  });

  it('records an exact child exit before readiness and refuses later evidence', () => {
    const { log, proc, trace } = setup();
    trace.exit(worker, workerGeneration - 1);
    expect(log).toHaveBeenCalledOnce();
    trace.exit(worker, workerGeneration);
    trace.prompt(worker, workerGeneration, ready);
    trace.process(worker, workerGeneration, processAttestation);
    expect(log).toHaveBeenCalledTimes(2);
    expect(log).toHaveBeenLastCalledWith(expect.objectContaining({ stage: 'worker-exit', workerGeneration }));
    expect(proc).not.toHaveBeenCalled();
  });
});
