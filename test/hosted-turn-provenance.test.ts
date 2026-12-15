import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { issueHostedTurnProofForTest } from './helpers/hosted-turn-proof.js';
import {
  HostedTurnProvenanceStore,
  type HostedTurnSourceBinding,
  type HostedTurnSourceCapture,
} from '../src/core/hosted-turn-provenance.js';
import { hostedCredentialRequestDigest, type HostedTurnProofClaims } from '../src/im/lark/hosted/turn-proof.js';

const golden = JSON.parse(readFileSync(new URL('./fixtures/hosted-turn-proof-golden.json', import.meta.url), 'utf8')) as {
  iat: number;
  payloadJson: string;
  token: string;
};
const claims = JSON.parse(golden.payloadJson) as Record<string, unknown>;
const binding: HostedTurnSourceBinding = {
  appId: 'cli_example',
  sessionId: 'session-m4',
  turnId: 'om_turn_m4',
  dispatchAttempt: 1,
  workerGeneration: 3,
};

function fixture(now = { value: golden.iat * 1000 + 1000 }) {
  let refSequence = 0;
  const store = new HostedTurnProvenanceStore({
    now: () => now.value,
    newSourceRef: () => `source_ref_${String(++refSequence).padStart(8, '0')}`,
  });
  const capture: HostedTurnSourceCapture = {
    appId: 'cli_example',
    eventId: claims.eventId as string,
    eventType: claims.eventType as string,
    generation: 42,
    incarnation: 7,
    turnProof: golden.token,
    turnGrantId: claims.turnGrantId as string,
  };
  return { store, capture, now };
}

function captureCardInteraction(
  store: HostedTurnProvenanceStore,
  capture: HostedTurnSourceCapture,
  sequence: number,
): string {
  const eventId = `evt-card-${sequence}`;
  const turnGrantId = `grant-card-${sequence}`;
  const eventType = 'card.action.trigger';
  return store.capture({
    ...capture,
    eventId,
    eventType,
    messageId: claims.messageId as string,
    turnGrantId,
    turnProof: issueHostedTurnProofForTest({
      eventId,
      eventType,
      turnGrantId,
      jti: createHash('sha256').update(eventId).digest().subarray(0, 16).toString('base64url'),
    }),
  });
}

