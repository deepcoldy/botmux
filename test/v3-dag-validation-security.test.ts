/**
 * v3 DAG validation security & fail-loud tests:
 *   1. V3_DAG_SEGMENT_RE rejects `.`, `..`, dotfiles, leading `-`/`_`, and >128-char IDs
 *      across `runId`, top-level `node.id`, and loop `body.nodes[].id`, aligning with
 *      ops-projection's `isValidRunId` / `isValidWaitId` and closing path traversal & gate deadlocks.
 *   2. schemaVersion 2 `inputs[].output` stays aligned with `V3_ARTIFACT_OUTPUT_KEY_RE`
 *      (including `__proto__`, leading `_`/`-`/`.` keys) while rejecting invalid keys.
 *   3. `normLoopFields` fails loud on forbidden fields at both loop top-level
 *      (`revisitTo`, `outputs`, `executor`, `input`) and loop body (`revisitTo`, `executor`, `input`).
 */

import { describe, expect, it } from 'vitest';

import {
  DagValidationError,
  V3_DAG_SEGMENT_RE,
  validateDag,
} from '../src/workflows/v3/dag.js';
import { isValidRunId, isValidWaitId } from '../src/workflows/v3/ops-projection.js';

function problemsOf(raw: unknown): string[] {
  try {
    validateDag(raw);
    return [];
  } catch (err) {
    if (err instanceof DagValidationError) return err.problems;
    throw err;
  }
}

function makeLoopDag(overrides: {
  schemaVersion?: 1 | 2;
  runId?: string;
  loopId?: string;
  bodyCodeId?: string;
  loopExtra?: Record<string, unknown>;
  bodyCodeExtra?: Record<string, unknown>;
  bodyTestExtra?: Record<string, unknown>;
} = {}): Record<string, unknown> {
  const loopId = overrides.loopId ?? 'fix';
  const bodyCodeId = overrides.bodyCodeId ?? 'code';
  return {
    ...(overrides.schemaVersion !== undefined ? { schemaVersion: overrides.schemaVersion } : {}),
    runId: overrides.runId ?? 'run-sec-001',
    nodes: [
      { id: 'prepare', type: 'goal', goal: 'prepare workspace', depends: [], inputs: [] },
      {
        id: loopId,
        type: 'loop',
        depends: ['prepare'],
        inputs: [{ from: 'prepare' }],
        maxIterations: 2,
        body: {
          nodes: [
            {
              id: bodyCodeId,
              type: 'goal',
              goal: 'implement fix',
              depends: [],
              inputs: [],
              ...overrides.bodyCodeExtra,
            },
            {
              id: 'test',
              type: 'goal',
              goal: 'verify fix',
              depends: [bodyCodeId],
              inputs: [{ from: bodyCodeId }],
              resultSchema: {
                type: 'object',
                properties: { passed: { type: 'boolean' } },
                required: ['passed'],
              },
              ...overrides.bodyTestExtra,
            },
          ],
        },
        exit: { node: 'test', when: { path: 'result.passed', equals: true } },
        output: { from: bodyCodeId },
        ...overrides.loopExtra,
      },
    ],
  };
}

const INVALID_SEGMENTS: ReadonlyArray<readonly [string, string]> = [
  ['single dot', '.'],
  ['parent traversal', '..'],
  ['leading dot (dotfile)', '.hidden'],
  ['leading hyphen', '-flag'],
  ['leading underscore', '_gate'],
  ['129 chars (over cap)', 'a'.repeat(129)],
  ['path slash', '../escape'],
  ['embedded slash', 'a/b'],
  ['empty string', ''],
  ['whitespace', 'bad id'],
];

const VALID_SEGMENTS: ReadonlyArray<readonly [string, string]> = [
  ['single letter', 'a'],
  ['single digit', '0'],
  ['alphanumeric with separators', 'step_1.v2-final'],
  ['exact 128 chars', `a${'b'.repeat(127)}`],
];

