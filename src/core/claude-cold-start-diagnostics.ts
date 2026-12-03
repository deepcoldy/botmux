import { createHash } from 'node:crypto';
import type { WorkerAdmissionDecision } from './worker-budget.js';

type NativeBirth = { pid: number; start: string };

export type ColdStartPromptReady = {
  cliSpawnGeneration: number;
  evidence: 'screen' | 'external' | 'program-status' | 'unspecified';
  /** Worker-local birth already attested for this generation when the prompt became ready. */
  processBirth?: NativeBirth;
};

type ProcessAttestation = {
  backendType: string;
  cliSpawnGeneration?: number;
  cliPid?: number;
  cliProcStart?: string;
  statuslineReattach?: boolean;
};

type ColdStartFork = {
  sessionId: string;
  turnId: string;
  dispatchAttempt: number;
  worker: { pid?: number };
  workerGeneration: number;
  admissionStartedAt: number;
  admittedAt: number;
  decision: WorkerAdmissionDecision;
  afterMarginalRetry: boolean;
};

type UnresolvedReason = 'native-replaced' | 'native-not-direct' | 'native-birth-unverified' | 'prompt-birth-unverified';

type ColdStartObservation = {
  sessionId: string;
  turnHash: string;
  dispatchAttempt: number;
  daemonPid: number;
  workerPid: number;
  workerGeneration: number;
  admissionCheckMs: number;
  admissionToForkMs: number;
  availableMemoryBytes?: number;
  availableMemorySource: WorkerAdmissionDecision['pressure']['availableMemorySource'];
  memoryFullAvg10?: number;
  reserveBytes: number;
  memoryAdmissionEnabled: boolean;
  memoryProbeWarnings: number;
  afterMarginalRetry: boolean;
} & (
  | { stage: 'forked' | 'worker-exit' }
  | { stage: 'unresolved'; reason: UnresolvedReason }
  | {
      stage: 'prompt-ready';
      forkToPromptReadyMs: number;
      cliSpawnGeneration: number;
      attestedPid: number;
      attestedStart: string;
      readinessEvidence: ColdStartPromptReady['evidence'];
    }
);

const elapsed = (start: number, end: number): number => Math.round((end - start) * 100) / 100;

function parseNativeBirth(pid: unknown, start: unknown): NativeBirth | undefined {
  return typeof pid === 'number' && Number.isSafeInteger(pid) && pid > 1 && typeof start === 'string'
    && /^\d{1,20}$/.test(start) ? { pid, start } : undefined;
}

function sameNativeBirth(a: NativeBirth, b: NativeBirth): boolean {
  return a.pid === b.pid && a.start === b.start;
}

export function observeClaudeColdStart(
  fork: ColdStartFork,
  log: (observation: ColdStartObservation) => void,
  readProcessBirth: (pid: number) => string | undefined,
  now = () => performance.now(),
) {
  const { worker, workerGeneration, admittedAt, decision } = fork;
  const workerPid = worker.pid;
  if (!workerPid || !decision.allowed || !/^[a-zA-Z0-9_-]{1,128}$/.test(fork.sessionId)) return;
  const forkedAt = now();
  const record = {
    sessionId: fork.sessionId,
    turnHash: createHash('sha256').update(fork.turnId).digest('hex'),
    dispatchAttempt: fork.dispatchAttempt,
    daemonPid: process.pid,
    workerPid,
    workerGeneration,
    admissionCheckMs: elapsed(fork.admissionStartedAt, admittedAt),
    admissionToForkMs: elapsed(admittedAt, forkedAt),
    availableMemoryBytes: decision.pressure.availableMemoryBytes,
    availableMemorySource: decision.pressure.availableMemorySource,
    memoryFullAvg10: decision.pressure.memoryFullAvg10,
    reserveBytes: decision.policy.minAvailableMemoryBytes,
    memoryAdmissionEnabled: decision.policy.memoryAdmissionEnabled,
    memoryProbeWarnings: decision.pressure.warnings.length,
    afterMarginalRetry: fork.afterMarginalRetry,
  };
  let attestation: NativeBirth | undefined;
  let ready: { birth: NativeBirth; evidence: ColdStartPromptReady['evidence']; at: number } | undefined;
  let finished = false;
  const emit = (observation: ColdStartObservation): void => {
    try { log(observation); } catch { /* Diagnostic delivery has no admission authority. */ }
  };
  const owns = (candidate: ColdStartFork['worker'], generation: number): boolean =>
    !finished && worker === candidate && workerGeneration === generation && worker.pid === workerPid;
  const unresolved = (reason: UnresolvedReason): void => {
    finished = true;
    emit({ ...record, stage: 'unresolved', reason });
  };
  const publishReady = (): void => {
    if (!ready || !attestation) return;
    if (!sameNativeBirth(ready.birth, attestation)) {
      unresolved('prompt-birth-unverified');
      return;
    }
    const { pid, start } = attestation;
    finished = true;
    let currentBirth: string | undefined;
    try {
      currentBirth = readProcessBirth(pid);
    } catch { /* A failed lookup supplies no birth evidence. */ }
    if (currentBirth !== start) {
      unresolved('native-birth-unverified');
      return;
    }
    emit({ ...record, stage: 'prompt-ready', forkToPromptReadyMs: elapsed(forkedAt, ready.at),
      cliSpawnGeneration: 1, attestedPid: pid, attestedStart: start, readinessEvidence: ready.evidence });
  };
  emit({ ...record, stage: 'forked' });
  return {
    pending: () => !finished,
    process(candidate: ColdStartFork['worker'], generation: number, value: ProcessAttestation): void {
      if (!owns(candidate, generation)) return;
      if (value.backendType !== 'tmux' || value.statuslineReattach) {
        unresolved('native-not-direct');
        return;
      }
      if ((value.cliSpawnGeneration ?? 0) > 1) {
        unresolved('native-replaced');
        return;
      }
      const birth = value.cliSpawnGeneration === 1 ? parseNativeBirth(value.cliPid, value.cliProcStart) : undefined;
      if (!birth) return;
      if (attestation && !sameNativeBirth(attestation, birth)) {
        unresolved('native-replaced');
        return;
      }
      attestation = birth;
      publishReady();
    },
    prompt(candidate: ColdStartFork['worker'], generation: number, value: ColdStartPromptReady): void {
      if (!owns(candidate, generation) || ready || value.cliSpawnGeneration !== 1
        || !['screen', 'external', 'program-status', 'unspecified'].includes(value.evidence)) return;
      const birth = parseNativeBirth(value.processBirth?.pid, value.processBirth?.start);
      if (!birth) {
        unresolved('prompt-birth-unverified');
        return;
      }
      ready = { birth, evidence: value.evidence, at: now() };
      publishReady();
    },
    exit(candidate: ColdStartFork['worker'], generation: number): void {
      if (!owns(candidate, generation)) return;
      finished = true;
      emit({ ...record, stage: 'worker-exit' });
    },
  };
}
