import { describe, expect, it } from 'vitest';

import {
  DispatchLaunchOperationSchema,
  DispatchLaunchPrepareRequestSchema,
  DISPATCH_LAUNCH_ADMISSION_SCHEMA_VERSION,
  DISPATCH_LAUNCH_CONTROL_LIMITS,
  DISPATCH_LAUNCH_OPERATION_SCHEMA_VERSION,
  DISPATCH_LAUNCH_POLICY_SCHEMA_VERSION,
  DISPATCH_LAUNCH_KICKOFF_LIMITS,
  canonicalizeDispatchLaunchKickoff,
  dispatchLaunchIdentityDigest,
  dispatchLaunchPolicyDigest,
  evaluateDispatchLaunchPolicy,
  normalizeDispatchLaunchPolicy,
  parseDispatchLaunchAdmissionReceipt,
  parseDispatchLaunchOperation,
  parseDispatchLaunchPrepareRequest,
  resolveDispatchLaunchOverride,
  type DispatchLaunchIdentityV1,
  type DispatchLaunchOperationV1,
  type DispatchLaunchPolicyV1,
} from '../src/core/dispatch-launch-contract.js';
import { DISPATCH_LAUNCH_IPC_BODY_LIMIT_BYTES } from '../src/core/dispatch-launch-ipc-auth.js';

const SHA = `sha256:${'a'.repeat(64)}`;
const NOW = '2026-09-02T12:00:00.000Z';
const LATER = '2026-09-02T12:05:00.000Z';

const identity: DispatchLaunchIdentityV1 = {
  cliId: 'codex',
  cliRuntimeDigest: SHA,
  executable: 'codex',
  backendType: 'tmux',
  codexRpcInput: false,
  existingAppServer: false,
  botConfigDigest: SHA,
  policyDigest: SHA,
};

function policy(overrides: Partial<DispatchLaunchPolicyV1> = {}): DispatchLaunchPolicyV1 {
  return {
    schemaVersion: DISPATCH_LAUNCH_POLICY_SCHEMA_VERSION,
    enabled: true,
    allowedSourceAppIds: ['cli_source'],
    allowedModels: ['gpt-5.6-sol'],
    allowedReasoningEfforts: ['high'],
    ...overrides,
  };
}

function operation(): DispatchLaunchOperationV1 {
  return {
    schemaVersion: DISPATCH_LAUNCH_OPERATION_SCHEMA_VERSION,
    dispatchId: `dl_${'a'.repeat(32)}`,
    owner: 'source',
    state: 'prepared',
    sourceLarkAppId: 'cli_source',
    sourceSessionId: 'source-session',
    sourceTurnId: 'source-turn',
    targetLarkAppId: 'cli_target',
    chatId: 'oc_chat',
    kickoff: canonicalizeDispatchLaunchKickoff({
      title: 'Task',
      brief: 'Do the work',
      sourceDisplay: 'Coordinator',
      targetLarkAppId: 'cli_target',
    }),
    requestedOverride: { model: 'gpt-5.6-sol', reasoningEffort: 'high' },
    effectiveOverride: { model: 'gpt-5.6-sol', reasoningEffort: 'high' },
    launchIdentity: identity,
    createdAt: NOW,
    updatedAt: NOW,
    expiresAt: LATER,
  };
}