describe('V3_DAG_SEGMENT_RE path-traversal and gate-alignment hardening', () => {
  it.each(INVALID_SEGMENTS)('rejects invalid runId: %s (%j)', (_label, badId) => {
    const problems = problemsOf({
      runId: badId,
      nodes: [{ id: 'step1', type: 'goal', goal: 'work', depends: [], inputs: [] }],
    });
    expect(problems.some((p) => p.includes('runId must be a path-safe string'))).toBe(true);
    expect(V3_DAG_SEGMENT_RE.test(badId)).toBe(false);
    expect(isValidRunId(badId)).toBe(false);
  });

  it.each(INVALID_SEGMENTS)('rejects invalid top-level node.id: %s (%j)', (_label, badId) => {
    const problems = problemsOf({
      runId: 'valid-run-1',
      nodes: [{ id: badId, type: 'goal', goal: 'work', depends: [], inputs: [] }],
    });
    expect(problems.some((p) => p.includes('nodes[0].id must be a path-safe string'))).toBe(true);
  });

  it.each(INVALID_SEGMENTS)('rejects invalid loop body.nodes[].id: %s (%j)', (_label, badId) => {
    const problems = problemsOf(makeLoopDag({ bodyCodeId: badId }));
    expect(problems.some((p) => p.includes('body.nodes[0].id must be a path-safe string'))).toBe(true);
  });

  it.each(VALID_SEGMENTS)('accepts valid runId, top-level node.id, and loop body id: %s', (_label, goodId) => {
    expect(V3_DAG_SEGMENT_RE.test(goodId)).toBe(true);
    expect(isValidRunId(goodId)).toBe(true);

    const goalDag = validateDag({
      runId: goodId,
      nodes: [{ id: goodId, type: 'goal', goal: 'work', depends: [], inputs: [] }],
    });
    expect(goalDag.runId).toBe(goodId);
    expect(goalDag.nodes[0]!.id).toBe(goodId);

    const loopDag = validateDag(makeLoopDag({
      runId: goodId,
      loopId: goodId === 'prepare' ? 'loop1' : goodId,
      bodyCodeId: goodId === 'test' ? 'body1' : goodId,
    }));
    expect(loopDag.runId).toBe(goodId);
  });

  it('keeps gate waitIds valid for accepted node ids (no leading-char gate deadlock)', () => {
    for (const id of ['a', '0', 'gate_1.v2-final']) {
      const dag = validateDag({
        runId: id,
        nodes: [{ id, type: 'goal', goal: 'gated step', humanGate: { prompt: 'approve?' } }],
      });
      expect(isValidRunId(dag.runId)).toBe(true);
      expect(isValidWaitId(`${dag.nodes[0]!.id}#001-gate`)).toBe(true);
    }
    for (const badId of ['.', '..', '.hidden', '-flag', '_gate']) {
      expect(isValidWaitId(`${badId}#001-gate`)).toBe(false);
    }
  });
});

describe('schemaVersion 2 inputs[].output stays aligned with V3_ARTIFACT_OUTPUT_KEY_RE', () => {
  it.each(['__proto__', 'prototype', 'constructor', '_private', '-dash', '.dot', 'report.v1'])(
    'accepts output key %j in both outputs declaration and downstream inputs[].output',
    (outputKey) => {
      const raw = JSON.parse(JSON.stringify({
        schemaVersion: 2,
        runId: 'v2-output-compat',
        nodes: [
          { id: 'producer', type: 'goal', goal: 'produce', depends: [], inputs: [] },
          {
            id: 'consumer',
            type: 'goal',
            goal: 'consume',
            depends: ['producer'],
            inputs: [{ from: 'producer', output: outputKey }],
          },
        ],
      })) as Record<string, unknown>;
      const nodes = raw.nodes as Array<Record<string, unknown>>;
      nodes[0]!.outputs = JSON.parse(
        `{${JSON.stringify(outputKey)}:{"path":"artifact.md","kind":"markdown"}}`,
      ) as unknown;

      const dag = validateDag(raw);
      expect(dag.nodes[1]!.inputs).toEqual([{ from: 'producer', output: outputKey }]);
    },
  );

  it.each(['bad/key', 'has space', '', 'a:b'])(
    'rejects invalid inputs[].output key %j under schemaVersion 2',
    (badKey) => {
      const problems = problemsOf({
        schemaVersion: 2,
        runId: 'v2-bad-output-ref',
        nodes: [
          {
            id: 'producer',
            type: 'goal',
            goal: 'produce',
            outputs: { report: { path: 'report.md', kind: 'markdown' } },
          },
          {
            id: 'consumer',
            type: 'goal',
            goal: 'consume',
            depends: ['producer'],
            inputs: [{ from: 'producer', output: badKey }],
          },
        ],
      });
      expect(problems.some((p) => p.includes('inputs[0].output must be a stable key'))).toBe(true);
    },
  );
});

