import { randomUUID } from 'node:crypto';
import { GUEST_GUARD_REASONS, type GuestGuardReason } from './decision.js';
import type { GuestToolView } from './tool-view.js';

/** Why a request ended the way it did. `approved` is the only one that runs the tool. */
export type GuestApprovalOutcome =
  | 'approved'
  | 'denied'
  | 'timed_out'
  | 'no_owner'
  | 'undeliverable'
  | 'too_long'
  | 'too_many'
  | 'stale';

export interface GuestApprovalRequest {
  reason: GuestGuardReason;
  risk: 'normal' | 'high';
  subject?: string;
  scope?: string;
  /** Which agent of the session asks: the main one or a sub-agent, which may
   * outlive the turn it was started in. */
  agent?: string;
  view: GuestToolView;
}

/** The one live execution a request belongs to. An approval must never reach
 * another turn, a restarted CLI or a session whose owner changed meanwhile. */
export interface GuestApprovalOrigin {
  /** Changes with the session, CLI generation and turn. */
  execution: string;
  sessionId: string;
  larkAppId: string;
  ownerOpenId: string | undefined;
  isCurrent(): boolean;
}

/** What helps the owner judge a request; nothing here is trusted. */
export interface GuestApprovalContext {
  /** Who asked, in the owner's bot app scope. */
  guestOpenId?: string;
  /** Chat or topic the request comes from. */
  source?: string;
  workingDir?: string;
  /** What the guest last wrote. */
  guestMessage?: string;
}

export interface PendingGuestApproval extends GuestApprovalRequest {
  id: string;
  origin: GuestApprovalOrigin;
  context: GuestApprovalContext;
  expiresAt: number;
}

export interface GuestApprovalDeps {
  /** Deliver the card privately to the owner; resolves with its message id. */
  sendCard(approval: PendingGuestApproval): Promise<string>;
  /** Replace a delivered card with its outcome. Best effort. */
  settleCard(approval: PendingGuestApproval, messageId: string, outcome: GuestApprovalOutcome, forTurn: boolean): void;
  /** The owner is being asked; called at most once per execution. */
  onWaiting?(approval: PendingGuestApproval): void;
  now?: () => number;
  setTimer?: (callback: () => void, ms: number) => unknown;
  clearTimer?: (timer: unknown) => void;
}

export const GUEST_APPROVAL_TIMEOUT_MS = 30 * 60_000;
/** Beyond this a turn is asking too often for a person to judge each request. */
export const MAX_APPROVALS_PER_TURN = 20;

interface Execution {
  origin: GuestApprovalOrigin;
  /** Families of calls the owner allowed one agent until this turn ends. */
  scopes: Set<string>;
  /** Requests already refused in this turn: asking again changes nothing. */
  refused: Set<string>;
  asked: number;
  announced: boolean;
  /** Nobody answered a request in time, and none was answered since. */
  ownerAway: boolean;
}

interface Pending {
  approval: PendingGuestApproval;
  messageId?: string;
  settle(outcome: GuestApprovalOutcome, forTurn?: boolean): void;
}

export type GuestApprovalClick =
  | { ok: true; outcome: 'approved' | 'denied'; forTurn: boolean; approval: PendingGuestApproval }
  | { ok: false; reason: 'unknown' | 'not_owner' | 'stale' };

/**
 * Pending requests live in memory only. The guarded CLI waits on an open
 * connection, so a daemon restart ends the wait on both sides: the hook refuses
 * the call and an old card can no longer approve anything.
 */
export class GuestApprovals {
  private readonly pending = new Map<string, Pending>();
  /** One entry per session: starting another turn drops the previous permissions. */
  private readonly executions = new Map<string, Execution>();
  private readonly now: () => number;

  constructor(private readonly deps: GuestApprovalDeps) {
    this.now = deps.now ?? Date.now;
  }

  async request(origin: GuestApprovalOrigin, request: GuestApprovalRequest, context: GuestApprovalContext = {}, signal?: AbortSignal): Promise<GuestApprovalOutcome> {
    if (!origin.isCurrent()) return 'stale';
    if (!origin.ownerOpenId) return 'no_owner';
    const execution = this.executionFor(origin);
    const scope = turnScope(request);
    if (scope !== undefined && execution.scopes.has(scope)) return 'approved';
    const fingerprint = JSON.stringify([request.view.tool, request.view.text, request.view.cwd, request.subject]);
    if (execution.refused.has(fingerprint)) return 'denied';
    // Waiting the full time once more for every further call would block the turn for hours.
    if (execution.ownerAway) return 'timed_out';
    // Nobody can vouch for the part of a command they were not shown.
    if (request.view.omitted > 0 && (request.view.kind === 'command' || request.risk === 'high')) return 'too_long';
    if (execution.asked >= MAX_APPROVALS_PER_TURN) return 'too_many';
    execution.asked++;

    const approval: PendingGuestApproval = { ...request, id: randomUUID(), origin, context, expiresAt: this.now() + GUEST_APPROVAL_TIMEOUT_MS };
    return new Promise<GuestApprovalOutcome>(resolve => {
      const setTimer = this.deps.setTimer ?? ((callback, ms) => setTimeout(callback, ms));
      const clearTimer = this.deps.clearTimer ?? (timer => clearTimeout(timer as NodeJS.Timeout));
      let settled: { outcome: GuestApprovalOutcome; forTurn: boolean } | undefined;
      const entry: Pending = {
        approval,
        settle: (outcome, forTurn = false) => {
          if (settled) return;
          settled = { outcome, forTurn };
          clearTimer(timer);
          signal?.removeEventListener('abort', onAbort);
          this.pending.delete(approval.id);
          if (outcome === 'denied') execution.refused.add(fingerprint);
          if (outcome === 'approved' && forTurn && scope !== undefined) execution.scopes.add(scope);
          if (outcome === 'timed_out') execution.ownerAway = true;
          else if (outcome === 'approved' || outcome === 'denied') execution.ownerAway = false;
          if (entry.messageId) this.deps.settleCard(approval, entry.messageId, outcome, forTurn);
          resolve(outcome);
        },
      };
      const onAbort = (): void => entry.settle('stale');
      const timer = setTimer(() => entry.settle('timed_out'), GUEST_APPROVAL_TIMEOUT_MS);
      if (signal?.aborted) { entry.settle('stale'); return; }
      signal?.addEventListener('abort', onAbort, { once: true });
      this.pending.set(approval.id, entry);
      this.deps.sendCard(approval).then(messageId => {
        entry.messageId = messageId;
        // The wait may have ended while the card was on its way.
        if (settled) { this.deps.settleCard(approval, messageId, settled.outcome, settled.forTurn); return; }
        if (!execution.announced) {
          execution.announced = true;
          this.deps.onWaiting?.(approval);
        }
      }, () => entry.settle('undeliverable'));
    });
  }

