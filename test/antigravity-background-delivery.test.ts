import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { AntigravityBackgroundReplyPreview } from '../src/services/antigravity-background-reply.js';
import {
  antigravityBackgroundDeliveryPath, beginAntigravityBackgroundDelivery,
  ANTIGRAVITY_PREVIEW_WAIT_MS, completeAntigravityBackgroundDelivery, handoffAntigravityBackgroundDelivery,
  readAntigravityBackgroundDelivery, skipAntigravityBackgroundDelivery,
} from '../src/services/antigravity-background-delivery.js';

const roots: string[] = [];
afterEach(() => { vi.useRealTimers(); for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
const owner = { turnId: 'om_task', dispatchAttempt: 2 };
const scope = { chatId: 'oc_test', rootMessageId: 'om_root' };
const identity = { ...owner, ...scope, text: 'A full answer' };
const candidate = { uuid: '/brain/old.jsonl:200', timestampMs: 1000, kind: 'assistant_final' as const, text: identity.text };
function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'agy-background-delivery-')); roots.push(root);
  return antigravityBackgroundDeliveryPath(root, 'session-test')!;
}

describe('Antigravity background delivery recovery', () => {
  it('bounds the pending barrier across restart without discarding the original POST identity', () => {
    vi.useFakeTimers({ now: 1000 });
    const path = fixture();
    beginAntigravityBackgroundDelivery(path, identity, candidate.uuid);
    const preview = new AntigravityBackgroundReplyPreview(() => path);
    expect(preview.hasUnacknowledgedText(owner, identity.text, false, scope)).toBe(true);
    vi.advanceTimersByTime(ANTIGRAVITY_PREVIEW_WAIT_MS);
    const restarted = new AntigravityBackgroundReplyPreview(() => path);
    expect(restarted.hasUnacknowledgedText(owner, identity.text, false, scope)).toBe(false);
    expect(restarted.hasAcknowledgedText(owner, identity.text, Date.now(), scope)).toBe(false);
    expect(restarted.take(owner, candidate, scope)).toBeUndefined();
    expect(restarted.recoveryUuid(owner, identity.text, scope)).toBe(candidate.uuid);
    expect(handoffAntigravityBackgroundDelivery(path, identity, 'new-alias')).toMatchObject({
      replyUuid: candidate.uuid, status: 'final', at: 1000,
    });
    expect(restarted.recoveryUuid(owner, identity.text, scope)).toBe(candidate.uuid);
    expect(beginAntigravityBackgroundDelivery(path, identity, 'later-retry')?.at).toBe(1000);
    completeAntigravityBackgroundDelivery(path, identity, 'om_final');
    expect(restarted.hasAcknowledgedText(owner, identity.text, Date.now(), scope)).toBe(true);
  });

  it('recovers an expired preserved final with its original key while positive receipts stay terminal', () => {
    vi.useFakeTimers({ now: 1000 });
    const path = fixture();
    beginAntigravityBackgroundDelivery(path, identity, candidate.uuid);
    const preview = new AntigravityBackgroundReplyPreview(() => path);
    const preserved = {
      ...candidate, uuid: '/brain/rebound.jsonl:900', antigravityBackgroundProgress: true as const,
    };
    vi.advanceTimersByTime(ANTIGRAVITY_PREVIEW_WAIT_MS);
    expect(preview.take(owner, preserved, scope)).toBeUndefined();
    expect(preview.take(owner, preserved, { ...scope, recoverExpiredPreservedFinal: true }))
      .toMatchObject({ answer: identity.text, replyUuid: candidate.uuid });

    // Recovery never overrides a confirmed delivery or an authoritative-final
    // handoff, including when the replay arrives under another transcript UUID.
    completeAntigravityBackgroundDelivery(path, identity, 'om_delivered');
    expect(preview.take(owner, preserved, { ...scope, recoverExpiredPreservedFinal: true })).toBeUndefined();
    const handoffText = 'Answer already handed to the final pipeline';
    const handoffIdentity = { ...identity, text: handoffText };
    beginAntigravityBackgroundDelivery(path, handoffIdentity, 'handoff-uuid');
    handoffAntigravityBackgroundDelivery(path, handoffIdentity, 'ignored-new-alias');
    expect(preview.hasFinalHandoffText(owner, handoffText, scope)).toBe(true);
    expect(preview.take(owner, { ...preserved, uuid: 'handoff-replay', text: handoffText },
      { ...scope, recoverExpiredPreservedFinal: true })).toBeUndefined();
  });

  it('does not refresh an in-memory preview budget when its IPC or receipt never arrives', () => {
    vi.useFakeTimers({ now: 1000 });
    const preview = new AntigravityBackgroundReplyPreview();
    const first = preview.take(owner, candidate, scope)!;
    vi.advanceTimersByTime(ANTIGRAVITY_PREVIEW_WAIT_MS / 2);
    expect(preview.take(owner, candidate, scope)?.replyUuid).toBe(first.replyUuid);
    vi.advanceTimersByTime(ANTIGRAVITY_PREVIEW_WAIT_MS / 2);
    expect(preview.hasUnacknowledgedText(owner, identity.text, false, scope)).toBe(false);
    expect(preview.take(owner, candidate, scope)).toBeUndefined();
    expect(preview.recoveryUuid(owner, identity.text, scope)).toBe(first.replyUuid);
  });

  it('retries the original provider UUID after POST succeeded but its receipt was lost across restart/rebind', () => {
    vi.useFakeTimers({ now: 1000 });
    const path = fixture();
    beginAntigravityBackgroundDelivery(path, identity, candidate.uuid);
    const restarted = new AntigravityBackgroundReplyPreview(() => path);
    expect(restarted.hasUnacknowledgedText(owner, identity.text, false, scope)).toBe(true);
    const retry = restarted.take(owner, { ...candidate, uuid: '/brain/rebound.jsonl:500' }, scope);
    expect(retry).toMatchObject({ replyUuid: candidate.uuid, answer: identity.text });
    completeAntigravityBackgroundDelivery(path, identity, 'om_delivered');
    // The daemon commits after POST and before IPC ACK. No ACK is needed to
    // recover the positive receipt in another worker.
    const afterSecondRestart = new AntigravityBackgroundReplyPreview(() => path);
    expect(afterSecondRestart.hasUnacknowledgedText(owner, identity.text, false, scope)).toBe(false);
    expect(afterSecondRestart.hasAcknowledgedText(owner, identity.text, Date.now(), scope)).toBe(true);
    expect(afterSecondRestart.take(owner, { ...candidate, uuid: 'third-path:900' }, scope)).toBeUndefined();
  });

  it('does not deduplicate another attempt, turn, destination or changed answer', () => {
    const path = fixture();
    beginAntigravityBackgroundDelivery(path, identity, candidate.uuid);
    completeAntigravityBackgroundDelivery(path, identity, 'om_delivered');
    for (const changed of [
      { dispatchAttempt: 3 }, { turnId: 'om_other' }, { chatId: 'oc_other' },
      { rootMessageId: 'om_other_root' }, { text: 'The corrected answer' },
    ]) expect(readAntigravityBackgroundDelivery(path, { ...identity, ...changed })).toBeUndefined();
  });

  it('keeps unconfirmed intent stable across duplicate daemon frames', () => {
    const path = fixture();
    const first = beginAntigravityBackgroundDelivery(path, identity, 'first-uuid');
    expect(beginAntigravityBackgroundDelivery(path, identity, 'late-rebound-uuid')).toEqual(first);
    expect(readAntigravityBackgroundDelivery(path, identity)?.status).toBe('pending');
  });

  it('does not create a durable tombstone for a policy skip before any POST intent', () => {
    vi.useFakeTimers({ now: 1000 });
    const path = fixture();
    skipAntigravityBackgroundDelivery(path, identity, candidate.uuid, false);
    expect(readAntigravityBackgroundDelivery(path, identity)).toBeUndefined();
    vi.advanceTimersByTime(2 * 60 * 60_000);
    expect(beginAntigravityBackgroundDelivery(path, identity, candidate.uuid, true))
      .toMatchObject({ status: 'pending', at: Date.now(), replyUuid: candidate.uuid });
  });

  it('reopens a skipped preview only for a preserved final with the original provider identity', () => {
    vi.useFakeTimers({ now: 1000 });
    const path = fixture();
    beginAntigravityBackgroundDelivery(path, identity, candidate.uuid);
    const preview = new AntigravityBackgroundReplyPreview(() => path);
    preview.take(owner, candidate, scope)!;
    skipAntigravityBackgroundDelivery(path, identity, candidate.uuid);
    preview.skip(owner.turnId, owner.dispatchAttempt, candidate.uuid);

    expect(preview.take(owner, candidate, scope)).toBeUndefined();
    expect(beginAntigravityBackgroundDelivery(path, identity, candidate.uuid)?.status).toBe('skipped');

    const preserved = preview.take(owner, { ...candidate, antigravityBackgroundProgress: true }, scope);
    expect(preserved).toMatchObject({ replyUuid: candidate.uuid, answer: identity.text });
    const reopened = beginAntigravityBackgroundDelivery(path, identity, preserved!.replyUuid, true);
    expect(reopened).toMatchObject({ replyUuid: candidate.uuid, status: 'pending', at: 1000 });
    completeAntigravityBackgroundDelivery(path, identity, 'om_preserved');
    expect(preview.hasAcknowledgedText(owner, identity.text, Date.now(), scope)).toBe(true);
  });

  it('a durable skip survives worker restart and a late successful POST/ACK', () => {
    const path = fixture();
    beginAntigravityBackgroundDelivery(path, identity, candidate.uuid);
    const preview = new AntigravityBackgroundReplyPreview(() => path);
    const sent = preview.take(owner, candidate, scope)!;
    skipAntigravityBackgroundDelivery(path, identity, candidate.uuid);
    completeAntigravityBackgroundDelivery(path, identity, 'om_late_post');
    preview.acknowledge(owner.turnId, owner.dispatchAttempt, sent.replyUuid);
    expect(preview.hasAcknowledgedText(owner, identity.text, Date.now(), scope)).toBe(false);
    expect(preview.hasUnacknowledgedText(owner, identity.text, false, scope)).toBe(false);
    const restarted = new AntigravityBackgroundReplyPreview(() => path);
    expect(restarted.take(owner, candidate, scope)).toBeUndefined();
    expect(restarted.hasAcknowledgedText(owner, identity.text, Date.now(), scope)).toBe(false);
  });

  it('does not erase a delivered receipt with a late speculative-preview skip', () => {
    const path = fixture();
    beginAntigravityBackgroundDelivery(path, identity, candidate.uuid);
    completeAntigravityBackgroundDelivery(path, identity, 'om_delivered');
    skipAntigravityBackgroundDelivery(path, identity, candidate.uuid);
    expect(readAntigravityBackgroundDelivery(path, identity)).toMatchObject({
      status: 'delivered', messageId: 'om_delivered', replyUuid: candidate.uuid,
    });
  });

  it('a skipped auxiliary card unblocks completion without claiming the answer was delivered', () => {
    const preview = new AntigravityBackgroundReplyPreview();
    const sent = preview.take(owner, candidate, scope)!;
    expect(preview.hasUnacknowledgedText(owner, identity.text)).toBe(true);
    preview.skip(owner.turnId, owner.dispatchAttempt + 1, sent.replyUuid);
    expect(preview.hasUnacknowledgedText(owner, identity.text)).toBe(true);
    preview.skip(owner.turnId, owner.dispatchAttempt, sent.replyUuid);
    expect(preview.hasUnacknowledgedText(owner, identity.text)).toBe(false);
    expect(preview.hasAcknowledgedText(owner, identity.text)).toBe(false);
    expect(preview.take(owner, candidate, scope)).toBeUndefined();
  });

  it('does not let an in-memory preview skip suppress the later preservation event', () => {
    const preview = new AntigravityBackgroundReplyPreview();
    preview.take(owner, candidate, scope)!;
    preview.skip(owner.turnId, owner.dispatchAttempt, candidate.uuid);
    expect(preview.take(owner, candidate, scope)).toBeUndefined();
    expect(preview.take(owner, { ...candidate, antigravityBackgroundProgress: true }, scope))
      .toMatchObject({ replyUuid: candidate.uuid, answer: identity.text });
  });

  it('preserves literal adopt-mode sentinel text in durable receipts', () => {
    const path = fixture();
    const text = 'Literal output\nBOTMUX_NOTHING_TO_SEND';
    const id = { ...identity, text };
    beginAntigravityBackgroundDelivery(path, id, candidate.uuid);
    completeAntigravityBackgroundDelivery(path, id, 'om_literal');
    const preview = new AntigravityBackgroundReplyPreview(() => path);
    expect(preview.take(owner, { ...candidate, text }, { ...scope, adoptMode: true })).toBeUndefined();
    expect(preview.hasAcknowledgedText(owner, text, Date.now(), scope)).toBe(true);
    expect(preview.hasAcknowledgedText(owner, 'Literal output', Date.now(), scope)).toBe(false);
  });

  it('fails closed on a damaged delivery journal and refuses completion without a POST intent', () => {
    const path = fixture();
    expect(() => completeAntigravityBackgroundDelivery(path, identity, 'om_unproven')).toThrow(/Missing/);
    beginAntigravityBackgroundDelivery(path, identity, candidate.uuid);
    writeFileSync(path, '{"version":1,"records":[');
    expect(() => readAntigravityBackgroundDelivery(path, identity)).toThrow();
    expect(() => new AntigravityBackgroundReplyPreview(() => path).take(owner, candidate, scope)).toThrow();
  });
});
