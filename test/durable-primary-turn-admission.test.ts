import { describe, expect, it } from 'vitest';
import {
  appendDurablePrimaryInputCommit,
  durablePrimaryExistingTurnDisposition,
  durablePrimaryLiveWorkerProgressToken,
  durablePrimaryRejectedLiveSendDisposition,
  shouldPersistTriggeredMessage,
  forgetRemoteActiveTurnOwner,
  ownersWithNewProviderCommit,
  providerOwnerCandidates,
  rememberRemoteActiveTurnOwner,
  restoreRemoteActiveTurnOwner,
  settleRemoteActiveTurnOwner,
} from '../src/services/durable-primary-turn-admission.js';

function state(overrides: Record<string, unknown> = {}) {
  return {
    session: {},
    worker: { killed: false },
    cliReady: true,
    ...overrides,
  };
}

describe('durable primary existing-turn admission', () => {
  it('lets a dead worker reach cold refork but retries an in-flight start', () => {
    expect(durablePrimaryExistingTurnDisposition(
      state({ worker: null }),
      'om_next',
    )).toBe('ready');
    expect(durablePrimaryExistingTurnDisposition(
      state({ worker: { killed: true } }),
      'om_next',
    )).toBe('ready');
    expect(durablePrimaryExistingTurnDisposition(
      state({ worker: null, workerStartBlocker: 'in-flight-claim' }),
      'om_next',
    )).toBe('retry');
    expect(durablePrimaryExistingTurnDisposition(
      state({ worker: null, workerStartBlocker: 'pending-repo' }),
      'om_next',
    )).toBe('retry');
  });

  it('does not treat a durable queued-activation journal as a live start conflict', () => {
    expect(durablePrimaryExistingTurnDisposition(
      state({ worker: null }),
      'om_queued_recovery',
    )).toBe('ready');
  });

  it('retries before a live worker is ready or while another turn owns the session', () => {
    expect(durablePrimaryExistingTurnDisposition(
      state({ cliReady: false }),
      'om_next',
    )).toBe('retry');
    expect(durablePrimaryExistingTurnDisposition(
      state({ activeInteractiveTurn: { turnId: 'om_current' } }),
      'om_next',
    )).toBe('retry');
  });

  it('reuses a provider-submit marker before considering runtime busy state', () => {
    expect(durablePrimaryExistingTurnDisposition({
      session: {
        durablePrimaryInputCommits: [{
          version: 1,
          turnId: 'om_recovered',
          workerGeneration: 3,
          committedAt: '2026-10-18T00:00:00.000Z',
          dispatchAttempt: 2,
        }],
      },
      worker: null,
      cliReady: false,
      activeInteractiveTurn: { turnId: 'om_recovered' },
    }, 'om_recovered')).toBe('committed');
  });

  it('admits an uncommitted turn only on an idle ready worker', () => {
    expect(durablePrimaryExistingTurnDisposition(state(), 'om_next')).toBe('ready');
  });

  it('retries a primary live send until the worker proves acceptance', () => {
    expect(durablePrimaryRejectedLiveSendDisposition(true)).toBe('retry');
    expect(durablePrimaryRejectedLiveSendDisposition(false)).toBe('ignored');
  });

  it('does not persist triggered-message dedupe for an unadmitted primary retry', () => {
    expect(shouldPersistTriggeredMessage({
      durablePrimaryDispatch: true,
      handlerCompleted: true,
      admitted: false,
    })).toBe(false);
    expect(shouldPersistTriggeredMessage({
      durablePrimaryDispatch: true,
      handlerCompleted: true,
      admitted: true,
    })).toBe(true);
    expect(shouldPersistTriggeredMessage({
      durablePrimaryDispatch: false,
      handlerCompleted: true,
      admitted: false,
    })).toBe(true);
  });

  it('dedupes commit markers and retains only the newest bounded history', () => {
    const first = appendDurablePrimaryInputCommit([], {
      turnId: 'om_1', workerGeneration: 1, dispatchAttempt: 1,
      committedAt: '2026-10-18T00:00:00.000Z',
    }, 2);
    const duplicate = appendDurablePrimaryInputCommit(first.history, {
      turnId: 'om_1', workerGeneration: 2, dispatchAttempt: 2,
      committedAt: '2026-10-18T00:00:01.000Z',
    }, 2);
    const second = appendDurablePrimaryInputCommit(duplicate.history, {
      turnId: 'om_2', workerGeneration: 2,
      committedAt: '2026-10-18T00:00:02.000Z',
    }, 2);
    const third = appendDurablePrimaryInputCommit(second.history, {
      turnId: 'om_3', workerGeneration: 3,
      committedAt: '2026-10-18T00:00:03.000Z',
    }, 2);

    expect(first.added).toBe(true);
    expect(duplicate.added).toBe(false);
    expect(duplicate.history[0]).toMatchObject({ workerGeneration: 1, dispatchAttempt: 1 });
    expect(third.history.map(item => item.turnId)).toEqual(['om_2', 'om_3']);
  });
});

