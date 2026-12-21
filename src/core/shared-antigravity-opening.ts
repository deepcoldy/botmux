import {
  createAntigravitySharedServerBinding,
  isDefiniteAntigravityCreateNotExecutedError,
  type AntigravitySharedConversationSummary,
  type CreateAntigravityConversationInput,
  type SharedConversationServer,
} from '../services/antigravity-shared-server.js';
import { antigravityModelDisallowsEffortFlag } from '../services/codex-reasoning-effort.js';
import { logger } from '../utils/logger.js';
import type { Session } from '../types.js';

export interface OpenAntigravitySharedConversationOptions {
  /** Optional dedicated writer for clearing `phase: 'creating'` after a
   *  definite not-created error (e.g. a blocking SQLite write without
   *  `nonblocking: true`). Defaults to the primary `mutate` writer. */
  clearCreatingMutate?: <T>(change: (session: Session) => T) => T;
  /** Maximum attempts when clearing `phase: 'creating'` hits transient SQLite
   *  busy/locked contention (defaults to 3). */
  maxClearAttempts?: number;
  /** Base backoff delay in ms between transient busy retries (defaults to 25). */
  clearRetryDelayMs?: number;
  /** Maximum attempts for the idempotent Checkpoint-2 write (conversationId is
   *  already known) on transient busy/locked contention (defaults to 5). */
  maxCheckpointAttempts?: number;
  /** Optional blocking writer for Checkpoint 2 (the post-RPC idempotent commit).
   *  Production supplies a blocking write so lock contention waits instead of
   *  failing fast and stranding the known receipt. Defaults to `mutate`. */
  checkpointMutate?: <T>(change: (session: Session) => T) => T;
}

function isTransientStoreBusyError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const record = err as { code?: unknown; message?: unknown };
  if (record.code === 'session_store_busy' || record.code === 'SQLITE_BUSY' || record.code === 'SQLITE_LOCKED') {
    return true;
  }
  const msg = typeof record.message === 'string' ? record.message : '';
  return /SQLITE_BUSY|SQLITE_LOCKED|database is (locked|busy)|session store is busy/i.test(msg);
}

/** Run an idempotent checkpoint write with bounded backoff on transient SQLite
 *  contention. A non-busy error (state changed, closed, CAS mismatch) is
 *  rethrown immediately. */
async function runIdempotentCheckpointWrite<T>(
  fn: () => T,
  options: { maxAttempts: number; baseDelayMs: number },
): Promise<T> {
  let lastError: unknown;
  for (let attempt = 1; attempt <= options.maxAttempts; attempt += 1) {
    try {
      return fn();
    } catch (err) {
      lastError = err;
      if (attempt >= options.maxAttempts || !isTransientStoreBusyError(err)) throw err;
      const delayMs = options.baseDelayMs * attempt;
      if (delayMs > 0) {
        await new Promise(resolve => setTimeout(resolve, delayMs));
      }
    }
  }
  throw lastError;
}

export type AntigravitySharedOpeningRemote = Pick<
  SharedConversationServer<AntigravitySharedConversationSummary>,
  'getConversation' | 'preflight'
> & {
  createConversation(input?: CreateAntigravityConversationInput): Promise<AntigravitySharedConversationSummary>;
};

export type AntigravitySharedOpeningTakeoverSnapshot = Pick<Session,
  'antigravitySharedOpening' | 'sharedServer' | 'cliSessionId' | 'lastTurn' | 'lastHumanMessageAt'>;

/** Capture the durable fields that an authorized routing takeover must compare
 * and later restore. Keep absent fields present in the snapshot so a rollback
 * can distinguish an explicit undefined from a pre-takeover legacy record. */
export function captureAntigravitySharedOpeningTakeoverSnapshot(
  session: Session,
): AntigravitySharedOpeningTakeoverSnapshot {
  return structuredClone({
    antigravitySharedOpening: session.antigravitySharedOpening,
    sharedServer: session.sharedServer,
    cliSessionId: session.cliSessionId,
    lastTurn: session.lastTurn,
    lastHumanMessageAt: session.lastHumanMessageAt,
  });
}

/** An unconsumed opening belongs to the old topic shell, not to a native
 * resume/process/Codex-App takeover. Route those writes through the existing
 * semantic CAS so the store does not inherit the old opening back into the row.
 * Bound shared sessions retain their existing deferred-import behavior. */
