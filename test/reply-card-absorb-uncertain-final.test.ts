import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, promises as fsp, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DaemonSession } from '../src/core/types.js';
import { config } from '../src/config.js';
import { __testOnly_resetLarkGate } from '../src/im/lark/api-gate.js';
import { __testOnlyDrainTurnReplyTools, updateTurnReplyCard } from '../src/core/turn-reply-card.js';
import { replyMessage } from '../src/im/lark/client.js';
import { LarkApiError } from '../src/im/lark/lark-errors.js';
import { TurnReplyCardStore } from '../src/services/turn-reply-card.js';
import { buildCanonicalFinalReplyCard } from '../src/im/lark/md-card.js';
import { hasPriorUncertainCardAttempt } from '../src/im/lark/card-text-fallback.js';

const { getBotMock, getBotClientMock } = vi.hoisted(() => ({ getBotMock: vi.fn(), getBotClientMock: vi.fn() }));

vi.mock('../src/bot-registry.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/bot-registry.js')>();
  return {
    ...actual,
    getBot: (...args: unknown[]) => getBotMock(...args),
    getBotClient: (...args: unknown[]) => getBotClientMock(...args),
    getAllBots: () => [],
  };
});
vi.mock('../src/core/cost-calculator.js', () => ({
  getSessionUsageSnapshot: vi.fn(() => ({ context: null, tokens: null })),
}));
vi.mock('../src/services/group-context-runtime.js', () => ({ observePublishedGroupMessage: vi.fn() }));

describe('absorbPendingTools keeps final PATCH commit uncertainty', () => {
  const savedDataDir = config.session.dataDir;
  let dir: string;
  let patchImpl: () => Promise<unknown>;

  const yieldIo = async () => {
    await new Promise(resolve => setImmediate(resolve));
    await fsp.stat(dir).catch(() => undefined);
  };
  const settleIo = async (ticks = 20) => {
    for (let i = 0; i < ticks; i++) await yieldIo();
  };

  beforeEach(() => {
    vi.useRealTimers();
    __testOnly_resetLarkGate();
    dir = mkdtempSync(join(tmpdir(), 'absorb-final-uncertain-'));
    config.session.dataDir = dir;
    patchImpl = async () => ({ code: 0, data: { update_time: '1' } });
    getBotMock.mockImplementation(() => ({
      config: { larkAppId: 'app', cliId: 'claude-code', replyCardMode: 'unified' },
      botOpenId: 'ou_bot',
      botName: 'TestBot',
    }));
    getBotClientMock.mockImplementation(() => ({
      im: {
        v1: {
          message: {
            reply: vi.fn(async () => ({ code: 0, data: { message_id: 'om_card', chat_id: 'oc_x', root_id: 'om_root' } })),
            create: vi.fn(async () => ({ code: 0, data: { message_id: 'om_card', chat_id: 'oc_x' } })),
            patch: vi.fn(async () => patchImpl()),
          },
        },
      },
    }));
  });

  afterEach(async () => {
    await __testOnlyDrainTurnReplyTools().catch(() => undefined);
    __testOnly_resetLarkGate();
    vi.useRealTimers();
    config.session.dataDir = savedDataDir;
    await rmSync(dir, { recursive: true, force: true });
    vi.clearAllMocks();
  });

  it('persists finalPatchMayHaveCommitted when absorbing an unresolved final PATCH and marks the later clean 230099', async () => {
    const ds = {
      larkAppId: 'app', chatId: 'oc_x', chatType: 'group', scope: 'thread', currentTurnId: 'om_turn',
      session: {
        sessionId: 'sid', larkAppId: 'app', chatId: 'oc_x', rootMessageId: 'om_root',
        status: 'active', cliId: 'claude-code', backendType: 'tmux', workerGeneration: 1,
      },
    } as DaemonSession;
    const send = (body: string, msgType: string, uuid: string, beforeWrite: () => void, opts?: { maxRateLimitRetries?: number }) =>
      replyMessage('app', 'om_root', body, msgType, true, uuid, { chatId: 'oc_x', sessionId: 'sid' }, { beforeWrite, ...opts });

    const finalCard = buildCanonicalFinalReplyCard({ markdown: 'MAIN_FINAL' });
    await updateTurnReplyCard(ds, 'om_turn', { kind: 'start' }, send);
    await updateTurnReplyCard(ds, 'om_turn', { kind: 'final', text: 'MAIN_FINAL', card: finalCard, source: 'bridge' }, send);
    await updateTurnReplyCard(ds, 'om_turn', { kind: 'terminal', phase: 'completed' }, send);
    await settleIo();

    const store = new TurnReplyCardStore(dir);
    const key = { larkAppId: 'app', sessionId: 'sid', turnId: 'om_turn' };
    const before = store.read(key)!;
    // Durable half-step left by a final PATCH whose provider result was unknown.
    (store as unknown as { write(k: object, r: typeof before): void }).write(key, {
      ...before,
      pendingPatch: { content: before.lastCard!, final: true },
    });

    ds.cotHeldForBackground = { turnId: 'om_turn' };
    const absorbed = await store.absorbPendingTools(key, {
      tools: [{ id: 'bg1', name: 'Bash', args: '{}', subject: 'BG_AFTER_UNCERTAIN_FINAL' }],
      activity: [{ kind: 'tool', id: 'bg1' }],
      allowWhileTerminal: true,
    });
    expect(absorbed).toBe(true);
    const absorbedRecord = store.read(key)!;
    expect(absorbedRecord.pendingPatch).toBeUndefined();
    expect(absorbedRecord.finalPatchMayHaveCommitted).toBe(true);

    // A later authoritative final retry receives a definite content rejection.
    patchImpl = async () => {
      throw new LarkApiError('Failed to update message: card content rejected (code: 230099)', 230099, 'card rejected');
    };
    const error = await updateTurnReplyCard(ds, 'om_turn', {
      kind: 'final', text: 'MAIN_FINAL', card: finalCard, source: 'bridge',
    }, send).catch((caught: unknown) => caught);

    // The worker gates plain-text fallback on this marker; without it a clean
    // 230099 could mint a second answer UUID after the earlier final may have
    // already committed.
    expect(hasPriorUncertainCardAttempt(error)).toBe(true);
  });
});
