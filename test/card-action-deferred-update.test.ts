import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import ts from 'typescript';
import { describe, expect, it, vi } from 'vitest';
import { peekCardSnapshotRevision, peekCardSnapshotWriteRevision, recordCardSnapshot, recordResolvedCardSnapshot } from '../src/dashboard/session-history-card-cache.js';

function loadDispatcherSeams(options: { generationLimit?: number } = {}): {
  shapeCardActionResult: (result: any) => any;
  patchTimedOutCardActionResult: (appId: string, data: any, shapedResult: any, clickGeneration?: number) => Promise<void>;
  claimCardActionResultGeneration: (appId: string, data: any, clickGeneration: number) => void;
  cardActionResultSuperseded: (appId: string, data: any, clickGeneration: number) => boolean;
  calls: {
    token: ReturnType<typeof vi.fn>;
    patch: ReturnType<typeof vi.fn>;
    warn: ReturnType<typeof vi.fn>;
  };
} {
  const parsed = ts.createSourceFile(
    'event-dispatcher.ts',
    readFileSync(join(process.cwd(), 'src/im/lark/event-dispatcher.ts'), 'utf8'),
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TS,
  );
  const names = [
    'shapeCardActionResult',
    'patchTimedOutCardActionResult',
    'serializeRawCardForPatch',
    'cardActionMessageId',
    'cardActionResultSuperseded',
    'claimCardActionResultGeneration',
    'cardActionToken',
    'cardActionOperatorOpenId',
    'delayedUpdateCardFromRaw',
    'cardActionPatchErrorDetail',
    'updateClickedCardByToken',
  ];
  const printer = ts.createPrinter();
  const declarations = names.map(name => {
    const declaration = parsed.statements.find(node => ts.isFunctionDeclaration(node) && node.name?.text === name);
    if (!declaration) throw new Error(`Missing dispatcher seam: ${name}`);
    return printer.printNode(ts.EmitHint.Unspecified, declaration, parsed);
  });
  const code = ts.transpileModule(declarations.join('\n'), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None },
  }).outputText;
  const calls = {
    token: vi.fn(async () => undefined),
    patch: vi.fn(async () => undefined),
    warn: vi.fn(),
    commitRebind: vi.fn(),
    rollbackRebind: vi.fn(),
  };
  const scope: Record<string, unknown> = {
    updateInteractiveCardByToken: calls.token,
    updateMessage: calls.patch,
    logger: { warn: calls.warn },
    extractLarkErrorShape: (err: unknown) => ({ message: err instanceof Error ? err.message : String(err) }),
    getLarkGatePriorAttemptErrors: (err: unknown) => (err as { gatePriorAttempts?: unknown[] })?.gatePriorAttempts ?? [],
    latestCardUpdates: new Map(),
    latestCardResultGenerations: new Map(),
    latestCardResultGenerationFloor: 0,
    latestAppliedCardGenerations: new Map(),
    latestAppliedCardGenerationFloor: 0,
    CARD_RESULT_GENERATION_LIMIT: options.generationLimit ?? 1_024,
    CARD_ACK_REBIND: Symbol('card-ack-rebind'),
    CARD_ACTION_LOCK_RETRY_MS: 20,
    peekCardSnapshotRevision,
    peekCardSnapshotWriteRevision,
    commitStagedCardRebind: calls.commitRebind,
    rollbackStagedCardRebind: calls.rollbackRebind,
  };
  const proxy = new Proxy(scope, {
    has: (_target, key) => key !== Symbol.unscopables,
    get: (target, key) => key in target ? target[key as string] : (globalThis as any)[key],
  });
  const seams = new Function('scope', `with (scope) { ${code}; return { shapeCardActionResult, patchTimedOutCardActionResult, claimCardActionResultGeneration, cardActionResultSuperseded }; }`)(proxy) as {
    shapeCardActionResult: (result: any) => any;
    patchTimedOutCardActionResult: (appId: string, data: any, shapedResult: any, clickGeneration?: number) => Promise<void>;
    claimCardActionResultGeneration: (appId: string, data: any, clickGeneration: number) => void;
    cardActionResultSuperseded: (appId: string, data: any, clickGeneration: number) => boolean;
  };
  return { ...seams, calls };
}

const click = {
  token: 'callback-token',
  message_id: 'om_message',
};

