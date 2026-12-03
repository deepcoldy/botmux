import type { GatewayTrustedTurnIdentity } from './gateway.js';
import { resultAuthorityScope } from './result-egress-policy.js';

export interface ProtectedMcpCallLifetime {
  identity: GatewayTrustedTurnIdentity;
  deadlineMs: number;
  signal: AbortSignal;
}
export type ProtectedMcpCallLifetimeHandler = (call: ProtectedMcpCallLifetime) => (() => void) | undefined;

const turnKey = (turnId: string, attempt?: number) => JSON.stringify([turnId, attempt]);

/** Host-observed work, never transcript text. A completed CLI boundary cannot
 * retire a turn while its admitted protected result is still being handed off.
 * Explicit revocation always wins; this registry cannot create an identity. */
export class ProtectedMcpTurnLifetime {
  private readonly calls = new Set<{
    key: string; scope: string; deadlineMs: number; stop: (reason: 'settled' | 'timeout' | 'cancelled' | 'revoked') => void;
  }>();
  private readonly terminals = new Map<string, { scope: string; resume: () => void }>();

  constructor(private readonly options: {
    currentIdentity: () => GatewayTrustedTurnIdentity | undefined;
    now?: () => number;
    onStop?: (event: { turnId: string; dispatchAttempt?: number; reason: 'settled' | 'timeout' | 'cancelled' | 'revoked' }) => void;
  }) {}

  begin(call: ProtectedMcpCallLifetime): () => void {
    const now = this.options.now ?? Date.now;
    const { identity, signal, deadlineMs } = call;
    const scope = resultAuthorityScope(identity);
    if (!identity.turnId || signal.aborted || !Number.isFinite(deadlineMs) || deadlineMs <= now()
      || scope !== resultAuthorityScope(this.options.currentIdentity())) throw new Error('protected_mcp_call_stale');
    const turnId = identity.turnId;
    const key = turnKey(turnId, identity.dispatchAttempt);
    let timer: ReturnType<typeof setTimeout>;
    const abort = () => entry.stop('cancelled');
    const entry = { key, scope, deadlineMs, stop: (reason: 'settled' | 'timeout' | 'cancelled' | 'revoked') => {
      if (!this.calls.delete(entry)) return;
      clearTimeout(timer);
      signal.removeEventListener('abort', abort);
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
      // Pop the terminal; resume runs in a microtask and must re-validate the
      // window, because a new call for the same turn may have begun before the
      // microtask runs.
      this.terminals.delete(key);
      queueMicrotask(() => {
        if (this.holds(turnId, identity.dispatchAttempt)) {
          // A newer delivery took the window: re-hang the same terminal and let
          // the new call's settle drive the next resume attempt.
          this.terminals.set(key, terminal);
          return;
        }
        if (terminal.scope === resultAuthorityScope(this.options.currentIdentity())) {
          terminal.resume();
        }
      });
    } };
    this.calls.add(entry);
    timer = setTimeout(() => entry.stop('timeout'), deadlineMs - now());
    timer.unref?.();
    signal.addEventListener('abort', abort, { once: true });
    return () => entry.stop('settled');
  }

  holds(turnId: string | undefined, dispatchAttempt?: number): boolean {
    if (!turnId) return false;
    const key = turnKey(turnId, dispatchAttempt);
    const scope = resultAuthorityScope(this.options.currentIdentity());
    const now = (this.options.now ?? Date.now)();
    return [...this.calls].some(call => call.key === key && call.scope === scope && call.deadlineMs > now);
  }

  deferTerminal(turnId: string, dispatchAttempt: number | undefined, resume: () => void): boolean {
    if (!this.holds(turnId, dispatchAttempt)) return false;
    const key = turnKey(turnId, dispatchAttempt);
    if (!this.terminals.has(key)) this.terminals.set(key, { scope: resultAuthorityScope(this.options.currentIdentity()), resume });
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
