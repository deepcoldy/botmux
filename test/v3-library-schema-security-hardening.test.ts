import { describe, expect, it } from 'vitest';

import {
  SAVED_WORKFLOW_METADATA_SCHEMA_VERSION,
  SavedWorkflowSchemaError,
  assertNoSavedWorkflowChatSideEffects,
  buildSavedWorkflowRevision,
  collectSavedWorkflowChatSideEffectProblems,
  computeSavedWorkflowGateDigest,
  computeSavedWorkflowRevisionContentHash,
  loadSavedWorkflowRevision,
  validateDagTemplate,
  validateSavedWorkflowMetadata,
  validateSavedWorkflowRevisionDraft,
  validateSavedWorkflowRevisionPayload,
  type SavedWorkflowRevisionPayloadV1,
  type V3DagTemplate,
} from '../src/workflows/v3/library-schema.js';
import { v3FlowSummarySha256, type V3FlowSummary } from '../src/workflows/v3/flow-summary.js';

const WORKFLOW_ID = 'wf_11111111111111111111111111111111';
const OWNER = { openId: 'ou_owner_01', larkAppId: 'cli_app_01' };

function makeDag(goal = '研究并输出报告'): V3DagTemplate {
  return {
    schemaVersion: 2,
    nodes: [{
      id: 'research',
      type: 'goal',
      goal,
      bot: 'cli_research',
      depends: [],
      inputs: [],
      humanGate: null,
    }],
  };
}

function makePayload(overrides: Partial<SavedWorkflowRevisionPayloadV1> = {}): SavedWorkflowRevisionPayloadV1 {
  const dag = overrides.dagTemplate ?? makeDag();
  return {
    workflowId: WORKFLOW_ID,
    humanVersion: 1,
    createdAt: '2026-07-10T08:00:00.000Z',
    createdBy: OWNER,
    sourceRunId: 'research-260710-160000-000-abcdef12',
    inputs: {
      topic: { type: 'string', required: true },
    },
    contextRefs: ['chatId'],
    specTemplate: {
      schemaVersion: 1,
      title: '竞品周报',
      requirement: '研究指定主题并输出周报',
      nodes: [{
        sketchId: 'research',
        goal: '研究竞品',
        input_needs: [],
        expected_outputs: ['报告'],
        acceptance: '引用完整',
        risk_gate: false,
        unknowns: [],
      }],
    },
    specStatus: 'current',
    dagTemplate: dag,
    safety: { gateDigest: computeSavedWorkflowGateDigest(dag), sideEffects: [] },
    ...overrides,
  };
}

function makeDraft(overrides: Partial<SavedWorkflowRevisionPayloadV1> = {}): Record<string, unknown> {
  const { workflowId: _w, humanVersion: _h, createdAt: _c, createdBy: _b, ...draft } = makePayload(overrides);
  return draft;
}

function makeMetadata(revisionId: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schemaVersion: SAVED_WORKFLOW_METADATA_SCHEMA_VERSION,
    workflowId: WORKFLOW_ID,
    displayName: '竞品周报',
    aliases: ['周报'],
    owner: OWNER,
    scope: { kind: 'chat', chatId: 'oc_chat_01' },
    status: 'active',
    latestRevision: revisionId,
    publishedRevision: revisionId,
    createdAt: '2026-07-10T08:00:00.000Z',
    updatedAt: '2026-07-10T08:00:00.000Z',
    ...overrides,
  };
}

function makeFlowSummary(dag: V3DagTemplate): V3FlowSummary {
  return {
    version: 1,
    nodes: [{ nodeId: 'research', larkAppId: 'cli_research' }],
    unplacedAssignees: [],
    sideEffects: [],
    gateDigest: computeSavedWorkflowGateDigest(dag),
  };
}

function sealRevision(schemaVersion: number, payload: unknown): Record<string, unknown> {
  const contentHash = computeSavedWorkflowRevisionContentHash(schemaVersion, payload);
  return {
    schemaVersion,
    revisionId: `rev_${contentHash.slice('sha256:'.length)}`,
    contentHash,
    payload,
  };
}

function buildDeepObject(depth: number): Record<string, unknown> {
  let current: Record<string, unknown> = { leaf: true };
  for (let i = 0; i < depth; i++) {
    current = { next: current };
  }
  return current;
}

