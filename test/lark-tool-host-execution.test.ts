import { afterEach, describe, expect, it, vi } from 'vitest';
import { existsSync } from 'node:fs';
import {
  executeProtectedLarkTool, parseProtectedLarkToolRequest, PROTECTED_LARK_MAX_OUTPUT_BYTES, PROTECTED_LARK_TIMEOUT_MS,
  type ProtectedLarkToolInput, type ProtectedLarkToolResult,
} from '../src/core/lark-tool-host-execution.js';
import type { LarkToolBinding } from '../src/core/lark-tool-binding.js';

const binding: LarkToolBinding = {
  version: 2, sessionId: 'session-a', appId: 'cli_current', defaultAs: 'bot', brand: 'feishu',
  accessKey: 'a'.repeat(64), realBinary: '/trusted/bin/lark-cli',
  configDir: '/trusted/config', dataDir: '/trusted/data',
};
const read = ['docs', '+fetch', '--doc', 'doc-token'];
const success: ProtectedLarkToolResult = { stdout: '{"body":"ordinary document"}\n', stderr: '', exitCode: 0 };
const makeInput = (overrides: Partial<ProtectedLarkToolInput> = {}): ProtectedLarkToolInput => ({
  argv: read, binding, identity: { mode: 'user', credential: 'host-only-secret' },
  authorize: vi.fn(() => true), protectOutput: vi.fn(() => true),
  runner: vi.fn(async () => ({ ...success })), ...overrides,
});

afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs(); });

describe('protected lark-cli preflight grammar', () => {
  it('extracts stable document objects and canonicalizes only vetted JSON read flags', () => {
    expect(parseProtectedLarkToolRequest(['--as=user', 'docs', '+fetch', '--doc=https://tenant.feishu.cn/docx/doc_123',
      '--scope', 'outline', '--doc-format', 'markdown', '--json'], binding)).toEqual({
      kind: 'docs.fetch', documentKind: 'docx', objects: [{ kind: 'document', id: 'doc_123' }],
      argv: ['docs', '+fetch', '--doc', 'https://tenant.feishu.cn/docx/doc_123', '--scope', 'outline',
        '--doc-format', 'markdown', '--format', 'json', '--as', 'user'],
    });
    expect(parseProtectedLarkToolRequest(['docs', '+fetch', '--doc', 'https://tenant.larksuite.com/wiki/wiki_123'], binding))
      .toMatchObject({ documentKind: 'wiki', objects: [{ kind: 'document', id: 'wiki_123' }] });
  });

  it('bounds agenda timestamps and extracts its calendar source', () => {
    expect(parseProtectedLarkToolRequest(['calendar', '+agenda', '--calendar-id', 'calendar_123@group.calendar.feishu.cn',
      '--start', '2026-12-02T00:00:00+08:00', '--end', '2026-12-03T00:00:00+08:00'], binding))
      .toMatchObject({ kind: 'calendar.agenda', calendarId: 'calendar_123@group.calendar.feishu.cn', objects: [] });
    expect(parseProtectedLarkToolRequest(['calendar', '+agenda'], binding)).toMatchObject({ calendarId: 'primary' });
  });

  it('extracts only bounded explicit IM message ids or a chat history source', () => {
    expect(parseProtectedLarkToolRequest(['im', '+messages-mget', '--message-ids', 'om_a,om_b,om_a'], binding))
      .toMatchObject({ kind: 'message.detail', objects: [{ kind: 'message', id: 'om_a' }, { kind: 'message', id: 'om_b' }] });
    expect(parseProtectedLarkToolRequest(['im', '+chat-messages-list', '--chat-id', 'oc_a', '--page-size', '10', '--order', 'asc'], binding))
      .toMatchObject({ kind: 'message.history', chatId: 'oc_a', pageSize: 10, order: 'asc' });
  });

  it.each([
    ['docs', '+fetch', '--doc', '../../secret'],
    ['docs', '+fetch', '--doc', '$(cat /etc/passwd)'],
    ['docs', '+fetch', '--doc', 'doc;cat /etc/passwd'],
    ['docs', '+fetch', '--doc', 'https://evil.example/docx/doc_123'],
    ['docs', '+fetch', '--doc', 'https://tenant.feishu.cn.evil.example/docx/doc_123'],
    ['docs', '+fetch', '--doc', 'https://user:pass@tenant.feishu.cn/docx/doc_123'],
    ['docs', '+fetch', '--doc', 'https://tenant.feishu.cn:444/docx/doc_123'],
    ['docs', '+fetch', '--doc', 'https://tenant.feishu.cn/docx/doc_123?output=/tmp/a'],
    ['docs', '+fetch', '--doc', 'file:///tmp/doc'],
    [...read, '--profile', 'cli_current'],
    [...read, '--profile=foreign'],
    [...read, '--as', 'bot'],
    [...read, '--as', 'user', '--as=user'],
    [...read, '--output', '/tmp/out'],
    [...read, '--out=/tmp/out'],
    [...read, '--download'],
    [...read, '--jq', 'env'],
    [...read, '--format', 'pretty'],
    [...read, '--format', 'json', '--json'],
    [...read, '--json=false'],
    [...read, '--watch'],
    [...read, '--', '--profile', 'foreign'],
    [...read, '--scope', 'keyword'],
    [...read, '--doc', 'other'],
    [...read, '\n'],
    ['api', '/open-apis/docx/v1/documents/doc_123'],
    ['auth', 'status', '--json'],
    ['im', '+messages-resources-download', '--message-id', 'om_a'],
    ['im', '+messages-mget', '--message-ids', 'om_a', '--download-resources'],
    ['im', '+messages-mget', '--message-ids', Array.from({ length: 51 }, (_, index) => `om_${index}`).join(',')],
    ['im', '+chat-messages-list', '--user-id', 'ou_other'],
    ['im', '+chat-messages-list', '--chat-id', 'oc_a', '--page-size', '51'],
    ['im', '+chat-messages-list', '--chat-id', 'oc_a', '--page-token', '/tmp/token'],
    ['calendar', '+agenda', '--start', 'yesterday'],
    ['calendar', '+agenda', '--start', '2026-12-03T00:00:00Z', '--end', '2026-12-02T00:00:00Z'],
    ['calendar', '+agenda', '--calendar-id', '/tmp/calendar'],
  ])('rejects escape/unsupported argv %j', (...argv) => {
    expect(() => parseProtectedLarkToolRequest(argv, binding)).toThrow('protected_lark_tool_unsupported');
  });

  it.each([null, {}, 'docs +fetch --doc doc-token', ['docs', '+fetch', 4], Array(100).fill('docs')])('rejects malformed structured input %j', argv => {
    expect(() => parseProtectedLarkToolRequest(argv, binding)).toThrow('protected_lark_tool_unsupported');
  });
});

