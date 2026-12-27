import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  TurnReplyCardStore,
  type TurnReplyCardKey,
  type TurnReplyCardRecord,
  type TurnReplyCardTransport,
} from '../src/services/turn-reply-card.js';
import {
  getPersistedCardSenderPluginId,
  selectUnifiedTransportProvenanceOwner,
} from '../src/core/plugins/card-action-provenance.js';
import { TURN_REPLY_CARD_MAX_BYTES, turnReplyCardRequestBytes } from '../src/im/lark/turn-reply-card-size.js';
import type { PendingAsk } from '../src/core/ask-types.js';

function makeImageCard(text: string): string {
  return JSON.stringify({
    schema: '2.0',
    body: {
      elements: [
        { tag: 'markdown', content: text },
        { tag: 'img', img_key: 'img_bad_key', alt: { tag: 'plain_text', content: 'diagram' } },
      ],
    },
  });
}

function makeInvalidImageKeyError(): Error {
  const err = new Error('Request failed with status code 400') as Error & {
    response?: { status: number; data: { code: number; msg: string } };
  };
  err.response = {
    status: 400,
    data: { code: 230099, msg: 'ErrCode: 200570 card contains invalid image keys' },
  };
  return err;
}

describe('TurnReplyCardStore provenance, recovery, settleProcess, and filesystem hardening', () => {
  let dir: string;
  let store: TurnReplyCardStore;
  const key: TurnReplyCardKey = {
    larkAppId: 'cli_hardening',
    sessionId: 'sess_hardening',
    turnId: 'om_turn_hardening',
  };
  const baseInput = { mode: 'unified' as const, chatId: 'oc_chat_1', rootId: 'om_root_1' };

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'botmux-reply-card-hardening-'));
    store = new TurnReplyCardStore(dir);
    store.prepareSync(key, baseInput);
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  const recordPath = (k: TurnReplyCardKey = key) => join(store.directory, `${store.id(k)}.json`);

  const writeRawRecord = (record: TurnReplyCardRecord, k: TurnReplyCardKey = key) => {
    writeFileSync(recordPath(k), JSON.stringify(record));
  };

  const makeTransport = (overrides: Partial<TurnReplyCardTransport> = {}): TurnReplyCardTransport => ({
    render: record => JSON.stringify({
      phase: record.phase,
      finalCard: record.finalCard ?? null,
      externalFinal: record.externalFinal ?? false,
      progress: record.progress,
      processStripped: record.processStripped ?? false,
      recap: record.recap?.markdown ?? null,
      nextStep: record.nextStep?.text ?? null,
      asks: (record.asks ?? []).map(a => ({ id: a.ask.askId, kind: a.result?.kind ?? 'pending' })),
    }),
    beforeEffect: vi.fn(async () => undefined),
    isWithdrawn: error => error instanceof Error && error.message === 'withdrawn',
    send: vi.fn(async () => 'om_card_1'),
    patch: vi.fn(async () => undefined),
    ...overrides,
  });

  describe('plugin ownership state machine', () => {
    it('prevents a non-authoritative bridge final from hijacking an undelivered explicit final owner', async () => {
      const patches: string[] = [];
      const io = makeTransport({
        patch: vi.fn(async (_id, content) => { patches.push(content); }),
      });
      await store.update(key, { kind: 'start' }, io);

      // Authoritative explicit final from plugin-a fails on PATCH (undelivered).
      const failPatch = vi.fn(async () => { throw new Error('temporary patch error'); });
      await expect(store.update(
        key,
        { kind: 'final', text: 'authoritative answer', card: 'card-A', source: 'explicit', senderPluginId: 'plugin-a' },
        { ...io, patch: failPatch },
      )).rejects.toThrow('temporary patch error');
      expect(store.read(key)).toMatchObject({
        finalSource: 'explicit',
        finalCard: 'card-A',
        senderPluginId: 'plugin-a',
      });
      expect(store.read(key)?.finalDelivered).toBeUndefined();

      // Non-authoritative bridge final carrying plugin-b succeeds on PATCH:
      // it must publish the existing authoritative card-A and keep plugin-a as owner.
      const res = await store.update(
        key,
        { kind: 'final', text: 'bridge fallback', card: 'card-B', source: 'bridge', senderPluginId: 'plugin-b' },
        io,
      );
      expect(patches.at(-1)).toContain('card-A');
      expect(patches.at(-1)).not.toContain('card-B');
      expect(res.record.finalCard).toBe('card-A');
      expect(res.record.senderPluginId).toBe('plugin-a');
      expect(res.delivery?.senderPluginId).toBe('plugin-a');
      expect(selectUnifiedTransportProvenanceOwner(res, 'plugin-b')).toBe('plugin-a');
    });

    it('preserves authoritative explicit owner in pendingPatch when a non-authoritative bridge final PATCH fails and is later recovered', async () => {
      const io = makeTransport();
      await store.update(key, { kind: 'start' }, io);

      await expect(store.update(
        key,
        { kind: 'final', text: 'authoritative answer', card: 'card-A', source: 'explicit', senderPluginId: 'plugin-a' },
        { ...io, patch: vi.fn(async () => { throw new Error('explicit patch failed'); }) },
      )).rejects.toThrow('explicit patch failed');

      // Bridge final (even carrying a different or empty owner) fails on PATCH too.
      await expect(store.update(
        key,
        { kind: 'final', text: 'bridge fallback', card: 'card-B', source: 'bridge', senderPluginId: 'plugin-b' },
        { ...io, patch: vi.fn(async () => { throw new Error('bridge patch failed'); }) },
      )).rejects.toThrow('bridge patch failed');

      const stuck = store.read(key)!;
      expect(stuck.pendingPatch?.senderPluginId).toBe('plugin-a');

      // Recovery replay of pendingPatch must keep plugin-a.
      stuck.phase = 'completed';
      writeRawRecord(stuck);
      const recovered = await new TurnReplyCardStore(dir).update(key, { kind: 'recover' }, io);
      expect(recovered.record.senderPluginId).toBe('plugin-a');
      expect(recovered.delivery?.senderPluginId).toBe('plugin-a');
      expect(selectUnifiedTransportProvenanceOwner(recovered, 'plugin-b')).toBe('plugin-a');
    });

    it('clears prior plugin ownership and fails closed when an ownerless authoritative final replaces a replayed pendingCreate', async () => {
      // Phase 1: plugin-a create response lost -> pendingCreate owned by plugin-a.
      await expect(store.update(
        key,
        { kind: 'final', text: 'answer', card: 'card-A', source: 'explicit', senderPluginId: 'plugin-a' },
        makeTransport({
          render: () => '{"marker":"card-A"}',
          send: vi.fn(async () => { throw new Error('create response lost'); }),
        }),
      )).rejects.toThrow('create response lost');
      expect(store.read(key)?.pendingCreate?.senderPluginId).toBe('plugin-a');
      expect(store.read(key)?.senderPluginId).toBe('plugin-a');

      // Phase 2: an ownerless (plain) authoritative final replays create (om_card_a)
      // and PATCHes a genuinely different plain card. Must NOT inherit plugin-a.
      const patch = vi.fn(async () => undefined);
      const result = await new TurnReplyCardStore(dir).update(
        key,
        { kind: 'final', text: 'answer', card: 'card-plain', source: 'explicit' },
        makeTransport({
          render: () => '{"marker":"card-plain"}',
          send: vi.fn(async () => 'om_card_a'),
          patch,
        }),
      );
      expect(patch).toHaveBeenCalledOnce();
      expect(result.delivery?.action).toBe('patched');
      expect(result.record.senderPluginId).toBeUndefined();
      expect(result.delivery?.senderPluginId).toBeUndefined();
      expect(result.delivery?.legacyReplayWithoutOwner).toBe(true);
      expect(getPersistedCardSenderPluginId(result)).toBeUndefined();
      expect(selectUnifiedTransportProvenanceOwner(result, 'plugin-a')).toBeUndefined();
    });

    it('keeps a legacy ownerless pendingCreate fail-closed even if the record had a stale senderPluginId', async () => {
      const legacyBody = '{"marker":"legacy-create"}';
      const disk = store.read(key)!;
      disk.senderPluginId = 'stale-plugin';
      disk.pendingCreate = { content: legacyBody, atMs: Date.now() };
      writeRawRecord(disk);

      const patch = vi.fn(async () => undefined);
      const result = await new TurnReplyCardStore(dir).update(
        key,
        { kind: 'final', text: 'legacy answer', card: 'legacy-card', source: 'explicit', senderPluginId: 'plugin-b' },
        makeTransport({
          render: () => legacyBody,
          send: vi.fn(async () => 'om_legacy_card'),
          patch,
        }),
      );
      expect(patch).not.toHaveBeenCalled();
      expect(result.delivery?.action).toBe('create-replayed');
      expect(result.delivery?.senderPluginId).toBeUndefined();
      expect(result.delivery?.legacyReplayWithoutOwner).toBe(true);
      expect(result.record.senderPluginId).toBeUndefined();
      expect(selectUnifiedTransportProvenanceOwner(result, 'plugin-b')).toBeUndefined();
    });

    it('preserves existing plugin ownership across a failed non-final PATCH and retryPendingPatchLocked recovery', async () => {
      const io = makeTransport();
      await store.update(
        key,
        { kind: 'final', text: 'final answer', card: 'card-A', source: 'explicit', senderPluginId: 'plugin-a' },
        io,
      );
      expect(store.read(key)?.senderPluginId).toBe('plugin-a');

      // Terminal PATCH changes rendered card content (phase queued -> completed) and fails.
      await expect(store.update(
        key,
        { kind: 'terminal', phase: 'completed', durationMs: 250 },
        { ...io, patch: vi.fn(async () => { throw new Error('terminal patch failed'); }) },
      )).rejects.toThrow('terminal patch failed');

      const pending = store.read(key)!;
      expect(pending.pendingPatch).toBeDefined();
      expect(pending.pendingPatch?.senderPluginId).toBe('plugin-a');
      expect(pending.lastCard).not.toBe(pending.pendingPatch?.content);

      // Recovery hits retryPendingPatchLocked (terminal + pendingPatch): owner must survive.
      const recovered = await new TurnReplyCardStore(dir).update(key, { kind: 'recover' }, io);
      expect(recovered.delivery?.action).toBe('patched');
      expect(recovered.delivery?.senderPluginId).toBe('plugin-a');
      expect(recovered.delivery?.legacyReplayWithoutOwner).toBeUndefined();
      expect(recovered.record.senderPluginId).toBe('plugin-a');
      expect(selectUnifiedTransportProvenanceOwner(recovered, 'plugin-b')).toBe('plugin-a');
    });
  });

  describe('recover active-card settlement, cleanTerminal reachability, and hidden finalText overflow guard', () => {
    it('settles an active working card with ledger-proven external finalDelivery and invalidates orphan asks', async () => {
      const io = makeTransport();
      await store.update(key, { kind: 'start' }, io);
      await store.update(key, { kind: 'stage', stage: 'tool_running' }, io);
      const ask: PendingAsk = {
        askId: 'ask_orphan_1',
        nonce: 'nonce_1',
        larkAppId: key.larkAppId,
        sessionId: key.sessionId,
        chatId: baseInput.chatId,
        rootMessageId: baseInput.rootId,
        originKind: 'host_explicit',
        requestId: 'req_1',
        createdAtMs: Date.now(),
        expiresAtMs: Date.now() + 60_000,
        questions: [{ prompt: 'Continue?', multiSelect: false, options: [{ key: 'y', label: 'Yes' }] }],
        settled: false,
      };
      await store.update(key, { kind: 'ask', entry: { ask } }, io);
      expect(store.read(key)).toMatchObject({ phase: 'working', stage: 'tool_running' });

      const recovered = await new TurnReplyCardStore(dir).update(
        key,
        { kind: 'recover', finalDelivery: 'external', orphanAskIds: ['ask_orphan_1'] },
        io,
      );
      expect(recovered.delivered).toBe(true);
      expect(recovered.record.phase).toBe('completed');
      expect(recovered.record.externalFinal).toBe(true);
      expect(recovered.record.stage).toBeUndefined();
      expect(recovered.record.disconnected).toBeUndefined();
      expect(typeof recovered.record.completedAtMs).toBe('number');
      expect(recovered.record.asks?.[0]?.result).toMatchObject({ kind: 'invalidated' });
      expect(recovered.record.asks?.[0]?.runtimeInvalidated).toBe(true);
    });

    it('settles an active stopping card to cancelled and a waiting card with card finalDelivery to completed', async () => {
      const io = makeTransport();
      await store.update(key, { kind: 'start' }, io);
      await store.update(key, { kind: 'phase', phase: 'stopping' }, io);

      const cancelled = await new TurnReplyCardStore(dir).update(
        key,
        { kind: 'recover', finalDelivery: 'external' },
        io,
      );
      expect(cancelled.delivered).toBe(true);
      expect(cancelled.record.phase).toBe('cancelled');
      expect(cancelled.record.externalFinal).toBe(true);
      expect(cancelled.record.stage).toBeUndefined();
      expect(typeof cancelled.record.completedAtMs).toBe('number');

      const key2: TurnReplyCardKey = { ...key, turnId: 'om_turn_waiting_card' };
      store.prepareSync(key2, baseInput);
      await store.update(key2, { kind: 'start' }, io);
      await store.update(key2, { kind: 'phase', phase: 'waiting' }, io);
      await expect(store.update(
        key2,
        { kind: 'final', text: 'card answer', card: 'card-final', source: 'explicit' },
        { ...io, patch: vi.fn(async () => { throw new Error('ack lost'); }) },
      )).rejects.toThrow('ack lost');
      expect(store.read(key2)?.phase).toBe('waiting');
      expect(store.read(key2)?.finalDelivered).toBeUndefined();

      const completed = await new TurnReplyCardStore(dir).update(
        key2,
        { kind: 'recover', finalDelivery: 'card' },
        io,
      );
      expect(completed.delivered).toBe(true);
      expect(completed.record.phase).toBe('completed');
      expect(completed.record.finalDelivered).toBe(true);
      expect(completed.record.finalPatchMayHaveCommitted).toBeUndefined();
      expect(typeof completed.record.completedAtMs).toBe('number');
    });

    it('does not early-return on a cleanTerminal card when finalDelivery still needs reconciliation', async () => {
      const io = makeTransport();
      await store.update(key, { kind: 'start' }, io);
      await store.update(key, { kind: 'terminal', phase: 'completed', durationMs: 100 }, io);
      expect(store.read(key)).toMatchObject({ phase: 'completed' });
      expect(store.read(key)?.pendingPatch).toBeUndefined();
      expect(store.read(key)?.publishPending).toBeUndefined();
      expect(store.read(key)?.externalFinal).toBeUndefined();

      vi.mocked(io.patch).mockClear();
      const first = await new TurnReplyCardStore(dir).update(
        key,
        { kind: 'recover', finalDelivery: 'external' },
        io,
      );
      expect(first.delivered).toBe(true);
      expect(first.record.externalFinal).toBe(true);
      expect(io.patch).toHaveBeenCalledOnce();

      // Re-running once already reconciled early-returns without redundant PATCH.
      vi.mocked(io.patch).mockClear();
      const second = await new TurnReplyCardStore(dir).update(
        key,
        { kind: 'recover', finalDelivery: 'external' },
        io,
      );
      expect(second.delivered).toBe(false);
      expect(io.patch).not.toHaveBeenCalled();

      // Clean terminal with finalCard but finalDelivered=false + finalDelivery='card'.
      const keyCard: TurnReplyCardKey = { ...key, turnId: 'om_turn_clean_terminal_card' };
      store.prepareSync(keyCard, baseInput);
      await store.update(keyCard, { kind: 'start' }, io);
      await store.update(keyCard, { kind: 'terminal', phase: 'completed', durationMs: 100 }, io);
      const disk = store.read(keyCard)!;
      disk.finalCard = 'card-already-posted';
      disk.finalText = 'card text';
      disk.finalDelivered = false;
      disk.finalPatchMayHaveCommitted = true;
      writeRawRecord(disk, keyCard);

      vi.mocked(io.patch).mockClear();
      const third = await new TurnReplyCardStore(dir).update(
        keyCard,
        { kind: 'recover', finalDelivery: 'card' },
        io,
      );
      expect(third.delivered).toBe(true);
      expect(third.record.finalDelivered).toBe(true);
      expect(third.record.finalPatchMayHaveCommitted).toBeUndefined();
      expect(io.patch).toHaveBeenCalledOnce();
    });

    it('restricts overflow upload to progress text and never leaks hidden undelivered finalText during recover', async () => {
      const io = makeTransport();
      await store.update(key, { kind: 'start' }, io);
      await store.update(key, { kind: 'progress', text: 'PUBLIC_PROGRESS_STEP' }, io);

      // Final PATCH fails -> finalText/finalCard persisted, but finalDelivered is NOT true.
      await expect(store.update(
        key,
        { kind: 'final', text: 'SECRET_UNDELIVERED_FINAL_ANSWER', card: 'secret-card', source: 'explicit' },
        { ...io, patch: vi.fn(async () => { throw new Error('final patch failed'); }) },
      )).rejects.toThrow('final patch failed');
      expect(store.read(key)?.phase).toBe('working');
      expect(store.read(key)?.finalDelivered).toBeUndefined();

      const uploadedTexts: string[] = [];
      const hugePadding = 'x'.repeat(TURN_REPLY_CARD_MAX_BYTES + 2048);
      const recoverIo = makeTransport({
        render: record => record.overflowMessageId
          ? JSON.stringify({ summary: 'compact', overflow: record.overflowMessageId, finalCard: record.finalCard ?? null })
          : JSON.stringify({ huge: hugePadding, finalCard: record.finalCard ?? null }),
        sendOverflow: vi.fn(async text => {
          uploadedTexts.push(text);
          return 'om_overflow_file';
        }),
      });

      const recovered = await new TurnReplyCardStore(dir).update(key, { kind: 'recover' }, recoverIo);
      expect(recovered.delivered).toBe(true);
      expect(uploadedTexts).toEqual(['PUBLIC_PROGRESS_STEP']);
      expect(uploadedTexts[0]).not.toContain('SECRET_UNDELIVERED_FINAL_ANSWER');
      expect(recovered.card).not.toContain('secret-card');
    });
  });

  describe('settleProcess rendering, image fallback, forceRepublish, and finalDelivered accounting', () => {
    const baseSettleIo = (overrides: Partial<{
      beforeEffect: () => void | Promise<void>;
      render: (record: TurnReplyCardRecord) => string;
      patch: (messageId: string, content: string) => Promise<void>;
      recall: (messageId: string) => Promise<boolean>;
      isWithdrawn: (error: unknown) => boolean;
    }> = {}) => ({
      beforeEffect: vi.fn(async () => undefined),
      render: (record: TurnReplyCardRecord) => JSON.stringify({
        schema: '2.0',
        body: {
          elements: [
            { tag: 'markdown', content: record.finalCard ?? record.progress.join('\n') },
            ...(record.recap ? [{ tag: 'markdown', content: record.recap.markdown }] : []),
            ...(record.nextStep ? [{ tag: 'markdown', content: record.nextStep.text }] : []),
          ],
        },
      }),
      patch: vi.fn(async () => undefined),
      recall: vi.fn(async () => true),
      isWithdrawn: (error: unknown) => error instanceof Error && error.message === 'withdrawn',
      ...overrides,
    });

    it('applies image fallback and trims oversized recap/nextStep chrome during strip', async () => {
      const io = makeTransport();
      await store.update(key, { kind: 'start' }, io);
      await store.update(key, { kind: 'final', text: 'ok', card: makeImageCard('ok'), source: 'explicit' }, io);
      await store.update(key, { kind: 'terminal', phase: 'completed', durationMs: 50 }, io);

      const disk = store.read(key)!;
      disk.omitImages = true;
      disk.recap = { markdown: 'R'.repeat(TURN_REPLY_CARD_MAX_BYTES) };
      disk.nextStep = { text: 'N'.repeat(TURN_REPLY_CARD_MAX_BYTES), label: 'next', payload: 'p', sig: 's' };
      writeRawRecord(disk);

      const patched: string[] = [];
      const result = await store.settleProcess(key, 'strip', baseSettleIo({
        render: record => JSON.stringify({
          schema: '2.0',
          body: {
            elements: [
              ...(JSON.parse(record.finalCard!).body.elements),
              ...(record.recap ? [{ tag: 'markdown', content: record.recap.markdown }] : []),
              ...(record.nextStep ? [{ tag: 'markdown', content: record.nextStep.text }] : []),
            ],
          },
        }),
        patch: vi.fn(async (_id, body) => { patched.push(body); }),
      }));

      expect(result).toBe('strip');
      expect(patched).toHaveLength(1);
      expect(turnReplyCardRequestBytes(patched[0]!, baseInput.chatId)).toBeLessThanOrEqual(TURN_REPLY_CARD_MAX_BYTES);
      expect(patched[0]).not.toContain('"tag":"img"');
      expect(patched[0]).toContain('[Image omitted]');
    });

    it('re-PATCHes an identical card during strip when forceRepublish is set', async () => {
      const fixedCard = JSON.stringify({ schema: '2.0', body: { elements: [{ tag: 'markdown', content: 'same' }] } });
      const io = makeTransport({ render: () => fixedCard });
      await store.update(key, { kind: 'start' }, io);
      await store.update(key, { kind: 'final', text: 'same', card: fixedCard, source: 'explicit' }, io);
      await store.update(key, { kind: 'terminal', phase: 'completed' }, io);

      const disk = store.read(key)!;
      disk.forceRepublish = true;
      writeRawRecord(disk);

      const patch = vi.fn(async () => undefined);
      const action = await store.settleProcess(key, 'strip', baseSettleIo({
        render: () => fixedCard,
        patch,
      }));
      expect(action).toBe('strip');
      expect(patch).toHaveBeenCalledOnce();
      expect(store.read(key)?.forceRepublish).toBeUndefined();
      expect(store.read(key)?.processSettled).toBe('stripped');
    });

    it('persists pendingPatch before patching an undelivered final, retries via image fallback, and marks finalDelivered on strip', async () => {
      const io = makeTransport();
      await store.update(key, { kind: 'start' }, io);
      await store.update(key, { kind: 'terminal', phase: 'completed' }, io);

      const imageCard = makeImageCard('final with image');
      const disk = store.read(key)!;
      disk.finalCard = imageCard;
      disk.finalText = 'final with image';
      disk.finalDelivered = false;
      disk.finalPatchMayHaveCommitted = true;
      disk.senderPluginId = 'plugin-a';
      writeRawRecord(disk);

      // Failure path: pendingPatch must be persisted before io.patch throws, while processSettled stays unset.
      await expect(store.settleProcess(key, 'strip', baseSettleIo({
        render: record => record.finalCard!,
        patch: vi.fn(async () => { throw new Error('network down'); }),
      }))).rejects.toThrow('network down');

      const afterFailure = store.read(key)!;
      expect(afterFailure.pendingPatch).toMatchObject({ final: true, senderPluginId: 'plugin-a' });
      expect(afterFailure.processSettled).toBeUndefined();
      expect(afterFailure.processStripped).toBeUndefined();
      expect(afterFailure.finalDelivered).toBe(false);

      // Reset to clean pre-uncertain state to exercise invalid-image-key fallback + finalDelivered accounting.
      const disk2 = store.read(key)!;
      delete disk2.pendingPatch;
      delete disk2.finalPatchMayHaveCommitted;
      disk2.finalDelivered = false;
      disk2.lastCard = '{"old":"card"}';
      writeRawRecord(disk2);

      const attempts: string[] = [];
      const patch = vi.fn(async (_id: string, body: string) => {
        attempts.push(body);
        if (attempts.length === 1) throw makeInvalidImageKeyError();
      });

      const settled = await store.settleProcess(key, 'strip', baseSettleIo({
        render: record => record.finalCard!,
        patch,
      }));
      expect(settled).toBe('strip');
      expect(attempts).toHaveLength(2);
      expect(attempts[0]).toContain('"tag":"img"');
      expect(attempts[1]).not.toContain('"tag":"img"');
      expect(attempts[1]).toContain('[Image omitted]');
      const finalRecord = store.read(key)!;
      expect(finalRecord.omitImages).toBe(true);
      expect(finalRecord.finalDelivered).toBe(true);
      expect(finalRecord.finalPatchMayHaveCommitted).toBeUndefined();
      expect(finalRecord.pendingPatch).toBeUndefined();
      expect(finalRecord.processSettled).toBe('stripped');
      expect(finalRecord.processStripped).toBe(true);
    });

    it('never marks finalDelivered when recall withdraws a card that still had a stale final pendingPatch', async () => {
      const io = makeTransport();
      await store.update(key, { kind: 'start' }, io);
      await store.update(key, { kind: 'terminal', phase: 'completed', silent: true }, io);

      const disk = store.read(key)!;
      disk.pendingPatch = { content: '{"stale":true}', final: true };
      disk.finalPatchMayHaveCommitted = true;
      writeRawRecord(disk);

      const recall = vi.fn(async () => true);
      const action = await store.settleProcess(key, 'recall', baseSettleIo({ recall }));
      expect(action).toBe('recall');
      expect(recall).toHaveBeenCalledOnce();
      const after = store.read(key)!;
      expect(after.withdrawn).toBe(true);
      expect(after.processSettled).toBe('recalled');
      expect(after.finalDelivered).toBeUndefined();
      expect(after.pendingPatch).toBeUndefined();
    });
  });

  describe('filesystem dangling-symlink, malformed JSON, findByMessageId, and activity deduplication', () => {
    it('rejects a dangling symlink record file instead of returning undefined', () => {
      const symlinkKey: TurnReplyCardKey = { ...key, turnId: 'om_turn_dangling_file' };
      const targetPath = recordPath(symlinkKey);
      symlinkSync(join(dir, 'does-not-exist-target.json'), targetPath);

      expect(() => store.read(symlinkKey)).toThrow('Unsafe reply-card record');
    });

    it('rejects a dangling symlink store directory in both read() and findByMessageId()', () => {
      const linkRoot = mkdtempSync(join(tmpdir(), 'botmux-dangling-dir-'));
      try {
        const linkedStore = new TurnReplyCardStore(linkRoot);
        symlinkSync(join(linkRoot, 'missing-target-dir'), linkedStore.directory);
        expect(() => linkedStore.read(key)).toThrow('Unsafe reply-card record');
        expect(() => linkedStore.findByMessageId(key.larkAppId, 'om_any')).toThrow('Unsafe reply-card directory');
      } finally {
        rmSync(linkRoot, { recursive: true, force: true });
      }
    });

    it.each(['null', '42', '"string"', 'true', '[]'])('throws Invalid reply-card record instead of TypeError when JSON parses to %s', raw => {
      writeFileSync(recordPath(), raw);
      let caught: unknown;
      try {
        store.read(key);
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(Error);
      expect((caught as Error).name).not.toBe('TypeError');
      expect((caught as Error).message).toBe('Invalid reply-card record');
    });

    it('skips malformed null JSON records and finds the matching record in findByMessageId without stripping breakage', async () => {
      const io = makeTransport();
      await store.update(key, { kind: 'start' }, io);
      const valid = store.read(key)!;
      const askWithOwner: PendingAsk = {
        askId: 'ask_owner_strip',
        nonce: 'n_strip',
        larkAppId: key.larkAppId,
        sessionId: key.sessionId,
        chatId: baseInput.chatId,
        rootMessageId: baseInput.rootId,
        originKind: 'host_explicit',
        requestId: 'req_strip',
        createdAtMs: Date.now(),
        expiresAtMs: Date.now() + 60_000,
        questions: [],
        settled: false,
        ownerAnswererOpenId: 'ou_secret_owner',
      };
      valid.asks = [{ ask: askWithOwner }];
      writeRawRecord(valid);

      // Write an unrelated null JSON record with a valid 32-hex filename.
      writeFileSync(join(store.directory, '00000000000000000000000000000000.json'), 'null');

      // Spy on read() to verify findByMessageId parses directly without re-reading through store.read().
      const readSpy = vi.spyOn(store, 'read');
      const found = store.findByMessageId(key.larkAppId, valid.messageId!);
      expect(found?.turnId).toBe(key.turnId);
      expect(found?.asks?.[0]?.ask).not.toHaveProperty('ownerAnswererOpenId');
      expect(readSpy).not.toHaveBeenCalled();
    });

    it('deduplicates repeated kind:id items within the same incoming batch in both absorbPendingTools and update(tools)', async () => {
      const io = makeTransport();
      await store.update(key, { kind: 'start' }, io);

      await store.update(key, {
        kind: 'tools',
        tools: [{ id: 't_dup', name: 'Bash', subject: 'echo 1' }],
        activity: [
          { kind: 'thinking', id: 'th_dup', text: 'first thought' },
          { kind: 'thinking', id: 'th_dup', text: 'first thought' },
          { kind: 'tool', id: 't_dup' },
          { kind: 'tool', id: 't_dup' },
        ],
      }, io);

      const afterUpdate = store.read(key)!;
      expect(afterUpdate.activity?.filter(a => a.kind === 'tool' && a.id === 't_dup')).toHaveLength(1);
      expect(afterUpdate.activity?.filter(a => a.kind === 'thinking' && a.id === 'th_dup')).toHaveLength(1);

      const absorbed = await store.absorbPendingTools(key, {
        tools: [
          { id: 't_dup', name: 'Bash', subject: 'echo 1' },
          { id: 't_abs', name: 'Read', subject: 'file.ts' },
        ],
        activity: [
          { kind: 'thinking', id: 'th_abs', text: 'absorbed thought' },
          { kind: 'thinking', id: 'th_abs', text: 'absorbed thought' },
          { kind: 'tool', id: 't_abs' },
          { kind: 'tool', id: 't_abs' },
        ],
      });
      expect(absorbed).toBe(true);
      const afterAbsorb = store.read(key)!;
      expect(afterAbsorb.activity?.filter(a => a.kind === 'tool' && a.id === 't_abs')).toHaveLength(1);
      expect(afterAbsorb.activity?.filter(a => a.kind === 'thinking' && a.id === 'th_abs')).toHaveLength(1);
    });
  });
});
