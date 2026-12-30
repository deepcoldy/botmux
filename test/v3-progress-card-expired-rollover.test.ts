import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  LARK_CODE_MESSAGE_UPDATE_EXPIRED,
  LarkApiError,
} from '../src/im/lark/lark-errors.js';
import {
  V3_PROGRESS_SIDECAR,
  V3ProgressCardManager,
  type V3ProgressCardSidecar,
  type V3ProgressCardTransport,
} from '../src/im/lark/v3-progress-card-manager.js';
import { appendEvent } from '../src/workflows/v3/journal.js';
import {
  artifactRef,
  makeAdHocRunEnvelope,
  publishRunEnvelopeOnce,
} from '../src/workflows/v3/run-envelope.js';

let root: string;
let baseDir: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'v3-progress-rollover-'));
  baseDir = join(root, 'runs');
});

afterEach(() => rmSync(root, { recursive: true, force: true }));

function writeJson(path: string, value: unknown): void {
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`, 'utf-8');
}

function seedRun(runId: string, rootMessageId: string | null = 'om_root') {
  const runDir = join(baseDir, runId);
  mkdirSync(runDir, { recursive: true });
  writeJson(join(runDir, 'dag.json'), {
    runId,
    nodes: [{ id: 'work', type: 'goal', goal: 'work', depends: [], inputs: [] }],
  });
  writeJson(join(runDir, 'spec.json'), {
    schemaVersion: 1,
    runId,
    title: 'Progress rollover test',
    requirement: 'work',
    nodes: [{
      sketchId: 'work', goal: 'work', input_needs: [], expected_outputs: ['out'],
      acceptance: 'done', risk_gate: false, unknowns: [],
    }],
  });
  writeJson(join(runDir, 'bots.snapshot.json'), {
    '': { larkAppId: 'cli_test', cliId: 'claude-code', workingDir: '/work' },
  });
  publishRunEnvelopeOnce(runDir, makeAdHocRunEnvelope({
    runId,
    createdAt: '2026-07-01T00:00:00.000Z',
    authorizedAt: '2026-07-01T00:00:01.000Z',
    chatBinding: {
      larkAppId: 'cli_test', chatId: 'oc_chat', ownerOpenId: 'ou_owner',
      ...(rootMessageId ? { rootMessageId } : {}),
    },
    artifacts: {
      dag: artifactRef(runDir, 'dag.json'),
      spec: artifactRef(runDir, 'spec.json'),
      botSnapshots: artifactRef(runDir, 'bots.snapshot.json'),
    },
  }));
  appendEvent(join(runDir, 'journal.ndjson'), { type: 'runStarted', runId });
  return runDir;
}

function readSidecarFile(runDir: string): V3ProgressCardSidecar {
  return JSON.parse(readFileSync(join(runDir, V3_PROGRESS_SIDECAR), 'utf-8')) as V3ProgressCardSidecar;
}

function makeUpdateExpiredError(messageId = 'om_expired'): Error {
  return Object.assign(
    new Error(`Message ${messageId} can no longer be updated (past Lark's edit window)`),
    { name: 'MessageUpdateExpiredError' },
  );
}

function makeWithdrawnError(messageId = 'om_withdrawn'): Error {
  return Object.assign(
    new Error(`Message ${messageId} has been withdrawn`),
    { name: 'MessageWithdrawnError' },
  );
}

function createDedupePoster() {
  const byUuid = new Map<string, string>();
  const uuids: string[] = [];
  let seq = 0;
  return {
    uuids,
    post: (uuid: string) => {
      uuids.push(uuid);
      let id = byUuid.get(uuid);
      if (!id) {
        id = `om_card_${++seq}`;
        byUuid.set(uuid, id);
      }
      return id;
    },
  };
}

