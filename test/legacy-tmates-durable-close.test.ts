import './helpers/require-fenced-data-dir.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { config } from '../src/config.js';
import type { DaemonSession } from '../src/core/types.js';
import type { Session } from '../src/types.js';
import type { DurableLarkMessageClaim } from '../src/services/durable-inbox-shadow.js';
import type { InboxClaim } from '../src/services/durable-coordination.js';
import { SqliteDurableCoordinationStore } from '../src/services/sqlite-durable-coordination.js';
import { createDurableSessionFacade } from '../src/services/durable-session-facade.js';
import { admitDurableLarkSession } from '../src/services/durable-session-primary.js';
import {
  durableLarkSessionControlEvent,
  durableLarkSessionControlEventId,
  durableLarkSessionControlPartition,
  parseDurableLarkSessionControlClaim,
  durableDirectSessionControlEvent,
  parseDurableSessionControlClaim,
} from '../src/services/durable-lark-session-control.js';
import { createDurableLarkSessionControlRuntime } from '../src/services/durable-lark-session-control-runtime.js';
import { createDurableSessionControlDispatch } from '../src/services/durable-session-control-dispatch.js';
import { startDurableOutboxPump } from '../src/services/durable-outbox-pump.js';
import { parseDurableLarkOutboxRecord } from '../src/services/durable-lark-outbox.js';
import {
  deliverLegacyTMatesNoticeWithFallback,
  registerLegacyTMatesOutboxDelivery,
  requestLegacyTMatesRetirementDelivery,
  scheduleLegacyTMatesRetirementRetry,
} from '../src/core/legacy-tmates-delivery.js';
import { legacyTMatesResidualClause, legacyTMatesResidualForRow } from '../src/core/legacy-tmates.js';
import * as sessionStore from '../src/services/session-store.js';

const APP = 'cli_legacy_durable_close';
let root: string;
let previousDataDir: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'legacy-tmates-durable-close-'));
  previousDataDir = config.session.dataDir;
  config.session.dataDir = root;
  sessionStore.init(APP);
});

afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
  config.session.dataDir = previousDataDir;
  rmSync(root, { recursive: true, force: true });
});

function seedActiveLegacy(): Session {
  const session = sessionStore.createSession('oc_legacy', 'om_legacy', 'legacy', 'group');
  session.larkAppId = APP;
  session.backendType = 'remote-runner';
  session.cliId = 'remote-runner';
  session.cliSessionId = 'native-old';
  session.lastCliInput = 'old turn';
  session.wrapperCli = 'botmux tmates-runner';
  session.remoteBackendState = {
    version: 1, provider: 'tmates', generation: 1,
    remoteSessionId: 'runner-uuid', agentThreadId: '123456',
  };
  sessionStore.updateSession(session);
  return session;
}

function durableMessage(): DurableLarkMessageClaim {
  return {
    eventType: 'lark.im.message.receive_v1',
    eventId: 'im.message.receive_v1:cli_legacy_durable_close:om_turn',
    partitionKey: 'lark-message-routing:cli_legacy_durable_close:oc_legacy',
    larkAppId: APP,
    messageId: 'om_turn',
    attempts: 1,
    data: { message: { message_id: 'om_turn' } },
  };
}

function durableClose(sessionId: string, source: 'lark-card' | 'lark-command') {
  if (source === 'lark-command') {
    const event = durableDirectSessionControlEvent({
      source,
      larkAppId: APP,
      operationId: `${source}.session-control:${APP}:${sessionId}:1:close`,
      action: 'close',
      sessionId,
      rootId: 'om_legacy',
      operatorOpenId: 'ou_operator',
      cardMessageId: 'om_card',
      now: 2,
    });
    const claim: InboxClaim = {
      event, workerId: 'control-worker', claimEpoch: 1, claimUntil: 60_000, attempts: 1,
    };
    return { claim, control: parseDurableSessionControlClaim(claim) };
  }
  const data = {
    event_id: 'evt_legacy_close',
    action: { value: { action: 'close', session_id: sessionId, root_id: 'om_legacy' } },
    operator: { open_id: 'ou_operator' },
    context: { open_message_id: 'om_card' },
  };
  const event = durableLarkSessionControlEvent({
    larkAppId: APP,
    eventId: durableLarkSessionControlEventId(APP, 'evt_legacy_close'),
    partitionKey: durableLarkSessionControlPartition(APP, sessionId),
    data,
    now: 2,
  });
  const claim: InboxClaim = {
    event, workerId: 'control-worker', claimEpoch: 1, claimUntil: 60_000, attempts: 1,
  };
  return { claim, control: parseDurableLarkSessionControlClaim(claim) };
}

