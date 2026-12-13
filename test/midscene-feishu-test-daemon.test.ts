import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  GroupIdentityError,
  GroupDaemonTransportError,
  readDmModeViaDaemon,
  readGroupModeViaDaemon,
  readGroupModeWithUiFallback,
  restoreDmModeViaDaemon,
  restoreGroupModeViaDaemon,
  restoreGroupModeWithUiFallback,
  testBotLarkAppIds,
  type FeishuTestDaemonDeps,
} from './e2e-browser/feishu-test-daemon.js';

const originalStartDaemon = process.env.BOTMUX_START_DAEMON;
const originalGroupUrl = process.env.FEISHU_TEST_GROUP_URL;

// Each case starts without a host-provided group URL; only the URL-specific
// cases set it. Otherwise a developer shell with a legal FEISHU_TEST_GROUP_URL
// makes the name-based cases resolve against the host chat.
beforeEach(() => {
  delete process.env.FEISHU_TEST_GROUP_URL;
});

afterEach(() => {
  vi.restoreAllMocks();
  if (originalStartDaemon === undefined) delete process.env.BOTMUX_START_DAEMON;
  else process.env.BOTMUX_START_DAEMON = originalStartDaemon;
  if (originalGroupUrl === undefined) delete process.env.FEISHU_TEST_GROUP_URL;
  else process.env.FEISHU_TEST_GROUP_URL = originalGroupUrl;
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
    await expect(readGroupModeViaDaemon('Claude', group, 'reply', deps)).resolves.toBe('topic');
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

  it('uses the same trimmed regular-group name fallback as the browser helper', async () => {
    const { deps, fetch } = fakeDeps(async (_port, path) => {
      if (path === '/api/groups') return new Response(JSON.stringify({ chats: [{
        chatId: 'oc_regular', name: '  普通群聊  ', chatMode: 'group',
        replyMode: { effective: 'new-topic' }, mentionMode: 'always',
      }] }));
      return new Response(JSON.stringify({ ok: true }));
    });

    await expect(readGroupModeViaDaemon('Claude', '  配置名与实际群名不同  ', 'reply', deps))
      .resolves.toBe('new-topic');
    await restoreGroupModeViaDaemon('Claude', '  配置名与实际群名不同  ', 'mention', 'ambient', deps);
    expect(fetch.mock.calls.at(-1)?.[1]).toBe('/api/group-mention-mode/oc_regular');
  });

  it('uses the direct group URL chatId to disambiguate names without logging it', async () => {
    process.env.FEISHU_TEST_GROUP_URL = 'https://tenant.feishu.cn/next/messenger/oc_target?token=private-url-token';
    const { deps } = fakeDeps(async () => new Response(JSON.stringify({ chats: [
      { chatId: 'oc_other', name: '普通群聊', replyMode: { effective: 'chat' } },
      { chatId: 'oc_target', name: ' renamed after the secret was captured ', replyMode: { effective: 'shared' } },
    ] })));

    await expect(readGroupModeViaDaemon('Claude', '普通群聊', 'reply', deps)).resolves.toBe('topic');
  });

  it('never substitutes a same-named group when the direct URL chatId is absent', async () => {
    process.env.FEISHU_TEST_GROUP_URL = 'https://tenant.feishu.cn/next/messenger/oc_target?token=private-url-token';
    const { deps, fetch } = fakeDeps(async () => new Response(JSON.stringify({ chats: [
      { chatId: 'oc_other', name: '普通群聊', replyMode: { effective: 'chat' } },
    ] })));
    const restoreUi = vi.fn(async () => {});
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    await expect(restoreGroupModeWithUiFallback('Claude', '普通群聊  ', 'reply', 'chat', restoreUi, deps))
      .rejects.toBeInstanceOf(GroupIdentityError);

    // Identity conflict must not degrade to a name-based UI click.
    expect(restoreUi).not.toHaveBeenCalled();
    expect(fetch.mock.calls.map((call) => call[1])).toEqual(['/api/groups']);
    expect(warn).not.toHaveBeenCalled();
  });

  it('keeps a valid path chatId when the chatId query is empty', async () => {
    process.env.FEISHU_TEST_GROUP_URL = 'https://tenant.feishu.cn/next/messenger/oc_target?chatId=';
    const { deps } = fakeDeps(async () => new Response(JSON.stringify({ chats: [
      { chatId: 'oc_other', name: '普通群聊', replyMode: { effective: 'chat' } },
      { chatId: 'oc_target', name: 'renamed target', replyMode: { effective: 'shared' } },
    ] })));

    await expect(readGroupModeViaDaemon('Claude', '普通群聊', 'reply', deps)).resolves.toBe('topic');
  });

  it('fails closed on a malformed non-empty chatId query instead of name matching', async () => {
    process.env.FEISHU_TEST_GROUP_URL = 'https://tenant.feishu.cn/next/messenger/oc_target?chatId=BAD!!';
    const { deps, fetch } = fakeDeps(async () => new Response(JSON.stringify({ chats: [
      { chatId: 'oc_other', name: '普通群聊', replyMode: { effective: 'chat' } },
      { chatId: 'oc_target', name: 'renamed target', replyMode: { effective: 'shared' } },
    ] })));

    await expect(readGroupModeViaDaemon('Claude', '普通群聊', 'reply', deps))
      .rejects.toBeInstanceOf(GroupIdentityError);
    // Only /api/groups is listed; no mode read/PUT against a guessed group.
    expect(fetch.mock.calls.map((call) => call[1])).toEqual(['/api/groups']);
  });

  it('fails closed on duplicate fallback names and redacts group and URL secrets', async () => {
    delete process.env.FEISHU_TEST_GROUP_URL;
    const { deps } = fakeDeps(async () => new Response(JSON.stringify({ chats: [
      { chatId: 'oc_a', name: '普通群聊', replyMode: { effective: 'chat' } },
      { chatId: 'oc_b', name: '普通群聊', replyMode: { effective: 'topic' } },
    ] })));

    const error = await readGroupModeViaDaemon('Claude', 'another private group', 'reply', deps)
      .catch((cause: unknown) => cause as Error);
    expect(error).toBeInstanceOf(Error);
    expect(error.message).toMatch(/ambiguous/i);
    for (const sensitive of ['another private group', '普通群聊']) {
      expect(error.message).not.toContain(sensitive);
    }
  });

  it('does not fall back to the UI when the daemon answered but identity is absent', async () => {
    const { deps, fetch } = fakeDeps(async () => new Response(JSON.stringify({ chats: [] })));
    const readUi = vi.fn(async () => 'chat');
    const restoreUi = vi.fn(async () => {});

    await expect(readGroupModeWithUiFallback('Claude', 'private configured group', 'reply', readUi, deps))
      .rejects.toBeInstanceOf(GroupIdentityError);
    await expect(restoreGroupModeWithUiFallback('Claude', 'private configured group', 'reply', 'chat', restoreUi, deps))
      .rejects.toBeInstanceOf(GroupIdentityError);
    expect(readUi).not.toHaveBeenCalled();
    expect(restoreUi).not.toHaveBeenCalled();
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('falls back to in-chat reads and restores only for a daemon transport failure', async () => {
    const { deps, fetch } = fakeDeps(async () => { throw new Error('network down'); });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const readUi = vi.fn(async () => 'chat');
    const restoreUi = vi.fn(async () => {});

    await expect(readGroupModeWithUiFallback('Claude', 'private configured group', 'reply', readUi, deps))
      .resolves.toBe('chat');
    await expect(restoreGroupModeWithUiFallback('Claude', 'private configured group', 'reply', 'chat', restoreUi, deps))
      .resolves.toBeUndefined();
    expect(readUi).toHaveBeenCalledOnce();
    expect(restoreUi).toHaveBeenCalledOnce();
    expect(fetch).toHaveBeenCalledTimes(2);
    const logs = warn.mock.calls.flat().join('\n');
    expect(logs).toMatch(/in-chat/);
    expect(logs).not.toContain('private configured group');
  });

  it('classifies a non-OK daemon response as a transport failure', async () => {
    const { deps } = fakeDeps(async () => new Response('{"ok":false,"error":"boom"}', { status: 500 }));
    const readUi = vi.fn(async () => 'ambient');
    await expect(readGroupModeWithUiFallback('Claude', 'g', 'mention', readUi, deps)).resolves.toBe('ambient');
    expect(readUi).toHaveBeenCalledOnce();
  });

  it('exposes the transport error class for callers that branch on failure kind', () => {
    expect(new GroupDaemonTransportError('x')).toBeInstanceOf(Error);
    expect(new GroupIdentityError('x')).toBeInstanceOf(Error);
  });
});