describe('V3ProgressCardManager expired edit-window rollover', () => {
  it('rolls over to a new card on MessageUpdateExpiredError and reuses the new messageId for later PATCHes', async () => {
    const runDir = seedRun('progress-rollover-001');
    let now = new Date('2026-07-01T00:05:00.000Z');
    const dedupe = createDedupePoster();
    const expiredIds = new Set<string>();
    const patchedIds: string[] = [];

    const tx: V3ProgressCardTransport = {
      reply: vi.fn(async (_app, _root, _card, uuid) => dedupe.post(uuid)),
      send: vi.fn(async (_app, _chat, _card, uuid) => dedupe.post(uuid)),
      patch: vi.fn(async (_app, messageId) => {
        patchedIds.push(messageId);
        if (expiredIds.has(messageId)) throw makeUpdateExpiredError(messageId);
      }),
    };
    const onError = vi.fn();
    let revision = 0;
    const cards = new V3ProgressCardManager({
      baseDir,
      transport: tx,
      now: () => now,
      buildCard: (view) => JSON.stringify({ status: view.status, revision }),
      onError,
    });

    // Initial delivery posts om_card_1.
    expect(await cards.refresh('progress-rollover-001', { allowCreate: true })).toBe(true);
    expect(readSidecarFile(runDir).messageId).toBe('om_card_1');
    expect(readSidecarFile(runDir).rolloverCount).toBeUndefined();

    // Normal PATCH within edit window keeps om_card_1 and does not roll over.
    revision = 1;
    expect(await cards.refresh('progress-rollover-001', { allowCreate: true })).toBe(true);
    expect(patchedIds).toEqual(['om_card_1']);
    expect(tx.reply).toHaveBeenCalledTimes(1);
    expect(readSidecarFile(runDir).messageId).toBe('om_card_1');

    // Past Lark's 14-day edit window: PATCH fails with MessageUpdateExpiredError.
    now = new Date('2026-07-16T00:05:00.000Z');
    expiredIds.add('om_card_1');
    revision = 2;
    expect(await cards.refresh('progress-rollover-001', { allowCreate: true })).toBe(true);

    expect(tx.reply).toHaveBeenCalledTimes(2);
    expect(dedupe.uuids[1]).not.toBe(dedupe.uuids[0]);
    expect(dedupe.uuids[1]).toMatch(/^[0-9a-f]{40}$/);
    const afterRollover = readSidecarFile(runDir);
    expect(afterRollover.delivery).toBe('active');
    expect(afterRollover.messageId).toBe('om_card_2');
    expect(afterRollover.rolloverCount).toBe(1);
    expect(afterRollover.deliveryUuid).toBe(dedupe.uuids[1]);
    expect(onError).not.toHaveBeenCalled();

    // Subsequent updates PATCH om_card_2 directly and never touch expired om_card_1 again.
    revision = 3;
    expect(await cards.refresh('progress-rollover-001', { allowCreate: true })).toBe(true);
    expect(patchedIds).toEqual(['om_card_1', 'om_card_1', 'om_card_2']);
    expect(tx.reply).toHaveBeenCalledTimes(2);
    expect(onError).not.toHaveBeenCalled();
  });

  it.each([
    ['LarkApiError 230031', () => new LarkApiError('Failed to update message: expired (code: 230031)', LARK_CODE_MESSAGE_UPDATE_EXPIRED)],
    ['plain code 230031', () => Object.assign(new Error('expired'), { code: LARK_CODE_MESSAGE_UPDATE_EXPIRED })],
    ['axios response.data.code 230031', () => ({ response: { data: { code: LARK_CODE_MESSAGE_UPDATE_EXPIRED } } })],
    ['message suffix (code: 230031)', () => new Error(`Failed to update message (code: ${LARK_CODE_MESSAGE_UPDATE_EXPIRED})`)],
  ])('rolls over via chat send when PATCH fails with %s', async (_label, makeErr) => {
    const runId = 'progress-chat-230031';
    const runDir = seedRun(runId, null);
    const dedupe = createDedupePoster();
    let expired = false;
    const tx: V3ProgressCardTransport = {
      reply: vi.fn(async () => 'om_unexpected'),
      send: vi.fn(async (_app, _chat, _card, uuid) => dedupe.post(uuid)),
      patch: vi.fn(async () => {
        if (expired) throw makeErr();
      }),
    };
    const onError = vi.fn();
    let rev = 0;
    const cards = new V3ProgressCardManager({
      baseDir,
      transport: tx,
      now: () => new Date('2026-07-20T00:00:00.000Z'),
      buildCard: () => JSON.stringify({ rev }),
      onError,
    });

    expect(await cards.refresh(runId, { allowCreate: true })).toBe(true);
    expect(readSidecarFile(runDir).messageId).toBe('om_card_1');

    expired = true;
    rev = 1;
    expect(await cards.refresh(runId, { allowCreate: true })).toBe(true);
    expect(tx.reply).not.toHaveBeenCalled();
    expect(tx.send).toHaveBeenCalledTimes(2);
    expect(dedupe.uuids[1]).not.toBe(dedupe.uuids[0]);
    expect(readSidecarFile(runDir).messageId).toBe('om_card_2');
    expect(readSidecarFile(runDir).rolloverCount).toBe(1);
    expect(onError).not.toHaveBeenCalled();
  });

  it('persists a pending rollover intent before posting so a failed rollover retries with the same UUID', async () => {
    const runId = 'progress-rollover-crash';
    const runDir = seedRun(runId);
    const dedupe = createDedupePoster();
    let failSecondReply = true;
    const patchedIds: string[] = [];

    const tx: V3ProgressCardTransport = {
      reply: vi.fn(async (_app, _root, _card, uuid) => {
        if (dedupe.uuids.length === 1 && failSecondReply) {
          failSecondReply = false;
          dedupe.uuids.push(uuid);
          const pending = readSidecarFile(runDir);
          expect(pending.delivery).toBe('pending');
          expect(pending.messageId).toBeUndefined();
          expect(pending.rolloverCount).toBe(1);
          expect(pending.deliveryUuid).toBe(uuid);
          throw new Error('transient network drop during rollover');
        }
        return dedupe.post(uuid);
      }),
      send: vi.fn(async () => 'om_unused'),
      patch: vi.fn(async (_app, messageId) => {
        patchedIds.push(messageId);
        if (messageId === 'om_card_1') throw makeUpdateExpiredError(messageId);
      }),
    };
    const onError = vi.fn();
    let rev = 0;
    const cards = new V3ProgressCardManager({
      baseDir,
      transport: tx,
      now: () => new Date('2026-07-16T00:05:00.000Z'),
      buildCard: () => JSON.stringify({ rev }),
      onError,
    });

    expect(await cards.refresh(runId, { allowCreate: true })).toBe(true);
    expect(readSidecarFile(runDir).messageId).toBe('om_card_1');

    // Rollover POST fails once after durable pending intent is saved.
    rev = 1;
    expect(await cards.refresh(runId, { allowCreate: true })).toBe(false);
    expect(onError).toHaveBeenCalledTimes(1);
    expect(patchedIds).toEqual(['om_card_1']);
    expect(readSidecarFile(runDir).delivery).toBe('pending');
    expect(readSidecarFile(runDir).rolloverCount).toBe(1);

    // Retry reuses the exact same rollover UUID, then reconciles the returned
    // card with the current body without re-PATCHing the expired original.
    expect(await cards.refresh(runId, { allowCreate: true })).toBe(true);
    expect(patchedIds).toEqual(['om_card_1', 'om_card_2']);
    expect(dedupe.uuids).toHaveLength(3);
    expect(dedupe.uuids[1]).not.toBe(dedupe.uuids[0]);
    expect(dedupe.uuids[2]).toBe(dedupe.uuids[1]);
    expect(readSidecarFile(runDir).delivery).toBe('active');
    expect(readSidecarFile(runDir).messageId).toBe('om_card_2');
    expect(readSidecarFile(runDir).rolloverCount).toBe(1);
  });

  it.each(['initial', 'rollover'])('reconciles a deduplicated %s pending retry before the terminal checkpoint', async (mode) => {
    const runId = `progress-reconcile-${mode}`;
    const runDir = seedRun(runId);
    const byUuid = new Map<string, string>();
    const contentByMessageId = new Map<string, string>();
    const postedUuids: string[] = [];
    const patchedIds: string[] = [];
    let loseNextCommittedResponse = false;
    const targetId = mode === 'rollover' ? 'om_card_2' : 'om_card_1';

    const post = (uuid: string, cardJson: string) => {
      postedUuids.push(uuid);
      const existing = byUuid.get(uuid);
      if (existing) return { id: existing, created: false };
      const id = `om_card_${byUuid.size + 1}`;
      byUuid.set(uuid, id);
      contentByMessageId.set(id, cardJson);
      return { id, created: true };
    };
    const tx: V3ProgressCardTransport = {
      reply: vi.fn(async (_app, _root, cardJson, uuid) => {
        const { id, created } = post(uuid, cardJson);
        if (created && loseNextCommittedResponse) {
          loseNextCommittedResponse = false;
          throw new Error('response lost after Lark committed the card');
        }
        return id;
      }),
      send: vi.fn(async () => 'om_unused'),
      patch: vi.fn(async (_app, messageId, cardJson) => {
        patchedIds.push(messageId);
        if (mode === 'rollover' && messageId === 'om_card_1') {
          throw makeUpdateExpiredError(messageId);
        }
        contentByMessageId.set(messageId, cardJson);
      }),
    };
    let revision = 0;
    const cards = new V3ProgressCardManager({
      baseDir,
      transport: tx,
      now: () => new Date('2026-07-16T00:05:00.000Z'),
      buildCard: view => JSON.stringify({ status: view.status, revision }),
    });

    if (mode === 'rollover') {
      expect(await cards.refresh(runId, { allowCreate: true })).toBe(true);
      revision = 1;
    }
    loseNextCommittedResponse = true;
    expect(await cards.refresh(runId, { allowCreate: true })).toBe(false);
    expect(readSidecarFile(runDir).delivery).toBe('pending');
    expect(JSON.parse(contentByMessageId.get(targetId)!).status).toBe('starting');

    // The retry body differs from the body committed by the lost response.
    // UUID dedupe returns the old card, so finalize itself must reconcile it
    // before returning true and suppressing the daemon's text fallback.
    appendEvent(join(runDir, 'journal.ndjson'), { type: 'runSucceeded' });
    expect(await cards.finalize(runId)).toBe(true);
    expect(JSON.parse(contentByMessageId.get(targetId)!).status).toBe('succeeded');
    const active = readSidecarFile(runDir);
    expect(active.delivery).toBe('active');
    expect(active.messageId).toBe(targetId);
    expect(active.rolloverCount).toBe(mode === 'rollover' ? 1 : undefined);
    expect(byUuid.size).toBe(mode === 'rollover' ? 2 : 1);
    expect(postedUuids.at(-1)).toBe(postedUuids.at(-2));
    expect(patchedIds.at(-1)).toBe(targetId);

    // The checkpoint now describes content actually present on the card.
    const patchCount = patchedIds.length;
    expect(await cards.refresh(runId, { allowCreate: true })).toBe(true);
    expect(patchedIds).toHaveLength(patchCount);
  });

  it('enforces maxExpiredRollovers and silences further retries once capped', async () => {
    const runId = 'progress-rollover-cap';
    const runDir = seedRun(runId);
    const dedupe = createDedupePoster();

    const tx: V3ProgressCardTransport = {
      reply: vi.fn(async (_app, _root, _card, uuid) => dedupe.post(uuid)),
      send: vi.fn(async () => 'om_unused'),
      patch: vi.fn(async (_app, messageId) => {
        throw makeUpdateExpiredError(messageId);
      }),
    };
    const onError = vi.fn();
    let rev = 0;
    const cards = new V3ProgressCardManager({
      baseDir,
      transport: tx,
      now: () => new Date('2026-07-16T00:05:00.000Z'),
      buildCard: () => JSON.stringify({ rev }),
      onError,
      maxExpiredRollovers: 2,
    });

    // Initial card -> om_card_1
    expect(await cards.refresh(runId, { allowCreate: true })).toBe(true);
    // Rollover 1 -> om_card_2
    rev = 1;
    expect(await cards.refresh(runId, { allowCreate: true })).toBe(true);
    expect(readSidecarFile(runDir).messageId).toBe('om_card_2');
    expect(readSidecarFile(runDir).rolloverCount).toBe(1);
    // Rollover 2 -> om_card_3
    rev = 2;
    expect(await cards.refresh(runId, { allowCreate: true })).toBe(true);
    expect(readSidecarFile(runDir).messageId).toBe('om_card_3');
    expect(readSidecarFile(runDir).rolloverCount).toBe(2);
    expect(new Set(dedupe.uuids).size).toBe(3);
    expect(onError).not.toHaveBeenCalled();

    // 3rd expiry exceeds cap: marks uncertain, reports once, posts no 4th card.
    rev = 3;
    expect(await cards.refresh(runId, { allowCreate: true })).toBe(false);
    expect(tx.reply).toHaveBeenCalledTimes(3);
    expect(tx.patch).toHaveBeenCalledTimes(3);
    expect(onError).toHaveBeenCalledTimes(1);
    expect(readSidecarFile(runDir).delivery).toBe('uncertain');

    // Later refreshes stay silent (no log spam, no PATCH, no POST).
    rev = 4;
    expect(await cards.refresh(runId, { allowCreate: true })).toBe(false);
    expect(await cards.refresh(runId, { allowCreate: true })).toBe(false);
    expect(tx.reply).toHaveBeenCalledTimes(3);
    expect(tx.patch).toHaveBeenCalledTimes(3);
    expect(onError).toHaveBeenCalledTimes(1);
  });

  it('preserves withdrawn and transient PATCH error semantics without rolling over', async () => {
    const withdrawnRunId = 'progress-patch-withdrawn';
    const withdrawnDir = seedRun(withdrawnRunId);
    const withdrawnTx: V3ProgressCardTransport = {
      reply: vi.fn(async () => 'om_w1'),
      send: vi.fn(async () => 'om_unused'),
      patch: vi.fn(async () => { throw makeWithdrawnError('om_w1'); }),
    };
    const withdrawnErrors = vi.fn();
    let revW = 0;
    const withdrawnManager = new V3ProgressCardManager({
      baseDir,
      transport: withdrawnTx,
      now: () => new Date('2026-07-16T00:05:00.000Z'),
      buildCard: () => JSON.stringify({ revW }),
      onError: withdrawnErrors,
    });
    expect(await withdrawnManager.refresh(withdrawnRunId, { allowCreate: true })).toBe(true);
    revW = 1;
    expect(await withdrawnManager.refresh(withdrawnRunId, { allowCreate: true })).toBe(false);
    expect(readSidecarFile(withdrawnDir).delivery).toBe('withdrawn');
    expect(withdrawnTx.reply).toHaveBeenCalledTimes(1);
    expect(withdrawnErrors).not.toHaveBeenCalled();
    // Subsequent refreshes stay quiet and do not recreate withdrawn cards.
    revW = 2;
    expect(await withdrawnManager.refresh(withdrawnRunId, { allowCreate: true })).toBe(false);
    expect(withdrawnTx.reply).toHaveBeenCalledTimes(1);
    expect(withdrawnTx.patch).toHaveBeenCalledTimes(1);

    const transientRunId = 'progress-patch-transient';
    const transientDir = seedRun(transientRunId);
    let failOnce = true;
    const transientTx: V3ProgressCardTransport = {
      reply: vi.fn(async () => 'om_t1'),
      send: vi.fn(async () => 'om_unused'),
      patch: vi.fn(async () => {
        if (failOnce) {
          failOnce = false;
          throw new Error('rate limited 429');
        }
      }),
    };
    const transientErrors = vi.fn();
    let revT = 0;
    const transientManager = new V3ProgressCardManager({
      baseDir,
      transport: transientTx,
      now: () => new Date('2026-07-16T00:05:00.000Z'),
      buildCard: () => JSON.stringify({ revT }),
      onError: transientErrors,
    });
    expect(await transientManager.refresh(transientRunId, { allowCreate: true })).toBe(true);
    revT = 1;
    expect(await transientManager.refresh(transientRunId, { allowCreate: true })).toBe(false);
    expect(transientErrors).toHaveBeenCalledTimes(1);
    expect(transientTx.reply).toHaveBeenCalledTimes(1);
    expect(readSidecarFile(transientDir).delivery).toBe('active');
    expect(readSidecarFile(transientDir).messageId).toBe('om_t1');
    // Recovery PATCHes the original card without rollover.
    expect(await transientManager.refresh(transientRunId, { allowCreate: true })).toBe(true);
    expect(transientTx.reply).toHaveBeenCalledTimes(1);
    expect(transientTx.patch).toHaveBeenCalledTimes(2);
    expect(transientTx.patch).toHaveBeenLastCalledWith('cli_test', 'om_t1', expect.any(String));
  });

  it('rejects a tampered rolloverCount in sidecar without sending another card', async () => {
    const runId = 'progress-rollover-tampered';
    const runDir = seedRun(runId);
    const tx: V3ProgressCardTransport = {
      reply: vi.fn(async () => 'om_orig'),
      send: vi.fn(async () => 'om_unused'),
      patch: vi.fn(async () => {}),
    };
    const onError = vi.fn();
    const cards = new V3ProgressCardManager({
      baseDir,
      transport: tx,
      now: () => new Date('2026-07-16T00:05:00.000Z'),
      buildCard: (view) => JSON.stringify({ status: view.status }),
      onError,
    });
    expect(await cards.refresh(runId, { allowCreate: true })).toBe(true);

    // Tamper rolloverCount without matching deliveryUuid -> binding mismatch.
    const sidecar = readSidecarFile(runDir);
    writeJson(join(runDir, V3_PROGRESS_SIDECAR), { ...sidecar, rolloverCount: 2 });
    expect(await cards.refresh(runId, { allowCreate: true })).toBe(false);
    expect(tx.reply).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledTimes(1);

    // Tamper rolloverCount to negative -> schema validation fails closed.
    writeJson(join(runDir, V3_PROGRESS_SIDECAR), { ...sidecar, rolloverCount: -1 });
    expect(await cards.refresh(runId, { allowCreate: true })).toBe(false);
    expect(tx.reply).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledTimes(2);
  });
});