describe('dispatch launch canonical kickoff', () => {
  it('normalizes newlines and produces stable canonical bytes', () => {
    const crlf = canonicalizeDispatchLaunchKickoff({
      title: 'Task\r\nOne',
      brief: 'A\rB\r\nC',
      role: ' coder ',
      sourceDisplay: 'Source',
      targetLarkAppId: 'cli_target',
    });
    const lf = canonicalizeDispatchLaunchKickoff({
      title: 'Task\nOne',
      brief: 'A\nB\nC',
      role: ' coder ',
      sourceDisplay: 'Source',
      targetLarkAppId: 'cli_target',
    });
    expect(crlf).toEqual(lf);
    expect(crlf.payload.title).not.toContain('\r');
    expect(crlf.payload.brief).not.toContain('\r');
    expect(crlf).not.toHaveProperty('canonicalJson');
  });

  it('rejects empty, NUL-containing and oversized semantic fields', () => {
    const base = { brief: 'Brief', sourceDisplay: 'Source', targetLarkAppId: 'cli_target' };
    expect(() => canonicalizeDispatchLaunchKickoff({ ...base, title: '  ' })).toThrow('must not be empty');
    expect(() => canonicalizeDispatchLaunchKickoff({ ...base, title: 'a\0b' })).toThrow('NUL');
    expect(() => canonicalizeDispatchLaunchKickoff({ ...base, title: 'x'.repeat(513) })).toThrow('512');
  });

  it('keeps a maximum legal prepare request below the IPC body limit', () => {
    const kickoff = canonicalizeDispatchLaunchKickoff({
      title: 't'.repeat(DISPATCH_LAUNCH_KICKOFF_LIMITS.titleBytes),
      brief: 'b'.repeat(DISPATCH_LAUNCH_KICKOFF_LIMITS.briefBytes),
      role: 'r'.repeat(DISPATCH_LAUNCH_KICKOFF_LIMITS.roleBytes),
      sourceDisplay: 's'.repeat(DISPATCH_LAUNCH_KICKOFF_LIMITS.sourceDisplayBytes),
      targetLarkAppId: `cli_${'a'.repeat(DISPATCH_LAUNCH_CONTROL_LIMITS.larkAppIdChars - 4)}`,
    });
    const prepare = {
      schemaVersion: 1,
      protocol: 'v1',
      dispatchId: `dl_${'a'.repeat(32)}`,
      source: {
        larkAppId: `cli_${'b'.repeat(DISPATCH_LAUNCH_CONTROL_LIMITS.larkAppIdChars - 4)}`,
        sessionId: 's'.repeat(DISPATCH_LAUNCH_CONTROL_LIMITS.identifierChars),
        turnId: 't'.repeat(DISPATCH_LAUNCH_CONTROL_LIMITS.identifierChars),
        callerUnionId: `on_${'u'.repeat(DISPATCH_LAUNCH_CONTROL_LIMITS.callerUnionIdChars - 3)}`,
      },
      targetLarkAppId: kickoff.payload.targetLarkAppId,
      chatId: 'c'.repeat(DISPATCH_LAUNCH_CONTROL_LIMITS.identifierChars),
      kickoff,
      requestedOverride: {
        model: 'm'.repeat(DISPATCH_LAUNCH_CONTROL_LIMITS.modelChars),
        reasoningEffort: 'ultra',
      },
      expiresAt: LATER,
    };
    expect(parseDispatchLaunchPrepareRequest(prepare)).toEqual(prepare);
    expect(Buffer.byteLength(JSON.stringify(prepare), 'utf8')).toBeLessThanOrEqual(
      DISPATCH_LAUNCH_IPC_BODY_LIMIT_BYTES,
    );
  });
});

