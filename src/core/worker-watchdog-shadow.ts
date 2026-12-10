import { createHmac, randomBytes } from 'node:crypto';
import type { ChildProcess } from 'node:child_process';
import { sendWorkerIpc } from './worker-ipc.js';
import {
  readWatchdogPolicy, watchdogPolicyKey, WorkerWatchdogTracking,
  type WatchdogSample, type WorkerWatchdogEvidence,
} from './worker-watchdog.js';

export interface WatchdogSubject {
  key: string;
  worker: ChildProcess;
  generation: number;
  birth: string;
  capture?: { revision: number; turnId?: string; dispatchAttempt?: number };
  gate: WatchdogSample['daemonGate'];
}

const PROBE_BUDGET_MS = 1_000;
const MAX_PROBES_PER_TICK = 16;

export function readWorkerWatchdogProbe(
  worker: ChildProcess, sequence: number, stop: AbortSignal, timeoutMs = PROBE_BUDGET_MS,
): Promise<WorkerWatchdogEvidence | undefined> {
  if (stop.aborted) return Promise.resolve(undefined);
  return new Promise(resolve => {
    let settled = false;
    function finish(evidence?: WorkerWatchdogEvidence) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      stop.removeEventListener('abort', missing);
      worker.removeListener('message', observe);
      worker.removeListener('exit', missing);
      worker.removeListener('disconnect', missing);
      resolve(evidence);
    }
    const missing = () => finish();
    const observe = (raw: unknown) => {
      if (!raw || typeof raw !== 'object') return;
      const msg = raw as { type?: string; sequence?: number; evidence?: WorkerWatchdogEvidence };
      if (msg.type === 'worker_watchdog_sample' && msg.sequence === sequence) finish(msg.evidence);
    };
    const timer = setTimeout(missing, timeoutMs);
    timer.unref?.();
    worker.on('message', observe);
    worker.once('exit', missing);
    worker.once('disconnect', missing);
    stop.addEventListener('abort', missing, { once: true });
    void sendWorkerIpc(worker, { type: 'worker_watchdog_probe', sequence }).catch(missing);
  });
}

interface ShadowDeps {
  env(): Readonly<Record<string, string | undefined>>;
  subjects(): Iterable<WatchdogSubject>;
  current(key: string): WatchdogSubject | undefined;
  now(): number;
  log(line: string, attention: boolean): void;
  probe?: typeof readWorkerWatchdogProbe;
}

/** Phase 2 has no effect port, no TERM import, and nothing in the evaluation can
 * change admission, readiness, input storage or recovery, regardless of policy. */
export function startWorkerWatchdogShadow(deps: ShadowDeps): () => void {
  const stop = new AbortController();
  const salt = randomBytes(32);
  const tracks = new Map<string, { tracker: WorkerWatchdogTracking; lastAlert?: string }>();
  let sequence = 0;
  let cursor = 0;
  let policyKey: string | undefined;
  let timer: ReturnType<typeof setTimeout>;
  const probe = deps.probe ?? readWorkerWatchdogProbe;
  const numeric = (value: unknown) => typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
  function schedule(delay: number) {
    if (stop.signal.aborted) return;
    timer = setTimeout(() => void tick(), delay);
    timer.unref?.();
  }
  async function tick() {
    if (stop.signal.aborted) return;
    const tickAt = deps.now();
    const policy = readWatchdogPolicy(deps.env());
    const key = watchdogPolicyKey(policy);
    if (key !== policyKey) {
      policyKey = key;
      tracks.clear();
      if (policy.invalid) deps.log(JSON.stringify({ event: 'invalid_policy', policyVersion: 1, mode: 'dry-run' }), true);
    }
    try {
      if (policy.mode === 'off') return;
      const busy = [...new Map([...deps.subjects()].filter(s => s.gate === 'busy').map(s => [s.worker, s])).values()];
      const live = new Set(busy.map(s => s.key));
      for (const k of tracks.keys()) if (!live.has(k)) tracks.delete(k);
      if (!busy.length) return;
      const batch = Array.from({ length: Math.min(MAX_PROBES_PER_TICK, busy.length) },
        (_, index) => busy[(cursor + index) % busy.length]);
      cursor = (cursor + batch.length) % busy.length;
      await Promise.all(batch.map(async subject => {
        if (stop.signal.aborted) return;
        const requestedAt = deps.now();
        const seq = ++sequence;
        let evidence: WorkerWatchdogEvidence | undefined;
        try { evidence = await probe(subject.worker, seq, stop.signal); }
        catch { /* Unreadable is not a quiet sample. */ }
        if (stop.signal.aborted || watchdogPolicyKey(readWatchdogPolicy(deps.env())) !== key) return;
        const current = deps.current(subject.key);
        const owns = !!current && current.worker === subject.worker
          && current.generation === subject.generation && current.birth === subject.birth;
        const capture = current?.capture;
        if (evidence && (!capture || capture.revision !== evidence.captureRevision
          || capture.turnId !== evidence.turnId || capture.dispatchAttempt !== evidence.dispatchAttempt)) evidence = undefined;
        const state = tracks.get(subject.key) ?? { tracker: new WorkerWatchdogTracking() };
        tracks.set(subject.key, state);
        const now = deps.now();
        const decision = state.tracker.record({ sequence: seq, requestedAt,
          workerGeneration: subject.generation, processStart: subject.birth,
          ownsCurrentWorker: owns, daemonGate: current?.gate ?? 'unknown', evidence }, policy, now);
        const attemptKey = createHmac('sha256', salt).update(JSON.stringify([subject.key, subject.generation,
          evidence?.cliGeneration, evidence?.captureRevision, evidence?.turnId, evidence?.dispatchAttempt])).digest('hex').slice(0, 24);
        const attention = decision.verdict === 'would_term' || decision.verdict === 'suspect'
          || decision.verdict === 'manual_attention';
        const tag = attention ? `${attemptKey}:${decision.case}:${decision.verdict}` : undefined;
        deps.log(JSON.stringify({ event: 'evaluation', policyVersion: 1, mode: policy.mode,
          ...decision, evidenceAgeMs: evidence ? Math.max(0, now - requestedAt) : null,
          coverage: { pty: !!evidence?.pty, api: !!evidence?.api, state: !!evidence?.state },
          queueDepth: numeric(evidence?.queueDepth), oldestEligibleAgeMs: numeric(evidence?.eligibleAgeMs),
          sampleSeq: seq, workerGeneration: subject.generation, attemptKey,
          recoveryOutcome: 'not_connected', latencyMs: Math.max(0, now - requestedAt),
        }), attention && state.lastAlert !== tag);
        state.lastAlert = tag;
      }));
    } catch {
      // Do not affect daemon admission or retain a partially consumed window.
      tracks.clear();
      deps.log(JSON.stringify({ event: 'evaluation_failed', policyVersion: 1, mode: policy.mode }), true);
    } finally {
      schedule(Math.max(1, policy.tickMs - Math.max(0, deps.now() - tickAt)));
    }
  }
  schedule(readWatchdogPolicy(deps.env()).tickMs);
  return () => {
    stop.abort();
    clearTimeout(timer);
    tracks.clear();
  };
}