describe('normLoopFields fail-loud validation for forbidden fields', () => {
  it.each([
    ['revisitTo', { revisitTo: ['prepare'] }, 'loop node "fix".revisitTo is not supported'],
    ['empty revisitTo', { revisitTo: [] }, 'loop node "fix".revisitTo is not supported'],
    ['outputs', { outputs: { out: { path: 'out.md', kind: 'markdown' } } }, 'loop node "fix".outputs is not supported'],
    ['executor', { executor: 'feishu-send' }, 'loop node "fix".executor is not supported'],
    ['input', { input: { content: 'hello' } }, 'loop node "fix".input is not supported'],
  ])('rejects forbidden top-level loop field: %s', (_label, loopExtra, expectedFragment) => {
    const problems = problemsOf(makeLoopDag({ schemaVersion: 2, loopExtra }));
    expect(problems.some((p) => p.includes(expectedFragment))).toBe(true);
  });

  it('collects all forbidden top-level loop field errors in a single validation pass', () => {
    const problems = problemsOf(makeLoopDag({
      schemaVersion: 1,
      loopExtra: {
        revisitTo: ['prepare'],
        outputs: { out: { path: 'out.md', kind: 'markdown' } },
        executor: 'feishu-send',
        input: { content: 'hello' },
      },
    }));
    expect(problems.some((p) => p.includes('loop node "fix".revisitTo is not supported'))).toBe(true);
    expect(problems.some((p) => p.includes('loop node "fix".outputs is not supported'))).toBe(true);
    expect(problems.some((p) => p.includes('loop node "fix".executor is not supported'))).toBe(true);
    expect(problems.some((p) => p.includes('loop node "fix".input is not supported'))).toBe(true);
  });

  it.each([
    ['revisitTo', { revisitTo: ['code'] }, 'loop node "fix".body node "test".revisitTo is not supported'],
    ['empty revisitTo', { revisitTo: [] }, 'loop node "fix".body node "test".revisitTo is not supported'],
    ['executor', { executor: 'feishu-send' }, 'loop node "fix".body node "test".executor is not supported'],
    ['input', { input: { content: 'hello' } }, 'loop node "fix".body node "test".input is not supported'],
  ])('rejects forbidden loop body node field: %s', (_label, bodyTestExtra, expectedFragment) => {
    const problems = problemsOf(makeLoopDag({ bodyTestExtra }));
    expect(problems.some((p) => p.includes(expectedFragment))).toBe(true);
  });

  it('collects all forbidden loop body node field errors in a single validation pass', () => {
    const problems = problemsOf(makeLoopDag({
      bodyTestExtra: {
        revisitTo: ['code'],
        executor: 'feishu-send',
        input: { content: 'hello' },
      },
    }));
    expect(problems.some((p) => p.includes('body node "test".revisitTo is not supported'))).toBe(true);
    expect(problems.some((p) => p.includes('body node "test".executor is not supported'))).toBe(true);
    expect(problems.some((p) => p.includes('body node "test".input is not supported'))).toBe(true);
  });

  it('continues to allow valid loop with schemaVersion 2 body outputs projected via loop.output', () => {
    const dag = validateDag({
      schemaVersion: 2,
      runId: 'valid-v2-loop',
      nodes: [
        {
          id: 'fix',
          type: 'loop',
          depends: [],
          inputs: [],
          maxIterations: 2,
          body: {
            nodes: [
              {
                id: 'code',
                type: 'goal',
                goal: 'write patch',
                depends: [],
                inputs: [],
                outputs: { patch: { path: 'patch.md', kind: 'markdown' } },
              },
              {
                id: 'test',
                type: 'goal',
                goal: 'test patch',
                depends: ['code'],
                inputs: [{ from: 'code', output: 'patch' }],
                resultSchema: {
                  type: 'object',
                  properties: { passed: { type: 'boolean' } },
                  required: ['passed'],
                },
              },
            ],
          },
          exit: { node: 'test', when: { path: 'result.passed', equals: true } },
          output: { from: 'code' },
        },
        {
          id: 'ship',
          type: 'goal',
          goal: 'ship patch',
          depends: ['fix'],
          inputs: [{ from: 'fix', output: 'patch' }],
        },
      ],
    });
    expect(dag.nodes.map((n) => n.id)).toEqual(['fix', 'ship']);
  });
});
