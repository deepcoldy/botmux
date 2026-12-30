/**
 * Pure async-state resolution for `GET /api/sessions/:id/trigger-result`
 * (async dispatch design A). Kept free of daemon/registry imports so it can be
 * unit-tested directly; dashboard-ipc-server gathers the three inputs (live
 * session, on-disk session record, persisted async result) and calls this.
 *
 * State contract (see docs/developer/platform/botmux-async-dispatch-design.md):
 *  - completed: final output captured (mem OR durable) → output.content + finishedAt
 *  - running:   live session in flight, or a session record still open
 *  - failed:    session record closed with no captured output (no_output; soft
 *               terminal — may be a genuine failure OR a caller-initiated close)
 *  - interrupted: caller stopped this exact turn while keeping its session open
 *  - not_found: no session record anywhere (never existed / invalid id)
 *
 * Restart guarantee: as long as EITHER a session record OR a persisted result
 * exists, this never returns not_found — an already-completed turn resolves to
 * completed even after the in-memory Map is gone.
 */
import type { TriggerResponse } from './trigger-types.js';

/** Fail-closed / positive-proof cross-bot ownership gate for trigger-result.
 *
 *  sessionStore.getSession() scans EVERY bot's sessions-*.json and the async
 *  store is a machine-wide shared directory, so a request routed to daemon A
 *  carrying a sessionId owned by bot B could read B's record / persisted output.
 *  This decides which of the two shared-store sources daemon `owner` may trust.
 *
 *  A source is kept ONLY with POSITIVE proof of ownership — "not known-foreign"
 *  is deliberately insufficient, so a legacy unstamped persisted file with no
 *  owned session (unprovable owner) is dropped rather than leaked.
 *
 *   - live ds:   always ours (in THIS daemon's registry) → caller passes liveDs.
 *   - stored:    keep iff there's a live ds OR its larkAppId == owner.
 *   - persisted: keep iff stamped with owner, OR (unstamped legacy) corroborated
 *                by an owned session context for the same id.
 *
 *  Returns which sources survive, plus `foreignLeak` = raw data existed but none
 *  of it is attributable to us (→ caller returns a clean not_found miss). */
export interface OwnershipInputs {
  owner: string;                    // this daemon's larkAppId (cachedLarkAppId)
  liveDs: boolean;                  // a live DaemonSession exists in this registry
  storedOwner?: string;             // larkAppId on the (possibly cross-scanned) stored record
  storedExists: boolean;            // a stored session record was found at all
  persistedOwner?: string;          // ownerLarkAppId stamped on the persisted file
  persistedExists: boolean;         // a persisted result was found at all
}
export interface OwnershipDecision {
  keepStored: boolean;
  keepPersisted: boolean;
  foreignLeak: boolean;
}
export function decideAsyncOwnership(inp: OwnershipInputs): OwnershipDecision {
  const keepStored = inp.storedExists && (inp.liveDs || (!!inp.owner && inp.storedOwner === inp.owner));
  const ownedSessionForId = inp.liveDs || keepStored;
  const keepPersisted = inp.persistedExists && (
    (!!inp.owner && inp.persistedOwner === inp.owner) ||
    (inp.persistedOwner === undefined && ownedSessionForId)
  );
  // Raw data surfaced from the shared stores, but nothing is attributable to us.
  const foreignLeak =
    !inp.liveDs && !keepStored && !keepPersisted && (inp.storedExists || inp.persistedExists);
  return { keepStored, keepPersisted, foreignLeak };
}


export interface TurnUsageBuckets {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreateTokens: number;
}

export interface AsyncStateInputs {
  sessionId: string;
  /** Whether a live DaemonSession is currently registered for this id. */
  liveActive: boolean;
  /** chatId from the live session or the stored record, if known. */
  chatId?: string;
  /** In-memory async result for the resolved trigger, if the session is live. */
  memResult?: {
    status: 'pending' | 'completed' | 'failed' | 'interrupted';
    content?: string;
    completedAt?: number;
    failedAt?: number;
    errorCode?: 'trigger_failed';
    terminalErrorCode?: string;
    terminalErrorDetail?: string;
    terminalScreenTail?: string;
    usage?: TurnUsageBuckets;
    interruptedAt?: number;
  };
  /** Copy the in-memory failure's raw error text and screen tail onto a
   *  worker-terminal failure. Off for the HTTP trigger-result route: its
   *  callers never got terminal text, and must not start to. */
  includeFailureDiagnostics?: boolean;
  /** triggerId the in-memory result is keyed under (latest or explicit). */
  memTriggerId?: string;
  /** Durable persisted result (survives restart), if any. */
  persisted?: {
    triggerId: string;
    result: {
      status: 'pending' | 'completed' | 'failed' | 'interrupted';
      content?: string;
      completedAt?: number;
      usage?: TurnUsageBuckets;
      /** Present when status==='failed' — the authoritative dispatch outcome
       *  (e.g. `dispatch_unknown` for an at-most-once ambiguous crash). */
      failedAt?: number;
      errorCode?: 'no_output' | 'trigger_failed';
      reason?: 'dispatch_unknown' | 'turn_terminal';
      terminalErrorCode?: string;
      interruptedAt?: number;
    };
  };
  /** On-disk session record status: 'open' (active), 'closed', or absent. */
  storedStatus?: 'open' | 'closed';
  /** closedAt ISO string from the stored record, for failed/finishedAt. */
  closedAt?: string;
  /** triggerId from the request query, if the caller pinned one. */
  requestedTriggerId?: string;
  /** Exact durable capacity rejection, supplied only after owner validation. */
  capacityTerminal?: { triggerId: string; reason: string; finishedAt?: number };
}

