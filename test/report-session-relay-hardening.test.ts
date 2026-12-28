import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

import {
  authorizeReportRelayFallbackPublication,
  authorizeReportSessionRelayRequest,
  buildRelayFallbackReportMarkdown,
  classifyUndeliveredReportRelay,
  deliverReportSessionRelay,
  describeReportRelayFallback,
  isReportRelayOriginalSessionUnavailable,
  prepareAutomaticDispatchReport,
  REPORT_SESSION_RELAY_MAX_BYTES,
  resolveReportRelayFallbackTarget,
  sameReportProvenance,
  verifyReportRelaySource,
  wantsReportRelayFallbackOnMissingTarget,
  type ReportProvenance,
  type ReportSessionRelayDecision,
  type ReportSessionRelaySessionView,
  type UndeliveredReportRelayReason,
} from '../src/core/report-session-relay.js';
import { createDispatchReportBinding } from '../src/core/dispatch-report-binding.js';
import { deliverWithDispatchTurnProtocol } from '../src/core/dispatch-turn-protocol.js';

const CAPABILITY = 'a'.repeat(64);
const BINDING_SECRET = 'hardening-binding-secret';

function makeRegistry(overrides: {
  dispatchRoot?: string;
  targetLarkAppId?: string;
  targetSessionId?: string;
  targetChatId?: string;
  targetScope?: 'thread' | 'chat';
  reply?: { rootMessageId: string; sourceTurnId: string; reporterLarkAppId: string };
} = {}) {
  const dispatchRoot = overrides.dispatchRoot ?? 'om_dispatch';
  return {
    [dispatchRoot]: {
      reportBinding: createDispatchReportBinding(BINDING_SECRET, {
        dispatchRoot,
        targetLarkAppId: overrides.targetLarkAppId ?? 'cli_orchestrator',
        targetSessionId: overrides.targetSessionId ?? 'session-orchestrator',
        ...(overrides.targetChatId ? { targetChatId: overrides.targetChatId } : {}),
        ...(overrides.targetScope ? { targetScope: overrides.targetScope } : {}),
        ...(overrides.reply ? { reply: overrides.reply } : {}),
        sourceName: '子任务汇报',
        issuedAt: '2026-10-01T00:00:00.000Z',
      }),
    },
  };
}

function makeSession(
  overrides: Partial<ReportSessionRelaySessionView> = {},
): ReportSessionRelaySessionView {
  return {
    sessionId: 'session-source',
    larkAppId: 'cli_source',
    chatId: 'oc_group_source',
    receiver: false,
    scope: 'thread',
    rootMessageId: 'om_dispatch',
    liveOrigin: { capability: CAPABILITY, turnId: 'turn-1', dispatchAttempt: 1 },
    ...overrides,
  };
}

function makeAuthorizedDecision(
  overrides: Partial<Extract<ReportSessionRelayDecision, { ok: true }>> = {},
): Extract<ReportSessionRelayDecision, { ok: true }> {
  return {
    ok: true,
    source: { sessionId: 'session-source', larkAppId: 'cli_source', chatId: 'oc_group_source' },
    target: { sessionId: 'session-orchestrator', larkAppId: 'cli_orchestrator' },
    targetChatId: 'oc_original',
    targetScope: 'chat',
    dispatchRoot: 'om_dispatch',
    sourceName: '子任务汇报',
    content: '执行完成',
    delivery: 'relay',
    projectUpdate: {},
    ...overrides,
  };
}

