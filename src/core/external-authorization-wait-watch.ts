import type { DaemonSession } from './types.js';
import { remoteRetirementAdmissionPhase } from './types.js';
import {
  ExternalAuthorizationWaitStore,
  mergeExternalAuthorizationTurns,
  type ExternalAuthorizationDispatch,
  type ExternalAuthorizationWait,
} from '../services/external-authorization-wait-store.js';
import {
  continueAfterExternalAuthorization,
  matchingExternalAuthorizationTurns,
  type ExternalAuthorizationContinuationOutcome,
} from './external-authorization-continuation.js';

export interface ExternalAuthorizationWatchTarget {
  larkAppId: string;
  openId: string;
  cardGeneration: string;
  turnId: string;
  until: number;
}

export type ExternalAuthorizationWatchResult =
  'submitted' | 'expired' | 'authorized_without_continuation' | 'dispatch_unknown';

interface Watch {
  ds: DaemonSession;
  wait: ExternalAuthorizationWait;
  saved: boolean;
  timer?: NodeJS.Timeout;
  nudged?: boolean;
  reservation?: ExternalAuthorizationDispatch;
  result?: ExternalAuthorizationWatchResult;
}

export function createExternalAuthorizationWatch(deps: {
  store: ExternalAuthorizationWaitStore;
  isLocal(ds: DaemonSession): boolean;
  ownsSession(ds: DaemonSession): boolean;
  ensureOwner(ds: DaemonSession): Promise<boolean>;
  readDone(ds: DaemonSession, wait: ExternalAuthorizationWait): Promise<boolean>;
  continueAfter?: typeof continueAfterExternalAuthorization;
  matchingTurns?: typeof matchingExternalAuthorizationTurns;
  reattachWorker(ds: DaemonSession, stillWaiting: () => boolean): Promise<void>;
  begin(ds: DaemonSession, wait: ExternalAuthorizationWait, turnIds: readonly string[]): void;
  settle(ds: DaemonSession, wait: ExternalAuthorizationWait, turnIds: readonly string[], result: ExternalAuthorizationWatchResult, stillCurrent: () => boolean): Promise<void>;
  warn(ds: DaemonSession, error: unknown): void;
  now?: () => number;
  pollMs?: number;
}) {
  const now = deps.now ?? Date.now;
  const pollMs = deps.pollMs ?? 5_000;
  const sessions = new Map<string, Map<string, Watch>>();
  const sessionKey = (ds: DaemonSession) => `${ds.larkAppId}:${ds.session.sessionId}`;
  const watches = (ds: DaemonSession) => sessions.get(sessionKey(ds));
  const current = (watch: Watch) => watches(watch.ds)?.get(watch.wait.openId) === watch;
  const local = (ds: DaemonSession) => ds.session.status === 'active' && deps.isLocal(ds);
  const canAct = (ds: DaemonSession) => local(ds) && !remoteRetirementAdmissionPhase(ds);
  const matchingTurns = (ds: DaemonSession, wait: ExternalAuthorizationWait) =>
    (deps.matchingTurns ?? matchingExternalAuthorizationTurns)(ds, { openId: wait.openId, turnIds: wait.turnIds });

  function updateIdleDeadline(ds: DaemonSession): void {
    const deadlines = [...(watches(ds)?.values() ?? [])].filter(watch => watch.ds === ds).map(watch => watch.wait.until);
    ds.authorizationContinuationUntil = deadlines.length ? Math.max(...deadlines) : undefined;
  }

  function stop(watch: Watch): void {
    if (watch.timer) clearTimeout(watch.timer);
    if (!current(watch)) return;
    const { ds, wait } = watch;
    const entries = watches(ds)!;
    entries.delete(wait.openId);
    if (!entries.size) sessions.delete(sessionKey(ds));
    updateIdleDeadline(ds);
  }

  function schedule(watch: Watch, soon = false): void {
    if (!current(watch)) return;
    if (watch.timer) clearTimeout(watch.timer);
    soon ||= watch.nudged === true;
    watch.nudged = false;
    const remaining = watch.wait.until - now();
    watch.timer = setTimeout(() => {
      watch.timer = undefined;
      void tick(watch).catch(error => {
        deps.warn(watch.ds, error);
        schedule(watch);
      });
    }, soon ? 0 : remaining > 0 ? Math.min(pollMs, remaining) : pollMs);
    watch.timer.unref?.();
  }

  async function save(watch: Watch): Promise<void> {
    if (watch.saved) return;
    const { ds } = watch;
    watch.wait = await deps.store.put(ds.larkAppId, ds.session.sessionId, watch.wait);
    watch.saved = true;
    if (current(watch)) deps.begin(ds, watch.wait, matchingTurns(ds, watch.wait));
  }

  async function clearUnsubmittedReservation(watch: Watch): Promise<void> {
    const { ds, wait, reservation } = watch;
    if (!reservation || watch.result) return;
    await deps.store.changeDispatch(ds.larkAppId, ds.session.sessionId, wait, reservation, undefined);
    watch.reservation = undefined;
  }

  async function tick(watch: Watch): Promise<void> {
    const { ds } = watch;
    if (!current(watch)) return;
    await clearUnsubmittedReservation(watch);
    if (!current(watch) || !local(ds)) return stop(watch);
    await save(watch);
    if (!current(watch) || !local(ds)) return stop(watch);
    const { wait } = watch;
    const { larkAppId, session: { sessionId } } = ds;
    const owns = () => current(watch) && canAct(ds) && deps.ownsSession(ds);
    const ensureOwner = async () => canAct(ds) && await deps.ensureOwner(ds) && owns();
    const turnIds = matchingTurns(ds, wait);
    const turnId = turnIds.at(-1);
    const finish = async (result: ExternalAuthorizationWatchResult): Promise<void> => {
      watch.result = result;
      if (!current(watch) || !local(ds)) return stop(watch);
      if (!owns()) return schedule(watch);
      if (result === 'submitted' && wait.dispatch?.status === 'reserved') {
        const submitted = { ...wait.dispatch, status: 'submitted' as const };
        if (!await deps.store.changeDispatch(larkAppId, sessionId, wait, wait.dispatch, submitted)) return stop(watch);
        wait.dispatch = submitted;
      }
      if (!owns()) return schedule(watch);
      await deps.settle(ds, wait, turnIds, result, owns);
      if (!owns()) return schedule(watch);
      if (!await deps.store.remove(larkAppId, sessionId, wait)) return stop(watch);
      stop(watch);
    };

    if (watch.result || wait.dispatch) {
      if (!await ensureOwner()) return schedule(watch);
    }
    if (watch.result) return finish(watch.result);
    if (wait.dispatch) {
      const accepted = wait.dispatch.status === 'submitted'
        || ds.activeInteractiveTurn?.turnId === wait.dispatch.turnId
        || ds.recoveredTurnId === wait.dispatch.turnId
        || ds.lastTurnTerminalTurnId === wait.dispatch.turnId;
      return finish(accepted ? 'submitted' : 'dispatch_unknown');
    }

    if (!wait.confirmed) {
      const done = await deps.readDone(ds, wait);
      if (!current(watch) || !local(ds)) return stop(watch);
      if (done) {
        if (!await deps.store.confirm(larkAppId, sessionId, wait)) return stop(watch);
        wait.confirmed = true;
      }
    }
    if (!current(watch) || !local(ds)) return stop(watch);
    if (!wait.confirmed && now() < wait.until) return schedule(watch);
    if (!await ensureOwner()) return schedule(watch);
    if (now() >= wait.until) return finish(wait.confirmed ? 'authorized_without_continuation' : 'expired');
    if (!turnId) return finish('authorized_without_continuation');

    const outcome: ExternalAuthorizationContinuationOutcome = await (deps.continueAfter ?? continueAfterExternalAuthorization)(ds, {
      turnId,
      wait: { openId: wait.openId, turnIds },
    }, undefined, {
      fence() {
        if (!current(watch)) return 'wait_superseded';
        if (!local(ds)) return 'session_changed';
        if (!deps.ownsSession(ds)) return 'transferring';
        if (now() >= wait.until) return 'wait_expired';
        return undefined;
      },
      async reserve(dispatchTurnId) {
        const reservation = { turnId: dispatchTurnId, status: 'reserved' as const };
        watch.reservation = reservation;
        return deps.store.changeDispatch(larkAppId, sessionId, wait, undefined, reservation);
      },
      onDispatch(result) {
        wait.dispatch = watch.reservation;
        watch.reservation = undefined;
        watch.result = result;
      },
    });
    await clearUnsubmittedReservation(watch);
    if (!current(watch) || !local(ds)) return stop(watch);
    switch (outcome) {
      case 'worker_not_ready':
      case 'retry_unsubmitted':
        await deps.reattachWorker(ds, () => current(watch) && local(ds) && now() < wait.until);
        return schedule(watch);
      case 'turn_in_progress':
      case 'transferring':
        return schedule(watch);
      case 'session_changed':
      case 'session_not_active':
      case 'wait_superseded':
        return stop(watch);
      case 'submitted':
      case 'dispatch_unknown':
        return finish(outcome);
      default:
        return finish('authorized_without_continuation');
    }
  }

  function install(ds: DaemonSession, wait: ExternalAuthorizationWait, saved: boolean): Watch {
    const key = sessionKey(ds);
    const entries = sessions.get(key) ?? new Map<string, Watch>();
    sessions.set(key, entries);
    const previous = entries.get(wait.openId);
    if (previous?.timer) clearTimeout(previous.timer);
    const watch: Watch = { ds, wait, saved };
    entries.set(wait.openId, watch);
    if (previous && previous.ds !== ds) updateIdleDeadline(previous.ds);
    updateIdleDeadline(ds);
    deps.begin(ds, wait, matchingTurns(ds, wait));
    return watch;
  }

  return {
    register(ds: DaemonSession, target: ExternalAuthorizationWatchTarget): void {
      if (ds.larkAppId !== target.larkAppId || !local(ds)) return;
      const previous = watches(ds)?.get(target.openId);
      const blocked = previous && previous.wait.cardGeneration === target.cardGeneration
        && !previous.result && !previous.wait.dispatch && previous.wait.until > now()
        ? previous.wait.turnIds : [];
      const watch = install(ds, {
        waitId: ExternalAuthorizationWaitStore.newWait(target.openId, target.cardGeneration, target.turnId, target.until).waitId,
        openId: target.openId,
        cardGeneration: target.cardGeneration,
        turnIds: mergeExternalAuthorizationTurns(blocked, [target.turnId]),
        until: target.until,
      }, false);
      void save(watch).catch(error => deps.warn(ds, error)).finally(() => schedule(watch));
    },
    nudge(person: { larkAppId: string; openId: string }): void {
      for (const entries of sessions.values()) {
        for (const watch of entries.values()) {
          const { ds, wait } = watch;
          if (ds.larkAppId !== person.larkAppId || wait.openId !== person.openId || !local(ds)) continue;
          if (watch.timer) schedule(watch, true);
          else watch.nudged = true;
        }
      }
    },
    async restore(ds: DaemonSession): Promise<void> {
      const waits = await deps.store.read(ds.larkAppId, ds.session.sessionId);
      for (const wait of waits) {
        if (!local(ds)) return;
        if (watches(ds)?.get(wait.openId)?.ds === ds) continue;
        schedule(install(ds, wait, true), wait.until <= now());
      }
    },
    /** Deterministic test/recovery edge; no wall-clock sleep is required. */
    async tickSession(ds: DaemonSession): Promise<void> {
      const entries = watches(ds);
      if (entries) for (const watch of [...entries.values()]) await tick(watch);
    },
    stopSession(ds: DaemonSession): void {
      for (const watch of [...(watches(ds)?.values() ?? [])]) {
        if (watch.ds === ds) stop(watch);
      }
    },
    dispose(): void {
      for (const entries of sessions.values()) {
        for (const watch of entries.values()) if (watch.timer) clearTimeout(watch.timer);
      }
      sessions.clear();
    },
  };
}