describe('hosted turn provenance memory boundary', () => {
  it('keeps a stable source across duplicate delivery and supports grant-only use after proof expiry', () => {
    const { store, capture, now } = fixture();
    const ref = store.capture(capture);
    expect(store.capture({ ...capture })).toBe(ref);
    store.bind(ref, binding);
    const first = store.resolve(ref, binding);
    expect(first).toMatchObject({
      turnProof: golden.token,
      turnGrantId: claims.turnGrantId,
      requestDigest: 'f9090bf914e03aa1a3449ba1d33ab739f68280931f0a49fdc38f6bbfa5aa3d55',
    });
    now.value = (claims.exp as number) * 1000 + 1000;
    expect(store.resolve(ref, binding)).toEqual({
      turnGrantId: claims.turnGrantId,
      requestDigest: first!.requestDigest,
    });
  });

  it('does not allow a source or an old terminal cleanup to cross turns', () => {
    const { store, capture } = fixture();
    const ref = store.capture(capture);
    store.bind(ref, binding);
    expect(store.resolve(ref, { ...binding, sessionId: 'other-session' })).toBeNull();
    expect(() => store.bind(ref, { ...binding, turnId: 'om_other' })).toThrow('another turn');
    store.bind(ref, { ...binding, dispatchAttempt: 2 });
    expect(store.resolve(ref, binding)).toBeNull();
    store.release(ref, binding);
    expect(store.resolve(ref, { ...binding, dispatchAttempt: 2 })).not.toBeNull();
    store.release(ref, { ...binding, dispatchAttempt: 2 });
    expect(store.resolve(ref, { ...binding, dispatchAttempt: 2 })).toBeNull();
  });

  it('rejects proof/envelope substitutions before creating a source reference', () => {
    const { store, capture } = fixture();
    for (const changed of [
      { appId: 'cli_other' },
      { eventId: 'evt_other' },
      { eventType: 'card.action.trigger' },
      { generation: 43 },
      { incarnation: 8 },
      { turnGrantId: 'grant-other-0001' },
    ]) {
      expect(() => store.capture({ ...capture, ...changed })).toThrow('does not match');
    }
  });

  it('joins an early daemon read to the later worker attempt without worker-side source fields', () => {
    const { store, capture } = fixture();
    const ref = store.capture(capture);
    store.bind(ref, { ...binding, turnId: claims.messageId as string });
    const early = store.resolveTurn(binding.appId, binding.sessionId, claims.messageId as string);
    expect(early?.turnGrantId).toBe(claims.turnGrantId);
    expect(store.bindMessage(binding.appId, claims.messageId as string, {
      ...binding, turnId: claims.messageId as string, dispatchAttempt: 2,
    })).toBe(ref);
    expect(store.resolveTurn(binding.appId, binding.sessionId, claims.messageId as string)?.requestDigest)
      .toBe(early!.requestDigest);
    expect(store.resolveTurn(binding.appId, 'other-session', claims.messageId as string)).toBeNull();
    store.releaseTurn(binding.appId, binding.sessionId, claims.messageId as string, 1);
    expect(store.resolveTurn(binding.appId, binding.sessionId, claims.messageId as string)).not.toBeNull();
    store.releaseTurn(binding.appId, binding.sessionId, claims.messageId as string);
    expect(store.resolveTurn(binding.appId, binding.sessionId, claims.messageId as string)).not.toBeNull();
    store.releaseTurn(binding.appId, binding.sessionId, claims.messageId as string, 2);
    expect(store.resolveTurn(binding.appId, binding.sessionId, claims.messageId as string)).toBeNull();
  });

  it('binds only the confirmed card interaction and releases it without claiming sibling captures', () => {
    const { store, capture } = fixture();
    const turnId = claims.messageId as string;
    // Search/page/select are ordinary same-card interactions with distinct
    // event ids and grants. None has turn authority before an explicit bind.
    captureCardInteraction(store, capture, 1);
    captureCardInteraction(store, capture, 2);
    const confirmed = captureCardInteraction(store, capture, 3);
    expect(store.resolveTurn(binding.appId, binding.sessionId, turnId)).toBeNull();

    store.bind(confirmed, { ...binding, turnId });
    expect(store.resolveTurn(binding.appId, binding.sessionId, turnId)?.turnGrantId).toBe('grant-card-3');
    const laterClick = captureCardInteraction(store, capture, 4);
    expect(store.resolveTurn(binding.appId, binding.sessionId, turnId)?.turnGrantId).toBe('grant-card-3');
    expect(() => store.bind(laterClick, { ...binding, turnId })).toThrow('established attempt');

    expect(store.releaseTurn(binding.appId, binding.sessionId, turnId, 1)).toBe(true);
    expect(store.resolveTurn(binding.appId, binding.sessionId, turnId)).toBeNull();
    expect(store.releaseTurn(binding.appId, binding.sessionId, turnId, 1)).toBe(false);
  });

  it('advances to a newer source attempt while an old terminal cannot release it', () => {
    const { store, capture } = fixture();
    const turnId = claims.messageId as string;
    const first = captureCardInteraction(store, capture, 1);
    const second = captureCardInteraction(store, capture, 2);
    store.bind(first, { ...binding, turnId, dispatchAttempt: 1 });
    store.bind(second, { ...binding, turnId, dispatchAttempt: 2 });

    expect(store.resolve(first, { ...binding, turnId, dispatchAttempt: 1 })).toBeNull();
    expect(store.resolveTurn(binding.appId, binding.sessionId, turnId)?.turnGrantId).toBe('grant-card-2');
    expect(store.releaseTurn(binding.appId, binding.sessionId, turnId, 1)).toBe(false);
    expect(store.resolveTurn(binding.appId, binding.sessionId, turnId)?.turnGrantId).toBe('grant-card-2');
    expect(store.releaseTurn(binding.appId, binding.sessionId, turnId, 2)).toBe(true);
    expect(store.resolveTurn(binding.appId, binding.sessionId, turnId)).toBeNull();
  });

  it('does not reuse an older grant when a newer dispatch candidate cannot bind', () => {
    const { store, capture } = fixture();
    const turnId = claims.messageId as string;
    const first = captureCardInteraction(store, capture, 1);
    store.bindForDispatch({ ...binding, turnId, dispatchAttempt: 1 }, first);
    expect(() => store.bindForDispatch(
      { ...binding, turnId, dispatchAttempt: 2 }, 'missing_source_ref',
    )).toThrow('unavailable');
    expect(store.resolveTurn(binding.appId, binding.sessionId, turnId)).toBeNull();

    const second = captureCardInteraction(store, capture, 2);
    store.bindForDispatch({ ...binding, turnId, dispatchAttempt: 2 }, second);
    expect(store.resolveTurn(binding.appId, binding.sessionId, turnId)?.turnGrantId).toBe('grant-card-2');
  });

  it('prunes an expired turn on reads and terminal cleanup without a later capture', () => {
    const { store, capture, now } = fixture();
    const ref = store.capture(capture);
    store.bind(ref, binding);
    now.value += 2 * 60 * 60 * 1000;
    expect(store.resolveTurn(binding.appId, binding.sessionId, binding.turnId)).toBeNull();
    expect(store.releaseTurn(binding.appId, binding.sessionId, binding.turnId, 1)).toBe(false);
  });

  it('expires grant references and clears only the selected session', () => {
    const { store, capture, now } = fixture();
    const ref = store.capture(capture);
    store.bind(ref, binding);
    store.clearSession('other-session');
    expect(store.resolve(ref, binding)).not.toBeNull();
    store.clearSession(binding.sessionId);
    expect(store.resolve(ref, binding)).toBeNull();

    const second = store.capture(capture);
    store.bind(second, binding);
    now.value += 2 * 60 * 60 * 1000;
    expect(store.resolve(second, binding)).toBeNull();
  });
});

