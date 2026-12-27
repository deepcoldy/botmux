/**
 * Durable session-control resolver for Remote Runner `handoff` and
 * `terminalize_orphan` actions.
 *
 * Kept separate from `durable-lark-session-control-runtime.ts` so remote-runner
 * rolling handoffs and orphan proofs compose cleanly with the core close/resume
 * control runtime without coupling the two domains.
 */
import { createHash } from 'node:crypto';
import {
  normalizeRemoteRunnerBackendState,
  type RemoteRunnerOrphanVerdict,
} from '../adapters/backend/remote-runner-protocol.js';
import type { DaemonSession } from '../core/types.js';
import type { Session } from '../types.js';
import type { DurableCoordinationStore, DurableJson } from './durable-coordination.js';
import { durableLarkOutboxMessage } from './durable-lark-outbox.js';
import type { DurableSessionControlDispatchOptions } from './durable-session-control-dispatch.js';
import { readDurableSessionControlCanonical } from './durable-session-control-canonical.js';
import { DurableSessionControlOwnerHandoffError } from './durable-session-control-errors.js';
import type { DurableSessionFacade } from './durable-session-facade.js';
import {
  canonicalPrimarySession,
  commitDurableLarkSessionControl,
} from './durable-session-primary.js';
import {
  durableRemoteOrphanScanEpoch,
  parseDurableRemoteOrphanOperationId,
} from './durable-remote-orphan-reconciler.js';
import type { RemoteOrphanPrecheckResult } from './remote-orphan-precheck.js';

/** Maximum age of a trusted-host rolling handoff before a stale control is
 * settled as an explicit no-op. */
export const TRUSTED_HANDOFF_HORIZON_MS = 10 * 60_000;

interface CloseResult {
  ok: boolean;
  error?: string;
}