describe('card action deferred update routing', () => {
  it('converts shaped card responses to deferredCard', () => {
    const { shapeCardActionResult } = loadDispatcherSeams();
    expect(shapeCardActionResult({ toast: { type: 'success', content: 'ok' }, card: { type: 'raw', data: { schema: '2.0' } } }))
      .toEqual({ toast: { type: 'success', content: 'ok' }, deferredCard: { type: 'raw', data: { schema: '2.0' } } });
  });

  it('uses token delayed update for template cards', async () => {
    const seams = loadDispatcherSeams();
    const card = { card: { type: 'template', data: { template_id: 'tpl' } } };
    await seams.patchTimedOutCardActionResult('app', click, { deferredCard: { type: 'raw', data: card } });
    expect(seams.calls.token).toHaveBeenCalledWith('app', 'callback-token', card.card);
    expect(seams.calls.patch).not.toHaveBeenCalled();
  });

  it('uses token delayed update for Card 2.0', async () => {
    const seams = loadDispatcherSeams();
    const card = { schema: '2.0', body: { elements: [] } };
    await seams.patchTimedOutCardActionResult('app', click, { deferredCard: { type: 'raw', data: card } });
    expect(seams.calls.token).toHaveBeenCalledWith('app', 'callback-token', card);
    expect(seams.calls.patch).not.toHaveBeenCalled();
  });

  it('uses token delayed update for shared Card 1.0 without narrowing its audience', async () => {
    const seams = loadDispatcherSeams();
    const card = { config: { update_multi: true }, elements: [] };
    await seams.patchTimedOutCardActionResult('app', click, { deferredCard: { type: 'raw', data: card } });
    expect(seams.calls.token).toHaveBeenCalledWith('app', 'callback-token', card);
    expect(seams.calls.patch).not.toHaveBeenCalled();
  });

  it('does not issue a generic message.patch fallback after a token failure', async () => {
    const seams = loadDispatcherSeams();
    seams.calls.token.mockRejectedValueOnce(new Error('token failed'));
    const card = { schema: '2.0', config: { update_multi: true }, body: { elements: [] } };
    await expect(seams.patchTimedOutCardActionResult('app', click, { deferredCard: { type: 'raw', data: card } }))
      .rejects.toThrow('token failed');
    expect(seams.calls.token).toHaveBeenCalled();
    expect(seams.calls.patch).not.toHaveBeenCalled();
  });

  it('fails closed when bounded result-generation metadata is evicted', () => {
    const seams = loadDispatcherSeams({ generationLimit: 2 });
    const target = { context: { open_message_id: 'om_generation_eviction' } };
    seams.claimCardActionResultGeneration('app', target, 2);
    seams.claimCardActionResultGeneration('app', { context: { open_message_id: 'om_other_3' } }, 3);
    seams.claimCardActionResultGeneration('app', { context: { open_message_id: 'om_other_4' } }, 4);

    expect(seams.cardActionResultSuperseded('app', target, 1)).toBe(true);
    expect(seams.cardActionResultSuperseded('app', target, 2)).toBe(false);
    expect(seams.cardActionResultSuperseded('app', {
      context: { open_message_id: 'om_fresh_5' },
    }, 5)).toBe(false);
  });

  it('rolls back a staged rebind when the result is superseded before any update', async () => {
    const seams = loadDispatcherSeams();
    const data = { ...click, context: { open_message_id: 'om_superseded_rebind' } };
    seams.claimCardActionResultGeneration('app', data, 2);

    await expect(seams.patchTimedOutCardActionResult('app', data, {
      deferredCard: {
        type: 'raw', data: { schema: '2.0', body: { elements: [] } }, provenanceRebindToken: 'prb_superseded',
      },
    }, 1)).rejects.toThrow('superseded');
    expect((seams.calls as any).rollbackRebind).toHaveBeenCalledWith('prb_superseded');
    expect(seams.calls.token).not.toHaveBeenCalled();
    expect(seams.calls.patch).not.toHaveBeenCalled();
  });

  it('retries once when Lark still holds the click lock, then commits the rebind', async () => {
    const seams = loadDispatcherSeams();
    seams.calls.token.mockRejectedValueOnce(new Error('msg: [card action is lock], code: 11310'));
    const card = { schema: '2.0', body: { elements: [] } };
    await seams.patchTimedOutCardActionResult('app', click, {
      deferredCard: { type: 'raw', data: card, provenanceRebindToken: 'prb_lock' },
    });
    expect(seams.calls.token.mock.calls).toEqual([
      ['app', 'callback-token', card],
      ['app', 'callback-token', card, { singleAttempt: true }],
    ]);
    expect((seams.calls as any).commitRebind).toHaveBeenCalledWith('prb_lock');
    expect((seams.calls as any).rollbackRebind).not.toHaveBeenCalled();
  });

  it('does not cancel the lock retry for a resolved-only Dashboard history backfill', async () => {
    const seams = loadDispatcherSeams();
    seams.calls.token.mockRejectedValueOnce(new Error('msg: [card action is lock], code: 11310'));
    const messageId = 'om_history_backfill_during_lock';
    const data = { ...click, context: { open_message_id: messageId } };
    const card = { schema: '2.0', body: { elements: [] } };

    vi.useFakeTimers();
    try {
      const pending = seams.patchTimedOutCardActionResult('app', data, {
        deferredCard: { type: 'raw', data: card },
      }).then(() => undefined as unknown, err => err as unknown);
      await vi.advanceTimersByTimeAsync(0);
      expect(seams.calls.token).toHaveBeenCalledTimes(1);

      const expectedRevision = peekCardSnapshotRevision(messageId);
      expect(recordResolvedCardSnapshot(messageId, JSON.stringify({
        schema: '2.0', body: { elements: [{ tag: 'markdown', content: 'history' }] },
      }), { messageUpdateTime: 100 }, expectedRevision)).toBe(true);
      expect(peekCardSnapshotRevision(messageId)).not.toBe(expectedRevision);

      await vi.advanceTimersByTimeAsync(20);
      expect(await pending).toBeUndefined();
      expect(seams.calls.token).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('still cancels the lock retry when resolved history observes a newer remote version', async () => {
    const seams = loadDispatcherSeams();
    seams.calls.token.mockRejectedValueOnce(new Error('msg: [card action is lock], code: 11310'));
    const messageId = 'om_newer_remote_version_during_lock';
    const data = { ...click, context: { open_message_id: messageId } };
    recordCardSnapshot(messageId, JSON.stringify({
      schema: '2.0', body: { elements: [{ tag: 'markdown', content: 'v1' }] },
    }), { messageUpdateTime: 100 });

    vi.useFakeTimers();
    try {
      const pending = seams.patchTimedOutCardActionResult('app', data, {
        deferredCard: { type: 'raw', data: { schema: '2.0', body: { elements: [] } } },
      }).then(() => undefined as unknown, err => err as unknown);
      await vi.advanceTimersByTimeAsync(0);
      expect(seams.calls.token).toHaveBeenCalledTimes(1);

      const expectedRevision = peekCardSnapshotRevision(messageId);
      expect(recordResolvedCardSnapshot(messageId, JSON.stringify({
        schema: '2.0', body: { elements: [{ tag: 'markdown', content: 'v2' }] },
      }), { messageUpdateTime: 200 }, expectedRevision)).toBe(true);

      await vi.advanceTimersByTimeAsync(20);
      expect(await pending).toBeInstanceOf(Error);
      expect(seams.calls.token).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('gives up after the second lock refusal, and never retries another 11310', async () => {
    for (const [message, attempts] of [['msg: [card action is lock], code: 11310', 2], ['code: 11310 name duplicate', 1]] as const) {
      const seams = loadDispatcherSeams();
      seams.calls.token.mockRejectedValue(new Error(message));
      await expect(seams.patchTimedOutCardActionResult('app', click, {
        deferredCard: { type: 'raw', data: { schema: '2.0', body: { elements: [] } } },
      })).rejects.toThrow('11310');
      expect(seams.calls.token).toHaveBeenCalledTimes(attempts);
    }
  });

  it('does not add an outer retry when the gate already retried before reporting the lock', async () => {
    const seams = loadDispatcherSeams();
    const lockAfterRetry = Object.assign(new Error('msg: [card action is lock], code: 11310'), {
      gatePriorAttempts: [new Error('HTTP 429')],
    });
    seams.calls.token.mockRejectedValue(lockAfterRetry);

    await expect(seams.patchTimedOutCardActionResult('app', click, {
      deferredCard: { type: 'raw', data: { schema: '2.0', body: { elements: [] } } },
    })).rejects.toThrow('card action is lock');
    expect(seams.calls.token).toHaveBeenCalledTimes(1);
  });

  it('drops the retry when a later click has already updated the card', async () => {
    const seams = loadDispatcherSeams();
    seams.calls.token.mockRejectedValueOnce(new Error('msg: [card action is lock], code: 11310'));
    const update = (token: string, title: string) => seams.patchTimedOutCardActionResult('app', { ...click, token }, {
      deferredCard: { type: 'raw', data: { schema: '2.0', title } },
    });
    const first = expect(update('t1', 'old')).rejects.toThrow('card action is lock');
    await update('t2', 'new').catch(() => undefined);
    await first;
    expect(seams.calls.token.mock.calls.map(([, token]) => token)).toEqual(['t1', 't2']);
  });

  it('commits a staged cross-plugin rebind only after the token update succeeds (P2-4)', async () => {
    const seams = loadDispatcherSeams();
    const card = { schema: '2.0', body: { elements: [{ tag: 'button' }] } };
    await seams.patchTimedOutCardActionResult('app', click, {
      deferredCard: { type: 'raw', data: card, provenanceRebindToken: 'prb_commit_ok' },
    });
    expect(seams.calls.token).toHaveBeenCalledOnce();
    expect((seams.calls as any).commitRebind).toHaveBeenCalledWith('prb_commit_ok');
    expect((seams.calls as any).rollbackRebind).not.toHaveBeenCalled();
  });

  it('rolls back a staged rebind when the token update fails (P2-4)', async () => {
    const seams = loadDispatcherSeams();
    seams.calls.token.mockRejectedValueOnce(new Error('simulated Lark token rejection'));
    const card = { schema: '2.0', body: { elements: [{ tag: 'button' }] } };
    await expect(seams.patchTimedOutCardActionResult('app', click, {
      deferredCard: { type: 'raw', data: card, provenanceRebindToken: 'prb_rollback' },
    })).rejects.toThrow('simulated Lark token rejection');
    expect((seams.calls as any).rollbackRebind).toHaveBeenCalledWith('prb_rollback');
    expect((seams.calls as any).commitRebind).not.toHaveBeenCalled();
  });
});