describe('sourceRequestGrant (sessionless /login ingress path)', () => {
  function loginFixture(clock: { value: number }) {
    let seq = 0;
    const store = new HostedTurnProvenanceStore({
      now: () => clock.value,
      newSourceRef: () => `login_ref_${String(++seq).padStart(8, '0')}`,
    });
    const messageId = 'om_login_message_1';
    const eventId = 'evt-login-1';
    const turnGrantId = 'grant-login-1';
    const proof = issueHostedTurnProofForTest({
      appId: 'app-login',
      eventId,
      eventType: 'im.message.receive_v1',
      messageId,
      turnGrantId,
      hostedGeneration: 7,
      hostedIncarnation: 2,
      iat: Math.floor(clock.value / 1000) - 1,
      exp: Math.floor(clock.value / 1000) + 59,
      jti: createHash('sha256').update(eventId).digest().subarray(0, 16).toString('base64url'),
    });
    const ref = store.capture({
      appId: 'app-login',
      eventId,
      eventType: 'im.message.receive_v1',
      messageId,
      generation: 7,
      incarnation: 2,
      turnProof: proof,
      turnGrantId,
    });
    return { store, ref, proof, messageId, turnGrantId };
  }

  function claimsOf(token: string): HostedTurnProofClaims {
    return JSON.parse(Buffer.from(token.split('.')[1]!, 'base64url').toString()) as HostedTurnProofClaims;
  }

  it('builds digest material over the exact wire session/turn ids without binding a turn', () => {
    const clock = { value: Date.now() };
    const { store, ref, proof, messageId, turnGrantId } = loginFixture(clock);
    const sessionId = 'sess-real-uuid';
    const turnId = messageId;
    const material = store.sourceRequestGrant(ref, {
      appId: 'app-login', messageId, sessionId, turnId,
    });
    expect(material).not.toBeNull();
    expect(material).toEqual({
      turnProof: proof,
      turnGrantId,
      requestDigest: hostedCredentialRequestDigest(claimsOf(proof), sessionId, turnId),
    });
    // The unbound capture must not silently establish a dispatch turn.
    expect(store.resolveTurn('app-login', sessionId, turnId)).toBeNull();
  });

  it('digest changes with the session id so a sessionless fallback is bound to its own ids', () => {
    const clock = { value: Date.now() };
    const { store, ref, messageId, proof } = loginFixture(clock);
    const first = store.sourceRequestGrant(ref, {
      appId: 'app-login', messageId, sessionId: 'sess-real-uuid', turnId: messageId,
    });
    const second = store.sourceRequestGrant(ref, {
      appId: 'app-login', messageId, sessionId: messageId, turnId: messageId,
    });
    expect(first?.requestDigest).not.toBe(second?.requestDigest);
    expect(second?.requestDigest).toBe(hostedCredentialRequestDigest(claimsOf(proof), messageId, messageId));
  });

  it.each([
    ['another app', { appId: 'app-other' }],
    ['another message', { messageId: 'om_login_message_2' }],
  ])('fails closed on %s', (_label, override) => {
    const clock = { value: Date.now() };
    const { store, ref, messageId } = loginFixture(clock);
    expect(store.sourceRequestGrant(ref, {
      appId: 'app-login', messageId, sessionId: 'sess-1', turnId: messageId, ...override,
    })).toBeNull();
  });

  it('returns null for an unknown ref or a retained entry past its retention window', () => {
    const clock = { value: 1_000_000 };
    const { store, ref, messageId } = loginFixture(clock);
    expect(store.sourceRequestGrant('ref-does-not-exist', {
      appId: 'app-login', messageId, sessionId: 'sess-1', turnId: messageId,
    })).toBeNull();
    expect(store.sourceRequestGrant(ref, {
      appId: 'app-login', messageId, sessionId: 'sess-1', turnId: messageId,
    })).not.toBeNull();
    clock.value += 2 * 60 * 60 * 1000 + 1;
    expect(store.sourceRequestGrant(ref, {
      appId: 'app-login', messageId, sessionId: 'sess-1', turnId: messageId,
    })).toBeNull();
  });

  it('drops the short proof but keeps grant+digest after the proof claims expire', () => {
    const nowMs = Date.now();
    const clock = { value: nowMs };
    const store = new HostedTurnProvenanceStore({ now: () => clock.value });
    const messageId = 'om_login_exp';
    const eventId = 'evt-exp';
    const proof = issueHostedTurnProofForTest({
      appId: 'app-login', eventId, eventType: 'im.message.receive_v1', messageId,
      turnGrantId: 'grant-exp', hostedGeneration: 1, hostedIncarnation: 1,
      iat: Math.floor(nowMs / 1000) - 120,
      exp: Math.floor(nowMs / 1000) - 60,
      jti: createHash('sha256').update(eventId).digest().subarray(0, 16).toString('base64url'),
    });
    const ref = store.capture({
      appId: 'app-login', eventId, eventType: 'im.message.receive_v1', messageId,
      generation: 1, incarnation: 1, turnProof: proof, turnGrantId: 'grant-exp',
    });
    const material = store.sourceRequestGrant(ref, {
      appId: 'app-login', messageId, sessionId: 'sess-x', turnId: messageId,
    });
    expect(material?.turnProof).toBeUndefined();
    expect(material?.turnGrantId).toBe('grant-exp');
    expect(material?.requestDigest).toMatch(/^[0-9a-f]{64}$/);
  });
});
