import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { TurnSendLedger, turnSendLedgerSessionDir } from '../src/services/turn-send-ledger.js';
import { buildTurnRequestIdentity, buildLegacyTurnRequestIdentity } from '../src/core/turn-request-identity.js';
import {
  scheduleResultTargetSerializationTurnId,
  scheduleResultTargetTurnId,
} from '../src/core/schedule-result-ledger-key.js';

const key = {
  larkAppId: 'cli_test',
  sessionId: 'session_test',
  turnId: 'turn_test',
  dispatchAttempt: 1,
};

describe('TurnSendLedger', () => {
  it('preserves the opt-in of the original bot and turn once admitted', () => {
    const root = mkdtempSync(join(tmpdir(), 'im-reply-admission-'));
    try {
      const ledger = new TurnSendLedger(root);
      expect(ledger.requiresOriginalImReply(key)).toBe(false);
      ledger.enableHandoffFence(key);
      expect(ledger.requiresOriginalImReply(key)).toBe(false);
      ledger.enableHandoffFence(key, true);
      ledger.enableHandoffFence({ ...key, dispatchAttempt: 2 });
      const reopened = new TurnSendLedger(root);
      expect(reopened.requiresOriginalImReply({ ...key, dispatchAttempt: 2 })).toBe(true);
      expect(reopened.requiresOriginalImReply({ ...key, larkAppId: 'cli_other' })).toBe(false);
      expect(reopened.requiresOriginalImReply({ ...key, turnId: 'turn_other' })).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('lists finals from legacy flat ledger records for the cross-turn matcher', async () => {
    const root = mkdtempSync(join(tmpdir(), 'ledger-list-legacy-'));
    try {
      const ledger = new TurnSendLedger(root);
      const legacyKey = { larkAppId: 'cli_legacy', sessionId: 'session_legacy', turnId: 'turn_legacy' };
      await ledger.execute(legacyKey, 'final', 'legacy final', async () => 'om_legacy', {
        sentAtMs: 1_700_000_000_000,
      });
      // Move the session-scoped record to the pre-session-layout flat path.
      const sessionDir = turnSendLedgerSessionDir(root, legacyKey.sessionId);
      const file = readdirSync(sessionDir).find(name => name.endsWith('.json'))!;
      renameSync(join(sessionDir, file), join(root, 'turn-send-ledger', file));

      const records = ledger.listFinalsForSession({
        larkAppId: legacyKey.larkAppId,
        sessionId: legacyKey.sessionId,
      });
      expect(records).toHaveLength(1);
      expect(records[0]?.final?.messageId).toBe('om_legacy');
      // Other apps/sessions stay filtered out.
      expect(ledger.listFinalsForSession({ larkAppId: 'cli_other', sessionId: legacyKey.sessionId })).toHaveLength(0);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('keeps unmarked final publishers on their existing contract when the global rollout switch is on', async () => {
    const root = mkdtempSync(join(tmpdir(), 'handoff-unmarked-'));
    const previous = process.env.BOTMUX_FINAL_OUTPUT_HANDOFF;
    process.env.BOTMUX_FINAL_OUTPUT_HANDOFF = '1';
    try {
      const ledger = new TurnSendLedger(root);
      await expect(ledger.execute(key, 'final', 'legacy answer', async () => { throw new Error('failed'); })).rejects.toThrow('failed');
      expect(ledger.read(key)?.publication).toBeUndefined();
    } finally {
      if (previous === undefined) delete process.env.BOTMUX_FINAL_OUTPUT_HANDOFF; else process.env.BOTMUX_FINAL_OUTPUT_HANDOFF = previous;
      rmSync(root, { recursive: true, force: true });
    }
  });
  it('fences an explicitly published final using the admitted-turn marker without launcher env', async () => {
    const root = mkdtempSync(join(tmpdir(), 'final-handoff-admitted-'));
    const previous = process.env.BOTMUX_FINAL_OUTPUT_HANDOFF;
    delete process.env.BOTMUX_FINAL_OUTPUT_HANDOFF;
    try {
      const ledger = new TurnSendLedger(root);
      ledger.enableHandoffFence(key);
      await expect(ledger.execute(key, 'final', 'answer', async () => { throw new Error('response lost'); })).rejects.toThrow();
      expect(ledger.read(key)?.publication).toBeDefined();
      const duplicate = vi.fn(async () => 'om_second');
      await expect(ledger.execute(key, 'final', 'bridge answer', duplicate, { fenced: true, reuseExistingFinal: true })).rejects.toThrow('未知');
      expect(duplicate).not.toHaveBeenCalled();
    } finally {
      if (previous === undefined) delete process.env.BOTMUX_FINAL_OUTPUT_HANDOFF; else process.env.BOTMUX_FINAL_OUTPUT_HANDOFF = previous;
      rmSync(root, { recursive: true, force: true });
    }
  });
  it('fences an unknown final and does not erase earlier uncertainty after a later rejection', async () => {
    const root = mkdtempSync(join(tmpdir(), 'final-publication-unknown-'));
    try {
      const ledger = new TurnSendLedger(root);
      await expect(ledger.execute(key, 'final', 'answer', async () => { throw new Error('response lost'); }, { fenced: true })).rejects.toThrow('response lost');
      const uuid = ledger.read(key)?.publication?.providerUuid;
      const next = vi.fn(async () => { throw new Error('rejected'); });
      await expect(ledger.execute(key, 'final', 'answer', next, { fenced: true, noSideEffect: () => true })).rejects.toThrow('earlier attempt');
      expect(ledger.read(key)?.publication?.providerUuid).toBe(uuid);
      const other = vi.fn(async () => 'om_other');
      await expect(ledger.execute(key, 'final', 'different', other)).rejects.toThrow('未知');
      await expect(ledger.execute(key, 'progress', 'progress', other)).rejects.toThrow('未知');
      expect(other).not.toHaveBeenCalled();
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it('releases a first-attempt publication fence only for a proved rejection', async () => {
    const root = mkdtempSync(join(tmpdir(), 'final-publication-rejected-'));
    try {
      const ledger = new TurnSendLedger(root);
      await expect(ledger.execute(key, 'final', 'rejected', async () => { throw new Error('rejected'); }, { fenced: true, noSideEffect: () => true })).rejects.toThrow('rejected');
      expect(ledger.read(key)).toBeUndefined();
      await expect(ledger.execute(key, 'final', 'corrected', async () => 'om_corrected', { fenced: true })).resolves.toMatchObject({ messageId: 'om_corrected' });
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it('checks the standalone UUID again after a provider wait and rejects a damaged checkpoint', async () => {
    const root = mkdtempSync(join(tmpdir(), 'standalone-window-'));
    const ledger = new TurnSendLedger(root);
    try {
      await expect(ledger.execute(key, 'final', 'answer', async (uuid, context) => {
        context!.checkpointCard({ uuid: uuid!, content: 'card' });
        context!.checkRetryWindow();
        vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 2 * 60 * 60_000);
        context!.checkRetryWindow();
        return 'om_duplicate';
      })).rejects.toThrow('去重窗口已过期');
      vi.restoreAllMocks();
      const record = ledger.read(key)!;
      expect(record.publication?.standaloneCard?.content).toBe('card');
      expect(record.publication?.standaloneCard?.uuid).toBeTruthy();
      writeFileSync(ledger.recordPath(key), JSON.stringify(record, (field, value) => field === 'uuid' ? undefined : value));
      expect(() => ledger.read(key)).toThrow('Invalid turn-send publication');
    } finally { vi.restoreAllMocks(); ledger.close(); rmSync(root, { recursive: true, force: true }); }
  });

  it('blocks retry after the provider UUID window and retains its inspection record', async () => {
    const root = mkdtempSync(join(tmpdir(), 'final-publication-expired-'));
    try {
      const ledger = new TurnSendLedger(root); const initial = Date.now();
      await expect(ledger.execute(key, 'final', 'answer', async () => { throw new Error('response lost'); }, { fenced: true })).rejects.toThrow();
      const clock = vi.spyOn(Date, 'now').mockReturnValue(initial + 2 * 60 * 60_000);
      const send = vi.fn(async () => 'om_duplicate');
      await expect(ledger.execute(key, 'final', 'answer', send, { fenced: true })).rejects.toThrow('去重窗口已过期');
      expect(send).not.toHaveBeenCalled();
      expect(ledger.inspect()).toMatchObject([{ state: 'in_flight', turnId: key.turnId }]);
      clock.mockRestore();
    } finally { vi.restoreAllMocks(); rmSync(root, { recursive: true, force: true }); }
  });
  it('reuses the first message id for an identical final retry', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'botmux-turn-send-ledger-'));
    try {
      const ledger = new TurnSendLedger(dataDir);
      const dispatch = vi.fn(async () => 'om_first');

      await expect(ledger.execute(key, 'final', 'answer with https://example.test/', dispatch))
        .resolves.toEqual({ messageId: 'om_first', replayed: false });
      await expect(ledger.execute(key, 'final', 'answer with https://example.test/', dispatch))
        .resolves.toEqual({ messageId: 'om_first', replayed: true });
      expect(dispatch).toHaveBeenCalledTimes(1);
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('rejects a different final and ordinary progress after final', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'botmux-turn-send-ledger-'));
    try {
      const ledger = new TurnSendLedger(dataDir);
      await ledger.execute(key, 'final', 'first answer', async () => 'om_first');
      const dispatch = vi.fn(async () => 'om_late');

      await expect(ledger.execute(key, 'final', 'changed answer', dispatch))
        .rejects.toThrow('目标、提及或附件与已投递请求不同');
      await expect(ledger.execute(key, 'progress', 'late progress', dispatch))
        .rejects.toThrow('本轮 final 已完成');
      expect(dispatch).not.toHaveBeenCalled();
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('allows explicitly auxiliary output after final', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'botmux-turn-send-ledger-'));
    try {
      const ledger = new TurnSendLedger(dataDir);
      await ledger.execute(key, 'final', 'answer', async () => 'om_first');

      await expect(ledger.execute(key, 'auxiliary', 'supplement', async () => 'om_aux'))
        .resolves.toEqual({ messageId: 'om_aux', replayed: false });
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('enters an uncontended final dispatch before yielding for lock I/O', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'botmux-turn-send-ledger-'));
    const ledger = new TurnSendLedger(dataDir);
    try {
      const dispatch = vi.fn(async () => 'om_uncontended');
      const pending = ledger.execute(key, 'final', 'answer', dispatch, { fenced: true, providerUuid: 'bf_uncontended' });
      expect(dispatch).toHaveBeenCalledTimes(1);
      await expect(pending).resolves.toEqual({ messageId: 'om_uncontended', replayed: false });
    } finally {
      ledger.close();
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('serializes concurrent final sends so only one provider call wins', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'botmux-turn-send-ledger-'));
    try {
      const ledger = new TurnSendLedger(dataDir);
      let release!: () => void;
      const blocked = new Promise<void>(resolve => { release = resolve; });
      const first = vi.fn(async () => { await blocked; return 'om_first'; });
      const second = vi.fn(async () => 'om_second');

      const a = ledger.execute(key, 'final', 'same answer', first);
      await new Promise(resolve => setTimeout(resolve, 50));
      const b = ledger.execute(key, 'final', 'same answer', second);
      release();

      await expect(a).resolves.toEqual({ messageId: 'om_first', replayed: false });
      await expect(b).resolves.toEqual({ messageId: 'om_first', replayed: true });
      expect(first).toHaveBeenCalledTimes(1);
      expect(second).not.toHaveBeenCalled();
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('treats dispatch attempts of one logical turn as the same final slot', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'botmux-turn-send-ledger-'));
    try {
      const ledger = new TurnSendLedger(dataDir);
      const firstDispatch = vi.fn(async () => 'om_first');
      const retryDispatch = vi.fn(async () => 'om_retry');

      await expect(ledger.execute({ ...key, dispatchAttempt: 1 }, 'final', 'same answer', firstDispatch))
        .resolves.toEqual({ messageId: 'om_first', replayed: false });
      await expect(ledger.execute({ ...key, dispatchAttempt: 2 }, 'final', 'same answer', retryDispatch))
        .resolves.toEqual({ messageId: 'om_first', replayed: true });
      expect(firstDispatch).toHaveBeenCalledTimes(1);
      expect(retryDispatch).not.toHaveBeenCalled();
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('reconciles a crash after provider acceptance with the same stable uuid', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'botmux-turn-send-ledger-'));
    try {
      const ledger = new TurnSendLedger(dataDir);
      let acceptedUuid: string | undefined;
      const firstDispatch = vi.fn(async (providerUuid?: string) => {
        acceptedUuid = providerUuid;
        throw new Error('provider accepted but the client lost its response');
      });

      await expect(ledger.execute(key, 'final', 'same answer', firstDispatch))
        .rejects.toThrow('lost its response');
      expect(acceptedUuid).toMatch(/^bts_[a-f0-9]{32}$/);
      expect(readdirSync(ledger.sessionDirectory(key.sessionId)).filter(name => name.endsWith('.json'))).toHaveLength(0);

      const retryDispatch = vi.fn(async (providerUuid?: string) => {
        expect(providerUuid).toBe(acceptedUuid);
        return 'om_reconciled';
      });
      await expect(ledger.execute({ ...key, dispatchAttempt: 2 }, 'final', 'same answer', retryDispatch))
        .resolves.toEqual({ messageId: 'om_reconciled', replayed: false });
      expect(retryDispatch).toHaveBeenCalledTimes(1);
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('resumes known completed non-idempotent steps but refuses an unknown in-flight step', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'botmux-turn-send-ledger-'));
    try {
      const ledger = new TurnSendLedger(dataDir);
      const firstAttempt = vi.fn(async (index: number, effects: {
        providerRequestStarted(): void;
      }) => {
        effects.providerRequestStarted();
        if (index === 1) throw new Error('provider response lost');
      });

      await expect(ledger.executeNonIdempotentSequence(
        key, 'final', 'long answer', 3, firstAttempt as never, 'doc:comment-1',
      )).rejects.toThrow('provider response lost');
      expect(firstAttempt.mock.calls.map(call => call[0])).toEqual([0, 1]);

      const retry = vi.fn(async () => {});
      await expect(ledger.executeNonIdempotentSequence(
        { ...key, dispatchAttempt: 2 }, 'final', 'long answer', 3, retry, 'doc:comment-1',
      )).rejects.toThrow('第 2 个投递分块的结果未知');
      expect(retry).not.toHaveBeenCalled();
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('allows retry when a non-idempotent step fails before reaching the provider', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'botmux-turn-send-ledger-'));
    try {
      const ledger = new TurnSendLedger(dataDir);
      await expect(ledger.executeNonIdempotentSequence(
        key, 'final', 'answer', 1, async () => {
          throw new Error('missing token before request');
        }, 'doc:comment-1',
      )).rejects.toThrow('missing token before request');

      const retry = vi.fn(async (_index: number, effects?: {
        providerRequestStarted(): void;
      }) => {
        effects?.providerRequestStarted();
      });
      await expect(ledger.executeNonIdempotentSequence(
        key, 'final', 'answer', 1, retry as never, 'doc:comment-1',
      )).resolves.toEqual({ messageId: 'doc:comment-1', replayed: false });
      expect(retry).toHaveBeenCalledTimes(1);
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('allows retry when the provider definitively rejects a non-idempotent step', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'botmux-turn-send-ledger-'));
    try {
      const ledger = new TurnSendLedger(dataDir);
      await expect(ledger.executeNonIdempotentSequence(
        key, 'final', 'answer', 1, async (_index: number, effects?: {
          providerRequestStarted(): void;
          providerRequestNotDelivered(): void;
        }) => {
          effects?.providerRequestStarted();
          effects?.providerRequestNotDelivered();
          throw new Error('provider rejected request');
        }, 'doc:comment-1',
      )).rejects.toThrow('provider rejected request');

      const retry = vi.fn(async (_index: number, effects?: {
        providerRequestStarted(): void;
      }) => {
        effects?.providerRequestStarted();
      });
      await expect(ledger.executeNonIdempotentSequence(
        key, 'final', 'answer', 1, retry as never, 'doc:comment-1',
      )).resolves.toEqual({ messageId: 'doc:comment-1', replayed: false });
      expect(retry).toHaveBeenCalledTimes(1);
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('records a completed non-idempotent sequence as the turn final', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'botmux-turn-send-ledger-'));
    try {
      const ledger = new TurnSendLedger(dataDir);
      const firstAttempt = vi.fn(async () => {});

      await expect(ledger.executeNonIdempotentSequence(
        key, 'final', 'long answer', 2, firstAttempt, 'doc:comment-1',
      )).resolves.toEqual({ messageId: 'doc:comment-1', replayed: false });
      expect(firstAttempt.mock.calls.map(call => call[0])).toEqual([0, 1]);

      const retry = vi.fn(async () => {});
      await expect(ledger.executeNonIdempotentSequence(
        { ...key, dispatchAttempt: 2 }, 'final', 'long answer', 2, retry, 'doc:comment-1',
      )).resolves.toEqual({ messageId: 'doc:comment-1', replayed: true });
      expect(retry).not.toHaveBeenCalled();
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('inspects an unknown in-flight document-comment step by its human turn identity', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'botmux-turn-send-ledger-'));
    try {
      const ledger = new TurnSendLedger(dataDir);
      await expect(ledger.executeNonIdempotentSequence(
        key, 'final', 'long answer', 3, async (index, effects) => {
          effects.providerRequestStarted();
          if (index === 1) throw new Error('provider response lost');
        }, 'doc:comment-1',
      )).rejects.toThrow('provider response lost');

      expect(ledger.inspect({ sessionId: key.sessionId, turnId: key.turnId })).toEqual([{
        larkAppId: key.larkAppId,
        sessionId: key.sessionId,
        turnId: key.turnId,
        state: 'in_flight',
        target: 'doc:comment-1',
        stepCount: 3,
        completedSteps: 1,
        inFlightStep: 2,
      }]);
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('resumes after an operator confirms the unknown step was delivered', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'botmux-turn-send-ledger-'));
    try {
      const ledger = new TurnSendLedger(dataDir);
      await expect(ledger.executeNonIdempotentSequence(
        key, 'final', 'long answer', 3, async (index, effects) => {
          effects.providerRequestStarted();
          if (index === 1) throw new Error('provider response lost');
        }, 'doc:comment-1',
      )).rejects.toThrow('provider response lost');

      await expect(ledger.resolveUnknownStep(key, 'delivered')).resolves.toMatchObject({
        state: 'incomplete',
        completedSteps: 2,
      });
      const retry = vi.fn(async () => {});
      await expect(ledger.executeNonIdempotentSequence(
        key, 'final', 'long answer', 3, retry, 'doc:comment-1',
      )).resolves.toEqual({ messageId: 'doc:comment-1', replayed: false });
      expect(retry.mock.calls.map(call => call[0])).toEqual([2]);
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('retries the same step after an operator confirms the unknown step was not delivered', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'botmux-turn-send-ledger-'));
    try {
      const ledger = new TurnSendLedger(dataDir);
      await expect(ledger.executeNonIdempotentSequence(
        key, 'final', 'long answer', 3, async (index, effects) => {
          effects.providerRequestStarted();
          if (index === 1) throw new Error('provider response lost');
        }, 'doc:comment-1',
      )).rejects.toThrow('provider response lost');

      await expect(ledger.resolveUnknownStep(key, 'not-delivered')).resolves.toMatchObject({
        state: 'incomplete',
        completedSteps: 1,
      });
      const retry = vi.fn(async () => {});
      await expect(ledger.executeNonIdempotentSequence(
        key, 'final', 'long answer', 3, retry, 'doc:comment-1',
      )).resolves.toEqual({ messageId: 'doc:comment-1', replayed: false });
      expect(retry.mock.calls.map(call => call[0])).toEqual([1, 2]);
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('finalizes without another provider call after the last unknown step is confirmed delivered', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'botmux-turn-send-ledger-'));
    try {
      const ledger = new TurnSendLedger(dataDir);
      await expect(ledger.executeNonIdempotentSequence(
        key, 'final', 'short answer', 1, async (_index, effects) => {
          effects.providerRequestStarted();
          throw new Error('provider response lost');
        }, 'doc:comment-1',
      )).rejects.toThrow('provider response lost');

      await ledger.resolveUnknownStep(key, 'delivered');
      const retry = vi.fn(async () => {});
      await expect(ledger.executeNonIdempotentSequence(
        key, 'final', 'short answer', 1, retry, 'doc:comment-1',
      )).resolves.toEqual({ messageId: 'doc:comment-1', replayed: false });
      expect(retry).not.toHaveBeenCalled();
      expect(ledger.inspect({ sessionId: key.sessionId, turnId: key.turnId })[0]).toMatchObject({
        state: 'completed', messageId: 'doc:comment-1',
      });
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('prunes only completed records older than 30 days and preserves in-flight recovery evidence', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'botmux-turn-send-ledger-'));
    try {
      const ledger = new TurnSendLedger(dataDir);
      const completedKey = { ...key, turnId: 'turn_completed' };
      const stuckKey = { ...key, turnId: 'turn_stuck' };
      await ledger.execute(completedKey, 'final', 'done', async () => 'om_done');
      await expect(ledger.executeNonIdempotentSequence(
        stuckKey, 'final', 'long answer', 2, async (_index, effects) => {
          effects.providerRequestStarted();
          throw new Error('provider response lost');
        }, 'doc:comment-stuck',
      )).rejects.toThrow('provider response lost');

      const completedPath = ledger.recordPath(completedKey);
      const stuckPath = ledger.recordPath(stuckKey);
      const result = await ledger.pruneCompleted(Date.now() + 31 * 24 * 60 * 60_000);

      expect(result).toEqual({ removed: 1, retained: 1 });
      expect(existsSync(completedPath)).toBe(false);
      expect(existsSync(stuckPath)).toBe(true);
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('prune tolerates a record that disappears after the path snapshot', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'botmux-turn-send-ledger-'));
    try {
      const ledger = new TurnSendLedger(dataDir);
      const doneKey = { ...key, turnId: 'vanish:done' };
      await ledger.execute(doneKey, 'final', 'done', async () => 'om_done');
      const donePath = ledger.recordPath(doneKey);
      const ghost = join(dirname(donePath), 'ghost.json');
      vi.spyOn(ledger as any, 'recordPaths').mockReturnValue([ghost, donePath]);

      const result = await ledger.pruneCompleted(Date.now() + 31 * 24 * 60 * 60_000);

      expect(result).toEqual({ removed: 1, retained: 0 });
      expect(existsSync(donePath)).toBe(false);
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('prune tolerates a vanished path in the reservation survivor scan and still sweeps orphans', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'botmux-turn-send-ledger-'));
    try {
      const ledger = new TurnSendLedger(dataDir);
      const target = { kind: 'user' as const, id: 'ou_a' };
      const targetKey = { ...key, turnId: scheduleResultTargetTurnId('schedule:task', target, 'answer') };
      const orphanKey = { ...key,
        turnId: scheduleResultTargetSerializationTurnId('schedule:orphan', target) };
      await ledger.reserveScheduleResultEventAtMs(orphanKey);
      await ledger.execute(targetKey, 'final', 'done', async () => 'om_done');
      const orphanReservation = join(ledger.sessionDirectory(orphanKey.sessionId),
        `.schedule-result-event-${ledger.id(orphanKey)}.json`);
      const donePath = ledger.recordPath(targetKey);
      const ghost = join(dirname(donePath), 'ghost.json');
      vi.spyOn(ledger as any, 'recordPaths').mockReturnValue([ghost, donePath]);

      await expect(ledger.pruneCompleted(Date.now() + 31 * 24 * 60 * 60_000))
        .resolves.toEqual({ removed: 1, retained: 0 });
      expect(existsSync(donePath)).toBe(false);
      expect(existsSync(orphanReservation)).toBe(false);
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('prune still throws on a non-ENOENT read error', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'botmux-turn-send-ledger-'));
    try {
      const ledger = new TurnSendLedger(dataDir);
      const doneKey = { ...key, turnId: 'corrupt:done' };
      await ledger.execute(doneKey, 'final', 'done', async () => 'om_done');
      writeFileSync(ledger.recordPath(doneKey), '{not json');

      await expect(ledger.pruneCompleted(Date.now() + 31 * 24 * 60 * 60_000)).rejects.toThrow();
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('prune tolerates a vanished path in the rejection older-completed scan', async () => {
    // The rejection-tombstone branch re-enumerates records via inspect() to
    // check for an older completed body. A path that disappears in that
    // snapshot window must not abort the whole prune round.
    const dataDir = mkdtempSync(join(tmpdir(), 'botmux-turn-send-ledger-'));
    try {
      const ledger = new TurnSendLedger(dataDir);
      const rejectedKey = { ...key, turnId: 'schedule-result:rejected' };
      const eventAtMs = Date.now();
      await expect(ledger.execute(rejectedKey, 'final', 'rejected', async () => {
        throw new Error('definite rejection');
      }, { fenced: true, noSideEffect: () => true, scheduleResultEventAtMs: eventAtMs + 1 }))
        .rejects.toThrow('definite rejection');
      const rejectedPath = ledger.recordPath(rejectedKey);
      const ghost = join(dirname(rejectedPath), 'ghost.json');
      vi.spyOn(ledger as any, 'recordPaths').mockReturnValue([ghost, rejectedPath]);

      const future = eventAtMs + 31 * 24 * 60 * 60_000;
      await expect(ledger.pruneCompleted(future)).resolves.toEqual({ removed: 1, retained: 0 });
      expect(existsSync(rejectedPath)).toBe(false);
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('prunes expired scheduled rejection tombstones with their older completed receipts', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'botmux-turn-send-ledger-'));
    try {
      const ledger = new TurnSendLedger(dataDir);
      const completedKey = { ...key, turnId: 'schedule-result:completed' };
      const rejectedKey = { ...key, turnId: 'schedule-result:rejected' };
      const eventAtMs = Date.now();
      await ledger.execute(completedKey, 'final', 'done', async () => 'om_done', {
        scheduleResultEventAtMs: eventAtMs,
      });
      await expect(ledger.execute(rejectedKey, 'final', 'rejected', async () => {
        throw new Error('definite rejection');
      }, { fenced: true, noSideEffect: () => true, scheduleResultEventAtMs: eventAtMs + 1 }))
        .rejects.toThrow('definite rejection');
      expect(ledger.inspect({ sessionId: key.sessionId, turnId: rejectedKey.turnId })[0])
        .toMatchObject({ state: 'rejected', rejectedAtMs: eventAtMs + 1 });

      const future = eventAtMs + 31 * 24 * 60 * 60_000;
      await ledger.withReceiptLock(completedKey, async () => {
        const busy = await ledger.pruneCompleted(future);
        expect(busy).toEqual({ removed: 0, retained: 2 });
        expect(existsSync(ledger.recordPath(completedKey))).toBe(true);
        expect(existsSync(ledger.recordPath(rejectedKey))).toBe(true);
      });

      const result = await ledger.pruneCompleted(future);

      expect(result).toEqual({ removed: 2, retained: 0 });
      expect(existsSync(ledger.recordPath(completedKey))).toBe(false);
      expect(existsSync(ledger.recordPath(rejectedKey))).toBe(false);
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('prunes old scheduled-result reservations without deleting a live target order', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'botmux-turn-send-ledger-'));
    try {
      const ledger = new TurnSendLedger(dataDir);
      const target = { kind: 'user' as const, id: 'ou_a' };
      const targetKey = { ...key,
        turnId: scheduleResultTargetTurnId('schedule:task', target, 'answer') };
      const serializationKey = { ...key,
        turnId: scheduleResultTargetSerializationTurnId('schedule:task', target) };
      const orphanKey = { ...key,
        turnId: scheduleResultTargetSerializationTurnId('schedule:orphan', target) };
      const reservationPath = (reservationKey: typeof serializationKey) => join(
        ledger.sessionDirectory(reservationKey.sessionId),
        `.schedule-result-event-${ledger.id(reservationKey)}.json`,
      );

      const eventAtMs = await ledger.reserveScheduleResultEventAtMs(serializationKey);
      await ledger.execute(targetKey, 'final', 'done', async () => 'om_done', { scheduleResultEventAtMs: eventAtMs });
      await ledger.reserveScheduleResultEventAtMs(orphanKey);
      const targetReservation = reservationPath(serializationKey);
      const orphanReservation = reservationPath(orphanKey);
      expect(existsSync(targetReservation)).toBe(true);
      expect(existsSync(orphanReservation)).toBe(true);

      const now = Date.now();
      await expect(ledger.pruneCompleted(now)).resolves.toEqual({ removed: 0, retained: 1 });
      expect(existsSync(targetReservation)).toBe(true);
      expect(existsSync(orphanReservation)).toBe(true);

      const future = now + 31 * 24 * 60 * 60_000;
      await expect(ledger.pruneCompleted(future)).resolves.toEqual({ removed: 1, retained: 0 });
      expect(existsSync(targetReservation)).toBe(false);
      expect(existsSync(orphanReservation)).toBe(false);
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('keeps an expired-mtime reservation while its target record still survives', async () => {
    // The mtime gate alone would remove an old reservation once the horizon
    // passes; the live-record mapping is the only thing retaining it when the
    // record is pinned by an acceptance marker (e.g. an uncertain protected arm).
    const dataDir = mkdtempSync(join(tmpdir(), 'botmux-turn-send-ledger-'));
    try {
      const ledger = new TurnSendLedger(dataDir);
      const target = { kind: 'user' as const, id: 'ou_live' };
      const targetKey = { ...key,
        turnId: scheduleResultTargetTurnId('schedule:task-live', target, 'answer') };
      const serializationKey = { ...key,
        turnId: scheduleResultTargetSerializationTurnId('schedule:task-live', target) };
      const reservationPath = join(
        ledger.sessionDirectory(serializationKey.sessionId),
        `.schedule-result-event-${ledger.id(serializationKey)}.json`,
      );

      const eventAtMs = await ledger.reserveScheduleResultEventAtMs(serializationKey);
      await ledger.execute(targetKey, 'final', 'done-live', async () => 'om_live',
        { scheduleResultEventAtMs: eventAtMs });
      ledger.retainFinal(targetKey);

      const future = Date.now() + 31 * 24 * 60 * 60_000;
      const result = await ledger.pruneCompleted(future);
      expect(result.removed).toBe(0);
      expect(existsSync(ledger.recordPath(targetKey))).toBe(true);
      expect(existsSync(reservationPath)).toBe(true);

      // Releasing the pin lets the expired record and its now-unmatched
      // reservation be swept together.
      ledger.releaseRetainedFinal(targetKey);
      await expect(ledger.pruneCompleted(future + 1)).resolves.toEqual({ removed: 1, retained: 0 });
      expect(existsSync(ledger.recordPath(targetKey))).toBe(false);
      expect(existsSync(reservationPath)).toBe(false);
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('runs automatic completed-record pruning at most once per day', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'botmux-turn-send-ledger-'));
    try {
      const ledger = new TurnSendLedger(dataDir);
      const firstKey = { ...key, turnId: 'turn_first_old' };
      const secondKey = { ...key, turnId: 'turn_second_old' };
      await ledger.execute(firstKey, 'final', 'first', async () => 'om_first');
      const future = Date.now() + 31 * 24 * 60 * 60_000;

      await expect(ledger.pruneCompletedIfDue(future)).resolves.toEqual({
        ran: true, removed: 1, retained: 0,
      });
      await ledger.execute(secondKey, 'final', 'second', async () => 'om_second');
      await expect(ledger.pruneCompletedIfDue(future + 60_000)).resolves.toEqual({
        ran: false, removed: 0, retained: 0,
      });
      expect(existsSync(ledger.recordPath(secondKey))).toBe(true);
      await expect(ledger.pruneCompletedIfDue(future + 24 * 60 * 60_000)).resolves.toEqual({
        ran: true, removed: 1, retained: 0,
      });
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('skips a completed record that is busy instead of delaying the send-path sweep', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'botmux-turn-send-ledger-'));
    let releaseLock: ReturnType<typeof setTimeout> | undefined;
    try {
      const ledger = new TurnSendLedger(dataDir);
      await ledger.execute(key, 'final', 'done', async () => 'om_done');
      const recordPath = ledger.recordPath(key);
      const lockPath = `${recordPath}.lock`;
      writeFileSync(lockPath, String(process.pid));
      releaseLock = setTimeout(() => rmSync(lockPath, { force: true }), 250);

      const result = await ledger.pruneCompleted(Date.now() + 31 * 24 * 60 * 60_000);

      expect(result).toEqual({ removed: 0, retained: 1 });
      expect(existsSync(recordPath)).toBe(true);
    } finally {
      if (releaseLock) clearTimeout(releaseLock);
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('skips an automatic sweep when another process owns the prune marker lock', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'botmux-turn-send-ledger-'));
    let releaseLock: ReturnType<typeof setTimeout> | undefined;
    try {
      const ledger = new TurnSendLedger(dataDir);
      await ledger.execute(key, 'final', 'done', async () => 'om_done');
      const markerLockPath = join(ledger.directory, '.completed-prune.lock');
      writeFileSync(markerLockPath, String(process.pid));
      releaseLock = setTimeout(() => rmSync(markerLockPath, { force: true }), 250);

      await expect(ledger.pruneCompletedIfDue(
        Date.now() + 31 * 24 * 60 * 60_000,
      )).resolves.toEqual({ ran: false, removed: 0, retained: 0 });
    } finally {
      if (releaseLock) clearTimeout(releaseLock);
      rmSync(dataDir, { recursive: true, force: true });
    }
  });
});

describe('TurnSendLedger per-session layout', () => {
  const withLedger = async (fn: (ledger: TurnSendLedger, dataDir: string) => Promise<void>) => {
    const dataDir = mkdtempSync(join(tmpdir(), 'botmux-turn-send-ledger-'));
    try { await fn(new TurnSendLedger(dataDir), dataDir); }
    finally { rmSync(dataDir, { recursive: true, force: true }); }
  };
  const legacyPath = (ledger: TurnSendLedger, k: typeof key) => join(ledger.directory, `${ledger.id(k)}.json`);

  it('files each record under its own session directory, never the shared root', async () => {
    await withLedger(async (ledger, dataDir) => {
      const otherKey = { ...key, sessionId: 'session_other' };
      await ledger.execute(key, 'final', 'a', async () => 'om_a');
      await ledger.execute(otherKey, 'final', 'b', async () => 'om_b');

      expect(ledger.recordPath(key)).toBe(join(dataDir, 'turn-send-ledger', key.sessionId, `${ledger.id(key)}.json`));
      expect(turnSendLedgerSessionDir(dataDir, key.sessionId)).toBe(ledger.sessionDirectory(key.sessionId));
      expect(existsSync(ledger.recordPath(key))).toBe(true);
      expect(existsSync(ledger.recordPath(otherKey))).toBe(true);
      expect(readdirSync(ledger.directory).filter(name => name.endsWith('.json'))).toEqual([]);
      expect(ledger.inspect().map(r => r.sessionId).sort()).toEqual([key.sessionId, otherKey.sessionId].sort());
    });
  });

  it.each(['..', '.', 'a/b', '', '.completed-prune', 'x'.repeat(129)])('refuses session id %j as a directory name', async sessionId => {
    await withLedger(async ledger => {
      const dispatch = vi.fn(async () => 'om_never');
      await expect(ledger.execute({ ...key, sessionId }, 'final', 'a', dispatch))
        .rejects.toThrow('Invalid turn-send ledger session id');
      expect(dispatch).not.toHaveBeenCalled();
    });
  });

  it('still fences with a record written in the legacy flat layout, then migrates it on the next write', async () => {
    await withLedger(async ledger => {
      await ledger.execute(key, 'final', 'answer', async () => 'om_first');
      renameSync(ledger.recordPath(key), legacyPath(ledger, key));
      const dispatch = vi.fn(async () => 'om_dup');

      await expect(ledger.execute(key, 'final', 'answer', dispatch))
        .resolves.toEqual({ messageId: 'om_first', replayed: true });
      await expect(ledger.execute(key, 'final', 'changed', dispatch))
        .rejects.toThrow('目标、提及或附件与已投递请求不同');
      expect(dispatch).not.toHaveBeenCalled();
      expect(ledger.inspect()).toHaveLength(1);
      expect((await ledger.pruneCompleted(Date.now() + 31 * 24 * 60 * 60_000)).removed).toBe(1);
      expect(existsSync(legacyPath(ledger, key))).toBe(false);
    });
  });

  it('resolves a legacy in-flight record into the session directory without leaving a duplicate', async () => {
    await withLedger(async ledger => {
      await expect(ledger.executeNonIdempotentSequence(key, 'final', 'long', 2, async (_i, effects) => {
        effects.providerRequestStarted();
        throw new Error('provider response lost');
      }, 'doc:comment')).rejects.toThrow('provider response lost');
      renameSync(ledger.recordPath(key), legacyPath(ledger, key));

      await expect(ledger.resolveUnknownStep(key, 'delivered')).resolves.toMatchObject({ completedSteps: 1 });
      expect(existsSync(ledger.recordPath(key))).toBe(true);
      expect(existsSync(legacyPath(ledger, key))).toBe(false);
      expect(ledger.inspect()).toHaveLength(1);
    });
  });

  it('rejects a record filed under another session directory', async () => {
    await withLedger(async ledger => {
      const victim = { ...key, sessionId: 'session_victim' };
      await ledger.execute(key, 'final', 'answer', async () => 'om_first');
      // Same content under a different session directory: the hash-only
      // filename check would accept it, the owning-session check must not.
      mkdirSync(ledger.sessionDirectory(victim.sessionId), { recursive: true });
      writeFileSync(join(ledger.sessionDirectory(victim.sessionId), `${ledger.id(key)}.json`),
        readFileSync(ledger.recordPath(key), 'utf8'));

      expect(() => ledger.inspect()).toThrow('filed under another session');
    });
  });

  it('persists exact pre-dispatch sentAtMs on final completion and returns it on replay while staying legacy-compatible', async () => {
    await withLedger(async ledger => {
      const sentAtMs = 1_700_000_000_123;
      const first = await ledger.execute(key, 'final', 'answer', async () => 'om_exact', { sentAtMs });
      expect(first).toEqual({ messageId: 'om_exact', replayed: false, sentAtMs });
      expect(ledger.read(key)?.final?.sentAtMs).toBe(sentAtMs);

      const preflight = await ledger.replayOrThrow(key, 'final', 'answer');
      expect(preflight).toEqual({ messageId: 'om_exact', replayed: true, sentAtMs });

      const retry = await ledger.execute(key, 'final', 'answer', async () => 'om_never', { sentAtMs: sentAtMs + 9999 });
      expect(retry).toEqual({ messageId: 'om_exact', replayed: true, sentAtMs });

      const seqKey = { ...key, turnId: 'turn_doc_seq' };
      const seqFirst = await ledger.executeNonIdempotentSequence(
        seqKey, 'final', 'doc reply', 1, async () => {}, 'doc:comment_1', { sentAtMs: sentAtMs + 50 },
      );
      expect(seqFirst).toEqual({ messageId: 'doc:comment_1', replayed: false, sentAtMs: sentAtMs + 50 });
      const seqReplay = await ledger.executeNonIdempotentSequence(
        seqKey, 'final', 'doc reply', 1, async () => { throw new Error('must not run'); }, 'doc:comment_1', { sentAtMs: sentAtMs + 999 },
      );
      expect(seqReplay).toEqual({ messageId: 'doc:comment_1', replayed: true, sentAtMs: sentAtMs + 50 });

      // Master-era records carry sentAtMs without any derived/provenance marker.
      // Their primary and companion replay timestamps must remain visible.
      const masterKey = { ...key, turnId: 'turn_master_sent_at' };
      await ledger.execute(masterKey, 'final', 'master reply', async () => 'om_master', { sentAtMs });
      expect(await ledger.replayOrThrow(masterKey, 'final', 'master reply'))
        .toEqual({ messageId: 'om_master', replayed: true, sentAtMs });
      const masterSeqKey = { ...key, turnId: 'turn_master_doc_seq' };
      await ledger.executeNonIdempotentSequence(
        masterSeqKey, 'final', 'master doc reply', 1, async () => {}, 'doc:master', { sentAtMs },
      );
      expect(await ledger.executeNonIdempotentSequence(
        masterSeqKey, 'final', 'master doc reply', 1, async () => { throw new Error('must not run'); }, 'doc:master', { sentAtMs: sentAtMs + 999 },
      )).toEqual({ messageId: 'doc:master', replayed: true, sentAtMs });

      // Legacy records without sentAtMs still replay cleanly with sentAtMs omitted.
      const legacyKey = { ...key, turnId: 'turn_legacy_no_sent_at' };
      await ledger.execute(legacyKey, 'final', 'legacy', async () => 'om_legacy');
      expect(await ledger.replayOrThrow(legacyKey, 'final', 'legacy')).toEqual({ messageId: 'om_legacy', replayed: true });

      // Sub-1 floats and unsafe integers passed into execute are omitted rather than self-corrupting the record.
      const subOneKey = { ...key, turnId: 'turn_sub_one' };
      expect(await ledger.execute(subOneKey, 'final', 'sub', async () => 'om_sub', { sentAtMs: 0.5 }))
        .toEqual({ messageId: 'om_sub', replayed: false });
      expect(ledger.read(subOneKey)?.final?.sentAtMs).toBeUndefined();

      const unsafeKey = { ...key, turnId: 'turn_unsafe_int' };
      expect(await ledger.executeNonIdempotentSequence(
        unsafeKey, 'final', 'unsafe', 1, async () => {}, 'doc:cmt', { sentAtMs: 1e25 },
      )).toEqual({ messageId: 'doc:cmt', replayed: false });
      expect(ledger.read(unsafeKey)?.final?.sentAtMs).toBeUndefined();

      // Corrupted on-disk sentAtMs values (float, unsafe integer, <= 0, string, null) fail closed on read.
      for (const bad of [123.45, 1e25, 0, -5, '1000', null]) {
        const parsed = JSON.parse(readFileSync(ledger.recordPath(key), 'utf8'));
        parsed.final.sentAtMs = bad;
        writeFileSync(ledger.recordPath(key), JSON.stringify(parsed));
        expect(() => ledger.read(key)).toThrow('Invalid turn-send final record');
      }
    });
  });
});

describe('TurnSendLedger legacy identity fingerprint bridge', () => {
  it('accepts a pre-plugin-dimension fingerprint for replay and flags matchedLegacy', async () => {
    const root = mkdtempSync(join(tmpdir(), 'ledger-legacy-fp-'));
    try {
      const ledger = new TurnSendLedger(root);
      const legacyIdentity = JSON.stringify({ version: 1, content: 'same card', plugin: undefined });
      const newIdentityA = JSON.stringify({ version: 1, content: 'same card', pluginCardActionId: 'plugin-a' });
      const newIdentityB = JSON.stringify({ version: 1, content: 'same card', pluginCardActionId: 'plugin-b' });

      // A final written by the old build carries only the legacy fingerprint.
      await ledger.execute(key, 'final', legacyIdentity, async () => 'om_upgrade');

      // Without the legacy serialization the new identity is a different request.
      await expect(ledger.replayOrThrow(key, 'final', newIdentityA)).rejects.toThrow(/与已投递请求不同/);
      const mustNotDispatch = vi.fn(async () => 'om_dup');
      await expect(
        ledger.execute(key, 'final', newIdentityA, mustNotDispatch, {}),
      ).rejects.toThrow(/与已投递请求不同/);
      expect(mustNotDispatch).not.toHaveBeenCalled();

      // With the legacy identity supplied, the same-plugin upgrade retry reuses
      // the old message and is flagged as a legacy match.
      const replay = await ledger.replayOrThrow(key, 'final', newIdentityA, legacyIdentity);
      expect(replay).toEqual({ messageId: 'om_upgrade', replayed: true, matchedLegacy: true });

      const execReplay = await ledger.execute(
        key, 'final', newIdentityA, vi.fn(async () => 'om_dup'),
        { legacyRenderedContent: legacyIdentity },
      );
      expect(execReplay).toMatchObject({ messageId: 'om_upgrade', replayed: true, matchedLegacy: true });

      // The bridge is identity-shape specific: a different plugin's NEW identity
      // still cannot collide through the current fingerprint, and the legacy
      // string is the same for both (the bridge only restores dedupe; callers
      // gate provenance writes on matchedLegacy).
      const cross = await ledger.replayOrThrow(key, 'final', newIdentityB, legacyIdentity);
      expect(cross?.matchedLegacy).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('keeps current-identity collision rejection for records written by the new build', async () => {
    const root = mkdtempSync(join(tmpdir(), 'ledger-new-fp-'));
    try {
      const ledger = new TurnSendLedger(root);
      // New-build identities carry the plugin dimension; the legacy variant a
      // retry derives is the stripped base (no plugin key), identical for all
      // plugins.
      const legacyBase = JSON.stringify({ version: 1, content: 'card' });
      const identityA = JSON.stringify({ version: 1, content: 'card', pluginCardActionId: 'plugin-a' });
      const identityB = JSON.stringify({ version: 1, content: 'card', pluginCardActionId: 'plugin-b' });
      await ledger.execute(key, 'final', identityA, async () => 'om_a');

      // B's retry offers current identity B plus the stripped legacy base;
      // neither equals the stored A-new fingerprint, so the R10 A/B separation
      // holds even with the legacy bridge wired.
      await expect(ledger.replayOrThrow(key, 'final', identityB, legacyBase))
        .rejects.toThrow(/与已投递请求不同/);
      const dispatch = vi.fn(async () => 'om_b');
      await expect(
        ledger.execute(key, 'final', identityB, dispatch, { legacyRenderedContent: legacyBase }),
      ).rejects.toThrow(/与已投递请求不同/);
      expect(dispatch).not.toHaveBeenCalled();

      // Same-plugin A retry matches the current fingerprint without legacy flag.
      const replay = await ledger.replayOrThrow(key, 'final', identityA, legacyBase);
      expect(replay).toEqual({ messageId: 'om_a', replayed: true });
      expect(replay?.matchedLegacy).toBeUndefined();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('accepts a legacy fingerprint for an upgrade-era in-flight publication and reuses its provider UUID', async () => {
    const root = mkdtempSync(join(tmpdir(), 'ledger-legacy-publication-'));
    try {
      const ledger = new TurnSendLedger(root);
      const legacyIdentity = JSON.stringify({ version: 1, content: 'in-flight card' });
      const newIdentity = JSON.stringify({ version: 2, content: 'in-flight card', pluginCardActionId: 'plugin-a' });

      // A fenced dispatch that fails after the publication checkpoint is written.
      await expect(ledger.execute(key, 'final', legacyIdentity, async () => {
        throw new Error('response lost');
      }, { fenced: true })).rejects.toThrow('response lost');
      const providerUuid = ledger.read(key)?.publication?.providerUuid;
      expect(providerUuid).toBeTruthy();

      // The early gate with the new identity + legacy base must not reject on
      // the publication fingerprint (R13 publication gap); publication-only
      // records replay as undefined so execute performs the recovery dispatch.
      await expect(ledger.replayOrThrow(key, 'final', newIdentity, legacyIdentity))
        .resolves.toBeUndefined();

      const dispatch = vi.fn(async () => 'om_recovered');
      const result = await ledger.execute(key, 'final', newIdentity, dispatch, {
        fenced: true,
        legacyRenderedContent: legacyIdentity,
      });
      expect(result).toMatchObject({ messageId: 'om_recovered', replayed: false });
      // R16: a recovery grounded in a legacy publication must signal
      // matchedLegacy so the CLI does not claim the old card's owner from the
      // retry plugin argument (LEGACY_PUBLICATION_OWNER_TAKEOVER).
      expect(result.matchedLegacy).toBe(true);
      expect(dispatch).toHaveBeenCalledOnce();
      // The persisted provider UUID (idempotency key) is reused, not minted anew.
      expect(dispatch.mock.calls[0]?.[0]).toBe(providerUuid);
      expect(ledger.read(key)?.final?.messageId).toBe('om_recovered');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('resumes a partial document-comment sequence across the identity upgrade via legacy fingerprint', async () => {
    const root = mkdtempSync(join(tmpdir(), 'ledger-seq-legacy-'));
    try {
      const ledger = new TurnSendLedger(root);
      const legacyIdentity = JSON.stringify({ version: 1, content: 'doc comment chunks' });
      const newIdentity = JSON.stringify({ version: 2, content: 'doc comment chunks' });
      const seqKey = { ...key, turnId: 'turn_doc_seq_legacy' };
      const recordPath = ledger.recordPath(seqKey);
      // The session directory is normally created by an execute call; create it
      // directly so the hand-crafted upgrade-era partial record can be written.
      mkdirSync(join(root, 'turn-send-ledger', seqKey.sessionId), { recursive: true });
      // Upgrade-era durable state: chunk 1 (index 0) completed, chunk 2 pending
      // with no in-flight marker (the response was lost after acceptance).
      const legacyFp = createHash('sha256').update(legacyIdentity).digest('hex');
      writeFileSync(recordPath, JSON.stringify({
        ...seqKey,
        version: 1,
        nonIdempotentSequence: {
          fingerprint: legacyFp,
          target: 'doc:comment-1',
          stepCount: 2,
          completedSteps: 1,
          sentAtMs: Date.now(),
        },
      }), { mode: 0o600 });

      // Without the legacy serialization the v2 identity is rejected as a
      // different sequence (R15 documentSequenceResumeRejected).
      const freshLedger = new TurnSendLedger(root);
      await expect(freshLedger.executeNonIdempotentSequence(
        seqKey, 'final', newIdentity, 2, async () => {}, 'doc:comment-1',
      )).rejects.toThrow(/另一组文档评论分块/);

      // With the legacy base the resume continues at chunk 2 only and completes.
      const called: number[] = [];
      const result = await ledger.executeNonIdempotentSequence(
        seqKey, 'final', newIdentity, 2,
        async (index) => { called.push(index); },
        'doc:comment-1',
        { legacyRenderedContent: legacyIdentity },
      );
      expect(called).toEqual([1]);
      expect(result).toMatchObject({ messageId: 'doc:comment-1', replayed: false });
      expect(ledger.read(seqKey)?.final?.messageId).toBe('doc:comment-1');
      // The completed sequence checkpoint is retained (existing behavior); a
      // subsequent replay is served from the final, not re-running chunks.
      expect(ledger.read(seqKey)?.nonIdempotentSequence?.completedSteps).toBe(2);
      const replay = await ledger.executeNonIdempotentSequence(
        seqKey, 'final', newIdentity, 2, async () => { throw new Error('must not re-run'); },
        'doc:comment-1',
        { legacyRenderedContent: legacyIdentity },
      );
      expect(replay).toMatchObject({ messageId: 'doc:comment-1', replayed: true });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('keeps matchedLegacy across repeated replays after a legacy publication recovery', async () => {
    // R17 (R16 second-replay takeover): the first legacy-publication recovery
    // must anchor the recovered final to the legacy fingerprint so every later
    // identical retry keeps returning matchedLegacy; the CLI then never writes
    // a provenance owner for the upgrade-era old card on any retry.
    const root = mkdtempSync(join(tmpdir(), 'ledger-legacy-sticky-'));
    try {
      const ledger = new TurnSendLedger(root);
      const legacyIdentity = JSON.stringify({ version: 1, content: 'old plugin card' });
      const newIdentity = JSON.stringify({ version: 2, content: 'old plugin card', pluginCardActionId: 'plugin-b' });
      const legacyFp = createHash('sha256').update(legacyIdentity).digest('hex');

      // Upgrade-era in-flight publication with a lost response.
      await expect(ledger.execute(key, 'final', legacyIdentity, async () => {
        throw new Error('response lost');
      }, { fenced: true })).rejects.toThrow('response lost');

      // First recovery (the R16 path): reuses the provider UUID, returns the
      // old message and flags legacy grounding.
      const firstDispatch = vi.fn(async () => 'om_old_card');
      const first = await ledger.execute(key, 'final', newIdentity, firstDispatch, {
        fenced: true,
        legacyRenderedContent: legacyIdentity,
      });
      expect(first).toMatchObject({ messageId: 'om_old_card', replayed: false, matchedLegacy: true });
      expect(firstDispatch).toHaveBeenCalledOnce();
      // The recovered final is anchored to the legacy fingerprint.
      expect(ledger.read(key)?.final?.fingerprint).toBe(legacyFp);

      // Second identical retry through the early replay gate must still be a
      // legacy match (not a current match that drops the flag).
      const secondReplay = await ledger.replayOrThrow(key, 'final', newIdentity, legacyIdentity);
      expect(secondReplay).toMatchObject({ messageId: 'om_old_card', replayed: true, matchedLegacy: true });

      // And through execute's final-replay branch no dispatch runs and the
      // legacy flag persists.
      const secondDispatch = vi.fn(async () => 'om_should_not');
      const second = await ledger.execute(key, 'final', newIdentity, secondDispatch, {
        legacyRenderedContent: legacyIdentity,
      });
      expect(second).toMatchObject({ messageId: 'om_old_card', replayed: true, matchedLegacy: true });
      expect(secondDispatch).not.toHaveBeenCalled();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('keeps distinct provider UUIDs for different plugin requests even with the legacy base supplied', async () => {
    // R20 (R19 providerUuidCollision): deriving the fallback Feishu UUID from
    // the plugin-stripped v1 legacy base for EVERY send collapsed A/B requests
    // to one idempotency key. New requests keep the current plugin-aware
    // identity; legacy UUID reuse is only via a persisted publication UUID
    // (covered by the legacy publication recovery test).
    const root = mkdtempSync(join(tmpdir(), 'ledger-uuid-ab-'));
    try {
      const ledger = new TurnSendLedger(root);
      const uuidKey = { ...key, turnId: 'turn_uuid_ab' };
      const identityBase = {
        content: 'same card',
        destination: { mode: 'lark-im', larkAppId: 'cli_test', sessionId: 'session_test', chatId: 'oc_1' },
        addressing: { mentions: [] },
        presentation: { customCard: true },
        controls: {},
        attachments: { images: [], files: [], videos: [] },
      };
      const idA = buildTurnRequestIdentity({ ...identityBase, pluginCardActionId: 'plugin-a' });
      const idB = buildTurnRequestIdentity({ ...identityBase, pluginCardActionId: 'plugin-b' });
      const legacyBase = buildLegacyTurnRequestIdentity({ ...identityBase, pluginCardActionId: 'plugin-a' });

      const dispatchA = vi.fn(async () => 'om_a');
      await ledger.execute(uuidKey, 'final', idA, dispatchA, { fenced: true, legacyRenderedContent: legacyBase });
      const uuidA = dispatchA.mock.calls[0]?.[0] as string;
      expect(uuidA).toMatch(/^bts_[0-9a-f]{32}$/);

      // Receipt loss removes the fence record; B is a fresh execute.
      rmSync(ledger.recordPath(uuidKey), { force: true });
      const dispatchB = vi.fn(async () => 'om_b');
      await ledger.execute(uuidKey, 'final', idB, dispatchB, { fenced: true, legacyRenderedContent: legacyBase });
      const uuidB = dispatchB.mock.calls[0]?.[0] as string;
      expect(uuidB).toMatch(/^bts_[0-9a-f]{32}$/);
      expect(uuidB).not.toBe(uuidA);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
