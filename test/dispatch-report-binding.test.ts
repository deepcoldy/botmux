import { describe, expect, it } from 'vitest';

import {
  createDispatchReportBinding,
  dispatchReportBindingSecretPath,
  hasVerifiedDispatchReportBindingForCaller,
  loadOrCreateDispatchReportBindingSecret,
  resolveDispatchHandoffTarget,
  resolveDispatchReportContinuation,
  resolveVerifiedDispatchReportTarget,
  verifyDispatchReportBinding,
  type DispatchReportAttachment,
} from '../src/core/dispatch-report-binding.js';
import { createHmac } from 'node:crypto';
import { join } from 'node:path';
import { chmodSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs';

const SECRET = 'host-only-binding-secret';

function binding(dispatchRoot = 'om_seed') {
  return createDispatchReportBinding(SECRET, {
    dispatchRoot,
    targetLarkAppId: 'cli_orchestrator',
    targetSessionId: 'session-orchestrator',
    targetChatId: 'oc_orchestrator',
    targetScope: 'chat',
    sourceName: '支付页修复',
    issuedAt: '2026-08-10T00:00:00.000Z',
  });
}

describe('dispatch report binding secret path', () => {
  it('keeps the historical shared fleet path by default', () => {
    expect(dispatchReportBindingSecretPath('/Users/example/.botmux/data', { coreOnly: false }))
      .toBe('/Users/example/.botmux/.dashboard-secret.report-binding');
  });

  it('keeps core-only authority inside its explicit state directory', () => {
    const stateDir = '/tmp/core-only-state';
    expect(dispatchReportBindingSecretPath(stateDir, { coreOnly: true }))
      .toBe(join(stateDir, '.dashboard-secret.report-binding'));
  });

  it('creates the in-state secret when a legacy leaf is absent below a sticky shared parent', () => {
    const root = `/tmp/botmux-binding-sticky-${crypto.randomUUID()}`;
    const stateDir = join(root, 'state');
    mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    chmodSync(root, 0o1777); chmodSync(stateDir, 0o700);
    const current = join(stateDir, '.dashboard-secret.report-binding');
    const legacy = join(root, '.dashboard-secret.report-binding');
    try {
      const secret = loadOrCreateDispatchReportBindingSecret(stateDir, { coreOnly: true });
      expect(secret).toHaveLength(43);
      expect(readFileSync(current, 'utf8')).toBe(secret);
      expect(existsSync(legacy)).toBe(false);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it('migrates a secure legacy core-only secret into the new state directory', () => {
    const root = `/tmp/botmux-binding-migrate-${crypto.randomUUID()}`;
    const stateDir = join(root, 'data');
    mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    chmodSync(root, 0o700); chmodSync(stateDir, 0o700);
    const legacy = join(root, '.dashboard-secret.report-binding');
    writeFileSync(legacy, 'legacy-secret', { mode: 0o600 }); chmodSync(legacy, 0o600);
    try {
      expect(loadOrCreateDispatchReportBindingSecret(stateDir, { coreOnly: true })).toBe('legacy-secret');
      expect(readFileSync(join(stateDir, '.dashboard-secret.report-binding'), 'utf8')).toBe('legacy-secret');
    } finally { if (existsSync(join(stateDir, '.dashboard-secret.report-binding'))) rmSync(join(stateDir, '.dashboard-secret.report-binding')); rmSync(root, { recursive: true, force: true }); }
  });

  it('refuses an unsafe legacy core-only secret instead of silently rotating it', () => {
    const root = `/tmp/botmux-binding-unsafe-${crypto.randomUUID()}`;
    const stateDir = join(root, 'data');
    mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    chmodSync(root, 0o700); chmodSync(stateDir, 0o700);
    const legacy = join(root, '.dashboard-secret.report-binding');
    writeFileSync(legacy, 'unsafe-secret', { mode: 0o644 }); chmodSync(legacy, 0o644);
    try {
      expect(() => loadOrCreateDispatchReportBindingSecret(stateDir, { coreOnly: true })).toThrow('权限必须严格为 0600');
      expect(existsSync(join(stateDir, '.dashboard-secret.report-binding'))).toBe(false);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it('refuses a present legacy secret below a sticky shared parent instead of switching signature domains', () => {
    const root = `/tmp/botmux-binding-sticky-legacy-${crypto.randomUUID()}`;
    const stateDir = join(root, 'state');
    mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    chmodSync(root, 0o1777); chmodSync(stateDir, 0o700);
    const legacy = join(root, '.dashboard-secret.report-binding');
    const current = join(stateDir, '.dashboard-secret.report-binding');
    writeFileSync(legacy, 'legacy-secret', { mode: 0o600 }); chmodSync(legacy, 0o600);
    try {
      expect(() => loadOrCreateDispatchReportBindingSecret(stateDir, { coreOnly: true }))
        .toThrow('宿主凭证目录可被组内或其它用户写入');
      expect(existsSync(current)).toBe(false);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
});

describe('dispatch report binding', () => {
  it('derives the target only from the host signature, never mutable entry fields', () => {
    expect(resolveVerifiedDispatchReportTarget({
      secret: SECRET,
      dispatchRoot: 'om_seed',
      registry: {
        om_seed: {
          orchAppId: 'cli_victim',
          orchSessionId: 'session-victim',
          reportBinding: binding(),
        },
      },
    })).toMatchObject({
      ok: true,
      binding: {
        targetLarkAppId: 'cli_orchestrator',
        targetSessionId: 'session-orchestrator',
        targetChatId: 'oc_orchestrator',
        targetScope: 'chat',
      },
    });
  });

  it('rejects target mutation and copying a valid binding under another root', () => {
    const signed = binding();
    expect(resolveVerifiedDispatchReportTarget({
      secret: SECRET,
      dispatchRoot: 'om_seed',
      registry: {
        om_seed: {
          reportBinding: {
            ...signed,
            payload: { ...signed.payload, targetSessionId: 'session-victim' },
          },
        },
      },
    })).toEqual({ ok: false, error: 'dispatch_binding_unproven' });
    expect(resolveVerifiedDispatchReportTarget({
      secret: SECRET,
      dispatchRoot: 'om_other',
      registry: { om_other: { reportBinding: signed } },
    })).toEqual({ ok: false, error: 'dispatch_binding_unproven' });
  });

  it('rejects malformed target chat ids and invalid target scopes at signing time', () => {
    expect(() => createDispatchReportBinding(SECRET, {
      dispatchRoot: 'om_seed',
      targetLarkAppId: 'cli_orchestrator',
      targetSessionId: 'session-orchestrator',
      targetChatId: 'bad_chat',
      sourceName: '支付页修复',
      issuedAt: '2026-08-10T00:00:00.000Z',
    })).toThrow('invalid dispatch report target chat');
    expect(() => createDispatchReportBinding(SECRET, {
      dispatchRoot: 'om_seed',
      targetLarkAppId: 'cli_orchestrator',
      targetSessionId: 'session-orchestrator',
      targetChatId: 'oc_orchestrator',
      targetScope: 'topic' as 'chat',
      sourceName: '支付页修复',
      issuedAt: '2026-08-10T00:00:00.000Z',
    })).toThrow('invalid dispatch report target scope');
  });

  it('matches verified bindings only for the owning caller or same-chat chat-scope successor', () => {
    const chatBinding = binding('om_chat_seed');
    const threadBinding = createDispatchReportBinding(SECRET, {
      dispatchRoot: 'om_thread_seed',
      targetLarkAppId: 'cli_orchestrator',
      targetSessionId: 'session-thread-1',
      targetChatId: 'oc_orchestrator',
      targetScope: 'thread',
      sourceName: '子任务',
      issuedAt: '2026-08-10T00:00:00.000Z',
    });
    const registry = {
      om_chat_seed: { reportBinding: chatBinding },
      om_thread_seed: { reportBinding: threadBinding },
    };

    expect(hasVerifiedDispatchReportBindingForCaller({
      registry, secret: SECRET, dispatchRoot: 'om_thread_seed',
      callerAppId: 'cli_orchestrator', callerSessionId: 'session-thread-1',
      callerChatId: 'oc_orchestrator', callerScope: 'thread',
    })).toBe(true);
    expect(hasVerifiedDispatchReportBindingForCaller({
      registry, secret: SECRET, dispatchRoot: 'om_chat_seed',
      callerAppId: 'cli_orchestrator', callerSessionId: 'session-chat-successor',
      callerChatId: 'oc_orchestrator', callerScope: 'chat',
    })).toBe(true);
    expect(hasVerifiedDispatchReportBindingForCaller({
      registry, secret: SECRET, dispatchRoot: 'om_unregistered',
      callerAppId: 'cli_orchestrator', callerSessionId: 'session-thread-1',
      callerChatId: 'oc_orchestrator', callerScope: 'thread',
    })).toBe(false);
    expect(hasVerifiedDispatchReportBindingForCaller({
      registry, secret: SECRET, dispatchRoot: 'om_thread_seed',
      callerAppId: 'cli_other_bot', callerSessionId: 'session-thread-1',
      callerChatId: 'oc_orchestrator', callerScope: 'thread',
    })).toBe(false);
    expect(hasVerifiedDispatchReportBindingForCaller({
      registry, secret: SECRET, dispatchRoot: 'om_thread_seed',
      callerAppId: 'cli_orchestrator', callerSessionId: 'session-thread-2',
      callerChatId: 'oc_orchestrator', callerScope: 'thread',
    })).toBe(false);
    expect(hasVerifiedDispatchReportBindingForCaller({
      registry, secret: 'wrong-secret', dispatchRoot: 'om_thread_seed',
      callerAppId: 'cli_orchestrator', callerSessionId: 'session-thread-1',
      callerChatId: 'oc_orchestrator', callerScope: 'thread',
    })).toBe(false);
  });

  it('rejects chat-scope successor lookalikes that miss the app/chat/scope identity conditions', () => {
    const chatBinding = binding('om_chat_seed');
    const threadBinding = createDispatchReportBinding(SECRET, {
      dispatchRoot: 'om_thread_seed',
      targetLarkAppId: 'cli_orchestrator',
      targetSessionId: 'session-thread-1',
      targetChatId: 'oc_orchestrator',
      targetScope: 'thread',
      sourceName: '子任务',
      issuedAt: '2026-08-10T00:00:00.000Z',
    });
    const registry = {
      om_chat_seed: { reportBinding: chatBinding },
      om_thread_seed: { reportBinding: threadBinding },
    };
    const base = { registry, secret: SECRET, dispatchRoot: 'om_chat_seed' };

    // Positive control: the legitimate same-app, same-chat, chat-scope successor matches.
    expect(hasVerifiedDispatchReportBindingForCaller({
      ...base,
      callerAppId: 'cli_orchestrator', callerSessionId: 'session-chat-successor',
      callerChatId: 'oc_orchestrator', callerScope: 'chat',
    })).toBe(true);
    // Same app, but the caller lives in a different group chat.
    expect(hasVerifiedDispatchReportBindingForCaller({
      ...base,
      callerAppId: 'cli_orchestrator', callerSessionId: 'session-chat-elsewhere',
      callerChatId: 'oc_elsewhere', callerScope: 'chat',
    })).toBe(false);
    // Same app and chat, but the caller is thread-scope with another session id.
    expect(hasVerifiedDispatchReportBindingForCaller({
      ...base,
      callerAppId: 'cli_orchestrator', callerSessionId: 'session-thread-2',
      callerChatId: 'oc_orchestrator', callerScope: 'thread',
    })).toBe(false);
    // Chat-scope caller without a chat id cannot prove same-chat continuation.
    expect(hasVerifiedDispatchReportBindingForCaller({
      ...base,
      callerAppId: 'cli_orchestrator', callerSessionId: 'session-chat-successor',
      callerScope: 'chat',
    })).toBe(false);
    // A thread-scope binding never extends through the chat-scope successor branch.
    expect(hasVerifiedDispatchReportBindingForCaller({
      registry, secret: SECRET, dispatchRoot: 'om_thread_seed',
      callerAppId: 'cli_orchestrator', callerSessionId: 'session-chat-successor',
      callerChatId: 'oc_orchestrator', callerScope: 'chat',
    })).toBe(false);
  });

  it('rejects a chat-scope successor when the signed binding has no target chat id', () => {
    const reportBinding = createDispatchReportBinding(SECRET, {
      dispatchRoot: 'om_chat_without_id',
      targetLarkAppId: 'cli_orchestrator',
      targetSessionId: 'session-chat-original',
      targetScope: 'chat',
      sourceName: '子任务',
      issuedAt: '2026-11-24T00:00:00.000Z',
    });
    expect(hasVerifiedDispatchReportBindingForCaller({
      registry: { om_chat_without_id: { reportBinding } },
      secret: SECRET,
      dispatchRoot: 'om_chat_without_id',
      callerAppId: 'cli_orchestrator',
      callerSessionId: 'session-chat-successor',
      callerScope: 'chat',
    })).toBe(false);
  });

});

describe('imported dispatch report attachment', () => {
  const attachment: DispatchReportAttachment = {
    sourceSessionId: 'session-source',
    sourceLarkAppId: 'cli_source',
    ownerKey: 'union:on_source_owner',
    sourceRouteRevision: 1,
    revision: 1,
    state: 'active',
    reportCapability: 'verified',
  };
  const imported = (overrides: Partial<DispatchReportAttachment> = {}) =>
    createDispatchReportBinding(SECRET, {
      ...binding().payload,
      attachment: { ...attachment, ...overrides },
    });
  const resolve = (signed: ReturnType<typeof imported>) =>
    resolveVerifiedDispatchReportTarget({
      secret: SECRET, dispatchRoot: 'om_seed', registry: { om_seed: { reportBinding: signed } },
    });

  it('keeps the existing wire signature byte-compatible when attachment is absent', () => {
    const legacy = binding();
    const legacyPayload = {
      domain: 'botmux.dispatch-report-binding.v1',
      dispatchRoot: 'om_seed',
      targetLarkAppId: 'cli_orchestrator',
      targetSessionId: 'session-orchestrator',
      targetChatId: 'oc_orchestrator',
      targetScope: 'chat',
      sourceName: '支付页修复',
      issuedAt: '2026-08-10T00:00:00.000Z',
    };
    expect(legacy.payload).toEqual(legacyPayload);
    expect(legacy.signature).toBe(createHmac('sha256', SECRET).update(JSON.stringify(legacyPayload)).digest('base64url'));
    expect(verifyDispatchReportBinding(SECRET, 'om_seed', legacy)).toEqual(legacyPayload);
  });

  it('signs and resolves an active verified source lifetime', () => {
    expect(resolve(imported())).toMatchObject({ ok: true, binding: { attachment } });
  });

  it('ignores unsigned attachment authority alongside the binding', () => {
    expect(resolveVerifiedDispatchReportTarget({
      secret: SECRET, dispatchRoot: 'om_seed', registry: {
        om_seed: {
          reportBinding: imported({ state: 'pending' }),
          attachment: { ...attachment, state: 'active' },
        },
      },
    })).toEqual({ ok: false, error: 'dispatch_attachment_inactive' });
    expect(resolveVerifiedDispatchReportTarget({
      secret: SECRET, dispatchRoot: 'om_seed', registry: {
        om_seed: { reportBinding: binding(), attachment: { ...attachment, state: 'closed' } },
      },
    })).toMatchObject({ ok: true, binding: { targetSessionId: 'session-orchestrator' } });
  });

  it.each(['sourceSessionId', 'sourceLarkAppId', 'ownerKey', 'sourceRouteRevision', 'revision', 'state', 'reportCapability'] as const)(
    'rejects mutation of signed attachment field %s',
    field => {
      const signed = imported();
      const changes: Record<typeof field, unknown> = {
        sourceSessionId: 'another-source',
        sourceLarkAppId: 'cli_another',
        ownerKey: 'union:on_another_owner',
        sourceRouteRevision: 2,
        revision: 2,
        state: 'closed',
        reportCapability: 'manual',
      };
      signed.payload.attachment = { ...attachment, [field]: changes[field] } as DispatchReportAttachment;
      expect(resolve(signed)).toEqual({ ok: false, error: 'dispatch_binding_unproven' });
    },
  );

  it('cannot strip source constraints from an existing signed binding', () => {
    const signed = imported();
    delete signed.payload.attachment;
    expect(resolve(signed)).toEqual({ ok: false, error: 'dispatch_binding_unproven' });
  });

  it.each(['pending', 'moved', 'closed', 'unknown'] as const)('refuses source state %s', state => {
    expect(resolve(imported({ state }))).toEqual({ ok: false, error: 'dispatch_attachment_inactive' });
  });

  it.each(['manual', 'unavailable'] as const)('refuses source report capability %s', reportCapability => {
    expect(resolve(imported({ reportCapability }))).toEqual({ ok: false, error: 'dispatch_attachment_inactive' });
  });

  it.each([
    { value: null },
    { value: [] },
    { value: {} },
    { value: { ...attachment, sourceRouteRevision: 0 } },
    { value: { ...attachment, sourceRouteRevision: 1.5 } },
    { value: { ...attachment, sourceRouteRevision: Number.MAX_SAFE_INTEGER + 1 } },
    { value: { ...attachment, revision: 0 } },
    { value: { ...attachment, revision: 1.5 } },
    { value: { ...attachment, revision: Number.MAX_SAFE_INTEGER + 1 } },
    { value: { ...attachment, sourceSessionId: 'source\nother' } },
    { value: { ...attachment, sourceSessionId: 'x'.repeat(257) } },
    { value: { ...attachment, sourceLarkAppId: 'other_app' } },
    { value: { ...attachment, ownerKey: '' } },
    { value: { ...attachment, ownerKey: 'owner key' } },
    { value: { ...attachment, ownerKey: 'owner\0key' } },
    { value: { ...attachment, ownerKey: 'x'.repeat(257) } },
    { value: { ...attachment, state: 'working' } },
    { value: { ...attachment, reportCapability: 'yes' } },
    { value: { ...attachment, extraAuthority: true } },
  ])('rejects malformed attachment at the signing boundary', ({ value: malformed }) => {
    expect(() => createDispatchReportBinding(SECRET, {
      ...binding().payload, attachment: malformed as DispatchReportAttachment,
    })).toThrow('invalid dispatch report attachment');
  });
});

describe('thread-scoped dispatch report binding continuation', () => {
  const APP = 'cli_orchestrator';
  const CHAT = 'oc_orchestrator';
  const THREAD = 'om_orchestrator_thread';
  const ORIGINAL = 'session-thread-original';
  const SUCCESSOR = 'session-thread-successor';
  const originalBinding = () => createDispatchReportBinding(SECRET, {
    dispatchRoot: 'om_thread_seed',
    targetLarkAppId: APP,
    targetSessionId: ORIGINAL,
    targetChatId: CHAT,
    targetScope: 'thread',
    sourceName: '子任务',
    issuedAt: '2026-08-10T00:00:00.000Z',
  });
  const closedOriginal = { sessionId: ORIGINAL, larkAppId: APP, chatId: CHAT, scope: 'thread' as const,
    status: 'closed', rootMessageId: THREAD };
  const liveSuccessor = { sessionId: SUCCESSOR, larkAppId: APP, chatId: CHAT, scope: 'thread' as const,
    status: 'idle', rootMessageId: THREAD };
  const caller = { larkAppId: APP, sessionId: SUCCESSOR, chatId: CHAT, scope: 'thread' as const, rootMessageId: THREAD };
  function input(overrides: Partial<Parameters<typeof resolveDispatchReportContinuation>[0]> = {}) {
    return {
      registry: { om_thread_seed: { orchRoot: THREAD, orchSessionId: ORIGINAL, reportBinding: originalBinding(),
        lastReport: { status: 'completed', line: '#9 done', at: '2026-12-04T02:08:06.938Z' } } },
      secret: SECRET,
      dispatchRoot: 'om_thread_seed',
      caller,
      sessions: [closedOriginal, liveSuccessor],
      ...overrides,
    };
  }

  it('re-signs a closed original thread binding to the unique live session of the same thread', () => {
    const before = JSON.stringify(input().registry);
    const decision = resolveDispatchReportContinuation(input());
    expect(decision.ok).toBe(true);
    if (!decision.ok || !decision.next) throw new Error('expected a re-signed binding');
    expect(decision.next.payload).toEqual({ ...originalBinding().payload, targetSessionId: SUCCESSOR });
    expect(verifyDispatchReportBinding(SECRET, 'om_thread_seed', decision.next)?.targetSessionId).toBe(SUCCESSOR);
    // Pure: the registry beside the binding (history, lifecycle, last report) is never touched.
    expect(JSON.stringify(input().registry)).toBe(before);
  });

  it('is a no-op when the binding already targets the caller', () => {
    const decision = resolveDispatchReportContinuation(input({
      registry: { om_thread_seed: { reportBinding: createDispatchReportBinding(SECRET, {
        ...originalBinding().payload, targetSessionId: SUCCESSOR }) } },
    }));
    expect(decision).toEqual({ ok: true, binding: { ...originalBinding().payload, targetSessionId: SUCCESSOR }, next: null });
  });

  it('rejects a binding whose signed target was edited in the registry', () => {
    const tampered = originalBinding();
    tampered.payload.targetSessionId = 'session_forged';
    const decision = resolveDispatchReportContinuation(input({
      registry: { om_thread_seed: { reportBinding: tampered } },
    }));
    expect(decision).toEqual({ ok: false, error: 'dispatch_binding_unproven' });
  });

  it('rejects a caller from another app, another chat, or another thread of the same chat', () => {
    expect(resolveDispatchReportContinuation(input({ caller: { ...caller, larkAppId: 'cli_other_bot' } })))
      .toEqual({ ok: false, error: 'continuation_app_mismatch' });
    expect(resolveDispatchReportContinuation(input({ caller: { ...caller, chatId: 'oc_elsewhere' } })))
      .toEqual({ ok: false, error: 'continuation_chat_mismatch' });
    expect(resolveDispatchReportContinuation(input({ caller: { ...caller, rootMessageId: 'om_other_thread' } })))
      .toEqual({ ok: false, error: 'continuation_thread_unproven' });
  });

  it('refuses to take over while the original session is still live', () => {
    const decision = resolveDispatchReportContinuation(input({
      sessions: [{ ...closedOriginal, status: 'idle' }, liveSuccessor],
    }));
    expect(decision).toEqual({ ok: false, error: 'original_session_not_closed' });
  });

  it('fails closed when two live sessions share the thread', () => {
    const decision = resolveDispatchReportContinuation(input({
      sessions: [closedOriginal, liveSuccessor, { ...liveSuccessor, sessionId: 'session_thread_rival' }],
    }));
    expect(decision).toEqual({ ok: false, error: 'continuation_ambiguous' });
  });

  it('fails closed when the original session row is gone and the thread cannot be proven', () => {
    const decision = resolveDispatchReportContinuation(input({ sessions: [liveSuccessor] }));
    expect(decision).toEqual({ ok: false, error: 'continuation_thread_unproven' });
  });

  it('counts legacy rows without an explicit scope as thread rivals (missing scope defaults to thread)', () => {
    // Persisted legacy thread rows predate the optional scope field and are
    // normalized to 'thread' on the restore path; the rival scan must not
    // treat their missing scope as "not a thread session".
    const legacyRival = { ...liveSuccessor, sessionId: 'session-legacy-rival', scope: undefined };
    const decision = resolveDispatchReportContinuation(input({
      sessions: [closedOriginal, liveSuccessor, legacyRival],
    }));
    expect(decision).toEqual({ ok: false, error: 'continuation_ambiguous' });
  });

  it('leaves chat-scope bindings and bindings with their own authority model to their existing paths', () => {
    const chatScope = createDispatchReportBinding(SECRET, { ...originalBinding().payload, targetScope: 'chat' });
    expect(resolveDispatchReportContinuation(input({ registry: { om_thread_seed: { reportBinding: chatScope } } })))
      .toEqual({ ok: false, error: 'continuation_scope_unsupported' });
    const reply = createDispatchReportBinding(SECRET, { ...originalBinding().payload,
      reply: { rootMessageId: 'om_reply_root', sourceTurnId: 'om_reply_turn', reporterLarkAppId: 'cli_worker' } });
    expect(resolveDispatchReportContinuation(input({ registry: { om_thread_seed: { reportBinding: reply } } })))
      .toEqual({ ok: false, error: 'continuation_authority_unsupported' });
    const taskOwner = createDispatchReportBinding(SECRET, { ...originalBinding().payload,
      taskOwner: { openId: 'ou_owner', receivingAppId: 'cli_worker', receivingChatId: 'oc_elsewhere' } });
    expect(resolveDispatchReportContinuation(input({ registry: { om_thread_seed: { reportBinding: taskOwner } } })))
      .toEqual({ ok: false, error: 'continuation_authority_unsupported' });
  });
});

describe('dispatch handoff target', () => {
  const chatBinding = binding('om_handoff_seed');
  const threadBinding = createDispatchReportBinding(SECRET, {
    dispatchRoot: 'om_handoff_thread',
    targetLarkAppId: 'cli_orchestrator',
    targetSessionId: 'session-thread-owner',
    targetChatId: 'oc_orchestrator',
    targetScope: 'thread',
    sourceName: '子任务',
    issuedAt: '2026-08-10T00:00:00.000Z',
  });
  const registry = { om_handoff_seed: { reportBinding: chatBinding }, om_handoff_thread: { reportBinding: threadBinding } };

  it('hands a peer session back to the session that owns the binding', () => {
    expect(resolveDispatchHandoffTarget({
      registry, secret: SECRET, dispatchRoot: 'om_handoff_seed',
      callerAppId: 'cli_orchestrator', callerSessionId: 'session-steward',
    })).toEqual({
      ok: true,
      target: { sessionId: 'session-orchestrator', larkAppId: 'cli_orchestrator', chatId: 'oc_orchestrator', scope: 'chat' },
    });
    expect(resolveDispatchHandoffTarget({
      registry, secret: SECRET, dispatchRoot: 'om_handoff_thread',
      callerAppId: 'cli_orchestrator', callerSessionId: 'session-steward',
    })).toEqual({
      ok: true,
      target: { sessionId: 'session-thread-owner', larkAppId: 'cli_orchestrator', chatId: 'oc_orchestrator', scope: 'thread' },
    });
  });

  it('keeps the owning caller and foreign apps out of the handoff path', () => {
    expect(resolveDispatchHandoffTarget({
      registry, secret: SECRET, dispatchRoot: 'om_handoff_seed',
      callerAppId: 'cli_orchestrator', callerSessionId: 'session-orchestrator',
    }).ok).toBe(false);
    expect(resolveDispatchHandoffTarget({
      registry, secret: SECRET, dispatchRoot: 'om_handoff_seed',
      callerAppId: 'cli_other_bot', callerSessionId: 'session-steward',
    }).ok).toBe(false);
  });

  it('fails closed for unregistered roots, unproven signatures and inactive attachments', () => {
    expect(resolveDispatchHandoffTarget({
      registry, secret: SECRET, dispatchRoot: 'om_unknown',
      callerAppId: 'cli_orchestrator', callerSessionId: 'session-steward',
    }).ok).toBe(false);
    expect(resolveDispatchHandoffTarget({
      registry, secret: 'wrong-secret', dispatchRoot: 'om_handoff_seed',
      callerAppId: 'cli_orchestrator', callerSessionId: 'session-steward',
    }).ok).toBe(false);
    const inactive = createDispatchReportBinding(SECRET, {
      ...chatBinding.payload,
      dispatchRoot: 'om_handoff_inactive',
      attachment: {
        sourceSessionId: 'session-source', sourceLarkAppId: 'cli_orchestrator',
        ownerKey: 'owner-key', sourceRouteRevision: 1, revision: 1,
        state: 'closed', reportCapability: 'verified',
      },
    });
    expect(resolveDispatchHandoffTarget({
      registry: { ...registry, om_handoff_inactive: { reportBinding: inactive } },
      secret: SECRET, dispatchRoot: 'om_handoff_inactive',
      callerAppId: 'cli_orchestrator', callerSessionId: 'session-steward',
    }).ok).toBe(false);
  });
});
