import { randomBytes } from 'node:crypto';
import {
  hostedCredentialRequestDigest,
  inspectHostedTurnProof,
  type HostedTurnProofClaims,
} from '../im/lark/hosted/turn-proof.js';

export interface HostedTurnSourceCapture {
  appId: string;
  eventId: string;
  eventType: string;
  messageId?: string;
  bodySha256?: string;
  generation: number;
  incarnation?: number;
  turnProof: string;
  turnGrantId: string;
  /** Platform TurnAuth expiry in milliseconds; omit only for older envelopes. */
  grantExpiresAtMs?: number;
}

export interface HostedTurnSourceBinding {
  appId: string;
  sessionId: string;
  turnId: string;
  dispatchAttempt: number;
  workerGeneration?: number;
}

export interface HostedTurnGrantMaterial {
  turnProof?: string;
  turnGrantId: string;
  requestDigest: string;
}

interface Entry {
  sourceRef: string;
  capture: HostedTurnSourceCapture;
  claims: HostedTurnProofClaims;
  expiresAtMs: number;
  binding?: HostedTurnSourceBinding;
}

/** Runtime DaemonSession carrier; never part of the persisted Session shape. */
export interface HostedTurnSourceCarrier {
  hostedTurnSourceRefs?: Map<string, string>;
}

/** Associate a logical turn with the latest admitted interaction. Once a source
 * is bound, boundSourceRefForTurn overrides this unbound carrier cache. */
export function rememberHostedTurnSource(
  carrier: HostedTurnSourceCarrier,
  turnId: string,
  sourceRef: string | undefined,
): void {
  if (!sourceRef) return;
  const refs = carrier.hostedTurnSourceRefs ??= new Map();
  refs.delete(turnId);
  refs.set(turnId, sourceRef);
  // Terminal cleanup normally removes these. Bound the half-admitted residue.
  while (refs.size > 512) refs.delete(refs.keys().next().value!);
}

const DEFAULT_GRANT_RETENTION_MS = 2 * 60 * 60 * 1000;
const MAX_ENTRIES = 4096;

function sameTurn(
  left: Pick<HostedTurnSourceBinding, 'appId' | 'sessionId' | 'turnId'>,
  right: Pick<HostedTurnSourceBinding, 'appId' | 'sessionId' | 'turnId'>,
): boolean {
  return left.appId === right.appId
    && left.sessionId === right.sessionId
    && left.turnId === right.turnId;
}

function sameBinding(left: HostedTurnSourceBinding, right: HostedTurnSourceBinding): boolean {
  return sameTurn(left, right) && left.dispatchAttempt === right.dispatchAttempt
    && left.workerGeneration === right.workerGeneration;
}

/**
 * Daemon-memory-only source authority. Proofs and grant references never become
 * prompt fields, worker environment, session records, or log values.
 */
export class HostedTurnProvenanceStore {
  private readonly entries = new Map<string, Entry>();
  private readonly sourceRefs = new Map<string, string>();
  private readonly turnRefs = new Map<string, string>();

  constructor(private readonly options: {
    now?: () => number;
    newSourceRef?: () => string;
  } = {}) {}

  private now(): number {
    return this.options.now?.() ?? Date.now();
  }

  private prune(now = this.now()): void {
    for (const [ref, entry] of this.entries) {
      if (entry.expiresAtMs <= now) this.delete(ref);
    }
  }

  private delete(sourceRef: string): void {
    const entry = this.entries.get(sourceRef);
    if (!entry) return;
    this.entries.delete(sourceRef);
    const sourceKey = this.sourceKey(entry.capture);
    if (this.sourceRefs.get(sourceKey) === sourceRef) this.sourceRefs.delete(sourceKey);
    if (entry.binding) {
      const turnKey = this.turnKey(entry.binding);
      if (this.turnRefs.get(turnKey) === sourceRef) this.turnRefs.delete(turnKey);
    }
  }

  private sourceKey(capture: HostedTurnSourceCapture): string {
    return JSON.stringify([capture.appId, capture.generation, capture.turnGrantId]);
  }

  private turnKey(binding: Pick<HostedTurnSourceBinding, 'appId' | 'sessionId' | 'turnId'>): string {
    return JSON.stringify([binding.appId, binding.sessionId, binding.turnId]);
  }

