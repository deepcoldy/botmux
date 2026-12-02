import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { tmuxSocketPathIn } from '../src/adapters/backend/tmux-socket-root.js';
import { TmuxBackend } from '../src/adapters/backend/tmux-backend.js';
import { config } from '../src/config.js';
import { nativeStatusRelayWitnessMatchesTarget } from '../src/core/native-status-relay-witness.js';
import * as store from '../src/services/session-store.js';
import type { NativeStatusRelayWitness, Session, WorkerToDaemon } from '../src/types.js';
import { loadWorkerPoolMessageHandlers } from './helpers/worker-pool-message-harness.js';

const APP_ID = 'app_fixture';
const WORKER_GENERATION = 5;

let directory: string;
let previousDirectory: string;
let session: Session;
let witness: NativeStatusRelayWitness;

beforeEach(() => {
  directory = realpathSync(mkdtempSync(join(tmpdir(), 'native-relay-checkpoint-')));
  previousDirectory = config.session.dataDir;
  config.session.dataDir = directory;
  store.init(APP_ID);
  session = store.createSession('oc_chat', 'om_root', 'fixture', 'group', 'thread');
  const sessionName = TmuxBackend.sessionName(session.sessionId);
  Object.assign(session, {
    larkAppId: APP_ID,
    backendType: 'tmux',
    cliId: 'claude-code',
    workerGeneration: WORKER_GENERATION,
    persistentBackendTarget: {
      backendType: 'tmux', sessionName, socketRoot: directory, socketName: 'botmux',
    },
  });
  store.updateSession(session);
  witness = {
    version: 1,
    larkAppId: APP_ID,
    sessionId: session.sessionId,
    bootId: '27fc0520-8d35-4d22-ad52-daeb76cbb9ad',
    route: {
      socketPath: tmuxSocketPathIn(directory, process.getuid?.() ?? -1, 'botmux'),
      sessionName,
      sessionId: '$1',
      paneId: '%2',
      serverPid: 123,
      serverStartTicks: '100',
    },
    relay: {
      pid: 456,
      startTicks: '200',
      device: '1',
      inode: '20',
      sha256: 'a'.repeat(64),
      launchPlanDigest: 'b'.repeat(64),
      launchNonceDigest: 'c'.repeat(64),
    },
  };
});

afterEach(() => {
  config.session.dataDir = previousDirectory;
  store.init(APP_ID);
  rmSync(directory, { recursive: true, force: true });
});

type Attestation = Extract<WorkerToDaemon, { type: 'local_process_attestation' }>;

function harness() {
  const worker = {};
  const ds = { worker, workerGeneration: WORKER_GENERATION, session, larkAppId: APP_ID };
  const ownsLifecycleMutation = vi.fn(() => true);
  const handle = loadWorkerPoolMessageHandlers(['local_process_attestation'], {
    ds,
    worker,
    workerGeneration: WORKER_GENERATION,
    effectiveCliId: 'claude-code',
    ownsLifecycleMutation,
    nativeStatusRelayWitnessMatchesTarget,
    sessionStore: store,
    logger: { warn: vi.fn() },
    scheduleActiveRuntimePatch: vi.fn(),
    t: 'relay checkpoint fixture',
  });
  const attest = (fields: Partial<Attestation> = {}) => handle({
    type: 'local_process_attestation',
    backendType: 'tmux',
    credentialIsolated: false,
    cliPid: 789,
    cliProcStart: '201',
    cliSpawnGeneration: 1,
    ...fields,
  });
  return { attest, ds, ownsLifecycleMutation };
}

describe.skipIf(typeof process.getuid !== 'function')('daemon native program-status relay checkpoint', () => {
  it('persists an attestation and keeps it after witness-free IPC and stale metadata updates', () => {
    const { attest } = harness();
    const stale = structuredClone(session);
    attest({ nativeStatusRelayWitness: witness });
    expect(session.nativeStatusRelayWitness).toEqual(witness);
    attest({ cliSpawnGeneration: 2 });
    stale.title = 'late metadata';
    store.updateSession(stale);
    store.init(APP_ID);
    expect(store.getOwnedSession(session.sessionId)).toMatchObject({
      title: 'late metadata',
      nativeStatusRelayWitness: witness,
    });
  });

  it('ignores relays reported by stale, reattached, or transferring worker lifetimes', () => {
    const { attest, ds, ownsLifecycleMutation } = harness();
    attest({ cliSpawnGeneration: 3 });
    attest({ cliSpawnGeneration: 2, nativeStatusRelayWitness: witness });
    attest({ cliSpawnGeneration: 3, statuslineReattach: true, nativeStatusRelayWitness: witness });
    ownsLifecycleMutation.mockReturnValue(false);
    attest({ cliSpawnGeneration: 3, nativeStatusRelayWitness: witness });
    ownsLifecycleMutation.mockReturnValue(true);
    ds.workerGeneration++;
    attest({ cliSpawnGeneration: 3, nativeStatusRelayWitness: witness });
    expect(store.getSessionFresh(session.sessionId)?.nativeStatusRelayWitness).toBeUndefined();
  });

  it('accepts only a checkpoint for the current durable worker generation and route', () => {
    const { attest } = harness();
    attest({ nativeStatusRelayWitness: witness });
    const prior = structuredClone(witness);
    const otherSocket = { ...witness, route: { ...witness.route, socketPath: '/tmp/unrelated-socket' } };
    const otherBot = { ...witness, larkAppId: 'unrelated-bot' };
    attest({ nativeStatusRelayWitness: otherSocket });
    attest({ nativeStatusRelayWitness: otherBot });
    attest({ nativeStatusRelayWitness: { ...witness, relay: { ...witness.relay, pid: 789 } } });
    expect(store.recordNativeStatusRelayWitness(session, WORKER_GENERATION - 1, witness)).toBe(false);
    expect(store.getSessionFresh(session.sessionId)?.nativeStatusRelayWitness).toEqual(prior);
  });

  it('rejects checkpoint writes from non-owner processes', () => {
    store.init(APP_ID, { owner: false });
    expect(store.recordNativeStatusRelayWitness(session, WORKER_GENERATION, witness)).toBe(false);
    expect(store.getSessionFresh(session.sessionId)?.nativeStatusRelayWitness).toBeUndefined();
  });

  it('does not let a metadata writer introduce a missing checkpoint', () => {
    session.nativeStatusRelayWitness = witness;
    store.updateSession(session);
    expect(session.nativeStatusRelayWitness).toBeUndefined();
    expect(store.getSessionFresh(session.sessionId)?.nativeStatusRelayWitness).toBeUndefined();
  });
});