describe('report-session-relay fallback target cross-app, malformed-row, and bounds hardening', () => {
  it('never backfills missing or blank larkAppId on active fallback candidates', async () => {
    const decision = makeAuthorizedDecision();
    const triggerCalls: Array<{ path: string; body?: unknown }> = [];

    for (const badApp of [undefined, '', '   ', 123]) {
      triggerCalls.length = 0;
      const delivered = await deliverReportSessionRelay({
        decision,
        triggerMeta: { requestId: 'req-1', receivedAt: '2026-10-01T00:00:00.000Z' },
        fetchTarget: async (path, init) => {
          triggerCalls.push({ path, body: init.body ? JSON.parse(String(init.body)) : undefined });
          if (path === '/api/trigger') {
            return { ok: false, status: 404, json: async () => ({ errorCode: 'session_not_found' }) };
          }
          return {
            ok: true,
            status: 200,
            json: async () => ({
              sessions: [
                {
                  sessionId: 'session-orchestrator',
                  status: 'closed',
                  chatId: 'oc_original',
                  scope: 'chat',
                },
                {
                  sessionId: 'session-foreign-active',
                  ...(badApp !== undefined ? { larkAppId: badApp } : {}),
                  chatId: 'oc_original',
                  scope: 'chat',
                  status: 'idle',
                },
              ],
            }),
          };
        },
        postProjectUpdate: async () => ({ projectSynced: true }),
      });

      expect(delivered).toEqual({
        status: 409,
        body: {
          ok: false,
          error: 'fallback_target_unavailable',
          reportTarget: decision.target,
          projectSynced: false,
          originalChatId: 'oc_original',
          candidateCount: 0,
        },
      });
      expect(triggerCalls.map(call => call.path)).toEqual(['/api/trigger', '/api/sessions']);
    }
  });

  it('still allows historical closed original row without larkAppId to match original target', async () => {
    const decision = makeAuthorizedDecision({ targetChatId: undefined });
    const calls: string[] = [];
    let triggerCount = 0;

    const delivered = await deliverReportSessionRelay({
      decision,
      triggerMeta: { requestId: 'req-legacy', receivedAt: '2026-10-01T00:00:00.000Z' },
      fetchTarget: async (path) => {
        calls.push(path);
        if (path === '/api/sessions') {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              sessions: [
                { sessionId: 'session-orchestrator', chatId: 'oc_legacy', scope: 'chat', status: 'closed' },
                { sessionId: 'session-successor', larkAppId: 'cli_orchestrator', chatId: 'oc_legacy', scope: 'chat', status: 'idle' },
              ],
            }),
          };
        }
        triggerCount += 1;
        return triggerCount === 1
          ? { ok: false, status: 404, json: async () => ({ errorCode: 'session_not_found' }) }
          : { ok: true, status: 202, json: async () => ({ ok: true }) };
      },
      postProjectUpdate: async () => ({ projectSynced: true }),
    });

    expect(calls).toEqual(['/api/trigger', '/api/sessions', '/api/trigger']);
    expect(delivered.status).toBe(202);
    expect(delivered.body.reportTarget).toEqual({ sessionId: 'session-successor', larkAppId: 'cli_orchestrator' });
  });

  it('rejects empty/whitespace sessionId, larkAppId, or status on candidate rows', () => {
    const originalTarget = {
      sessionId: 'session-orchestrator',
      larkAppId: 'cli_orchestrator',
      chatId: 'oc_original',
      scope: 'chat' as const,
    };
    const originalSession = { ...originalTarget, status: 'closed' };

    for (const malformed of [
      { sessionId: '', larkAppId: 'cli_orchestrator', chatId: 'oc_original', scope: 'chat' as const, status: 'idle' },
      { sessionId: '   ', larkAppId: 'cli_orchestrator', chatId: 'oc_original', scope: 'chat' as const, status: 'idle' },
      { sessionId: 'session-next', larkAppId: '', chatId: 'oc_original', scope: 'chat' as const, status: 'idle' },
      { sessionId: 'session-next', larkAppId: '   ', chatId: 'oc_original', scope: 'chat' as const, status: 'idle' },
      { sessionId: 'session-next', larkAppId: 'cli_orchestrator', chatId: 'oc_original', scope: 'chat' as const, status: '' },
      { sessionId: 'session-next', larkAppId: 'cli_orchestrator', chatId: 'oc_original', scope: 'chat' as const, status: '   ' },
      { sessionId: 'session-next', larkAppId: 'cli_orchestrator', chatId: 'oc_original', scope: 'chat' as const, status: ' closed ' },
      { sessionId: 'session-next', larkAppId: 'cli_orchestrator', chatId: 'oc_original', scope: 'chat' as const, status: ' dormant ' },
    ]) {
      expect(resolveReportRelayFallbackTarget({
        originalTarget,
        originalSession,
        sessions: [originalSession, malformed],
      })).toEqual({
        ok: false,
        error: 'fallback_target_unavailable',
        originalChatId: 'oc_original',
        candidateCount: 0,
      });
    }
  });

  it('rejects cross-app originalSession and detects multi-row active/thread conflicts', async () => {
    const originalTarget = {
      sessionId: 'session-orchestrator',
      larkAppId: 'cli_orchestrator',
      chatId: 'oc_original',
      scope: 'chat' as const,
    };
    const successor = {
      sessionId: 'session-next',
      larkAppId: 'cli_orchestrator',
      chatId: 'oc_original',
      scope: 'chat' as const,
      status: 'idle',
    };

    expect(resolveReportRelayFallbackTarget({
      originalTarget,
      originalSession: { ...originalTarget, larkAppId: 'cli_other_app', status: 'closed' },
      sessions: [successor],
    })).toEqual({ ok: false, error: 'fallback_not_applicable' });

    // Historical closed row cannot mask an active duplicate row for the same (larkAppId, sessionId).
    expect(resolveReportRelayFallbackTarget({
      originalTarget,
      originalSession: { ...originalTarget, status: 'closed' },
      sessions: [
        { ...originalTarget, status: 'closed' },
        { ...originalTarget, status: 'working' },
        successor,
      ],
    })).toEqual({ ok: false, error: 'original_session_not_closed' });

    // A thread row for the same (larkAppId, sessionId) triggers scope rejection even if a closed chat row appears first.
    expect(resolveReportRelayFallbackTarget({
      originalTarget: { sessionId: 'session-orchestrator', larkAppId: 'cli_orchestrator', chatId: 'oc_original' },
      originalSession: { sessionId: 'session-orchestrator', larkAppId: 'cli_orchestrator', chatId: 'oc_original', scope: 'chat', status: 'closed' },
      sessions: [
        { sessionId: 'session-orchestrator', larkAppId: 'cli_orchestrator', chatId: 'oc_original', scope: 'chat', status: 'closed' },
        { sessionId: 'session-orchestrator', larkAppId: 'cli_orchestrator', chatId: 'oc_original', scope: 'thread', status: 'closed' },
        successor,
      ],
    })).toEqual({ ok: false, error: 'fallback_scope_unsupported', originalChatId: 'oc_original' });

    // Conflicting chatIds on legacy binding without signed targetChatId fails closed as unproven.
    expect(resolveReportRelayFallbackTarget({
      originalTarget: { sessionId: 'session-orchestrator', larkAppId: 'cli_orchestrator' },
      sessions: [
        { sessionId: 'session-orchestrator', larkAppId: 'cli_orchestrator', chatId: 'oc_chat_a', scope: 'chat', status: 'closed' },
        { sessionId: 'session-orchestrator', larkAppId: 'cli_orchestrator', chatId: 'oc_chat_b', scope: 'chat', status: 'closed' },
        { ...successor, chatId: 'oc_chat_a' },
      ],
    })).toEqual({ ok: false, error: 'original_chat_unproven' });

    // deliverReportSessionRelay also picks the strictest matching original row and ignores cross-app sessionId collisions.
    const decision = makeAuthorizedDecision({ targetChatId: undefined });
    const calls: string[] = [];
    const delivered = await deliverReportSessionRelay({
      decision,
      triggerMeta: { requestId: 'req-dup', receivedAt: '2026-10-01T00:00:00.000Z' },
      fetchTarget: async (path) => {
        calls.push(path);
        if (path === '/api/trigger') {
          return { ok: false, status: 404, json: async () => ({ errorCode: 'session_not_found' }) };
        }
        return {
          ok: true,
          status: 200,
          json: async () => ({
            sessions: [
              // Cross-app collision row with same sessionId must NOT hijack original lookup
              { sessionId: 'session-orchestrator', larkAppId: 'cli_other_app', chatId: 'oc_hijack', scope: 'chat', status: 'closed' },
              { sessionId: 'session-orchestrator', larkAppId: 'cli_orchestrator', chatId: 'oc_original', scope: 'chat', status: 'closed' },
              { sessionId: 'session-orchestrator', larkAppId: 'cli_orchestrator', chatId: 'oc_original', scope: 'chat', status: 'working' },
              successor,
            ],
          }),
        };
      },
      postProjectUpdate: async () => ({ projectSynced: true }),
    });

    expect(calls).toEqual(['/api/trigger', '/api/sessions']);
    expect(delivered).toEqual({
      status: 409,
      body: {
        ok: false,
        error: 'original_session_not_closed',
        reportTarget: decision.target,
        projectSynced: false,
      },
    });
  });

  it('fails closed with 502 fallback_state_unavailable when /api/sessions exceeds the max session bound', async () => {
    const decision = makeAuthorizedDecision();
    const oversized = Array.from({ length: 10_001 }, (_, idx) => ({
      sessionId: `session-${idx}`,
      larkAppId: 'cli_other',
      chatId: 'oc_other',
      scope: 'chat',
      status: 'idle',
    }));

    const delivered = await deliverReportSessionRelay({
      decision,
      triggerMeta: { requestId: 'req-max', receivedAt: '2026-10-01T00:00:00.000Z' },
      fetchTarget: async (path) => {
        if (path === '/api/trigger') {
          return { ok: false, status: 404, json: async () => ({ errorCode: 'session_not_found' }) };
        }
        return { ok: true, status: 200, json: async () => ({ sessions: oversized }) };
      },
      postProjectUpdate: async () => ({ projectSynced: true }),
    });

    expect(delivered).toEqual({
      status: 502,
      body: {
        ok: false,
        error: 'fallback_state_unavailable',
        reportTarget: decision.target,
        projectSynced: false,
      },
    });
  });
});

