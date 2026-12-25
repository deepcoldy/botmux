import { afterEach, describe, expect, it } from 'vitest';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  COGNITION_CONTRACT_SCHEMA_VERSION,
  ProactiveCognitionEngine,
  aggregateTrajectoryAttributions,
  stageOntologyEvolutionProposals,
  type TrajectoryAttributionEvent,
} from '../src/core/cognition/index.js';
import {
  atomicForgetWikiEntity,
  auditCompiledWiki,
  buildWikiL1IndexMarkdown,
  initCompiledWiki,
  lintCompiledWiki,
  queryWikiOntology,
  writeWikiInboxNote,
} from '../src/core/wiki/index.js';
import {
  WIKI_SESSION_BLOCKED_ERROR,
  runWikiCommand,
} from '../src/cli/wiki-command.js';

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

function createGovernedWiki(): string {
  const dir = makeTempDir('wiki-gov-');
  initCompiledWiki(dir, { template: 'team', now: new Date('2026-12-25T00:00:00Z') });

  // Add a bloated & stale formal page + a linked entity page
  const bloatedBody = Array.from({ length: 135 }, (_, i) => `Line ${i + 1} detail.`).join('\n');
  writeFileSync(
    join(dir, 'topics/bloated-stale.md'),
    [
      '---',
      'title: "Legacy Narrative"',
      'type: topic',
      'updated: 2025-01-01',
      'summary: "Old verbose guide"',
      '---',
      '',
      bloatedBody,
      '',
    ].join('\n'),
    'utf8',
  );

  writeFileSync(
    join(dir, 'entities/contact-bob.md'),
    [
      '---',
      'title: "Bob Contact"',
      'type: entity',
      'updated: 2026-12-25',
      'summary: "Temporary external vendor contact"',
      'sources:',
      '  - "doc:vendor-list"',
      '---',
      '',
      '# Bob Contact',
      '',
    ].join('\n'),
    'utf8',
  );

  mkdirSync(join(dir, 'ledger'), { recursive: true });
  writeFileSync(
    join(dir, 'ledger/schema.yaml'),
    [
      'version: 1',
      'entity_types: [person, service]',
      'relation_types: [owns, depends_on]',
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
      '  - id: person:bob',
      '    type: person',
      '    title: "Bob Vendor"',
      '    fact: "External contact to be forgotten."',
      '    page: "entities/contact-bob.md"',
      '    sources: ["doc:vendor-list"]',
      '    updated: "2026-12-25"',
      '    props:',
      '      phone: "555-9999"',
      '  - id: person:old-bob',
      '    type: person',
      '    title: "Old Bob Entry"',
      '    status: superseded',
      '    superseded_by: person:bob',
      '    updated: "2026-12-01"',
      '  - id: service:gateway',
      '    type: service',
      '    title: "API Gateway"',
      '    fact: "Primary ingress."',
      '    sources: ["doc:arch"]',
      '    updated: "2026-12-25"',
      '  - id: service:isolated-orphan',
      '    type: service',
      '    title: "Isolated Service"',
      '    updated: "2026-12-25"',
      '',
    ].join('\n'),
    'utf8',
  );
  writeFileSync(
    join(dir, 'ledger/relations.yaml'),
    [
      'relations:',
      '  - s: person:bob',
      '    r: owns',
      '    t: service:gateway',
      '    updated: "2026-12-25"',
      '',
    ].join('\n'),
    'utf8',
  );

  buildWikiL1IndexMarkdown(dir, { write: true });
  return dir;
}

