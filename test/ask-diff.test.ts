import { createHash } from 'node:crypto';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { parseAskBody } from '../src/core/ask-api.js';
import {
  _resetForTest, explicitAskSnapshot, findPendingAskByAnchor, invalidateExplicitAsk,
  listPendingAsksByAnchor, registerHostAsk, restorePersistedAsks, setAskPersistStore,
  setCanTalkChecker, setCardDispatcher, submitAskFromDesktop, submitCustomReply,
} from '../src/core/ask-broker.js';
import { explicitAskRecoveryRequest } from '../src/core/explicit-ask-continuation.js';
import { createAskPersistStore } from '../src/core/ask-persist-store.js';
import { createLarkAskCardDispatcher } from '../src/im/lark/ask-card.js';

const diff = '--- a/demo\n+++ b/demo\n@@ -1 +1 @@\n-old\n+' + 'x'.repeat(4096) + 'tail\n';
const raw = {
  larkAppId: 'cli_test', chatId: 'oc_demo', rootMessageId: 'om_demo', sessionId: 's_demo',
  originKind: 'explicit', requestId: 'review-1', timeoutMs: 60_000, noWait: true,
  options: [{ key: 'y', label: 'Yes' }, { key: 'n', label: 'No' }], prompt: 'Review?', diff,
};
const anchor = { ...raw, anchor: raw.rootMessageId };
const input = { ...raw, originKind: 'host_explicit', questions: [
  { prompt: raw.prompt, multiSelect: false, options: raw.options, diff },
] };

describe('explicit --diff delivery', () => {
  let dir: string;
  const upload = vi.fn(async () => 'file_key');
  const reply = vi.fn(async (..._args: unknown[]) => 'om_receipt');
  function wire() {
    setCanTalkChecker(() => true);
    setAskPersistStore(createAskPersistStore(dir));
    setCardDispatcher(createLarkAskCardDispatcher({
      uploadFile: upload, replyMessage: reply, updateMessage: async () => undefined,
    }));
  }
  beforeEach(() => {
    vi.useFakeTimers();
    dir = mkdtempSync(join(tmpdir(), 'ask-diff-'));
    wire();
  });
  afterEach(() => {
    _resetForTest();
    vi.clearAllMocks();
    vi.useRealTimers();
    rmSync(dir, { recursive: true, force: true });
  });

  it('normalizes only explicit requests and binds the complete patch to the request after a restart', async () => {
    expect(parseAskBody(raw)).toMatchObject({ questions: input.questions });
    expect(parseAskBody({ ...raw, noWait: false, originKind: 'hook' })).toHaveProperty('error');
    expect(parseAskBody({ ...raw, diff: diff.repeat(64) })).toHaveProperty('error');
    void registerHostAsk(input);
    await vi.advanceTimersByTimeAsync(0);
    _resetForTest();
    wire();
    expect(restorePersistedAsks(Date.now(), raw.larkAppId)).toBe(1);
    expect(explicitAskSnapshot(input)?.questions[0]?.diff).toEqual(diff);
    await expect(registerHostAsk({ ...input, questions: [{ ...input.questions[0]!, diff: diff.replace('tail', 'other') }] }))
      .resolves.toMatchObject({ kind: 'invalidated' });
  });

  it('keeps the revision digest but omits the patch from the recovery turn', () => {
    const request = explicitAskRecoveryRequest({ version: 1, input }, 'review', 'group');
    expect(request.envelope.payload).toMatchObject({
      questions: [{ prompt: raw.prompt, diffSha256: createHash('sha256').update(diff).digest('hex') }],
    });
    expect(JSON.stringify(request)).not.toContain('x'.repeat(4096));
  });

  it('only accepts text after the review was delivered', async () => {
    let release!: (key: string) => void;
    upload.mockImplementationOnce(() => new Promise<string>(resolve => { release = resolve; }));
    const waiting = registerHostAsk(input);
    await vi.advanceTimersByTimeAsync(0);
    const askId = explicitAskSnapshot(input)!.askId;
    const answer = { askId, by: 'ou_test', text: 'ok' };
    expect(findPendingAskByAnchor(anchor)).toBeUndefined();
    expect(listPendingAsksByAnchor(anchor)).toEqual([]);
    expect(submitCustomReply(answer)).toBe('stale');
    release('key');
    // The delivery chain spans several awaits. Vitest's advance drains the whole
    // microtask chain, but Bun's shim only drains one round per call, so yield
    // until the card is recorded delivered (same assertion on both engines).
    for (let i = 0; i < 100 && findPendingAskByAnchor(anchor) === undefined; i++) {
      await Promise.resolve();
    }
    expect(findPendingAskByAnchor(anchor)?.askId).toBe(askId);
    expect(submitAskFromDesktop({ askId, selections: [['y']] })).not.toBe('accepted');
    expect(submitCustomReply(answer)).toBe('accepted');
    await expect(waiting).resolves.toMatchObject({ kind: 'answered', comment: 'ok' });
  });

  it.each(['upload', 'file'])('stops delivery when revoked during %s', async stage => {
    let release!: (value: string) => void;
    const hold = () => new Promise<string>(resolve => { release = resolve; });
    if (stage === 'upload') upload.mockImplementationOnce(hold);
    else reply.mockImplementationOnce(hold);
    const waiting = registerHostAsk(input);
    await vi.advanceTimersByTimeAsync(0);
    invalidateExplicitAsk(input, 'withdrawn');
    await expect(waiting).resolves.toMatchObject({ kind: 'invalidated' });
    release('receipt');
    await vi.advanceTimersByTimeAsync(0);
    expect(reply.mock.calls.map(c => c[3])).toEqual(stage === 'upload' ? [] : ['file']);
  });

  it('stamps diff records at schema v3 so an older build restores them as unreadable', async () => {
    const waitingDiff = registerHostAsk(input);
    const plain = {
      ...input, requestId: 'plain-1',
      questions: [{ prompt: 'plain?', multiSelect: false, options: input.options }],
    };
    const waitingPlain = registerHostAsk(plain);
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(0);
    const records = readdirSync(dir)
      .filter(name => name.endsWith('.json'))
      .map(name => JSON.parse(readFileSync(join(dir, name), 'utf8')) as { requestId: string; v: number });
    const diffRecord = records.find(r => r.requestId === 'review-1');
    const plainRecord = records.find(r => r.requestId === 'plain-1');
    expect(diffRecord?.v).toBe(3);
    expect(plainRecord?.v).toBe(2);
    // The pre-diff build's restore gate accepts exactly v === 2: a v3 diff
    // record is reaped rather than revived as a patch-less approval card.
    expect(diffRecord?.v === 2).toBe(false);
    expect(plainRecord?.v === 2).toBe(true);
    // This build still restores both versions.
    expect(createAskPersistStore(dir).list()).toHaveLength(2);
    invalidateExplicitAsk(input, 'withdrawn');
    invalidateExplicitAsk(plain, 'withdrawn');
    await Promise.allSettled([waitingDiff, waitingPlain]);
  });
});