describe('dispatch launch override and policy', () => {
  it('requires a concrete model for every override', () => {
    expect(resolveDispatchLaunchOverride({
      cliId: 'codex',
      requested: { reasoningEffort: 'high' },
    })).toMatchObject({ ok: false, errorCode: 'MODEL_REQUIRED_FOR_OVERRIDE' });

    expect(resolveDispatchLaunchOverride({
      cliId: 'codex',
      requested: { reasoningEffort: 'high' },
      targetModel: 'gpt-5.6-sol',
    })).toEqual({
      ok: true,
      effective: { model: 'gpt-5.6-sol', reasoningEffort: 'high' },
    });
  });

  it('supports codex, antigravity, and claude-code overrides, drops effort on built-in tier/no-effort models, and rejects unsupported harnesses', () => {
    expect(resolveDispatchLaunchOverride({
      cliId: 'codex',
      requested: { model: 'gpt-5.6-sol' },
    })).toEqual({ ok: true, effective: { model: 'gpt-5.6-sol' } });
    // codex-app remains unsupported in this initial rollout (existing lock-in preserved).
    expect(resolveDispatchLaunchOverride({
      cliId: 'codex-app',
      requested: { model: 'gpt-5.6-sol' },
    })).toMatchObject({ ok: false, errorCode: 'UNSUPPORTED_HARNESS' });
    expect(resolveDispatchLaunchOverride({
      cliId: 'codex',
      requested: { model: 'gpt-5.5', reasoningEffort: 'ultra' },
    })).toMatchObject({ ok: false, errorCode: 'INVALID_MODEL_EFFORT_COMBINATION' });

    // Antigravity: built-in tier & orchestrator models drop inherited effort on
    // model-only override, and reject explicit --reasoning-effort.
    expect(resolveDispatchLaunchOverride({
      cliId: 'antigravity',
      requested: { model: 'gemini-4-neon-xhigh' },
      targetModel: 'gemini-4-neon',
      targetReasoningEffort: 'high',
    })).toEqual({ ok: true, effective: { model: 'gemini-4-neon-xhigh' } });
    expect(resolveDispatchLaunchOverride({
      cliId: 'antigravity',
      requested: { model: 'gemini-pro-orchestrator' },
      targetModel: 'gemini-4-neon',
      targetReasoningEffort: 'medium',
    })).toEqual({ ok: true, effective: { model: 'gemini-pro-orchestrator' } });
    expect(resolveDispatchLaunchOverride({
      cliId: 'antigravity',
      requested: { model: 'gemini-4-neon-high', reasoningEffort: 'high' },
    })).toMatchObject({ ok: false, errorCode: 'INVALID_MODEL_EFFORT_COMBINATION' });
    expect(resolveDispatchLaunchOverride({
      cliId: 'antigravity',
      requested: { model: 'gemini-pro-orchestrator', reasoningEffort: 'low' },
    })).toMatchObject({ ok: false, errorCode: 'INVALID_MODEL_EFFORT_COMBINATION' });
    expect(resolveDispatchLaunchOverride({
      cliId: 'antigravity',
      requested: { model: 'gemini-4-neon', reasoningEffort: 'high' },
    })).toEqual({ ok: true, effective: { model: 'gemini-4-neon', reasoningEffort: 'high' } });
    // Inherited out-of-table Antigravity effort is omitted on model-only override
    // (parity with resolveDispatchLaunchSpec), while explicit incompatible effort fails closed.
    expect(resolveDispatchLaunchOverride({
      cliId: 'antigravity',
      requested: { model: 'gemini-4-neon' },
      targetModel: 'gemini-4-neon',
      targetReasoningEffort: 'xhigh',
    })).toEqual({ ok: true, effective: { model: 'gemini-4-neon' } });
    expect(resolveDispatchLaunchOverride({
      cliId: 'antigravity',
      requested: { model: 'gemini-4-neon', reasoningEffort: 'xhigh' },
      targetModel: 'gemini-4-neon',
      targetReasoningEffort: 'xhigh',
    })).toMatchObject({ ok: false, errorCode: 'INVALID_MODEL_EFFORT_COMBINATION' });

    // Claude Code: opus/sonnet accept effort; haiku drops inherited effort on
    // model-only override and rejects explicit --reasoning-effort.
    expect(resolveDispatchLaunchOverride({
      cliId: 'claude-code',
      requested: { model: 'claude-opus-5', reasoningEffort: 'high' },
    })).toEqual({ ok: true, effective: { model: 'claude-opus-5', reasoningEffort: 'high' } });
    expect(resolveDispatchLaunchOverride({
      cliId: 'claude-code',
      requested: { model: 'haiku' },
      targetModel: 'opus',
      targetReasoningEffort: 'high',
    })).toEqual({ ok: true, effective: { model: 'haiku' } });
    expect(resolveDispatchLaunchOverride({
      cliId: 'claude-code',
      requested: { model: 'haiku', reasoningEffort: 'high' },
    })).toMatchObject({ ok: false, errorCode: 'INVALID_MODEL_EFFORT_COMBINATION' });
    expect(resolveDispatchLaunchOverride({
      cliId: 'claude-code',
      requested: { model: 'opus', reasoningEffort: 'ultra' },
    })).toMatchObject({ ok: false, errorCode: 'INVALID_MODEL_EFFORT_COMBINATION' });
  });

  it('allows empty allowedReasoningEfforts when effective override omits standalone effort', () => {
    const agyPolicy = policy({
      allowedModels: ['gemini-4-neon-xhigh', 'gemini-pro-orchestrator'],
      allowedReasoningEfforts: [],
    });
    expect(evaluateDispatchLaunchPolicy({
      policy: agyPolicy,
      sourceLarkAppId: 'cli_source',
      effective: { model: 'gemini-4-neon-xhigh' },
    })).toMatchObject({ ok: true, policyDigest: expect.stringMatching(/^sha256:/) });
    expect(evaluateDispatchLaunchPolicy({
      policy: agyPolicy,
      sourceLarkAppId: 'cli_source',
      effective: { model: 'gemini-4-neon-xhigh', reasoningEffort: 'high' },
    })).toMatchObject({ ok: false, errorCode: 'REASONING_EFFORT_UNSUPPORTED' });
  });

  it('normalizes policy deterministically and defaults to explicit deny decisions', () => {
    const normalized = normalizeDispatchLaunchPolicy(policy({
      allowedSourceAppIds: ['cli_source', 'cli_source'],
      allowedModels: ['gpt-5.6-sol', 'gpt-5.6-sol'],
    }));
    expect(normalized.allowedSourceAppIds).toEqual(['cli_source']);
    expect(dispatchLaunchPolicyDigest(normalized)).toBe(dispatchLaunchPolicyDigest(normalized));
    expect(evaluateDispatchLaunchPolicy({
      sourceLarkAppId: 'cli_source',
      effective: { model: 'gpt-5.6-sol' },
    })).toMatchObject({ ok: false, errorCode: 'POLICY_DENIED' });
    expect(evaluateDispatchLaunchPolicy({
      policy: normalized,
      sourceLarkAppId: 'cli_source',
      effective: { model: 'gpt-5.6-sol', reasoningEffort: 'high' },
    })).toMatchObject({ ok: true, policyDigest: expect.stringMatching(/^sha256:/) });
    expect(evaluateDispatchLaunchPolicy({
      policy: normalized,
      sourceLarkAppId: 'cli_other',
      effective: { model: 'gpt-5.6-sol', reasoningEffort: 'high' },
    })).toMatchObject({ ok: false, errorCode: 'UNAUTHORIZED_SOURCE' });
    expect(evaluateDispatchLaunchPolicy({
      policy: policy({ enabled: false }),
      sourceLarkAppId: 'cli_source',
      effective: { model: 'gpt-5.6-sol' },
    })).toMatchObject({ ok: false, errorCode: 'POLICY_DENIED' });
    expect(dispatchLaunchIdentityDigest(identity)).toMatch(/^sha256:[0-9a-f]{64}$/);
  });
});