describe('remote active-turn owner recovery', () => {
  const caller = { requestUserOpenId: 'ou_user', requestLarkAppId: 'cli_app', senderType: 'user' as const };

  it('records exact committed owners, restores only that turn, and removes terminal history', () => {
    const ds: any = {
      larkAppId: 'cli_app', session: {},
      activeInteractiveTurn: { turnId: 'om_a', caller, userPrompt: 'A' },
    };
    expect(rememberRemoteActiveTurnOwner(ds, 'om_other', 1)).toBe(false);
    expect(rememberRemoteActiveTurnOwner(ds, 'om_a', 1)).toBe(true);
    ds.activeInteractiveTurn = { turnId: 'om_b', caller };
    expect(rememberRemoteActiveTurnOwner(ds, 'om_b', 2)).toBe(true);
    expect(ds.session.activeTurnOwners.map((owner: any) => owner.turnId)).toEqual(['om_a', 'om_b']);

    expect(restoreRemoteActiveTurnOwner(ds, 'om_a')).toBe(false);
    expect(ds.activeInteractiveTurn.turnId).toBe('om_b');
    ds.activeInteractiveTurn = undefined;
    expect(restoreRemoteActiveTurnOwner(ds, 'om_a')).toBe(true);
    expect(ds.activeInteractiveTurn).toMatchObject({ turnId: 'om_a', caller, userPrompt: 'A' });
    expect(ds.activeInteractiveTurn.caller).not.toBe(caller);

    expect(settleRemoteActiveTurnOwner(ds, { turnId: 'om_a', status: 'ambiguous' })).toBe(false);
    expect(ds.session.activeTurnOwners.map((owner: any) => owner.turnId)).toEqual(['om_a', 'om_b']);
    expect(restoreRemoteActiveTurnOwner(ds, 'om_a')).toBe(true);

    expect(forgetRemoteActiveTurnOwner(ds, 'om_a')).toBe(true);
    expect(ds.session.activeTurnOwners.map((owner: any) => owner.turnId)).toEqual(['om_b']);
    expect(forgetRemoteActiveTurnOwner(ds, 'om_b')).toBe(true);
    expect(ds.session.activeTurnOwners).toEqual([]);
  });

  it('keeps live provenance across JSON clones but rejects modified or terminal-replayed entries', () => {
    const ds: any = {
      larkAppId: 'cli_app', session: {},
      activeInteractiveTurn: { turnId: 'om_a', caller, userPrompt: 'A' },
    };
    expect(rememberRemoteActiveTurnOwner(ds, 'om_a', 1)).toBe(true);
    const original = JSON.parse(JSON.stringify(ds.session.activeTurnOwners[0]));
    ds.session.activeTurnOwners = [JSON.parse(JSON.stringify(original))];
    expect([...providerOwnerCandidates(ds.session, 'om_pending')].sort()).toEqual(['om_a', 'om_pending'].sort());

    ds.session.activeTurnOwners = [{
      ...original, caller: { ...original.caller, requestUserOpenId: 'ou_other' },
    }];
    expect([...providerOwnerCandidates(ds.session, 'om_pending')]).toEqual(['om_pending']);

    ds.session.activeTurnOwners = [original];
    expect([...providerOwnerCandidates(ds.session, 'om_pending')].sort()).toEqual(['om_a', 'om_pending'].sort());
    expect(forgetRemoteActiveTurnOwner(ds, 'om_a')).toBe(true);
    ds.session.activeTurnOwners = [original];
    expect([...providerOwnerCandidates(ds.session, 'om_pending')]).toEqual(['om_pending']);
  });

  it.each(['caller', 'controller'] as const)('rejects a foreign %s even with a new provider proof', field => {
    const previous = { turnId: 'om_previous', caller, recordedAtMs: 0 };
    const owner: any = { turnId: 'om_new', caller, recordedAtMs: 1 };
    if (field === 'caller') owner.caller = { ...caller, requestLarkAppId: 'cli_other' };
    else owner.controller = { ...caller, requestLarkAppId: 'cli_other' };
    const current: any = {
      larkAppId: 'cli_app', activeTurnOwners: [previous], durablePrimaryInputCommits: [],
    };
    const next: any = {
      activeTurnOwners: [owner],
      durablePrimaryInputCommits: [{
        version: 1, turnId: 'om_new', workerGeneration: 1, committedAt: '2026-10-18T00:00:00.000Z',
      }],
    };
    expect(ownersWithNewProviderCommit(current, next, new Set(['om_new']))).toEqual([previous]);
  });

  it('fails closed for foreign or missing recovered owner identity', () => {
    const ds: any = { larkAppId: 'cli_app', session: {}, activeInteractiveTurn: undefined };
    expect(restoreRemoteActiveTurnOwner(ds, 'om_missing')).toBe(false);
    ds.session.activeTurnOwners = [{
      turnId: 'om_foreign', caller: { ...caller, requestLarkAppId: 'cli_other' }, recordedAtMs: 1,
    }];
    expect(restoreRemoteActiveTurnOwner(ds, 'om_foreign')).toBe(false);
    expect(ds.activeInteractiveTurn).toBeUndefined();
  });
});

describe('durablePrimaryLiveWorkerProgressToken (#2062 F7)', () => {
  it('stays equal while the same worker keeps refusing and changes on respawn or replacement', () => {
    const same = durablePrimaryLiveWorkerProgressToken({ workerGeneration: 3, worker: { pid: 4100 } });
    expect(durablePrimaryLiveWorkerProgressToken({ workerGeneration: 3, worker: { pid: 4100 } })).toBe(same);
    expect(durablePrimaryLiveWorkerProgressToken({ workerGeneration: 4, worker: { pid: 4100 } })).not.toBe(same);
    expect(durablePrimaryLiveWorkerProgressToken({ workerGeneration: 3, worker: { pid: 4200 } })).not.toBe(same);
    expect(durablePrimaryLiveWorkerProgressToken({ worker: null })).not.toBe(same);
  });
});