describe('legacy TMates durable close delivery ownership', () => {
  it.each(['lark-card', 'lark-command'] as const)('acks one delivery and never enqueues a generic notice for startup replay (%s)', async source => {
    vi.useFakeTimers();
    const dir = mkdtempSync(join(tmpdir(), 'legacy-tmates-durable-coordination-'));
    const store = new SqliteDurableCoordinationStore(join(dir, 'coordination.db'), { now: () => 10 });
    const facade = createDurableSessionFacade({ store, ownerId: 'session-owner' });
    try {
      const persisted = seedActiveLegacy();
      let active = { session: persisted, larkAppId: APP, chatId: persisted.chatId, streamCardId: 'om_card' } as DaemonSession;
      await admitDurableLarkSession({ facade, message: durableMessage(), session: persisted });
      const runtimeDeliveries: string[][] = [];
      const ackErrors: unknown[] = [];
      let closeCalls = 0;
      registerLegacyTMatesOutboxDelivery(async notice => {
        runtimeDeliveries.push([...(notice.remoteTaskIds ?? [])]);
        return deliverLegacyTMatesNoticeWithFallback({
          primary: async () => 'om_legacy_runtime',
          acknowledge: () => sessionStore.clearLegacyTMatesRetirementNotice(notice.sessionId, {
            remoteTaskIds: notice.remoteTaskIds ?? [],
          }),
          onError: error => ackErrors.push(error),
        });
      });
      const runtime = createDurableLarkSessionControlRuntime({
        larkAppId: APP,
        privateCard: false,
        store,
        facade: () => facade,
        listActiveSessions: () => active ? [active] : [],
        findActiveSession: () => active,
        listPersistedSessions: () => sessionStore.listSessions(),
        getPersistedSession: id => sessionStore.getOwnedSession(id),
        materializeClosedSession: value => value,
        canOperate: () => true,
        closeSession: async () => {
          closeCalls += 1;
          sessionStore.closeSession(persisted.sessionId, {
            parkLegacyTMatesRetirement: { remoteTaskIds: ['123456'] },
          });
          active = undefined as never;
          return {
            ok: true,
            outcome: 'closed_with_residual',
            alreadyClosed: false,
            residual: legacyTMatesResidualForRow(sessionStore.getOwnedSession(persisted.sessionId)),
          };
        },
        resumeSession: async () => ({ ok: false, error: 'not_closed' }),
        buildClosedCard: () => 'closed',
        buildActiveCard: () => 'active',
        closeResidualText: residual => legacyTMatesResidualClause(residual.taskId),
        reconcileLegacyTMatesRetirement: scheduleLegacyTMatesRetirementRetry,
        closeRefusedText: error => error,
        resumeRefusedText: error => error,
        now: () => 10,
      });
      const input = durableClose(persisted.sessionId, source);
      const dispatch = createDurableSessionControlDispatch({
        store, sessionOwnerId: facade.ownerId, resolve: runtime.resolve,
      });
      await expect(dispatch(input.control, {
        claim: input.claim, signal: new AbortController().signal,
      })).resolves.toEqual({ kind: 'settled' });

      const genericDurableDeliveries: string[] = [];
      const drainGeneric = async () => {
        const durablePump = startDurableOutboxPump({
          store, workerId: 'fake-lark', concurrency: 1, intervalMs: 60_000,
          deliver: async record => {
            genericDurableDeliveries.push(parseDurableLarkOutboxRecord(record).content);
            return { kind: 'delivered', receipt: { providerMessageId: record.messageId } };
          },
        });
        try { await durablePump.ready; } finally { await durablePump.stop(); }
      };
      await drainGeneric();

      await vi.advanceTimersByTimeAsync(1_000);
      expect(runtimeDeliveries).toEqual([['123456']]);
      expect(genericDurableDeliveries).toEqual([]);
      expect(ackErrors).toEqual([]);
      expect(sessionStore.getOwnedSession(persisted.sessionId)?.legacyTMatesRetirementNotice).toBeUndefined();

      // Replaying the same control must not add either delivery, including the
      // ordinary lark-command close notice synthesized by result().
      await expect(dispatch(input.control, {
        claim: input.claim, signal: new AbortController().signal,
      })).resolves.toEqual({ kind: 'settled' });
      await drainGeneric();
      await vi.advanceTimersByTimeAsync(5_000);
      expect(closeCalls).toBe(1);
      expect(runtimeDeliveries).toEqual([['123456']]);
      expect(genericDurableDeliveries).toEqual([]);

      // A fresh startup pump sees the acknowledged marker and does not replay.
      const startupReplayDeliveries: string[][] = [];
      registerLegacyTMatesOutboxDelivery(async notice => {
        startupReplayDeliveries.push([...(notice.remoteTaskIds ?? [])]);
        return 'delivered';
      });
      const replayOutcome = await requestLegacyTMatesRetirementDelivery({
        kind: 'legacy_tmates_retirement', sessionId: persisted.sessionId,
        larkAppId: APP, chatId: persisted.chatId, rootMessageId: persisted.rootMessageId,
        remoteTaskIds: ['123456'],
      });
      expect(replayOutcome).toBe('delivered');
      expect(startupReplayDeliveries).toEqual([]);
    } finally {
      await facade.stop();
      await store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