describe('dispatch launch versioned codecs', () => {
  it('rejects unknown fields and canonical kickoff tampering', () => {
    expect(() => parseDispatchLaunchOperation({ ...operation(), unknown: true })).toThrow('Unrecognized key');
    const tampered = operation();
    tampered.kickoff.digest = `sha256:${'b'.repeat(64)}`;
    expect(() => parseDispatchLaunchOperation(tampered)).toThrow('canonicalization mismatch');
  });

  it('rejects the removed succeeded/proof operation state', () => {
    const base = operation();
    expect(() => parseDispatchLaunchOperation({
      ...base,
      state: 'succeeded',
      rootMessageId: 'root', targetSessionId: 's', kickoffTurnId: 't', workerGeneration: 1,
      proof: {
        inputCommitted: { sessionId: 's', kickoffTurnId: 't', workerGeneration: 1, observedAt: NOW },
        runtimeObserved: {
          sessionId: 's', kickoffTurnId: 't', workerGeneration: 1, observedAt: NOW,
          model: 'gpt-5.6-sol', reasoningEffort: 'high',
        },
      },
    })).toThrow();
  });

  it('round-trips a launch identity frozen on an hc target bot', () => {
    const hcOperation = { ...operation(), launchIdentity: { ...identity, backendType: 'hc' as const } };
    expect(parseDispatchLaunchOperation(hcOperation).launchIdentity.backendType).toBe('hc');
  });

  it('rejects requested/effective drift, unsupported identity, and invalid generations', () => {
    expect(() => parseDispatchLaunchOperation({
      ...operation(), effectiveOverride: { model: 'other', reasoningEffort: 'high' },
    })).toThrow('effective override does not satisfy requested override');
    expect(() => parseDispatchLaunchOperation({
      ...operation(), launchIdentity: { ...identity, cliId: 'traex' },
    })).toThrow('invalid target-default topic launch');
    expect(() => parseDispatchLaunchOperation({
      ...operation(), launchIdentity: { ...identity, codexRpcInput: true },
    })).toThrow('invalid target-default topic launch');
    expect(() => parseDispatchLaunchOperation({
      ...operation(), launchIdentity: { ...identity, backendType: 'riff' },
    })).toThrow('Invalid option: expected one of');
    expect(() => parseDispatchLaunchOperation({
      ...operation(), state: 'awaiting_proof', rootMessageId: 'r', targetSessionId: 's',
      kickoffTurnId: 't', workerGeneration: 0,
    })).toThrow('expected number to be >0');
    expect(() => parseDispatchLaunchOperation({
      ...operation(), state: 'awaiting_proof', rootMessageId: 'r', targetSessionId: 's',
      kickoffTurnId: 't', workerGeneration: Number.MAX_SAFE_INTEGER + 1,
    })).toThrow('expected number to be <=');
  });

  it('pins target-default invariants and cross-harness override eligibility', () => {
    const topicKickoff = canonicalizeDispatchLaunchKickoff({
      title: 'Task', brief: 'Do the work', sourceDisplay: 'Coordinator', targetLarkAppId: 'cli_target',
      topicStart: { rootMessageId: 'om_root', workingDir: '/work' },
    });
    const defaultsOperation = {
      ...operation(),
      owner: 'target' as const,
      kickoff: topicKickoff,
      requestedOverride: null,
      effectiveOverride: null,
      launchIdentity: { ...identity, cliId: 'claude-code' as const },
    };
    expect(parseDispatchLaunchOperation(defaultsOperation)).toMatchObject({
      requestedOverride: null, effectiveOverride: null,
      launchIdentity: { cliId: 'claude-code' },
    });

    // Claude Code and Antigravity are valid managed-override harnesses; codex-app/traex remain excluded.
    expect(parseDispatchLaunchOperation({
      ...operation(), launchIdentity: { ...identity, cliId: 'claude-code' },
    }).launchIdentity.cliId).toBe('claude-code');
    expect(parseDispatchLaunchOperation({
      ...operation(), launchIdentity: { ...identity, cliId: 'antigravity' },
    }).launchIdentity.cliId).toBe('antigravity');
    expect(() => parseDispatchLaunchOperation({
      ...operation(), launchIdentity: { ...identity, cliId: 'codex-app' },
    })).toThrow('invalid target-default topic launch');
    // Null override on a non-directory kickoff is rejected by the cross-field refine.
    expect(() => parseDispatchLaunchOperation({
      ...operation(), requestedOverride: null, effectiveOverride: null,
    })).toThrow('invalid target-default topic launch');
    // Null override WITH new-topic workingDir (no topicStart) is legal and tamper-checked.
    const repoKickoff = canonicalizeDispatchLaunchKickoff({
      title: 'Task', brief: 'Do the work', sourceDisplay: 'Coordinator', targetLarkAppId: 'cli_target',
      workingDir: '/work/custom-repo',
    });
    expect(parseDispatchLaunchOperation({
      ...operation(),
      owner: 'target' as const,
      kickoff: repoKickoff,
      requestedOverride: null,
      effectiveOverride: null,
      launchIdentity: { ...identity, cliId: 'antigravity' },
    }).kickoff.payload.workingDir).toBe('/work/custom-repo');
    // topicStart and workingDir are mutually exclusive.
    expect(() => canonicalizeDispatchLaunchKickoff({
      title: 'Task', brief: 'Do the work', sourceDisplay: 'Coordinator', targetLarkAppId: 'cli_target',
      topicStart: { rootMessageId: 'om_root', workingDir: '/work' },
      workingDir: '/other',
    })).toThrow('mutually exclusive');

    const prepareRequest = {
      schemaVersion: 1,
      protocol: 'v1' as const,
      dispatchId: `dl_${'a'.repeat(32)}`,
      source: { larkAppId: 'cli_source', sessionId: 'source-session', turnId: 'source-turn' },
      targetLarkAppId: 'cli_target',
      chatId: 'oc_chat',
      kickoff: topicKickoff,
      requestedOverride: null,
      expiresAt: LATER,
    };
    expect(parseDispatchLaunchPrepareRequest(prepareRequest)).toMatchObject({ requestedOverride: null });
    expect(parseDispatchLaunchPrepareRequest({ ...prepareRequest, kickoff: repoKickoff }))
      .toMatchObject({ requestedOverride: null, kickoff: { payload: { workingDir: '/work/custom-repo' } } });
    expect(() => parseDispatchLaunchPrepareRequest({
      ...prepareRequest,
      kickoff: { ...repoKickoff, payload: { ...repoKickoff.payload, workingDir: '/etc' } },
    })).toThrow('kickoff canonicalization mismatch');
    expect(() => parseDispatchLaunchPrepareRequest({
      ...prepareRequest,
      source: { ...prepareRequest.source, callerUnionId: 'on_delegated' },
    })).toThrow('target defaults require a topic start without delegated caller identity');
  });

  it('enforces state-specific required and forbidden fields', () => {
    const prepared = operation();
    const common = {
      schemaVersion: prepared.schemaVersion, dispatchId: prepared.dispatchId, owner: prepared.owner,
      sourceLarkAppId: prepared.sourceLarkAppId, sourceSessionId: prepared.sourceSessionId,
      sourceTurnId: prepared.sourceTurnId, targetLarkAppId: prepared.targetLarkAppId, chatId: prepared.chatId,
      kickoff: prepared.kickoff, requestedOverride: prepared.requestedOverride,
      createdAt: prepared.createdAt, updatedAt: prepared.updatedAt, expiresAt: prepared.expiresAt,
    };
    expect(parseDispatchLaunchOperation({ ...common, state: 'created' }).state).toBe('created');
    expect(() => parseDispatchLaunchOperation({
      ...common, state: 'created', effectiveOverride: prepared.effectiveOverride,
    })).toThrow('Unrecognized key');
    expect(() => parseDispatchLaunchOperation({ ...common, state: 'prepared' }))
      .toThrow('expected object, received undefined');
    expect(() => parseDispatchLaunchOperation({
      ...prepared, state: 'prepared', rootMessageId: 'root',
    })).toThrow('Unrecognized key');
    expect(() => parseDispatchLaunchOperation({ ...common, state: 'cancelled', errorCode: 'BAD_REQUEST' }))
      .toThrow('expected \"CANCELLED\"');
    expect(parseDispatchLaunchOperation({ ...common, state: 'cancelled', errorCode: 'CANCELLED' }).state)
      .toBe('cancelled');
    expect(() => parseDispatchLaunchOperation({
      ...common, state: 'delivery_unknown', errorCode: 'INTERNAL_ERROR',
    })).toThrow('expected \"DELIVERY_UNKNOWN\"');
    expect(() => parseDispatchLaunchOperation({ ...common, state: 'failed', errorCode: 'CANCELLED' }))
      .toThrow('contradictory terminal error code');
    expect(() => parseDispatchLaunchOperation({
      ...common, state: 'failed', errorCode: 'INTERNAL_ERROR', effectiveOverride: prepared.effectiveOverride,
    })).toThrow('present or absent together');
    expect(() => parseDispatchLaunchOperation({
      ...common, state: 'failed', errorCode: 'INTERNAL_ERROR', targetSessionId: 'session',
    })).toThrow('rootMessageId is required');
  });

  it('uses cross-app union identity and rejects app-scoped caller open ids', () => {
    const base = operation();
    const request = {
      schemaVersion: 1, protocol: 'v1', dispatchId: base.dispatchId,
      source: { larkAppId: 'cli_source', sessionId: 's', turnId: 't', callerUnionId: 'on_user' },
      targetLarkAppId: 'cli_target', chatId: 'oc_chat', kickoff: base.kickoff,
      requestedOverride: base.requestedOverride, expiresAt: LATER,
    };
    expect(parseDispatchLaunchPrepareRequest(request).source.callerUnionId).toBe('on_user');
    expect(() => parseDispatchLaunchPrepareRequest({
      ...request, source: { larkAppId: 'cli_source', sessionId: 's', turnId: 't', callerOpenId: 'ou_user' },
    })).toThrow('Unrecognized key');
  });

  it('rejects prepare payload tampering and target identity mismatch', () => {
    const base = operation();
    const request = {
      schemaVersion: 1, protocol: 'v1', dispatchId: base.dispatchId,
      source: { larkAppId: 'cli_source', sessionId: 's', turnId: 't' },
      targetLarkAppId: 'cli_target', chatId: 'oc_chat', kickoff: base.kickoff,
      requestedOverride: base.requestedOverride, expiresAt: LATER,
    };
    expect(() => parseDispatchLaunchPrepareRequest({
      ...request,
      kickoff: {
        ...request.kickoff,
        payload: { ...request.kickoff.payload, brief: 'EVIL INJECTED BRIEF' },
      },
    })).toThrow('kickoff canonicalization mismatch');
    expect(() => parseDispatchLaunchPrepareRequest({
      ...request,
      targetLarkAppId: 'cli_other',
    })).toThrow('target identity mismatch');
  });

  it('binds the topicStart root and directory to the kickoff digest', () => {
    const topicStart = { rootMessageId: 'om_topic_root_0123456789', workingDir: '/workspace/project b' };
    const kickoff = canonicalizeDispatchLaunchKickoff({
      title: '话题任务', brief: 'Do the work', sourceDisplay: 'Source', targetLarkAppId: 'cli_target',
      topicStart,
    });
    const request = {
      schemaVersion: 1, protocol: 'v1', dispatchId: `dl_${'a'.repeat(32)}`,
      source: { larkAppId: 'cli_source', sessionId: 's', turnId: 't' },
      targetLarkAppId: 'cli_target', chatId: 'oc_chat', kickoff,
      requestedOverride: { model: 'gpt-5.6-sol' }, expiresAt: LATER,
    };
    const parsed = parseDispatchLaunchPrepareRequest(request);
    expect(parsed.kickoff.payload.topicStart).toEqual(topicStart);

    const tamperedParse = (patch: Partial<typeof topicStart>) => () => parseDispatchLaunchPrepareRequest({
      ...request,
      kickoff: {
        ...kickoff,
        payload: { ...kickoff.payload, topicStart: { ...topicStart, ...patch } },
      },
    });
    expect(tamperedParse({ workingDir: '/etc' })).toThrow('kickoff canonicalization mismatch');
    expect(tamperedParse({ rootMessageId: 'om_other_root' })).toThrow('kickoff canonicalization mismatch');

    expect(() => canonicalizeDispatchLaunchKickoff({
      title: 't', brief: 'b', sourceDisplay: 's', targetLarkAppId: 'cli_target',
      topicStart: { rootMessageId: 'not-an-om-id', workingDir: '/workspace/x' },
    })).toThrow();
  });

  it('validates prepare target binding, admission settlement and fork provenance', () => {
    const base = operation();
    expect(parseDispatchLaunchPrepareRequest({
      schemaVersion: 1,
      protocol: 'v1',
      dispatchId: base.dispatchId,
      source: { larkAppId: 'cli_source', sessionId: 's', turnId: 't' },
      targetLarkAppId: 'cli_target',
      chatId: 'oc_chat',
      kickoff: base.kickoff,
      requestedOverride: base.requestedOverride,
      expiresAt: LATER,
    }).targetLarkAppId).toBe('cli_target');

    expect(() => parseDispatchLaunchAdmissionReceipt({
      schemaVersion: DISPATCH_LAUNCH_ADMISSION_SCHEMA_VERSION,
      dispatchId: base.dispatchId,
      state: 'committed',
      sourceLarkAppId: 'cli_source', sourceSessionId: 's', sourceTurnId: 't',
      chatId: 'oc_chat', targetLarkAppId: 'cli_target', policyDigest: SHA,
      talkAuthorizationReceiptId: 'talk', quotaReceiptId: 'quota', workingDir: '/repo',
      capacityReservationId: 'slot', createdAt: NOW,
    })).toThrow('committedAt is required');
    expect(() => parseDispatchLaunchAdmissionReceipt({
      schemaVersion: DISPATCH_LAUNCH_ADMISSION_SCHEMA_VERSION,
      dispatchId: base.dispatchId,
      state: 'authorized',
      sourceLarkAppId: 'cli_source', sourceSessionId: 's', sourceTurnId: 't',
      chatId: 'oc_chat', targetLarkAppId: 'cli_target', policyDigest: SHA,
      talkAuthorizationReceiptId: 'talk', quotaReceiptId: 'quota', workingDir: '/repo',
      capacityReservationId: 'slot', createdAt: NOW, committedAt: LATER,
    })).toThrow('authorized receipt must be unsettled');
  });
});

