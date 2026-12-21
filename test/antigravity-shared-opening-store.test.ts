import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

let dir: string;

vi.mock('../src/config.js', () => ({ config: { session: { get dataDir() { return dir; } } } }));
vi.mock('../src/utils/logger.js', () => ({ logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

import * as store from '../src/services/session-store.js';
import { clearCodexInstanceBots, registerCodexInstanceBot } from '../src/services/codex-instance-pool.js';
import {
  antigravitySharedOpeningTakeoverWriteOptions,
  captureAntigravitySharedOpeningTakeoverSnapshot,
  consumeAntigravitySharedOpeningForTakeover,
  openAntigravitySharedConversation,
} from '../src/core/shared-antigravity-opening.js';
import { findConflictingAntigravitySharedBinding } from '../src/core/command-handler.js';
import { DEFAULT_ANTIGRAVITY_CLI_SERVER_FILE } from '../src/core/existing-app-server.js';
import type { BotConfig } from '../src/bot-registry.js';

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'botmux-agy-opening-store-'));
  clearCodexInstanceBots();
  registerCodexInstanceBot({
    larkAppId: 'agy-create-app',
    larkAppSecret: 'secret',
    cliId: 'antigravity',
    existingAppServer: {
      serverFile: DEFAULT_ANTIGRAVITY_CLI_SERVER_FILE,
      newTopics: 'create',
    },
  } as BotConfig);
  store.init('agy-create-app');
});

afterEach(() => {
  clearCodexInstanceBots();
  rmSync(dir, { recursive: true, force: true });
});

