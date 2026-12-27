/**
 * Behavioral regression tests for v3 runtime DAG revision & state persistence:
 *   1. Joint `rerunNode` + `addNode`/`setDepends` must not validate obsolete
 *      manifests or emit stale `edgeResolved` events for soon-to-be-superseded
 *      done nodes inside the rerun cone.
 *   2. `missingV3RevisionFollowUps` must deduplicate `retry` (and `assign`)
 *      across multiple `dagRevised` records during crash recovery.
 *   3. `writeState` must use a unique sibling temp file + atomic rename and
 *      clean up on failure so concurrent writers never clobber each other.
 */

import { afterEach, describe, expect, it } from 'vitest';
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { validateDag, type V3Dag } from '../src/workflows/v3/dag.js';
import type { BotSnapshot } from '../src/workflows/v3/contract.js';
import type { StoredEvent, V3Event } from '../src/workflows/v3/event-contract.js';
import { appendEvent, readJournal } from '../src/workflows/v3/journal.js';
import { decideNext } from '../src/workflows/v3/orchestrator.js';
import { materialize, readState, writeState, type V3RunSnapshot } from '../src/workflows/v3/state.js';
import {
  appendMissingV3RevisionFollowUps,
  missingV3RevisionFollowUps,
  parseV3DagPatch,
  planV3DagRevision,
  type V3DoneNodeProducts,
} from '../src/workflows/v3/dag-revision.js';

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const RUN = 'rev-recovery-rerun-run';
const KNOWN = new Map<string, BotSnapshot>([
  ['cli_a', { larkAppId: 'cli_a', cliId: 'claude-code', workingDir: '/w' } as BotSnapshot],
  ['alias_b', { larkAppId: 'cli_b', cliId: 'codex', workingDir: '/w' } as BotSnapshot],
]);

let ts = 0;
const ev = (event: V3Event): StoredEvent => ({ ts: ++ts, ...event }) as StoredEvent;
const started = (): StoredEvent[] => [ev({ type: 'runStarted', runId: RUN })];

function goal(id: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { id, type: 'goal', goal: `do ${id}`, bot: 'cli_a', depends: [], inputs: [], ...extra };
}

function dagOf(nodes: Array<Record<string, unknown>>): V3Dag {
  return validateDag({ schemaVersion: 2, runId: RUN, nodes });
}

const running = (nodeId: string, n = 1): StoredEvent[] => [
  ev({ type: 'nodeDispatched', nodeId, instanceId: `${nodeId}#00${n}`, attemptId: `${nodeId}#00${n}/attempts/001` }),
];

const done = (nodeId: string, n = 1): StoredEvent[] => [
  ...running(nodeId, n),
  ev({
    type: 'nodeSucceeded',
    nodeId,
    instanceId: `${nodeId}#00${n}`,
    attemptId: `${nodeId}#00${n}/attempts/001`,
    manifestPath: `/m/${nodeId}`,
  }),
];

const blocked = (nodeId: string, errorCode = 'E_TEMP'): StoredEvent[] => [
  ...running(nodeId),
  ev({
    type: 'nodeBlocked',
    nodeId,
    instanceId: `${nodeId}#001`,
    attemptId: `${nodeId}#001/attempts/001`,
    errorClass: 'workerError',
    errorCode,
  }),
  ev({ type: 'runBlocked', blockedNodeId: nodeId }),
];

function products(
  nodeId: string,
  files: string[],
  result?: Record<string, unknown>,
): V3DoneNodeProducts {
  return {
    manifest: {
      schemaVersion: 1,
      status: 'ok',
      summary: '',
      files: files.map((path) => ({ name: path, path, kind: 'file', bytes: 1, sha256: 'x', mime: 'text/plain' })),
    } as V3DoneNodeProducts['manifest'],
    manifestPath: `/m/${nodeId}`,
    attemptId: `${nodeId}#001/attempts/001`,
    instanceId: `${nodeId}#001`,
    ...(result ? { result } : {}),
  };
}

function plan(
  dag: V3Dag,
  events: StoredEvent[],
  patch: unknown,
  opts: { products?: Record<string, V3DoneNodeProducts> } = {},
) {
  return planV3DagRevision({
    dag,
    approvedDag: dag,
    events,
    snap: materialize(events),
    patch: parseV3DagPatch(patch),
    knownBots: KNOWN,
    readProducts: (nodeId) => opts.products?.[nodeId],
  });
}

