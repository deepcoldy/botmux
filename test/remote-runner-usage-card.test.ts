import { describe, expect, it, vi } from 'vitest';
import * as registry from '../src/bot-registry.js';
import { buildStreamingCard } from '../src/im/lark/card-builder.js';
import type { DaemonSession } from '../src/core/types.js';

vi.mock('../src/bot-registry.js', async importOriginal => ({
  ...(await importOriginal<typeof import('../src/bot-registry.js')>()),
  resolveUsageDisplay: () => 'streaming',
}));

const { getDaemonStreamingCardUsageSnapshot, getDaemonReplyCardUsageSnapshot } = await import('../src/core/worker-pool.js');

function remoteSession(generation = 2): DaemonSession {
  return {
    larkAppId: 'cli_remote_usage',
    session: {
      sessionId: 'remote-usage-session',
      cliId: 'remote-runner',
      backendType: 'remote-runner',
      model: 'configured-model',
      remoteBackendState: {
        version: 1,
        provider: 'reference',
        generation: 2,
      },
      remoteRunnerUsage: {
        generation,
        snapshot: {
          context: { usedTokens: 7274, windowTokens: 258400, percentUsed: 2.815 },
          tokens: { in: 7230, out: 44 },
          turnTokens: { in: 7230, out: 44 },
          model: 'GPT-5.4',
          reasoningEffort: 'high',
        },
      },
    },
  } as unknown as DaemonSession;
}

describe('remote runner card usage', () => {
  it('uses the provider-native snapshot and observed runtime identity', () => {
    expect(getDaemonStreamingCardUsageSnapshot(remoteSession(), 'remote-runner'))
      .toMatchObject({
        context: { usedTokens: 7274, windowTokens: 258400, percentUsed: 2.815 },
        tokens: { in: 7230, out: 44 },
        turnTokens: { in: 7230, out: 44 },
        model: 'GPT-5.4',
        reasoningEffort: 'high',
      });
  });

  it('keeps the current remote identity in final replies with usage hidden', () => {
    expect(getDaemonReplyCardUsageSnapshot(remoteSession(), 'remote-runner')).toEqual({
      context: null, tokens: null, model: 'GPT-5.4', reasoningEffort: 'high',
    });
    expect(getDaemonReplyCardUsageSnapshot(remoteSession(1), 'remote-runner')).toEqual({
      context: null, tokens: null, model: 'configured-model',
    });
  });

  it('hides model information on the terminal status card while leaving usage visible', () => {
    const ds = remoteSession();
    const configuredBot = { config: { replyFooterModel: false } } as ReturnType<typeof registry.getBot>;
    const getBot = vi.spyOn(registry, 'getBot').mockReturnValue(configuredBot);
    try {
      const usage = getDaemonStreamingCardUsageSnapshot(ds, 'remote-runner');
      const card = buildStreamingCard(ds.session.sessionId, 'om_root', '', 'Active task', '', 'working', 'remote-runner', 'hidden',
        undefined, undefined, false, false, 'en', undefined, undefined, false, usage);
      expect(card).toContain('7.3K/258.4K');
      expect(card).not.toContain('GPT-5.4');
      expect(card).not.toContain('high');
      expect(getDaemonReplyCardUsageSnapshot(ds, 'remote-runner').model).toBe('GPT-5.4');
    } finally {
      getBot.mockRestore();
    }
  });

  it('ignores a snapshot from a stale remote generation', () => {
    const snapshot = getDaemonStreamingCardUsageSnapshot(remoteSession(1), 'remote-runner');
    expect(snapshot.context).toBeNull();
    expect(snapshot.tokens).toBeNull();
    expect(snapshot.model).toBe('configured-model');
  });
});
