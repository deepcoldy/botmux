import type { GatewayTrustedTurnIdentity } from './gateway.js';
import { resultAuthorityScope } from './result-egress-policy.js';

export interface ProtectedMcpCallLifetime {
  identity: GatewayTrustedTurnIdentity;
  deadlineMs: number;
  signal: AbortSignal;
  /** Host-owned runtime/config fence for this already admitted call only. */
  authorityCurrent?: () => boolean;
}
export type ProtectedMcpCallLease = (() => void) & {
  signal: AbortSignal;
  isCurrent: (identity: GatewayTrustedTurnIdentity | undefined) => boolean;
};
export type ProtectedMcpCallLifetimeHandler = (call: ProtectedMcpCallLifetime) => ProtectedMcpCallLease | undefined;

const turnKey = (turnId: string, attempt?: number) => JSON.stringify([turnId, attempt]);

/** Host-observed work, never transcript text. A completed CLI boundary cannot
 * retire a turn while its admitted protected result is still being handed off.
 * Explicit revocation always wins; this registry cannot create an identity. */
export class ProtectedMcpTurnLifetime {
  private readonly calls = new Set<{
    key: string; scope: string; deadlineMs: number; current: () => boolean; stop: (reason: 'settled' | 'timeout' | 'cancelled' | 'revoked') => void;
  }>();
  private readonly terminals = new Map<string, { scope: string; current: () => boolean; resume: () => void }>();

  constructor(private readonly options: {
    currentIdentity: () => GatewayTrustedTurnIdentity | undefined;
    now?: () => number;
    /** Reclaim-only observation; never grants turn or delivery authority. */
    onChange?: (deadlineMs: number | undefined) => void;
    onStop?: (event: { turnId: string; dispatchAttempt?: number; reason: 'settled' | 'timeout' | 'cancelled' | 'revoked' }) => void;
  }) {}

  begin(call: ProtectedMcpCallLifetime): ProtectedMcpCallLease {
    const now = this.options.now ?? Date.now;
    const { identity, signal, deadlineMs } = call;
    const scope = resultAuthorityScope(identity);
    if (!identity.turnId || signal.aborted || !Number.isFinite(deadlineMs) || deadlineMs <= now()
      || scope !== resultAuthorityScope(this.options.currentIdentity())) throw new Error('protected_mcp_call_stale');
    const authorityCurrent = call.authorityCurrent ?? (() => scope === resultAuthorityScope(this.options.currentIdentity()));
    const turnId = identity.turnId;
    const key = turnKey(turnId, identity.dispatchAttempt);
    const lease = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    const abort = () => entry.stop('cancelled');
    const entry = { key, scope, deadlineMs, current: () => authorityCurrent() && !signal.aborted && deadlineMs > now(), stop: (reason: 'settled' | 'timeout' | 'cancelled' | 'revoked') => {
      if (!this.calls.delete(entry)) return;
      clearTimeout(timer);
      signal.removeEventListener('abort', abort);
      if (reason !== 'settled') lease.abort();
      this.publishHold();
      this.options.onStop?.({ turnId, dispatchAttempt: identity.dispatchAttempt, reason });
      if ([...this.calls].some(other => other.key === key)) return;
      const terminal = this.terminals.get(key);
      if (!terminal) return;
      // Only a clean settle of the last call may release the deferred completed
      // terminal. Cancel/timeout mean the handoff ended abnormally and revoke
      // means the turn is being torn down: discard the parked callback so a
      // stale completion cannot retire the turn while delivery is uncertain.
      if (reason !== 'settled') {
        this.terminals.delete(key);
        return;
      }
      // Keep the parked callback addressable until the microtask runs, so a
      // close/revoke in this window can still discard it. A newer same-turn
      // call leaves it parked until that call settles.
      terminal.current = entry.current;
      queueMicrotask(() => {
        if (this.terminals.get(key) !== terminal || this.holds(turnId, identity.dispatchAttempt)) return;
        this.terminals.delete(key);
        if (terminal.current()) terminal.resume();
      });
    } };
    this.calls.add(entry);
    timer = setTimeout(() => entry.stop('timeout'), deadlineMs - now());
    timer.unref?.();
    signal.addEventListener('abort', abort, { once: true });
    this.publishHold();
    return Object.assign(() => entry.stop('settled'), {
      signal: lease.signal,
      isCurrent: (requested: GatewayTrustedTurnIdentity | undefined) => this.calls.has(entry)
        && scope === resultAuthorityScope(requested) && entry.current(),
    });
  }

  private publishHold(): void {
    const deadlines = [...this.calls].filter(call => call.current()).map(call => call.deadlineMs);
    this.options.onChange?.(deadlines.length ? Math.max(...deadlines) : undefined);
  }

  holds(turnId: string | undefined, dispatchAttempt?: number): boolean {
    if (!turnId) return false;
    const key = turnKey(turnId, dispatchAttempt);
    return [...this.calls].some(call => call.key === key && call.current());
  }

  deferTerminal(turnId: string, dispatchAttempt: number | undefined, resume: () => void): boolean {
    if (!this.holds(turnId, dispatchAttempt)) return false;
    const key = turnKey(turnId, dispatchAttempt);
    const call = [...this.calls].find(call => call.key === key && call.current());
    if (!call) return false;
    if (!this.terminals.has(key)) this.terminals.set(key, { scope: call.scope,
      current: call.current, resume });
    return true;
  }

  revoke(turnId: string, dispatchAttempt?: number): void {
    const key = turnKey(turnId, dispatchAttempt);
    this.terminals.delete(key);
    for (const call of this.calls) if (call.key === key) call.stop('revoked');
  }

  clear(): void {
    this.terminals.clear();
    for (const call of this.calls) call.stop('revoked');
  }
}
