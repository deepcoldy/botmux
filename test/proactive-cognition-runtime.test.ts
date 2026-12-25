import { afterEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import {
  COGNITION_BLACKBOARD_HARD_MAX_BYTES,
  COGNITION_CONTRACT_SCHEMA_VERSION,
  ProactiveCognitionEngine,
  evaluateAttentionBudget,
  isUtcQuietHour,
  renderHotBlackboard,
  type PluginObservationBatchEnvelope,
} from '../src/core/cognition/index.js';
import { parsePluginCognitionHealthSnapshot } from '../src/core/plugins/cognition-telemetry/protocol.js';
import { initCompiledWiki, lintCompiledWiki } from '../src/core/wiki/index.js';
import { createProactiveCognitionPluginServer } from '../examples/proactive-cognition-plugin/src/server.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

function createWikiWithLedger(): string {
  const dir = makeTempDir('cognition-wiki-');
  initCompiledWiki(dir, { template: 'team', now: new Date('2026-12-25T00:00:00Z') });
  mkdirSync(join(dir, 'ledger'), { recursive: true });
  writeFileSync(
    join(dir, 'ledger/schema.yaml'),
    [
      'version: 1',
      'entity_types: [person, service, invariant]',
      'relation_types: [owns, governs]',
      'entity_files: [entities.yaml]',
      'relation_files: [relations.yaml]',
      '',
    ].join('\n'),
    'utf8',
  );
  writeFileSync(
    join(dir, 'ledger/entities.yaml'),
    [
      'entities:',
      '  - id: service:gateway',
      '    type: service',
      '    title: "API Gateway"',
      '    fact: "Primary ingress router."',
      '    security: { classification: public }',
      '  - id: person:alice',
      '    type: person',
      '    title: "Alice"',
      '    fact: "Gateway owner."',
      '    security: { classification: internal }',
      '  - id: service:secret-hsm',
      '    type: service',
      '    title: "Secret HSM"',
      '    fact: "Must never appear on internal blackboard."',
      '    security: { classification: secret }',
      '',
    ].join('\n'),
    'utf8',
  );
  writeFileSync(
    join(dir, 'ledger/relations.yaml'),
    [
      'relations:',
      '  - s: person:alice',
      '    r: owns',
      '    t: service:gateway',
      '    security: { classification: internal }',
      '  - s: service:gateway',
      '    r: governs',
      '    t: service:secret-hsm',
      '    security: { classification: internal }',
      '',
    ].join('\n'),
    'utf8',
  );
  return dir;
}

describe('Proactive Cognition Runtime & Hot Blackboard (Phase 3)', () => {
  it('enforces deterministic AttentionBudget across L0-L3, UTC quiet wraparound, presence deferral, snooze, cooldown, and quota', () => {
    expect(isUtcQuietHour(23, 22, 6)).toBe(true);
    expect(isUtcQuietHour(3, 22, 6)).toBe(true);
    expect(isUtcQuietHour(12, 22, 6)).toBe(false);

    const now = new Date('2026-12-25T10:00:00Z');

    // L0 always shadow
    expect(
      evaluateAttentionBudget({
        policy: { trustLevel: 'L0', dailyNudgeCap: 3, cooldownMinutes: 60, snoozeMinutes: 120 },
        now,
        nudgesUsedToday: 0,
      }).delivery,
    ).toBe('shadow');

    // L1 always digest
    expect(
      evaluateAttentionBudget({
        policy: { trustLevel: 'L1', dailyNudgeCap: 3, cooldownMinutes: 60, snoozeMinutes: 120 },
        now,
        nudgesUsedToday: 0,
      }).delivery,
    ).toBe('digest');

    // L2 defers during focus presence and quiet hours, grants live otherwise
    const l2Policy = {
      trustLevel: 'L2' as const,
      dailyNudgeCap: 2,
      quietHoursStartUtc: 22,
      quietHoursEndUtc: 6,
      cooldownMinutes: 30,
      snoozeMinutes: 60,
    };
    expect(
      evaluateAttentionBudget({ policy: l2Policy, now, nudgesUsedToday: 0, presenceMode: 'focus' }),
    ).toMatchObject({ allowed: false, delivery: 'digest', deferToDigest: true });
    expect(
      evaluateAttentionBudget({
        policy: l2Policy,
        now: new Date('2026-12-25T23:30:00Z'),
        nudgesUsedToday: 0,
      }),
    ).toMatchObject({ allowed: false, delivery: 'digest', reason: 'quiet_hours_defer' });
    expect(
      evaluateAttentionBudget({ policy: l2Policy, now, nudgesUsedToday: 2 }),
    ).toMatchObject({ allowed: false, delivery: 'digest', reason: 'daily_nudge_cap_reached' });
    expect(
      evaluateAttentionBudget({ policy: l2Policy, now, nudgesUsedToday: 1 }),
    ).toMatchObject({ allowed: true, delivery: 'live', countsAgainstQuota: true });

    // Snoozed & duplicate hash suppressed
    expect(
      evaluateAttentionBudget({
        policy: l2Policy,
        now,
        nudgesUsedToday: 0,
        loop: { snoozedUntil: '2026-12-25T11:00:00Z' },
      }),
    ).toMatchObject({ allowed: false, delivery: 'suppressed', reason: 'loop_snoozed' });
    expect(
      evaluateAttentionBudget({
        policy: l2Policy,
        now,
        nudgesUsedToday: 0,
        loop: { lastNotifiedHash: 'abc123' },
        candidateHash: 'abc123',
      }),
    ).toMatchObject({ allowed: false, delivery: 'suppressed', reason: 'duplicate_content_hash' });
  });

  it('caps Hot World Blackboard strictly at <= 6 KiB UTF-8 bytes even under heavy signal load', () => {
    const bigLoops = Array.from({ length: 40 }, (_, i) => ({
      schemaVersion: COGNITION_CONTRACT_SCHEMA_VERSION,
      loopId: `loop-${i}`,
      kind: 'watch' as const,
      title: `中文长标题-${i}-`.repeat(20),
      entities: ['service:gateway'],
      status: 'watching' as const,
      openedAt: '2026-12-25T09:00:00Z',
      updatedAt: '2026-12-25T10:00:00Z',
    }));
    const snap = renderHotBlackboard({
      revision: 7,
      updatedAt: '2026-12-25T10:00:00Z',
      trustLevel: 'L2',
      presenceMode: 'available',
      budget: {
        trustLevel: 'L2',
        utcDay: '2026-12-25',
        nudgesUsedToday: 1,
        dailyNudgeCap: 3,
        remainingNudges: 2,
        inQuietHours: false,
      },
      openLoops: bigLoops,
      recentSignals: [],
      ontologyAnchors: Array.from({ length: 20 }, (_, i) => `anchor-${i}: ${'x'.repeat(250)}`),
      maxBytes: 999_999, // must clamp to hard 6 KiB cap
    });
    expect(snap.bytes).toBeLessThanOrEqual(COGNITION_BLACKBOARD_HARD_MAX_BYTES);
    expect(snap.truncated).toBe(true);
    expect(snap.content).toContain('# World Blackboard (rev=7)');
  });

  it('runs full closed loop: observations -> ontology 1-hop grounding -> OpenLoop -> micro_feedback calibration -> valid telemetry snapshot', () => {
    const wikiDir = createWikiWithLedger();
    let clockMs = Date.parse('2026-12-25T10:00:00Z');
    const engine = new ProactiveCognitionEngine({
      wikiRoot: wikiDir,
      ontologyPrincipal: { maxClassification: 'internal', scopes: [] },
      policy: { trustLevel: 'L2', dailyNudgeCap: 3, cooldownMinutes: 30, snoozeMinutes: 60 },
      noisyDemoteThreshold: 2,
      promoteMinAccepted: 2,
      stageCorrectionsToInbox: true,
      now: () => new Date(clockMs),
    });

    const batch: PluginObservationBatchEnvelope = {
      schemaVersion: COGNITION_CONTRACT_SCHEMA_VERSION,
      deliveryId: 'deliv-1',
      larkAppId: 'cli_test',
      sentAt: '2026-12-25T10:00:00Z',
      droppedSinceLastDelivery: 1,
      events: [
        {
          eventId: 'evt-1',
          ts: '2026-12-25T10:00:00Z',
          source: 'trigger.result',
          channelRef: { chatId: 'ops-channel' },
          kind: 'trigger_settled',
          state: 'failed',
          meta: { service: 'service:gateway' },
        },
        // Duplicate eventId in same batch must deduplicate
        {
          eventId: 'evt-1',
          ts: '2026-12-25T10:00:00Z',
          source: 'trigger.result',
          channelRef: { chatId: 'ops-channel' },
          kind: 'trigger_settled',
          state: 'failed',
          meta: { service: 'service:gateway' },
        },
      ],
    };

    const res = engine.ingestObservationBatch(batch);
    expect(res.ingested).toBe(1);
    expect(res.deduplicated).toBe(1);
    expect(res.openedLoops).toHaveLength(1);
    const loop = res.openedLoops[0]!;
    // Ontology 1-hop grounding surfaced person:alice while strictly hiding secret-hsm!
    expect(loop.entities).toContain('service:gateway');
    expect(loop.entities).toContain('person:alice');
    expect(loop.entities).not.toContain('service:secret-hsm');
    expect(res.decisions[0]!.decision.delivery).toBe('live');

    const bb = engine.readBlackboard();
    expect(bb.content).toContain('person:alice');
    expect(bb.content).not.toContain('service:secret-hsm');
    expect(bb.bytes).toBeLessThanOrEqual(COGNITION_BLACKBOARD_HARD_MAX_BYTES);

    // 4-state micro-feedback: corrected stages a valid inbox note
    const corr = engine.applyMicroFeedback({
      schemaVersion: COGNITION_CONTRACT_SCHEMA_VERSION,
      verdict: 'corrected',
      targetId: loop.loopId,
      correctionText: 'Gateway timeout was caused by upstream retry storm.',
      idempotencyKey: 'fb-corr-1',
    });
    expect(corr.duplicate).toBe(false);
    expect(corr.inboxNoteFilename).toBeDefined();
    expect(lintCompiledWiki(wikiDir).ok).toBe(true);

    // Replay same idempotencyKey is no-op
    expect(
      engine.applyMicroFeedback({
        schemaVersion: COGNITION_CONTRACT_SCHEMA_VERSION,
        verdict: 'corrected',
        targetId: loop.loopId,
        correctionText: 'duplicate',
        idempotencyKey: 'fb-corr-1',
      }).duplicate,
    ).toBe(true);

    // Two consecutive dismissed_noisy verdicts trigger safety-brake demotion L2 -> L1
    engine.applyMicroFeedback({
      schemaVersion: COGNITION_CONTRACT_SCHEMA_VERSION,
      verdict: 'dismissed_noisy',
      targetId: 'other-1',
      idempotencyKey: 'fb-noisy-1',
    });
    const demote = engine.applyMicroFeedback({
      schemaVersion: COGNITION_CONTRACT_SCHEMA_VERSION,
      verdict: 'dismissed_noisy',
      targetId: 'other-2',
      idempotencyKey: 'fb-noisy-2',
    });
    expect(demote.trustLevelBefore).toBe('L2');
    expect(demote.trustLevelAfter).toBe('L1');
    expect(demote.trustChanged).toBe(true);

    // Health snapshot passes host's strict parsePluginCognitionHealthSnapshot validator!
    const snapshot = engine.getHealthSnapshot();
    const validated = parsePluginCognitionHealthSnapshot(snapshot);
    expect(validated.trustLevel).toBe('L1');
    expect(validated.wikiHealth.lintStatus).toBe('pass');
    expect(validated.wikiHealth.pendingInboxNotes).toBe(1);
    expect(validated.observationStream?.eventsIngested).toBe(1);
    expect(validated.observationStream?.eventsDeduplicated).toBe(1);
    expect(validated.observationStream?.droppedReported).toBe(1);
  });

  it('serves authenticated loopback HTTP endpoints in examples/proactive-cognition-plugin', async () => {
    const wikiDir = createWikiWithLedger();
    const { server } = createProactiveCognitionPluginServer({
      engineOptions: {
        wikiRoot: wikiDir,
        ontologyPrincipal: { maxClassification: 'internal', scopes: [] },
        policy: { trustLevel: 'L1', dailyNudgeCap: 3, cooldownMinutes: 30, snoozeMinutes: 60 },
      },
      observationsToken: 'obs-secret-token',
      cardActionsToken: 'card-secret-token',
      telemetryToken: 'tel-secret-token',
    });

    await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
    const port = (server.address() as AddressInfo).port;
    const base = `http://127.0.0.1:${port}`;

    try {
      // Unauthorized rejected with 401
      const unauth = await fetch(`${base}/cognition/health`);
      expect(unauth.status).toBe(401);

      // POST /observations
      const obsRes = await fetch(`${base}/observations`, {
        method: 'POST',
        headers: {
          authorization: 'Bearer obs-secret-token',
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          schemaVersion: 1,
          deliveryId: 'd-http-1',
          larkAppId: 'cli_http',
          sentAt: '2026-12-25T10:00:00Z',
          droppedSinceLastDelivery: 0,
          events: [
            {
              eventId: 'evt-http-1',
              ts: '2026-12-25T10:00:00Z',
              source: 'vc.meeting',
              channelRef: { meetingId: 'mtg-1' },
              kind: 'vc_transcript',
              state: 'opened',
              meta: { entity: 'service:gateway' },
            },
          ],
        }),
      });
      expect(obsRes.status).toBe(200);
      const obsBody = (await obsRes.json()) as { ok: boolean; openedLoops: Array<{ loopId: string }> };
      expect(obsBody.ok).toBe(true);
      expect(obsBody.openedLoops).toHaveLength(1);

      // POST /card-actions (micro_feedback snoozed)
      const fbRes = await fetch(`${base}/card-actions`, {
        method: 'POST',
        headers: {
          authorization: 'Bearer card-secret-token',
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          microFeedback: {
            schemaVersion: 1,
            verdict: 'snoozed',
            targetId: obsBody.openedLoops[0]!.loopId,
            snoozeMinutes: 90,
            idempotencyKey: 'http-fb-1',
          },
        }),
      });
      expect(fbRes.status).toBe(200);

      // GET /cognition/health passes strict host parser
      const healthRes = await fetch(`${base}/cognition/health`, {
        headers: { authorization: 'Bearer tel-secret-token' },
      });
      expect(healthRes.status).toBe(200);
      const parsedHealth = parsePluginCognitionHealthSnapshot(await healthRes.json());
      expect(parsedHealth.openLoops.byStatus.waiting_human).toBe(1);

      // GET /blackboard returns <= 6 KiB snapshot
      const bbRes = await fetch(`${base}/blackboard`, {
        headers: { authorization: 'Bearer tel-secret-token' },
      });
      expect(bbRes.status).toBe(200);
      const bbBody = (await bbRes.json()) as { ok: boolean; blackboard: { bytes: number; content: string } };
      expect(bbBody.ok).toBe(true);
      expect(bbBody.blackboard.bytes).toBeLessThanOrEqual(COGNITION_BLACKBOARD_HARD_MAX_BYTES);
      expect(bbBody.blackboard.content).toContain('service:gateway');
    } finally {
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
    }
  });
});