describe('joint rerunNode + rewiring / addNode on done nodes inside the rerun cone', () => {
  const okSchema = { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'] };

  it('allows rerunNode + addNode referencing outputs and conditional edge without checking the obsolete manifest or emitting stale edgeResolved', () => {
    const dag = dagOf([
      goal('a', {
        outputs: { report: { path: 'report.md', kind: 'markdown' } },
        resultSchema: okSchema,
      }),
    ]);
    const events = [...started(), ...done('a')];

    // Old manifest is missing report.md (and even unreadable when products omitted).
    const patch = [
      { op: 'rerunNode', nodeId: 'a' },
      {
        op: 'addNode',
        node: goal('c', {
          depends: [{ from: 'a', when: { path: 'result.ok', equals: true } }],
          inputs: [{ from: 'a', output: 'report' }],
        }),
      },
    ];

    const withStaleManifest = plan(dag, events, patch, {
      products: { a: products('a', ['other.md'], { ok: true }) },
    });
    expect(withStaleManifest.ok).toBe(true);
    if (!withStaleManifest.ok) return;
    expect(withStaleManifest.plan.edges).toEqual([]);
    expect(withStaleManifest.plan.effects.rerun).toEqual(['a']);
    expect(withStaleManifest.plan.effects.supersede).toEqual([{ nodeId: 'a', instanceId: 'a#001' }]);

    const withUnreadableManifest = plan(dag, events, patch);
    expect(withUnreadableManifest.ok).toBe(true);
    if (!withUnreadableManifest.ok) return;
    expect(withUnreadableManifest.plan.edges).toEqual([]);

    // Replaying the revision dispatches a fresh instance a#002 and holds c back
    // until a#002 finishes and resolves a#002->c.
    const replayed = materialize([
      ...events,
      ev({
        type: 'dagRevised',
        revision: 2,
        baseRevision: 1,
        sha256: 's',
        patchSha256: 'p',
        summary: withStaleManifest.plan.summary,
        by: 'ou_i',
        effects: withStaleManifest.plan.effects,
      }),
    ]);
    expect(replayed.edges.size).toBe(0);
    expect(decideNext(withStaleManifest.plan.dag, replayed.nodes, replayed.loops, replayed.edges, replayed.instances))
      .toEqual([expect.objectContaining({ kind: 'dispatchWork', nodeId: 'a', instanceId: 'a#002' })]);
  });

  it('skips obsolete manifest checks and stale edgeResolved for transitive downstream done nodes in the rerun cone', () => {
    const dag = dagOf([
      goal('a'),
      goal('b', {
        depends: ['a'],
        outputs: { summary: { path: 'summary.md', kind: 'markdown' } },
        resultSchema: okSchema,
      }),
    ]);
    const events = [...started(), ...done('a'), ...done('b')];

    const result = plan(dag, events, [
      { op: 'rerunNode', nodeId: 'a' },
      {
        op: 'addNode',
        node: goal('c', {
          depends: [{ from: 'b', when: { path: 'result.ok', equals: true } }],
          inputs: [{ from: 'b', output: 'summary' }],
        }),
      },
    ], {
      products: { b: products('b', ['obsolete.md'], { ok: false }) },
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.plan.edges).toEqual([]);
    expect(result.plan.effects.supersede).toEqual([
      { nodeId: 'a', instanceId: 'a#001' },
      { nodeId: 'b', instanceId: 'b#001' },
    ]);
  });

  it('allows setDepends to redefine an already-resolved conditional edge when the source node is rerun in the same patch', () => {
    const dag = dagOf([
      goal('a', { resultSchema: okSchema }),
      goal('gateHold'),
      goal('c', {
        depends: [
          { from: 'a', when: { path: 'result.ok', equals: true } },
          'gateHold',
        ],
      }),
    ]);
    const events = [
      ...started(),
      ...done('a'),
      ev({
        type: 'edgeResolved',
        from: 'a',
        to: 'c',
        fromInstanceId: 'a#001',
        sourceAttemptId: 'a#001/attempts/001',
        active: true,
        detail: 'result.ok=true',
      }),
    ];

    const rewireOnly = plan(dag, events, [
      {
        op: 'setDepends',
        nodeId: 'c',
        depends: [
          { from: 'a', when: { path: 'result.ok', equals: false } },
          'gateHold',
        ],
      },
    ], {
      products: { a: products('a', ['result.json'], { ok: true }) },
    });
    expect(rewireOnly.ok).toBe(false);

    const rerunAndRewire = plan(dag, events, [
      { op: 'rerunNode', nodeId: 'a' },
      {
        op: 'setDepends',
        nodeId: 'c',
        depends: [
          { from: 'a', when: { path: 'result.ok', equals: false } },
          'gateHold',
        ],
      },
    ], {
      products: { a: products('a', ['result.json'], { ok: true }) },
    });
    expect(rerunAndRewire.ok).toBe(true);
    if (!rerunAndRewire.ok) return;
    expect(rerunAndRewire.plan.edges).toEqual([]);
    expect(rerunAndRewire.plan.effects.supersede).toEqual([{ nodeId: 'a', instanceId: 'a#001' }]);
  });

  it('still validates and resolves edges for done dependencies outside the rerun cone', () => {
    const dag = dagOf([
      goal('a', { resultSchema: okSchema }),
      goal('d', {
        outputs: { data: { path: 'data.json', kind: 'json' } },
        resultSchema: okSchema,
      }),
    ]);
    const events = [...started(), ...done('a'), ...done('d')];

    const patch = [
      { op: 'rerunNode', nodeId: 'a' },
      {
        op: 'addNode',
        node: goal('c', {
          depends: [
            { from: 'a', when: { path: 'result.ok', equals: true } },
            { from: 'd', when: { path: 'result.ok', equals: true } },
          ],
          inputs: [{ from: 'd', output: 'data' }],
        }),
      },
    ];

    // Missing product on non-redone done node `d` is still rejected.
    const badD = plan(dag, events, patch, {
      products: { d: products('d', ['wrong.json'], { ok: true }) },
    });
    expect(badD.ok).toBe(false);

    // Valid `d` succeeds and resolves ONLY `d#001 -> c`, never `a#001 -> c`.
    const goodD = plan(dag, events, patch, {
      products: { d: products('d', ['data.json', 'result.json'], { ok: true }) },
    });
    expect(goodD.ok).toBe(true);
    if (!goodD.ok) return;
    expect(goodD.plan.edges).toEqual([
      expect.objectContaining({
        type: 'edgeResolved',
        from: 'd',
        to: 'c',
        fromInstanceId: 'd#001',
        active: true,
      }),
    ]);
  });
});

describe('missingV3RevisionFollowUps deduplication across multiple dagRevised events', () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  it('emits only one nodeRetryRequested (from the latest revision) when multiple dagRevised events record retry for the same blocked node', () => {
    const events: StoredEvent[] = [
      ...started(),
      ...blocked('a', 'E_BOOM'),
      ev({
        type: 'dagRevised',
        revision: 2,
        baseRevision: 1,
        sha256: 's2',
        patchSha256: 'p2',
        summary: '重做 1',
        by: 'ou_first',
        effects: { retry: [{ nodeId: 'a', instanceId: 'a#001' }] },
      }),
      ev({
        type: 'dagRevised',
        revision: 3,
        baseRevision: 2,
        sha256: 's3',
        patchSha256: 'p3',
        summary: '改派 1',
        by: 'ou_second',
        effects: {
          assign: [{ nodeId: 'a', from: 'cli_a', to: 'cli_b' }],
          retry: [{ nodeId: 'a', instanceId: 'a#001' }],
        },
      }),
    ];

    const missing = missingV3RevisionFollowUps(events, new Set(['a']));
    expect(missing).toHaveLength(2);
    expect(missing.filter((event) => event.type === 'nodeRetryRequested')).toEqual([
      expect.objectContaining({
        type: 'nodeRetryRequested',
        nodeId: 'a',
        instanceId: 'a#001',
        previousAttemptId: 'a#001/attempts/001',
        nextAttemptId: 'a#001/attempts/002',
        by: 'ou_second',
      }),
    ]);
    expect(missing.filter((event) => event.type === 'nodeReassigned')).toEqual([
      expect.objectContaining({
        type: 'nodeReassigned',
        nodeId: 'a',
        from: 'cli_a',
        to: 'cli_b',
        by: 'ou_second',
      }),
    ]);
  });

  it('deduplicates repeated assign and retry entries even within a single dagRevised event', () => {
    const events: StoredEvent[] = [
      ...started(),
      ...blocked('a'),
      ev({
        type: 'dagRevised',
        revision: 2,
        baseRevision: 1,
        sha256: 's2',
        patchSha256: 'p2',
        summary: '改派 1、重做 1',
        by: 'ou_dup',
        effects: {
          assign: [
            { nodeId: 'a', from: 'cli_a', to: 'cli_b' },
            { nodeId: 'a', from: 'cli_a', to: 'cli_b' },
          ],
          retry: [
            { nodeId: 'a', instanceId: 'a#001' },
            { nodeId: 'a', instanceId: 'a#001' },
          ],
        },
      }),
    ];

    const missing = missingV3RevisionFollowUps(events, new Set(['a']));
    expect(missing.filter((event) => event.type === 'nodeReassigned')).toHaveLength(1);
    expect(missing.filter((event) => event.type === 'nodeRetryRequested')).toHaveLength(1);
  });

  it('preserves distinct retries for different blocked nodes across revisions and stays idempotent after append', () => {
    const dir = mkdtempSync(join(tmpdir(), 'v3-rev-followup-dedup-'));
    dirs.push(dir);
    const journalPath = join(dir, 'journal.ndjson');

    const seed: V3Event[] = [
      { type: 'runStarted', runId: RUN },
      { type: 'nodeDispatched', nodeId: 'a', instanceId: 'a#001', attemptId: 'a#001/attempts/001' },
      { type: 'nodeBlocked', nodeId: 'a', instanceId: 'a#001', attemptId: 'a#001/attempts/001', errorClass: 'workerError' },
      { type: 'nodeDispatched', nodeId: 'b', instanceId: 'b#001', attemptId: 'b#001/attempts/001' },
      { type: 'nodeBlocked', nodeId: 'b', instanceId: 'b#001', attemptId: 'b#001/attempts/001', errorClass: 'workerError' },
      { type: 'runBlocked', blockedNodeId: 'a' },
      {
        type: 'dagRevised',
        revision: 2,
        baseRevision: 1,
        sha256: 's2',
        patchSha256: 'p2',
        summary: '重做 1',
        by: 'ou_1',
        effects: { retry: [{ nodeId: 'a', instanceId: 'a#001' }] },
      },
      {
        type: 'dagRevised',
        revision: 3,
        baseRevision: 2,
        sha256: 's3',
        patchSha256: 'p3',
        summary: '重做 2',
        by: 'ou_2',
        effects: {
          retry: [
            { nodeId: 'a', instanceId: 'a#001' },
            { nodeId: 'b', instanceId: 'b#001' },
          ],
        },
      },
    ];
    for (const event of seed) appendEvent(journalPath, event);

    const first = appendMissingV3RevisionFollowUps(journalPath, {
      revision: 3,
      liveNodeIds: new Set(['a', 'b']),
    });
    expect(first).toEqual({ kind: 'appended', count: 2 });

    const eventsAfter = readJournal(journalPath);
    const retries = eventsAfter.filter((event) => event.type === 'nodeRetryRequested');
    expect(retries).toHaveLength(2);
    expect(retries.map((event) => ({ nodeId: event.nodeId, by: event.by }))).toEqual([
      { nodeId: 'a', by: 'ou_2' },
      { nodeId: 'b', by: 'ou_2' },
    ]);

    // Idempotent: a second reconciliation appends nothing.
    const second = appendMissingV3RevisionFollowUps(journalPath, {
      revision: 3,
      liveNodeIds: new Set(['a', 'b']),
    });
    expect(second).toEqual({ kind: 'appended', count: 0 });
    expect(missingV3RevisionFollowUps(eventsAfter, new Set(['a', 'b']))).toEqual([]);

    const snap = materialize(eventsAfter);
    expect(snap.runStatus).toBe('running');
    expect(snap.nodes.get('a')?.status).toBe('pending');
    expect(snap.nodes.get('b')?.status).toBe('pending');
    expect(snap.attempts.get('a#001')).toBe('a#001/attempts/002');
    expect(snap.attempts.get('b#001')).toBe('b#001/attempts/002');
  });
});

describe('writeState atomic unique temp file and concurrency safety', () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  function sampleSnap(status: V3RunSnapshot['runStatus'] = 'running', tag = '1'): V3RunSnapshot {
    return {
      runStatus: status,
      nodes: new Map([
        ['a', { status: 'running', effectiveInstanceId: `a#${tag}` }],
        ['b', { status: 'pending' }],
      ]),
      instances: new Map([[`a#${tag}`, { status: 'running' }]]),
      attempts: new Map([[`a#${tag}`, `a#${tag}/attempts/001`]]),
      loops: new Map(),
      edges: new Map(),
      assignments: new Map(),
    };
  }

  it('survives concurrent multi-process writeState calls without ENOENT races, torn reads, or leftover temp files', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'v3-state-race-'));
    dirs.push(dir);
    const statePath = join(dir, 'STATE');
    // Seed an unrelated fixed .tmp sibling to also verify writeState does not collide with it.
    const sentinelTmp = `${statePath}.tmp`;
    writeFileSync(sentinelTmp, 'sentinel-untouched');

    const workerCode = `
      import { writeState, readState } from './src/workflows/v3/state.ts';
      const statePath = process.env.STATE_PATH;
      const workerId = process.env.WORKER_ID;
      const iterations = Number(process.env.ITERATIONS);
      if (!statePath || !workerId || !Number.isInteger(iterations) || iterations <= 0) {
        throw new Error('invalid worker env');
      }
      const pad = 'x'.repeat(2048);
      for (let i = 0; i < iterations; i++) {
        const inst = \`n-\${workerId}-\${i}\`;
        writeState(statePath, {
          runStatus: 'running',
          failureDetail: \`\${workerId}-\${i}-\${pad}\`,
          nodes: new Map([['a', { status: 'running', effectiveInstanceId: inst }]]),
          instances: new Map([[inst, { status: 'running' }]]),
          attempts: new Map([[inst, \`\${inst}/attempts/001\`]]),
          loops: new Map(),
          edges: new Map(),
          assignments: new Map(),
        });
        const snap = readState(statePath);
        if (!snap || snap.runStatus !== 'running' || !snap.nodes.has('a')) {
          throw new Error('corrupt or missing snapshot read');
        }
      }
    `;

    const workerCount = 6;
    const iterations = 60;
    const results = await Promise.all(
      Array.from({ length: workerCount }, (_, workerId) =>
        new Promise<{ code: number | null; stderr: string }>((resolve) => {
          const child = spawn(
            'bun',
            ['-e', workerCode],
            {
              cwd: REPO_ROOT,
              env: {
                ...process.env,
                STATE_PATH: statePath,
                WORKER_ID: String(workerId),
                ITERATIONS: String(iterations),
              },
              stdio: ['ignore', 'ignore', 'pipe'],
            },
          );
          let stderr = '';
          child.stderr.on('data', (chunk: Buffer) => {
            stderr += chunk.toString('utf-8');
          });
          child.on('close', (code) => resolve({ code, stderr }));
        })),
    );

    for (const [idx, result] of results.entries()) {
      expect(result.stderr, `worker ${idx} stderr`).toBe('');
      expect(result.code, `worker ${idx} exit code`).toBe(0);
    }

    const finalSnap = readState(statePath);
    expect(finalSnap?.runStatus).toBe('running');
    expect(finalSnap?.nodes.get('a')?.status).toBe('running');
    expect(readFileSync(sentinelTmp, 'utf-8')).toBe('sentinel-untouched');

    // Only STATE and our pre-existing sentinel remain — no leaked pid/random temp files.
    const entries = readdirSync(dir).sort();
    expect(entries).toEqual(['STATE', 'STATE.tmp']);
  }, 30_000);

  it('cleans up its unique temp file if rename fails', () => {
    const dir = mkdtempSync(join(tmpdir(), 'v3-state-cleanup-'));
    dirs.push(dir);
    // Target path is a directory, so renameSync(tmp, statePath) must fail.
    const statePath = join(dir, 'STATE');
    mkdirSync(statePath);

    expect(() => writeState(statePath, sampleSnap())).toThrow();
    expect(readdirSync(dir)).toEqual(['STATE']);
  });
});
