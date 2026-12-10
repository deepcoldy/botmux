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

const DEFAULT_GRANT_RETENTION_MS = 2 * 60 * 60 * 1000;
const MAX_ENTRIES = 4096;

function sameTurn(left: HostedTurnSourceBinding, right: HostedTurnSourceBinding): boolean {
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
  }

  private sourceKey(capture: HostedTurnSourceCapture): string {
    return JSON.stringify([capture.appId, capture.generation, capture.turnGrantId]);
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
    const entry = this.entries.get(sourceRef);
    if (!entry || entry.expiresAtMs <= this.now()) {
      this.delete(sourceRef);
      throw new Error('Hosted turn source is unavailable');
    }
    if (binding.appId !== entry.capture.appId) throw new Error('Hosted turn source app mismatch');
    if (entry.binding && (!sameTurn(entry.binding, binding)
      || binding.dispatchAttempt < entry.binding.dispatchAttempt)) {
      throw new Error('Hosted turn source is already bound to another turn');
    }
    entry.binding = { ...binding };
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

  private sourceMessageId(entry: Entry): string {
    return entry.claims.messageId || entry.claims.eventId;
  }

  private findMessage(appId: string, messageId: string): Entry | undefined {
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

  resolveTurn(appId: string, sessionId: string, turnId: string): HostedTurnGrantMaterial | null {
    const entry = this.findMessage(appId, turnId);
    if (!entry) return null;
    if (entry.binding && (entry.binding.appId !== appId
      || entry.binding.sessionId !== sessionId || entry.binding.turnId !== turnId)) return null;
    // Early daemon-side reads can precede the worker's first origin frame. The
    // later publication advances this initial binding to its authenticated attempt.
    const binding = entry.binding ?? { appId, sessionId, turnId, dispatchAttempt: 1 };
    if (!entry.binding) this.bind(entry.sourceRef, binding);
    return this.resolve(entry.sourceRef, binding);
  }

  releaseTurn(appId: string, sessionId: string, turnId: string, dispatchAttempt?: number): void {
    const entry = this.findMessage(appId, turnId);
    if (!entry?.binding || entry.binding.sessionId !== sessionId) return;
    if (dispatchAttempt !== undefined && entry.binding.dispatchAttempt !== dispatchAttempt) return;
    if (dispatchAttempt === undefined && entry.binding.dispatchAttempt !== 1) return;
    this.delete(entry.sourceRef);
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