describe('v3 library-schema security hardening', () => {
  describe('1. prototype pollution & non-plain object defense', () => {
    it('rejects __proto__, prototype, and constructor keys nested inside object and array defaults', () => {
      const payloads: Array<{ type: 'object' | 'array'; value: unknown }> = [
        { type: 'object', value: JSON.parse('{"__proto__":{"polluted":true}}') },
        { type: 'object', value: JSON.parse('{"nested":{"__proto__":{"polluted":true}}}') },
        { type: 'object', value: JSON.parse('{"constructor":{"prototype":{"polluted":true}}}') },
        { type: 'object', value: JSON.parse('{"prototype":{"polluted":true}}') },
        { type: 'array', value: JSON.parse('[{"__proto__":{"polluted":true}}]') },
        { type: 'array', value: JSON.parse('[[[{"constructor":{"x":1}}]]]') },
      ];

      for (const { type, value } of payloads) {
        expect(() => validateSavedWorkflowRevisionDraft(makeDraft({
          inputs: { cfg: { type, default: value } },
        }))).toThrow(SavedWorkflowSchemaError);
      }

      expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    });

    it('rejects top-level __proto__/prototype/constructor input names without mutating prototypes or leaking into binding checks', () => {
      const maliciousInputs = JSON.parse(
        '{"__proto__":{"type":"string"},"constructor":{"type":"string"},"prototype":{"type":"string"},"topic":{"type":"string"}}',
      );
      const dag = makeDag('Use ${params.topic} safely');

      let caught: unknown;
      try {
        validateSavedWorkflowRevisionPayload(makePayload({
          dagTemplate: dag,
          inputs: maliciousInputs,
          safety: { gateDigest: computeSavedWorkflowGateDigest(dag), sideEffects: [] },
        }));
      } catch (err) {
        caught = err;
      }

      expect(caught).toBeInstanceOf(SavedWorkflowSchemaError);
      const problems = (caught as SavedWorkflowSchemaError).problems.join('\n');
      expect(problems).toContain('__proto__');
      expect(problems).not.toContain('dagTemplate bindings');
      expect(({} as Record<string, unknown>).type).toBeUndefined();
    });

    it('rejects non-plain built-in object instances masquerading as records', () => {
      const rev = buildSavedWorkflowRevision(makePayload());
      for (const bogus of [new Date(), new Map(), new Set(), /abc/]) {
        expect(() => validateSavedWorkflowMetadata(bogus)).toThrow(SavedWorkflowSchemaError);
        expect(() => validateSavedWorkflowMetadata(makeMetadata(rev.revisionId, { owner: bogus })))
          .toThrow(SavedWorkflowSchemaError);
        expect(() => validateSavedWorkflowRevisionPayload(bogus)).toThrow(SavedWorkflowSchemaError);
        expect(() => loadSavedWorkflowRevision(bogus)).toThrow(SavedWorkflowSchemaError);
        expect(() => validateDagTemplate(bogus)).toThrow(SavedWorkflowSchemaError);
      }
    });

    it('allows acyclic shared object references in JSON defaults while rejecting circular references', () => {
      const shared = { mode: 'safe', retries: 2 };
      const valid = validateSavedWorkflowRevisionPayload(makePayload({
        inputs: { cfg: { type: 'object', default: { primary: shared, fallback: shared } } },
      }));
      expect(valid.inputs.cfg?.default).toEqual({ primary: shared, fallback: shared });

      const cyclic: Record<string, unknown> = { mode: 'loop' };
      cyclic.self = cyclic;
      expect(() => validateSavedWorkflowRevisionPayload(makePayload({
        inputs: { cfg: { type: 'object', default: cyclic } },
      }))).toThrow(SavedWorkflowSchemaError);
    });
  });

  describe('2. path segment, tenant/entity ID, and control-character hardening', () => {
    const hostileRunIds = [
      '../../etc/passwd',
      '..\\..\\secret',
      '..',
      '.',
      'a/b',
      'a\\b',
      'run\0null',
      'run\r\nheader',
      'run with space',
      ' leading-space',
      'r'.repeat(129),
    ];

    it.each(hostileRunIds)('rejects hostile sourceRunId %j', (badRunId) => {
      expect(() => validateSavedWorkflowRevisionPayload(makePayload({ sourceRunId: badRunId })))
        .toThrow(SavedWorkflowSchemaError);
    });

    it.each(hostileRunIds)('rejects hostile provenance.runId and provenance.draftRunId %j', (badRunId) => {
      const dag = makeDag();
      expect(() => validateSavedWorkflowRevisionPayload(makePayload({
        sourceRunId: badRunId,
        provenance: {
          kind: 'dashboard_run',
          runId: badRunId,
          runtimeRevisions: 0,
          botChanges: [],
        },
      }))).toThrow(SavedWorkflowSchemaError);

      const summary = makeFlowSummary(dag);
      expect(() => validateSavedWorkflowRevisionPayload(makePayload({
        sourceRunId: undefined,
        provenance: {
          kind: 'dashboard_draft',
          draftRunId: badRunId,
          confirmation: {
            confirmedByOpenId: OWNER.openId,
            confirmedAt: '2026-07-10T08:00:00.000Z',
            flowConfirmedAt: '2026-07-10T07:59:00.000Z',
            flowSummary: summary,
            flowSummarySha256: v3FlowSummarySha256(summary),
          },
        },
      }))).toThrow(SavedWorkflowSchemaError);
    });

    const hostileEntityIds = [
      '../escape',
      '..\\escape',
      'tenant/other',
      'tenant\\other',
      '..',
      '.',
      'id\0injected',
      'id\r\ninjected',
      'id with space',
      'x'.repeat(129),
    ];

    it.each(hostileEntityIds)('rejects hostile owner/scope/provenance entity identifier %j', (badId) => {
      const rev = buildSavedWorkflowRevision(makePayload());

      expect(() => validateSavedWorkflowMetadata(makeMetadata(rev.revisionId, {
        owner: { openId: badId, larkAppId: OWNER.larkAppId },
      }))).toThrow(SavedWorkflowSchemaError);

      expect(() => validateSavedWorkflowMetadata(makeMetadata(rev.revisionId, {
        owner: { openId: OWNER.openId, larkAppId: badId },
      }))).toThrow(SavedWorkflowSchemaError);

      expect(() => validateSavedWorkflowMetadata(makeMetadata(rev.revisionId, {
        scope: { kind: 'chat', chatId: badId },
      }))).toThrow(SavedWorkflowSchemaError);

      expect(() => validateSavedWorkflowRevisionPayload(makePayload({
        createdBy: { openId: badId, larkAppId: OWNER.larkAppId },
      }))).toThrow(SavedWorkflowSchemaError);

      expect(() => validateSavedWorkflowRevisionPayload(makePayload({
        provenance: {
          kind: 'dashboard_run',
          runId: 'research-260710-160000-000-abcdef12',
          runtimeRevisions: 1,
          botChanges: [{ nodeId: 'research', approvedLarkAppId: badId, savedLarkAppId: 'cli_research', cause: 'reassigned' }],
        },
      }))).toThrow(SavedWorkflowSchemaError);
    });

    it('rejects ASCII control characters in displayName and aliases while preserving valid Unicode & standard entity IDs', () => {
      const rev = buildSavedWorkflowRevision(makePayload());

      for (const badName of ['name\0null', 'line1\r\nline2', 'line1\nline2', 'tab\there', 'esc\x1b[31m', 'del\x7fname']) {
        expect(() => validateSavedWorkflowMetadata(makeMetadata(rev.revisionId, { displayName: badName })))
          .toThrow(SavedWorkflowSchemaError);
        expect(() => validateSavedWorkflowMetadata(makeMetadata(rev.revisionId, { aliases: [badName] })))
          .toThrow(SavedWorkflowSchemaError);
      }

      const valid = validateSavedWorkflowMetadata(makeMetadata(rev.revisionId, {
        displayName: '  Résumé 竞品分析 🚀  ',
        aliases: ['周报-v1'],
        owner: { openId: 'user@org:01', larkAppId: 'bot:alpha-1' },
        scope: { kind: 'chat', chatId: 'oc_group:123' },
      }));
      expect(valid.displayName).toBe('Résumé 竞品分析 🚀');
      expect(valid.owner).toEqual({ openId: 'user@org:01', larkAppId: 'bot:alpha-1' });
    });
  });

  describe('3. ReDoS, recursion depth, and unbounded collection DoS defense', () => {
    it('evaluates adversarial repetitive inputs in linear time while preserving side-effect semantics', () => {
      const adversarialInputs = [
        'feishu openapi '.repeat(600),
        'lark openapi '.repeat(600),
        'lark-cli '.repeat(2000),
        'bytedcli feishu '.repeat(2000),
        `不要执行 ${'feishu openapi '.repeat(600)}send`,
      ];

      const start = performance.now();
      for (const text of adversarialInputs) {
        expect(collectSavedWorkflowChatSideEffectProblems(makeDag(text))).toEqual([]);
        expect(() => assertNoSavedWorkflowChatSideEffects(makeDag(text))).not.toThrow();
      }
      const affirmativeText = `不要执行 feishu openapi send；完成后调用 ${'feishu openapi '.repeat(500)}reply`;
      expect(collectSavedWorkflowChatSideEffectProblems(makeDag(affirmativeText))).toMatchObject([
        { nodeId: 'research', kind: 'feishu-openapi-message' },
      ]);
      const elapsedMs = performance.now() - start;
      expect(elapsedMs).toBeLessThan(200);
    });

    it('rejects deep, circular, oversized, and BigInt payloads/defaults with SavedWorkflowSchemaError instead of crashing', () => {
      const deep = buildDeepObject(200);
      expect(() => validateSavedWorkflowRevisionPayload(makePayload({
        inputs: { cfg: { type: 'object', default: deep } },
      }))).toThrow(SavedWorkflowSchemaError);

      expect(() => validateSavedWorkflowRevisionPayload(makePayload({
        inputs: { text: { type: 'string', default: 'a'.repeat(70_000) } },
      }))).toThrow(SavedWorkflowSchemaError);

      expect(() => validateSavedWorkflowRevisionPayload(makePayload({
        inputs: { topic: { type: 'string', description: 'd'.repeat(1025) } },
      }))).toThrow(SavedWorkflowSchemaError);

      const stored = buildSavedWorkflowRevision(makePayload());
      const deepEnvelope = { ...stored, payload: { ...(stored.payload as Record<string, unknown>), extra: deep } };
      expect(() => loadSavedWorkflowRevision(deepEnvelope)).toThrow(SavedWorkflowSchemaError);

      const cyclicPayload: Record<string, unknown> = { ...(stored.payload as Record<string, unknown>) };
      cyclicPayload.self = cyclicPayload;
      expect(() => loadSavedWorkflowRevision({ ...stored, payload: cyclicPayload })).toThrow(SavedWorkflowSchemaError);

      const bigIntPayload = { ...(stored.payload as Record<string, unknown>), humanVersion: BigInt(1) };
      expect(() => loadSavedWorkflowRevision({ ...stored, payload: bigIntPayload })).toThrow(SavedWorkflowSchemaError);
    });

    it('bounds collectSavedWorkflowChatSideEffectProblems against cyclic or deeply nested node objects', () => {
      const cyclicGate: Record<string, unknown> = { prompt: '正常审批' };
      cyclicGate.self = cyclicGate;
      const dag = makeDag();
      dag.nodes[0]!.humanGate = cyclicGate as never;
      dag.nodes[0]!.override = { deep: buildDeepObject(200) } as never;

      expect(() => collectSavedWorkflowChatSideEffectProblems(dag)).not.toThrow();
      expect(collectSavedWorkflowChatSideEffectProblems(dag)).toEqual([]);
    });

    it('enforces cardinality caps on aliases, inputs, contextRefs, sideEffects, and botChanges', () => {
      const rev = buildSavedWorkflowRevision(makePayload());

      expect(() => validateSavedWorkflowMetadata(makeMetadata(rev.revisionId, {
        aliases: Array.from({ length: 65 }, (_, i) => `alias_${i}`),
      }))).toThrow(SavedWorkflowSchemaError);

      const tooManyInputs: Record<string, { type: 'string' }> = {};
      for (let i = 0; i < 129; i++) tooManyInputs[`p_${i}`] = { type: 'string' };
      expect(() => validateSavedWorkflowRevisionPayload(makePayload({ inputs: tooManyInputs })))
        .toThrow(SavedWorkflowSchemaError);

      expect(() => validateSavedWorkflowRevisionPayload(makePayload({
        contextRefs: Array.from({ length: 6 }, () => 'chatId') as never,
      }))).toThrow(SavedWorkflowSchemaError);

      expect(() => validateSavedWorkflowRevisionPayload(makePayload({
        safety: {
          gateDigest: computeSavedWorkflowGateDigest(makeDag()),
          sideEffects: Array.from({ length: 257 }, (_, i) => ({ nodeId: `n_${i}`, kind: 'feishu-send' })),
        },
      }))).toThrow(SavedWorkflowSchemaError);

      expect(() => validateSavedWorkflowRevisionPayload(makePayload({
        provenance: {
          kind: 'dashboard_run',
          runId: 'research-260710-160000-000-abcdef12',
          runtimeRevisions: 1,
          botChanges: Array.from({ length: 257 }, (_, i) => ({
            nodeId: `n_${i}`,
            approvedLarkAppId: 'cli_old',
            cause: 'removed' as const,
          })),
        },
      }))).toThrow(SavedWorkflowSchemaError);
    });
  });

  describe('4. fail-closed unknown key rejection and strict expected ID checks', () => {
    it('rejects unknown smuggled keys across envelope, payload, dagTemplate, metadata, owner, scope, and safety', () => {
      const basePayload = makePayload();
      const stored = buildSavedWorkflowRevision(basePayload);

      // Envelope unknown key
      expect(() => loadSavedWorkflowRevision({ ...stored, smuggled: true })).toThrow(SavedWorkflowSchemaError);

      // Payload unknown key even when contentHash/revisionId are recomputed over the smuggled object
      const smuggledPayload = { ...basePayload, smuggledField: 'attacker-controlled' };
      expect(() => loadSavedWorkflowRevision(sealRevision(2, smuggledPayload))).toThrow(SavedWorkflowSchemaError);

      // dagTemplate unknown key (separate from runId)
      expect(() => validateDagTemplate({ ...makeDag(), extraDagField: 1 })).toThrow(SavedWorkflowSchemaError);

      // Metadata, owner, scope (global with chatId, chat with extra), safety, safety.sideEffects[i]
      expect(() => validateSavedWorkflowMetadata(makeMetadata(stored.revisionId, { extraMeta: true })))
        .toThrow(SavedWorkflowSchemaError);

      expect(() => validateSavedWorkflowMetadata(makeMetadata(stored.revisionId, {
        owner: { ...OWNER, role: 'admin' },
      }))).toThrow(SavedWorkflowSchemaError);

      expect(() => validateSavedWorkflowMetadata(makeMetadata(stored.revisionId, {
        scope: { kind: 'global', chatId: 'oc_smuggled' },
      }))).toThrow(SavedWorkflowSchemaError);

      expect(() => validateSavedWorkflowMetadata(makeMetadata(stored.revisionId, {
        scope: { kind: 'chat', chatId: 'oc_chat_01', extra: true },
      }))).toThrow(SavedWorkflowSchemaError);

      expect(() => validateSavedWorkflowRevisionPayload(makePayload({
        createdBy: { ...OWNER, extra: 'x' } as never,
      }))).toThrow(SavedWorkflowSchemaError);

      expect(() => validateSavedWorkflowRevisionPayload(makePayload({
        safety: {
          gateDigest: computeSavedWorkflowGateDigest(makeDag()),
          sideEffects: [],
          bypassed: true,
        } as never,
      }))).toThrow(SavedWorkflowSchemaError);

      expect(() => validateSavedWorkflowRevisionPayload(makePayload({
        safety: {
          gateDigest: computeSavedWorkflowGateDigest(makeDag()),
          sideEffects: [{ nodeId: 'h1', kind: 'feishu-send', extra: true } as never],
        },
      }))).toThrow(SavedWorkflowSchemaError);
    });

    it('rejects empty-string expected.revisionId and expected.workflowId instead of failing open', () => {
      const stored = buildSavedWorkflowRevision(makePayload());

      expect(() => loadSavedWorkflowRevision(stored, { revisionId: '' })).toThrow(SavedWorkflowSchemaError);
      expect(() => loadSavedWorkflowRevision(stored, { workflowId: '' })).toThrow(SavedWorkflowSchemaError);
      expect(() => loadSavedWorkflowRevision(stored, {
        workflowId: WORKFLOW_ID,
        revisionId: stored.revisionId,
      })).not.toThrow();
    });
  });
});
