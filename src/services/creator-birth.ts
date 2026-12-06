import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import type { TrustedCaller } from '../types.js';

export type CreatorKind = 'person' | 'app-bot' | 'connector/service' | 'unattributed';
export interface CreatorBirthFacts {
  receiverBot: string;
  kind: Exclude<CreatorKind, 'unattributed'>;
  stableId: string;
  source: 'im' | 'listener_history' | 'service';
  evidenceId: string;
}
export interface CreatorBirth {
  version: 1;
  receiverBot: string;
  kind: CreatorKind;
  stableId: string;
  provenance: { source: CreatorBirthFacts['source'] | 'unattributed' | 'legacy'; evidenceId: string };
  issuedAt: number;
  expiresAt: number;
  nonce: string;
  signature: string;
  alarm?: string;
}
const DOMAIN = 'botmux-creator-birth/v1';
const kinds: CreatorKind[] = ['person', 'app-bot', 'connector/service', 'unattributed'];
function material(birth: CreatorBirth): string {
  return JSON.stringify([DOMAIN, birth.version, birth.receiverBot, birth.kind, birth.stableId,
    birth.provenance.source, birth.provenance.evidenceId, birth.issuedAt, birth.expiresAt, birth.nonce, birth.alarm ?? null]);
}
/** Only receiving auth/history/service components construct facts; this is not
 * a parser for a public request body, assigned owner or last-turn metadata. */
export function creatorFactsFromTrustedCaller(receiverBot: string, caller: TrustedCaller | undefined, evidenceId: string, source: 'im' | 'listener_history' = 'im'): CreatorBirthFacts | undefined {
  if (caller?.requestLarkAppId !== receiverBot || !caller.requestUserOpenId || !caller.senderType) return undefined;
  return { receiverBot, kind: caller.senderType === 'user' ? 'person' : 'app-bot', stableId: caller.requestUserOpenId, source, evidenceId };
}
export function resolveCreatorBirth(receiverBot: string, facts?: CreatorBirthFacts, now = Date.now(), alarm?: string): Omit<CreatorBirth, 'signature'> {
  const valid = facts?.receiverBot === receiverBot && kinds.includes(facts.kind) && facts.kind !== ('unattributed' as CreatorKind)
    && typeof facts.stableId === 'string' && facts.stableId.length > 0 && facts.stableId.length <= 512
    && ['im', 'listener_history', 'service'].includes(facts.source) && (facts.source === 'service' ? facts.kind === 'connector/service' : facts.kind !== 'connector/service') && typeof facts.evidenceId === 'string' && facts.evidenceId.length > 0 && facts.evidenceId.length <= 1024;
  return { version: 1, receiverBot, kind: valid ? facts.kind : 'unattributed', stableId: valid ? facts.stableId : '__unattributed__',
    provenance: valid ? { source: facts.source, evidenceId: facts.evidenceId } : { source: 'unattributed', evidenceId: 'receiver_birth_missing_provenance' },
    issuedAt: now, expiresAt: now + 60_000, nonce: randomUUID(), ...(alarm ? { alarm } : {}) };
}
export function sealCreatorBirth(birth: Omit<CreatorBirth, 'signature'>, key: string): CreatorBirth {
  const sealed = { ...birth, signature: '' };
  sealed.signature = createHmac('sha256', key).update(material(sealed)).digest('base64url');
  return sealed;
}
/** Verification is a birth-time operation. Persisted births remain immutable
 * after expiry; retries reference that birth instead of minting a new nonce. */
export function verifyCreatorBirth(raw: unknown, authority: { receiverBot: string; key: string; now?: number; consume(nonce: string): boolean }): { ok: true; birth: CreatorBirth } | { ok: false; alarm: string } {
  const birth = raw as CreatorBirth;
  const now = authority.now ?? Date.now();
  if (!birth || birth.version !== 1 || !kinds.includes(birth.kind) || typeof birth.stableId !== 'string'
    || !birth.stableId || birth.stableId.length > 512 || !birth.provenance || !['im', 'listener_history', 'service', 'unattributed', 'legacy'].includes(birth.provenance.source)
    || typeof birth.provenance.evidenceId !== 'string' || !birth.provenance.evidenceId || birth.provenance.evidenceId.length > 1024
    || typeof birth.nonce !== 'string' || !/^[a-f0-9-]{36}$/.test(birth.nonce) || typeof birth.signature !== 'string') return { ok: false, alarm: 'birth_malformed' };
  if (birth.receiverBot !== authority.receiverBot) return { ok: false, alarm: 'birth_receiver_mismatch' };
  if (birth.kind !== 'unattributed' && (birth.provenance.source === 'service' ? birth.kind !== 'connector/service'
    : !['im', 'listener_history'].includes(birth.provenance.source) || birth.kind === 'connector/service')) return { ok: false, alarm: 'birth_source_class_mismatch' };
  if (!Number.isSafeInteger(birth.issuedAt) || !Number.isSafeInteger(birth.expiresAt) || birth.issuedAt > now + 5_000
    || birth.expiresAt <= now || birth.expiresAt - birth.issuedAt > 60_000) return { ok: false, alarm: 'birth_expired' };
  const expected = Buffer.from(sealCreatorBirth(birth, authority.key).signature);
  const received = Buffer.from(birth.signature);
  if (expected.length !== received.length || !timingSafeEqual(expected, received)) return { ok: false, alarm: 'birth_bad_signature' };
  if (!authority.consume(birth.nonce)) return { ok: false, alarm: 'birth_nonce_replay' };
  return { ok: true, birth: structuredClone(birth) };
}
export function creatorBirthKey(botId: string, birth: Pick<CreatorBirth, 'kind' | 'stableId'>): string {
  return JSON.stringify([botId, birth.kind, birth.kind === 'unattributed' ? '__unattributed__' : birth.stableId]);
}
