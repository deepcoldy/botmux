import { describe, expect, it } from 'vitest';
import { shouldWriteNow } from '../src/utils/input-gate.js';
import {
  inputForcesSerialTurn,
  mergeQueuedCliInput,
  pendingInputAllowsTypeAhead,
} from '../src/utils/pending-input-queue.js';

const caller = { requestUserOpenId: 'ou_owner', requestLarkAppId: 'app', senderType: 'user' as const };

describe('self-continue serial next-turn behavior', () => {
  it('disables type-ahead while the current turn is busy and releases only at prompt readiness', () => {
    const input = { content: 'continue', turnId: 'self:release-27', queueAfterActiveTurn: true as const, trustedCaller: caller };
    expect(inputForcesSerialTurn(input)).toBe(true);
    const supportsTypeAhead = pendingInputAllowsTypeAhead(true, false, input, false);
    expect(supportsTypeAhead).toBe(false);
    expect(shouldWriteNow({
      isPromptReady: false, isFlushing: false, supportsTypeAhead, awaitingFirstPrompt: false,
    })).toBe(false);
    expect(shouldWriteNow({
      isPromptReady: true, isFlushing: false, supportsTypeAhead, awaitingFirstPrompt: false,
    })).toBe(true);
  });

  it('does not merge a serial self-turn into a queued turn from the same principal', () => {
    const pending = [{ content: 'current queued work', turnId: 'om_current', trustedCaller: caller }];
    const before = structuredClone(pending);
    const merged = mergeQueuedCliInput(pending, {
      content: 'continue after terminal', turnId: 'self:release-27',
      queueAfterActiveTurn: true, trustedCaller: caller,
    });
    expect(merged).toBe(false);
    expect(pending).toEqual(before);
  });
});
