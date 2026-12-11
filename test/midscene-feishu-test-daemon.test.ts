import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  readDmModeViaDaemon,
  readGroupModeViaDaemon,
  restoreDmModeViaDaemon,
  restoreGroupModeViaDaemon,
  testBotLarkAppIds,
  type FeishuTestDaemonDeps,
} from './e2e-browser/feishu-test-daemon.js';

const originalStartDaemon = process.env.BOTMUX_START_DAEMON;

afterEach(() => {
  if (originalStartDaemon === undefined) delete process.env.BOTMUX_START_DAEMON;
  else process.env.BOTMUX_START_DAEMON = originalStartDaemon;
});

function fakeDeps(fetchImpl?: (port: number, path: string, init: RequestInit) => Promise<Response>) {
  const fetch = vi.fn(fetchImpl ?? (async () => new Response('{"ok":true}', { status: 200 })));
  const deps: FeishuTestDaemonDeps = {
    daemons: () => [{
      larkAppId: 'cli_claude', ipcPort: 17950, botName: '[Botmux]Claude', cliId: 'claude-code',
    }],
    configs: () => [],
    fetch,
  };
  return { deps, fetch };
}

describe('local daemon chat-mode tools', () => {
  it('reads and restores the DM baseline through the bound Bot daemon', async () => {
    const { deps, fetch } = fakeDeps(async (_port, path) => new Response(JSON.stringify(
      path === '/api/bot-default-oncall' ? { p2pMode: 'thread' } : { ok: true, p2pMode: 'chat' },
    )));
    await expect(readDmModeViaDaemon('Claude', deps)).resolves.toBe('new-topic');
    await restoreDmModeViaDaemon('Claude', 'chat', deps);
    expect(fetch.mock.calls[1]).toMatchObject([
      17950,
      '/api/bot-p2p-mode',
      { method: 'PUT', body: JSON.stringify({ p2pMode: 'chat' }) },
    ]);
  });

  it('reads both group baselines and restores their exact per-chat routes', async () => {
    const group = 'E2E regular group';
    const { deps, fetch } = fakeDeps(async (_port, path) => {
      if (path === '/api/groups') return new Response(JSON.stringify({ chats: [{
        chatId: 'oc_test', name: group,
        replyMode: { effective: 'shared' }, mentionMode: 'ambient',
      }] }));
      return new Response(JSON.stringify({ ok: true }));
    });
    await expect(readGroupModeViaDaemon('Claude', group, 'reply', deps)).resolves.toBe('shared');
    await expect(readGroupModeViaDaemon('Claude', group, 'mention', deps)).resolves.toBe('ambient');
    await restoreGroupModeViaDaemon('Claude', group, 'reply', 'topic', deps);
    await restoreGroupModeViaDaemon('Claude', group, 'mention', 'always', deps);
    expect(fetch.mock.calls.at(-2)?.[1]).toBe('/api/group-reply-mode/oc_test');
    expect(fetch.mock.calls.at(-2)?.[2]).toMatchObject({ body: '{"mode":"topic"}' });
    expect(fetch.mock.calls.at(-1)?.[1]).toBe('/api/group-mention-mode/oc_test');
    expect(fetch.mock.calls.at(-1)?.[2]).toMatchObject({ body: '{"mode":"always"}' });
  });

  it('fails closed on an ambiguous same-CLI daemon instead of changing another Bot', async () => {
    const { deps, fetch } = fakeDeps();
    deps.daemons = () => [
      { larkAppId: 'cli_a', ipcPort: 1, cliId: 'claude-code' },
      { larkAppId: 'cli_b', ipcPort: 2, cliId: 'claude-code' },
    ];
    await expect(readDmModeViaDaemon('Claude', deps)).rejects.toThrow(/found 2/);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('surfaces daemon business failures and selects only non-api-only test Bot credentials', async () => {
    const { deps } = fakeDeps(async () => new Response('{"ok":false,"error":"write_failed"}', { status: 500 }));
    await expect(restoreDmModeViaDaemon('Claude', 'chat', deps)).rejects.toThrow(/write_failed/);

    process.env.BOTMUX_START_DAEMON = '0';
    deps.configs = () => [
      { larkAppId: 'cli_named', larkAppSecret: 'x', displayName: 'Claude', cliId: 'claude-code' },
      { larkAppId: 'local_other', larkAppSecret: '', cliId: 'claude-code', apiOnly: true },
    ] as any;
    expect(testBotLarkAppIds('Claude', deps)).toEqual(['cli_named']);
  });
});