export const HOST_MEMORY_ADMISSION_REJECTED = 'host_memory_admission_rejected';

// Soft reads must retain terminal evidence even when its clock is unusable.
// Date.toJSON returns null outside the date range, where toISOString would throw.
function terminalTime(ms: number | undefined): string | undefined {
  return typeof ms === 'number' ? new Date(ms).toJSON() ?? undefined : undefined;
}

export function resolveAsyncTriggerState(inp: AsyncStateInputs): TriggerResponse {
  const { sessionId, chatId } = inp;

  // Precise-triggerId miss: the caller pinned ?triggerId= but no record (in
  // memory or durable) matches it, AND a session context exists for this id.
  // Preserve the legacy bad_request semantics — do NOT fall through to session
  // open/closed and misreport running/failed for a trigger this session never
  // had. (The caller only passes memResult/persisted that actually match the
  // requested id, so "both absent + session exists" == precise miss.) When no
  // session exists at all, this falls through to the not_found branch below.
  const sessionExists = inp.liveActive || inp.storedStatus !== undefined;
  if (inp.requestedTriggerId && !inp.memResult && !inp.persisted && sessionExists) {
    // No `state`: this is a request-shape error (the caller pinned a triggerId
    // this session never had), NOT one of the four task-lifecycle states. Keep
    // it distinct from the public `state:"not_found"` (ok:true, session absent)
    // so callers don't conflate "bad request" with "no such session".
    return {
      ok: false,
      triggerId: inp.requestedTriggerId,
      errorCode: 'bad_request',
      error: `async trigger not found for session: ${inp.requestedTriggerId}`,
      message: 'requested triggerId not found for this session',
    };
  }

  const completed =
    (inp.memResult?.status === 'completed' && inp.memTriggerId
      ? { triggerId: inp.memTriggerId, content: inp.memResult.content, completedAt: inp.memResult.completedAt, usage: inp.memResult.usage }
      : undefined) ??
    (inp.persisted?.result.status === 'completed'
      ? { triggerId: inp.persisted.triggerId, content: inp.persisted.result.content, completedAt: inp.persisted.result.completedAt, usage: inp.persisted.result.usage }
      : undefined);

  if (completed) {
    const finishedAt = terminalTime(completed.completedAt || undefined);
    return {
      ok: true,
      state: 'completed',
      triggerId: completed.triggerId,
      action: 'completed',
      target: { kind: 'turn', sessionId, chatId },
      output: completed.content !== undefined ? { content: completed.content } : undefined,
      ...(completed.usage ? { usage: completed.usage } : {}),
      finishedAt,
      async: { status: 'completed', sessionId, completedAt: finishedAt },
      message: 'async trigger completed',
    };
  }

  const interrupted = inp.memResult?.status === 'interrupted' && inp.memTriggerId
    ? { triggerId: inp.memTriggerId, interruptedAt: inp.memResult.interruptedAt }
    : inp.persisted?.result.status === 'interrupted'
      ? { triggerId: inp.persisted.triggerId, interruptedAt: inp.persisted.result.interruptedAt }
      : undefined;
  if (interrupted) {
    return {
      ok: true,
      state: 'interrupted',
      triggerId: interrupted.triggerId,
      target: { kind: 'turn', sessionId, chatId },
      finishedAt: terminalTime(interrupted.interruptedAt || undefined),
      message: 'async trigger interrupted',
    };
  }

  const explicitFailure: {
    triggerId: string;
    failedAt?: number;
    terminalErrorCode?: string;
    terminalErrorDetail?: string;
    terminalScreenTail?: string;
  } | undefined = inp.memResult?.status === 'failed' && inp.memTriggerId
    ? {
        triggerId: inp.memTriggerId,
        failedAt: inp.memResult.failedAt,
        terminalErrorCode: inp.memResult.terminalErrorCode,
        ...(inp.includeFailureDiagnostics && inp.memResult.terminalErrorDetail
          ? { terminalErrorDetail: inp.memResult.terminalErrorDetail } : {}),
        ...(inp.includeFailureDiagnostics && inp.memResult.terminalScreenTail
          ? { terminalScreenTail: inp.memResult.terminalScreenTail } : {}),
      }
    : inp.persisted?.result.status === 'failed'
      && inp.persisted.result.reason === 'turn_terminal'
      ? {
          triggerId: inp.persisted.triggerId,
          failedAt: inp.persisted.result.failedAt,
          terminalErrorCode: inp.persisted.result.terminalErrorCode,
        }
      : undefined;
  if (explicitFailure) {
    const admissionRejected = explicitFailure.terminalErrorCode === HOST_MEMORY_ADMISSION_REJECTED;
    return {
      ok: true,
      state: 'failed',
      triggerId: explicitFailure.triggerId,
      target: { kind: 'turn', sessionId, chatId },
      errorCode: 'trigger_failed',
      terminalErrorCode: explicitFailure.terminalErrorCode,
      ...(explicitFailure.terminalErrorDetail ? { terminalErrorDetail: explicitFailure.terminalErrorDetail } : {}),
      ...(explicitFailure.terminalScreenTail ? { terminalScreenTail: explicitFailure.terminalScreenTail } : {}),
      error: admissionRejected ? 'The worker could not start because of host memory pressure'
        : `worker reported terminal failure: ${explicitFailure.terminalErrorCode ?? 'unknown'}`,
      finishedAt: terminalTime(explicitFailure.failedAt || undefined),
      message: admissionRejected ? 'async trigger rejected before worker startup' : 'async trigger failed (worker terminal)',
    };
  }

  // Durable failed evidence (e.g. idempotency `dispatch_unknown`) — authoritative
  // terminal, checked BEFORE closed/pending. This is what converges an
  // at-most-once ambiguous-crash turn to `failed` even if its session row stays
  // `open` (the reconcile's session close is best-effort and must not be relied
  // on to terminate polling). Ranked below `completed`: a turn that provably
  // finished always wins over a dispatch-unknown.
  if (inp.persisted?.result.status === 'failed') {
    const failedAt = inp.persisted.result.failedAt;
    return {
      ok: true,
      state: 'failed',
      triggerId: inp.persisted.triggerId,
      target: { kind: 'turn', sessionId, chatId },
      errorCode: inp.persisted.result.errorCode ?? 'no_output',
      error: inp.persisted.result.reason === 'dispatch_unknown'
        ? '上一次派发结果未知（歧义崩溃），按至多一次语义不重跑'
        : '会话未捕获最终产出',
      finishedAt: terminalTime(failedAt || undefined),
      message: 'async trigger failed (durable outcome)',
    };
  }

  // A waiting input can expire without ever spawning a worker or closing its
  // session. Its durable capacity outcome must terminate polling too. Real
  // completion/interruption/worker-terminal evidence above remains stronger.
  if (inp.capacityTerminal) {
    return {
      ok: true, state: 'failed', triggerId: inp.capacityTerminal.triggerId,
      target: { kind: 'turn', sessionId, chatId }, errorCode: 'trigger_failed',
      terminalErrorCode: inp.capacityTerminal.reason,
      finishedAt: terminalTime(inp.capacityTerminal.finishedAt),
      error: `execution capacity request terminated before dispatch: ${inp.capacityTerminal.reason}`,
      message: 'async trigger terminated while waiting for execution capacity',
    };
  }

  // Closed record with no captured output → soft-terminal failed. Checked
  // BEFORE the durable-pending running branch: a closed session whose persisted
  // record is still `pending` was armed but never completed (a cancel/close or a
  // genuine failure), so it must resolve to failed, not loop as running forever.
  // The caller distinguishes its own cancel via intent, not this signal.
  if (inp.storedStatus === 'closed') {
    return {
      ok: true,
      state: 'failed',
      triggerId: inp.persisted?.triggerId ?? inp.requestedTriggerId,
      target: { kind: 'turn', sessionId, chatId },
      errorCode: 'no_output',
      error: '会话已终止但未捕获最终产出（可能失败或被取消）',
      finishedAt: inp.closedAt ?? undefined,
      message: 'async trigger terminated without output',
    };
  }

  // Running: a live session (worker in flight), a still-open session record,
  // or a durable pending result with NO session record on disk (restart edge:
  // the trigger was armed but its session file is momentarily unavailable —
  // never downgrade this to not_found).
  if (inp.liveActive || inp.storedStatus === 'open' || inp.persisted?.result.status === 'pending') {
    return {
      ok: true,
      state: 'running',
      triggerId: inp.persisted?.triggerId ?? inp.requestedTriggerId,
      action: 'queued',
      target: { kind: 'turn', sessionId, chatId },
      async: { status: 'pending', sessionId },
      message: 'async trigger running',
    };
  }

  // No session record anywhere, no persisted result.
  return {
    ok: true,
    state: 'not_found',
    triggerId: inp.requestedTriggerId,
    errorCode: 'session_not_found',
    error: `no session record for: ${sessionId}`,
    message: 'no session found',
  };
}
