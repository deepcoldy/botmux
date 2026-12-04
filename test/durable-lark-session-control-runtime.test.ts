import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { t } from '../src/i18n/index.js';
import type { DaemonSession } from '../src/core/types.js';
import type { Session } from '../src/types.js';
import type { InboxClaim } from '../src/services/durable-coordination.js';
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
import { DurableSessionControlOwnerHandoffError } from '../src/services/durable-session-control-errors.js';
import type { DurableLarkMessageClaim } from '../src/services/durable-inbox-shadow.js';
import {
  admitDurableLarkSession,
  canonicalPrimarySession,
  parseDurablePrimarySessionRecord,
} from '../src/services/durable-session-primary.js';
import { durableSessionShadowProjection } from '../src/services/durable-session-shadow.js';
import { parseDurableLarkOutboxRecord } from '../src/services/durable-lark-outbox.js';
import { startDurableOutboxPump } from '../src/services/durable-outbox-pump.js';

const tempDirs: string[] = [];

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

function control(action: 'close' | 'resume' = 'close') {
  const data = {
    event_id: `evt_${action}`,
    action: { value: { action, session_id: 'session-1', root_id: 'om_root' } },
    operator: { open_id: 'ou_operator' },
    context: { open_message_id: 'om_card' },
  };
  const event = durableLarkSessionControlEvent({
    larkAppId: 'cli_test',
    eventId: durableLarkSessionControlEventId('cli_test', `evt_${action}`),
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
  operationId?: string,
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
        const enqueue = store.enqueueOutbox.bind(store);
        const interrupted = vi.spyOn(store, 'enqueueOutbox').mockImplementation(async input => {
          if (legacyCardOnly && input.message.messageId === 'control_notice_' + digest) {
            return { kind: 'inserted' as const };
          }
          if (input.message.messageId === 'control_update_' + digest) {
            if (legacyCardOnly) await enqueue(input);
            throw new Error('control interrupted');
          }
          return enqueue(input);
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
    }, new AbortController().signal)).rejects.toThrow(/result is invalid/);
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
      'lark-session-control:cli_test:session-1',
    ]);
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
      'lark-session-control:cli_test:session-1',
    ]);
    const canonical = await store.readSession('om_root::cli_test');
    expect(parseDurablePrimarySessionRecord(canonical!)).toMatchObject({
      session: { status: 'closed' },
      controls: [{ action: 'resume', result: { applied: false, error: 'anchor_occupied' } }],
    });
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
});