describe('direct orchestration wire compatibility', () => {
  it('keeps both legacy schemas strict and requires a reserved root before direct start', () => {
    const base = operation();
    const req = {
      schemaVersion: 1, protocol: 'v1', directProtocol: 'v1', dispatchId: base.dispatchId,
      source: { larkAppId: base.sourceLarkAppId, sessionId: base.sourceSessionId, turnId: base.sourceTurnId },
      targetLarkAppId: base.targetLarkAppId, chatId: base.chatId, kickoff: base.kickoff,
      requestedOverride: base.requestedOverride, expiresAt: base.expiresAt,
    };
    expect(DispatchLaunchPrepareRequestSchema.safeParse(req).success).toBe(false);
    expect(parseDispatchLaunchPrepareRequest(req)).toEqual(req);
    const reserved = { ...base, directProtocol: 'v1', state: 'root_reserved', rootMessageId: 'om_new' };
    expect(DispatchLaunchOperationSchema.safeParse(reserved).success).toBe(false);
    expect(parseDispatchLaunchOperation(reserved)).toEqual(reserved);
    expect(() => parseDispatchLaunchOperation({ ...reserved, state: 'starting', rootMessageId: undefined })).toThrow();
    expect(() => parseDispatchLaunchOperation({ ...reserved, state: 'starting', targetSessionId: 'child', kickoffTurnId: 'source-turn' })).toThrow();
  });
});