describe('report-session-relay receiver isolation and prototype-chain hardening', () => {
  it('unconditionally blocks receiver sessions even when trustedHost is true across all entrypoints', () => {
    const registry = makeRegistry();
    const receiverSession = makeSession({ receiver: true });
    const baseRaw = {
      sessionId: 'session-source',
      dispatchRoot: 'om_dispatch',
      content: '试图注入',
      originCapability: CAPABILITY,
    };

    expect(verifyReportRelaySource({
      raw: baseRaw,
      trustedHost: true,
      session: receiverSession,
      selfLarkAppId: 'cli_source',
      registry,
      bindingSecret: BINDING_SECRET,
    })).toEqual({ ok: false, status: 403, error: 'managed_action_required' });

    for (const delivery of ['relay', 'publish', 'publish-and-relay'] as const) {
      expect(authorizeReportSessionRelayRequest({
        raw: { ...baseRaw, delivery },
        trustedHost: true,
        session: receiverSession,
        selfLarkAppId: 'cli_source',
        registry,
        bindingSecret: BINDING_SECRET,
      })).toEqual({ ok: false, status: 403, error: 'managed_action_required' });
    }

    expect(authorizeReportRelayFallbackPublication({
      raw: { ...baseRaw, relayFallback: 'publish' },
      trustedHost: true,
      session: receiverSession,
      selfLarkAppId: 'cli_source',
      registry,
      bindingSecret: BINDING_SECRET,
    })).toEqual({ ok: false, status: 403, error: 'managed_action_required' });
  });

  it('blocks prototype-chain keys in replyTargets, dispatchInputReceipts, and registry', async () => {
    const registry = makeRegistry();

    // Chat scope with liveTurnId = 'toString' must not match Object.prototype.toString
    expect(authorizeReportSessionRelayRequest({
      raw: {
        sessionId: 'session-source',
        dispatchRoot: 'om_dispatch',
        content: 'report',
        originCapability: CAPABILITY,
      },
      trustedHost: false,
      session: makeSession({
        scope: 'chat',
        rootMessageId: 'oc_group_source',
        liveOrigin: { capability: CAPABILITY, turnId: 'toString', dispatchAttempt: 1 },
        replyTargets: {},
      }),
      selfLarkAppId: 'cli_source',
      registry,
      bindingSecret: BINDING_SECRET,
    })).toEqual({ ok: false, status: 403, error: 'turn_provenance_stale' });

    // Inherited replyTarget on prototype chain must be ignored
    const inheritedReplyTargets = Object.create({
      'turn-1': { rootMessageId: 'om_dispatch', turnId: 'turn-1' },
    }) as Record<string, { rootMessageId?: string; turnId?: string }>;
    expect(authorizeReportSessionRelayRequest({
      raw: {
        sessionId: 'session-source',
        dispatchRoot: 'om_dispatch',
        content: 'report',
        originCapability: CAPABILITY,
      },
      trustedHost: false,
      session: makeSession({
        scope: 'chat',
        rootMessageId: 'oc_group_source',
        replyTargets: inheritedReplyTargets,
      }),
      selfLarkAppId: 'cli_source',
      registry,
      bindingSecret: BINDING_SECRET,
    })).toEqual({ ok: false, status: 403, error: 'turn_provenance_stale' });

    // Inherited registry entry on prototype chain must be ignored
    const inheritedRegistry = Object.create(registry) as Record<string, unknown>;
    expect(authorizeReportSessionRelayRequest({
      raw: {
        sessionId: 'session-source',
        dispatchRoot: 'om_dispatch',
        content: 'report',
        originCapability: CAPABILITY,
      },
      trustedHost: false,
      session: makeSession(),
      selfLarkAppId: 'cli_source',
      registry: inheritedRegistry,
      bindingSecret: BINDING_SECRET,
    })).toEqual({ ok: false, status: 404, error: 'dispatch_target_unavailable' });

    expect(prepareAutomaticDispatchReport({
      registry: inheritedRegistry,
      bindingSecret: BINDING_SECRET,
      dispatchRoot: 'om_dispatch',
      sourceSessionId: 'session-source',
      sourceLarkAppId: 'cli_source',
      content: 'auto report',
    })).toBeUndefined();

    expect(prepareAutomaticDispatchReport({
      registry,
      bindingSecret: BINDING_SECRET,
      dispatchRoot: 'toString',
      sourceSessionId: 'session-source',
      sourceLarkAppId: 'cli_source',
      content: 'auto report',
    })).toBeUndefined();

    // Inherited dispatchInputReceipts entry must be rejected on kickoff path (while own-property control passes)
    const tempDir = mkdtempSync(join(tmpdir(), 'botmux-rep-rel-'));
    try {
      await deliverWithDispatchTurnProtocol({
        dataDir: tempDir,
        secret: BINDING_SECRET,
        sourceAppId: 'cli_orchestrator',
        chatId: 'oc_group_source',
        rootId: 'om_dispatch',
        targetAppIds: ['cli_source'],
        protocol: {
          dispatchRoot: 'om_dispatch',
          resultDelivery: 'relay',
          sameTopicSendEnabled: false,
        },
        send: async () => 'om_kickoff_1',
      });
      const validReceipt = {
        rootMessageId: 'om_dispatch',
        workerGeneration: 1,
        committedAt: '2026-10-01T00:00:00.000Z',
        dispatchAttempt: 1,
      };
      const inheritedReceipts = Object.create({ om_kickoff_1: validReceipt });
      expect(authorizeReportSessionRelayRequest({
        raw: {
          sessionId: 'session-source',
          dispatchRoot: 'om_dispatch',
          dispatchKickoffId: 'om_kickoff_1',
          content: 'report',
          originCapability: CAPABILITY,
        },
        trustedHost: false,
        session: makeSession({
          liveOrigin: { capability: CAPABILITY, turnId: 'turn-other', dispatchAttempt: 1 },
          dispatchInputReceipts: inheritedReceipts,
        }),
        selfLarkAppId: 'cli_source',
        registry,
        bindingSecret: BINDING_SECRET,
        dataDir: tempDir,
      })).toEqual({ ok: false, status: 403, error: 'turn_provenance_stale' });

      // Own-property control passes with exact same bound kickoff
      expect(authorizeReportSessionRelayRequest({
        raw: {
          sessionId: 'session-source',
          dispatchRoot: 'om_dispatch',
          dispatchKickoffId: 'om_kickoff_1',
          content: 'report',
          originCapability: CAPABILITY,
        },
        trustedHost: false,
        session: makeSession({
          liveOrigin: { capability: CAPABILITY, turnId: 'turn-other', dispatchAttempt: 1 },
          dispatchInputReceipts: { om_kickoff_1: validReceipt },
        }),
        selfLarkAppId: 'cli_source',
        registry,
        bindingSecret: BINDING_SECRET,
        dataDir: tempDir,
      }).ok).toBe(true);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('ignores a reportBinding inherited from an own registry entry prototype', () => {
    const validRegistry = makeRegistry();
    const inheritedBindingEntry = Object.create({
      reportBinding: validRegistry.om_dispatch.reportBinding,
    }) as Record<string, unknown>;
    const registry = { om_dispatch: inheritedBindingEntry };
    expect(Object.hasOwn(inheritedBindingEntry, 'reportBinding')).toBe(false);

    expect(authorizeReportSessionRelayRequest({
      raw: {
        sessionId: 'session-source',
        dispatchRoot: 'om_dispatch',
        content: 'report',
        originCapability: CAPABILITY,
      },
      trustedHost: false,
      session: makeSession(),
      selfLarkAppId: 'cli_source',
      registry,
      bindingSecret: BINDING_SECRET,
    })).toEqual({ ok: false, status: 403, error: 'dispatch_binding_unproven' });

    expect(prepareAutomaticDispatchReport({
      registry,
      bindingSecret: BINDING_SECRET,
      dispatchRoot: 'om_dispatch',
      sourceSessionId: 'session-source',
      sourceLarkAppId: 'cli_source',
      content: 'report',
    })).toBeUndefined();

    const missingBindingDecision = authorizeReportSessionRelayRequest({
      raw: {
        sessionId: 'session-source',
        dispatchRoot: 'om_dispatch',
        content: 'report',
        originCapability: CAPABILITY,
        relayFallback: 'publish',
        explicitDispatchRoot: true,
      },
      trustedHost: false,
      session: makeSession(),
      selfLarkAppId: 'cli_source',
      registry: { om_dispatch: {} },
      bindingSecret: BINDING_SECRET,
    });
    expect(missingBindingDecision).toEqual({ ok: false, status: 403, error: 'dispatch_binding_unproven' });
    expect(!missingBindingDecision.ok
      && missingBindingDecision.error === 'dispatch_target_unavailable'
      && wantsReportRelayFallbackOnMissingTarget({
        relayFallback: 'publish',
        explicitDispatchRoot: true,
      }, { dispatchKickoffBound: false })).toBe(false);

    expect(authorizeReportSessionRelayRequest({
      raw: {
        sessionId: 'session-source',
        dispatchRoot: 'om_dispatch',
        content: 'report',
        originCapability: CAPABILITY,
      },
      trustedHost: false,
      session: makeSession(),
      selfLarkAppId: 'cli_source',
      registry: validRegistry,
      bindingSecret: BINDING_SECRET,
    }).ok).toBe(true);

    expect(prepareAutomaticDispatchReport({
      registry: validRegistry,
      bindingSecret: BINDING_SECRET,
      dispatchRoot: 'om_dispatch',
      sourceSessionId: 'session-source',
      sourceLarkAppId: 'cli_source',
      content: 'report',
    })).toMatchObject({ ok: true });
  });

  it('guards own properties in classification, fallback markdown, and descriptor helpers', () => {
    const inheritedErrorBody = Object.create({ error: 'orchestrator_daemon_offline', errorCode: 'session_not_found' }) as Record<string, unknown>;
    expect(classifyUndeliveredReportRelay({ status: 503, body: inheritedErrorBody })).toBeUndefined();
    expect(isReportRelayOriginalSessionUnavailable({ status: 404, body: inheritedErrorBody })).toBe(false);

    const inheritedFallbackReq = Object.create({ relayFallback: 'publish', explicitDispatchRoot: true });
    expect(wantsReportRelayFallbackOnMissingTarget(inheritedFallbackReq, { dispatchKickoffBound: false })).toBe(false);

    const badMarkdown = buildRelayFallbackReportMarkdown('toString' as UndeliveredReportRelayReason, '正文');
    expect(badMarkdown).not.toContain('native code');
    expect(badMarkdown).toContain('未送达主编排：未知原因');
    expect(badMarkdown.endsWith('\n\n正文')).toBe(true);

    const inheritedNotice = Object.create({ reason: 'orchestrator_offline', published: true });
    expect(describeReportRelayFallback(inheritedNotice)).toBe('回注失败，未能发布：发布失败');
  });
});

describe('report-session-relay self-relay loop prevention', () => {
  it('forbids self-targeted bindings for relay and publish-and-relay while allowing publish-only', () => {
    const selfRegistry = makeRegistry({
      targetLarkAppId: 'cli_source',
      targetSessionId: 'session-source',
    });

    for (const delivery of ['relay', 'publish-and-relay'] as const) {
      expect(authorizeReportSessionRelayRequest({
        raw: {
          sessionId: 'session-source',
          dispatchRoot: 'om_dispatch',
          content: 'self ping',
          originCapability: CAPABILITY,
          delivery,
        },
        trustedHost: false,
        session: makeSession(),
        selfLarkAppId: 'cli_source',
        registry: selfRegistry,
        bindingSecret: BINDING_SECRET,
      })).toEqual({ ok: false, status: 409, error: 'report_self_relay_forbidden' });
    }

    // publish-only does not emit /api/trigger to target, so it stays allowed
    expect(authorizeReportSessionRelayRequest({
      raw: {
        sessionId: 'session-source',
        dispatchRoot: 'om_dispatch',
        content: 'visible publish only',
        originCapability: CAPABILITY,
        delivery: 'publish',
      },
      trustedHost: false,
      session: makeSession(),
      selfLarkAppId: 'cli_source',
      registry: selfRegistry,
      bindingSecret: BINDING_SECRET,
    })).toMatchObject({ ok: true, delivery: 'publish' });
  });

  it('excludes source session from fallback candidates and blocks direct self-trigger in deliverReportSessionRelay', async () => {
    // 1) Direct self-relay decision never issues any network write
    const selfDecision = makeAuthorizedDecision({
      source: { sessionId: 'session-same', larkAppId: 'cli_same', chatId: 'oc_original' },
      target: { sessionId: 'session-same', larkAppId: 'cli_same' },
    });
    const fetchCalls: string[] = [];
    let projectUpdateCalls = 0;
    const directBlocked = await deliverReportSessionRelay({
      decision: selfDecision,
      triggerMeta: { requestId: 'req-self', receivedAt: '2026-10-01T00:00:00.000Z' },
      fetchTarget: async (path) => {
        fetchCalls.push(path);
        return { ok: true, status: 200, json: async () => ({ ok: true }) };
      },
      postProjectUpdate: async () => {
        projectUpdateCalls += 1;
        return { projectSynced: true };
      },
    });
    expect(directBlocked).toEqual({
      status: 409,
      body: {
        ok: false,
        error: 'report_self_relay_forbidden',
        reportTarget: selfDecision.target,
        projectSynced: false,
      },
    });
    expect(fetchCalls).toEqual([]);
    expect(projectUpdateCalls).toBe(0);

    // 2) Fallback path excludes reporting source when it is the lone surviving chat session in the same app/chat
    const fallbackDecision = makeAuthorizedDecision({
      source: { sessionId: 'session-source', larkAppId: 'cli_shared', chatId: 'oc_original' },
      target: { sessionId: 'session-orchestrator-closed', larkAppId: 'cli_shared' },
      targetChatId: 'oc_original',
      targetScope: 'chat',
    });
    const fallbackCalls: string[] = [];
    const fallbackBlocked = await deliverReportSessionRelay({
      decision: fallbackDecision,
      triggerMeta: { requestId: 'req-fb-self', receivedAt: '2026-10-01T00:00:00.000Z' },
      fetchTarget: async (path) => {
        fallbackCalls.push(path);
        if (path === '/api/trigger') {
          return { ok: false, status: 404, json: async () => ({ errorCode: 'session_not_found' }) };
        }
        return {
          ok: true,
          status: 200,
          json: async () => ({
            sessions: [
              { sessionId: 'session-orchestrator-closed', larkAppId: 'cli_shared', chatId: 'oc_original', scope: 'chat', status: 'closed' },
              { sessionId: 'session-source', larkAppId: 'cli_shared', chatId: 'oc_original', scope: 'chat', status: 'idle' },
            ],
          }),
        };
      },
      postProjectUpdate: async () => ({ projectSynced: true }),
    });
    expect(fallbackCalls).toEqual(['/api/trigger', '/api/sessions']);
    expect(fallbackBlocked).toEqual({
      status: 409,
      body: {
        ok: false,
        error: 'fallback_target_unavailable',
        reportTarget: fallbackDecision.target,
        projectSynced: false,
        originalChatId: 'oc_original',
        candidateCount: 0,
      },
    });

    // 3) resolveReportRelayFallbackTarget excludeTarget also prevents ambiguity when source shares the chat with a real successor
    expect(resolveReportRelayFallbackTarget({
      originalTarget: { sessionId: 'session-old', larkAppId: 'cli_shared', chatId: 'oc_original', scope: 'chat' },
      originalSession: { sessionId: 'session-old', larkAppId: 'cli_shared', chatId: 'oc_original', scope: 'chat', status: 'closed' },
      excludeTarget: { sessionId: 'session-source', larkAppId: 'cli_shared' },
      sessions: [
        { sessionId: 'session-old', larkAppId: 'cli_shared', chatId: 'oc_original', scope: 'chat', status: 'closed' },
        { sessionId: 'session-source', larkAppId: 'cli_shared', chatId: 'oc_original', scope: 'chat', status: 'working' },
        { sessionId: 'session-successor', larkAppId: 'cli_shared', chatId: 'oc_original', scope: 'chat', status: 'idle' },
      ],
    })).toEqual({
      ok: true,
      target: { sessionId: 'session-successor', larkAppId: 'cli_shared' },
      reason: 'original_session_closed',
      originalChatId: 'oc_original',
    });
  });
});

describe('report-session-relay monotonic delivery reliability', () => {
  it('safely handles null/non-object JSON payloads on direct reply without throwing or spreading array indices', async () => {
    const replyRegistry = makeRegistry({
      targetChatId: 'oc_orch',
      targetScope: 'thread',
      reply: { rootMessageId: 'om_root', sourceTurnId: 'om_turn', reporterLarkAppId: 'cli_source' },
    });
    const decision = makeAuthorizedDecision({
      replyBinding: replyRegistry.om_dispatch.reportBinding,
    });

    for (const nonObject of [null, ['unexpected'], 'plain-string', 42]) {
      const delivered = await deliverReportSessionRelay({
        decision,
        triggerMeta: { requestId: 'req-direct', receivedAt: '2026-10-01T00:00:00.000Z' },
        fetchTarget: async () => ({
          ok: true,
          status: 200,
          json: async () => nonObject,
        }),
        postProjectUpdate: async () => ({ projectSynced: true }),
      });

      expect(delivered).toEqual({
        status: 200,
        body: {
          reportTarget: decision.target,
          projectSynced: true,
        },
      });
      expect(Object.hasOwn(delivered.body, '0')).toBe(false);
    }
  });

  it('downgrades postProjectUpdate exceptions monotonically across direct, primary, and fallback deliveries', async () => {
    const replyRegistry = makeRegistry({
      targetChatId: 'oc_orch',
      targetScope: 'thread',
      reply: { rootMessageId: 'om_root', sourceTurnId: 'om_turn', reporterLarkAppId: 'cli_source' },
    });

    // Direct reply path
    const directRes = await deliverReportSessionRelay({
      decision: makeAuthorizedDecision({ replyBinding: replyRegistry.om_dispatch.reportBinding }),
      triggerMeta: { requestId: 'req-d', receivedAt: '2026-10-01T00:00:00.000Z' },
      fetchTarget: async () => ({ ok: true, status: 200, json: async () => ({ ok: true, direct: true }) }),
      postProjectUpdate: async () => { throw new Error('project store down'); },
    });
    expect(directRes).toEqual({
      status: 200,
      body: {
        ok: true,
        direct: true,
        reportTarget: { sessionId: 'session-orchestrator', larkAppId: 'cli_orchestrator' },
        projectSynced: false,
        projectSyncError: 'project store down',
      },
    });

    // Primary /api/trigger path
    const primaryRes = await deliverReportSessionRelay({
      decision: makeAuthorizedDecision(),
      triggerMeta: { requestId: 'req-p', receivedAt: '2026-10-01T00:00:00.000Z' },
      fetchTarget: async () => ({ ok: true, status: 202, json: async () => ({ ok: true, triggerId: 'trg_1' }) }),
      postProjectUpdate: async () => { throw new Error('sync timeout'); },
    });
    expect(primaryRes).toEqual({
      status: 202,
      body: {
        ok: true,
        triggerId: 'trg_1',
        reportTarget: { sessionId: 'session-orchestrator', larkAppId: 'cli_orchestrator' },
        projectSynced: false,
        projectSyncError: 'sync timeout',
      },
    });

    // Fallback /api/trigger path
    let triggers = 0;
    const fallbackRes = await deliverReportSessionRelay({
      decision: makeAuthorizedDecision(),
      triggerMeta: { requestId: 'req-f', receivedAt: '2026-10-01T00:00:00.000Z' },
      fetchTarget: async (path) => {
        if (path === '/api/sessions') {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              sessions: [
                { sessionId: 'session-orchestrator', larkAppId: 'cli_orchestrator', chatId: 'oc_original', scope: 'chat', status: 'closed' },
                { sessionId: 'session-next', larkAppId: 'cli_orchestrator', chatId: 'oc_original', scope: 'chat', status: 'idle' },
              ],
            }),
          };
        }
        triggers += 1;
        return triggers === 1
          ? { ok: false, status: 404, json: async () => ({ errorCode: 'session_not_found' }) }
          : { ok: true, status: 202, json: async () => ({ ok: true, triggerId: 'trg_2' }) };
      },
      postProjectUpdate: async () => { throw 'non-error failure'; },
    });
    expect(fallbackRes).toEqual({
      status: 202,
      body: {
        ok: true,
        triggerId: 'trg_2',
        reportTarget: { sessionId: 'session-next', larkAppId: 'cli_orchestrator' },
        originalReportTarget: { sessionId: 'session-orchestrator', larkAppId: 'cli_orchestrator' },
        reportFallback: { reason: 'original_session_closed', originalChatId: 'oc_original' },
        projectSynced: false,
        projectSyncError: 'non-error failure',
      },
    });
  });

  it('still propagates beforeWrite errors to block TOCTOU writes', async () => {
    const staleErr = new Error('turn_provenance_stale');
    await expect(deliverReportSessionRelay({
      decision: makeAuthorizedDecision(),
      triggerMeta: { requestId: 'req-bw', receivedAt: '2026-10-01T00:00:00.000Z' },
      beforeWrite: () => { throw staleErr; },
      fetchTarget: async () => { throw new Error('must not be called'); },
      postProjectUpdate: async () => ({ projectSynced: true }),
    })).rejects.toBe(staleErr);
  });
});