  capture(input: HostedTurnSourceCapture): string {
    const { claims } = inspectHostedTurnProof(input.turnProof);
    const mismatches = [
      ['appId', claims.appId !== input.appId],
      ['eventId', claims.eventId !== input.eventId],
      ['eventType', claims.eventType !== input.eventType],
      ['messageId', input.messageId !== undefined && claims.messageId !== input.messageId],
      ['bodySha256', input.bodySha256 !== undefined && claims.bodySha256 !== input.bodySha256],
      ['generation', claims.hostedGeneration !== input.generation],
      ['incarnation', input.incarnation !== undefined && claims.hostedIncarnation !== input.incarnation],
      ['turnGrantId', claims.turnGrantId !== input.turnGrantId],
    ].filter(([, mismatch]) => mismatch).map(([field]) => field);
    if (mismatches.length) {
      throw new Error(`Hosted turn source does not match its delivery envelope: ${mismatches.join(',')}`);
    }
    const now = this.now();
    this.prune(now);
    const expiresAtMs = input.grantExpiresAtMs ?? now + DEFAULT_GRANT_RETENTION_MS;
    if (!Number.isSafeInteger(expiresAtMs) || expiresAtMs <= now) {
      throw new Error('Hosted turn source has expired');
    }
    const sourceKey = this.sourceKey(input);
    const existingRef = this.sourceRefs.get(sourceKey);
    const existing = existingRef === undefined ? undefined : this.entries.get(existingRef);
    if (existing) {
      if (existing.claims.turnKey !== claims.turnKey || existing.claims.bodySha256 !== claims.bodySha256) {
        throw new Error('Hosted turn source changed its immutable origin');
      }
      // A redelivery may carry a fresh short proof for the same stable grant.
      // Keep its established local binding and replace only the source material.
      existing.capture = { ...input };
      existing.claims = claims;
      existing.expiresAtMs = expiresAtMs;
      return existing.sourceRef;
    }
    if (this.entries.size >= MAX_ENTRIES) throw new Error('Hosted turn provenance capacity exceeded');
    const sourceRef = this.options.newSourceRef?.() ?? randomBytes(16).toString('base64url');
    if (!/^[A-Za-z0-9_-]{16,200}$/.test(sourceRef) || this.entries.has(sourceRef)) {
      throw new Error('Hosted turn source reference is invalid');
    }
    const entry: Entry = { sourceRef, capture: { ...input }, claims, expiresAtMs };
    this.entries.set(sourceRef, entry);
    this.sourceRefs.set(sourceKey, sourceRef);
    return sourceRef;
  }

  bind(sourceRef: string, binding: HostedTurnSourceBinding): void {
    const now = this.now();
    this.prune(now);
    const entry = this.entries.get(sourceRef);
    if (!entry) throw new Error('Hosted turn source is unavailable');
    if (binding.appId !== entry.capture.appId) throw new Error('Hosted turn source app mismatch');
    if (entry.binding && (!sameTurn(entry.binding, binding)
      || binding.dispatchAttempt < entry.binding.dispatchAttempt)) {
      throw new Error('Hosted turn source is already bound to another turn');
    }
    const turnKey = this.turnKey(binding);
    const occupiedRef = this.turnRefs.get(turnKey);
    if (occupiedRef !== undefined && occupiedRef !== sourceRef) {
      const occupied = this.entries.get(occupiedRef);
      // A newer authenticated attempt may replace the source. Same/older
      // attempts can never switch grants for an already established turn.
      if (occupied?.binding && binding.dispatchAttempt <= occupied.binding.dispatchAttempt) {
        throw new Error('Hosted turn source conflicts with the established attempt');
      }
    }
    entry.binding = { ...binding };
    this.turnRefs.set(turnKey, sourceRef);
    if (occupiedRef !== undefined && occupiedRef !== sourceRef) this.delete(occupiedRef);
  }

  resolve(sourceRef: string, binding: HostedTurnSourceBinding): HostedTurnGrantMaterial | null {
    const entry = this.entries.get(sourceRef);
    if (!entry) return null;
    const now = this.now();
    if (entry.expiresAtMs <= now) {
      this.delete(sourceRef);
      return null;
    }
    if (!entry.binding || !sameBinding(entry.binding, binding)) return null;
    return {
      ...(entry.claims.exp * 1000 > now ? { turnProof: entry.capture.turnProof } : {}),
      turnGrantId: entry.capture.turnGrantId,
      requestDigest: hostedCredentialRequestDigest(entry.claims, binding.sessionId, binding.turnId),
    };
  }

  /** Platform reference of a captured interaction, bound or not. Registering a
   * scheduled task names the person's own turn through it. */
  sourceGrant(sourceRef: string): { turnProof?: string; turnGrantId: string } | null {
    const entry = this.entries.get(sourceRef);
    const now = this.now();
    if (!entry || entry.expiresAtMs <= now) return null;
    return {
      ...(entry.claims.exp * 1000 > now ? { turnProof: entry.capture.turnProof } : {}),
      turnGrantId: entry.capture.turnGrantId,
    };
  }

  /**
   * Credential-request material for a captured ingress interaction that is
   * handled as a daemon command BEFORE dispatch binding (e.g. `/login` in a
   * fresh topic/DM, where no CLI turn exists yet). Unlike {@link resolveTurn}
   * this neither requires nor creates a session/turn binding: the digest is
   * computed over the exact wire session/turn ids the caller will send.
   *
   * Fail-closed on every identity mismatch: unknown/expired ref, another app,
   * or a source whose authenticated message id is not the inbound message the
   * caller is acting on.
   */
  sourceRequestGrant(
    sourceRef: string,
    expected: { appId: string; messageId: string; sessionId: string; turnId: string },
  ): HostedTurnGrantMaterial | null {
    const entry = this.entries.get(sourceRef);
    if (!entry) return null;
    const now = this.now();
    if (entry.expiresAtMs <= now) {
      this.delete(sourceRef);
      return null;
    }
    if (entry.capture.appId !== expected.appId) return null;
    const sourceMessageId = entry.claims.messageId || entry.capture.messageId;
    if (!sourceMessageId || sourceMessageId !== expected.messageId) return null;
    return {
      ...(entry.claims.exp * 1000 > now ? { turnProof: entry.capture.turnProof } : {}),
      turnGrantId: entry.capture.turnGrantId,
      requestDigest: hostedCredentialRequestDigest(entry.claims, expected.sessionId, expected.turnId),
    };
  }

