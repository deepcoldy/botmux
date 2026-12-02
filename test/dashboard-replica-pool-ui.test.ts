import React from 'react';
import TestRenderer, { act, type ReactTestInstance } from 'react-test-renderer';
import { describe, expect, it } from 'vitest';
import { MonitoringPage } from '../src/dashboard/web/monitoring-page.js';
import { ReplicaPoolPanel, type ReplicaPoolApiSnapshot } from '../src/dashboard/web/replica-pool-panel.js';

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

function textContent(node: ReactTestInstance): string {
  return node.children.map(child => {
    if (typeof child === 'string' || typeof child === 'number') return String(child);
    return textContent(child as ReactTestInstance);
  }).join('');
}

function makePrimarySnapshot(): ReplicaPoolApiSnapshot {
  return {
    ok: true,
    coordinationMode: 'primary',
    localReplicaId: 'pod-1',
    observedAt: 10_000,
    recommendedTarget: 'pod-2',
    summary: {
      total: 2,
      online: 2,
      serving: 1,
      draining: 1,
      drained: 0,
      offline: 0,
      totalActiveSessions: 5,
      totalActiveTurns: 2,
      totalMaxSessions: 20,
    },
    replicas: [
      {
        replicaId: 'pod-1',
        liveness: 'online',
        effectiveStatus: 'serving',
        desiredMode: 'serving',
        controlGeneration: 0,
        drainConfirmed: false,
        drained: false,
        claimPausedReasons: [],
        activeSessions: 4,
        activeTurns: 2,
        maxSessions: 10,
        cpuPercent: 35.2,
        memoryUsedBytes: 2 * 1024 ** 3,
        memoryLimitBytes: 8 * 1024 ** 3,
        versionTag: '3.60.0',
        bots: [{
          larkAppId: 'cli_a',
          status: 'serving',
          liveness: 'online',
          claimPausedReason: 'none',
          activeSessions: 4,
          activeTurns: 2,
          maxSessions: 10,
          appliedControlGeneration: 0,
        }],
      },
      {
        replicaId: 'pod-2',
        liveness: 'online',
        effectiveStatus: 'draining',
        desiredMode: 'draining',
        controlGeneration: 1,
        drainConfirmed: true,
        drained: false,
        claimPausedReasons: ['operator_drain'],
        activeSessions: 1,
        activeTurns: 0,
        maxSessions: 10,
        bots: [{
          larkAppId: 'cli_a',
          status: 'draining',
          liveness: 'online',
          claimPausedReason: 'operator_drain',
          activeSessions: 1,
          activeTurns: 0,
          maxSessions: 10,
          appliedControlGeneration: 1,
        }],
      },
    ],
  };
}

describe('dashboard replica pool panel', () => {
  it('stays hidden in single-instance disabled mode', () => {
    let renderer!: TestRenderer.ReactTestRenderer;
    act(() => {
      renderer = TestRenderer.create(React.createElement(ReplicaPoolPanel, {
        snapshot: {
          ...makePrimarySnapshot(),
          coordinationMode: 'disabled',
        },
      }));
    });
    expect(renderer.toJSON()).toBeNull();
  });

  it('renders cluster summary and triggers drain/resume mutations with error handling', async () => {
    const calls: Array<{ replicaId: string; action: 'drain' | 'resume' }> = [];
    let mutatedCount = 0;
    let failNext = false;

    let renderer!: TestRenderer.ReactTestRenderer;
    act(() => {
      renderer = TestRenderer.create(React.createElement(ReplicaPoolPanel, {
        snapshot: makePrimarySnapshot(),
        onMutated: () => { mutatedCount += 1; },
        mutateReplica: async (replicaId, action) => {
          calls.push({ replicaId, action });
          if (failNext) return { ok: false, error: 'replica_pool_admin_required' };
          return { ok: true };
        },
      }));
    });

    const fullText = textContent(renderer.root);
    expect(fullText).toContain('pod-1');
    expect(fullText).toContain('pod-2');
    expect(fullText).toContain('2/2');
    expect(fullText).toContain('5/20');

    const buttons = renderer.root.findAll(n => n.type === 'button');
    expect(buttons).toHaveLength(2);

    // pod-1 is serving -> button triggers drain.
    await act(async () => {
      await buttons[0]!.props.onClick();
    });
    expect(calls[0]).toEqual({ replicaId: 'pod-1', action: 'drain' });
    expect(mutatedCount).toBe(1);

    // pod-2 is draining -> button triggers resume; simulate 403 error surface.
    failNext = true;
    await act(async () => {
      await buttons[1]!.props.onClick();
    });
    expect(calls[1]).toEqual({ replicaId: 'pod-2', action: 'resume' });
    expect(mutatedCount).toBe(1);
    const alert = renderer.root.findByProps({ role: 'alert' });
    expect(textContent(alert)).toContain('replica_pool_admin_required');
  });

  it('renders inside MonitoringPage when primary replica snapshot is present', () => {
    let renderer!: TestRenderer.ReactTestRenderer;
    act(() => {
      renderer = TestRenderer.create(React.createElement(MonitoringPage, {
        initialCurrent: { supported: true, bots: [], sessions: [] },
        initialHistory: { supported: true, bots: [], sessions: [] },
        initialReplicas: makePrimarySnapshot(),
        poll: false,
      }));
    });
    const replicaBlocks = renderer.root.findAll(n =>
      n.type === 'section'
      && typeof n.props.className === 'string'
      && n.props.className.includes('replica-pool-block'));
    expect(replicaBlocks).toHaveLength(1);
  });
});