describe('Ontology Governance: Attribution, Audit & Atomic Forget (Phase 4)', () => {
  it('aggregates trajectory failure attributions while ignoring reasoning/external/permission errors and stages valid inbox proposals', () => {
    const dir = createGovernedWiki();
    const events: TrajectoryAttributionEvent[] = [
      {
        eventId: 'a1',
        traceId: 'trace-101',
        category: 'missing_ontology_context',
        summary: 'Agent could not find canary rollout dashboard for service:gateway',
        targetSubject: 'service:gateway',
        suggestedRelation: 'depends_on',
        suggestedTargetEntity: 'service:canary-dashboard',
        evidenceRefs: ['pr-9001'],
        observedAt: '2026-12-25T08:00:00Z',
      },
      {
        eventId: 'a2',
        traceId: 'trace-102',
        category: 'missing_ontology_context',
        summary: 'Repeated miss on canary dashboard link',
        targetSubject: 'service:gateway',
        suggestedRelation: 'depends_on',
        suggestedTargetEntity: 'service:canary-dashboard',
        evidenceRefs: ['pr-9002'],
        observedAt: '2026-12-25T09:00:00Z',
      },
      // Single occurrence below minFrequency=2 should not emit a proposal
      {
        eventId: 'a3',
        traceId: 'trace-103',
        category: 'stale_entity',
        summary: 'One-off stale note',
        targetSubject: 'service:isolated-orphan',
        observedAt: '2026-12-25T09:30:00Z',
      },
      // Non-ontology categories MUST be ignored (never weaken permissions or pollute ontology)
      {
        eventId: 'a4',
        traceId: 'trace-104',
        category: 'permission_boundary',
        summary: 'Denied confidential secret read in external chat',
        targetSubject: 'service:secret-vault',
        observedAt: '2026-12-25T09:40:00Z',
      },
      {
        eventId: 'a5',
        traceId: 'trace-105',
        category: 'reasoning_error',
        summary: 'Model misread stack trace',
        targetSubject: 'service:gateway',
        observedAt: '2026-12-25T09:50:00Z',
      },
      {
        eventId: 'a6',
        traceId: 'trace-106',
        category: 'external_failure',
        summary: 'Upstream API returned 503',
        targetSubject: 'service:gateway',
        observedAt: '2026-12-25T09:55:00Z',
      },
    ];

    const agg = aggregateTrajectoryAttributions(events, { minFrequency: 2 });
    expect(agg.totalEvents).toBe(6);
    expect(agg.ontologyActionableEvents).toBe(3);
    expect(agg.ignoredNonOntologyEvents).toBe(3);
    expect(agg.proposals).toHaveLength(1);
    expect(agg.proposals[0]!.targetSubject).toBe('service:gateway');
    expect(agg.proposals[0]!.frequency).toBe(2);
    expect(agg.proposals[0]!.kind).toBe('add_entity_or_relation');

    const staged = stageOntologyEvolutionProposals(dir, agg.proposals, {
      createdAt: '2026-12-25T10:00:00Z',
    });
    expect(staged).toHaveLength(1);
    expect(lintCompiledWiki(dir).ok).toBe(true);
  });

  it('audits wiki & ontology hygiene (bloat, staleness, unsourced items, isolated entities) and computes deterministic health score', () => {
    const dir = createGovernedWiki();
    const report = auditCompiledWiki(dir, {
      maxPageLines: 120,
      staleDays: 90,
      now: new Date('2026-12-25T12:00:00Z'),
    });

    expect(report.ok).toBe(true);
    expect(report.summary.bloatedPages).toBe(1);
    expect(report.summary.stalePages).toBe(1);
    expect(report.summary.isolatedEntities).toBe(1);
    expect(report.summary.unsourcedEntities).toBe(1);
    expect(report.healthScore).toBeLessThan(100);
    expect(report.healthScore).toBeGreaterThanOrEqual(0);
    expect(report.findings.some((f) => f.code === 'page_bloat' && f.target === 'topics/bloated-stale.md')).toBe(true);
    expect(report.findings.some((f) => f.code === 'page_stale' && f.target === 'topics/bloated-stale.md')).toBe(true);
    expect(report.findings.some((f) => f.code === 'ledger_isolated_entity' && f.target === 'service:isolated-orphan')).toBe(true);
  });

  it('executes atomicForget across ledger, relations, superseded_by refs, inbox, formal page, L1 index, and Hot Blackboard with 100% Gate 1-6 integrity', () => {
    const dir = createGovernedWiki();

    // Stage an inbox note referencing person:bob
    writeWikiInboxNote(dir, {
      source: 'meeting',
      entity: 'person:bob',
      title: 'Note about Bob',
      body: 'Bob mentioned pricing update.',
      createdAt: '2026-12-25T09:00:00Z',
    });

    // Dry-run reports exact stores without modifying disk
    const dry = atomicForgetWikiEntity(dir, 'person:bob', {
      reason: 'vendor_offboarded',
      deleteLinkedPage: true,
      dryRun: true,
      now: new Date('2026-12-25T12:00:00Z'),
    });
    expect(dry.dryRun).toBe(true);
    expect(dry.found).toBe(true);
    expect(dry.removedEntities).toBe(1);
    expect(dry.removedRelations).toBe(1);
    expect(dry.clearedSupersededByRefs).toBe(1);
    expect(dry.removedInboxFiles).toHaveLength(1);
    expect(dry.removedPage).toBe('entities/contact-bob.md');
    expect(existsSync(join(dir, 'entities/contact-bob.md'))).toBe(true);

    // Real physical forget
    const receipt = atomicForgetWikiEntity(dir, 'person:bob', {
      reason: 'vendor_offboarded',
      deleteLinkedPage: true,
      dryRun: false,
      now: new Date('2026-12-25T12:00:00Z'),
    });
    expect(receipt.found).toBe(true);
    expect(receipt.lintOk).toBe(true);
    expect(receipt.lintErrors).toEqual([]);
    expect(receipt.rebuiltIndex).toBe(true);
    expect(receipt.purgedStores).toEqual([
      'formal_page',
      'inbox_notes',
      'l1_index',
      'ledger_entities',
      'ledger_relations',
    ]);
    expect(existsSync(join(dir, 'entities/contact-bob.md'))).toBe(false);
    expect(readFileSync(join(dir, 'index.md'), 'utf8')).not.toContain('contact-bob.md');
    expect(readFileSync(join(dir, 'log.md'), 'utf8')).toContain('forget | person:bob');
    expect(readFileSync(join(dir, 'log.md'), 'utf8')).not.toContain('555-9999');

    // Querying person:bob now returns 0 hits, and person:old-bob cleanly became deprecated
    expect(queryWikiOntology(dir, { query: 'person:bob' }).hits).toHaveLength(0);
    const oldBob = queryWikiOntology(dir, { query: 'person:old-bob' }).hits[0]!.entity;
    expect(oldBob.status).toBe('deprecated');
    expect(oldBob.supersededBy).toBeUndefined();

    // Hot World Blackboard purge removes ghost references in RAM
    const engine = new ProactiveCognitionEngine({
      wikiRoot: dir,
      policy: { trustLevel: 'L1', dailyNudgeCap: 3, cooldownMinutes: 30, snoozeMinutes: 60 },
    });
    engine.ingestObservationBatch({
      schemaVersion: COGNITION_CONTRACT_SCHEMA_VERSION,
      deliveryId: 'd-purge-1',
      larkAppId: 'cli_test',
      sentAt: '2026-12-25T12:00:00Z',
      droppedSinceLastDelivery: 0,
      events: [
        {
          eventId: 'e-bob-1',
          ts: '2026-12-25T12:00:00Z',
          source: 'im.message',
          channelRef: { chatId: 'chat-1' },
          kind: 'message',
          state: 'opened',
          textPreview: 'Follow up with person:bob tomorrow',
        },
      ],
    });
    expect(engine.readBlackboard().content).toContain('person:bob');
    const purged = engine.purgeEntity('person:bob');
    expect(purged.removedLoops).toBe(1);
    expect(purged.scrubbedSignals).toBe(1);
    expect(engine.readBlackboard().content).not.toContain('person:bob');
  });

  it('supports CLI audit & forget and blocks mutating forget inside sandboxed sessions while permitting --dry-run and audit', async () => {
    const dir = createGovernedWiki();

    // Audit allowed in session
    const auditOut: string[] = [];
    expect(
      await runWikiCommand(['audit', dir, '--json'], {
        isBlockedInSession: true,
        stdout: (line) => auditOut.push(line),
      }),
    ).toBe(0);
    expect(JSON.parse(auditOut[0]!).summary.bloatedPages).toBe(1);

    // forget --dry-run allowed in session
    const dryOut: string[] = [];
    expect(
      await runWikiCommand(['forget', dir, 'person:bob', '--reason', 'cleanup', '--dry-run', '--json'], {
        isBlockedInSession: true,
        stdout: (line) => dryOut.push(line),
      }),
    ).toBe(0);
    expect(JSON.parse(dryOut[0]!).dryRun).toBe(true);

    // Mutating forget BLOCKED in session
    const errOut: string[] = [];
    expect(
      await runWikiCommand(['forget', dir, 'person:bob', '--reason', 'cleanup'], {
        isBlockedInSession: true,
        stderr: (line) => errOut.push(line),
      }),
    ).toBe(2);
    expect(errOut.join('\n')).toContain(WIKI_SESSION_BLOCKED_ERROR);

    // Host mutating forget succeeds
    const hostOut: string[] = [];
    expect(
      await runWikiCommand(['forget', dir, 'person:bob', '--reason', 'cleanup', '--delete-page', '--json'], {
        isBlockedInSession: false,
        stdout: (line) => hostOut.push(line),
      }),
    ).toBe(0);
    const receipt = JSON.parse(hostOut[0]!);
    expect(receipt.ok).toBe(true);
    expect(receipt.lintOk).toBe(true);
  });
});