  private sourceMessageId(entry: Entry): string {
    return entry.claims.messageId || entry.claims.eventId;
  }

  private findMessage(appId: string, messageId: string): Entry | undefined {
    // Reads and terminal paths must age out retained grants too; capture is not
    // the only clock-driven cleanup opportunity.
    this.prune();
    let found: Entry | undefined;
    for (const entry of this.entries.values()) {
      if (entry.capture.appId !== appId || this.sourceMessageId(entry) !== messageId) continue;
      if (found && found !== entry) throw new Error('Hosted turn source is ambiguous');
      found = entry;
    }
    return found;
  }

  /** Join prefetch and the later worker publication without sending source material through worker IPC. */
  bindMessage(appId: string, messageId: string, binding: HostedTurnSourceBinding): string | undefined {
    const entry = this.findMessage(appId, messageId);
    if (!entry) return undefined;
    this.bind(entry.sourceRef, binding);
    return entry.sourceRef;
  }

  /** Select and bind the source for one authenticated dispatch attempt. A fresh
   * interaction can replace an established source only for a NEWER attempt. */
  bindForDispatch(binding: HostedTurnSourceBinding, candidateRef?: string): string | undefined {
    const established = this.boundTurnSource(binding.appId, binding.sessionId, binding.turnId);
    if (!established && candidateRef === undefined) {
      return this.bindMessage(binding.appId, binding.turnId, binding);
    }
    const sourceRef = established && binding.dispatchAttempt <= established.binding.dispatchAttempt
      ? established.sourceRef
      : candidateRef ?? established?.sourceRef;
    if (!sourceRef) return undefined;
    try {
      this.bind(sourceRef, binding);
      return sourceRef;
    } catch (error) {
      // A newer attempt whose candidate cannot be bound must not execute with
      // the older attempt's grant. Revoke that old authority; a later valid
      // candidate can still establish itself normally.
      if (established && binding.dispatchAttempt > established.binding.dispatchAttempt) {
        this.releaseTurn(binding.appId, binding.sessionId, binding.turnId, established.binding.dispatchAttempt);
      }
      throw error;
    }
  }

  boundTurnSource(appId: string, sessionId: string, turnId: string): {
    sourceRef: string;
    binding: HostedTurnSourceBinding;
  } | undefined {
    this.prune();
    const turnKey = this.turnKey({ appId, sessionId, turnId });
    const sourceRef = this.turnRefs.get(turnKey);
    if (!sourceRef) return undefined;
    const entry = this.entries.get(sourceRef);
    if (!entry?.binding || !sameTurn(entry.binding, { appId, sessionId, turnId })) {
      this.turnRefs.delete(turnKey);
      return undefined;
    }
    return { sourceRef, binding: { ...entry.binding } };
  }

  boundSourceRefForTurn(appId: string, sessionId: string, turnId: string): string | undefined {
    return this.boundTurnSource(appId, sessionId, turnId)?.sourceRef;
  }

  resolveTurn(appId: string, sessionId: string, turnId: string): HostedTurnGrantMaterial | null {
    const sourceRef = this.boundSourceRefForTurn(appId, sessionId, turnId);
    if (!sourceRef) return null;
    const entry = this.entries.get(sourceRef);
    if (!entry?.binding || !sameTurn(entry.binding, { appId, sessionId, turnId })) return null;
    // Only an explicitly established source can authorize a turn. Never
    // auto-claim an unbound same-card capture after a terminal release.
    return this.resolve(sourceRef, entry.binding);
  }

  releaseTurn(appId: string, sessionId: string, turnId: string, dispatchAttempt?: number): boolean {
    const sourceRef = this.boundSourceRefForTurn(appId, sessionId, turnId);
    if (!sourceRef) return false;
    const entry = this.entries.get(sourceRef);
    if (!entry?.binding) return false;
    if (dispatchAttempt !== undefined && entry.binding.dispatchAttempt !== dispatchAttempt) return false;
    if (dispatchAttempt === undefined && entry.binding.dispatchAttempt !== 1) return false;
    this.delete(sourceRef);
    return true;
  }

  release(sourceRef: string, binding: HostedTurnSourceBinding): void {
    const entry = this.entries.get(sourceRef);
    if (entry?.binding && sameBinding(entry.binding, binding)) this.delete(sourceRef);
  }

  clearSession(sessionId: string): void {
    for (const [ref, entry] of this.entries) {
      if (entry.binding?.sessionId === sessionId) this.delete(ref);
    }
  }
}

export const hostedTurnProvenance = new HostedTurnProvenanceStore();
