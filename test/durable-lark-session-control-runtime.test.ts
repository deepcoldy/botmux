import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { t } from '../src/i18n/index.js';
import { sessionKey, type DaemonSession } from '../src/core/types.js';
import { personalSubstituteSessionRoutingAnchor } from '../src/core/personal-substitute-session-lane.js';
import type { Session } from '../src/types.js';
import type { DurableJson, InboxClaim, SessionLease } from '../src/services/durable-coordination.js';
import { SqliteDurableCoordinationStore } from '../src/services/sqlite-durable-coordination.js';
import { openDatabaseSyncOrThrow } from '../src/services/sqlite-compat.js';
import { createDurableSessionFacade } from '../src/services/durable-session-facade.js';
import { createDurableSessionControlDispatch } from '../src/services/durable-session-control-dispatch.js';
import {
  durableDirectSessionControlEvent,
  durableLarkSessionControlEvent,
  durableLarkSessionControlEventId,
  durableLarkSessionControlPartition,
  parseDurableLarkSessionControlClaim,
  parseDurableSessionControlClaim,
} from '../src/services/durable-lark-session-control.js';
import { createDurableLarkSessionControlRuntime } from '../src/services/durable-lark-session-control-runtime.js';
import { buildStreamingCard } from '../src/im/lark/card-builder.js';
import { guardCloseEffectWithBusyConfirmation } from '../src/core/session-close-busy-runtime.js';
import {
  SESSION_CLOSE_ADMISSION_TIMEOUT_MS,
  tryWithBotTurnMutation,
  withBotTurnAdmission,
} from '../src/core/bot-turn-mutation-gate.js';
import {
  DurableActiveTakeoverUnsupportedError,
  DurableSessionControlOwnerHandoffError,
} from '../src/services/durable-session-control-errors.js';
import type { DurableLarkMessageClaim } from '../src/services/durable-inbox-shadow.js';
import {
  admitDurableLarkSession,
  canonicalPrimarySession,
  commitDurableLarkSessionControl,
  commitDurableLarkSessionControlAtomic,
  commitDurableLarkRemoteSnapshot,
  parseDurablePrimarySessionRecord,
} from '../src/services/durable-session-primary.js';
import { durableSessionShadowProjection } from '../src/services/durable-session-shadow.js';
import { parseDurableLarkOutboxRecord } from '../src/services/durable-lark-outbox.js';
import { startDurableOutboxPump } from '../src/services/durable-outbox-pump.js';

const tempDirs: string[] = [];

function activeStatusCard(
  current: DaemonSession,
  closeBusy?: Parameters<typeof buildStreamingCard>[30],
): string {
  return buildStreamingCard(
    current.session.sessionId, 'om_root', '', 'Control Session', '', current.lastScreenStatus ?? 'idle',
    'claude-code', 'hidden', undefined, undefined, false, false, 'zh', undefined, undefined,
    false, undefined, undefined, undefined, undefined,
    undefined, undefined, false, undefined, false, undefined, true,
    undefined, undefined, undefined, closeBusy,
  );
}

function session(overrides: Partial<Session> = {}): Session {
  return {
    sessionId: 'session-1',
    chatId: 'oc_chat',
    chatType: 'group',
    rootMessageId: 'om_root',
    scope: 'thread',
    title: 'Control Session',
    status: 'active',
    createdAt: '2026-10-09T00:00:00.000Z',
    larkAppId: 'cli_test',
    ownerOpenId: 'ou_owner',
    streamCardId: 'om_card',
    ...overrides,
  };
}

function message(): DurableLarkMessageClaim {
  return {
    eventType: 'lark.im.message.receive_v1',
    eventId: 'im.message.receive_v1:cli_test:om_turn',
    partitionKey: 'lark-message-routing:cli_test:oc_chat',
    larkAppId: 'cli_test',
    messageId: 'om_turn',
    attempts: 1,
    data: { message: { message_id: 'om_turn' } },
  };
}

function commitLease(): SessionLease {
  return { sessionKey: 'om_root::cli_test', ownerId: 'session-owner', epoch: 1, leaseUntil: 60_000 };
}

function control(
  action: 'close' | 'resume' = 'close',
  valueOverrides: Record<string, string> = {},
  eventKey = action,
) {
  const data = {
    event_id: `evt_${eventKey}`,
    action: { value: { action, session_id: 'session-1', root_id: 'om_root', ...valueOverrides } },
    operator: { open_id: 'ou_operator' },
    context: { open_message_id: 'om_card' },
  };
  const event = durableLarkSessionControlEvent({
    larkAppId: 'cli_test',
    eventId: durableLarkSessionControlEventId('cli_test', `evt_${eventKey}`),
    partitionKey: durableLarkSessionControlPartition('cli_test', 'session-1'),
    data,
    now: 2,
  });
  const claim: InboxClaim = {
    event,
    workerId: 'control-worker',
    claimEpoch: 1,
    claimUntil: 60_000,
    attempts: 1,
  };
  return { data, claim, control: parseDurableLarkSessionControlClaim(claim) };
}

function displayControl(target: 'hidden' | 'screenshot' = 'screenshot') {
  const data = {
    event_id: `evt_display_${target}`,
    action: {
      value: {
        action: 'toggle_display',
        target_display_mode: target,
        session_id: 'session-1',
        root_id: 'om_root',
      },
    },
    operator: { open_id: 'ou_viewer' },
    context: { open_message_id: 'om_card' },
  };
  const event = durableLarkSessionControlEvent({
    larkAppId: 'cli_test',
    eventId: durableLarkSessionControlEventId('cli_test', `evt_display_${target}`),
    partitionKey: durableLarkSessionControlPartition('cli_test', 'session-1'),
    data,
    now: 2,
  });
  const claim: InboxClaim = {
    event,
    workerId: 'control-worker',
    claimEpoch: 1,
    claimUntil: 60_000,
    attempts: 1,
  };
  return { data, claim, control: parseDurableLarkSessionControlClaim(claim) };
}

