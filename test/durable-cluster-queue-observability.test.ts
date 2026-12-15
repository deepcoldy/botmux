import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { DurableCoordinationStore, DurableJson } from '../src/services/durable-coordination.js';
import {
  buildClusterQueuesSummary,
  CLUSTER_QUEUES_CRITICAL_CONTROL_AMBIGUOUS,
  CLUSTER_QUEUES_CRITICAL_LAG_MS,
  CLUSTER_QUEUES_CRITICAL_OUTBOX_AMBIGUOUS,
  CLUSTER_QUEUES_WARNING_LAG_MS,
  collectClusterOverview,
  evaluateClusterQueuesAlertLevel,
  formatClusterMetricsPrometheus,
} from '../src/services/durable-cluster-observability.js';
import { validateDurableCoordinationProviderResult } from '../src/services/durable-coordination-provider-protocol.js';
import { SqliteDurableCoordinationStore } from '../src/services/sqlite-durable-coordination.js';

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function createStore(now: () => number): SqliteDurableCoordinationStore {
  const dir = mkdtempSync(join(tmpdir(), 'botmux-queue-obs-'));
  tempDirs.push(dir);
  return new SqliteDurableCoordinationStore(join(dir, 'coordination.db'), { now });
}

function localFallback(now: number) {
  return {
    localReplicaId: 'rep-1',
    startedAt: now - 10_000,
    listLocalBots: () => [{ larkAppId: 'cli_a', activeSessions: 1, activeTurns: 0 }],
    listLocalSessions: () => [],
  };
}