describe('bounded protected host execution', () => {
  it('returns normal reads, uses only host binary/binding env and a disposable cwd', async () => {
    vi.stubEnv('NODE_OPTIONS', '--require=/untrusted/inject');
    vi.stubEnv('LARKSUITE_CLI_TENANT_ACCESS_TOKEN', 'ambient-bot-secret');
    vi.stubEnv('HTTPS_PROXY', 'https://untrusted-proxy');
    const input = makeInput();
    expect(await executeProtectedLarkTool(input)).toEqual(success);
    const [binary, argv, options] = vi.mocked(input.runner!).mock.calls[0];
    expect(binary).toBe(binding.realBinary);
    expect(argv).toEqual([...read, '--format', 'json', '--as', 'user']);
    expect(options.env).toMatchObject({ LARKSUITE_CLI_USER_ACCESS_TOKEN: 'host-only-secret',
      LARKSUITE_CLI_CONFIG_DIR: binding.configDir, LARKSUITE_CLI_APP_ID: binding.appId });
    expect(options.env.NODE_OPTIONS).toBeUndefined();
    expect(options.env.HTTPS_PROXY).toBeUndefined();
    expect(options.env.LARKSUITE_CLI_TENANT_ACCESS_TOKEN).toBeUndefined();
    expect(options.cwd).not.toBe(process.cwd());
    expect(existsSync(options.cwd)).toBe(false);
    expect(input.protectOutput).toHaveBeenCalledWith({ request: expect.objectContaining({ objects: [{ kind: 'document', id: 'doc-token' }] }), stdout: success.stdout });
    expect(input.authorize).toHaveBeenCalledTimes(2);
  });

  it('never invokes a command for unsupported input or a denied/missing private gate', async () => {
    for (const input of [makeInput({ argv: [...read, '--profile', 'other'] }), makeInput({ authorize: () => false }),
      makeInput({ protectOutput: undefined as never }), makeInput({ identity: { mode: 'bot' as never, credential: 'secret' } })]) {
      expect((await executeProtectedLarkTool(input)).exitCode).toBe(77);
      expect(input.runner).not.toHaveBeenCalled();
    }
  });

  it('suppresses private source output and catches live authorization revocation', async () => {
    const denyOutput = makeInput({ protectOutput: () => false });
    expect(await executeProtectedLarkTool(denyOutput)).toEqual({ stdout: '', stderr: 'protected_lark_tool_denied\n', exitCode: 77 });
    const revoke = makeInput({ authorize: vi.fn().mockReturnValueOnce(true).mockReturnValueOnce(false) });
    expect((await executeProtectedLarkTool(revoke)).stdout).toBe('');
    expect(revoke.runner).toHaveBeenCalledOnce();
  });

  it('does not disclose provider stderr, failed stdout or thrown database/provider errors', async () => {
    for (const runner of [vi.fn(async () => ({ stdout: 'private partial', stderr: 'DB password=secret', exitCode: 1 })),
      vi.fn(async () => { throw new Error('provider secret and DB password'); })]) {
      expect(await executeProtectedLarkTool(makeInput({ runner }))).toEqual({ stdout: '', stderr: 'protected_lark_tool_failed\n', exitCode: 77 });
    }
    expect((await executeProtectedLarkTool(makeInput({ runner: async () => ({ ...success, stderr: 'provider warning secret' }) }))).stderr).toBe('');
  });

  it('redacts every token occurrence including JSON-escaped and URL-encoded forms before the output gate', async () => {
    const credential = 'token/"secret';
    const text = [credential, credential, JSON.stringify(credential).slice(1, -1), encodeURIComponent(credential)].join(' ');
    const input = makeInput({ identity: { mode: 'user', credential }, runner: async () => ({ ...success, stdout: text }) });
    const result = await executeProtectedLarkTool(input);
    expect(result.stdout).toBe('[REDACTED] [REDACTED] [REDACTED] [REDACTED]');
    expect(input.protectOutput).toHaveBeenCalledWith(expect.objectContaining({ stdout: result.stdout }));
  });

  it('drops oversized output even from the injected runner', async () => {
    const input = makeInput({ runner: async () => ({ ...success, stdout: 'a'.repeat(PROTECTED_LARK_MAX_OUTPUT_BYTES + 1) }) });
    expect((await executeProtectedLarkTool(input)).stdout).toBe('');
    expect(input.protectOutput).not.toHaveBeenCalled();
  });

  it('uses injected production message reads only, and applies the same gates', async () => {
    const argv = ['im', '+messages-mget', '--message-ids', 'om_a'];
    expect((await executeProtectedLarkTool(makeInput({ argv }))).stderr).toBe('protected_lark_tool_unsupported\n');
    const readMessage = vi.fn(async () => success);
    const input = makeInput({ argv, readMessage });
    expect(await executeProtectedLarkTool(input)).toEqual(success);
    expect(readMessage).toHaveBeenCalledWith(expect.objectContaining({ kind: 'message.detail', objects: [{ kind: 'message', id: 'om_a' }] }),
      { signal: expect.any(AbortSignal) });
    expect(input.runner).not.toHaveBeenCalled();
    const history = makeInput({ argv: ['im', '+chat-messages-list', '--chat-id', 'oc_a'], readMessage, protectOutput: () => false });
    expect((await executeProtectedLarkTool(history)).stdout).toBe('');
  });

  it('bounds long-running message reads and aborts the adapter', async () => {
    vi.useFakeTimers();
    let signal: AbortSignal | undefined;
    let markStarted!: () => void;
    const started = new Promise<void>(resolve => { markStarted = resolve; });
    const pending = executeProtectedLarkTool(makeInput({ argv: ['im', '+messages-mget', '--message-ids', 'om_a'],
      readMessage: async (_request, options) => { signal = options.signal; markStarted(); return new Promise(() => {}); } }));
    await started;
    await vi.advanceTimersByTimeAsync(PROTECTED_LARK_TIMEOUT_MS + 1);
    expect(await pending).toEqual({ stdout: '', stderr: 'protected_lark_tool_timeout\n', exitCode: 77 });
    expect(signal?.aborted).toBe(true);
  });

  it('never runs after an authorization check resolves beyond its deadline', async () => {
    vi.useFakeTimers();
    let finish!: (value: boolean) => void;
    const input = makeInput({ authorize: () => new Promise(resolve => { finish = resolve; }) });
    const pending = executeProtectedLarkTool(input);
    await vi.advanceTimersByTimeAsync(PROTECTED_LARK_TIMEOUT_MS + 1);
    expect((await pending).exitCode).toBe(77);
    finish(true);
    await Promise.resolve();
    expect(input.runner).not.toHaveBeenCalled();
  });
});