describe('session-store persistence & semantic-CAS for Antigravity newTopics: create', () => {
  it('seeds antigravitySharedOpening only on ordinary-feishu topics, commits via Checkpoint 3 CAS, and preserves state against stale writes', async () => {
    const ordinary = store.createSession('oc_chat', 'om_root_ord', 'New Shared Topic', 'group', 'thread', {
      source: 'ordinary-feishu',
    });
    expect(ordinary.cliId).toBe('antigravity');
    expect(ordinary.antigravitySharedOpening).toEqual({
      serverFile: DEFAULT_ANTIGRAVITY_CLI_SERVER_FILE,
    });

    const external = store.createSession('oc_chat', 'om_root_ext', 'External Trigger', 'group', 'thread', {
      source: 'external',
    });
    expect(external.antigravitySharedOpening).toBeUndefined();

    // Prepare opening fields (frozen home + cwd + title + route revision)
    const home = '/tmp/agy-store-home';
    store.mutateOwnedSessionsAtomically([ordinary.sessionId], rows => {
      const row = rows.get(ordinary.sessionId)!;
      row.antigravitySharedOpening = {
        serverFile: DEFAULT_ANTIGRAVITY_CLI_SERVER_FILE,
        home,
        cwd: home,
        title: 'New Shared Topic',
        projectRouteRevision: row.projectRouteRevision,
      };
    }, { sharedThreadOpeningWrite: true });

    const staleBeforeOpening = structuredClone(store.getOwnedSession(ordinary.sessionId)!);

    // Direct unguarded sharedServer write without Checkpoint 2 must STILL fail closed
    const smuggled = structuredClone(staleBeforeOpening);
    smuggled.cliSessionId = '99999999-1111-2222-3333-444444444444';
    smuggled.sharedServer = {
      transport: 'agy-connect',
      serverFile: DEFAULT_ANTIGRAVITY_CLI_SERVER_FILE,
      home,
    };
    expect(() => store.updateSession(smuggled)).toThrow(/requires an explicit transition write/);

    // Complete 3-checkpoint durable opening against real SQLite
    const convId = await openAntigravitySharedConversation(
      change => store.mutateOwnedSessionsAtomically(
        [ordinary.sessionId],
        rows => change(rows.get(ordinary.sessionId)!),
        { sharedThreadOpeningWrite: true },
      ).result,
      {
        async createConversation() {
          // While phase === 'creating', an /adopt transition must be rejected by CAS
          const racingAdopt = structuredClone(store.getOwnedSession(ordinary.sessionId)!);
          racingAdopt.cliSessionId = 'aaaaaaaa-1111-2222-3333-444444444444';
          racingAdopt.sharedServer = {
            transport: 'agy-connect',
            serverFile: DEFAULT_ANTIGRAVITY_CLI_SERVER_FILE,
            home,
          };
          expect(() => store.updateSession(racingAdopt, {
            antigravitySharedBindingTransition: {
              expectedSharedServer: undefined,
              expectedCliSessionId: undefined,
              expectedLastTurn: racingAdopt.lastTurn,
              expectedLastHumanMessageAt: racingAdopt.lastHumanMessageAt,
            },
          })).toThrow(/no longer matches the durable session/);

          return { conversationId: '77777777-8888-9999-aaaa-bbbbbbbbbbbb', title: 'New Shared Topic' };
        },
        async getConversation(cid) {
          return { conversationId: cid, title: 'New Shared Topic' };
        },
      },
      { model: 'gemini-helium-medium', reasoningEffort: 'high' },
    );

    expect(convId).toBe('77777777-8888-9999-aaaa-bbbbbbbbbbbb');

    // Stale pre-opening writer cannot rewind antigravitySharedOpening or wipe sharedServer
    staleBeforeOpening.title = 'Renamed After Binding';
    store.updateSession(staleBeforeOpening);

    // Clear pendingDefaults (as prompt_ready ACK does) and ensure stale writer cannot resurrect it
    const snapshotWithDefaults = structuredClone(store.getOwnedSession(ordinary.sessionId)!);
    expect(snapshotWithDefaults.antigravitySharedOpening?.pendingDefaults).toEqual({
      model: 'gemini-helium-medium',
      reasoningEffort: 'high',
    });

    store.mutateOwnedSessionsAtomically([ordinary.sessionId], rows => {
      const row = rows.get(ordinary.sessionId)!;
      if (row.antigravitySharedOpening) delete row.antigravitySharedOpening.pendingDefaults;
    }, { sharedThreadOpeningWrite: true });

    // Stale writer carrying pendingDefaults must not resurrect it
    snapshotWithDefaults.title = 'Another Late Title';
    store.updateSession(snapshotWithDefaults);

    // Reload SQLite from disk and verify final durable state
    store.init('agy-create-app');
    const reloaded = store.getOwnedSession(ordinary.sessionId);
    expect(reloaded?.cliSessionId).toBe('77777777-8888-9999-aaaa-bbbbbbbbbbbb');
    expect(reloaded?.sharedServer).toEqual({
      transport: 'agy-connect',
      serverFile: DEFAULT_ANTIGRAVITY_CLI_SERVER_FILE,
      home,
    });
    expect(reloaded?.antigravitySharedOpening?.phase).toBe('created');
    expect(reloaded?.antigravitySharedOpening?.pendingDefaults).toBeUndefined();
    expect(reloaded?.title).toBe('Another Late Title');
  });

  it('blocks cross-topic /adopt during Checkpoint 2 -> Checkpoint 3 window and allows explicit /adopt transition to clear and roll back non-creating opening', () => {
    const home = '/tmp/agy-store-cross-topic';
    const topicA = store.createSession('oc_chat', 'om_root_a', 'Topic A', 'group', 'thread', {
      source: 'ordinary-feishu',
    });
    const topicB = store.createSession('oc_chat', 'om_root_b', 'Topic B', 'group', 'thread', {
      source: 'ordinary-feishu',
    });
    const convA = 'cccccccc-1111-2222-3333-444444444444';
    const convB = 'dddddddd-1111-2222-3333-444444444444';

    // Topic A completes Checkpoint 2 (phase === 'created', conversationId persisted, sharedServer not yet bound)
    store.mutateOwnedSessionsAtomically([topicA.sessionId], rows => {
      const row = rows.get(topicA.sessionId)!;
      row.antigravitySharedOpening = {
        serverFile: DEFAULT_ANTIGRAVITY_CLI_SERVER_FILE,
        home,
        cwd: home,
        title: 'Topic A',
        projectRouteRevision: row.projectRouteRevision,
        phase: 'created',
        conversationId: convA,
      };
    }, { sharedThreadOpeningWrite: true });

    // 1. findConflictingAntigravitySharedBinding detects Topic A's created-phase reservation
    expect(findConflictingAntigravitySharedBinding(convA, topicB.sessionId, [], store.listSessions()))
      .toBe(topicA.sessionId);

    // 2. Even if Topic B bypasses the in-memory check, SQLite persistRow rejects double-binding convA
    const adoptConflict = structuredClone(store.getOwnedSession(topicB.sessionId)!);
    adoptConflict.cliSessionId = convA;
    adoptConflict.sharedServer = {
      transport: 'agy-connect',
      serverFile: DEFAULT_ANTIGRAVITY_CLI_SERVER_FILE,
      home,
    };
    delete adoptConflict.antigravitySharedOpening;
    expect(() => store.updateSession(adoptConflict, {
      antigravitySharedBindingTransition: {
        expectedSharedServer: undefined,
        expectedCliSessionId: undefined,
        expectedLastTurn: adoptConflict.lastTurn,
        expectedLastHumanMessageAt: adoptConflict.lastHumanMessageAt,
      },
    })).toThrow(/already bound to active session/);

    // 3. Explicit /adopt on Topic A (binding a different convB) cleanly clears non-creating antigravitySharedOpening
    const beforeAdoptA = structuredClone(store.getOwnedSession(topicA.sessionId)!);
    const adoptedA = structuredClone(beforeAdoptA);
    adoptedA.cliSessionId = convB;
    adoptedA.sharedServer = {
      transport: 'agy-connect',
      serverFile: DEFAULT_ANTIGRAVITY_CLI_SERVER_FILE,
      home,
    };
    delete adoptedA.antigravitySharedOpening;
    store.updateSession(adoptedA, {
      antigravitySharedBindingTransition: {
        expectedSharedServer: beforeAdoptA.sharedServer,
        expectedCliSessionId: beforeAdoptA.cliSessionId,
        expectedLastTurn: beforeAdoptA.lastTurn,
        expectedLastHumanMessageAt: beforeAdoptA.lastHumanMessageAt,
      },
    });
    expect(adoptedA.antigravitySharedOpening).toBeUndefined();
    store.init('agy-create-app');
    const afterAdoptA = store.getOwnedSession(topicA.sessionId)!;
    expect(afterAdoptA.cliSessionId).toBe(convB);
    expect(afterAdoptA.antigravitySharedOpening).toBeUndefined();

    // 4. Rollback via antigravitySharedBindingTransition cleanly restores the previous antigravitySharedOpening
    const rollbackA = structuredClone(beforeAdoptA);
    store.updateSession(rollbackA, {
      antigravitySharedBindingTransition: {
        expectedSharedServer: afterAdoptA.sharedServer,
        expectedCliSessionId: afterAdoptA.cliSessionId,
        expectedLastTurn: afterAdoptA.lastTurn,
        expectedLastHumanMessageAt: afterAdoptA.lastHumanMessageAt,
      },
    });
    store.init('agy-create-app');
    const afterRollbackA = store.getOwnedSession(topicA.sessionId)!;
    expect(afterRollbackA.sharedServer).toBeUndefined();
    expect(afterRollbackA.antigravitySharedOpening?.conversationId).toBe(convA);
    expect(afterRollbackA.antigravitySharedOpening?.phase).toBe('created');
  });

  it('prevents stale snapshots from resurrecting cleared creating/created openings, rejects conflicting /adopt rollback, and rejects conflicting closed-session reactivation', () => {
    const home = '/tmp/agy-store-regressions';
    const convX = 'eeeeeeee-1111-2222-3333-444444444444';
    const convY = 'ffffffff-1111-2222-3333-444444444444';

    // Regression 1: definite refusal clears phase: 'creating' -> stale snapshot holding 'creating' MUST NOT resurrect it
    const topic1 = store.createSession('oc_chat', 'om_root_r1', 'Topic R1', 'group', 'thread', {
      source: 'ordinary-feishu',
    });
    store.mutateOwnedSessionsAtomically([topic1.sessionId], rows => {
      const row = rows.get(topic1.sessionId)!;
      row.antigravitySharedOpening = {
        serverFile: DEFAULT_ANTIGRAVITY_CLI_SERVER_FILE,
        home,
        cwd: home,
        title: 'Topic R1',
        projectRouteRevision: row.projectRouteRevision,
        phase: 'creating',
      };
    }, { sharedThreadOpeningWrite: true });
    const staleCreatingSnapshot = structuredClone(store.getOwnedSession(topic1.sessionId)!);
    expect(staleCreatingSnapshot.antigravitySharedOpening?.phase).toBe('creating');

    // Explicit clear of 'creating' after definite refusal
    store.mutateOwnedSessionsAtomically([topic1.sessionId], rows => {
      const row = rows.get(topic1.sessionId)!;
      if (row.antigravitySharedOpening) delete row.antigravitySharedOpening.phase;
    }, { sharedThreadOpeningWrite: true });

    // Stale ordinary metadata write carrying old phase: 'creating'
    staleCreatingSnapshot.title = 'Topic R1 Metadata Update';
    store.updateSession(staleCreatingSnapshot);
    expect(staleCreatingSnapshot.antigravitySharedOpening?.phase).toBeUndefined();
    store.init('agy-create-app');
    const reloaded1 = store.getOwnedSession(topic1.sessionId)!;
    expect(reloaded1.title).toBe('Topic R1 Metadata Update');
    expect(reloaded1.antigravitySharedOpening?.phase).toBeUndefined();

    // Regression 2: /adopt clears antigravitySharedOpening -> stale snapshot holding 'created' MUST NOT resurrect it
    const topic2 = store.createSession('oc_chat', 'om_root_r2', 'Topic R2', 'group', 'thread', {
      source: 'ordinary-feishu',
    });
    store.mutateOwnedSessionsAtomically([topic2.sessionId], rows => {
      const row = rows.get(topic2.sessionId)!;
      row.antigravitySharedOpening = {
        serverFile: DEFAULT_ANTIGRAVITY_CLI_SERVER_FILE,
        home,
        cwd: home,
        title: 'Topic R2',
        projectRouteRevision: row.projectRouteRevision,
        phase: 'created',
        conversationId: convX,
      };
    }, { sharedThreadOpeningWrite: true });
    const staleCreatedSnapshot = structuredClone(store.getOwnedSession(topic2.sessionId)!);

    // Topic 2 runs /adopt convY, clearing antigravitySharedOpening
    const adoptTopic2 = structuredClone(staleCreatedSnapshot);
    adoptTopic2.cliSessionId = convY;
    adoptTopic2.sharedServer = {
      transport: 'agy-connect',
      serverFile: DEFAULT_ANTIGRAVITY_CLI_SERVER_FILE,
      home,
    };
    delete adoptTopic2.antigravitySharedOpening;
    store.updateSession(adoptTopic2, {
      antigravitySharedBindingTransition: {
        expectedSharedServer: staleCreatedSnapshot.sharedServer,
        expectedCliSessionId: staleCreatedSnapshot.cliSessionId,
        expectedLastTurn: staleCreatedSnapshot.lastTurn,
        expectedLastHumanMessageAt: staleCreatedSnapshot.lastHumanMessageAt,
      },
    });

    // Stale ordinary metadata write carrying old phase: 'created' MUST NOT resurrect antigravitySharedOpening
    const lateMeta = structuredClone(staleCreatedSnapshot);
    lateMeta.title = 'Topic R2 Late Title';
    store.updateSession(lateMeta);
    expect(lateMeta.antigravitySharedOpening).toBeUndefined();
    store.init('agy-create-app');
    const reloaded2 = store.getOwnedSession(topic2.sessionId)!;
    expect(reloaded2.cliSessionId).toBe(convY);
    expect(reloaded2.antigravitySharedOpening).toBeUndefined();

    // Regression 3: Another active topic adopts convX -> /adopt rollback on Topic 2 restoring created(convX) MUST be rejected
    const topic3 = store.createSession('oc_chat', 'om_root_r3', 'Topic R3', 'group', 'thread', {
      source: 'ordinary-feishu',
    });
    const adoptTopic3 = structuredClone(store.getOwnedSession(topic3.sessionId)!);
    adoptTopic3.cliSessionId = convX;
    adoptTopic3.sharedServer = {
      transport: 'agy-connect',
      serverFile: DEFAULT_ANTIGRAVITY_CLI_SERVER_FILE,
      home,
    };
    delete adoptTopic3.antigravitySharedOpening;
    store.updateSession(adoptTopic3, {
      antigravitySharedBindingTransition: {
        expectedSharedServer: undefined,
        expectedCliSessionId: undefined,
        expectedLastTurn: adoptTopic3.lastTurn,
        expectedLastHumanMessageAt: adoptTopic3.lastHumanMessageAt,
      },
    });

    const conflictingRollback = structuredClone(staleCreatedSnapshot);
    expect(() => store.updateSession(conflictingRollback, {
      antigravitySharedBindingTransition: {
        expectedSharedServer: reloaded2.sharedServer,
        expectedCliSessionId: reloaded2.cliSessionId,
        expectedLastTurn: reloaded2.lastTurn,
        expectedLastHumanMessageAt: reloaded2.lastHumanMessageAt,
      },
    })).toThrow(/already bound to active session/);

    // Topic 2 remains safely bound to convY
    store.init('agy-create-app');
    expect(store.getOwnedSession(topic2.sessionId)?.cliSessionId).toBe(convY);
    expect(store.getOwnedSession(topic2.sessionId)?.antigravitySharedOpening).toBeUndefined();

    // Regression 4: Closed session holding created(convX) cannot be reactivated while Topic 3 actively occupies convX
    const topic4 = store.createSession('oc_chat', 'om_root_r4', 'Topic R4', 'group', 'thread', {
      source: 'ordinary-feishu',
    });
    store.mutateOwnedSessionsAtomically([topic4.sessionId], rows => {
      const row = rows.get(topic4.sessionId)!;
      row.status = 'closed';
      row.antigravitySharedOpening = {
        serverFile: DEFAULT_ANTIGRAVITY_CLI_SERVER_FILE,
        home,
        cwd: home,
        title: 'Topic R4',
        projectRouteRevision: row.projectRouteRevision,
        phase: 'created',
        conversationId: convX,
      };
    }, { sharedThreadOpeningWrite: true });
    store.init('agy-create-app');
    expect(store.getOwnedSession(topic4.sessionId)?.status).toBe('closed');
    expect(() => store.reactivateClosedSession(topic4.sessionId)).toThrow(/already bound to active session/);
    // Closed session remains closed in SQLite
    store.init('agy-create-app');
    expect(store.getOwnedSession(topic4.sessionId)?.status).toBe('closed');
  });

  it('consumes an unbound opening for an authorized takeover and restores it through the rollback CAS', () => {
    const ordinary = store.createSession('oc_chat', 'om_root_takeover', 'Takeover opening', 'group', 'thread', {
      source: 'ordinary-feishu',
    });
    const home = join(dir, 'takeover-home');
    store.mutateOwnedSessionsAtomically([ordinary.sessionId], rows => {
      const row = rows.get(ordinary.sessionId)!;
      row.antigravitySharedOpening = {
        serverFile: DEFAULT_ANTIGRAVITY_CLI_SERVER_FILE,
        home,
        cwd: home,
        title: 'Takeover opening',
        projectRouteRevision: row.projectRouteRevision,
      };
    }, { sharedThreadOpeningWrite: true });

    const previousRow = structuredClone(store.getOwnedSession(ordinary.sessionId)!);
    const previous = captureAntigravitySharedOpeningTakeoverSnapshot(previousRow);
    const imported = structuredClone(previousRow);
    imported.cliSessionId = 'native-resume-target';
    imported.projectRouteRevision = (imported.projectRouteRevision ?? 1) + 1;
    store.updateSession(imported, consumeAntigravitySharedOpeningForTakeover(imported, previous));

    const committed = store.getOwnedSession(ordinary.sessionId)!;
    expect(committed.cliSessionId).toBe('native-resume-target');
    expect(committed.antigravitySharedOpening).toBeUndefined();
    const importedTransition = captureAntigravitySharedOpeningTakeoverSnapshot(committed);

    // A rollback restores the old route AND the opening in the same semantic CAS.
    const restored = structuredClone(committed);
    restored.cliSessionId = previousRow.cliSessionId;
    restored.projectRouteRevision = previousRow.projectRouteRevision;
    restored.antigravitySharedOpening = structuredClone(previous.antigravitySharedOpening);
    store.updateSession(restored, antigravitySharedOpeningTakeoverWriteOptions(previous, importedTransition));

    store.init('agy-create-app');
    const durable = store.getOwnedSession(ordinary.sessionId)!;
    expect(durable.cliSessionId).toBe(previousRow.cliSessionId);
    expect(durable.projectRouteRevision).toBe(previousRow.projectRouteRevision);
    expect(durable.antigravitySharedOpening).toEqual(previous.antigravitySharedOpening);
  });
});
