import './helpers/require-fenced-data-dir.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

let dataDir = '';
vi.mock('../src/config.js', async original => {
  const actual = await original<typeof import('../src/config.js')>();
  return { ...actual, config: { ...actual.config, session: { get dataDir() { return dataDir; } } } };
});

import * as store from '../src/services/session-store.js';
import * as capacity from '../src/services/execution-capacity.js';
import { resolveExecutionConcurrencyPolicy } from '../src/core/execution-capacity-policy.js';

const APP = 'cli_history_compact_test';
const BOOT = 'boot-history-compact';
const POLICY = resolveExecutionConcurrencyPolicy();

describe('execution-capacity settled history payload compaction', () => {
  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), 'botmux-cap-compact-'));
    store.init(APP);
  });
  afterEach(() => {
    rmSync(dataDir, { recursive: true, force: true });
  });

  function makeSession(suffix: string) {
    return store.createSession(`oc_${suffix}`, `om_${suffix}`, `session-${suffix}`, 'p2p', undefined, {
      source: 'user_message',
      creatorFacts: { receiverBot: APP, kind: 'human', stableId: `ou_${suffix}`, source: 'user_message', evidenceId: `ev_${suffix}` },
    });
  }

  it('strips large payloads from settled terminal history while preserving duplicate and conflict checks', () => {
    const s = makeSession('a');
    const bigPrompt = '<role>' + 'x'.repeat(40_000) + '</role>';
    const req: capacity.CapacityRequest = {
      id: 'req-big-1',
      kind: 'input',
      turnId: 'turn-big-1',
      payload: { content: bigPrompt, trustedCaller: { requestUserOpenId: 'ou_a', requestUserUnionId: 'on_a' } },
      trustedCaller: { requestUserOpenId: 'ou_a', requestUserUnionId: 'on_a' },
      state: 'prepared',
      admittedAt: Date.now(),
    };
    const granted = capacity.admitExecutionCapacity({ botId: APP, sessionId: s.sessionId, request: req, policy: POLICY, bootId: BOOT });
    expect(granted.kind).toBe('dispatch');
    if (granted.kind !== 'dispatch') return;
    capacity.markExecutionCapacityDispatch(APP, s.sessionId, granted.token, req.id, 1);
    capacity.observeExecutionCapacityInput(APP, s.sessionId, req.turnId, 1);
    expect(capacity.settleExecutionCapacityTurn(APP, s.sessionId, req.turnId, 1)).toBe(true);

    const state = store.readExecutionCapacityState(APP)!;
    const archived = state.records[s.sessionId]!.history[0]!;
    expect(archived.state).toBe('terminal');
    expect(archived.payload).toEqual({ content: '' });
    expect(archived.payloadSha256).toMatch(/^[a-f0-9]{64}$/);
    expect(Buffer.byteLength(JSON.stringify(state), 'utf8')).toBeLessThan(4_000);

    // Re-submitting the exact same request ID and payload still reports duplicate.
    const dup = capacity.admitExecutionCapacity({ botId: APP, sessionId: s.sessionId, request: req, policy: POLICY, bootId: BOOT });
    expect(dup).toEqual({ kind: 'duplicate' });

    // Re-submitting the same request ID with a modified payload still rejects as input_id_conflict.
    const conflict = capacity.admitExecutionCapacity({
      botId: APP,
      sessionId: s.sessionId,
      request: { ...req, payload: { ...req.payload, content: bigPrompt + '!' } },
      policy: POLICY,
      bootId: BOOT,
    });
    expect(conflict).toEqual({ kind: 'rejected', reason: 'input_id_conflict' });
  });

  it('preserves full payload on not_started history entries so retries dispatch the original content', () => {
    const s = makeSession('b');
    const prompt = 'retryable-original-prompt';
    const req: capacity.CapacityRequest = {
      id: 'req-retry-1',
      kind: 'fork',
      turnId: 'turn-retry-1',
      payload: { content: prompt },
      state: 'prepared',
      admittedAt: Date.now(),
    };
    const granted = capacity.admitExecutionCapacity({ botId: APP, sessionId: s.sessionId, request: req, policy: POLICY, bootId: BOOT });
    expect(granted.kind).toBe('dispatch');
    if (granted.kind !== 'dispatch') return;
    capacity.failExecutionCapacityStart(APP, s.sessionId, granted.token, 'pre-ipc failure');

    const archived = store.readExecutionCapacityState(APP)!.records[s.sessionId]!.history[0]!;
    expect(archived.outcome).toBe('not_started');
    expect(archived.payload.content).toBe(prompt);
    expect(archived.payloadSha256).toBeUndefined();

    const retried = capacity.admitExecutionCapacity({ botId: APP, sessionId: s.sessionId, request: req, policy: POLICY, bootId: BOOT });
    expect(retried.kind).toBe('dispatch');
    if (retried.kind === 'dispatch') expect(retried.request.payload.content).toBe(prompt);
  });

  it('compacts legacy uncompacted settled history on closed/idle records during stale-slot reconciliation', () => {
    const s = makeSession('c');
    const bigPrompt = 'legacy-' + 'z'.repeat(30_000);
    // Seed a legacy uncompacted settled record directly via mutateExecutionCapacity.
    store.mutateExecutionCapacity(APP, state => {
      state.records[s.sessionId] = {
        sessionId: s.sessionId,
        initiator: JSON.stringify([APP, 'ou_c']),
        phase: 'idle',
        order: state.nextOrder++,
        pending: [],
        inFlight: [],
        history: [{
          id: 'legacy-1',
          kind: 'input',
          turnId: 'legacy-turn-1',
          payload: { content: bigPrompt },
          state: 'terminal',
          admittedAt: Date.now() - 60_000,
        }],
      };
    });
    expect(Buffer.byteLength(JSON.stringify(store.readExecutionCapacityState(APP)), 'utf8')).toBeGreaterThan(30_000);

    capacity.reconcileExecutionCapacityStaleSlots({
      botId: APP,
      policy: POLICY,
      bootId: BOOT,
      now: Date.now(),
      inspect: () => ({ hasLiveWorker: false }),
    });

    const after = store.readExecutionCapacityState(APP)!;
    const entry = after.records[s.sessionId]!.history[0]!;
    expect(entry.payload).toEqual({ content: '' });
    expect(entry.payloadSha256).toMatch(/^[a-f0-9]{64}$/);
    expect(Buffer.byteLength(JSON.stringify(after), 'utf8')).toBeLessThan(3_000);
  });

  it('keeps small settled payloads (<= 256 bytes) intact without compaction overhead', () => {
    const s = makeSession('d');
    const req: capacity.CapacityRequest = {
      id: 'req-small-1',
      kind: 'input',
      turnId: 'turn-small-1',
      payload: { content: 'short-input' },
      state: 'prepared',
      admittedAt: Date.now(),
    };
    const granted = capacity.admitExecutionCapacity({ botId: APP, sessionId: s.sessionId, request: req, policy: POLICY, bootId: BOOT });
    expect(granted.kind).toBe('dispatch');
    if (granted.kind !== 'dispatch') return;
    capacity.markExecutionCapacityDispatch(APP, s.sessionId, granted.token, req.id, 1);
    capacity.observeExecutionCapacityInput(APP, s.sessionId, req.turnId, 1);
    expect(capacity.settleExecutionCapacityTurn(APP, s.sessionId, req.turnId, 1)).toBe(true);

    const archived = store.readExecutionCapacityState(APP)!.records[s.sessionId]!.history[0]!;
    expect(archived.payload).toEqual({ content: 'short-input' });
    expect(archived.payloadSha256).toBeUndefined();
  });
});
