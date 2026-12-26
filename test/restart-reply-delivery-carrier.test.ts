import { afterEach, describe, expect, it, vi } from 'vitest';
import { latestReplyDeliveryForRespawn } from '../src/core/worker-pool.js';
import * as botRegistry from '../src/bot-registry.js';
import type { DaemonSession } from '../src/core/types.js';

// Daemon-side carrier for `/restart`: the restart IPC brings the replyDelivery
// resolved from today's config, so the respawned CLI's prompt and the worker
// gate follow an edit made since the worker was forked.
describe('latestReplyDeliveryForRespawn (daemon-side carrier)', () => {
  afterEach(() => vi.restoreAllMocks());
  const makeSession = (cliId?: string): DaemonSession => ({
    larkAppId: 'cli_test',
    session: { sessionId: 's1', ...(cliId ? { cliId } : {}) },
  } as unknown as DaemonSession);
  const bot = (config: Record<string, unknown>) => {
    vi.spyOn(botRegistry, 'getBot').mockReturnValue({ config: { larkAppId: 'cli_test', ...config } } as any);
    vi.spyOn(botRegistry, 'resolveReplyDelivery').mockReturnValue(config.replyDelivery as any);
  };

  it('keeps isolated substitute finals on the transcript channel after restart', () => {
    bot({ cliId: 'codex-app', replyDelivery: 'send' });
    const ds = makeSession('codex-app');
    ds.session.substituteTranscriptDelivery = true;
    expect(latestReplyDeliveryForRespawn(ds)).toBe('transcript');
    expect(latestReplyDeliveryForRespawn(makeSession('codex-app'))).toBe('send');
  });

  it('follows the per-CLI default when unconfigured (send except doubao), and an explicit transcript once set', () => {
    bot({ cliId: 'claude-code' });
    expect(latestReplyDeliveryForRespawn(makeSession())).toBe('send');
    bot({ cliId: 'claude-code', replyDelivery: 'transcript' });
    expect(latestReplyDeliveryForRespawn(makeSession())).toBe('transcript');
    bot({ cliId: 'doubao' });
    expect(latestReplyDeliveryForRespawn(makeSession())).toBe('transcript');
  });

  it('resolves for the CLI frozen on the session, not the bot default CLI', () => {
    bot({ cliId: 'claude-code', replyDelivery: 'transcript' });
    expect(latestReplyDeliveryForRespawn(makeSession('antigravity'))).toBe('send');
  });

  it('uses the exact restart env, falling back to the old init env only when restart resolution is unavailable', () => {
    bot({ cliId: 'opencode', replyDelivery: 'transcript' });
    const ds = makeSession('opencode');
    (ds as any).session.sandbox = 'oncall';
    (ds as any).initConfig = { env: { XDG_DATA_HOME: `${process.env.HOME}/.local/share` } };
    expect(latestReplyDeliveryForRespawn(ds, {
      env: { XDG_DATA_HOME: '/custom/data' }, envUnset: [],
    })).toBe('send');
    expect(latestReplyDeliveryForRespawn(ds, (ds as any).initConfig)).toBe('transcript');
    (ds as any).initConfig.env.XDG_DATA_HOME = '/custom/data';
    // restartSessionEnvFields 的真实失败出口是 truthy 的 { env: undefined }，
    // 不是 undefined；也必须保留旧 init，而非重新读 live 环境。
    expect(latestReplyDeliveryForRespawn(ds, { env: undefined })).toBe('send');
  });

  it('returns undefined when the bot lookup throws (worker keeps its snapshot)', () => {
    vi.spyOn(botRegistry, 'getBot').mockImplementation(() => { throw new Error('bot_not_found'); });
    expect(latestReplyDeliveryForRespawn(makeSession())).toBeUndefined();
  });
});