export interface DurableRemoteControlResolverOptions {
  larkAppId: string;
  privateCard: boolean;
  store: DurableCoordinationStore;
  facade(): DurableSessionFacade;
  findActiveSession(sessionId: string): DaemonSession | undefined;
  getPersistedSession(sessionId: string): Session | undefined;
  materializeClosedSession(session: Session): Session;
  takeOverActiveSession(
    stableKey: string,
    canonical: Session,
    options?: { remoteResumeMode?: 'reattach' | 'close-control' | 'orphan-reconcile' },
  ): Promise<{ session: Session; owner: DaemonSession } | { kind: 'retry'; reason: string } | undefined>;
  abandonOrphanTakeover(sessionId: string, expectedOwner?: DaemonSession): Promise<void>;
  terminalizeOrphanSession(sessionId: string): Promise<CloseResult>;
  precheckRemoteOrphan?(
    session: Session,
    signal: AbortSignal,
  ): Promise<RemoteOrphanPrecheckResult | undefined>;
  orphanReconciliationVerdict?(session: DaemonSession): RemoteRunnerOrphanVerdict | undefined;
  awaitRedeliveredFinalAcks?(session: DaemonSession): Promise<boolean>;
  awaitRedeliveredFinalPersistence?(session: DaemonSession): Promise<boolean>;
  isResumeReady(session: DaemonSession): boolean;
  handoffReleasesRecoveryCard?(session: DaemonSession): boolean;
  buildOrphanedCard?(session: DaemonSession | Session): string | Promise<string>;
  orphanedNoticeText?(): string;
  resumeReadinessPollMs?: number;
  resumeReadinessStabilityMs?: number;
  resumeReadinessTimeoutMs?: number;
  now?: () => number;
  wait?: (ms: number, signal: AbortSignal) => Promise<void>;
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function boundedInteger(value: number, name: string, minimum: number, maximum: number): number {
  if (!Number.isSafeInteger(value) || value < minimum || value > maximum) {
    throw new Error(`${name} must be an integer between ${minimum} and ${maximum}`);
  }
  return value;
}

function abortableWait(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    timer.unref?.();
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

export function createDurableRemoteControlResolver(
  options: DurableRemoteControlResolverOptions,
): { resolve: DurableSessionControlDispatchOptions['resolve'] } {
  const now = options.now ?? Date.now;
  const wait = options.wait ?? abortableWait;
  const resumeReadinessPollMs = boundedInteger(
    options.resumeReadinessPollMs ?? 100,
    'resumeReadinessPollMs',
    10,
    5_000,
  );
  const resumeReadinessStabilityMs = boundedInteger(
    options.resumeReadinessStabilityMs ?? 750,
    'resumeReadinessStabilityMs',
    0,
    10_000,
  );
  const resumeReadinessTimeoutMs = boundedInteger(
    options.resumeReadinessTimeoutMs ?? 45_000,
    'resumeReadinessTimeoutMs',
    100,
    300_000,
  );

  const resolve: DurableSessionControlDispatchOptions['resolve'] = async (control, context) => {
    if (control.action !== 'handoff' && control.action !== 'terminalize_orphan') {
      return { kind: 'ignored', reason: `unsupported remote control action: ${control.action}` };
    }
    const source = control.source ?? 'lark-card';
    const trustedHost = source === 'trusted-host';
    if (!trustedHost) {
      return { kind: 'ignored', reason: `${control.action} requires a trusted host` };
    }
    if (control.larkAppId !== options.larkAppId) {
      return { kind: 'ignored', reason: 'control belongs to another Lark application' };
    }
    const {
      key: canonicalKey,
      record: canonical,
      session: canonicalSession,
    } = await readDurableSessionControlCanonical({
      store: options.store,
      larkAppId: options.larkAppId,
      rootId: control.rootId,
      sessionId: control.sessionId,
    });
    if (!canonicalSession || canonicalSession.larkAppId !== options.larkAppId) {
      return { kind: 'ignored', reason: 'canonical Session is unavailable' };
    }
    if (canonicalSession.sessionId !== control.sessionId) {
      return { kind: 'ignored', reason: 'canonical Session was replaced' };
    }
    if (canonicalSession.status !== 'active') {
      return { kind: 'ignored', reason: 'canonical Session is no longer active' };
    }
    if (canonicalSession.title?.startsWith('Adopt:') || canonicalSession.adoptedFrom) {
      return { kind: 'ignored', reason: 'adopted Sessions do not support durable remote control' };
    }
    if (control.action === 'handoff' && options.facade().ownerId === control.retiringOwnerId) {
      throw new DurableSessionControlOwnerHandoffError(
        'retiring Session owner cannot consume its own handoff request',
      );
    }

    let live = options.findActiveSession(control.sessionId);
    let persisted = options.getPersistedSession(control.sessionId);
    const handoffBaselineState = control.action === 'handoff'
      ? normalizeRemoteRunnerBackendState(canonicalSession.remoteBackendState)
      : undefined;
    // A first turn is admitted before the worker's first remote state report,
    // so its record may carry no remote state yet. Take it over like a normal
    // message takeover so the provider resumes from its own durable state.
    const handoffUnrecordedRemote = control.action === 'handoff'
      && !handoffBaselineState
      && canonicalSession.remoteBackendState == null
      && (canonicalSession.backendType === 'remote-runner' || canonicalSession.cliId === 'remote-runner');
    if (control.action === 'handoff' && !handoffBaselineState && !handoffUnrecordedRemote) {
      return { kind: 'ignored', reason: 'canonical Session is not backed by a Remote Runner' };
    }
    // Generation zero without remote ids is NOT proof that no turn was
    // submitted: durablePrimaryInputCommits may already prove the provider
    // accepted the first turn while its lineage report is still in flight.
    // Always reattach this state; never materialize a close without a provider
    // proof. A genuinely never-started Session can remain active and serve its
    // first turn after the handoff.
    const handoffGenerationZero = control.action === 'handoff'
      && handoffBaselineState?.generation === 0
      && !handoffBaselineState.remoteSessionId
      && !handoffBaselineState.agentThreadId;
    if (control.action === 'handoff'
        && now() - context.claim.event.createdAt >= TRUSTED_HANDOFF_HORIZON_MS) {
      return { kind: 'ignored', reason: 'stale remote handoff exceeded its recovery horizon' };
    }

    const orphanBaselineState = control.action === 'terminalize_orphan'
      ? normalizeRemoteRunnerBackendState(canonicalSession.remoteBackendState)
      : undefined;
    if (control.action === 'terminalize_orphan'
        && (!orphanBaselineState?.remoteSessionId || orphanBaselineState.generation < 1)) {
      return { kind: 'ignored', reason: 'canonical Session has no submitted remote lineage' };
    }
    if (control.action === 'terminalize_orphan' && orphanBaselineState) {
      const pinned = parseDurableRemoteOrphanOperationId(control.operationId);
      if (pinned && pinned.generation !== orphanBaselineState.generation) {
        return { kind: 'ignored', reason: 'canonical remote generation advanced since the orphan scan' };
      }
      if (pinned?.revision !== undefined && canonical?.revision !== pinned.revision) {
        return { kind: 'ignored', reason: 'canonical Session changed since the orphan scan' };
      }
      if (pinned?.epoch !== undefined
          && durableRemoteOrphanScanEpoch(now(), control.sessionId) - pinned.epoch > 1) {
        return { kind: 'ignored', reason: 'orphan control was superseded by a newer scan' };
      }
    }
    if (control.action === 'terminalize_orphan' && live) {
      const retainedProof = live.initConfig?.remoteResumeMode === 'orphan-reconcile';
      const liveFailure = live.session.lastFailedTurn;
      const hasNewerInput = !!liveFailure && (
        (!!live.session.lastCliInputTurnId && live.session.lastCliInputTurnId !== liveFailure.turnId)
        || (!!live.activeInteractiveTurn && live.activeInteractiveTurn.turnId !== liveFailure.turnId)
      );
      if (!retainedProof && !hasNewerInput
          && canonicalSession.lastFailedTurn?.recoveredRemoteTurn === true
          && liveFailure?.recoveredRemoteTurn === true) {
        // The canonical marker may lag a completion/newer admission that the
        // live owner already persisted locally. Only an owner that still holds
        // the same unresolved evidence may be displaced; pass its identity so a
        // concurrent replacement cannot be retired by this stale control.
        await options.abandonOrphanTakeover(control.sessionId, live);
        live = options.findActiveSession(control.sessionId);
        persisted = options.getPersistedSession(control.sessionId);
      }
      if (live && !retainedProof) {
        return { kind: 'ignored', reason: 'orphan control found a live local runtime owner' };
      }
    }

    const session = live?.session ?? persisted ?? canonicalSession;
    const operationPayload = {
      version: 1,
      type: 'botmux.lark.session-control-operation',
      larkAppId: control.larkAppId,
      action: control.action,
      sessionId: control.sessionId,
      rootId: control.rootId,
      operatorOpenId: control.operatorOpenId,
      cardMessageId: control.cardMessageId,
      ...(control.action === 'handoff' ? { retiringOwnerId: control.retiringOwnerId } : {}),
    } as unknown as DurableJson;

    const effectiveCardMessageId = canonicalSession.streamCardId;
    const shouldBuildOrphanCard = control.action === 'terminalize_orphan'
      && !options.privateCard
      && typeof effectiveCardMessageId === 'string'
      && effectiveCardMessageId.startsWith('om_');
    let orphanCard: string | undefined;

    const result = (
      status: 'closed' | 'active',
      cardJson?: string,
      extra: Record<string, unknown> = {},
    ): DurableJson => ({
      version: 1,
      type: 'botmux.lark.session-control-result',
      action: control.action,
      sessionId: control.sessionId,
      status,
      ...(cardJson ? { cardJson } : {}),
      ...extra,
    }) as unknown as DurableJson;

    const ensureOrphanCard = async (): Promise<void> => {
      if (shouldBuildOrphanCard && orphanCard === undefined) {
        orphanCard = await options.buildOrphanedCard?.(session);
      }
    };

    const observed = (): { result: DurableJson; evidence: DurableJson } | undefined => {
      const current = options.getPersistedSession(control.sessionId);
      if (!current) return undefined;
      if (control.action === 'terminalize_orphan' && current.status === 'closed') {
        const terminalState = normalizeRemoteRunnerBackendState(current.remoteBackendState);
        if (!terminalState || terminalState.remoteSessionId
            || !orphanBaselineState
            || terminalState.generation <= orphanBaselineState.generation) return undefined;
        return {
          result: result('closed', orphanCard, {
            error: 'remote_runner_orphan_terminalized',
            ...(orphanCard ? {} : { noticeText: options.orphanedNoticeText?.() }),
          }),
          evidence: {
            source: 'session-store',
            status: 'closed',
            reconciliation: 'remote-missing',
            ...(current.closedAt ? { closedAt: current.closedAt } : {}),
          },
        };
      }
      if (control.action === 'handoff' && current.status === 'active') {
        const active = options.findActiveSession(control.sessionId);
        const recoveredState = normalizeRemoteRunnerBackendState(
          active?.session.remoteBackendState,
        );
        if (!active
            || (!handoffBaselineState && !handoffUnrecordedRemote)
            || !recoveredState
            || (handoffBaselineState
              && (recoveredState.provider !== handoffBaselineState.provider
                || recoveredState.generation < handoffBaselineState.generation))
            || (!recoveredState.remoteSessionId && !handoffGenerationZero && !handoffUnrecordedRemote)
            || !options.isResumeReady(active)) return undefined;
        return {
          result: result('active', undefined, {
            retiringOwnerId: control.retiringOwnerId,
            generation: recoveredState.generation,
          }),
          evidence: {
            source: 'active-session',
            status: 'active',
            recovery: 'ready',
            generation: recoveredState.generation,
          },
        };
      }
      return undefined;
    };

    const waitForHandoffReadiness = async (
      signal: AbortSignal,
    ): Promise<
      | { kind: 'completed'; result: DurableJson }
      | { kind: 'ambiguous'; error: string }
    > => {
      const deadline = now() + resumeReadinessTimeoutMs;
      let stableSince: number | undefined;
      for (;;) {
        if (signal.aborted) throw signal.reason;
        const recovered = observed();
        if (recovered) {
          stableSince ??= now();
          if (now() - stableSince >= resumeReadinessStabilityMs) {
            return { kind: 'completed', result: recovered.result };
          }
        } else {
          stableSince = undefined;
        }
        const remaining = deadline - now();
        if (remaining <= 0) {
          return {
            kind: 'ambiguous',
            error: 'remote handoff recovery readiness timed out',
          };
        }
        await wait(Math.min(resumeReadinessPollMs, remaining), signal);
      }
    };

    return {
      kind: 'target',
      target: {
        sessionKey: canonicalKey,
        operationPayload,
        execute: async signal => {
          if (signal.aborted) {
            return { kind: 'not_applied', error: 'control claim aborted before effect' };
          }
          await ensureOrphanCard();
          if (signal.aborted) return { kind: 'not_applied', error: 'control claim aborted before effect' };
          // As in the Lark lifecycle resolver, card construction is deferred
          // until the Session lease is held, followed by a fresh observation.
          const already = observed();
          if (already) return { kind: 'completed', result: already.result };
          if (control.action === 'handoff') {
            const takeover = await options.takeOverActiveSession(
              canonicalKey,
              canonicalSession,
              { remoteResumeMode: 'reattach' },
            );
            if (!takeover) {
              return { kind: 'not_applied', error: 'remote handoff takeover is unavailable' };
            }
            if ('kind' in takeover) {
              return { kind: 'not_applied', error: takeover.reason };
            }
            live = options.findActiveSession(control.sessionId);
            persisted = options.getPersistedSession(control.sessionId);
            if (!live || live.session.sessionId !== canonicalSession.sessionId
                || persisted?.status !== 'active') {
              return { kind: 'not_applied', error: 'remote handoff did not materialize locally' };
            }
            return waitForHandoffReadiness(signal);
          }

          if (control.action === 'terminalize_orphan') {
            const currentRecord = await options.store.readSession(canonicalKey);
            if (signal.aborted) return { kind: 'not_applied', error: 'control claim aborted before effect' };
            const current = canonicalPrimarySession(currentRecord)
              ?? options.getPersistedSession(control.sessionId);
            const currentRemote = normalizeRemoteRunnerBackendState(current?.remoteBackendState);
            const canonicalRemote = normalizeRemoteRunnerBackendState(canonicalSession.remoteBackendState);
            const revisionChanged = current?.sessionContractRevision !== undefined
              && canonicalSession.sessionContractRevision !== undefined
              && current.sessionContractRevision !== canonicalSession.sessionContractRevision;
            if (current?.status !== 'active' || revisionChanged
                || currentRemote?.generation !== canonicalRemote?.generation
                || currentRemote?.provider !== canonicalRemote?.provider) {
              return { kind: 'not_applied', error: 'orphan target changed before effect' };
            }
          }

          // terminalize_orphan: optionally run read-only precheck first.
          const precheck = await options.precheckRemoteOrphan?.(canonicalSession, signal);
          if (signal.aborted) throw signal.reason;
          if (precheck?.verdict === 'not_orphan') {
            return {
              kind: 'completed',
              result: result('active', undefined, {
                applied: false,
                ignored: true,
                reason: `not_orphan:${precheck.reason}`,
                proof: 'precheck',
              }),
            };
          }
          const takeover = await options.takeOverActiveSession(
            canonicalKey,
            canonicalSession,
            { remoteResumeMode: 'orphan-reconcile' },
          );
          if (!takeover) {
            return { kind: 'not_applied', error: 'orphan reconciliation is unavailable' };
          }
          if ('kind' in takeover) {
            return { kind: 'not_applied', error: takeover.reason };
          }
          const proofOwner = takeover.owner;
          let proofOwnerAbandoned = false;
          let proofOwnerClosed = false;
          let proofOwnerRetained = false;
          const abandonProofOwner = async (): Promise<void> => {
            if (proofOwnerAbandoned || proofOwnerClosed || proofOwnerRetained) return;
            proofOwnerAbandoned = true;
            await options.abandonOrphanTakeover(control.sessionId, proofOwner).catch(() => undefined);
          };
          try {
            if (proofOwner.initConfig?.remoteResumeMode !== 'orphan-reconcile') {
              await abandonProofOwner();
              return {
                kind: 'not_applied',
                error: 'orphan reconciliation owner did not retain its lifecycle intent',
              };
            }
            const deadline = now() + resumeReadinessTimeoutMs;
            for (;;) {
              if (signal.aborted) throw signal.reason;
              live = options.findActiveSession(control.sessionId);
              if (live !== proofOwner) {
                await abandonProofOwner();
                return {
                  kind: 'not_applied',
                  error: 'orphan reconciliation owner changed before proof completed',
                };
              }
              if (options.isResumeReady(proofOwner)) break;
              if (now() >= deadline) {
                await abandonProofOwner();
                return {
                  kind: 'not_applied',
                  error: 'provider did not prove the remote resource missing',
                };
              }
              await wait(Math.min(resumeReadinessPollMs, deadline - now()), signal);
            }
            const verdict = options.orphanReconciliationVerdict?.(proofOwner);
            if (verdict?.verdict === 'not_orphan' && verdict.reason === 'remote_turn_inflight') {
              // A recovered turn does not displace older ready.pendingFinals.
              // Drain their final_ack before killing this proof owner; the
              // reattached worker must not receive the same copies again merely
              // because the proof worker died before its acknowledgements.
              await options.awaitRedeliveredFinalAcks?.(proofOwner);
              if (signal.aborted) throw signal.reason;
              await abandonProofOwner();
              const reattached = await options.takeOverActiveSession(
                canonicalKey,
                canonicalSession,
                { remoteResumeMode: 'reattach' },
              );
              if (!reattached) {
                return { kind: 'not_applied', error: 'orphan turn recovery takeover is unavailable' };
              }
              if ('kind' in reattached) {
                return { kind: 'not_applied', error: reattached.reason };
              }
              live = options.findActiveSession(control.sessionId);
              persisted = options.getPersistedSession(control.sessionId);
              if (!live || live.session.sessionId !== canonicalSession.sessionId
                  || persisted?.status !== 'active') {
                return { kind: 'not_applied', error: 'orphan turn recovery did not materialize locally' };
              }
              return {
                kind: 'completed',
                result: result('active', undefined, {
                  applied: false,
                  ignored: true,
                  reason: 'not_orphan:remote_turn_inflight',
                  recovery: 'reattached',
                }),
              };
            }
            if (verdict?.verdict === 'not_orphan') {
              // Wait for any re-delivered finals' final_ack before retiring the
              // proof owner so the provider does not keep re-delivering them.
              await options.awaitRedeliveredFinalAcks?.(proofOwner);
              await abandonProofOwner();
              return {
                kind: 'completed',
                result: result('active', undefined, {
                  applied: false,
                  ignored: true,
                  reason: `not_orphan:${verdict.reason}`,
                }),
              };
            }
            const provedState = normalizeRemoteRunnerBackendState(
              proofOwner.session.remoteBackendState,
            );
            if (!provedState || provedState.remoteSessionId
                || !orphanBaselineState
                || provedState.generation <= orphanBaselineState.generation) {
              await abandonProofOwner();
              return {
                kind: 'not_applied',
                error: 'provider did not advance into a missing-remote terminal lineage',
              };
            }
            // Missing-remote proof can still carry historical pendingFinals.
            // Wait for exact final_output persistence, not provider final_ack:
            // after this close there is no next attach that could use a retained
            // provider copy. Until persistence is proven, retain the proof owner
            // across timeout/abort so its only attached worker is not destroyed.
            proofOwnerRetained = true;
            const finalsPersisted = await options.awaitRedeliveredFinalPersistence?.(proofOwner);
            if (finalsPersisted !== false) proofOwnerRetained = false;
            if (signal.aborted) throw signal.reason;
            if (finalsPersisted === false) {
              return {
                kind: 'not_applied',
                error: 'remote final persistence is still pending; proof owner retained',
              };
            }
            if (options.findActiveSession(control.sessionId) !== proofOwner) {
              await abandonProofOwner();
              return {
                kind: 'not_applied',
                error: 'orphan proof owner changed while final persistence was pending',
              };
            }
            const currentRecord = await options.store.readSession(canonicalKey);
            if (signal.aborted) throw signal.reason;
            const currentCanonical = canonicalPrimarySession(currentRecord);
            const currentRemote = normalizeRemoteRunnerBackendState(currentCanonical?.remoteBackendState);
            if (currentRecord?.revision !== canonical?.revision
                || !currentCanonical || currentCanonical.sessionId !== control.sessionId
                || currentCanonical.status !== 'active'
                || !currentRemote
                || currentRemote.provider !== orphanBaselineState.provider
                || currentRemote.generation !== orphanBaselineState.generation
                || currentRemote.remoteSessionId !== orphanBaselineState.remoteSessionId) {
              await abandonProofOwner();
              return {
                kind: 'not_applied',
                error: 'canonical Session changed while orphan final persistence was pending',
              };
            }
            const currentProved = normalizeRemoteRunnerBackendState(proofOwner.session.remoteBackendState);
            if (!currentProved || currentProved.remoteSessionId
                || currentProved.generation !== provedState.generation
                || currentProved.provider !== provedState.provider
                || currentProved.agentThreadId !== provedState.agentThreadId) {
              await abandonProofOwner();
              return {
                kind: 'not_applied',
                error: 'proof owner lineage changed while orphan final persistence was pending',
              };
            }
            const closed = await options.terminalizeOrphanSession(control.sessionId);
            if (!closed.ok) {
              await abandonProofOwner();
              return {
                kind: 'not_applied',
                error: closed.error ?? 'orphan terminalization close was not applied',
              };
            }
            proofOwnerClosed = true;
            return {
              kind: 'completed',
              result: result('closed', orphanCard, {
                error: 'remote_runner_orphan_terminalized',
                ...(orphanCard ? {} : { noticeText: options.orphanedNoticeText?.() }),
              }),
            };
          } finally {
            await abandonProofOwner();
          }
        },
        reconcile: async (signal) => {
          await ensureOrphanCard();
          if (signal.aborted) throw signal.reason;
          if (control.action === 'terminalize_orphan') {
            const reconciled = observed();
            return reconciled
              ? { kind: 'completed', ...reconciled }
              : {
                  kind: 'not_applied',
                  error: 'orphan terminalization has no closed local projection',
                  evidence: { source: 'session-store', status: 'active' } as DurableJson,
                };
          }
          const reconciled = observed();
          if (reconciled) return { kind: 'completed', ...reconciled };
          const active = options.findActiveSession(control.sessionId);
          return active
            ? { kind: 'unknown', error: 'remote handoff worker is not ready' }
            : {
                kind: 'not_applied',
                error: 'remote handoff has no local active Session',
                evidence: { source: 'active-session', status: 'absent' } as DurableJson,
              };
        },
        commit: async (rawResult, signal) => {
          if (signal.aborted) throw signal.reason;
          const parsed = record(rawResult);
          const status = parsed?.status;
          if (parsed?.version !== 1
              || parsed.type !== 'botmux.lark.session-control-result'
              || parsed.action !== control.action
              || parsed.sessionId !== control.sessionId
              || (status !== 'closed' && status !== 'active')
              || (control.action === 'handoff' && status !== 'active')
              || (control.action === 'terminalize_orphan'
                && status !== 'closed'
                && !(status === 'active' && parsed.applied === false && parsed.ignored === true))
              || (parsed.cardJson !== undefined && typeof parsed.cardJson !== 'string')
              || (parsed.noticeText !== undefined && typeof parsed.noticeText !== 'string')) {
            throw new Error('durable remote control result is invalid');
          }
          if (control.action === 'terminalize_orphan' && status === 'active') {
            // When settled without a live local owner (e.g. read-only precheck
            // or abandoned not_orphan proof), release both any facade-tracked
            // lease and the store lease acquired by durable-session-control-dispatch
            // so peer replicas are not blocked for the full lease TTL.
            if (!options.findActiveSession(control.sessionId)) {
              await options.facade().releaseLease(canonicalKey).catch(() => undefined);
              const owned = await options.store.acquireSessionLease({
                sessionKey: canonicalKey,
                ownerId: options.facade().ownerId,
                leaseDurationMs: 1_000,
              }).catch(() => undefined);
              if (owned?.kind === 'acquired') {
                await options.store.releaseSessionLease(owned.lease).catch(() => undefined);
              }
            }
            return;
          }
          const current = options.getPersistedSession(control.sessionId);
          if (!current || current.status !== status) {
            throw new Error('local Session state does not match the completed remote control result');
          }
          const committed = await commitDurableLarkSessionControl({
            facade: options.facade(),
            control,
            session: current,
            result: rawResult,
          });
          if (committed.kind !== 'committed') {
            throw new Error(`canonical remote control commit failed: ${committed.kind}`);
          }
          if (control.action === 'handoff' && status === 'active') {
            const active = options.findActiveSession(control.sessionId);
            if (active?.session.sessionId === control.sessionId
                && (options.handoffReleasesRecoveryCard?.(active) ?? true)) {
              active.suppressRecoveryCard = undefined;
            }
          }
          const digest = createHash('sha256').update(control.operationId, 'utf8').digest('hex');
          const enqueue = async (message: ReturnType<typeof durableLarkOutboxMessage>, label: string) => {
            const enqueued = await options.store.enqueueOutbox({ lease: committed.lease, message });
            if (enqueued.kind === 'conflict' || enqueued.kind === 'stale_lease') {
              throw new Error(`durable remote control ${label} output failed: ${enqueued.kind}`);
            }
          };
          if (typeof parsed.cardJson === 'string' && parsed.cardJson
              && typeof effectiveCardMessageId === 'string'
              && effectiveCardMessageId.startsWith('om_')) {
            await enqueue(durableLarkOutboxMessage({
              messageId: `control_update_${digest}`,
              sessionKey: canonicalKey,
              larkAppId: options.larkAppId,
              target: { kind: 'update', messageId: effectiveCardMessageId },
              content: parsed.cardJson,
              msgType: 'interactive',
              providerUuid: `bct_${digest.slice(0, 40)}`,
              createdAt: context.claim.event.createdAt,
              visibleAt: now(),
            }), 'card');
          }
          if (typeof parsed.noticeText === 'string' && parsed.noticeText) {
            await enqueue(durableLarkOutboxMessage({
              messageId: `control_notice_${digest}`,
              sessionKey: canonicalKey,
              larkAppId: options.larkAppId,
              target: control.rootId.startsWith('om_')
                ? { kind: 'reply', messageId: control.rootId, replyInThread: true }
                : { kind: 'send', chatId: current.chatId },
              content: parsed.noticeText,
              msgType: 'text',
              providerUuid: `bcn_${digest.slice(0, 40)}`,
              createdAt: context.claim.event.createdAt,
              visibleAt: now(),
            }), 'notice');
          }
          if (status !== 'active') {
            await options.facade().releaseLease(canonicalKey);
          }
        },
      },
    };
  };

  return { resolve };
}