describe('durable coordination queue health observability', () => {
  it('aggregates exact SQLite counts and oldest ready/ambiguous timestamps across inbox, outbox, and control operations', async () => {
    let now = 1_000_000;
    const store = createStore(() => now);

    // Empty store returns zeroed counts and omits optional oldest timestamps.
    expect(await store.readCoordinationQueueStats()).toEqual({
      sampledAt: 1_000_000,
      inbox: { queued: 0, claimed: 0, expiredClaims: 0, completed: 0 },
      outbox: { pending: 0, reserved: 0, attempting: 0, ambiguous: 0, delivered: 0, expiredReserved: 0, expiredAttempting: 0 },
      controlOperations: { pending: 0, attempting: 0, ambiguous: 0, completed: 0 },
    });

    // Seed inbox rows: 1 ready queued (visibleAt=1_000_000), 1 future backoff queued (visibleAt=1_500_000),
    // 1 live claimed, 1 expired claim, 1 completed.
    await store.enqueueInbox({
      eventId: 'in_ready',
      partitionKey: 'p_ready',
      payload: { msg: 1 },
      visibleAt: 1_000_000,
      createdAt: 1_000_000,
    });
    await store.enqueueInbox({
      eventId: 'in_future',
      partitionKey: 'p_future',
      payload: { msg: 2 },
      visibleAt: 1_500_000,
      createdAt: 1_000_000,
    });
    await store.enqueueInbox({
      eventId: 'in_expired',
      partitionKey: 'p_expired',
      payload: { msg: 3 },
      visibleAt: 1_000_000,
      createdAt: 1_000_000,
    });
    const expiredClaim = await store.claimNextInbox({
      workerId: 'w-dead',
      partitionKeys: ['p_expired'],
      leaseDurationMs: 5_000,
    });
    expect(expiredClaim?.event.eventId).toBe('in_expired');

    await store.enqueueInbox({
      eventId: 'in_completed',
      partitionKey: 'p_completed',
      payload: { msg: 4 },
      visibleAt: 1_000_000,
      createdAt: 1_000_000,
    });
    const compClaim = await store.claimNextInbox({
      workerId: 'w-ok',
      partitionKeys: ['p_completed'],
      leaseDurationMs: 60_000,
    });
    await store.completeInboxClaim(compClaim!);

    // Advance time past expiredClaim's lease (1_005_000) and claim a live row.
    now = 1_010_000;
    await store.enqueueInbox({
      eventId: 'in_live',
      partitionKey: 'p_live',
      payload: { msg: 5 },
      visibleAt: 1_010_000,
      createdAt: 1_010_000,
    });
    const liveClaim = await store.claimNextInbox({
      workerId: 'w-live',
      partitionKeys: ['p_live'],
      leaseDurationMs: 60_000,
    });
    expect(liveClaim?.event.eventId).toBe('in_live');

    // Seed outbox rows across all 5 states (using distinct session keys so FIFO does not block).
    const leaseFor = async (sessionKey: string) => {
      const acq = await store.acquireSessionLease({ sessionKey, ownerId: 'owner-1', leaseDurationMs: 60_000 });
      if (acq.kind !== 'acquired') throw new Error('expected lease');
      return acq.lease;
    };
    const l1 = await leaseFor('s1');
    const l2 = await leaseFor('s2');
    const l3 = await leaseFor('s3');
    const l4 = await leaseFor('s4');
    const l5 = await leaseFor('s5');
    const l6 = await leaseFor('s6');

    await store.enqueueOutbox({
      lease: l1,
      message: { messageId: 'out_pending_ready', sessionKey: 's1', payload: { text: 'a' }, visibleAt: 1_002_000, createdAt: 1_002_000 },
    });
    await store.enqueueOutbox({
      lease: l6,
      message: { messageId: 'out_pending_future', sessionKey: 's6', payload: { text: 'f' }, visibleAt: 1_900_000, createdAt: 1_000_000 },
    });
    await store.enqueueOutbox({
      lease: l2,
      message: { messageId: 'out_reserved', sessionKey: 's2', payload: { text: 'b' }, visibleAt: 1_000_000, createdAt: 1_000_000 },
    });
    await store.enqueueOutbox({
      lease: l3,
      message: { messageId: 'out_attempting', sessionKey: 's3', payload: { text: 'c' }, visibleAt: 1_000_000, createdAt: 1_000_000 },
    });
    await store.enqueueOutbox({
      lease: l4,
      message: { messageId: 'out_ambiguous', sessionKey: 's4', payload: { text: 'd' }, visibleAt: 1_000_000, createdAt: 1_000_000 },
    });
    await store.enqueueOutbox({
      lease: l5,
      message: { messageId: 'out_delivered', sessionKey: 's5', payload: { text: 'e' }, visibleAt: 1_000_000, createdAt: 1_000_000 },
    });

    // Reserve and transition s2 (reserved), s3 (attempting), s4 (ambiguous at t=1_010_000), s5 (delivered).
    const reserved: string[] = [];
    for (let i = 0; i < 5; i += 1) {
      const r = await store.reserveNextOutbox({ workerId: 'pump-1', leaseDurationMs: 60_000 });
      if (!r) break;
      reserved.push(r.record.messageId);
      if (r.record.messageId === 'out_pending_ready') {
        // Put s1 back to pending with its ready visibleAt=1_002_000.
        const b = await store.beginOutboxAttempt({ reservation: r });
        if (b.kind === 'applied') {
          await store.retryOutboxAttempt({ attempt: b.attempt, visibleAt: 1_002_000, error: 'retry' });
        }
      } else if (r.record.messageId === 'out_attempting') {
        await store.beginOutboxAttempt({ reservation: r });
      } else if (r.record.messageId === 'out_ambiguous') {
        const b = await store.beginOutboxAttempt({ reservation: r });
        if (b.kind === 'applied') {
          await store.markOutboxAmbiguous({ attempt: b.attempt, error: 'timeout' });
        }
      } else if (r.record.messageId === 'out_delivered') {
        const b = await store.beginOutboxAttempt({ reservation: r });
        if (b.kind === 'applied') {
          await store.completeOutboxAttempt({ attempt: b.attempt, receipt: { ok: true } });
        }
      }
    }
    expect(reserved).toContain('out_reserved');

    // Seed control operations across all 4 states.
    await store.enqueueControlOperation({
      lease: l1,
      operation: { operationId: 'op_pending', sessionKey: 's1', payload: { a: 1 }, createdAt: 1_000_000 },
    });
    await store.enqueueControlOperation({
      lease: l2,
      operation: { operationId: 'op_attempting', sessionKey: 's2', payload: { a: 2 }, createdAt: 1_000_000 },
    });
    await store.beginControlOperationAttempt({ lease: l2, operationId: 'op_attempting' });

    await store.enqueueControlOperation({
      lease: l3,
      operation: { operationId: 'op_ambiguous', sessionKey: 's3', payload: { a: 3 }, createdAt: 1_000_000 },
    });
    const opAmb = await store.beginControlOperationAttempt({ lease: l3, operationId: 'op_ambiguous' });
    if (opAmb.kind === 'applied') {
      await store.markControlOperationAmbiguous({ attempt: opAmb.attempt, error: 'lost' });
    }

    await store.enqueueControlOperation({
      lease: l4,
      operation: { operationId: 'op_completed', sessionKey: 's4', payload: { a: 4 }, createdAt: 1_000_000 },
    });
    const opComp = await store.beginControlOperationAttempt({ lease: l4, operationId: 'op_completed' });
    if (opComp.kind === 'applied') {
      await store.completeControlOperationAttempt({ attempt: opComp.attempt, result: { ok: true } });
    }

    now = 1_025_000;
    const stats = await store.readCoordinationQueueStats();
    expect(stats).toEqual({
      sampledAt: 1_025_000,
      inbox: {
        queued: 2, // in_ready + in_future
        claimed: 1, // in_live
        expiredClaims: 1, // in_expired
        completed: 1, // in_completed
        oldestQueuedAt: 1_000_000, // ready/expired row, not future backoff
      },
      outbox: {
        pending: 2, // out_pending_ready + out_pending_future
        reserved: 1,
        attempting: 1,
        ambiguous: 1,
        delivered: 1,
        expiredReserved: 0,
        expiredAttempting: 0,
        oldestPendingAt: 1_002_000,
        oldestAmbiguousAt: 1_010_000,
      },
      controlOperations: {
        pending: 1,
        attempting: 1,
        ambiguous: 1,
        completed: 1,
        oldestAmbiguousAt: 1_010_000,
      },
    });

    // Verify overview + Prometheus exposition include all queue metrics & ages.
    const overview = await collectClusterOverview({
      coordinationMode: 'primary',
      localReplicaId: 'rep-1',
      store,
      localFallback: localFallback(now),
      now: () => now,
    });
    expect(overview.queues).toMatchObject({
      supported: true,
      sampledAt: 1_025_000,
      alertLevel: 'warning',
      inbox: { queued: 2, claimed: 1, expiredClaims: 1, completed: 1, oldestQueuedAgeMs: 25_000 },
      outbox: { pending: 2, reserved: 1, attempting: 1, ambiguous: 1, delivered: 1, oldestPendingAgeMs: 23_000, oldestAmbiguousAgeMs: 15_000 },
      controlOperations: { pending: 1, attempting: 1, ambiguous: 1, completed: 1, oldestAmbiguousAgeMs: 15_000 },
    });

    const prom = formatClusterMetricsPrometheus(overview);
    expect(prom).toContain('botmux_cluster_section_degraded{section="queues"} 0');
    expect(prom).toContain('botmux_cluster_durable_inbox_rows{state="queued"} 2');
    expect(prom).toContain('botmux_cluster_durable_inbox_rows{state="expired_claims"} 1');
    expect(prom).toContain('botmux_cluster_durable_inbox_oldest_queued_age_seconds 25');
    expect(prom).toContain('botmux_cluster_durable_outbox_rows{state="ambiguous"} 1');
    expect(prom).toContain('botmux_cluster_durable_outbox_oldest_pending_age_seconds 23');
    expect(prom).toContain('botmux_cluster_durable_outbox_oldest_ambiguous_age_seconds 15');
    expect(prom).toContain('botmux_cluster_durable_control_operations_rows{state="ambiguous"} 1');
    expect(prom).toContain('botmux_cluster_durable_control_operations_oldest_ambiguous_age_seconds 15');
    expect(prom).toContain('botmux_cluster_durable_queues_alert 1');

    // App-scoped overview does not misattribute cluster-wide queue totals to a single app.
    const appOverview = await collectClusterOverview({
      coordinationMode: 'primary',
      localReplicaId: 'rep-1',
      store,
      larkAppId: 'cli_a',
      localFallback: localFallback(now),
      now: () => now,
    });
    expect(appOverview.queues?.supported).toBe(false);

    await store.close();
  });

  it('evaluates ok, warning, and critical alert thresholds accurately at exact boundaries', () => {
    expect(evaluateClusterQueuesAlertLevel({
      inboxExpiredClaims: 0,
      inboxOldestQueuedAgeMs: CLUSTER_QUEUES_WARNING_LAG_MS - 1,
      outboxAmbiguous: 0,
      outboxOldestPendingAgeMs: CLUSTER_QUEUES_WARNING_LAG_MS - 1,
      controlAmbiguous: 0,
    })).toBe('ok');

    expect(evaluateClusterQueuesAlertLevel({
      inboxExpiredClaims: 1, outboxAmbiguous: 0, controlAmbiguous: 0,
    })).toBe('warning');
    expect(evaluateClusterQueuesAlertLevel({
      inboxExpiredClaims: 0, outboxAmbiguous: 1, controlAmbiguous: 0,
    })).toBe('warning');
    expect(evaluateClusterQueuesAlertLevel({
      inboxExpiredClaims: 0, outboxAmbiguous: 0, controlAmbiguous: 1,
    })).toBe('warning');
    expect(evaluateClusterQueuesAlertLevel({
      inboxExpiredClaims: 0, inboxOldestQueuedAgeMs: CLUSTER_QUEUES_WARNING_LAG_MS, outboxAmbiguous: 0, controlAmbiguous: 0,
    })).toBe('warning');
    expect(evaluateClusterQueuesAlertLevel({
      inboxExpiredClaims: 0, outboxAmbiguous: 0, outboxOldestPendingAgeMs: CLUSTER_QUEUES_WARNING_LAG_MS, controlAmbiguous: 0,
    })).toBe('warning');

    expect(evaluateClusterQueuesAlertLevel({
      inboxExpiredClaims: 0, outboxAmbiguous: CLUSTER_QUEUES_CRITICAL_OUTBOX_AMBIGUOUS, controlAmbiguous: 0,
    })).toBe('critical');
    expect(evaluateClusterQueuesAlertLevel({
      inboxExpiredClaims: 0, outboxAmbiguous: 0, controlAmbiguous: CLUSTER_QUEUES_CRITICAL_CONTROL_AMBIGUOUS,
    })).toBe('critical');
    expect(evaluateClusterQueuesAlertLevel({
      inboxExpiredClaims: 0, inboxOldestQueuedAgeMs: CLUSTER_QUEUES_CRITICAL_LAG_MS, outboxAmbiguous: 0, controlAmbiguous: 0,
    })).toBe('critical');
    expect(evaluateClusterQueuesAlertLevel({
      inboxExpiredClaims: 0, outboxAmbiguous: 0, outboxOldestPendingAgeMs: CLUSTER_QUEUES_CRITICAL_LAG_MS, controlAmbiguous: 0,
    })).toBe('critical');

    const criticalSummary = buildClusterQueuesSummary({
      sampledAt: 500_000,
      inbox: { queued: 1, claimed: 0, expiredClaims: 0, completed: 0, oldestQueuedAt: 100_000 },
      outbox: { pending: 0, reserved: 0, attempting: 0, ambiguous: 0, delivered: 0, expiredReserved: 0, expiredAttempting: 0 },
      controlOperations: { pending: 0, attempting: 0, ambiguous: 0, completed: 0 },
    });
    expect(criticalSummary.alertLevel).toBe('critical');
    expect(criticalSummary.inbox.oldestQueuedAgeMs).toBe(400_000);

    // Expired outbox attempts/reservations escalate exactly like ambiguity.
    expect(evaluateClusterQueuesAlertLevel({
      inboxExpiredClaims: 0, outboxAmbiguous: 0, outboxExpiredAttempting: 1, controlAmbiguous: 0,
    })).toBe('warning');
    expect(evaluateClusterQueuesAlertLevel({
      inboxExpiredClaims: 0, outboxAmbiguous: 0, outboxExpiredAttempting: CLUSTER_QUEUES_CRITICAL_OUTBOX_AMBIGUOUS, controlAmbiguous: 0,
    })).toBe('critical');
    expect(evaluateClusterQueuesAlertLevel({
      inboxExpiredClaims: 0, outboxAmbiguous: 0, outboxExpiredReserved: 1, controlAmbiguous: 0,
    })).toBe('warning');
    expect(evaluateClusterQueuesAlertLevel({
      inboxExpiredClaims: 0, outboxAmbiguous: 0, outboxExpiredAttempting: 0, outboxExpiredReserved: 0, controlAmbiguous: 0,
    })).toBe('ok');

    // Critical threshold applies to ambiguous + expired-attempting SUM, so the
    // severity does not jump when the reserve reaper reclassifies the same row.
    expect(evaluateClusterQueuesAlertLevel({
      inboxExpiredClaims: 0, outboxAmbiguous: CLUSTER_QUEUES_CRITICAL_OUTBOX_AMBIGUOUS - 1,
      outboxExpiredAttempting: 1, controlAmbiguous: 0,
    })).toBe('critical');
    expect(evaluateClusterQueuesAlertLevel({
      inboxExpiredClaims: 0, outboxAmbiguous: CLUSTER_QUEUES_CRITICAL_OUTBOX_AMBIGUOUS - 1,
      outboxExpiredAttempting: 0, controlAmbiguous: 0,
    })).toBe('warning');
    expect(evaluateClusterQueuesAlertLevel({
      inboxExpiredClaims: 0, outboxAmbiguous: CLUSTER_QUEUES_CRITICAL_OUTBOX_AMBIGUOUS,
      outboxExpiredAttempting: 0, controlAmbiguous: 0,
    })).toBe('critical');
  });

  it('degrades queues independently without breaking core sections or emitting fake zero Prometheus series', async () => {
    const now = 1_000_000;
    const store = createStore(() => now);
    const failingQueueStore = Object.assign(Object.create(Object.getPrototypeOf(store)), store, {
      readCoordinationQueueStats: async () => { throw new Error('queue_stats_timeout'); },
    }) as DurableCoordinationStore;

    const overview = await collectClusterOverview({
      coordinationMode: 'primary',
      localReplicaId: 'rep-1',
      store: failingQueueStore,
      localFallback: localFallback(now),
      now: () => now,
    });
    expect(overview.queues?.supported).toBe(false);
    expect(overview.degradedSections).toContainEqual({
      section: 'queues',
      error: 'queue_stats_timeout',
      reason: 'failed',
    });

    const prom = formatClusterMetricsPrometheus(overview);
    expect(prom).toContain('botmux_cluster_section_degraded{section="queues"} 1');
    expect(prom).not.toContain('botmux_cluster_durable_inbox_rows');
    expect(prom).not.toContain('botmux_cluster_durable_queues_alert');

    // Legacy store without readCoordinationQueueStats reports supported:false cleanly with no degraded section.
    const legacyStore = Object.assign(Object.create(Object.getPrototypeOf(store)), store, {
      readCoordinationQueueStats: undefined,
    }) as DurableCoordinationStore;
    const legacyOverview = await collectClusterOverview({
      coordinationMode: 'primary',
      localReplicaId: 'rep-1',
      store: legacyStore,
      localFallback: localFallback(now),
      now: () => now,
    });
    expect(legacyOverview.queues?.supported).toBe(false);
    expect(legacyOverview.degradedSections).toEqual([]);
    // A legacy provider must not emit synthetic zero queue series or an alert gauge
    // just because the queues object exists with supported:false.
    const legacyProm = formatClusterMetricsPrometheus(legacyOverview);
    expect(legacyProm).not.toContain('botmux_cluster_durable_inbox_rows');
    expect(legacyProm).not.toContain('botmux_cluster_durable_outbox_rows');
    expect(legacyProm).not.toContain('botmux_cluster_durable_queues_alert');
    expect(legacyProm).toContain('botmux_cluster_section_degraded{section="queues"} 0');

    await store.close();
  });

  it('validates readCoordinationQueueStats protocol results strictly and rejects every malformed shape', () => {
    const validStats = {
      sampledAt: 100_000,
      inbox: { queued: 1, claimed: 2, expiredClaims: 0, completed: 5, oldestQueuedAt: 95_000 },
      outbox: { pending: 1, reserved: 0, attempting: 1, ambiguous: 1, delivered: 10, oldestPendingAt: 99_000, oldestAmbiguousAt: 90_000, expiredReserved: 0, expiredAttempting: 1, oldestExpiredAttemptingAt: 88_000 },
      controlOperations: { pending: 0, attempting: 0, ambiguous: 1, completed: 3, oldestAmbiguousAt: 85_000 },
    };
    expect(validateDurableCoordinationProviderResult('readCoordinationQueueStats', validStats as unknown as DurableJson)).toEqual(validStats);

    const malformedCases: Array<[string, unknown]> = [
      ['null', null],
      ['negative sampledAt', { ...validStats, sampledAt: -1 }],
      ['string sampledAt', { ...validStats, sampledAt: '100000' }],
      ['missing inbox', { ...validStats, inbox: undefined }],
      ['negative inbox.queued', { ...validStats, inbox: { ...validStats.inbox, queued: -1 } }],
      ['float inbox.expiredClaims', { ...validStats, inbox: { ...validStats.inbox, expiredClaims: 1.5 } }],
      ['invalid inbox.oldestQueuedAt', { ...validStats, inbox: { ...validStats.inbox, oldestQueuedAt: '95000' } }],
      ['missing outbox', { ...validStats, outbox: null }],
      ['negative outbox.ambiguous', { ...validStats, outbox: { ...validStats.outbox, ambiguous: -1 } }],
      ['negative outbox.expiredAttempting', { ...validStats, outbox: { ...validStats.outbox, expiredAttempting: -1 } }],
      ['float outbox.expiredReserved', { ...validStats, outbox: { ...validStats.outbox, expiredReserved: 1.5 } }],
      ['missing outbox.expiredReserved', { ...validStats, outbox: { ...validStats.outbox, expiredReserved: undefined } }],
      ['missing outbox.expiredAttempting', { ...validStats, outbox: { ...validStats.outbox, expiredAttempting: undefined } }],
      ['expiredReserved exceeds reserved', { ...validStats, outbox: { ...validStats.outbox, reserved: 0, expiredReserved: 1 } }],
      ['expiredAttempting exceeds attempting', { ...validStats, outbox: { ...validStats.outbox, attempting: 0, expiredAttempting: 1 } }],
      ['invalid outbox.oldestExpiredAttemptingAt', { ...validStats, outbox: { ...validStats.outbox, oldestExpiredAttemptingAt: '88000' } }],
      ['invalid outbox.oldestPendingAt', { ...validStats, outbox: { ...validStats.outbox, oldestPendingAt: -5 } }],
      ['invalid outbox.oldestAmbiguousAt', { ...validStats, outbox: { ...validStats.outbox, oldestAmbiguousAt: '90000' } }],
      ['missing controlOperations', { ...validStats, controlOperations: undefined }],
      ['negative controlOperations.completed', { ...validStats, controlOperations: { ...validStats.controlOperations, completed: -1 } }],
      ['invalid controlOperations.oldestAmbiguousAt', { ...validStats, controlOperations: { ...validStats.controlOperations, oldestAmbiguousAt: 1.2 } }],
    ];
    for (const [label, payload] of malformedCases) {
      expect(
        () => validateDurableCoordinationProviderResult('readCoordinationQueueStats', payload as DurableJson),
        `expected rejection for ${label}`,
      ).toThrow(/invalid readCoordinationQueueStats result/);
    }
  });

  it('keeps inbox buckets distinguishable with asymmetric counts and a strict active/expired split', async () => {
    let now = 1_000_000;
    const store = createStore(() => now);
    const enqueue = async (eventId: string, partitionKey: string, visibleAt: number = now) => {
      await store.enqueueInbox({ eventId, partitionKey, payload: { eventId }, visibleAt, createdAt: now });
    };

    // Four queued rows (one still in future backoff). Total claimed-state rows
    // below is 3, so a queued/claimed predicate swap cannot hide behind equal counts.
    await enqueue('q1', 'pq1');
    await enqueue('q2', 'pq2');
    await enqueue('q3-future', 'pq3', now + 100_000);
    await enqueue('q4', 'pq4');

    // Two live claims with long leases.
    for (const [id, pk] of [['a1', 'pa1'], ['a2', 'pa2']] as const) {
      await enqueue(id, pk);
      const claim = await store.claimNextInbox({ workerId: 'w', partitionKeys: [pk], leaseDurationMs: 60_000 });
      expect(claim?.event.eventId).toBe(id);
    }

    // One short claim that is expired by the sampling time, and one completed row.
    await enqueue('e1', 'pe1');
    const expiredClaim = await store.claimNextInbox({ workerId: 'w-dead', partitionKeys: ['pe1'], leaseDurationMs: 1_000 });
    expect(expiredClaim?.event.eventId).toBe('e1');
    await enqueue('c1', 'pc1');
    const completedClaim = await store.claimNextInbox({ workerId: 'w-ok', partitionKeys: ['pc1'], leaseDurationMs: 60_000 });
    await store.completeInboxClaim(completedClaim!);

    now = 1_010_000;
    const stats = await store.readCoordinationQueueStats();
    expect(stats.inbox).toEqual({
      queued: 4,
      claimed: 2,
      expiredClaims: 1,
      completed: 1,
      oldestQueuedAt: 1_000_000,
    });
    await store.close();
  });

  it('omits oldest timestamps and ages when all rows are still in future backoff', async () => {
    const now = 2_000_000;
    const store = createStore(() => now);

    await store.enqueueInbox({
      eventId: 'future-in',
      partitionKey: 'pf-in',
      payload: { msg: 1 },
      visibleAt: now + 60_000,
      createdAt: now,
    });
    const lease = await store.acquireSessionLease({ sessionKey: 's-future', ownerId: 'owner-1', leaseDurationMs: 60_000 });
    if (lease.kind !== 'acquired') throw new Error('expected lease');
    await store.enqueueOutbox({
      lease: lease.lease,
      message: {
        messageId: 'future-out',
        sessionKey: 's-future',
        payload: { text: 'later' },
        visibleAt: now + 60_000,
        createdAt: now,
      },
    });

    const stats = await store.readCoordinationQueueStats();
    expect(stats.inbox.queued).toBe(1);
    expect(stats.inbox.oldestQueuedAt).toBeUndefined();
    expect(stats.outbox.pending).toBe(1);
    expect(stats.outbox.oldestPendingAt).toBeUndefined();

    const summary = buildClusterQueuesSummary(stats);
    expect(summary.inbox.oldestQueuedAgeMs).toBeUndefined();
    expect(summary.outbox.oldestPendingAgeMs).toBeUndefined();
    expect(summary.alertLevel).toBe('ok');
    await store.close();
  });

  it('surfaces lease-expired attempting rows as ambiguous risk without a driving reserve', async () => {
    // Regression for the false-green: the attempting->ambiguous reaper only runs
    // inside reserveNextOutbox. A stopped pump never calls it, so read-only stats
    // must derive the expired attempt from claim_until instead of reporting ok.
    let now = 1_000_000;
    const store = createStore(() => now);
    const lease = await store.acquireSessionLease({ sessionKey: 's-att', ownerId: 'owner-1', leaseDurationMs: 60_000 });
    if (lease.kind !== 'acquired') throw new Error('expected lease');
    await store.enqueueOutbox({
      lease: lease.lease,
      message: { messageId: 'm-att', sessionKey: 's-att', payload: {}, visibleAt: 1_000_000, createdAt: 1_000_000 },
    });
    const reservation = await store.reserveNextOutbox({ workerId: 'w1', leaseDurationMs: 1_000 });
    expect(reservation?.record.messageId).toBe('m-att');
    const begin = await store.beginOutboxAttempt({ reservation: reservation! });
    expect(begin.kind).toBe('applied');

    now = 1_400_000; // 399s past the 1s lease; intentionally no reserve in between
    const expiredStats = await store.readCoordinationQueueStats();
    expect(expiredStats.outbox).toMatchObject({ attempting: 1, ambiguous: 0, expiredAttempting: 1 });
    expect(expiredStats.outbox.oldestExpiredAttemptingAt).toBe(1_000_000);
    const expiredOverview = await collectClusterOverview({
      coordinationMode: 'primary',
      localReplicaId: 'rep-1',
      store,
      localFallback: localFallback(now),
      now: () => now,
    });
    const expiredSummary = expiredOverview.queues!;
    expect(expiredSummary.outbox.expiredAttempting).toBe(1);
    expect(expiredSummary.outbox.oldestExpiredAttemptingAgeMs).toBe(400_000);
    expect(expiredSummary.alertLevel).toBe('warning');
    const prom = formatClusterMetricsPrometheus(expiredOverview);
    expect(prom).toContain('botmux_cluster_durable_outbox_expired_claims{kind="attempting"} 1');
    expect(prom).toContain('botmux_cluster_durable_queues_alert 1');

    // The next reserve reaps the row to ambiguous (and returns no new candidate).
    const next = await store.reserveNextOutbox({ workerId: 'w2', leaseDurationMs: 1_000 });
    expect(next).toBeUndefined();
    const reaped = await store.readCoordinationQueueStats();
    expect(reaped.outbox).toMatchObject({ attempting: 0, ambiguous: 1, expiredAttempting: 0 });
    await store.close();
  });

  it('keeps critical severity stable across the reaper for a mixed ambiguous/expired set', async () => {
    // 9 already-ambiguous rows + 1 lease-expired attempting row = 10 unresolved.
    // The reaper only reclassifies the same row; the alert level must not jump.
    let now = 1_000_000;
    const store = createStore(() => now);
    const seedAmbiguous = async (i: number) => {
      const sessionKey = `s-amb-${i}`;
      const lease = await store.acquireSessionLease({ sessionKey, ownerId: 'owner-1', leaseDurationMs: 60_000 });
      if (lease.kind !== 'acquired') throw new Error('expected lease');
      await store.enqueueOutbox({
        lease: lease.lease,
        message: { messageId: `m-amb-${i}`, sessionKey, payload: {}, visibleAt: 1_000_000, createdAt: 1_000_000 },
      });
      const reservation = await store.reserveNextOutbox({ workerId: 'w', leaseDurationMs: 60_000 });
      const begin = await store.beginOutboxAttempt({ reservation: reservation! });
      if (begin.kind !== 'applied') throw new Error('begin failed');
      await store.markOutboxAmbiguous({ attempt: begin.attempt, error: 'timeout' });
    };
    for (let i = 0; i < 9; i += 1) await seedAmbiguous(i);

    // One expired attempting row on its own session.
    const attLease = await store.acquireSessionLease({ sessionKey: 's-att', ownerId: 'owner-1', leaseDurationMs: 60_000 });
    if (attLease.kind !== 'acquired') throw new Error('expected lease');
    await store.enqueueOutbox({
      lease: attLease.lease,
      message: { messageId: 'm-att', sessionKey: 's-att', payload: {}, visibleAt: 1_000_000, createdAt: 1_000_000 },
    });
    const attRes = await store.reserveNextOutbox({ workerId: 'w', leaseDurationMs: 1_000 });
    const attBegin = await store.beginOutboxAttempt({ reservation: attRes! });
    if (attBegin.kind !== 'applied') throw new Error('begin att failed');

    now = 1_400_000;
    const before = await store.readCoordinationQueueStats();
    expect(before.outbox).toMatchObject({ ambiguous: 9, attempting: 1, expiredAttempting: 1 });
    const beforeSummary = buildClusterQueuesSummary(before);
    expect(beforeSummary.alertLevel).toBe('critical');

    // One reserve runs the reaper across all expired attempting rows.
    await store.reserveNextOutbox({ workerId: 'w2', leaseDurationMs: 1_000 });
    const after = await store.readCoordinationQueueStats();
    expect(after.outbox).toMatchObject({ ambiguous: 10, attempting: 0, expiredAttempting: 0 });
    const afterSummary = buildClusterQueuesSummary(after);
    expect(afterSummary.alertLevel).toBe('critical');
    await store.close();
  });

  it('counts lease-expired reserved rows as ready lag even before replacement reclaims them', async () => {
    // Regression for the second false-green: an expired reservation is immediately
    // reclaimable by the reserve predicate but oldestPendingAt only read `pending`.
    let now = 1_000_000;
    const store = createStore(() => now);
    const lease = await store.acquireSessionLease({ sessionKey: 's-res', ownerId: 'owner-1', leaseDurationMs: 60_000 });
    if (lease.kind !== 'acquired') throw new Error('expected lease');
    await store.enqueueOutbox({
      lease: lease.lease,
      message: { messageId: 'm-res', sessionKey: 's-res', payload: {}, visibleAt: 1_000_000, createdAt: 1_000_000 },
    });
    const reservation = await store.reserveNextOutbox({ workerId: 'w1', leaseDurationMs: 1_000 });
    expect(reservation?.record.messageId).toBe('m-res');

    now = 1_400_000;
    const stats = await store.readCoordinationQueueStats();
    expect(stats.outbox).toMatchObject({ reserved: 1, expiredReserved: 1, oldestPendingAt: 1_000_000 });
    const overview = await collectClusterOverview({
      coordinationMode: 'primary',
      localReplicaId: 'rep-1',
      store,
      localFallback: localFallback(now),
      now: () => now,
    });
    const summary = overview.queues!;
    expect(summary.outbox.oldestPendingAgeMs).toBe(400_000);
    expect(summary.alertLevel).toBe('critical'); // 400s >= 300s critical lag
    const prom = formatClusterMetricsPrometheus(overview);
    expect(prom).toContain('botmux_cluster_durable_outbox_expired_claims{kind="reserved"} 1');
    expect(prom).toContain('botmux_cluster_durable_outbox_oldest_pending_age_seconds 400');

    // A replacement worker reclaims the very same row immediately.
    const replacement = await store.reserveNextOutbox({ workerId: 'replacement', leaseDurationMs: 1_000 });
    expect(replacement?.record.messageId).toBe('m-res');
    expect(replacement?.workerId).toBe('replacement');
    await store.close();
  });
});
