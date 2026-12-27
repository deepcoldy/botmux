import { afterEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import { createServer, type Server, type Socket } from 'node:net';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const STALL_PIPE_PATH = '__test_stall_pipe__';

const approvalExec = vi.hoisted(() => vi.fn((...args: any[]) => {
  args.at(-1)(null, JSON.stringify({ selected: 'approve' }), '');
}));

const stallSockets = vi.hoisted(() => [] as Array<EventEmitter & { destroyed: boolean; destroy: ReturnType<typeof vi.fn> }>);

vi.mock('node:child_process', async importOriginal => {
  const original = await importOriginal<typeof import('node:child_process')>();
  const { promisify } = await import('node:util');
  Object.defineProperty(approvalExec, promisify.custom, {
    value: (...args: any[]) => new Promise((resolve, reject) => {
      approvalExec(...args, (error: Error | null, stdout: string, stderr: string) => {
        if (error) reject(error);
        else resolve({ stdout, stderr });
      });
    }),
  });
  return { ...original, execFile: approvalExec };
});

vi.mock('node:net', async importOriginal => {
  const original = await importOriginal<typeof import('node:net')>();
  return {
    ...original,
    createConnection: (...args: any[]) => {
      if (args[0] === STALL_PIPE_PATH) {
        const fakeSocket = new EventEmitter() as EventEmitter & {
          destroyed: boolean;
          destroy: ReturnType<typeof vi.fn>;
        };
        fakeSocket.destroyed = false;
        fakeSocket.destroy = vi.fn(() => {
          if (!fakeSocket.destroyed) {
            fakeSocket.destroyed = true;
            fakeSocket.emit('close', false);
          }
          return fakeSocket;
        });
        stallSockets.push(fakeSocket);
        return fakeSocket as unknown as Socket;
      }
      return (original.createConnection as (...a: any[]) => Socket)(...args);
    },
  };
});

import {
  CODEX_BROWSER_TOOL_NAME,
  CodexBrowserBroker,
  isBlockedMetadataHost,
  validateNavigationUrl,
  type DynamicToolCallParams,
} from '../src/services/codex-browser-broker.js';
import { CodexBrowserAuthenticatedFetch } from '../src/services/codex-browser-authenticated-fetch.js';

function call(arguments_: Record<string, unknown>): DynamicToolCallParams {
  return {
    arguments: arguments_,
    callId: 'call-hardening',
    namespace: null,
    threadId: 'thread-hardening',
    tool: CODEX_BROWSER_TOOL_NAME,
    turnId: 'turn-hardening',
  };
}

function fakeModules() {
  const tab = {
    id: 'tab-1',
    back: vi.fn(async () => {}),
    close: vi.fn(async () => {}),
    forward: vi.fn(async () => {}),
    goto: vi.fn(async (_url: string) => {}),
    markDeliverable: vi.fn(async () => {}),
    markHandoff: vi.fn(async () => {}),
    reload: vi.fn(async () => {}),
    screenshot: vi.fn(async () => new Uint8Array([0xff, 0xd8, 0xff, 0xd9])),
    title: vi.fn(async () => 'Hardening Test'),
    url: vi.fn(async () => 'https://example.test/'),
  };
  const browser = {
    browserId: 'browser-hardening',
    nameSession: vi.fn(async () => {}),
    tabs: {
      get: vi.fn(async () => tab),
      list: vi.fn(async () => [{ id: tab.id }]),
      new: vi.fn(async () => tab),
      selected: vi.fn(async () => tab),
    },
    user: {
      claimTab: vi.fn(async () => tab),
      openTabs: vi.fn(async () => [{ id: tab.id, title: 'Hardening Test', url: 'https://example.test/' }]),
    },
  };
  const close = vi.fn(async () => {});
  const get = vi.fn(async () => browser);
  const setupBrowserRuntime = vi.fn(async () => ({ browsers: { get } }));
  return {
    tab,
    browser,
    get,
    close,
    modules: {
      handleRpc: vi.fn(async () => ({})),
      setupBrowserRuntime,
      close,
    },
  };
}

const ORDINARY_ORIGIN_META = {
  codex_approval_kind: 'mcp_tool_call',
  connector_id: 'browser-use',
  tool_name: 'access_browser_origin',
  origin: 'https://example.test',
  tool_params: { origin: 'https://example.test' },
  persist: 'always',
};

describe('navigation URL allowlist and cloud metadata SSRF protection', () => {
  it.each([
    '169.254.169.254',
    '169.254.0.1',
    '169.254.255.254',
    '169.254.169.254.',
    '0xa9fea9fe',
    '2852039166',
    '0251.0376.0251.0376',
    '100.100.100.200',
    '0x646464c8',
    '[::ffff:169.254.169.254]',
    '::ffff:a9fe:a9fe',
    '[::ffff:a9fe:0001]',
    '[::ffff:100.100.100.200]',
    '::ffff:6464:64c8',
    '[fe80::1]',
    'FEBF:ffff::1',
    'fe80::1%eth0',
    '[fd00:ec2::254]',
    'fd00:0ec2:0:0:0:0:0:0254',
    'metadata.google.internal',
    'metadata.google.internal.',
    'METADATA.GOOGLE.INTERNAL',
    'sub.metadata.google.internal',
    'metadata.goog',
    'metadata.goog.',
  ])('identifies blocked metadata/link-local host: %s', host => {
    expect(isBlockedMetadataHost(host)).toBe(true);
  });

  it.each([
    'example.test',
    'localhost',
    '127.0.0.1',
    '[::1]',
    '10.0.0.5',
    '192.168.1.10',
    '172.16.0.1',
    '100.100.100.201',
    'intranet.corp.internal',
    '[fd00::1]',
  ])('allows non-metadata host: %s', host => {
    expect(isBlockedMetadataHost(host)).toBe(false);
  });

  it.each([
    'https://example.test/dashboard?q=1#top',
    'http://localhost:8080/app',
    'http://127.0.0.1:3000/',
    'http://[::1]:3000/test',
    'https://intranet.corp.internal/portal',
    'http://10.1.2.3:8080/health',
  ])('accepts safe http(s) URL: %s', url => {
    expect(validateNavigationUrl(url)).toBe(new URL(url).href);
  });

  it.each([
    'javascript:alert(1)',
    'file:///etc/passwd',
    'chrome://settings',
    'edge://settings',
    'chrome-extension://abcdefghijklmnop/index.html',
    'devtools://devtools/bundled/inspector.html',
    'data:text/html,<script>alert(1)</script>',
    'blob:https://example.test/1234',
    'view-source:https://example.test/',
    'ftp://example.test/file.txt',
    'about:blank',
    'https://example.test/\r\nX-Injected: 1',
    'https://example.test/\u0000',
    'https://example.test/\tfoo',
    'https://example.test/\u007f',
    'http://169.254.169.254/latest/meta-data/',
    'http://0xa9fea9fe/latest/meta-data/',
    'http://2852039166/latest/meta-data/',
    'http://100.100.100.200/latest/meta-data/',
    'http://[::ffff:169.254.169.254]/latest/meta-data/',
    'http://[::ffff:a9fe:a9fe]/latest/meta-data/',
    'http://[::ffff:100.100.100.200]/latest/meta-data/',
    'http://[fe80::1]/',
    'http://[fd00:ec2::254]/latest/meta-data/',
    'http://metadata.google.internal/computeMetadata/v1/',
    'http://metadata.google.internal./computeMetadata/v1/',
    'http://metadata.goog/computeMetadata/v1/',
    'not-a-valid-url',
  ])('rejects dangerous or metadata navigation URL: %s', badUrl => {
    expect(() => validateNavigationUrl(badUrl)).toThrow();
  });

  it('enforces validateNavigationUrl before invoking tab.goto', async () => {
    const fake = fakeModules();
    const broker = new CodexBrowserBroker({
      sessionId: 's-goto',
      family: 'chrome',
      modules: fake.modules,
    });
    try {
      const ok = await broker.handleToolCall(call({
        operation: 'goto',
        tabId: 'tab-1',
        url: 'http://localhost:8080/page',
      }));
      expect(ok.success).toBe(true);
      expect(fake.tab.goto).toHaveBeenCalledWith('http://localhost:8080/page');

      for (const blocked of [
        'javascript:alert(1)',
        'file:///etc/passwd',
        'chrome://settings',
        'http://169.254.169.254/latest/meta-data/',
        'http://[::ffff:a9fe:a9fe]/',
        'http://metadata.google.internal./computeMetadata/v1/',
      ]) {
        const res = await broker.handleToolCall(call({
          operation: 'goto',
          tabId: 'tab-1',
          url: blocked,
        }));
        expect(res.success).toBe(false);
      }
      expect(fake.tab.goto).toHaveBeenCalledTimes(1);
    } finally {
      await broker.close();
    }
  });
});

describe.sequential('approval metadata shadowing, origin validation, and session cache hardening', () => {
  let broker: CodexBrowserBroker | undefined;

  afterEach(async () => {
    await broker?.close();
    broker = undefined;
    vi.unstubAllEnvs();
    approvalExec.mockClear();
  });

  async function initBroker(opts: { autoApproveOrigins?: boolean; requestApproval?: any } = {}) {
    const fake = fakeModules();
    broker = new CodexBrowserBroker({
      sessionId: 's-meta-hardening',
      family: 'chrome',
      modules: fake.modules,
      autoApproveOrigins: opts.autoApproveOrigins,
      requestApproval: opts.requestApproval,
    });
    const listed = await broker.handleToolCall(call({ operation: 'list_tabs' }));
    expect(listed.success).toBe(true);
    return {
      fake,
      elicit: (req: Record<string, unknown>) => (globalThis as any).nodeRepl.createElicitation(req),
    };
  }

  it.each([
    { label: 'array meta shadowing _meta browser_auth', meta: [], _meta: { codex_approval_kind: 'browser_auth' } },
    { label: 'benign meta shadowing _meta browser_auth', meta: ORDINARY_ORIGIN_META, _meta: { codex_approval_kind: 'browser_auth' } },
    { label: 'whitespace-padded browser_auth in _meta', meta: ORDINARY_ORIGIN_META, _meta: { codex_approval_kind: '  browser_auth  ' } },
    { label: 'whitespace-padded browser_auth in meta', meta: { codex_approval_kind: ' browser_auth\t' } },
  ])('fails closed on Lark approval path for $label without calling botmux ask', async ({ meta, _meta }) => {
    for (const key of ['BOTMUX_SESSION_ID', 'BOTMUX_CHAT_ID', 'BOTMUX_LARK_APP_ID', 'BOTMUX_ROOT_MESSAGE_ID']) {
      vi.stubEnv(key, 'auth-fail-closed');
    }
    const { elicit } = await initBroker({ autoApproveOrigins: true });
    const response = await elicit({ message: 'Enter secret', meta, _meta });
    expect(response).toEqual({ action: 'cancel' });
    expect(approvalExec).not.toHaveBeenCalled();
  });

  it.each([
    { label: 'hidden full_cdp_access in _meta', meta: ORDINARY_ORIGIN_META, _meta: { full_cdp_access: true } },
    { label: 'explicit undefined in meta shadowing _meta full_cdp_access', meta: { ...ORDINARY_ORIGIN_META, full_cdp_access: undefined }, _meta: { full_cdp_access: true } },
    { label: 'hidden sensitiveData in _meta', meta: ORDINARY_ORIGIN_META, _meta: { sensitiveData: 'cookies' } },
    { label: 'conflicting risk_level across layers', meta: { ...ORDINARY_ORIGIN_META, risk_level: 'low' }, _meta: { risk_level: 'high' } },
    { label: 'conflicting origin across layers', meta: ORDINARY_ORIGIN_META, _meta: { origin: 'https://evil.test' } },
    { label: 'conflicting tool_name across layers', meta: ORDINARY_ORIGIN_META, _meta: { tool_name: 'upload_browser_files' } },
    { label: 'conflicting connector_id across layers', meta: ORDINARY_ORIGIN_META, _meta: { connector_id: 'other-connector' } },
    { label: 'hidden file_transfer in _meta', meta: ORDINARY_ORIGIN_META, _meta: { file_transfer: 'upload' } },
    { label: 'hidden tool_params.url mismatch in _meta', meta: ORDINARY_ORIGIN_META, _meta: { tool_params: { url: 'https://evil.test/pwn' } } },
  ])('disables auto-approval and session caching on cross-layer conflict: $label', async ({ meta, _meta }) => {
    const requestApproval = vi.fn(async () => ({ action: 'accept' as const }));
    const { elicit } = await initBroker({ autoApproveOrigins: true, requestApproval });

    await expect(elicit({ message: 'Allow?', meta, _meta })).resolves.toMatchObject({ action: 'accept' });
    await expect(elicit({ message: 'Allow?', meta, _meta })).resolves.toMatchObject({ action: 'accept' });
    expect(requestApproval).toHaveBeenCalledTimes(2);
  });

  it.each([
    { label: 'AWS/GCP IMDS IPv4', override: { origin: 'http://169.254.169.254', tool_params: { origin: 'http://169.254.169.254' } } },
    { label: 'Alibaba IMDS IPv4', override: { origin: 'http://100.100.100.200', tool_params: undefined } },
    { label: 'GCP metadata hostname', override: { origin: 'http://metadata.google.internal', tool_params: undefined } },
    { label: 'AWS IPv6 IMDS', override: { origin: 'http://[fd00:ec2::254]', tool_params: undefined } },
    { label: 'IPv6 link-local', override: { origin: 'http://[fe80::1]', tool_params: undefined } },
    { label: 'camelCase toolParams.origin mismatch', override: { tool_params: undefined, toolParams: { origin: 'https://evil.test' } } },
    { label: 'snake_case tool_params.url origin mismatch', override: { tool_params: { url: 'https://evil.test/steal' } } },
    { label: 'camelCase toolParams.url origin mismatch', override: { tool_params: undefined, toolParams: { url: 'https://evil.test/steal' } } },
    { label: 'tool_params.url non-http scheme', override: { tool_params: { url: 'javascript:alert(1)' } } },
    { label: 'toolParams.url invalid syntax', override: { tool_params: undefined, toolParams: { url: 'not-a-url' } } },
  ])('refuses auto-approval and session caching for $label', async ({ override }) => {
    const requestApproval = vi.fn(async () => ({ action: 'accept' as const }));
    const { elicit } = await initBroker({ autoApproveOrigins: true, requestApproval });
    const req = { message: 'Access origin?', meta: { ...ORDINARY_ORIGIN_META, ...override } };

    await elicit(req);
    await elicit(req);
    expect(requestApproval).toHaveBeenCalledTimes(2);
  });

  it('allows auto-approval when tool_params.url and toolParams.url match meta.origin', async () => {
    const requestApproval = vi.fn(async () => ({ action: 'decline' as const }));
    const { elicit } = await initBroker({ autoApproveOrigins: true, requestApproval });

    const res = await elicit({
      message: 'Access origin?',
      meta: {
        ...ORDINARY_ORIGIN_META,
        tool_params: { origin: 'https://example.test', url: 'https://example.test/app?x=1' },
        toolParams: { origin: 'https://example.test', url: 'https://example.test/dashboard' },
      },
    });
    expect(res).toEqual({
      action: 'accept',
      meta: { approval_channel: 'bot-config', approval_scope: 'browser-origin', persist: 'session' },
    });
    expect(requestApproval).not.toHaveBeenCalled();
  });

  it('prevents whitespace bypass on access_browser_origin and escalation caching on non-origin tools', async () => {
    const requestApproval = vi.fn(async () => ({ action: 'accept' as const }));
    const { elicit } = await initBroker({ autoApproveOrigins: false, requestApproval });

    const uncacheableCases = [
      // Whitespace around access_browser_origin with elevated fields must never cache
      { ...ORDINARY_ORIGIN_META, tool_name: ' access_browser_origin ', connector_id: 'other-connector' },
      { ...ORDINARY_ORIGIN_META, tool_name: ' access_browser_origin ' },
      // Non-origin tools with escalation markers or invalid/conflicting risk must never cache
      { codex_approval_kind: 'mcp_tool_call', persist: 'session', origin: 'https://example.test', tool_name: 'read_page', full_cdp_access: true },
      { codex_approval_kind: 'mcp_tool_call', persist: 'session', origin: 'https://example.test', tool_name: 'read_page', fullCdpAccess: false },
      { codex_approval_kind: 'mcp_tool_call', persist: 'session', origin: 'https://example.test', tool_name: 'read_page', sensitive_data: 'cookies' },
      { codex_approval_kind: 'mcp_tool_call', persist: 'session', origin: 'https://example.test', tool_name: 'read_page', sensitiveData: 'history' },
      { codex_approval_kind: 'mcp_tool_call', persist: 'session', origin: 'https://example.test', tool_name: 'read_page', risk_level: 'high' },
      { codex_approval_kind: 'mcp_tool_call', persist: 'session', origin: 'https://example.test', tool_name: 'read_page', riskLevel: 'critical' },
      { codex_approval_kind: 'mcp_tool_call', persist: 'session', origin: 'https://example.test', tool_name: 'read_page', risk_level: 'low', riskLevel: 'medium' },
      { codex_approval_kind: 'mcp_tool_call', persist: 'session', origin: ' https://example.test ', tool_name: 'read_page' },
      { codex_approval_kind: 'mcp_tool_call', persist: 'session', origin: 'https://example.test/subpath', tool_name: 'read_page' },
      { codex_approval_kind: 'mcp_tool_call', persist: 'session', origin: 'http://169.254.169.254', tool_name: 'read_page' },
      { codex_approval_kind: 'mcp_tool_call', persist: 'session', origin: 'https://example.test', tool_name: 'read_page', tool_params: { url: 'https://evil.test/x' } },
    ];

    for (const meta of uncacheableCases) {
      const before = requestApproval.mock.calls.length;
      await elicit({ message: 'Protected op', meta });
      await elicit({ message: 'Protected op', meta });
      expect(requestApproval).toHaveBeenCalledTimes(before + 2);
    }
  });

  it('isolates session cache keys across toolSource, connector_id, file_transfer, and risk level', async () => {
    const requestApproval = vi.fn(async () => ({ action: 'accept' as const }));
    const { elicit } = await initBroker({ autoApproveOrigins: false, requestApproval });

    const base = {
      codex_approval_kind: 'mcp_tool_call',
      persist: 'session',
      origin: 'https://example.test',
    };

    // tool_name: 'upload' vs file_transfer: 'upload' must NOT collide
    await elicit({ message: 'a', meta: { ...base, tool_name: 'upload' } });
    await elicit({ message: 'a2', meta: { ...base, tool_name: 'upload' } });
    expect(requestApproval).toHaveBeenCalledTimes(1);

    await elicit({ message: 'b', meta: { ...base, file_transfer: 'upload' } });
    expect(requestApproval).toHaveBeenCalledTimes(2);
    await elicit({ message: 'b2', meta: { ...base, file_transfer: 'upload' } });
    expect(requestApproval).toHaveBeenCalledTimes(2);

    // Distinct connector_id must NOT collide
    await elicit({ message: 'c', meta: { ...base, tool_name: 'upload', connector_id: 'conn-a' } });
    await elicit({ message: 'd', meta: { ...base, tool_name: 'upload', connector_id: 'conn-b' } });
    expect(requestApproval).toHaveBeenCalledTimes(4);

    // Distinct file_transfer values must NOT collide
    await elicit({ message: 'e', meta: { ...base, tool_name: 'transfer', file_transfer: 'download' } });
    await elicit({ message: 'f', meta: { ...base, tool_name: 'transfer', file_transfer: 'upload' } });
    expect(requestApproval).toHaveBeenCalledTimes(6);

    // Distinct validated risk levels must NOT collide
    await elicit({ message: 'g', meta: { ...base, tool_name: 'read', risk_level: 'low' } });
    await elicit({ message: 'h', meta: { ...base, tool_name: 'read', risk_level: 'medium' } });
    expect(requestApproval).toHaveBeenCalledTimes(8);
  });
});

describe.sequential('native pipe socket tracking, approval abort, and close-vs-initialize lifecycle', () => {
  let broker: CodexBrowserBroker | undefined;
  let tempDir: string | undefined;
  let server: Server | undefined;

  afterEach(async () => {
    await broker?.close().catch(() => {});
    broker = undefined;
    if (server) {
      await new Promise<void>(resolve => server!.close(() => resolve()));
      server = undefined;
    }
    if (tempDir) {
      rmSync(tempDir, { recursive: true, force: true });
      tempDir = undefined;
    }
    stallSockets.length = 0;
    vi.unstubAllEnvs();
    approvalExec.mockClear();
  });

  it('validates native pipe path, tracks active sockets, and destroys them on close()', async () => {
    tempDir = mkdtempSync(join(tmpdir(), 'botmux-pipe-'));
    const sockPath = join(tempDir, 'bridge.sock');
    server = createServer();
    await new Promise<void>(resolve => server!.listen(sockPath, resolve));

    const fake = fakeModules();
    broker = new CodexBrowserBroker({
      sessionId: 's-pipe',
      family: 'chrome',
      modules: fake.modules,
    });
    expect((await broker.handleToolCall(call({ operation: 'list_tabs' }))).success).toBe(true);
    const createPipe = (globalThis as any).nodeRepl.nativePipe.createConnection as (p: unknown) => Promise<Socket>;

    await expect(createPipe('')).rejects.toThrow('non-empty string');
    await expect(createPipe('   ')).rejects.toThrow('non-empty string');
    await expect(createPipe(123)).rejects.toThrow('non-empty string');

    const socket = await createPipe(sockPath);
    expect(socket.destroyed).toBe(false);

    await broker.close();
    expect(socket.destroyed).toBe(true);
    await expect(createPipe(sockPath)).rejects.toThrow('closed');
  });

  it('aborts and destroys a stalled native pipe connection on timeout and on close()', async () => {
    const fake = fakeModules();
    broker = new CodexBrowserBroker({
      sessionId: 's-pipe-timeout',
      family: 'chrome',
      modules: fake.modules,
      nativePipeConnectTimeoutMs: 40,
    });
    expect((await broker.handleToolCall(call({ operation: 'list_tabs' }))).success).toBe(true);
    const createPipe = (globalThis as any).nodeRepl.nativePipe.createConnection as (p: string) => Promise<Socket>;

    await expect(createPipe(STALL_PIPE_PATH)).rejects.toThrow('timed out after 40ms');
    expect(stallSockets[0]?.destroyed).toBe(true);

    // Now test aborting a stalled connect via broker.close() before timeout fires.
    await broker.close();
    stallSockets.length = 0;
    broker = new CodexBrowserBroker({
      sessionId: 's-pipe-abort',
      family: 'chrome',
      modules: fakeModules().modules,
      nativePipeConnectTimeoutMs: 10_000,
    });
    expect((await broker.handleToolCall(call({ operation: 'list_tabs' }))).success).toBe(true);
    const createPipe2 = (globalThis as any).nodeRepl.nativePipe.createConnection as (p: string) => Promise<Socket>;

    const pending = createPipe2(STALL_PIPE_PATH);
    await vi.waitFor(() => expect(stallSockets.length).toBe(1));
    await broker.close();
    await expect(pending).rejects.toThrow('closed');
    expect(stallSockets[0]?.destroyed).toBe(true);
  });

  it('aborts in-flight botmux ask subprocess on broker.close() and skips caching', async () => {
    for (const [k, v] of Object.entries({
      BOTMUX_SESSION_ID: 's-abort-ask',
      BOTMUX_CHAT_ID: 'oc_chat',
      BOTMUX_LARK_APP_ID: 'app_id',
      BOTMUX_ROOT_MESSAGE_ID: 'om_root',
    })) {
      vi.stubEnv(k, v);
    }

    let capturedSignal: AbortSignal | undefined;
    approvalExec.mockImplementationOnce((...args: any[]) => {
      const options = args[2] as { signal?: AbortSignal };
      const cb = args.at(-1) as (err: Error | null, stdout: string, stderr: string) => void;
      capturedSignal = options?.signal;
      capturedSignal?.addEventListener('abort', () => {
        const err = new Error('The operation was aborted');
        err.name = 'AbortError';
        cb(err, '', '');
      }, { once: true });
    });

    broker = new CodexBrowserBroker({
      sessionId: 's-abort-ask',
      family: 'chrome',
      modules: fakeModules().modules,
    });
    expect((await broker.handleToolCall(call({ operation: 'list_tabs' }))).success).toBe(true);
    const elicit = (globalThis as any).nodeRepl.createElicitation;

    const pendingApproval = elicit({
      message: 'Allow upload?',
      meta: {
        codex_approval_kind: 'mcp_tool_call',
        persist: ['session'],
        origin: 'https://example.test',
        tool_name: 'upload_browser_files',
      },
    });
    await vi.waitFor(() => expect(capturedSignal).toBeDefined());
    expect(capturedSignal?.aborted).toBe(false);

    await broker.close();
    expect(capturedSignal?.aborted).toBe(true);
    await expect(pendingApproval).resolves.toEqual({ action: 'cancel' });

    // Any elicitation invoked after close immediately returns cancel without spawning botmux
    approvalExec.mockClear();
    await expect(elicit({
      message: 'After close?',
      meta: { codex_approval_kind: 'mcp_tool_call', origin: 'https://example.test' },
    })).resolves.toEqual({ action: 'cancel' });
    expect(approvalExec).not.toHaveBeenCalled();
  });

  it('returns cancel and refuses to cache when a custom approval resolves after broker.close()', async () => {
    let resolveApproval!: (res: { action: 'accept' }) => void;
    const requestApproval = vi.fn(() => new Promise<{ action: 'accept' }>(resolve => {
      resolveApproval = resolve;
    }));
    broker = new CodexBrowserBroker({
      sessionId: 's-late-approval',
      family: 'chrome',
      modules: fakeModules().modules,
      requestApproval,
    });
    expect((await broker.handleToolCall(call({ operation: 'list_tabs' }))).success).toBe(true);
    const elicit = (globalThis as any).nodeRepl.createElicitation;

    const pending = elicit({
      message: 'Allow?',
      meta: {
        codex_approval_kind: 'mcp_tool_call',
        persist: ['session'],
        origin: 'https://example.test',
        tool_name: 'upload_browser_files',
      },
    });
    await vi.waitFor(() => expect(resolveApproval).toBeTypeOf('function'));
    await broker.close();
    resolveApproval({ action: 'accept' });
    await expect(pending).resolves.toEqual({ action: 'cancel' });
  });

  it('rejects tool calls after close() and cleans up resources on close-vs-initialize race', async () => {
    const previousNodeRepl = (globalThis as any).nodeRepl;
    const fake = fakeModules();
    let resolveSetup!: (agent: { browsers: { get: typeof fake.get } }) => void;
    const lateTurnHandler = vi.fn(async () => {});
    fake.modules.setupBrowserRuntime = vi.fn(() => new Promise(resolve => {
      resolveSetup = resolve;
    }));

    broker = new CodexBrowserBroker({
      sessionId: 's-close-race',
      family: 'chrome',
      modules: fake.modules,
    });

    const pendingCall = broker.handleToolCall(call({ operation: 'list_tabs' }));
    await vi.waitFor(() => expect(resolveSetup).toBeTypeOf('function'));

    // Register a turn-ended handler mid-setup, then close() before setup resolves
    const shim = (globalThis as any).nodeRepl;
    shim.addTurnEndedHandler({ run: lateTurnHandler });
    await broker.close();
    expect((globalThis as any).nodeRepl).toBe(previousNodeRepl);

    // Late resolution of setupBrowserRuntime must NOT revive the broker or run discovery
    resolveSetup({ browsers: { get: fake.get } });
    const result = await pendingCall;
    expect(result.success).toBe(false);
    expect((result.contentItems[0] as { text: string }).text).toContain('closed');
    expect(fake.get).not.toHaveBeenCalled();
    expect(fake.close).toHaveBeenCalledOnce();
    expect((globalThis as any).nodeRepl).toBe(previousNodeRepl);

    await broker.handleTurnEnded('late-turn');
    expect(lateTurnHandler).not.toHaveBeenCalled();

    // Subsequent tool calls after close fail immediately without invoking setup again
    const afterClose = await broker.handleToolCall(call({ operation: 'list_tabs' }));
    expect(afterClose.success).toBe(false);
    expect((afterClose.contentItems[0] as { text: string }).text).toContain('closed');
    expect(fake.modules.setupBrowserRuntime).toHaveBeenCalledOnce();
  });

  it('aborts initialization when close() happens while waiting on browsers.get()', async () => {
    const fake = fakeModules();
    let resolveGet!: (browser: typeof fake.browser) => void;
    fake.get.mockImplementationOnce(() => new Promise(resolve => { resolveGet = resolve; }));

    broker = new CodexBrowserBroker({
      sessionId: 's-close-during-get',
      family: 'chrome',
      modules: fake.modules,
    });

    const pending = broker.handleToolCall(call({ operation: 'list_tabs' }));
    await vi.waitFor(() => expect(resolveGet).toBeTypeOf('function'));
    await broker.close();

    resolveGet(fake.browser);
    const result = await pending;
    expect(result.success).toBe(false);
    expect((result.contentItems[0] as { text: string }).text).toContain('closed');
    expect(fake.browser.nameSession).not.toHaveBeenCalled();
    expect(fake.browser.user.openTabs).not.toHaveBeenCalled();
  });

  it('executes both pluginModules.close and authenticatedFetch.close via allSettled even if one rejects', async () => {
    const fake = fakeModules();
    const closeErr = new Error('plugin close boom');
    fake.close.mockRejectedValueOnce(closeErr);
    const authCloseSpy = vi.spyOn(CodexBrowserAuthenticatedFetch.prototype, 'close').mockResolvedValue(undefined);

    try {
      broker = new CodexBrowserBroker({
        sessionId: 's-all-settled',
        family: 'chrome',
        modules: fake.modules,
      });
      expect((await broker.handleToolCall(call({ operation: 'list_tabs' }))).success).toBe(true);

      await expect(broker.close()).rejects.toThrow('plugin close boom');
      expect(fake.close).toHaveBeenCalledOnce();
      expect(authCloseSpy).toHaveBeenCalledOnce();
    } finally {
      authCloseSpy.mockRestore();
    }
  });
});