describe('sameReportProvenance strictness', () => {
  it('rejects incomplete capabilities, empty sourceAppId/turnId, and rotated live capabilities', () => {
    // Missing/empty capability on plain live provenances
    expect(sameReportProvenance(
      { kind: 'live', turnId: 'turn-1', attempt: 1, capability: undefined },
      { kind: 'live', turnId: 'turn-1', attempt: 1, capability: undefined },
    )).toBe(false);
    expect(sameReportProvenance(
      { kind: 'live', turnId: 'turn-1', attempt: 1, capability: '' },
      { kind: 'live', turnId: 'turn-1', attempt: 1, capability: '' },
    )).toBe(false);

    // Blank turnId
    expect(sameReportProvenance(
      { kind: 'live', turnId: '   ', attempt: 1, capability: CAPABILITY },
      { kind: 'live', turnId: '   ', attempt: 1, capability: CAPABILITY },
    )).toBe(false);

    // Missing/empty sourceAppId or kickoffDeliveryId on kickoff provenances
    expect(sameReportProvenance(
      { kind: 'kickoff', turnId: 'om_1', attempt: 1, kickoffDeliveryId: 'dlv_1', sourceAppId: '' },
      { kind: 'kickoff', turnId: 'om_1', attempt: 1, kickoffDeliveryId: 'dlv_1', sourceAppId: '' },
    )).toBe(false);
    expect(sameReportProvenance(
      { kind: 'kickoff', turnId: 'om_1', attempt: 1, kickoffDeliveryId: 'dlv_1', sourceAppId: undefined as unknown as string },
      { kind: 'kickoff', turnId: 'om_1', attempt: 1, kickoffDeliveryId: 'dlv_1', sourceAppId: undefined as unknown as string },
    )).toBe(false);
    expect(sameReportProvenance(
      { kind: 'kickoff', turnId: 'om_1', attempt: 1, kickoffDeliveryId: '   ', sourceAppId: 'cli_orch' },
      { kind: 'kickoff', turnId: 'om_1', attempt: 1, kickoffDeliveryId: '   ', sourceAppId: 'cli_orch' },
    )).toBe(false);

    // Dual live provenances carrying kickoffDeliveryId MUST still match capability
    expect(sameReportProvenance(
      { kind: 'live', turnId: 'om_1', attempt: 1, capability: 'cap-old', kickoffDeliveryId: 'dlv_1', sourceAppId: 'cli_orch' },
      { kind: 'live', turnId: 'om_1', attempt: 1, capability: 'cap-new', kickoffDeliveryId: 'dlv_1', sourceAppId: 'cli_orch' },
    )).toBe(false);
    expect(sameReportProvenance(
      { kind: 'live', turnId: 'om_1', attempt: 1, capability: undefined, kickoffDeliveryId: 'dlv_1', sourceAppId: 'cli_orch' },
      { kind: 'live', turnId: 'om_1', attempt: 1, capability: undefined, kickoffDeliveryId: 'dlv_1', sourceAppId: 'cli_orch' },
    )).toBe(false);
  });

  it('preserves valid live <-> live, live <-> kickoff, and kickoff <-> kickoff provenance continuity', () => {
    const liveWithKickoff: ReportProvenance = {
      kind: 'live', turnId: 'om_1', attempt: 1, capability: CAPABILITY, kickoffDeliveryId: 'dlv_1', sourceAppId: 'cli_orch',
    };
    const persistedKickoff: ReportProvenance = {
      kind: 'kickoff', turnId: 'om_1', attempt: 1, kickoffDeliveryId: 'dlv_1', sourceAppId: 'cli_orch',
    };
    const plainLive: ReportProvenance = {
      kind: 'live', turnId: 'turn-1', attempt: 2, capability: CAPABILITY,
    };

    expect(sameReportProvenance(liveWithKickoff, { ...liveWithKickoff })).toBe(true);
    expect(sameReportProvenance(liveWithKickoff, persistedKickoff)).toBe(true);
    expect(sameReportProvenance(persistedKickoff, liveWithKickoff)).toBe(true);
    expect(sameReportProvenance(persistedKickoff, { ...persistedKickoff })).toBe(true);
    expect(sameReportProvenance(plainLive, { ...plainLive })).toBe(true);
  });
});