function directControl(
  source: 'lark-command' | 'trusted-host', action: 'close' | 'resume' = 'close', rootId = 'om_root',
  operationId?: string, legacyOrdinaryPartition = false,
) {
  const event = durableDirectSessionControlEvent({
    source,
    larkAppId: 'cli_test',
    operationId: operationId ?? `${source}.session-control:cli_test:session-1:1:${action}`,
    action,
    sessionId: 'session-1',
    rootId,
    ...(source === 'lark-command' ? { operatorOpenId: 'ou_operator' } : {}),
    cardMessageId: 'om_card',
    now: 2,
  });
  if (legacyOrdinaryPartition) {
    event.partitionKey = durableLarkSessionControlPartition('cli_test', 'session-1');
  }
  const claim: InboxClaim = {
    event,
    workerId: 'control-worker',
    claimEpoch: 1,
    claimUntil: 60_000,
    attempts: 1,
  };
  return { claim, control: parseDurableSessionControlClaim(claim) };
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('durable Lark session control runtime', () => {
  it('advertises controls for the exact personal-lane lease owned by this replica', () => {
    const runtimeRoutingAnchor = personalSubstituteSessionRoutingAnchor('om_root', 'unrestricted');
    const laneKey = sessionKey(runtimeRoutingAnchor, 'cli_test');
    const active = {
      session: session({ personalSubstituteSessionLane: 'unrestricted' }),
      larkAppId: 'cli_test',
      chatId: 'oc_chat',
      scope: 'thread',
      runtimeRoutingAnchor,
    } as DaemonSession;
    const ownsLease = vi.fn((key: string) => key === laneKey);
    const runtime = createDurableLarkSessionControlRuntime({
      larkAppId: 'cli_test', privateCard: false, store: {} as any,
      facade: () => ({ ownsLease }) as any,
      listActiveSessions: () => [active], findActiveSession: () => active,
      listPersistedSessions: () => [], getPersistedSession: () => undefined,
      materializeClosedSession: value => value,
      canOperate: () => true,
      closeSession: vi.fn(), resumeSession: vi.fn(),
      buildClosedCard: () => 'closed', buildActiveCard: () => 'active',
      closeResidualText: () => '', closeRefusedText: () => '', resumeRefusedText: () => '',
    });

    expect(runtime.ownedPartitionKeys()).toEqual([
      'lark-session-control:cli_test:interactive:session-1',
      'lark-session-control:cli_test:session-1',
    ]);
    expect(ownsLease).toHaveBeenCalledWith(laneKey);
  });

  it('treats a shadow row left at the canonical key as no canonical Session (#1861)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-control-runtime-shadow-row-'));
    tempDirs.push(dir);
    const store = new SqliteDurableCoordinationStore(join(dir, 'coordination.db'), { now: () => 10 });
    const shadow = durableSessionShadowProjection(session());
    const shadowFacade = createDurableSessionFacade({ store, ownerId: 'shadow-owner' });
    await shadowFacade.write(shadow.sessionKey, shadow.value);
    await shadowFacade.stop();
    const residual = await store.readSession(shadow.sessionKey);
    expect(residual?.value).toMatchObject({ type: 'botmux.session.shadow' });
    expect(canonicalPrimarySession(residual)).toBeUndefined();
    expect(() => canonicalPrimarySession({ ...residual!, value: { type: 'botmux.session.primary' } }))
      .toThrow(/invalid envelope/);

    const runtime = createDurableLarkSessionControlRuntime({
      larkAppId: 'cli_test',
      privateCard: false,
      store,
      facade: () => { throw new Error('no facade before admission'); },
      listActiveSessions: () => [],
      findActiveSession: () => undefined,
      listPersistedSessions: () => [session()],
      getPersistedSession: () => session(),
      materializeClosedSession: value => value,
      canOperate: () => true,
      closeSession: vi.fn(),
      resumeSession: async () => ({ ok: false, error: 'not_closed' }),
      buildClosedCard: () => 'closed',
      buildActiveCard: () => 'active',
      buildPendingCard: () => '{}',
      closeResidualText: () => 'residual',
      closeRefusedText: () => 'refused',
      resumeRefusedText: error => error,
      now: () => 20,
    });
    const close = control('close');
    await expect(runtime.authorizeBeforeAck(close.data)).resolves.toBe(false);
    await expect(runtime.pendingCardBeforeAck(close.data)).resolves.toBeUndefined();
    await expect(runtime.resolve(close.control, {
      claim: close.claim,
      signal: new AbortController().signal,
    })).rejects.toThrow('canonical Session is unavailable');

    // Admission replaces the shadow row; the same click then authorizes.
    const facade = createDurableSessionFacade({ store, ownerId: 'session-owner' });
    await admitDurableLarkSession({ facade, message: message(), session: session() });
    await expect(runtime.authorizeBeforeAck(close.data)).resolves.toBe(true);
    await facade.stop();
  });

  it('closes a never-started canonical remote Session from trusted host state', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-control-runtime-unstarted-'));
    tempDirs.push(dir);
    const store = new SqliteDurableCoordinationStore(join(dir, 'coordination.db'), { now: () => 10 });
    const facade = createDurableSessionFacade({ store, ownerId: 'session-owner' });
    const canonical = session({
      remoteBackendState: {
        version: 1,
        provider: 'tae-traex',
        generation: 0,
        providerState: { sessionKey: 'bmx1-never-started' },
      },
    });
    let persisted: Session | undefined;
    await admitDurableLarkSession({ facade, message: message(), session: canonical });
    const materializeClosedSession = vi.fn((value: Session) => {
      persisted = structuredClone(value);
      return persisted;
    });
    const closeSession = vi.fn();
    const runtime = createDurableLarkSessionControlRuntime({
      larkAppId: 'cli_test',
      privateCard: false,
      store,
      facade: () => facade,
      listActiveSessions: () => [],
      findActiveSession: () => undefined,
      listPersistedSessions: () => persisted ? [persisted] : [],
      getPersistedSession: () => persisted,
      materializeClosedSession,
      takeOverActiveSession: vi.fn(async () => {
        throw new Error('must not take over an unstarted remote Session');
      }),
      canOperate: () => false,
      closeSession,
      resumeSession: async () => ({ ok: false, error: 'not_closed' }),
      buildClosedCard: () => 'closed',
      buildActiveCard: () => 'active',
      closeResidualText: () => 'residual',
      closeRefusedText: () => 'refused',
      resumeRefusedText: error => error,
      now: () => 20,
    });
    const input = directControl('trusted-host');
    const dispatch = createDurableSessionControlDispatch({
      store,
      sessionOwnerId: facade.ownerId,
      resolve: runtime.resolve,
    });

    await expect(dispatch(input.control, {
      claim: input.claim,
      signal: new AbortController().signal,
    })).resolves.toEqual({ kind: 'settled' });
    expect(materializeClosedSession).toHaveBeenCalledWith(expect.objectContaining({
      sessionId: 'session-1',
      status: 'closed',
      closedAt: new Date(20).toISOString(),
    }));
    expect(closeSession).not.toHaveBeenCalled();
    expect(parseDurablePrimarySessionRecord((await store.readSession('om_root::cli_test'))!))
      .toMatchObject({
        session: { status: 'closed' },
        controls: [{ source: 'trusted-host', action: 'close' }],
      });
    await facade.stop();
  });

  it('re-authorizes typed Lark controls but trusts the HMAC-gated host source', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-control-runtime-source-auth-'));
    tempDirs.push(dir);
    const store = new SqliteDurableCoordinationStore(join(dir, 'coordination.db'), { now: () => 10 });
    const facade = createDurableSessionFacade({ store, ownerId: 'session-owner' });
    const current = session();
    await admitDurableLarkSession({ facade, message: message(), session: current });
    const runtime = createDurableLarkSessionControlRuntime({
      larkAppId: 'cli_test',
      privateCard: false,
      store,
      facade: () => facade,
      listActiveSessions: () => [],
      findActiveSession: () => undefined,
      listPersistedSessions: () => [current],
      getPersistedSession: () => current,
      materializeClosedSession: value => value,
      canOperate: () => false,
      closeSession: vi.fn(),
      resumeSession: async () => ({ ok: false, error: 'not_closed' }),
      buildClosedCard: () => 'closed',
      buildActiveCard: () => 'active',
      closeResidualText: () => 'residual',
      closeRefusedText: () => 'refused',
      resumeRefusedText: error => error,
    });

    await expect(runtime.resolve(directControl('lark-command').control, {
      claim: directControl('lark-command').claim,
      signal: new AbortController().signal,
    })).resolves.toEqual({ kind: 'ignored', reason: 'operator is not allowed to control this Session' });
    await expect(runtime.resolve(directControl('trusted-host').control, {
      claim: directControl('trusted-host').claim,
      signal: new AbortController().signal,
    })).rejects.toThrow(/could not be taken over/);
    await facade.stop();
  });

  it.each([
    { kind: 'public topic', confirm: true },
    { kind: 'legacy public topic', confirm: true },
    { kind: 'already closed topic', confirm: true },
    { kind: 'missing old card', confirm: true },
    { kind: 'ambiguous old card', confirm: true },
    { kind: 'deferred routing anchor', confirm: false },
    { kind: 'interrupted after notice enqueue', confirm: true },
    { kind: 'legacy card-only interruption', confirm: true },
    { kind: 'private card', confirm: false },
    { kind: 'continuous chat', confirm: false },
    { kind: 'direct message', confirm: false },
    { kind: 'card button', confirm: false },
    { kind: 'manual close after ambiguous card button', confirm: true },
    { kind: 'close refusal migration before actual close', confirm: true },
    { kind: 'trusted host', confirm: false },
    { kind: 'residual', confirm: false },
  ])('routes a durable close from a $kind', async ({ kind, confirm }) => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-command-close-feedback-'));
    tempDirs.push(dir);
    const openStore = () => new SqliteDurableCoordinationStore(join(dir, 'coordination.db'), { now: () => 10 });
    let store = openStore();
    let facade = createDurableSessionFacade({ store, ownerId: 'session-owner' });
    let persisted = session({
      status: kind === 'already closed topic' ? 'closed' : 'active',
      chatType: kind === 'direct message' ? 'p2p' : kind === 'legacy public topic' ? undefined : 'group',
      scope: kind === 'continuous chat' ? 'chat' : 'thread',
      streamCardId: kind === 'missing old card' ? undefined : 'om_card',
      ...(kind === 'deferred routing anchor' ? {
        deferredScheduleRun: { taskId: 'task', turnId: 'turn', routingAnchor: 'om_deferred', createdAt: '2026-10-09T00:00:00Z' },
      } : {}),
    });
    let live: DaemonSession | undefined = persisted.status === 'closed' ? undefined : {
      session: persisted, larkAppId: 'cli_test', chatId: persisted.chatId, streamCardId: persisted.streamCardId,
    } as DaemonSession;
    await admitDurableLarkSession({ facade, message: message(), session: persisted });
    let refuseFirstClose = kind === 'close refusal migration before actual close';
    const closeSession = vi.fn(async () => {
      if (refuseFirstClose) {
        refuseFirstClose = false;
        return { ok: false, error: 'busy' };
      }
      persisted = { ...persisted, status: 'closed' };
      live = undefined;
      return kind === 'residual' ? { ok: true, outcome: 'closed_with_residual' as const, residual: { reason: 'remaining' } }
        : { ok: true, outcome: 'closed' as const };
    });
    const createRuntime = () => createDurableLarkSessionControlRuntime({
      larkAppId: 'cli_test', privateCard: kind === 'private card', store, facade: () => facade,
      listActiveSessions: () => live ? [live] : [], findActiveSession: () => live,
      listPersistedSessions: () => [persisted], getPersistedSession: () => persisted,
      materializeClosedSession: value => value, canOperate: () => true, closeSession,
      resumeSession: async () => ({ ok: false, error: 'not_closed' }),
      buildClosedCard: () => 'closed card', buildActiveCard: () => 'active card',
      closeResidualText: () => 'residual warning', closeRefusedText: () => 'refused', resumeRefusedText: () => 'refused',
      now: () => 10,
    });
    let input = kind === 'card button' || kind === 'manual close after ambiguous card button' ? control()
      : directControl(kind === 'trusted host' ? 'trusted-host' : 'lark-command', 'close',
        persisted.deferredScheduleRun?.routingAnchor ?? (persisted.scope === 'chat' ? persisted.chatId : persisted.rootMessageId));
    const createDispatch = () => createDurableSessionControlDispatch({
      store, sessionOwnerId: facade.ownerId, resolve: createRuntime().resolve,
    });
    let dispatch = createDispatch();
    let digest = createHash('sha256').update(input.control.operationId).digest('hex');
    try {
      const deliver = () => dispatch(input.control, { claim: input.claim, signal: new AbortController().signal });
      const runPumpWithAmbiguousPatch = async () => {
        const attempted: string[] = [];
        const patchId = 'control_update_' + digest;
        const pump = startDurableOutboxPump({
          store, workerId: 'ambiguous-old-card', concurrency: 1, intervalMs: 60_000,
          deliver: async record => {
            attempted.push(record.messageId);
            return record.messageId === patchId
              ? { kind: 'ambiguous' as const, error: 'old-card PATCH timed out' }
              : { kind: 'delivered' as const, receipt: { providerMessageId: record.messageId } };
          },
        });
        try {
          await pump.ready;
        } finally {
          await pump.stop();
        }
        return attempted;
      };
      if (kind === 'interrupted after notice enqueue' || kind === 'legacy card-only interruption') {
        const legacyCardOnly = kind === 'legacy card-only interruption';
        const commit = store.commitControlOperationCanonical!.bind(store);
        const interrupted = vi.spyOn(store, 'commitControlOperationCanonical').mockImplementation(async input => {
          const result = await commit(input);
          if (result.kind === 'written') {
            // Seed the exact partial outbox a pre-atomic writer could leave. The
            // replacement replica must repair it without replaying the close effect.
            const missing = (legacyCardOnly ? 'control_notice_' : 'control_update_') + digest;
            const legacy = openDatabaseSyncOrThrow(join(dir, 'coordination.db'));
            legacy.prepare('DELETE FROM durable_outbox WHERE message_id = ?').run(missing);
            legacy.prepare('DELETE FROM durable_outbox_order WHERE message_id = ?').run(missing);
            legacy.close();
            throw new Error('control interrupted');
          }
          return result;
        });
        await expect(deliver()).rejects.toThrow('control interrupted');
        if (legacyCardOnly) {
          expect(await store.readOutbox('control_notice_' + digest)).toBeUndefined();
          expect(await store.readOutbox('control_update_' + digest)).toBeDefined();
        } else {
          expect(await store.readOutbox('control_notice_' + digest)).toBeDefined();
          expect(await store.readOutbox('control_update_' + digest)).toBeUndefined();
        }
        interrupted.mockRestore();
        await facade.stop();
        await store.close();
        store = openStore();
        facade = createDurableSessionFacade({ store, ownerId: 'replacement-owner' });
        dispatch = createDispatch();
      }
      if (kind === 'manual close after ambiguous card button') {
        const buttonDigest = digest;
        await expect(deliver()).resolves.toEqual({ kind: 'settled' });
        await runPumpWithAmbiguousPatch();
        expect((await store.readOutbox('control_update_' + buttonDigest))?.state).toBe('ambiguous');
        expect(await store.readOutbox('control_notice_' + buttonDigest)).toBeUndefined();
        input = directControl('lark-command');
        digest = createHash('sha256').update(input.control.operationId).digest('hex');
      }
      if (kind === 'close refusal migration before actual close') {
        const refusedDigest = digest;
        await expect(deliver()).resolves.toEqual({ kind: 'settled' });
        const pump = startDurableOutboxPump({
          store, workerId: 'refused-close', concurrency: 1, intervalMs: 60_000,
          deliver: async record => record.messageId === 'control_notice_' + refusedDigest
            ? { kind: 'ambiguous' as const, error: 'refusal notice outcome unknown' }
            : { kind: 'delivered' as const, receipt: { providerMessageId: record.messageId } },
        });
        try {
          await pump.ready;
        } finally {
          await pump.stop();
        }
        expect((await store.readOutbox('control_update_' + refusedDigest))?.state).toBe('delivered');
        expect((await store.readOutbox('control_notice_' + refusedDigest))?.state).toBe('ambiguous');
        await facade.stop();
        await store.close();
        const legacy = openDatabaseSyncOrThrow(join(dir, 'coordination.db'));
        legacy.exec('ALTER TABLE durable_outbox DROP COLUMN fifo_lane;');
        legacy.prepare('UPDATE durable_coordination_meta SET schema_version = 4 WHERE singleton = 1').run();
        legacy.close();
        store = openStore();
        facade = createDurableSessionFacade({ store, ownerId: 'replacement-owner' });
        dispatch = createDispatch();
        input = directControl(
          'lark-command', 'close', 'om_root', 'lark-command.session-control:cli_test:session-1:2:close',
        );
        digest = createHash('sha256').update(input.control.operationId).digest('hex');
      }
      await expect(deliver()).resolves.toEqual({ kind: 'settled' });
      await expect(deliver()).resolves.toEqual({ kind: 'settled' });
      expect(closeSession).toHaveBeenCalledTimes(
        kind === 'already closed topic' ? 0 : kind === 'close refusal migration before actual close' ? 2 : 1,
      );
      if (kind === 'ambiguous old card' || kind === 'legacy card-only interruption'
          || kind === 'manual close after ambiguous card button'
          || kind === 'close refusal migration before actual close') {
        const attempted = await runPumpWithAmbiguousPatch();
        expect(attempted).toContain('control_notice_' + digest);
      }
      const notice = await store.readOutbox('control_notice_' + digest);
      if (confirm || kind === 'residual') {
        expect(notice).toBeDefined();
        expect(parseDurableLarkOutboxRecord(notice!)).toMatchObject({
          msgType: 'text', target: { kind: 'reply', messageId: 'om_root', replyInThread: true },
          content: kind === 'residual' ? 'residual warning' : t('card.status.session_closed', undefined, 'zh'),
        });
      } else {
        expect(notice).toBeUndefined();
      }
      const patch = await store.readOutbox('control_update_' + digest);
      if (kind === 'ambiguous old card' || kind === 'legacy card-only interruption'
          || kind === 'manual close after ambiguous card button'
          || kind === 'close refusal migration before actual close') {
        expect(notice?.state).toBe('delivered');
      }
      if (kind === 'ambiguous old card' || kind === 'legacy card-only interruption') {
        expect(patch?.state).toBe('ambiguous');
      }
      if (kind === 'manual close after ambiguous card button'
          || kind === 'close refusal migration before actual close') {
        expect(patch?.state).toBe('pending');
      }
      if (kind === 'missing old card' || kind === 'private card' || kind === 'residual') {
        expect(patch).toBeUndefined();
      } else {
        expect(parseDurableLarkOutboxRecord(patch!)).toMatchObject({
          target: { kind: 'update', messageId: 'om_card' }, content: 'closed card',
        });
      }
    } finally {
      await facade.stop();
      await store.close();
    }
  });

  it.each([
    { lane: 'unrestricted', action: 'close' },
    { lane: 'unrestricted', action: 'resume' },
    { lane: 'read-only', action: 'close' },
    { lane: 'read-only', action: 'resume' },
  ] as const)('resolves and settles $action cards for a $lane personal session', async ({ lane, action }) => {
    const dir = mkdtempSync(join(tmpdir(), `botmux-control-personal-${action}-`));
    tempDirs.push(dir);
    const store = new SqliteDurableCoordinationStore(join(dir, 'coordination.db'), { now: () => 10 });
    const facade = createDurableSessionFacade({ store, ownerId: 'session-owner' });
    const runtimeKey = sessionKey(personalSubstituteSessionRoutingAnchor('om_root', lane), 'cli_test');
    const wrap = (current: Session): DaemonSession => ({
      session: current, larkAppId: 'cli_test', chatId: current.chatId, chatType: 'group',
      scope: 'thread', streamCardId: 'om_card',
    }) as DaemonSession;
    let persisted = session({
      status: action === 'close' ? 'active' : 'closed',
      ...(action === 'resume' ? { closedAt: '2026-10-09T00:01:00.000Z' } : {}),
      personalSubstituteSessionLane: lane,
    });
    let active = action === 'close' ? wrap(persisted) : undefined;
    await admitDurableLarkSession({ facade, message: message(), session: persisted });
    expect(await store.readSession(sessionKey('om_root', 'cli_test'))).toBeUndefined();
    expect(canonicalPrimarySession(await store.readSession(runtimeKey))?.sessionId).toBe('session-1');

    const closeSession = vi.fn(async () => {
      persisted = { ...persisted, status: 'closed', closedAt: '2026-10-09T00:01:00.000Z' };
      active = undefined;
      return { ok: true, outcome: 'closed' as const, alreadyClosed: false };
    });
    const resumeSession = vi.fn(async () => {
      persisted = { ...persisted, status: 'active', closedAt: undefined };
      active = wrap(persisted);
      return { ok: true as const, ds: active };
    });
    const runtime = createDurableLarkSessionControlRuntime({
      larkAppId: 'cli_test', privateCard: false, store, facade: () => facade,
      listActiveSessions: () => active ? [active] : [], findActiveSession: () => active,
      listPersistedSessions: () => [persisted], getPersistedSession: () => persisted,
      materializeClosedSession: value => { persisted = structuredClone(value); return persisted; },
      canOperate: () => true, closeSession, resumeSession,
      buildClosedCard: () => '{"header":{"title":"closed"}}',
      buildActiveCard: () => '{"header":{"title":"active"}}',
      buildPendingCard: pending => JSON.stringify({ pending }),
      closeResidualText: () => 'residual', closeRefusedText: error => error,
      resumeRefusedText: error => error, now: () => 10,
    });
    const input = control(action);
    await expect(runtime.authorizeBeforeAck(input.data)).resolves.toBe(true);
    await expect(runtime.pendingCardBeforeAck(input.data)).resolves.toEqual({ pending: action });
    const resolved = await runtime.resolve(input.control, {
      claim: input.claim, signal: new AbortController().signal,
    });
    expect(resolved.kind).toBe('target');

    const dispatch = createDurableSessionControlDispatch({
      store, sessionOwnerId: facade.ownerId, resolve: runtime.resolve,
    });
    await expect(dispatch(input.control, {
      claim: input.claim, signal: new AbortController().signal,
    })).resolves.toEqual({ kind: 'settled' });
    expect(closeSession).toHaveBeenCalledTimes(action === 'close' ? 1 : 0);
    expect(resumeSession).toHaveBeenCalledTimes(action === 'resume' ? 1 : 0);
    expect(parseDurablePrimarySessionRecord((await store.readSession(runtimeKey))!)).toMatchObject({
      session: { sessionId: 'session-1', status: action === 'close' ? 'closed' : 'active' },
      controls: [{ action, operationId: input.control.operationId }],
    });
    expect(await store.readSession(sessionKey('om_root', 'cli_test'))).toBeUndefined();
    await facade.stop();
    await store.close();
  });

  it('closes one owned Session, commits canonical state, and enqueues an idempotent card update', async () => {
    let now = 10;
    const dir = mkdtempSync(join(tmpdir(), 'botmux-control-runtime-'));
    tempDirs.push(dir);
    const store = new SqliteDurableCoordinationStore(join(dir, 'coordination.db'), { now: () => now });
    const facade = createDurableSessionFacade({ store, ownerId: 'session-owner' });
    let persisted = session();
    let active: DaemonSession | undefined = {
      session: persisted,
      larkAppId: 'cli_test',
      chatId: 'oc_chat',
      streamCardId: 'om_card',
    } as DaemonSession;
    await admitDurableLarkSession({ facade, message: message(), session: persisted });
    const closeSession = vi.fn(async () => {
      persisted = { ...persisted, status: 'closed', closedAt: '2026-10-09T00:01:00.000Z' };
      active = undefined;
      return { ok: true, outcome: 'closed' as const, alreadyClosed: false };
    });
    let operatorAllowed = true;
    const runtime = createDurableLarkSessionControlRuntime({
      larkAppId: 'cli_test',
      privateCard: false,
      store,
      facade: () => facade,
      listActiveSessions: () => active ? [active] : [],
      findActiveSession: () => active || undefined,
      listPersistedSessions: () => [persisted],
      getPersistedSession: () => persisted,
      materializeClosedSession: value => value,
      canOperate: () => operatorAllowed,
      closeSession,
      resumeSession: async () => ({ ok: false, error: 'not_closed' }),
      buildClosedCard: () => '{"header":{"title":"closed"}}',
      buildActiveCard: () => '{"header":{"title":"active"}}',
      buildPendingCard: action => JSON.stringify({ pending: action }),
      closeResidualText: residual => `residual:${residual.taskId}`,
      closeRefusedText: (error, taskId) => `refused:${error}:${taskId}`,
      resumeRefusedText: error => error,
      now: () => now,
    });
    const input = control();
    const resolved = await runtime.resolve(input.control, {
      claim: input.claim,
      signal: new AbortController().signal,
    });
    if (resolved.kind !== 'target') throw new Error('expected control target');
    await expect(resolved.target.commit({
      version: 1,
      type: 'botmux.lark.session-control-result',
      action: 'resume',
      sessionId: 'session-1',
      status: 'closed',
    }, new AbortController().signal, commitLease())).rejects.toThrow(/result is invalid/);
    expect(await runtime.authorizeBeforeAck(input.data)).toBe(true);
    await expect(runtime.pendingCardBeforeAck(input.data)).resolves.toEqual({ pending: 'close' });
    expect(await runtime.authorizeBeforeAck({
      ...input.data,
      context: { open_message_id: 'om_stale_card' },
    })).toBe(false);
    operatorAllowed = false;
    expect(await runtime.authorizeBeforeAck(input.data)).toBe(false);
    await expect(runtime.resolve(input.control, {
      claim: input.claim,
      signal: new AbortController().signal,
    })).resolves.toEqual({
      kind: 'ignored',
      reason: 'operator is not allowed to control this Session',
    });
    operatorAllowed = true;
    expect(runtime.ownedPartitionKeys()).toEqual([
      'lark-session-control:cli_test:interactive:session-1',
      'lark-session-control:cli_test:session-1',
    ]);
    const dispatch = createDurableSessionControlDispatch({
      store,
      sessionOwnerId: facade.ownerId,
      resolve: runtime.resolve,
    });

    await expect(dispatch(input.control, {
      claim: input.claim,
      signal: new AbortController().signal,
    })).resolves.toEqual({ kind: 'settled' });
    expect(closeSession).toHaveBeenCalledOnce();
    const canonical = await store.readSession('om_root::cli_test');
    expect(canonical).toBeDefined();
    expect(parseDurablePrimarySessionRecord(canonical!)).toMatchObject({
      session: { status: 'closed' },
      controls: [{ action: 'close', operationId: input.control.operationId }],
    });
    const digest = createHash('sha256').update(input.control.operationId).digest('hex');
    const output = await store.readOutbox(`control_update_${digest}`);
    expect(output).toMatchObject({ state: 'pending' });
    expect(parseDurableLarkOutboxRecord(output!)).toMatchObject({
      target: { kind: 'update', messageId: 'om_card' },
      content: '{"header":{"title":"closed"}}',
    });
    now = 11;
    expect(runtime.ownedPartitionKeys()).toEqual([
      'lark-session-control:cli_test:interactive:session-1',
    ]);
    await facade.stop();
    await store.close();
  });

  it('refreshes a busy close in place with callback toast data and closes after native confirmation', async () => {
    let now = 10;
    const dir = mkdtempSync(join(tmpdir(), 'botmux-control-runtime-busy-close-'));
    tempDirs.push(dir);
    const store = new SqliteDurableCoordinationStore(join(dir, 'coordination.db'), { now: () => now });
    const facade = createDurableSessionFacade({ store, ownerId: 'session-owner' });
    let persisted = session();
    let active: DaemonSession | undefined = {
      session: persisted,
      larkAppId: 'cli_test',
      chatId: 'oc_chat',
      streamCardId: 'om_card',
      worker: { killed: false },
      workerReady: true,
      lastScreenStatus: 'idle',
      pendingPrompt: 'queued follow-up',
      backgroundTaskCount: 2,
    } as DaemonSession;
    await admitDurableLarkSession({ facade, message: message(), session: persisted });
    const closeSession = vi.fn(async () => {
      persisted = { ...persisted, status: 'closed', closedAt: '2026-12-22T00:01:00.000Z' };
      active = undefined;
      return { ok: true, outcome: 'closed' as const, alreadyClosed: false };
    });
    const guardCloseEffect = vi.fn(async (_sessionId: string, effect: () => Promise<void>) =>
      guardCloseEffectWithBusyConfirmation(
        () => active,
        effect,
        action => tryWithBotTurnMutation('cli_test', SESSION_CLOSE_ADMISSION_TIMEOUT_MS, action),
      ));
    const runtime = createDurableLarkSessionControlRuntime({
      larkAppId: 'cli_test',
      privateCard: false,
      store,
      facade: () => facade,
      listActiveSessions: () => active ? [active] : [],
      findActiveSession: () => active,
      listPersistedSessions: () => [persisted],
      getPersistedSession: () => persisted,
      materializeClosedSession: value => value,
      canOperate: () => true,
      closeSession,
      resumeSession: async () => ({ ok: false, error: 'not_closed' }),
      buildClosedCard: () => '{"header":{"title":"closed"}}',
      buildActiveCard: activeStatusCard,
      guardCloseEffect,
      closeResidualText: () => 'residual',
      closeRefusedText: error => error,
      resumeRefusedText: error => error,
      now: () => now,
    });
    const dispatch = createDurableSessionControlDispatch({
      store,
      sessionOwnerId: facade.ownerId,
      resolve: runtime.resolve,
    });
    const run = async (input: ReturnType<typeof control>) => {
      await expect(dispatch(input.control, {
        claim: input.claim,
        signal: new AbortController().signal,
      })).resolves.toEqual({ kind: 'settled' });
      const digest = createHash('sha256').update(input.control.operationId).digest('hex');
      const output = await store.readOutbox(`control_update_${digest}`);
      return parseDurableLarkOutboxRecord(output!).content;
    };

    const first = control('close', {}, 'close_busy_first');
    const activeJson = await run(first);
    expect(closeSession).not.toHaveBeenCalled();
    expect(guardCloseEffect).toHaveBeenCalledOnce();
    const activeCard = JSON.parse(activeJson);
    const close = activeCard.elements.find((element: any) => element.tag === 'action')
      .actions.find((button: any) => button.value?.action === 'close');
    expect(close.value).toMatchObject({
      action: 'close', confirm_busy: '1', session_id: 'session-1', root_id: 'om_root',
    });
    expect(close.confirm.text.content).toContain(t('card.close_busy.reason_queued', undefined, 'zh'));
    expect(close.confirm.text.content).toContain(t('card.close_busy.reason_background', { count: 2 }, 'zh'));
    expect(activeJson).not.toContain('busy_close_cancel');
    expect(canonicalPrimarySession(await store.readSession('om_root::cli_test'))?.status).toBe('active');
    const firstDigest = createHash('sha256').update(first.control.operationId).digest('hex');
    expect(await store.readOutbox(`control_notice_${firstDigest}`)).toBeUndefined();

    const readOutbox = store.readOutbox.bind(store);
    const cardOutboxId = `control_update_${firstDigest}`;
    const persistedCardOutbox = await readOutbox(cardOutboxId);
    expect(persistedCardOutbox?.state).toBe('pending');
    const outboxSpy = vi.spyOn(store, 'readOutbox');
    vi.useFakeTimers();
    try {
      for (const candidate of [
        { state: 'pending' },
        { state: 'reserved' },
        { state: 'attempting' },
        { state: 'ambiguous' },
        { state: 'delivered', receipt: { provider: 'lark', disposition: 'discarded', reason: 'message_update_expired' } },
        { state: 'delivered', receipt: { kind: 'abandoned', reason: 'retry window exhausted' } },
      ] as const) {
        outboxSpy.mockImplementation(async id =>
          id === cardOutboxId ? { ...persistedCardOutbox!, ...candidate } : readOutbox(id));
        const waiting = runtime.busyCloseToastBeforeAck(first.control.operationId, 50);
        await vi.advanceTimersByTimeAsync(51);
        await expect(waiting).resolves.toBeUndefined();
      }
      outboxSpy.mockImplementation(async id => id === cardOutboxId ? undefined : readOutbox(id));
      const waiting = runtime.busyCloseToastBeforeAck(first.control.operationId, 50);
      await vi.advanceTimersByTimeAsync(51);
      await expect(waiting).resolves.toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
    outboxSpy.mockImplementation(async id =>
      id === cardOutboxId ? {
        ...persistedCardOutbox!,
        state: 'delivered' as const,
        receipt: { provider: 'lark', operation: 'update', targetId: 'om_card' },
      } : readOutbox(id));
    await expect(runtime.busyCloseToastBeforeAck(first.control.operationId))
      .resolves.toContain(t('card.close_busy.refresh_toast', undefined, 'zh'));
    outboxSpy.mockRestore();

    const stuckRead = vi.spyOn(store, 'readControlOperation')
      .mockImplementation(() => new Promise(() => {}));
    vi.useFakeTimers();
    try {
      const waiting = runtime.busyCloseToastBeforeAck(first.control.operationId, 40);
      await vi.advanceTimersByTimeAsync(41);
      await expect(waiting).resolves.toBeUndefined();
    } finally {
      vi.useRealTimers();
      stuckRead.mockRestore();
    }

    await run(control('close', {}, 'close_busy_second'));
    expect(guardCloseEffect).toHaveBeenCalledTimes(2);
    expect(closeSession).not.toHaveBeenCalled();

    active!.lastScreenStatus = 'idle';
    active!.backgroundTaskCount = undefined;
    active!.pendingPrompt = undefined;
    const legacyCancel = control('close', { busy_close_cancel: '1' }, 'legacy_busy_cancel_idle');
    await expect(runtime.authorizeBeforeAck(legacyCancel.data)).resolves.toBe(true);
    await run(legacyCancel);
    expect(closeSession).not.toHaveBeenCalled();
    expect(guardCloseEffect).toHaveBeenCalledTimes(2);
    expect(canonicalPrimarySession(await store.readSession('om_root::cli_test'))?.status).toBe('active');

    const confirmed = control('close', { confirm_busy: '1' }, 'close_busy_confirmed');
    await expect(runtime.authorizeBeforeAck(confirmed.data)).resolves.toBe(true);
    expect(await run(confirmed)).toBe('{"header":{"title":"closed"}}');
    expect(closeSession).toHaveBeenCalledOnce();
    expect(guardCloseEffect).toHaveBeenCalledTimes(2);
    expect(canonicalPrimarySession(await store.readSession('om_root::cli_test'))?.status).toBe('closed');
    await facade.stop();
    await store.close();
  });

  it('re-checks after the closed-card await when a new admission arrives before the close effect', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-control-runtime-busy-race-'));
    tempDirs.push(dir);
    const store = new SqliteDurableCoordinationStore(join(dir, 'coordination.db'), { now: () => 10 });
    const facade = createDurableSessionFacade({ store, ownerId: 'session-owner' });
    let persisted = session();
    let active: DaemonSession | undefined = {
      session: persisted,
      larkAppId: 'cli_test',
      chatId: 'oc_chat',
      streamCardId: 'om_card',
      worker: { killed: false },
      workerReady: true,
      lastScreenStatus: 'idle',
    } as DaemonSession;
    await admitDurableLarkSession({ facade, message: message(), session: persisted });
    const closeSession = vi.fn(async () => {
      persisted = { ...persisted, status: 'closed' };
      active = undefined;
      return { ok: true, outcome: 'closed' as const };
    });
    const closedCardStarted = Promise.withResolvers<void>();
    const closedCardRelease = Promise.withResolvers<string>();
    const runtime = createDurableLarkSessionControlRuntime({
      larkAppId: 'cli_test',
      privateCard: false,
      store,
      facade: () => facade,
      listActiveSessions: () => active ? [active] : [],
      findActiveSession: () => active,
      listPersistedSessions: () => [persisted],
      getPersistedSession: () => persisted,
      materializeClosedSession: value => value,
      canOperate: () => true,
      closeSession,
      resumeSession: async () => ({ ok: false, error: 'not_closed' }),
      buildClosedCard: () => {
        closedCardStarted.resolve();
        return closedCardRelease.promise;
      },
      buildActiveCard: activeStatusCard,
      guardCloseEffect: (_sessionId, effect) => guardCloseEffectWithBusyConfirmation(
        () => active,
        effect,
        action => tryWithBotTurnMutation('cli_test', SESSION_CLOSE_ADMISSION_TIMEOUT_MS, action),
      ),
      closeResidualText: () => 'residual',
      closeRefusedText: error => error,
      resumeRefusedText: error => error,
      now: () => 10,
    });
    const dispatch = createDurableSessionControlDispatch({
      store,
      sessionOwnerId: facade.ownerId,
      resolve: runtime.resolve,
    });
    const input = control('close', {}, 'close_busy_admission_race');
    const running = dispatch(input.control, {
      claim: input.claim,
      signal: new AbortController().signal,
    });
    await closedCardStarted.promise;
    await withBotTurnAdmission('cli_test', () => {
      active!.lastScreenStatus = 'working';
    });
    closedCardRelease.resolve('{"header":{"title":"closed"}}');
    await expect(running).resolves.toEqual({ kind: 'settled' });

    expect(closeSession).not.toHaveBeenCalled();
    expect(canonicalPrimarySession(await store.readSession('om_root::cli_test'))?.status).toBe('active');
    const digest = createHash('sha256').update(input.control.operationId).digest('hex');
    const output = await store.readOutbox(`control_update_${digest}`);
    const card = JSON.parse(parseDurableLarkOutboxRecord(output!).content);
    const close = card.elements.find((element: any) => element.tag === 'action')
      .actions.find((button: any) => button.value?.action === 'close');
    expect(close.value.confirm_busy).toBe('1');
    expect(close.confirm.text.content).toContain(t('card.close_busy.reason_main', undefined, 'zh'));
    await facade.stop();
    await store.close();
  });

  it('authorizes on the shared canonical Session when ingress and owner are different Pods', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-control-cross-pod-auth-'));
    tempDirs.push(dir);
    const store = new SqliteDurableCoordinationStore(join(dir, 'coordination.db'), { now: () => 10 });
    const facade = createDurableSessionFacade({ store, ownerId: 'session-owner' });
    await admitDurableLarkSession({ facade, message: message(), session: session() });
    const runtime = createDurableLarkSessionControlRuntime({
      larkAppId: 'cli_test',
      privateCard: false,
      store,
      facade: () => facade,
      listActiveSessions: () => [],
      findActiveSession: () => undefined,
      listPersistedSessions: () => [],
      getPersistedSession: () => undefined,
      materializeClosedSession: value => value,
      canOperate: () => true,
      closeSession: async () => ({ ok: false, error: 'not local' }),
      resumeSession: async () => ({ ok: false, error: 'not local' }),
      buildClosedCard: () => 'closed',
      buildActiveCard: () => 'active',
      resumeRefusedText: error => error,
    });

    expect(await runtime.authorizeBeforeAck(control().data)).toBe(true);
    expect(runtime.ownedPartitionKeys()).toEqual([]);
    await facade.stop();
    await store.close();
  });

  // #2062 F3: what the owner's card handler returned decides whether the
  // durable result carries a card for the outbox. A raw or shaped card is the
  // callback response the receiving replica never sent, so it must be
  // delivered; `{ toast }` means the handler already queued its own PATCH, and
  // a second outbox update would write the same message twice. A refusal
  // (mode unchanged) settles without retrying (F2).
  const rawCard = { config: { wide_screen_mode: true }, elements: [{ tag: 'markdown', content: 'screen' }] };
  it.each([
    { shape: 'raw card', reply: rawCard, applies: true, outbox: true },
    { shape: 'shaped raw card', reply: { card: { type: 'raw', data: rawCard } }, applies: true, outbox: true },
    { shape: 'toast (PATCH already queued)', reply: { toast: { type: 'info', content: 'ok' } }, applies: true, outbox: false },
    { shape: 'refusal (undefined, mode unchanged)', reply: undefined, applies: false, outbox: false },
  ])('settles a display target on the live owner once — handler reply: $shape', async ({ reply, applies, outbox }) => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-control-display-owner-'));
    tempDirs.push(dir);
    const store = new SqliteDurableCoordinationStore(join(dir, 'coordination.db'), { now: () => 10 });
    const facade = createDurableSessionFacade({ store, ownerId: 'session-owner' });
    const persisted = session();
    const active = {
      session: persisted,
      larkAppId: 'cli_test',
      chatId: 'oc_chat',
      streamCardId: 'om_card',
      displayMode: 'hidden',
    } as DaemonSession;
    await admitDurableLarkSession({ facade, message: message(), session: persisted });
    const handlePresentationControl = vi.fn(async () => {
      if (applies) active.displayMode = 'screenshot';
      return reply;
    });
    const runtime = createDurableLarkSessionControlRuntime({
      larkAppId: 'cli_test',
      privateCard: false,
      store,
      facade: () => facade,
      listActiveSessions: () => [active],
      findActiveSession: () => active,
      listPersistedSessions: () => [persisted],
      getPersistedSession: () => persisted,
      materializeClosedSession: value => value,
      canOperate: () => true,
      closeSession: async () => ({ ok: false, error: 'not called' }),
      resumeSession: async () => ({ ok: false, error: 'not called' }),
      handlePresentationControl,
      buildClosedCard: () => 'closed',
      buildActiveCard: ds => JSON.stringify({ mode: ds.displayMode }),
      closeResidualText: () => 'residual',
      closeRefusedText: () => 'refused',
      resumeRefusedText: () => 'resume-refused',
    });
    const input = displayControl();
    expect(await runtime.authorizeBeforeAck(input.data)).toBe(true);
    const dispatch = createDurableSessionControlDispatch({
      store,
      sessionOwnerId: facade.ownerId,
      resolve: runtime.resolve,
    });
    await expect(dispatch(input.control, {
      claim: input.claim,
      signal: new AbortController().signal,
    })).resolves.toEqual({ kind: 'settled' });
    expect(handlePresentationControl).toHaveBeenCalledOnce();
    expect(active.displayMode).toBe(applies ? 'screenshot' : 'hidden');
    const canonical = parseDurablePrimarySessionRecord((await store.readSession('om_root::cli_test'))!);
    expect(canonical.controls.at(-1)).toMatchObject({
      action: 'toggle_display',
      result: applies
        ? { status: 'active', displayMode: 'screenshot' }
        : { status: 'active', applied: false, displayMode: 'hidden' },
    });
    const digest = createHash('sha256').update(input.control.operationId).digest('hex');
    const update = await store.readOutbox(`control_update_${digest}`);
    if (outbox) {
      expect(parseDurableLarkOutboxRecord(update!)).toMatchObject({
        target: { kind: 'update', messageId: 'om_card' },
        msgType: 'interactive',
      });
    } else {
      expect(update).toBeUndefined();
    }
    await facade.stop();
    await store.close();
  });

  it('runs a post-ACK continuation the owner handler returned for a display target', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-control-display-afterack-'));
    tempDirs.push(dir);
    const store = new SqliteDurableCoordinationStore(join(dir, 'coordination.db'), { now: () => 10 });
    const facade = createDurableSessionFacade({ store, ownerId: 'session-owner' });
    const persisted = session();
    const active = {
      session: persisted, larkAppId: 'cli_test', chatId: 'oc_chat',
      streamCardId: 'om_card', displayMode: 'hidden',
    } as DaemonSession;
    await admitDurableLarkSession({ facade, message: message(), session: persisted });
    const afterAck = vi.fn(async () => undefined);
    const runtime = createDurableLarkSessionControlRuntime({
      larkAppId: 'cli_test',
      privateCard: false,
      store,
      facade: () => facade,
      listActiveSessions: () => [active],
      findActiveSession: () => active,
      listPersistedSessions: () => [persisted],
      getPersistedSession: () => persisted,
      materializeClosedSession: value => value,
      canOperate: () => true,
      closeSession: async () => ({ ok: false, error: 'not called' }),
      resumeSession: async () => ({ ok: false, error: 'not called' }),
      handlePresentationControl: async () => {
        active.displayMode = 'screenshot';
        return { toast: { type: 'info', content: 'ok' }, afterAck };
      },
      buildClosedCard: () => 'closed',
      buildActiveCard: ds => JSON.stringify({ mode: ds.displayMode }),
      closeResidualText: () => 'residual',
      closeRefusedText: () => 'refused',
      resumeRefusedText: () => 'resume-refused',
    });
    const input = displayControl();
    const dispatch = createDurableSessionControlDispatch({
      store,
      sessionOwnerId: facade.ownerId,
      resolve: runtime.resolve,
    });
    await expect(dispatch(input.control, {
      claim: input.claim,
      signal: new AbortController().signal,
    })).resolves.toEqual({ kind: 'settled' });
    expect(afterAck).toHaveBeenCalledOnce();
    await facade.stop();
    await store.close();
  });

  it('materializes a canonical closed Session on a fresh replica before resolving resume', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-control-canonical-resume-'));
    tempDirs.push(dir);
    const store = new SqliteDurableCoordinationStore(join(dir, 'coordination.db'), { now: () => 10 });
    const facade = createDurableSessionFacade({ store, ownerId: 'session-owner' });
    const canonicalClosed = session({
      status: 'closed',
      closedAt: '2026-10-09T00:01:00.000Z',
      remoteBackendState: {
        version: 1,
        provider: 'test-runner',
        generation: 2,
        agentThreadId: 'thread-1',
      },
    });
    let persisted: Session | undefined;
    await admitDurableLarkSession({ facade, message: message(), session: canonicalClosed });
    const materializeClosedSession = vi.fn((value: Session) => {
      persisted = structuredClone(value);
      return persisted;
    });
    const resumeSession = vi.fn(async () => ({
      ok: false as const,
      error: 'anchor_occupied',
      activeSessionId: 'session-other',
    }));
    const runtime = createDurableLarkSessionControlRuntime({
      larkAppId: 'cli_test',
      privateCard: false,
      store,
      facade: () => facade,
      listActiveSessions: () => [],
      findActiveSession: () => undefined,
      listPersistedSessions: () => persisted ? [persisted] : [],
      getPersistedSession: () => persisted,
      materializeClosedSession,
      canOperate: () => true,
      closeSession: async () => ({ ok: false, error: 'not active' }),
      resumeSession,
      buildClosedCard: () => 'closed',
      buildActiveCard: () => 'active',
      resumeRefusedText: error => error,
    });
    expect(runtime.ownedPartitionKeys()).toEqual([]);
    const input = control('resume');
    const dispatch = createDurableSessionControlDispatch({
      store,
      sessionOwnerId: facade.ownerId,
      resolve: runtime.resolve,
    });

    await expect(dispatch(input.control, {
      claim: input.claim,
      signal: new AbortController().signal,
    })).resolves.toEqual({ kind: 'settled' });
    expect(materializeClosedSession).toHaveBeenCalledOnce();
    expect(resumeSession).toHaveBeenCalledWith('session-1');
    expect(runtime.ownedPartitionKeys()).toEqual([
      'lark-session-control:cli_test:interactive:session-1',
    ]);
    const canonical = await store.readSession('om_root::cli_test');
    expect(parseDurablePrimarySessionRecord(canonical!)).toMatchObject({
      session: { status: 'closed' },
      controls: [{ action: 'resume', result: { applied: false, error: 'anchor_occupied' } }],
    });
    await facade.stop();
    await store.close();
  });

  it('does not resume a target that became active while its card was building', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-control-resume-stale-card-'));
    tempDirs.push(dir);
    const store = new SqliteDurableCoordinationStore(join(dir, 'coordination.db'), { now: () => 10 });
    const facade = createDurableSessionFacade({ store, ownerId: 'session-owner' });
    await admitDurableLarkSession({ facade, message: message(), session: session({
      status: 'closed', closedAt: '2026-10-09T00:01:00.000Z',
    }) });
    let persisted: Session | undefined;
    let releaseCard!: () => void;
    let markCardStarted!: () => void;
    const cardStarted = new Promise<void>(resolve => { markCardStarted = resolve; });
    const card = new Promise<string>(resolve => { releaseCard = () => resolve('closed'); });
    const buildClosedCard = vi.fn(() => {
      markCardStarted();
      return card;
    });
    const resumeSession = vi.fn(async () => ({ ok: false as const, error: 'must_not_run' }));
    const runtime = createDurableLarkSessionControlRuntime({
      larkAppId: 'cli_test', privateCard: false, store, facade: () => facade,
      listActiveSessions: () => [], findActiveSession: () => undefined,
      listPersistedSessions: () => persisted ? [persisted] : [], getPersistedSession: () => persisted,
      materializeClosedSession: value => { persisted = structuredClone(value); return persisted; },
      canOperate: () => true,
      closeSession: async () => ({ ok: false, error: 'not active' }),
      resumeSession, buildClosedCard, buildActiveCard: () => 'active', resumeRefusedText: error => error,
    });
    const input = control('resume');
    const resolved = await runtime.resolve(input.control, { claim: input.claim, signal: new AbortController().signal });
    expect(buildClosedCard).not.toHaveBeenCalled();
    if (resolved.kind !== 'target') throw new Error(`unexpected resolution: ${resolved.kind}`);

    const executing = resolved.target.execute(new AbortController().signal);
    await cardStarted;
    persisted = { ...persisted!, status: 'active' };
    await admitDurableLarkSession({ facade, message: message(), session: session({ status: 'active' }) });
    releaseCard();
    await expect(executing).resolves.toEqual({ kind: 'not_applied', error: 'resume target changed before effect' });
    expect(resumeSession).not.toHaveBeenCalled();
    await facade.stop();
    await store.close();
  });

  it.each(['close', 'resume'] as const)('aborts %s without side effects when the claim dies during card building', async action => {
    const dir = mkdtempSync(join(tmpdir(), `botmux-control-${action}-abort-card-`));
    tempDirs.push(dir);
    const store = new SqliteDurableCoordinationStore(join(dir, 'coordination.db'), { now: () => 10 });
    const facade = createDurableSessionFacade({ store, ownerId: 'session-owner' });
    const canonical = session({
      status: action === 'close' ? 'active' : 'closed',
      ...(action === 'resume' ? { closedAt: '2026-10-09T00:01:00.000Z' } : {}),
    });
    await admitDurableLarkSession({ facade, message: message(), session: canonical });
    const live = action === 'close' ? { session: canonical, streamCardId: 'om_card' } as DaemonSession : undefined;
    let persisted: Session | undefined = action === 'close' ? structuredClone(canonical) : undefined;
    let releaseCard!: () => void;
    let markCardStarted!: () => void;
    const cardStarted = new Promise<void>(resolve => { markCardStarted = resolve; });
    const card = new Promise<string>(resolve => { releaseCard = () => resolve('closed'); });
    const buildClosedCard = vi.fn(() => { markCardStarted(); return card; });
    const closeSession = vi.fn(async () => ({ ok: true as const }));
    const resumeSession = vi.fn(async () => ({ ok: false as const, error: 'must_not_run' }));
    const runtime = createDurableLarkSessionControlRuntime({
      larkAppId: 'cli_test', privateCard: false, store, facade: () => facade,
      listActiveSessions: () => live ? [live] : [], findActiveSession: () => live,
      listPersistedSessions: () => persisted ? [persisted] : [], getPersistedSession: () => persisted,
      materializeClosedSession: value => { persisted = structuredClone(value); return persisted; },
      canOperate: () => true, closeSession, resumeSession,
      buildClosedCard, buildActiveCard: () => 'active', resumeRefusedText: error => error,
    });
    const input = control(action);
    const resolved = await runtime.resolve(input.control, { claim: input.claim, signal: new AbortController().signal });
    if (resolved.kind !== 'target') throw new Error(`unexpected resolution: ${resolved.kind}`);
    const controller = new AbortController();
    const executing = resolved.target.execute(controller.signal);
    await cardStarted;
    controller.abort(new Error('lease lost'));
    releaseCard();

    await expect(executing).resolves.toEqual({ kind: 'not_applied', error: 'control claim aborted before effect' });
    expect(action === 'close' ? closeSession : resumeSession).not.toHaveBeenCalled();
    await expect(resolved.target.reconcile(controller.signal)).rejects.toThrow('lease lost');
    await facade.stop();
    await store.close();
  });

  it('aborts resume during the post-card canonical read without calling resumeSession', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-control-resume-abort-read-'));
    tempDirs.push(dir);
    const store = new SqliteDurableCoordinationStore(join(dir, 'coordination.db'), { now: () => 10 });
    const facade = createDurableSessionFacade({ store, ownerId: 'session-owner' });
    await admitDurableLarkSession({ facade, message: message(), session: session({
      status: 'closed', closedAt: '2026-10-09T00:01:00.000Z',
    }) });
    let persisted: Session | undefined;
    const resumeSession = vi.fn(async () => ({ ok: false as const, error: 'must_not_run' }));
    const runtime = createDurableLarkSessionControlRuntime({
      larkAppId: 'cli_test', privateCard: false, store, facade: () => facade,
      listActiveSessions: () => [], findActiveSession: () => undefined,
      listPersistedSessions: () => persisted ? [persisted] : [], getPersistedSession: () => persisted,
      materializeClosedSession: value => { persisted = structuredClone(value); return persisted; },
      canOperate: () => true, closeSession: async () => ({ ok: false, error: 'not active' }),
      resumeSession, buildClosedCard: () => 'closed', buildActiveCard: () => 'active', resumeRefusedText: error => error,
    });
    const input = control('resume');
    const resolved = await runtime.resolve(input.control, { claim: input.claim, signal: new AbortController().signal });
    if (resolved.kind !== 'target') throw new Error(`unexpected resolution: ${resolved.kind}`);
    let releaseRead!: (record: Awaited<ReturnType<typeof store.readSession>>) => void;
    let markReadStarted!: () => void;
    const readStarted = new Promise<void>(resolve => { markReadStarted = resolve; });
    const read = new Promise<Awaited<ReturnType<typeof store.readSession>>>(resolve => { releaseRead = resolve; });
    const readSpy = vi.spyOn(store, 'readSession').mockImplementationOnce(() => { markReadStarted(); return read; });
    const controller = new AbortController();
    const executing = resolved.target.execute(controller.signal);
    await readStarted;
    controller.abort(new Error('lease lost during canonical read'));
    const canonicalRecord = await store.readSession('om_root::cli_test');
    readSpy.mockRestore();
    releaseRead(canonicalRecord);

    await expect(executing).resolves.toEqual({ kind: 'not_applied', error: 'control claim aborted before effect' });
    expect(resumeSession).not.toHaveBeenCalled();
    await facade.stop();
    await store.close();
  });

  it('settles a safe resume refusal once and delivers a durable notice', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-control-runtime-refusal-'));
    tempDirs.push(dir);
    const store = new SqliteDurableCoordinationStore(join(dir, 'coordination.db'), { now: () => 10 });
    const facade = createDurableSessionFacade({ store, ownerId: 'session-owner' });
    const persisted = session({ status: 'closed', closedAt: '2026-10-09T00:01:00.000Z' });
    await admitDurableLarkSession({ facade, message: message(), session: persisted });
    const runtime = createDurableLarkSessionControlRuntime({
      larkAppId: 'cli_test',
      privateCard: false,
      store,
      facade: () => facade,
      listActiveSessions: () => [],
      findActiveSession: () => undefined,
      listPersistedSessions: () => [persisted],
      getPersistedSession: () => persisted,
      materializeClosedSession: value => value,
      canOperate: () => true,
      closeSession: async () => ({ ok: false, error: 'not active' }),
      resumeSession: async () => ({
        ok: false,
        error: 'anchor_occupied',
        activeSessionId: 'session-other',
      }),
      buildClosedCard: () => 'closed',
      buildActiveCard: () => 'active',
      closeResidualText: residual => `residual:${residual.taskId}`,
      closeRefusedText: (error, taskId) => `refused:${error}:${taskId}`,
      resumeRefusedText: (error, activeSessionId) => `${error}:${activeSessionId}`,
      now: () => 10,
    });
    const input = control('resume');
    const dispatch = createDurableSessionControlDispatch({
      store,
      sessionOwnerId: facade.ownerId,
      resolve: runtime.resolve,
    });

    await expect(dispatch(input.control, {
      claim: input.claim,
      signal: new AbortController().signal,
    })).resolves.toEqual({ kind: 'settled' });
    const canonical = await store.readSession('om_root::cli_test');
    expect(parseDurablePrimarySessionRecord(canonical!)).toMatchObject({
      session: { status: 'closed' },
      controls: [{ action: 'resume', result: { applied: false, error: 'anchor_occupied' } }],
    });
    const digest = createHash('sha256').update(input.control.operationId).digest('hex');
    expect(parseDurableLarkOutboxRecord((await store.readOutbox(`control_notice_${digest}`))!))
      .toMatchObject({
        target: { kind: 'reply', messageId: 'om_root', replyInThread: true },
        content: 'anchor_occupied:session-other',
      });
    expect(parseDurableLarkOutboxRecord((await store.readOutbox(`control_update_${digest}`))!))
      .toMatchObject({
        target: { kind: 'update', messageId: 'om_card' },
        content: 'closed',
      });
    await facade.stop();
    await store.close();
  });

  it('waits for expected remote readiness without marking the operation ambiguous, then settles rollback', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-control-runtime-recovery-rollback-'));
    tempDirs.push(dir);
    let now = 10;
    const store = new SqliteDurableCoordinationStore(join(dir, 'coordination.db'), { now: () => now });
    const facade = createDurableSessionFacade({ store, ownerId: 'session-owner' });
    const closed = session({
      status: 'closed',
      closedAt: '2026-10-09T00:01:00.000Z',
      remoteBackendState: {
        version: 1,
        provider: 'test-runner',
        generation: 2,
        agentThreadId: 'thread-1',
      },
    });
    let persisted = closed;
    let active: DaemonSession | undefined;
    await admitDurableLarkSession({ facade, message: message(), session: closed });
    const resumeSession = vi.fn(async () => {
      persisted = { ...closed, status: 'active', closedAt: undefined };
      active = {
        session: persisted,
        larkAppId: 'cli_test',
        chatId: 'oc_chat',
        streamCardId: 'om_card',
      } as DaemonSession;
      return { ok: true as const, ds: active, recoveryPending: true as const };
    });
    const runtime = createDurableLarkSessionControlRuntime({
      larkAppId: 'cli_test',
      privateCard: false,
      store,
      facade: () => facade,
      listActiveSessions: () => active ? [active] : [],
      findActiveSession: () => active,
      listPersistedSessions: () => [persisted],
      getPersistedSession: () => persisted,
      materializeClosedSession: value => value,
      canOperate: () => true,
      closeSession: async () => ({ ok: false, error: 'not active' }),
      resumeSession,
      buildClosedCard: () => 'closed',
      buildActiveCard: () => 'active',
      resumeRefusedText: error => error,
      resumeReadinessPollMs: 100,
      resumeReadinessStabilityMs: 0,
      resumeReadinessTimeoutMs: 1_000,
      now: () => now,
      wait: async ms => {
        now += ms;
        persisted = closed;
        active = undefined;
      },
    });
    const input = control('resume');
    const dispatch = createDurableSessionControlDispatch({
      store,
      sessionOwnerId: facade.ownerId,
      resolve: runtime.resolve,
    });

    await expect(dispatch(input.control, {
      claim: input.claim,
      signal: new AbortController().signal,
    })).resolves.toEqual({ kind: 'settled' });
    expect(resumeSession).toHaveBeenCalledOnce();
    const canonical = await store.readSession('om_root::cli_test');
    expect(parseDurablePrimarySessionRecord(canonical!)).toMatchObject({
      session: { status: 'closed' },
      controls: [{
        action: 'resume',
        result: { status: 'closed', applied: false, error: 'resume_start_failed' },
      }],
    });
    const operation = await store.readControlOperation(input.control.operationId);
    expect(operation).toMatchObject({
      state: 'completed',
      attempts: 1,
      result: { status: 'closed', applied: false, error: 'resume_start_failed' },
    });
    const digest = createHash('sha256').update(input.control.operationId).digest('hex');
    expect(parseDurableLarkOutboxRecord((await store.readOutbox(`control_notice_${digest}`))!))
      .toMatchObject({ content: 'resume_start_failed' });
    expect(parseDurableLarkOutboxRecord((await store.readOutbox(`control_update_${digest}`))!))
      .toMatchObject({
        target: { kind: 'update', messageId: 'om_card' },
        content: 'closed',
      });
    await facade.stop();
    await store.close();
  });

  it('rolls an active resume projection back to the closed card when readiness flickers before 750ms', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-control-runtime-recovery-flicker-'));
    tempDirs.push(dir);
    let now = 10;
    const store = new SqliteDurableCoordinationStore(join(dir, 'coordination.db'), { now: () => now });
    const facade = createDurableSessionFacade({ store, ownerId: 'session-owner' });
    const closed = session({
      status: 'closed',
      closedAt: '2026-10-09T00:01:00.000Z',
      remoteBackendState: {
        version: 1,
        provider: 'test-runner',
        generation: 2,
        agentThreadId: 'thread-1',
      },
    });
    let persisted = closed;
    let active: DaemonSession | undefined;
    await admitDurableLarkSession({ facade, message: message(), session: closed });
    const resumeSession = vi.fn(async () => {
      persisted = {
        ...closed,
        status: 'active',
        closedAt: undefined,
        remoteBackendState: {
          version: 1,
          provider: 'test-runner',
          generation: 3,
          remoteSessionId: 'compute-2',
          agentThreadId: 'thread-1',
        },
      };
      active = {
        session: persisted,
        larkAppId: 'cli_test',
        chatId: 'oc_chat',
        streamCardId: 'om_card',
        suppressRecoveryCard: true,
        worker: { killed: false },
        workerReady: true,
      } as DaemonSession;
      return { ok: true as const, ds: active, recoveryPending: true as const };
    });
    const runtime = createDurableLarkSessionControlRuntime({
      larkAppId: 'cli_test',
      privateCard: false,
      store,
      facade: () => facade,
      listActiveSessions: () => active ? [active] : [],
      findActiveSession: () => active,
      listPersistedSessions: () => [persisted],
      getPersistedSession: () => persisted,
      materializeClosedSession: value => value,
      canOperate: () => true,
      closeSession: async () => ({ ok: false, error: 'not active' }),
      resumeSession,
      isResumeReady: ds => !!ds.worker && !ds.worker.killed && ds.workerReady === true,
      buildClosedCard: () => 'closed',
      buildActiveCard: () => 'active',
      resumeRefusedText: error => error,
      resumeReadinessPollMs: 100,
      resumeReadinessStabilityMs: 750,
      resumeReadinessTimeoutMs: 2_000,
      now: () => now,
      wait: async ms => {
        now += ms;
        if (now >= 310) {
          persisted = closed;
          active = undefined;
        }
      },
    });
    const input = control('resume');
    const dispatch = createDurableSessionControlDispatch({
      store,
      sessionOwnerId: facade.ownerId,
      resolve: runtime.resolve,
    });

    await expect(dispatch(input.control, {
      claim: input.claim,
      signal: new AbortController().signal,
    })).resolves.toEqual({ kind: 'settled' });
    expect(now).toBe(310);
    expect(parseDurablePrimarySessionRecord((await store.readSession('om_root::cli_test'))!))
      .toMatchObject({
        session: { status: 'closed' },
        controls: [{
          action: 'resume',
          result: { status: 'closed', applied: false, error: 'resume_start_failed' },
        }],
      });
    const digest = createHash('sha256').update(input.control.operationId).digest('hex');
    expect(parseDurableLarkOutboxRecord((await store.readOutbox(`control_update_${digest}`))!))
      .toMatchObject({ content: 'closed' });
    await facade.stop();
    await store.close();
  });

  it('waits for host readiness after the provider generation advances, then requires stability', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-control-runtime-recovery-ready-'));
    tempDirs.push(dir);
    let now = 10;
    const store = new SqliteDurableCoordinationStore(join(dir, 'coordination.db'), { now: () => now });
    const facade = createDurableSessionFacade({ store, ownerId: 'session-owner' });
    const closed = session({
      status: 'closed',
      closedAt: '2026-10-09T00:01:00.000Z',
      remoteBackendState: {
        version: 1,
        provider: 'test-runner',
        generation: 2,
        agentThreadId: 'thread-1',
      },
    });
    let persisted = closed;
    let active: DaemonSession | undefined;
    await admitDurableLarkSession({ facade, message: message(), session: closed });
    const resumeSession = vi.fn(async () => {
      persisted = { ...closed, status: 'active', closedAt: undefined };
      active = {
        session: persisted,
        larkAppId: 'cli_test',
        chatId: 'oc_chat',
        streamCardId: 'om_card',
        suppressRecoveryCard: true,
        worker: { killed: false },
        workerReady: false,
      } as DaemonSession;
      return { ok: true as const, ds: active, recoveryPending: true as const };
    });
    const readinessChecks: Array<{ generation: number | undefined; workerReady: boolean | undefined }> = [];
    const runtime = createDurableLarkSessionControlRuntime({
      larkAppId: 'cli_test',
      privateCard: false,
      store,
      facade: () => facade,
      listActiveSessions: () => active ? [active] : [],
      findActiveSession: () => active,
      listPersistedSessions: () => [persisted],
      getPersistedSession: () => persisted,
      materializeClosedSession: value => value,
      canOperate: () => true,
      closeSession: async () => ({ ok: false, error: 'not active' }),
      resumeSession,
      isResumeReady: ds => {
        readinessChecks.push({
          generation: ds.session.remoteBackendState?.generation,
          workerReady: ds.workerReady,
        });
        return !!ds.worker && !ds.worker.killed && ds.workerReady === true;
      },
      buildClosedCard: () => 'closed',
      buildActiveCard: () => 'active',
      resumeRefusedText: error => error,
      resumeReadinessPollMs: 100,
      resumeReadinessStabilityMs: 200,
      resumeReadinessTimeoutMs: 1_000,
      now: () => now,
      wait: async ms => {
        now += ms;
        if (now >= 110 && active && active.session.remoteBackendState?.generation === 2) {
          persisted = {
            ...persisted,
            remoteBackendState: {
              version: 1,
              provider: 'test-runner',
              generation: 3,
              remoteSessionId: 'compute-2',
              agentThreadId: 'thread-1',
            },
          };
          active = { ...active, session: persisted };
        }
        if (now >= 310 && active && active.workerReady !== true) {
          active = { ...active, workerReady: true };
        }
      },
    });
    const input = control('resume');
    const dispatch = createDurableSessionControlDispatch({
      store,
      sessionOwnerId: facade.ownerId,
      resolve: runtime.resolve,
    });

    await expect(dispatch(input.control, {
      claim: input.claim,
      signal: new AbortController().signal,
    })).resolves.toEqual({ kind: 'settled' });
    expect(resumeSession).toHaveBeenCalledOnce();
    const canonical = await store.readSession('om_root::cli_test');
    expect(parseDurablePrimarySessionRecord(canonical!)).toMatchObject({
      session: {
        status: 'active',
        remoteBackendState: { generation: 3, remoteSessionId: 'compute-2' },
      },
      controls: [{ action: 'resume', result: { status: 'active' } }],
    });
    const operation = await store.readControlOperation(input.control.operationId);
    expect(operation).toMatchObject({ state: 'completed', attempts: 1 });
    expect(readinessChecks).toContainEqual({ generation: 3, workerReady: false });
    expect(readinessChecks).toContainEqual({ generation: 3, workerReady: true });
    expect(now).toBe(510);
    expect(active?.suppressRecoveryCard).toBeUndefined();
    const digest = createHash('sha256').update(input.control.operationId).digest('hex');
    expect(parseDurableLarkOutboxRecord((await store.readOutbox(`control_update_${digest}`))!))
      .toMatchObject({ content: 'active' });
    await facade.stop();
    await store.close();
  });

  it('refreshes the active card at canonical resume commit so a deadline expiring in the readiness-to-commit window reaches the outbox', async () => {
    // Regression for PR #4093 review blocker: the remote-rebuild readiness
    // snapshot is built before the canonical commit clears
    // suppressRecoveryCard. A usage-limit deadline can become ready inside that
    // window; the suppressed timer patch is intentionally dropped, so the
    // commit must rebuild the projection before enqueueing the outbox card.
    const dir = mkdtempSync(join(tmpdir(), 'botmux-control-runtime-resume-deadline-window-'));
    tempDirs.push(dir);
    let now = 10;
    const store = new SqliteDurableCoordinationStore(join(dir, 'coordination.db'), { now: () => now });
    const facade = createDurableSessionFacade({ store, ownerId: 'session-owner' });
    const closed = session({
      status: 'closed',
      closedAt: '2026-10-09T00:01:00.000Z',
      remoteBackendState: {
        version: 1,
        provider: 'test-runner',
        generation: 2,
        agentThreadId: 'thread-1',
      },
    });
    let persisted: Session = closed;
    let active: DaemonSession | undefined;
    await admitDurableLarkSession({ facade, message: message(), session: closed });
    const resumeSession = vi.fn(async () => {
      persisted = {
        ...closed,
        status: 'active',
        closedAt: undefined,
        remoteBackendState: {
          version: 1,
          provider: 'test-runner',
          generation: 3,
          remoteSessionId: 'compute-2',
          agentThreadId: 'thread-1',
        },
        usageLimit: {
          limited: true,
          kind: 'usage',
          retryReady: false,
          retryAtMs: 9999,
          retryLabel: '15:05',
        },
      };
      active = {
        session: persisted,
        larkAppId: 'cli_test',
        chatId: 'oc_chat',
        streamCardId: 'om_card',
        suppressRecoveryCard: true,
        worker: { killed: false },
        workerReady: true,
        usageLimit: persisted.usageLimit,
      } as DaemonSession;
      return { ok: true as const, ds: active, recoveryPending: true as const };
    });
    let activeCardCalls = 0;
    const buildActiveCard = vi.fn((ds: DaemonSession) => {
      activeCardCalls += 1;
      if (activeCardCalls === 1) {
        // The readiness snapshot is captured while the deadline is still
        // pending; model the deadline flipping right after that snapshot.
        if (ds.usageLimit) ds.usageLimit = { ...ds.usageLimit, retryReady: true };
        return JSON.stringify({ projection: 'readiness-snapshot', retryReady: false });
      }
      return JSON.stringify({
        projection: 'commit-refresh',
        retryReady: ds.usageLimit?.retryReady === true,
      });
    });
    const runtime = createDurableLarkSessionControlRuntime({
      larkAppId: 'cli_test',
      privateCard: false,
      store,
      facade: () => facade,
      listActiveSessions: () => active ? [active] : [],
      findActiveSession: () => active,
      listPersistedSessions: () => [persisted],
      getPersistedSession: () => persisted,
      materializeClosedSession: value => value,
      canOperate: () => true,
      closeSession: async () => ({ ok: false, error: 'not active' }),
      resumeSession,
      isResumeReady: ds => !!ds.worker && !ds.worker.killed && ds.workerReady === true,
      buildClosedCard: () => 'closed',
      buildActiveCard,
      resumeRefusedText: error => error,
      resumeReadinessPollMs: 10,
      resumeReadinessStabilityMs: 0,
      resumeReadinessTimeoutMs: 1_000,
      now: () => now,
      wait: async ms => { now += ms; },
    });
    const input = control('resume');
    const dispatch = createDurableSessionControlDispatch({
      store,
      sessionOwnerId: facade.ownerId,
      resolve: runtime.resolve,
    });

    await expect(dispatch(input.control, {
      claim: input.claim,
      signal: new AbortController().signal,
    })).resolves.toEqual({ kind: 'settled' });
    expect(active?.suppressRecoveryCard).toBeUndefined();
    expect(buildActiveCard).toHaveBeenCalledTimes(2);
    const digest = createHash('sha256').update(input.control.operationId).digest('hex');
    const outbox = parseDurableLarkOutboxRecord((await store.readOutbox(`control_update_${digest}`))!);
    expect(outbox?.target).toMatchObject({ kind: 'update', messageId: 'om_card' });
    expect(outbox?.content).toContain('"projection":"commit-refresh"');
    expect(outbox?.content).toContain('"retryReady":true');
    await facade.stop();
    await store.close();
  });

  it('replays commit with drifted live card state without breaking outbox idempotency', async () => {
    // R3 blocker regression: target.commit is an idempotent dispatch contract.
    // After the first commit enqueued the deterministic control_update message,
    // a recovery replay of the same completed result may observe changed live
    // card state. The replay must reuse the stored payload bytes instead of
    // regenerating a different payload for the same outbox message id (the store
    // rejects same-id/different-hash inserts as conflict).
    const dir = mkdtempSync(join(tmpdir(), 'botmux-control-runtime-resume-commit-replay-'));
    tempDirs.push(dir);
    let now = 10;
    const store = new SqliteDurableCoordinationStore(join(dir, 'coordination.db'), { now: () => now });
    const facade = createDurableSessionFacade({ store, ownerId: 'session-owner' });
    const closed = session({
      status: 'closed',
      closedAt: '2026-10-09T00:01:00.000Z',
      remoteBackendState: {
        version: 1,
        provider: 'test-runner',
        generation: 2,
        agentThreadId: 'thread-1',
      },
    });
    let persisted: Session = closed;
    let active: DaemonSession | undefined;
    await admitDurableLarkSession({ facade, message: message(), session: closed });
    const resumeSession = vi.fn(async () => {
      persisted = {
        ...closed,
        status: 'active',
        closedAt: undefined,
        remoteBackendState: {
          version: 1,
          provider: 'test-runner',
          generation: 3,
          remoteSessionId: 'compute-2',
          agentThreadId: 'thread-1',
        },
        usageLimit: {
          limited: true,
          kind: 'usage',
          retryReady: true,
          retryAtMs: 1,
          retryLabel: '15:05',
        },
      };
      active = {
        session: persisted,
        larkAppId: 'cli_test',
        chatId: 'oc_chat',
        streamCardId: 'om_card',
        suppressRecoveryCard: true,
        worker: { killed: false },
        workerReady: true,
        usageLimit: persisted.usageLimit,
      } as DaemonSession;
      return { ok: true as const, ds: active, recoveryPending: true as const };
    });
    let cardVersion = 1;
    const buildActiveCard = vi.fn((ds: DaemonSession) => JSON.stringify({
      projection: 'active-card',
      version: cardVersion,
      retryReady: ds.usageLimit?.retryReady === true,
    }));
    const runtime = createDurableLarkSessionControlRuntime({
      larkAppId: 'cli_test',
      privateCard: false,
      store,
      facade: () => facade,
      listActiveSessions: () => active ? [active] : [],
      findActiveSession: () => active,
      listPersistedSessions: () => [persisted],
      getPersistedSession: () => persisted,
      materializeClosedSession: value => value,
      canOperate: () => true,
      closeSession: async () => ({ ok: false, error: 'not active' }),
      resumeSession,
      isResumeReady: ds => !!ds.worker && !ds.worker.killed && ds.workerReady === true,
      buildClosedCard: () => 'closed',
      buildActiveCard,
      resumeRefusedText: error => error,
      resumeReadinessPollMs: 10,
      resumeReadinessStabilityMs: 0,
      resumeReadinessTimeoutMs: 1_000,
      now: () => now,
      wait: async ms => { now += ms; },
    });
    const input = control('resume');
    const digest = createHash('sha256').update(input.control.operationId).digest('hex');
    const cardMessageId = `control_update_${digest}`;
    let replayCommit: (() => Promise<void>) | undefined;
    const dispatch = createDurableSessionControlDispatch({
      store,
      sessionOwnerId: facade.ownerId,
      resolve: async (controlClaim, context) => {
        const resolved = await runtime.resolve(controlClaim, context);
        if (resolved.kind === 'target') {
          const originalCommit = resolved.target.commit.bind(resolved.target);
          resolved.target.commit = async (result, signal) => {
            // Recovery reads the serialized operation result, not the object
            // that the first commit mutates while refreshing its cardJson.
            const replayResult = structuredClone(result);
            replayCommit = () => originalCommit(replayResult, signal);
            return originalCommit(result, signal);
          };
        }
        return resolved;
      },
    });

    await expect(dispatch(input.control, {
      claim: input.claim,
      signal: new AbortController().signal,
    })).resolves.toEqual({ kind: 'settled' });

    const firstEnvelope = parseDurableLarkOutboxRecord((await store.readOutbox(cardMessageId))!);
    expect(firstEnvelope.target).toMatchObject({ kind: 'update', messageId: 'om_card' });
    expect(firstEnvelope.content).toContain('"version":1');
    expect(firstEnvelope.content).toContain('"retryReady":true');

    // Live card state drifts before the recovery replay (deadline state and the
    // rendered projection both change). The replay must succeed and keep the
    // first committed payload byte-for-byte.
    cardVersion = 2;
    active!.usageLimit = { ...active!.usageLimit!, retryReady: false };
    await expect(replayCommit!()).resolves.toBeUndefined();

    const replayEnvelope = parseDurableLarkOutboxRecord((await store.readOutbox(cardMessageId))!);
    expect(replayEnvelope.content).toBe(firstEnvelope.content);
    expect(replayEnvelope.content).toContain('"version":1');
    expect(replayEnvelope.content).toContain('"retryReady":true');
    await facade.stop();
    await store.close();
  });

  it('replays a serialized resume result without an in-memory active session', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-control-runtime-resume-replay-no-active-'));
    tempDirs.push(dir);
    const store = new SqliteDurableCoordinationStore(join(dir, 'coordination.db'), { now: () => 10 });
    const facade = createDurableSessionFacade({ store, ownerId: 'session-owner' });
    const closed = session({
      status: 'closed',
      closedAt: '2026-10-09T00:01:00.000Z',
      remoteBackendState: {
        version: 1,
        provider: 'test-runner',
        generation: 2,
        agentThreadId: 'thread-1',
      },
    });
    let persisted: Session = closed;
    let active: DaemonSession | undefined;
    await admitDurableLarkSession({ facade, message: message(), session: closed });
    const buildActiveCard = vi.fn((ds: DaemonSession) => JSON.stringify({
      projection: 'commit-refresh',
      retryReady: ds.usageLimit?.retryReady === true,
    }));
    const runtime = createDurableLarkSessionControlRuntime({
      larkAppId: 'cli_test',
      privateCard: false,
      store,
      facade: () => facade,
      listActiveSessions: () => active ? [active] : [],
      findActiveSession: () => active,
      listPersistedSessions: () => [persisted],
      getPersistedSession: () => persisted,
      materializeClosedSession: value => value,
      canOperate: () => true,
      closeSession: async () => ({ ok: false, error: 'not active' }),
      resumeSession: async () => ({ ok: false, error: 'not_closed' }),
      buildClosedCard: () => 'closed',
      buildActiveCard,
      resumeRefusedText: error => error,
      now: () => 10,
    });
    const input = control('resume');
    const resolved = await runtime.resolve(input.control, {
      claim: input.claim,
      signal: new AbortController().signal,
    });
    if (resolved.kind !== 'target') throw new Error('expected resume target');
    persisted = {
      ...closed,
      status: 'active',
      closedAt: undefined,
      remoteBackendState: {
        version: 1,
        provider: 'test-runner',
        generation: 3,
        remoteSessionId: 'compute-2',
        agentThreadId: 'thread-1',
      },
      usageLimit: {
        limited: true,
        kind: 'usage',
        retryReady: true,
        retryAtMs: 1,
        retryLabel: '15:05',
      },
    };
    active = {
      session: persisted,
      larkAppId: 'cli_test',
      chatId: 'oc_chat',
      streamCardId: 'om_card',
      suppressRecoveryCard: true,
      worker: { killed: false },
      workerReady: true,
      usageLimit: persisted.usageLimit,
    } as DaemonSession;
    const readinessResult = {
      version: 1,
      type: 'botmux.lark.session-control-result',
      action: 'resume',
      sessionId: 'session-1',
      status: 'active',
      cardJson: JSON.stringify({ projection: 'readiness-snapshot', retryReady: false }),
    };
    // Clone before the first commit mutates its in-memory input. This is the
    // durable payload a recovery pass reads back after the first card insert.
    const serializedResult = structuredClone(readinessResult);
    await resolved.target.commit(readinessResult, new AbortController().signal, commitLease());
    expect(buildActiveCard).toHaveBeenCalledOnce();
    const digest = createHash('sha256').update(input.control.operationId).digest('hex');
    const cardMessageId = `control_update_${digest}`;
    const first = parseDurableLarkOutboxRecord((await store.readOutbox(cardMessageId))!);
    expect(first.content).toContain('"projection":"commit-refresh"');
    expect(first.content).toContain('"retryReady":true');

    // A restarted replica can have the persisted active row before its local
    // runtime owner is hydrated. Existing output still has to make the replay
    // idempotent without rebuilding from (or clearing flags on) a live object.
    active = undefined;
    await expect(resolved.target.commit(serializedResult, new AbortController().signal, commitLease()))
      .resolves.toBeUndefined();
    expect(buildActiveCard).toHaveBeenCalledOnce();
    const replayed = parseDurableLarkOutboxRecord((await store.readOutbox(cardMessageId))!);
    expect(replayed.content).toBe(first.content);
    await facade.stop();
    await store.close();
  });

  it('replays a completed resume through a fresh dispatch after canonical commit precedes outbox failure', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-control-runtime-resume-half-commit-'));
    tempDirs.push(dir);
    const store = new SqliteDurableCoordinationStore(join(dir, 'coordination.db'), { now: () => 10 });
    const facade = createDurableSessionFacade({ store, ownerId: 'session-owner' });
    const closed = session({
      status: 'closed',
      closedAt: '2026-10-09T00:01:00.000Z',
      remoteBackendState: {
        version: 1,
        provider: 'test-runner',
        generation: 2,
        agentThreadId: 'thread-1',
      },
    });
    let persisted: Session | undefined = closed;
    let active: DaemonSession | undefined;
    await admitDurableLarkSession({ facade, message: message(), session: closed });
    const resumeSession = vi.fn(async () => {
      persisted = {
        ...closed,
        status: 'active',
        closedAt: undefined,
        remoteBackendState: {
          version: 1,
          provider: 'test-runner',
          generation: 3,
          remoteSessionId: 'compute-2',
          agentThreadId: 'thread-1',
        },
        usageLimit: {
          limited: true,
          kind: 'usage',
          retryReady: false,
          retryAtMs: 9999,
          retryLabel: '15:05',
        },
      };
      active = {
        session: persisted,
        larkAppId: 'cli_test',
        chatId: 'oc_chat',
        streamCardId: 'om_card',
        suppressRecoveryCard: true,
        worker: { killed: false },
        workerReady: true,
        usageLimit: persisted.usageLimit,
      } as DaemonSession;
      return { ok: true as const, ds: active, recoveryPending: true as const };
    });
    const buildActiveCard = vi.fn((ds: DaemonSession) => JSON.stringify({
      projection: 'active-card', retryReady: ds.usageLimit?.retryReady === true,
    }));
    const runtime = createDurableLarkSessionControlRuntime({
      larkAppId: 'cli_test',
      privateCard: false,
      store,
      facade: () => facade,
      listActiveSessions: () => active ? [active] : [],
      findActiveSession: () => active,
      listPersistedSessions: () => persisted ? [persisted] : [],
      getPersistedSession: () => persisted,
      materializeClosedSession: value => value,
      canOperate: () => true,
      closeSession: async () => ({ ok: false, error: 'not active' }),
      resumeSession,
      isResumeReady: ds => !!ds.worker && !ds.worker.killed && ds.workerReady === true,
      buildClosedCard: () => 'closed',
      buildActiveCard,
      resumeRefusedText: error => error,
      resumeReadinessStabilityMs: 0,
      now: () => 10,
      wait: async () => undefined,
    });
    const input = control('resume');
    const dispatch = createDurableSessionControlDispatch({
      store,
      sessionOwnerId: facade.ownerId,
      resolve: runtime.resolve,
    });
    const enqueue = store.enqueueOutbox.bind(store);
    let failCardInsert = true;
    vi.spyOn(store, 'enqueueOutbox').mockImplementation(async value => {
      if (failCardInsert && value.message.messageId.startsWith('control_update_')) {
        failCardInsert = false;
        throw new Error('injected failure before card outbox insert');
      }
      return enqueue(value);
    });

    await expect(dispatch(input.control, {
      claim: input.claim,
      signal: new AbortController().signal,
    })).rejects.toThrow('injected failure before card outbox insert');
    expect(resumeSession).toHaveBeenCalledOnce();
    expect((await store.readControlOperation(input.control.operationId))?.state).toBe('completed');
    expect(canonicalPrimarySession((await store.readSession('om_root::cli_test'))!)).toMatchObject({ status: 'active' });
    const digest = createHash('sha256').update(input.control.operationId).digest('hex');
    const cardMessageId = `control_update_${digest}`;
    expect(await store.readOutbox(cardMessageId)).toBeUndefined();

    // A later claim must finish the existing operation's commit rather than
    // re-executing resume or terminally ignoring it just because canonical is
    // active. The takeover replica has neither an in-memory owner nor a local
    // Session row; canonical and the completed operation must be sufficient.
    active = undefined;
    persisted = undefined;
    await expect(dispatch(input.control, {
      claim: input.claim,
      signal: new AbortController().signal,
    })).resolves.toEqual({ kind: 'settled' });
    expect(resumeSession).toHaveBeenCalledOnce();
    expect(await store.readOutbox(cardMessageId)).toBeDefined();
    expect(persisted).toBeUndefined();
    await facade.stop();
    await store.close();
  });

  it('durably reports a close residual instead of rendering an ordinary closed card', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-control-runtime-residual-'));
    tempDirs.push(dir);
    const store = new SqliteDurableCoordinationStore(join(dir, 'coordination.db'), { now: () => 10 });
    const facade = createDurableSessionFacade({ store, ownerId: 'session-owner' });
    let persisted = session();
    let active: DaemonSession | undefined = {
      session: persisted,
      larkAppId: 'cli_test',
      chatId: 'oc_chat',
      streamCardId: 'om_card',
    } as DaemonSession;
    await admitDurableLarkSession({ facade, message: message(), session: persisted });
    const runtime = createDurableLarkSessionControlRuntime({
      larkAppId: 'cli_test',
      privateCard: false,
      store,
      facade: () => facade,
      listActiveSessions: () => active ? [active] : [],
      findActiveSession: () => active,
      listPersistedSessions: () => [persisted],
      getPersistedSession: () => persisted,
      canOperate: () => true,
      closeSession: async () => {
        persisted = { ...persisted, status: 'closed', closedAt: '2026-10-09T00:01:00.000Z' };
        active = undefined;
        return {
          ok: true,
          outcome: 'closed_with_residual',
          alreadyClosed: false,
          residual: { reason: 'mojo_lineage_quarantined', taskId: 'remote-9' },
        };
      },
      resumeSession: async () => ({ ok: false, error: 'not_closed' }),
      buildClosedCard: () => 'must-not-render-ordinary-closed',
      buildActiveCard: () => 'active',
      closeResidualText: residual => `residual:${residual.taskId}`,
      closeRefusedText: (error, taskId) => `refused:${error}:${taskId}`,
      resumeRefusedText: error => error,
      now: () => 10,
    });
    const input = control();
    const dispatch = createDurableSessionControlDispatch({
      store,
      sessionOwnerId: facade.ownerId,
      resolve: runtime.resolve,
    });

    await expect(dispatch(input.control, {
      claim: input.claim,
      signal: new AbortController().signal,
    })).resolves.toEqual({ kind: 'settled' });
    const canonical = await store.readSession('om_root::cli_test');
    expect(parseDurablePrimarySessionRecord(canonical!)).toMatchObject({
      session: { status: 'closed' },
      controls: [{
        action: 'close',
        result: {
          residual: { reason: 'mojo_lineage_quarantined', taskId: 'remote-9' },
          noticeText: 'residual:remote-9',
        },
      }],
    });
    const digest = createHash('sha256').update(input.control.operationId).digest('hex');
    expect(parseDurableLarkOutboxRecord((await store.readOutbox(`control_notice_${digest}`))!))
      .toMatchObject({
        target: { kind: 'reply', messageId: 'om_root', replyInThread: true },
        content: 'residual:remote-9',
      });
    expect(await store.readOutbox(`control_update_${digest}`)).toBeUndefined();
    await facade.stop();
    await store.close();
  });

  it('durably reports a close refusal while preserving the active Session', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-control-runtime-refused-close-'));
    tempDirs.push(dir);
    const store = new SqliteDurableCoordinationStore(join(dir, 'coordination.db'), { now: () => 10 });
    const facade = createDurableSessionFacade({ store, ownerId: 'session-owner' });
    const persisted = session();
    const active = {
      session: persisted,
      larkAppId: 'cli_test',
      chatId: 'oc_chat',
      streamCardId: 'om_card',
    } as DaemonSession;
    await admitDurableLarkSession({ facade, message: message(), session: persisted });
    const runtime = createDurableLarkSessionControlRuntime({
      larkAppId: 'cli_test',
      privateCard: false,
      store,
      facade: () => facade,
      listActiveSessions: () => [active],
      findActiveSession: () => active,
      listPersistedSessions: () => [persisted],
      getPersistedSession: () => persisted,
      canOperate: () => true,
      closeSession: async () => ({
        ok: false,
        error: 'remote_cancel_unverified',
        taskId: 'remote-9',
      }),
      resumeSession: async () => ({ ok: false, error: 'not_closed' }),
      buildClosedCard: () => 'must-not-render-ordinary-closed',
      buildActiveCard: () => 'active',
      closeResidualText: residual => `residual:${residual.taskId}`,
      closeRefusedText: (error, taskId) => `refused:${error}:${taskId}`,
      resumeRefusedText: error => error,
      now: () => 10,
    });
    const input = control();
    const dispatch = createDurableSessionControlDispatch({
      store,
      sessionOwnerId: facade.ownerId,
      resolve: runtime.resolve,
    });

    await expect(dispatch(input.control, {
      claim: input.claim,
      signal: new AbortController().signal,
    })).resolves.toEqual({ kind: 'settled' });
    const canonical = await store.readSession('om_root::cli_test');
    expect(parseDurablePrimarySessionRecord(canonical!)).toMatchObject({
      session: { status: 'active' },
      controls: [{
        action: 'close',
        result: {
          applied: false,
          error: 'remote_cancel_unverified',
          taskId: 'remote-9',
          noticeText: 'refused:remote_cancel_unverified:remote-9',
        },
      }],
    });
    const digest = createHash('sha256').update(input.control.operationId).digest('hex');
    expect(parseDurableLarkOutboxRecord((await store.readOutbox(`control_notice_${digest}`))!))
      .toMatchObject({
        target: { kind: 'reply', messageId: 'om_root', replyInThread: true },
        content: 'refused:remote_cancel_unverified:remote-9',
      });
    expect(parseDurableLarkOutboxRecord((await store.readOutbox(`control_update_${digest}`))!))
      .toMatchObject({
        target: { kind: 'update', messageId: 'om_card' },
        content: 'active',
      });
    await facade.stop();
    await store.close();
  });

  it.each([
    'workspace_retired',
    'legacy_tmates_retirement',
    'deferred_unmaterialized',
    'not_found',
    'not_closed',
    'resume_cancelled',
  ])('settles deterministic resume refusal %s without retrying the control operation', async error => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-control-runtime-deterministic-refusal-'));
    tempDirs.push(dir);
    const store = new SqliteDurableCoordinationStore(join(dir, 'coordination.db'), { now: () => 10 });
    const facade = createDurableSessionFacade({ store, ownerId: 'session-owner' });
    const persisted = session({ status: 'closed', closedAt: '2026-10-09T00:01:00.000Z' });
    await admitDurableLarkSession({ facade, message: message(), session: persisted });
    const runtime = createDurableLarkSessionControlRuntime({
      larkAppId: 'cli_test',
      privateCard: false,
      store,
      facade: () => facade,
      listActiveSessions: () => [],
      findActiveSession: () => undefined,
      listPersistedSessions: () => [persisted],
      getPersistedSession: () => persisted,
      canOperate: () => true,
      closeSession: async () => ({ ok: false, error: 'not active' }),
      resumeSession: async () => ({ ok: false, error }),
      buildClosedCard: () => 'closed',
      buildActiveCard: () => 'active',
      closeResidualText: residual => `residual:${residual.taskId}`,
      closeRefusedText: (closeError, taskId) => `refused:${closeError}:${taskId}`,
      resumeRefusedText: resumeError => `resume-refused:${resumeError}`,
      now: () => 10,
    });
    const input = control('resume');
    const dispatch = createDurableSessionControlDispatch({
      store,
      sessionOwnerId: facade.ownerId,
      resolve: runtime.resolve,
    });

    await expect(dispatch(input.control, {
      claim: input.claim,
      signal: new AbortController().signal,
    })).resolves.toEqual({ kind: 'settled' });
    expect(await store.readControlOperation(input.control.operationId)).toMatchObject({
      state: 'completed',
      attempts: 1,
      result: { applied: false, error },
    });
    const digest = createHash('sha256').update(input.control.operationId).digest('hex');
    expect(parseDurableLarkOutboxRecord((await store.readOutbox(`control_notice_${digest}`))!))
      .toMatchObject({ content: `resume-refused:${error}` });
    await facade.stop();
    await store.close();
  });

  it('takes over a non-local active Session before applying close', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-control-runtime-non-local-'));
    tempDirs.push(dir);
    const store = new SqliteDurableCoordinationStore(join(dir, 'coordination.db'), { now: () => 10 });
    const setupFacade = createDurableSessionFacade({ store, ownerId: 'setup-owner' });
    let persisted: Session | undefined;
    let active: DaemonSession | undefined;
    await admitDurableLarkSession({ facade: setupFacade, message: message(), session: session() });
    await setupFacade.stop();
    const facade = createDurableSessionFacade({ store, ownerId: 'takeover-owner' });
    const takeOverActiveSession = vi.fn(async (_sessionKey: string, canonical: Session) => {
      persisted = structuredClone(canonical);
      active = {
        session: persisted,
        larkAppId: 'cli_test',
        chatId: 'oc_chat',
        streamCardId: 'om_card',
      } as DaemonSession;
      return persisted;
    });
    const closeSession = vi.fn(async () => {
      persisted = { ...persisted!, status: 'closed', closedAt: '2026-10-09T00:02:00.000Z' };
      active = undefined;
      return { ok: true as const, outcome: 'closed' as const, alreadyClosed: false };
    });
    const runtime = createDurableLarkSessionControlRuntime({
      larkAppId: 'cli_test',
      privateCard: false,
      store,
      facade: () => facade,
      listActiveSessions: () => active ? [active] : [],
      findActiveSession: () => active,
      listPersistedSessions: () => persisted ? [persisted] : [],
      getPersistedSession: () => persisted,
      materializeClosedSession: value => value,
      takeOverActiveSession,
      canOperate: () => true,
      closeSession,
      resumeSession: async () => ({ ok: false, error: 'not_closed' }),
      buildClosedCard: () => 'closed',
      buildActiveCard: () => 'active',
      closeResidualText: () => 'residual',
      closeRefusedText: () => 'refused',
      resumeRefusedText: () => 'resume-refused',
    });

    const input = control('close');
    const dispatch = createDurableSessionControlDispatch({
      store,
      sessionOwnerId: facade.ownerId,
      resolve: runtime.resolve,
    });
    await expect(dispatch(input.control, {
      claim: input.claim,
      signal: new AbortController().signal,
    })).resolves.toEqual({ kind: 'settled' });
    expect(takeOverActiveSession).toHaveBeenCalledWith(
      'om_root::cli_test',
      expect.objectContaining({ sessionId: 'session-1', status: 'active' }),
    );
    expect(closeSession).toHaveBeenCalledWith('session-1');
    expect(parseDurablePrimarySessionRecord((await store.readSession('om_root::cli_test'))!))
      .toMatchObject({ session: { status: 'closed' } });
    await facade.stop();
    await store.close();
  });

  it('classifies an occupied active-session takeover as an owner handoff', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-control-runtime-owner-handoff-'));
    tempDirs.push(dir);
    const store = new SqliteDurableCoordinationStore(join(dir, 'coordination.db'), { now: () => 10 });
    const setupFacade = createDurableSessionFacade({ store, ownerId: 'setup-owner' });
    await admitDurableLarkSession({ facade: setupFacade, message: message(), session: session() });
    const runtime = createDurableLarkSessionControlRuntime({
      larkAppId: 'cli_test',
      privateCard: false,
      store,
      facade: () => setupFacade,
      listActiveSessions: () => [],
      findActiveSession: () => undefined,
      listPersistedSessions: () => [],
      getPersistedSession: () => undefined,
      materializeClosedSession: value => value,
      takeOverActiveSession: async () => ({
        kind: 'retry',
        reason: 'active Session lease is still owned by exact-owner',
      }),
      canOperate: () => true,
      closeSession: async () => ({ ok: true, outcome: 'closed' }),
      resumeSession: async () => ({ ok: false, error: 'not_closed' }),
      buildClosedCard: () => 'closed',
      buildActiveCard: () => 'active',
      closeResidualText: () => 'residual',
      closeRefusedText: () => 'refused',
      resumeRefusedText: () => 'resume-refused',
    });
    const input = control('close');

    await expect(runtime.resolve(input.control, {
      claim: input.claim,
      signal: new AbortController().signal,
    })).rejects.toBeInstanceOf(DurableSessionControlOwnerHandoffError);
    await setupFacade.stop();
    await store.close();
  });

  it('terminally ignores a control whose canonical Session is still missing past the admission horizon', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-control-runtime-missing-horizon-'));
    tempDirs.push(dir);
    let clock = 10;
    const store = new SqliteDurableCoordinationStore(join(dir, 'coordination.db'), { now: () => clock });
    const facade = createDurableSessionFacade({ store, ownerId: 'session-owner' });
    const runtime = createDurableLarkSessionControlRuntime({
      larkAppId: 'cli_test',
      privateCard: false,
      store,
      facade: () => facade,
      listActiveSessions: () => [],
      findActiveSession: () => undefined,
      listPersistedSessions: () => [],
      getPersistedSession: () => undefined,
      materializeClosedSession: value => value,
      canOperate: () => true,
      closeSession: vi.fn(),
      resumeSession: vi.fn(),
      buildClosedCard: () => 'closed',
      buildActiveCard: () => 'active',
      closeResidualText: () => 'residual',
      closeRefusedText: () => 'refused',
      resumeRefusedText: error => error,
      now: () => clock,
    });
    const input = control('close');
    // Pre-create a pending control operation to confirm terminal ignore settles it.
    const lease = await store.acquireSessionLease({
      sessionKey: 'om_root::cli_test',
      ownerId: 'earlier-owner',
      leaseDurationMs: 5,
    });
    if (lease.kind !== 'acquired') throw new Error('expected lease');
    await store.enqueueControlOperation({
      lease: lease.lease,
      operation: {
        operationId: input.control.operationId,
        sessionKey: 'om_root::cli_test',
        payload: { action: 'close' },
        createdAt: 10,
      },
    });
    // Advance past the 5-minute horizon and past the earlier lease.
    clock = 10 + 5 * 60_000 + 1;
    const dispatch = createDurableSessionControlDispatch({
      store,
      sessionOwnerId: facade.ownerId,
      resolve: runtime.resolve,
    });
    await expect(dispatch(input.control, {
      claim: input.claim,
      signal: new AbortController().signal,
    })).resolves.toEqual({ kind: 'ignored', reason: 'canonical Session does not exist' });
    expect(await store.readControlOperation(input.control.operationId)).toMatchObject({
      state: 'completed',
      result: { status: 'missing', ignored: true },
    });
    // Terminal ignore must release its temporary lease instead of holding it for 60s.
    expect(await store.readSessionLease('om_root::cli_test')).toBeUndefined();
    await facade.stop();
    await store.close();
  });

  it('settles close when takeOverActiveSession throws DurableActiveTakeoverUnsupportedError', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-control-runtime-unsupported-takeover-'));
    tempDirs.push(dir);
    const store = new SqliteDurableCoordinationStore(join(dir, 'coordination.db'), { now: () => 10 });
    const facade = createDurableSessionFacade({ store, ownerId: 'session-owner' });
    await admitDurableLarkSession({ facade, message: message(), session: session() });
    await facade.releaseLease('om_root::cli_test');
    let persisted: Session | undefined;
    const runtime = createDurableLarkSessionControlRuntime({
      larkAppId: 'cli_test',
      privateCard: false,
      store,
      facade: () => facade,
      listActiveSessions: () => [],
      findActiveSession: () => undefined,
      listPersistedSessions: () => persisted ? [persisted] : [],
      getPersistedSession: () => persisted,
      materializeClosedSession: value => { persisted = value; return value; },
      takeOverActiveSession: async () => {
        throw new DurableActiveTakeoverUnsupportedError('no resumable remote session');
      },
      canOperate: () => true,
      closeSession: async () => ({ ok: true, outcome: 'closed' }),
      resumeSession: async () => ({ ok: false, error: 'not_closed' }),
      buildClosedCard: () => 'closed',
      buildActiveCard: () => 'active',
      closeResidualText: () => 'residual',
      closeRefusedText: () => 'refused',
      resumeRefusedText: error => error,
      now: () => 10,
    });
    const input = control('close');
    const dispatch = createDurableSessionControlDispatch({
      store,
      sessionOwnerId: facade.ownerId,
      resolve: runtime.resolve,
    });
    await expect(dispatch(input.control, {
      claim: input.claim,
      signal: new AbortController().signal,
    })).resolves.toEqual({ kind: 'settled' });
    const canonical = await store.readSession('om_root::cli_test');
    expect(parseDurablePrimarySessionRecord(canonical!).session.status).toBe('closed');
    await facade.stop();
    await store.close();
  });

  it.each(['missing', 'stale'] as const)('replays a completed close commit and enqueues missing card outbox with a %s local session row (#4136)', async localKind => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-control-runtime-close-half-commit-'));
    tempDirs.push(dir);
    let now = 10;
    const store = new SqliteDurableCoordinationStore(join(dir, 'coordination.db'), { now: () => now });
    const facadeA = createDurableSessionFacade({ store, ownerId: 'owner-a' });
    const initial = session();
    let persistedA: Session | undefined = initial;
    await admitDurableLarkSession({ facade: facadeA, message: message(), session: initial });

    // Commit through the real atomic path, then remove the card to model the
    // partial output left by an older non-atomic writer before replica A died.
    let failOutboxOnce = true;
    const crashingOutboxStore = Object.assign(Object.create(store), {
      commitControlOperationCanonical: async (
        arg: Parameters<NonNullable<SqliteDurableCoordinationStore['commitControlOperationCanonical']>>[0],
      ) => {
        const result = await store.commitControlOperationCanonical!(arg);
        if (failOutboxOnce && result.kind === 'written') {
          failOutboxOnce = false;
          const messageId = `control_update_${createHash('sha256').update(arg.operationId, 'utf8').digest('hex')}`;
          const legacy = openDatabaseSyncOrThrow(join(dir, 'coordination.db'));
          legacy.prepare('DELETE FROM durable_outbox WHERE message_id = ?').run(messageId);
          legacy.prepare('DELETE FROM durable_outbox_order WHERE message_id = ?').run(messageId);
          legacy.close();
          throw new Error('simulated crash before close outbox write');
        }
        return result;
      },
    }) as SqliteDurableCoordinationStore;

    const closeSessionA = vi.fn(async () => {
      persistedA = { ...initial, status: 'closed', closedAt: '2026-10-09T00:05:00.000Z' };
      return { ok: true as const, outcome: 'closed' as const };
    });
    const runtimeA = createDurableLarkSessionControlRuntime({
      larkAppId: 'cli_test',
      privateCard: false,
      store: crashingOutboxStore,
      facade: () => facadeA,
      listActiveSessions: () => [],
      findActiveSession: () => persistedA?.status === 'active'
        ? { session: persistedA, larkAppId: 'cli_test', chatId: 'oc_chat', streamCardId: 'om_card' } as DaemonSession
        : undefined,
      listPersistedSessions: () => persistedA ? [persistedA] : [],
      getPersistedSession: () => persistedA,
      materializeClosedSession: value => { persistedA = value; return value; },
      canOperate: () => true,
      closeSession: closeSessionA,
      resumeSession: async () => ({ ok: false, error: 'not_closed' }),
      buildClosedCard: () => JSON.stringify({ card: 'closed-from-a' }),
      buildActiveCard: () => 'active',
      closeResidualText: () => 'residual',
      closeRefusedText: () => 'refused',
      resumeRefusedText: error => error,
      now: () => now,
    });
    const input = control('close');
    const dispatchA = createDurableSessionControlDispatch({
      store: crashingOutboxStore,
      sessionOwnerId: facadeA.ownerId,
      resolve: runtimeA.resolve,
    });

    await expect(dispatchA(input.control, {
      claim: input.claim,
      signal: new AbortController().signal,
    })).rejects.toThrow('simulated crash before close outbox write');
    expect(closeSessionA).toHaveBeenCalledOnce();
    const canonicalAfterA = await store.readSession('om_root::cli_test');
    expect(parseDurablePrimarySessionRecord(canonicalAfterA!).session.status).toBe('closed');

    // Replica B either has no local row or a stale closed projection from an
    // earlier lifecycle. Canonical closed is the only valid replay anchor.
    await facadeA.stop();
    now = 100_000;
    const facadeB = createDurableSessionFacade({ store, ownerId: 'owner-b' });
    const closeSessionB = vi.fn(async () => ({ ok: false as const, error: 'should_not_replay_effect' }));
    const persistedB = localKind === 'stale'
      ? session({ status: 'closed', title: 'stale-local', closedAt: '2026-10-09T00:00:00.000Z' })
      : undefined;
    const runtimeB = createDurableLarkSessionControlRuntime({
      larkAppId: 'cli_test',
      privateCard: false,
      store,
      facade: () => facadeB,
      listActiveSessions: () => [],
      findActiveSession: () => undefined,
      listPersistedSessions: () => persistedB ? [persistedB] : [],
      getPersistedSession: () => persistedB,
      materializeClosedSession: value => value,
      canOperate: () => true,
      closeSession: closeSessionB,
      resumeSession: async () => ({ ok: false, error: 'not_closed' }),
      buildClosedCard: () => JSON.stringify({ card: 'closed-from-b' }),
      buildActiveCard: () => 'active',
      closeResidualText: () => 'residual',
      closeRefusedText: () => 'refused',
      resumeRefusedText: error => error,
      now: () => now,
    });
    const dispatchB = createDurableSessionControlDispatch({
      store,
      sessionOwnerId: facadeB.ownerId,
      resolve: runtimeB.resolve,
    });

    await expect(dispatchB(input.control, {
      claim: input.claim,
      signal: new AbortController().signal,
    })).resolves.toEqual({ kind: 'settled' });
    expect(closeSessionB).not.toHaveBeenCalled();
    expect(await store.readSessionLease('om_root::cli_test')).toBeUndefined();

    const digest = createHash('sha256').update(input.control.operationId).digest('hex');
    const cardOutbox = await store.readOutbox(`control_update_${digest}`);
    expect(cardOutbox).toBeDefined();
    expect(parseDurableLarkOutboxRecord(cardOutbox!)).toMatchObject({
      target: { kind: 'update', messageId: 'om_card' },
      content: JSON.stringify({ card: 'closed-from-a' }),
    });
    expect(parseDurablePrimarySessionRecord((await store.readSession('om_root::cli_test'))!).session)
      .toEqual(parseDurablePrimarySessionRecord(canonicalAfterA!).session);
    await facadeB.stop();
    await store.close();
  });

  it('reconciles a fenced attempting close from canonical closed state on a fresh replica without a local row (#4136)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-control-runtime-close-attempting-'));
    tempDirs.push(dir);
    let now = 10;
    const store = new SqliteDurableCoordinationStore(join(dir, 'coordination.db'), { now: () => now });
    const facadeA = createDurableSessionFacade({ store, ownerId: 'owner-a' });
    const closedSession = session({ status: 'closed', closedAt: '2026-10-09T00:05:00.000Z' });
    await admitDurableLarkSession({ facade: facadeA, message: message(), session: closedSession });

    const input = control('close');
    const facadeB = createDurableSessionFacade({ store, ownerId: 'owner-b' });
    const closeSessionB = vi.fn(async () => ({ ok: false as const, error: 'should_not_execute' }));
    const runtimeB = createDurableLarkSessionControlRuntime({
      larkAppId: 'cli_test',
      privateCard: false,
      store,
      facade: () => facadeB,
      listActiveSessions: () => [],
      findActiveSession: () => undefined,
      listPersistedSessions: () => [],
      getPersistedSession: () => undefined,
      materializeClosedSession: value => value,
      canOperate: () => true,
      closeSession: closeSessionB,
      resumeSession: async () => ({ ok: false, error: 'not_closed' }),
      buildClosedCard: () => JSON.stringify({ card: 'reconciled-closed' }),
      buildActiveCard: () => 'active',
      closeResidualText: () => 'residual',
      closeRefusedText: () => 'refused',
      resumeRefusedText: error => error,
      now: () => now,
    });
    const resolved = await runtimeB.resolve(input.control);
    if (resolved.kind !== 'target') throw new Error(`expected target, got ${resolved.kind}`);

    // Simulate owner-a crashed in `attempting@epoch1` while canonical is already closed.
    const leaseA = await store.acquireSessionLease({
      sessionKey: 'om_root::cli_test',
      ownerId: facadeA.ownerId,
      leaseDurationMs: 1_000,
    });
    if (leaseA.kind !== 'acquired') throw new Error('expected lease');
    await store.enqueueControlOperation({
      lease: leaseA.lease,
      operation: {
        operationId: input.control.operationId,
        sessionKey: 'om_root::cli_test',
        payload: resolved.target.operationPayload,
        createdAt: 1,
      },
    });
    await store.beginControlOperationAttempt({
      lease: leaseA.lease,
      operationId: input.control.operationId,
    });
    expect(await store.readControlOperation(input.control.operationId)).toMatchObject({
      state: 'attempting',
      originEpoch: 1,
      attempts: 1,
    });
    await facadeA.stop();

    // Lease expires; fresh replica B (no local persisted row) acquires epoch 2, fences attempting -> ambiguous,
    // reconciles closed outcome from canonicalSession, commits control, and writes the closed card outbox!
    now = 100_000;
    const dispatchB = createDurableSessionControlDispatch({
      store,
      sessionOwnerId: facadeB.ownerId,
      resolve: runtimeB.resolve,
    });

    await expect(dispatchB(input.control, {
      claim: input.claim,
      signal: new AbortController().signal,
    })).resolves.toEqual({ kind: 'settled' });
    expect(closeSessionB).not.toHaveBeenCalled();
    expect(await store.readSessionLease('om_root::cli_test')).toBeUndefined();

    const digest = createHash('sha256').update(input.control.operationId).digest('hex');
    const cardOutbox = await store.readOutbox(`control_update_${digest}`);
    expect(cardOutbox).toBeDefined();
    expect(parseDurableLarkOutboxRecord(cardOutbox!)).toMatchObject({
      target: { kind: 'update', messageId: 'om_card' },
      content: JSON.stringify({ card: 'reconciled-closed' }),
    });
    await facadeB.stop();
    await store.close();
  });

  it.each([false, true])('supersedes an old close atomically across close/resume and trimmed history (contract=%s)', async withContract => {
    const dir = mkdtempSync(join(tmpdir(), `botmux-control-atomic-supersede-${withContract}-`));
    tempDirs.push(dir);
    let now = 10;
    const store = new SqliteDurableCoordinationStore(join(dir, 'coordination.db'), { now: () => now });
    const facade = createDurableSessionFacade({
      store,
      ownerId: 'shared-owner',
      keepLeaseAlive: value => canonicalPrimarySession({
        sessionKey: 'om_root::cli_test', revision: 1, value, updatedAt: 0,
      })?.status === 'active',
    });
    const checkpoint = (revision: number, lifecycle: 'active' | 'closed'): Partial<Session> => withContract ? {
      sessionContractRevision: revision,
      sessionLifecycle: lifecycle,
      sessionRuntimeContract: { session: { revision, lifecycle } } as never,
    } : {};
    const makeRuntime = (
      state: { persisted?: Session; active?: DaemonSession },
      overrides: Partial<Parameters<typeof createDurableLarkSessionControlRuntime>[0]> = {},
    ) => createDurableLarkSessionControlRuntime({
      larkAppId: 'cli_test', privateCard: false, store, facade: () => facade,
      listActiveSessions: () => state.active ? [state.active] : [],
      findActiveSession: () => state.active,
      listPersistedSessions: () => state.persisted ? [state.persisted] : [],
      getPersistedSession: () => state.persisted,
      materializeClosedSession: value => value,
      canOperate: () => true,
      closeSession: async () => ({ ok: false as const, error: 'unexpected close' }),
      resumeSession: async () => ({ ok: false as const, error: 'not_closed' }),
      buildClosedCard: () => 'closed-card', buildActiveCard: () => 'active-card',
      closeResidualText: () => 'residual', closeRefusedText: () => 'refused', resumeRefusedText: error => error,
      now: () => now,
      ...overrides,
    });
    try {
      const initial = session({
        title: 'active-v1',
        remoteBackendState: { version: 1, provider: 'test-runner', generation: 1, remoteSessionId: 'compute-1' },
        ...checkpoint(1, 'active'),
      });
      await admitDurableLarkSession({ facade, message: message(), session: initial });
      const stateA: { persisted?: Session; active?: DaemonSession } = {
        persisted: structuredClone(initial),
        active: { session: initial, larkAppId: 'cli_test', chatId: 'oc_chat', streamCardId: 'om_card' } as DaemonSession,
      };
      const closeSessionA = vi.fn(async () => {
        stateA.persisted = {
          ...stateA.persisted!, status: 'closed', title: 'closed-v1', closedAt: '2026-10-09T00:05:00.000Z',
          ...checkpoint(2, 'closed'),
        };
        stateA.active = undefined;
        return { ok: true as const, outcome: 'closed' as const };
      });
      const runtimeA = makeRuntime(stateA, { closeSession: closeSessionA });
      const closeInput = directControl('lark-command', 'close', 'om_root', undefined, true);
      const resumeInput = directControl('trusted-host', 'resume');
      const dispatchA = createDurableSessionControlDispatch({
        store, sessionOwnerId: facade.ownerId, resolve: runtimeA.resolve,
      });
      const commit = store.commitControlOperationCanonical!.bind(store);
      const interrupted = vi.spyOn(store, 'commitControlOperationCanonical').mockImplementationOnce(async input => {
        const result = await commit(input);
        // Model a pre-atomic crash after canonical close but before both outputs.
        const digest = createHash('sha256').update(input.operationId, 'utf8').digest('hex');
        const legacy = openDatabaseSyncOrThrow(join(dir, 'coordination.db'));
        for (const prefix of ['control_notice_', 'control_update_']) {
          legacy.prepare('DELETE FROM durable_outbox WHERE message_id = ?').run(prefix + digest);
          legacy.prepare('DELETE FROM durable_outbox_order WHERE message_id = ?').run(prefix + digest);
        }
        legacy.close();
        throw new Error('legacy close output interrupted');
      });
      await expect(dispatchA(closeInput.control, {
        claim: closeInput.claim, signal: new AbortController().signal,
      })).rejects.toThrow('legacy close output interrupted');
      expect(closeSessionA).toHaveBeenCalledOnce();
      const afterClose = parseDurablePrimarySessionRecord((await store.readSession('om_root::cli_test'))!);
      expect(afterClose.session.status).toBe('closed');

      const closeSessionB = vi.fn();
      const takeOverB = vi.fn();
      const stateB: { persisted?: Session; active?: DaemonSession } = {};
      const runtimeB = makeRuntime(stateB, { closeSession: closeSessionB, takeOverActiveSession: takeOverB });
      const originalAcquire = store.acquireSessionLease.bind(store);
      let pause = true;
      let markAcquire!: () => void;
      const acquireStarted = new Promise<void>(resolve => { markAcquire = resolve; });
      let releaseAcquire!: () => void;
      const acquireGate = new Promise<void>(resolve => { releaseAcquire = resolve; });
      // A distinct handle simulates preemption between independent dispatch/lease users.
      const gatedStore = Object.assign(Object.create(store), {
        acquireSessionLease: async (input: Parameters<SqliteDurableCoordinationStore['acquireSessionLease']>[0]) => {
          if (pause && input.ownerId === facade.ownerId) {
            pause = false;
            markAcquire();
            await acquireGate;
          }
          return originalAcquire(input);
        },
      }) as SqliteDurableCoordinationStore;
      const dispatchB = createDurableSessionControlDispatch({
        store: gatedStore, sessionOwnerId: facade.ownerId, resolve: runtimeB.resolve,
      });
      const recovery = dispatchB(closeInput.control, {
        claim: closeInput.claim, signal: new AbortController().signal,
      });
      await acquireStarted;

      const stateC: { persisted?: Session; active?: DaemonSession } = { persisted: structuredClone(afterClose.session) };
      const resumeC = vi.fn(async () => {
        stateC.persisted = {
          ...stateC.persisted!, status: 'active', title: 'active-v2', closedAt: undefined,
          remoteBackendState: { version: 1, provider: 'test-runner', generation: 2, remoteSessionId: 'compute-2' },
          ...checkpoint(3, 'active'),
        };
        stateC.active = {
          session: stateC.persisted, larkAppId: 'cli_test', chatId: 'oc_chat', streamCardId: 'om_card',
        } as DaemonSession;
        return { ok: true as const, ds: stateC.active };
      });
      const runtimeC = makeRuntime(stateC, { resumeSession: resumeC });
      const dispatchC = createDurableSessionControlDispatch({
        store, sessionOwnerId: facade.ownerId, resolve: runtimeC.resolve,
      });
      await expect(dispatchC(resumeInput.control, {
        claim: resumeInput.claim, signal: new AbortController().signal,
      })).resolves.toEqual({ kind: 'settled' });
      expect(resumeC).toHaveBeenCalledOnce();
      expect(facade.ownsLease('om_root::cli_test')).toBe(true);
      const afterResumeRecord = (await store.readSession('om_root::cli_test'))!;
      releaseAcquire();
      await expect(recovery).resolves.toEqual({ kind: 'settled' });
      expect(closeSessionB).not.toHaveBeenCalled();
      expect(takeOverB).not.toHaveBeenCalled();
      expect(facade.ownsLease('om_root::cli_test')).toBe(true);

      const finalRecord = (await store.readSession('om_root::cli_test'))!;
      const final = parseDurablePrimarySessionRecord(finalRecord);
      expect(finalRecord.revision).toBe(afterResumeRecord.revision);
      expect(final.session).toEqual(JSON.parse(JSON.stringify(stateC.persisted)));
      expect(final.controls.map(entry => entry.operationId)).toEqual([
        closeInput.control.operationId, resumeInput.control.operationId,
      ]);
      const closeDigest = createHash('sha256').update(closeInput.control.operationId, 'utf8').digest('hex');
      const resumeDigest = createHash('sha256').update(resumeInput.control.operationId, 'utf8').digest('hex');
      expect(await store.readOutbox(`control_notice_${closeDigest}`)).toBeUndefined();
      expect(await store.readOutbox(`control_update_${closeDigest}`)).toBeUndefined();
      expect(parseDurableLarkOutboxRecord((await store.readOutbox(`control_update_${resumeDigest}`))!))
        .toMatchObject({ content: 'active-card' });
      expect((await store.readControlOperation(closeInput.control.operationId))?.reconciliation)
        .toMatchObject({ kind: 'canonical_commit' });

      // Trim the old close out of canonical history. Operation-level proof must
      // still finish its inbox without takeover, output, or active lease loss.
      for (let index = 0; index < 63; index++) {
        await commitDurableLarkSessionControl({
          facade,
          control: {
            ...closeInput.control,
            operationId: `trim-${index}`,
            action: 'toggle_display',
          },
          session: stateC.persisted!,
          result: { status: 'active', displayMode: 'hidden' },
        });
      }
      const trimmed = parseDurablePrimarySessionRecord((await store.readSession('om_root::cli_test'))!);
      expect(trimmed.controls).toHaveLength(64);
      expect(trimmed.controls.some(entry => entry.operationId === closeInput.control.operationId)).toBe(false);
      await expect(dispatchB(closeInput.control, {
        claim: closeInput.claim, signal: new AbortController().signal,
      })).resolves.toEqual({ kind: 'ignored', reason: 'close was superseded by a later resume' });
      expect(closeSessionB).not.toHaveBeenCalled();
      expect(takeOverB).not.toHaveBeenCalled();
      expect(facade.ownsLease('om_root::cli_test')).toBe(true);
      expect(await store.readOutbox(`control_notice_${closeDigest}`)).toBeUndefined();
      expect(await store.readOutbox(`control_update_${closeDigest}`)).toBeUndefined();

      // Simulate an upgrade-era operation whose close entry and proof are both
      // gone. Even with every write in the same millisecond, neither provider
      // path may guess and close the resumed Session or take over its live owner.
      await commitDurableLarkSessionControl({
        facade,
        control: { ...closeInput.control, operationId: 'legacy-clock', action: 'toggle_display' },
        session: stateC.persisted!,
        result: { status: 'active', displayMode: 'hidden' },
      });
      const legacy = openDatabaseSyncOrThrow(join(dir, 'coordination.db'));
      legacy.prepare('UPDATE durable_control_operations SET reconciliation_json = NULL WHERE operation_id = ?')
        .run(closeInput.control.operationId);
      legacy.close();
      const atomicCommit = store.commitControlOperationCanonical;
      stateB.persisted = session({
        status: 'closed', title: 'legacy-stale', closedAt: '2026-10-09T00:00:00.000Z',
      });
      for (const atomicAvailable of [true, false]) {
        store.commitControlOperationCanonical = atomicAvailable ? atomicCommit : undefined;
        const before = await store.readSession('om_root::cli_test');
        await expect(dispatchB(closeInput.control, {
          claim: closeInput.claim, signal: new AbortController().signal,
        })).rejects.toThrow(/cannot prove whether its canonical close committed/);
        expect(await store.readSession('om_root::cli_test')).toEqual(before);
        expect(await store.readOutbox(`control_notice_${closeDigest}`)).toBeUndefined();
        expect(await store.readOutbox(`control_update_${closeDigest}`)).toBeUndefined();
        expect(facade.ownsLease('om_root::cli_test')).toBe(true);
        expect(takeOverB).not.toHaveBeenCalled();
      }
      store.commitControlOperationCanonical = atomicCommit;
    } finally {
      await facade.stop();
      await store.close();
    }
  });

  it('replays an older close after a later close without dropping output or reordering controls', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-control-close-close-replay-'));
    tempDirs.push(dir);
    const store = new SqliteDurableCoordinationStore(join(dir, 'coordination.db'), { now: () => 10 });
    const facade = createDurableSessionFacade({ store, ownerId: 'session-owner' });
    const closedV1 = session({ status: 'closed', title: 'closed-v1', closedAt: '2026-10-09T00:01:00.000Z' });
    const closedV2 = session({ status: 'closed', title: 'closed-v2', closedAt: '2026-10-09T00:02:00.000Z' });
    let persisted = session({ status: 'closed', title: 'stale-local', closedAt: '2026-10-09T00:00:00.000Z' });
    const closeSession = vi.fn();
    const runtime = createDurableLarkSessionControlRuntime({
      larkAppId: 'cli_test', privateCard: false, store, facade: () => facade,
      listActiveSessions: () => [], findActiveSession: () => undefined,
      listPersistedSessions: () => [persisted], getPersistedSession: () => persisted,
      materializeClosedSession: value => value,
      canOperate: () => true, closeSession,
      resumeSession: async () => ({ ok: false, error: 'not_closed' }),
      buildClosedCard: () => 'closed-card', buildActiveCard: () => 'active-card',
      closeResidualText: () => 'residual', closeRefusedText: () => 'refused', resumeRefusedText: error => error,
    });
    const first = directControl('lark-command', 'close', 'om_root', undefined, true);
    const second = directControl('lark-command', 'close', 'om_root', 'lark-command.session-control:cli_test:session-1:2:close');
    const firstResult = {
      version: 1, type: 'botmux.lark.session-control-result', action: 'close', sessionId: 'session-1',
      status: 'closed', cardJson: 'closed-card-1', noticeText: 'closed-notice-1',
    } as const;
    const secondResult = { ...firstResult, cardJson: 'closed-card-2', noticeText: 'closed-notice-2' } as const;
    const complete = async (input: ReturnType<typeof directControl>, result: DurableJson) => {
      const resolved = await runtime.resolve(input.control, {
        claim: input.claim, signal: new AbortController().signal,
      });
      if (resolved.kind !== 'target') throw new Error('expected close target');
      const acquired = await store.acquireSessionLease({
        sessionKey: 'om_root::cli_test', ownerId: facade.ownerId, leaseDurationMs: 60_000,
      });
      if (acquired.kind !== 'acquired') throw new Error('expected close lease');
      await store.enqueueControlOperation({
        lease: acquired.lease,
        operation: {
          operationId: input.control.operationId,
          sessionKey: 'om_root::cli_test',
          payload: resolved.target.operationPayload,
          createdAt: 1,
        },
      });
      const begun = await store.beginControlOperationAttempt({
        lease: acquired.lease, operationId: input.control.operationId,
      });
      if (begun.kind !== 'applied') throw new Error('expected close attempt');
      await store.completeControlOperationAttempt({ attempt: begun.attempt, result });
      return { resolved, lease: acquired.lease };
    };
    try {
      await admitDurableLarkSession({ facade, message: message(), session: closedV1 });
      const firstAttempt = await complete(first, firstResult);
      const afterFirst = (await store.readSession('om_root::cli_test'))!;
      expect((await commitDurableLarkSessionControlAtomic({
        store, lease: firstAttempt.lease, current: afterFirst,
        control: first.control, session: closedV1, result: firstResult, outbox: [],
      })).kind).toBe('written');

      persisted = closedV2;
      const secondAttempt = await complete(second, secondResult);
      const afterSecond = (await store.readSession('om_root::cli_test'))!;
      expect((await commitDurableLarkSessionControlAtomic({
        store, lease: secondAttempt.lease, current: afterSecond,
        control: second.control, session: closedV2, result: secondResult, outbox: [],
      })).kind).toBe('written');

      const replay = await runtime.resolve(first.control, {
        claim: first.claim, signal: new AbortController().signal,
      });
      if (replay.kind !== 'target') throw new Error('expected close replay target');
      await replay.target.commit(firstResult, new AbortController().signal, secondAttempt.lease);

      expect(closeSession).not.toHaveBeenCalled();
      const final = parseDurablePrimarySessionRecord((await store.readSession('om_root::cli_test'))!);
      expect(final.session).toEqual(JSON.parse(JSON.stringify(closedV2)));
      expect(final.controls.map(entry => entry.operationId)).toEqual([
        first.control.operationId, second.control.operationId,
      ]);
      const firstDigest = createHash('sha256').update(first.control.operationId, 'utf8').digest('hex');
      expect(parseDurableLarkOutboxRecord((await store.readOutbox(`control_notice_${firstDigest}`))!))
        .toMatchObject({ content: 'closed-notice-1' });
      expect(parseDurableLarkOutboxRecord((await store.readOutbox(`control_update_${firstDigest}`))!))
        .toMatchObject({ content: 'closed-card-1' });
      expect((await store.readControlOperation(first.control.operationId))?.reconciliation)
        .toMatchObject({ kind: 'canonical_commit' });

      for (let index = 0; index < 63; index++) {
        await commitDurableLarkSessionControl({
          facade,
          control: { ...first.control, operationId: `close-close-trim-${index}`, action: 'toggle_display' },
          session: closedV2,
          result: { status: 'active', displayMode: 'hidden' },
        });
      }
      const trimmed = parseDurablePrimarySessionRecord((await store.readSession('om_root::cli_test'))!);
      expect(trimmed.controls.some(entry => entry.operationId === first.control.operationId)).toBe(false);
      const beforeReplayRecord = await store.readSession('om_root::cli_test');
      const beforeReplayOperation = await store.readControlOperation(first.control.operationId);
      const acquired = await store.acquireSessionLease({
        sessionKey: 'om_root::cli_test', ownerId: facade.ownerId, leaseDurationMs: 60_000,
      });
      if (acquired.kind !== 'acquired') throw new Error('expected trimmed replay lease');
      const trimmedReplay = await runtime.resolve(first.control, {
        claim: first.claim, signal: new AbortController().signal,
      });
      if (trimmedReplay.kind !== 'target') throw new Error('expected trimmed close replay target');
      await trimmedReplay.target.commit(firstResult, new AbortController().signal, acquired.lease);
      expect(await store.readSession('om_root::cli_test')).toEqual(beforeReplayRecord);
      expect(await store.readControlOperation(first.control.operationId)).toEqual(beforeReplayOperation);
      expect(trimmed.controls.some(entry => entry.operationId === second.control.operationId)).toBe(true);
    } finally {
      await facade.stop();
      await store.close();
    }
  });

  it('commits a completed close after a benign canonical lineage write', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-control-benign-lineage-'));
    tempDirs.push(dir);
    let now = 1_000;
    const store = new SqliteDurableCoordinationStore(join(dir, 'coordination.db'), { now: () => now });
    const facade = createDurableSessionFacade({ store, ownerId: 'session-owner' });
    const initial = session({
      title: 'active-v1',
      remoteBackendState: { version: 1, provider: 'test-runner', generation: 1, remoteSessionId: 'compute-1' },
    });
    let persisted: Session | undefined = structuredClone(initial);
    let active: DaemonSession | undefined = {
      session: initial, larkAppId: 'cli_test', chatId: 'oc_chat', streamCardId: 'om_card',
    } as DaemonSession;
    const closeSession = vi.fn();
    const runtime = createDurableLarkSessionControlRuntime({
      larkAppId: 'cli_test', privateCard: false, store, facade: () => facade,
      listActiveSessions: () => active ? [active] : [], findActiveSession: () => active,
      listPersistedSessions: () => persisted ? [persisted] : [], getPersistedSession: () => persisted,
      materializeClosedSession: value => value,
      canOperate: () => true, closeSession,
      resumeSession: async () => ({ ok: false, error: 'not_closed' }),
      buildClosedCard: () => 'closed-card', buildActiveCard: () => 'active-card',
      closeResidualText: () => 'residual', closeRefusedText: () => 'refused', resumeRefusedText: error => error,
      now: () => now,
    });
    const input = directControl('lark-command', 'close', 'om_root', undefined, true);
    const dispatch = createDurableSessionControlDispatch({
      store, sessionOwnerId: facade.ownerId, resolve: runtime.resolve,
    });
    try {
      await admitDurableLarkSession({ facade, message: message(), session: initial });
      const resolved = await runtime.resolve(input.control, {
        claim: input.claim, signal: new AbortController().signal,
      });
      if (resolved.kind !== 'target') throw new Error('expected close target');
      const acquired = await store.acquireSessionLease({
        sessionKey: 'om_root::cli_test', ownerId: facade.ownerId, leaseDurationMs: 60_000,
      });
      if (acquired.kind !== 'acquired') throw new Error('expected close lease');
      await store.enqueueControlOperation({
        lease: acquired.lease,
        operation: {
          operationId: input.control.operationId,
          sessionKey: 'om_root::cli_test',
          payload: resolved.target.operationPayload,
          createdAt: 1,
        },
      });
      const begun = await store.beginControlOperationAttempt({
        lease: acquired.lease, operationId: input.control.operationId,
      });
      if (begun.kind !== 'applied') throw new Error('expected close attempt');
      const result = {
        version: 1, type: 'botmux.lark.session-control-result', action: 'close', sessionId: 'session-1',
        status: 'closed', cardJson: 'closed-card', noticeText: 'closed-notice',
      } as const;
      await store.completeControlOperationAttempt({ attempt: begun.attempt, result });

      now = 2_000;
      const lineage = {
        ...initial,
        remoteBackendState: { version: 1, provider: 'test-runner', generation: 2, remoteSessionId: 'compute-2' },
      } as Session;
      expect((await commitDurableLarkRemoteSnapshot({ facade, session: lineage })).kind).toBe('committed');
      const before = parseDurablePrimarySessionRecord((await store.readSession('om_root::cli_test'))!);
      expect(before.session.status).toBe('active');
      expect(before.controls).toHaveLength(0);
      expect((await store.readSession('om_root::cli_test'))!.updatedAt)
        .toBeGreaterThan((await store.readControlOperation(input.control.operationId))!.updatedAt);
      persisted = { ...lineage, status: 'closed', title: 'closed-v1', closedAt: '2026-10-09T00:05:00.000Z' };
      active = undefined;

      await expect(dispatch(input.control, {
        claim: input.claim, signal: new AbortController().signal,
      })).resolves.toEqual({ kind: 'settled' });
      expect(closeSession).not.toHaveBeenCalled();
      const final = parseDurablePrimarySessionRecord((await store.readSession('om_root::cli_test'))!);
      expect(final.session).toMatchObject({
        status: 'closed', title: 'closed-v1',
        remoteBackendState: { generation: 2, remoteSessionId: 'compute-2' },
      });
      expect(final.controls.map(entry => entry.operationId)).toContain(input.control.operationId);
      const digest = createHash('sha256').update(input.control.operationId, 'utf8').digest('hex');
      expect(await store.readOutbox(`control_notice_${digest}`)).toBeDefined();
      expect(await store.readOutbox(`control_update_${digest}`)).toBeDefined();
      expect(await store.readSessionLease('om_root::cli_test')).toBeUndefined();
    } finally {
      await facade.stop();
      await store.close();
    }
  });
});