  /** The caller passes the operator Lark verified, never a value from the card. */
  click(input: { id: string; larkAppId: string; operatorOpenId: string | undefined; choice: 'once' | 'turn' | 'deny' }): GuestApprovalClick {
    const entry = this.pending.get(input.id);
    if (!entry || entry.approval.origin.larkAppId !== input.larkAppId) return { ok: false, reason: 'unknown' };
    const { approval } = entry;
    if (!input.operatorOpenId || input.operatorOpenId !== approval.origin.ownerOpenId) return { ok: false, reason: 'not_owner' };
    if (!approval.origin.isCurrent() || this.now() >= approval.expiresAt) {
      entry.settle('stale');
      return { ok: false, reason: 'stale' };
    }
    const scope = turnScope(approval);
    const forTurn = input.choice === 'turn' && scope !== undefined;
    const outcome = input.choice === 'deny' ? 'denied' : 'approved';
    entry.settle(outcome, forTurn);
    // Calls of the same family that were already waiting are covered as well.
    if (forTurn) {
      for (const other of [...this.pending.values()]) {
        if (other.approval.origin.execution === approval.origin.execution && other.approval.origin.sessionId === approval.origin.sessionId
          && turnScope(other.approval) === scope) other.settle('approved', true);
      }
    }
    return { ok: true, outcome, forTurn, approval };
  }

  /** End every wait of a session that closed or whose CLI went away. */
  endSession(sessionId: string): void {
    for (const entry of [...this.pending.values()]) {
      if (entry.approval.origin.sessionId === sessionId) entry.settle('stale');
    }
    this.executions.delete(sessionId);
  }

  private executionFor(origin: GuestApprovalOrigin): Execution {
    const current = this.executions.get(origin.sessionId);
    if (current?.origin.execution === origin.execution && current.origin.ownerOpenId === origin.ownerOpenId) return current;
    // What the previous turn was still waiting for no longer has a tool call behind it.
    if (current) this.endSession(origin.sessionId);
    const next: Execution = { origin, scopes: new Set(), refused: new Set(), asked: 0, announced: false, ownerAway: false };
    this.executions.set(origin.sessionId, next);
    return next;
  }
}

/** What a turn-wide permission is remembered by; undefined = never turn-wide. */
function turnScope({ scope, risk, agent }: GuestApprovalRequest): string | undefined {
  return scope && risk !== 'high' ? JSON.stringify([agent ?? '', scope]) : undefined;
}

/** Validate what a guard hook sent. The daemon trusts the classification (the
 * hook sees the guest's file system) but not its shape. */
export function parseGuestApprovalRequest(body: unknown): GuestApprovalRequest | undefined {
  if (!body || typeof body !== 'object') return undefined;
  const { reason, risk, subject, scope, agent, view } = body as Record<string, unknown>;
  if (!GUEST_GUARD_REASONS.includes(reason as GuestGuardReason) || (risk !== 'normal' && risk !== 'high')) return undefined;
  if (!view || typeof view !== 'object') return undefined;
  const { kind, tool, text, omitted, cwd } = view as Record<string, unknown>;
  if ((kind !== 'command' && kind !== 'content') || typeof tool !== 'string' || !tool || typeof text !== 'string'
    || !Number.isSafeInteger(omitted) || (omitted as number) < 0) return undefined;
  return {
    reason: reason as GuestGuardReason,
    risk,
    ...(typeof subject === 'string' && subject ? { subject: subject.slice(0, 500) } : {}),
    ...(typeof scope === 'string' && scope ? { scope: scope.slice(0, 200) } : {}),
    ...(typeof agent === 'string' && agent ? { agent: agent.slice(0, 200) } : {}),
    view: {
      kind, tool: tool.slice(0, 200), text: text.slice(0, 8_000), omitted: (omitted as number) + Math.max(0, text.length - 8_000),
      ...(typeof cwd === 'string' && cwd ? { cwd: cwd.slice(0, 1_000) } : {}),
    },
  };
}