describe('report-session-relay payload size cap, field normalization, and retry reliability', () => {
  it('enforces the byte cap on the HTTP report source while keeping internal automatic reports', () => {
    const registry = makeRegistry();
    const exactContent = 'x'.repeat(REPORT_SESSION_RELAY_MAX_BYTES);
    const overContent = `${exactContent}y`;
    // Multi-byte UTF-8 check: 90_000 3-byte chars = 270_000 bytes > 262_144 bytes
    const multibyteOver = '中'.repeat(90_000);

    expect(authorizeReportSessionRelayRequest({
      raw: { sessionId: 'session-source', dispatchRoot: 'om_dispatch', content: exactContent, originCapability: CAPABILITY },
      trustedHost: false,
      session: makeSession(),
      selfLarkAppId: 'cli_source',
      registry,
      bindingSecret: BINDING_SECRET,
    }).ok).toBe(true);

    for (const content of [overContent, multibyteOver]) {
      expect(authorizeReportSessionRelayRequest({
        raw: { sessionId: 'session-source', dispatchRoot: 'om_dispatch', content, originCapability: CAPABILITY },
        trustedHost: false,
        session: makeSession(),
        selfLarkAppId: 'cli_source',
        registry,
        bindingSecret: BINDING_SECRET,
      })).toEqual({ ok: false, status: 413, error: 'report_content_too_large' });

      // The zero-injection sink is host-internal and predates the HTTP body
      // limit; large finals must still reach the orchestrator instead of being
      // dropped before delivery.
      expect(prepareAutomaticDispatchReport({
        registry,
        bindingSecret: BINDING_SECRET,
        dispatchRoot: 'om_dispatch',
        sourceSessionId: 'session-source',
        sourceLarkAppId: 'cli_source',
        content,
      })).toMatchObject({ ok: true });
    }

    expect(prepareAutomaticDispatchReport({
      registry,
      bindingSecret: BINDING_SECRET,
      dispatchRoot: 'om_dispatch',
      sourceSessionId: 'session-source',
      sourceLarkAppId: 'cli_source',
      content: exactContent,
    })).toMatchObject({ ok: true });
  });

  it('validates remaining/milestone types and normalizes blank values for consistent deliveryKey', () => {
    const registry = makeRegistry();
    const baseRaw = {
      sessionId: 'session-source',
      dispatchRoot: 'om_dispatch',
      content: '发布结果',
      originCapability: CAPABILITY,
      delivery: 'publish',
    };

    for (const invalid of [123, null, {}, []]) {
      expect(authorizeReportSessionRelayRequest({
        raw: { ...baseRaw, remaining: invalid },
        trustedHost: false,
        session: makeSession(),
        selfLarkAppId: 'cli_source',
        registry,
        bindingSecret: BINDING_SECRET,
      })).toEqual({ ok: false, status: 400, error: 'bad_project_remaining' });

      expect(authorizeReportSessionRelayRequest({
        raw: { ...baseRaw, milestone: invalid },
        trustedHost: false,
        session: makeSession(),
        selfLarkAppId: 'cli_source',
        registry,
        bindingSecret: BINDING_SECRET,
      })).toEqual({ ok: false, status: 400, error: 'bad_project_milestone' });
    }

    const omitted = authorizeReportSessionRelayRequest({
      raw: baseRaw,
      trustedHost: false,
      session: makeSession(),
      selfLarkAppId: 'cli_source',
      registry,
      bindingSecret: BINDING_SECRET,
    });
    const blank = authorizeReportSessionRelayRequest({
      raw: { ...baseRaw, remaining: '   ', milestone: '\t\n ' },
      trustedHost: false,
      session: makeSession(),
      selfLarkAppId: 'cli_source',
      registry,
      bindingSecret: BINDING_SECRET,
    });
    expect(omitted.ok && blank.ok).toBe(true);
    if (!omitted.ok || !blank.ok) throw new Error('expected ok');
    expect(blank.deliveryKey).toBe(omitted.deliveryKey);
    expect(blank.projectUpdate).toEqual(omitted.projectUpdate);

    // Same consistency for fallback publication deliveryKey
    const fbOmitted = authorizeReportRelayFallbackPublication({
      raw: { ...baseRaw, delivery: 'relay', relayFallback: 'publish' },
      trustedHost: false,
      session: makeSession(),
      selfLarkAppId: 'cli_source',
      registry,
      bindingSecret: BINDING_SECRET,
    });
    const fbBlank = authorizeReportRelayFallbackPublication({
      raw: { ...baseRaw, delivery: 'relay', relayFallback: 'publish', remaining: '  ', milestone: '' },
      trustedHost: false,
      session: makeSession(),
      selfLarkAppId: 'cli_source',
      registry,
      bindingSecret: BINDING_SECRET,
    });
    expect(fbOmitted.ok && fbBlank.ok).toBe(true);
    if (!fbOmitted.ok || !fbBlank.ok) throw new Error('expected ok');
    expect(fbBlank.deliveryKey).toBe(fbOmitted.deliveryKey);

    // Non-safe-integer originDispatchAttempt is ignored rather than breaking capability auth
    for (const attempt of [Number.NaN, Number.POSITIVE_INFINITY, -1, 1.5]) {
      expect(authorizeReportSessionRelayRequest({
        raw: { ...baseRaw, originDispatchAttempt: attempt },
        trustedHost: false,
        session: makeSession(),
        selfLarkAppId: 'cli_source',
        registry,
        bindingSecret: BINDING_SECRET,
      }).ok).toBe(true);
    }
  });
});