export function antigravitySharedOpeningTakeoverWriteOptions(
  previous: Pick<AntigravitySharedOpeningTakeoverSnapshot, 'antigravitySharedOpening' | 'sharedServer'>,
  expected: Pick<AntigravitySharedOpeningTakeoverSnapshot, 'sharedServer' | 'cliSessionId' | 'lastTurn' | 'lastHumanMessageAt'>,
): {
  antigravitySharedBindingTransition?: import('../services/session-store.js').AntigravitySharedBindingTransition;
} {
  if (!previous.antigravitySharedOpening || previous.sharedServer) return {};
  return {
    antigravitySharedBindingTransition: {
      expectedSharedServer: expected.sharedServer,
      expectedCliSessionId: expected.cliSessionId,
      expectedLastTurn: expected.lastTurn,
      expectedLastHumanMessageAt: expected.lastHumanMessageAt,
    },
  };
}

/** Consume the old opening only when the matching CAS will be used. */
export function consumeAntigravitySharedOpeningForTakeover(
  session: Session,
  previous: AntigravitySharedOpeningTakeoverSnapshot,
): ReturnType<typeof antigravitySharedOpeningTakeoverWriteOptions> {
  const options = antigravitySharedOpeningTakeoverWriteOptions(previous, previous);
  if (options.antigravitySharedBindingTransition) delete session.antigravitySharedOpening;
  return options;
}

/**
 * Three-checkpoint durable opening for Antigravity `existingAppServer.newTopics: "create"`.
 *
 * 0. Preflight (before any durable `creating` write): validates the frozen
 *    `serverFile` + effective `home` binding and calls `remote.preflight?.()`
 *    so missing/stale `cli-server.json`, dead server, bad permissions, or old
 *    server versions fail without locking the topic in `phase: 'creating'`.
 * 1. Checkpoint 1 (pre-RPC): freezes `phase = 'creating'`. Any retry after an
 *    interrupted `'creating'` phase fails closed instead of creating a
 *    duplicate orphan conversation.
 * 2. RPC + Checkpoint 2 (post-RPC): calls `CreateConversation({ title })`.
 *    Errors that prove creation was not executed (pre-send discovery failure
 *    or HTTP 4xx server rejection) safely clear `phase` back to `undefined` so
 *    the topic remains retryable; uncertain transport/timeout/5xx failures keep
 *    `phase = 'creating'` fail-closed. On success, atomically persists
 *    `conversationId`, `phase = 'created'`, and the initial model/effort
 *    snapshot (omitting `reasoningEffort` for `-thinking` and parenthesized-
 *    tier labels such as `Gemini 4 Hydrogen (Low)`).
 * 3. Verify + Checkpoint 3 (bind): confirms the created conversation via
 *    `GetConversation` and commits `cliSessionId` + `sharedServer` (enforcing
 *    cross-topic single-binding uniqueness in the store) while clearing stale
 *    topic-shell overrides so the row matches `/adopt` invariants.
 */
export async function openAntigravitySharedConversation(
  mutate: <T>(change: (session: Session) => T) => T,
  remote: AntigravitySharedOpeningRemote,
  launchDefaults?: Pick<Session, 'model' | 'reasoningEffort'>,
  options?: OpenAntigravitySharedConversationOptions,
): Promise<string> {
  // Step 0: read-only validation + preflight before Checkpoint 1 writes 'creating'.
  const precheck = mutate(session => {
    if (session.status !== 'active' || session.cliId !== 'antigravity') {
      throw new Error('Antigravity shared opening requires an active antigravity session');
    }
    const value = session.antigravitySharedOpening;
    if (!value?.serverFile || !value.home || !value.cwd || !value.title) {
      throw new Error('Antigravity shared opening is not prepared');
    }
    if (session.projectRouteRevision !== value.projectRouteRevision) {
      throw new Error('Antigravity shared opening route changed; reconcile before retrying');
    }
    const binding = createAntigravitySharedServerBinding(value.serverFile, value.home);
    if (
      session.cliSessionId
      && session.sharedServer?.transport === binding.transport
      && session.sharedServer.serverFile === binding.serverFile
      && session.sharedServer.home === binding.home
    ) {
      return { needsPreflight: false as const };
    }
    if (value.phase === 'creating') {
      throw new Error('Antigravity shared conversation creation result unknown; reconcile before retrying');
    }
    return { needsPreflight: !value.conversationId };
  });
  if (precheck.needsPreflight) {
    // Await so an async preflight implementation's rejection is observed and
    // stops the opening instead of becoming an unhandled rejection. The shipped
    // AgyCliServerClient.preflight() is synchronous; await is a no-op for it.
    await remote.preflight?.();
  }

  const opening = mutate(session => {
    if (session.status !== 'active' || session.cliId !== 'antigravity') {
      throw new Error('Antigravity shared opening requires an active antigravity session');
    }
    const value = session.antigravitySharedOpening;
    if (!value?.serverFile || !value.home || !value.cwd || !value.title) {
      throw new Error('Antigravity shared opening is not prepared');
    }
    if (session.projectRouteRevision !== value.projectRouteRevision) {
      throw new Error('Antigravity shared opening route changed; reconcile before retrying');
    }
    const binding = createAntigravitySharedServerBinding(value.serverFile, value.home);
    const selected = launchDefaults ?? session;
    const model = selected.model?.trim() || undefined;
    const rawEffort = selected.reasoningEffort;
    const reasoningEffort = (rawEffort === 'low' || rawEffort === 'medium' || rawEffort === 'high')
      && !antigravityModelDisallowsEffortFlag(model)
      ? rawEffort
      : undefined;

    if (
      session.cliSessionId
      && session.sharedServer?.transport === binding.transport
      && session.sharedServer.serverFile === binding.serverFile
      && session.sharedServer.home === binding.home
    ) {
      return {
        binding,
        cwd: value.cwd,
        title: value.title,
        model,
        reasoningEffort,
        conversationId: session.cliSessionId,
        route: session.projectRouteRevision,
      };
    }
    if (value.phase === 'creating') {
      throw new Error('Antigravity shared conversation creation result unknown; reconcile before retrying');
    }
    if (!value.conversationId) {
      value.phase = 'creating';
    }
    return {
      binding,
      cwd: value.cwd,
      title: value.title,
      model,
      reasoningEffort,
      conversationId: value.conversationId,
      route: session.projectRouteRevision,
    };
  });

  let conversationId = opening.conversationId;
  if (!conversationId) {
    // Pass only title to CreateConversation: agy 1.6.x CreateConversation's
    // RPC model field rejects display labels such as `Gemini 4 Hydrogen (Low)`,
    // whereas the thin client applies both slugs and display labels via --model
    // from pendingDefaults on first attach.
    let created: AntigravitySharedConversationSummary;
    try {
      created = await remote.createConversation({ title: opening.title });
    } catch (err) {
      if (isDefiniteAntigravityCreateNotExecutedError(err)) {
        const clearMutate = options?.clearCreatingMutate ?? mutate;
        const maxAttempts = Math.max(1, Math.trunc(options?.maxClearAttempts ?? 3));
        const baseDelayMs = Math.max(0, Math.trunc(options?.clearRetryDelayMs ?? 25));
        let lastClearError: unknown;
        let cleared = false;
        for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
          try {
            clearMutate(session => {
              const current = session.antigravitySharedOpening;
              if (
                current
                && current.serverFile === opening.binding.serverFile
                && current.home === opening.binding.home
                && current.cwd === opening.cwd
                && current.title === opening.title
                && current.phase === 'creating'
                && !current.conversationId
              ) {
                delete current.phase;
              }
            });
            cleared = true;
            break;
          } catch (clearErr) {
            lastClearError = clearErr;
            if (attempt < maxAttempts && isTransientStoreBusyError(clearErr)) {
              const delayMs = baseDelayMs * attempt;
              if (delayMs > 0) {
                await new Promise(resolve => setTimeout(resolve, delayMs));
              }
              continue;
            }
            break;
          }
        }
        if (!cleared) {
          const origMsg = err instanceof Error ? err.message : String(err);
          const clearMsg = lastClearError instanceof Error ? lastClearError.message : String(lastClearError);
          const combinedMsg =
            `${origMsg}; failed to clear Antigravity shared opening 'creating' phase (reconcile required before retrying): ${clearMsg}`;
          logger.error(`[antigravity-shared-opening] ${combinedMsg}`);
          const combined = new Error(combinedMsg);
          (combined as Error & { cause?: unknown }).cause = err;
          throw combined;
        }
      }
      throw err;
    }
    const receivedId = created?.conversationId?.trim().toLowerCase();
    if (!receivedId) {
      throw new Error('Invalid Antigravity shared conversation creation receipt');
    }
    conversationId = receivedId;
    // Checkpoint 2 is idempotent: the conversation id is already known, so a
    // transient busy failure while persisting it is retried without re-running
    // CreateConversation. Without this, a busy CP2 write after a successful RPC
    // would strand phase:'creating' with the id only in memory.
    const maxCheckpointAttempts = Math.max(1, Math.trunc(options?.maxCheckpointAttempts ?? 5));
    const checkpointRetryDelayMs = Math.max(0, Math.trunc(options?.clearRetryDelayMs ?? 25));
    const checkpointMutate = options?.checkpointMutate ?? mutate;
    try {
      await runIdempotentCheckpointWrite(() => checkpointMutate(session => {
        const current = session.antigravitySharedOpening;
        // Deliberately no `status === 'active'` check here: if the topic was closed
        // during the RPC, persisting `created` + the known id lets reactivation
        // resume Checkpoint 3 without a second CreateConversation. Checkpoint 3
        // enforces active status for the actual bind.
        if (
          !current
          || current.serverFile !== opening.binding.serverFile
          || current.home !== opening.binding.home
          || current.cwd !== opening.cwd
          || current.title !== opening.title
          || current.phase !== 'creating'
        ) {
          throw new Error('Antigravity shared opening changed');
        }
        current.conversationId = receivedId;
        current.phase = 'created';
        // Keep the creation snapshot across failed launches until the thin client
        // confirms its first prompt_ready attach.
        if (opening.model || opening.reasoningEffort) {
          current.pendingDefaults = {
            ...(opening.model ? { model: opening.model } : {}),
            ...(opening.reasoningEffort ? { reasoningEffort: opening.reasoningEffort } : {}),
          };
        }
      }), { maxAttempts: maxCheckpointAttempts, baseDelayMs: checkpointRetryDelayMs });
    } catch (cp2Err) {
      // The remote conversation exists and its id is known. Surface it so the
      // orphan can be reconciled by id instead of an unsearchable title guess.
      const detail = cp2Err instanceof Error ? cp2Err.message : String(cp2Err);
      const reconciled = `Antigravity CreateConversation succeeded (conversationId=${receivedId}) but Checkpoint 2 durable commit failed; reconcile this conversation id before retrying: ${detail}`;
      logger.error(`[antigravity-shared-opening] ${reconciled}`);
      const wrapped = new Error(reconciled) as Error & { cause?: unknown; conversationId?: string };
      wrapped.cause = cp2Err;
      wrapped.conversationId = receivedId;
      throw wrapped;
    }
  }

  const verified = await remote.getConversation(conversationId);
  if (verified?.conversationId?.trim().toLowerCase() !== conversationId) {
    throw new Error('Antigravity shared conversation identity mismatch');
  }

  mutate(session => {
    if (
      session.status !== 'active'
      || session.cliId !== 'antigravity'
      || session.projectRouteRevision !== opening.route
      || session.antigravitySharedOpening?.conversationId !== conversationId
      || (session.cliSessionId && session.cliSessionId.toLowerCase() !== conversationId)
    ) {
      throw new Error('Antigravity shared session changed before binding');
    }
    session.workingDir = opening.cwd;
    session.cliId = 'antigravity';
    session.cliSessionId = conversationId;
    session.sharedServer = structuredClone(opening.binding);
    delete session.existingAppServerEndpoint;
    // Clear topic-shell overrides so subsequent restarts do not overwrite a
    // model changed externally in WebUI / SSH CLI; first-attach defaults ride
    // on antigravitySharedOpening.pendingDefaults until prompt_ready ACK.
    delete session.cliRuntime;
    delete session.cliPathOverride;
    delete session.wrapperCli;
    delete session.cliLaunchMode;
    delete session.model;
    delete session.reasoningEffort;
    delete session.qoderEffortIntent;
    delete session.serviceTier;
    delete session.agentFrozen;
    delete session.adoptedFrom;
  });

  return conversationId;
}
