import { afterEach, expect, it, vi } from 'vitest';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { normalizeCodexBrowserConfig } from '../src/core/codex-browser-config.js';
import { CODEX_BROWSER_DYNAMIC_TOOL, CodexBrowserBroker, TOOL_TIMEOUT_MS } from '../src/services/codex-browser-broker.js';
import { launchExtension } from '../src/services/browser-extension.js';

const config = { id: 'preview', origin: 'https://example.test', executable: join(tmpdir(), 'example-provider'), description: 'Preview mode' };
const other = { ...config, id: 'contrast' };
let broker: CodexBrowserBroker;
afterEach(async () => { vi.useRealTimers(); await broker?.close(); });

function setup(enabled = true, options: {
  extensionClose?: () => Promise<void>;
  moduleClose?: () => Promise<void>;
  setupRuntime?: () => Promise<void>;
} = {}) {
  let open = true;
  const tab = { id: '17', title: async () => 'Example', url: vi.fn(async () => config.origin + '/'),
    back: async () => {}, forward: async () => {}, goto: async () => {}, screenshot: async () => new Uint8Array(),
    markDeliverable: async () => {}, markHandoff: async () => {},
    close: vi.fn(async () => {}), reload: vi.fn(async () => {}) };
  const requestApproval = vi.fn(async () => ({ action: 'accept' as 'accept' | 'decline' }));
  const close = vi.fn(options.extensionClose ?? (async () => {}));
  const closeModules = vi.fn(options.moduleClose ?? (async () => {}));
  const setupRuntime = vi.fn(options.setupRuntime ?? (async () => {}));
  const unexpectedExit = new Promise<void>(() => {});
  const launch = vi.fn((_extension: typeof config, _tabId: string) => ({ ready: Promise.resolve(), unexpectedExit, close }));
  broker = new CodexBrowserBroker({
    sessionId: 'test', family: 'chrome', autoApproveOrigins: true, requestApproval,
    extensions: enabled ? [config, other] : undefined, launchExtension: launch,
    modules: {
      async setupBrowserRuntime() { await setupRuntime(); return { browsers: { async get() { return {
        browserId: 'fake', async nameSession() {},
        tabs: { async get() { return tab; }, async list() { return []; },
          async new() { throw new Error('unused'); }, async selected() { return undefined; } },
        user: { async openTabs() { return open ? [{ id: '17', url: config.origin, title: 'Test' }] : []; }, async claimTab() { return tab; } },
      }; } } }; }, async handleRpc() { return {}; }, close: closeModules,
    },
  });
  const call = (operation: string, extensionId = config.id, turnId = 'turn') => broker.handleToolCall({
    tool: 'botmux_browser', arguments: { operation, tabId: '17', extensionId }, callId: 'call', threadId: 'thread', turnId,
  });
  return { call, close, closeModules, launch, requestApproval, setupRuntime, tab, unexpectedExit,
    setOpenTabs(value: boolean) { open = value; } };
}

const start = 'extension_start';
const stop = 'extension_stop';
it('keeps the default schema and refuses an unregistered provider', async () => {
  const h = setup(false);
  expect(broker.dynamicTool).toBe(CODEX_BROWSER_DYNAMIC_TOOL);
  await h.call('claim_tab');
  expect((await h.call(start)).success).toBe(false);
  expect(h.launch).not.toHaveBeenCalled();
});

it('rejects ambiguous registrations before starting the runner', () => {
  const parse = (...extensions: unknown[]) => normalizeCodexBrowserConfig({ enabled: true, extensions });
  expect(parse(config)?.extensions).toEqual([config]);
  expect(() => parse(config, config)).toThrow();
  for (const bad of [{ executable: 'relative' }, { id: '../other' }, { description: 'x\ny' },
    { origin: 'http://example.test' }, { origin: 'https://*.example.test' }, { origin: config.origin + '/path' }]) {
    expect(() => parse({ ...config, ...bad })).toThrow();
  }
});

it('requires explicit claim, exact origin and a separate human grant even with site delegation', async () => {
  const h = setup();
  expect(JSON.stringify(broker.dynamicTool)).not.toContain('example-provider');
  await h.call('tab_info');
  expect((await h.call(start)).success).toBe(false);
  await h.call('claim_tab');
  expect((await h.call(start, 'unknown')).success).toBe(false);
  h.tab.url.mockResolvedValueOnce(config.origin + '.invalid/');
  expect((await h.call(start)).success).toBe(false);
  h.requestApproval.mockResolvedValue({ action: 'decline' });
  expect((await h.call(start)).success).toBe(false);
  expect(h.requestApproval).toHaveBeenCalledOnce();
  expect(h.launch).not.toHaveBeenCalled();
});

it.each(['turn', 'timeout', 'navigation', 'close'])('rejects approval invalidated by %s', async reason => {
  const h = setup();
  await h.call('claim_tab');
  vi.useFakeTimers();
  h.requestApproval.mockImplementation(async () => {
    if (reason === 'turn') await broker.handleTurnEnded('turn');
    if (reason === 'timeout') vi.advanceTimersByTime(TOOL_TIMEOUT_MS - 500);
    if (reason === 'navigation') h.tab.url.mockResolvedValue('https://other.test/');
    if (reason === 'close') await h.call('close_tab');
    return { action: 'accept' };
  });
  expect((await h.call(start)).success).toBe(false);
  expect(h.launch).not.toHaveBeenCalled();
});

it('limits grants by registration and releases only the owning turn', async () => {
  const h = setup();
  await h.call('claim_tab');
  expect((await h.call(start)).success).toBe(true);
  expect(h.launch).toHaveBeenCalledWith(config, '17');
  expect((await h.call(start)).success).toBe(false);
  await broker.handleTurnEnded('other');
  expect((await h.call(stop, config.id, 'other')).success).toBe(false);
  expect(h.close).not.toHaveBeenCalled();
  await broker.handleTurnEnded('turn');
  expect(h.close).toHaveBeenCalledOnce();
  expect((await h.call(start, config.id, 'next')).success).toBe(true);
  await h.call(stop, config.id, 'next');
  expect(h.requestApproval).toHaveBeenCalledOnce();
  h.requestApproval.mockResolvedValue({ action: 'decline' });
  expect((await h.call(start, other.id, 'next')).success).toBe(false);
});

it.each(['close_tab', 'disconnect', 'shutdown', 'startup failure'])('cleans up on %s', async reason => {
  const h = setup();
  await h.call('claim_tab');
  if (reason === 'startup failure') h.launch.mockImplementation(() => ({ ready: Promise.reject(Error('startup')), unexpectedExit: h.unexpectedExit, close: h.close }));
  expect((await h.call(start)).success).toBe(reason !== 'startup failure');
  if (reason === 'close_tab') await h.call('close_tab');
  if (reason === 'disconnect') {
    h.tab.reload.mockRejectedValueOnce(Error('Browser is not available: test'));
    await h.call('reload');
  }
  if (reason === 'shutdown') await broker.close();
  expect(h.close).toHaveBeenCalledOnce();
});

it('does not reactivate after an uncertain cleanup', async () => {
  const h = setup();
  await h.call('claim_tab');
  await h.call(start);
  h.close.mockRejectedValueOnce(Error('uncertain'));
  expect((await h.call(stop)).success).toBe(false);
  expect((await h.call(start)).success).toBe(false);
  expect(h.launch).toHaveBeenCalledOnce();
  await expect(broker.close()).rejects.toThrow('uncertain');
  broker = undefined!;
});

it.skipIf(process.platform === 'win32').each(['', 'sleep 1 &'])('rejects a dead provider even with inherited stdout (%s)', async helper => {
  const dir = mkdtempSync(join(tmpdir(), 'extension-exit-'));
  try {
    const executable = join(dir, 'provider');
    writeFileSync(executable, `#!/bin/sh\nread -r request\necho ready\n${helper}\nexit 0\n`, { mode: 0o700 });
    const h = setup();
    await h.call('claim_tab');
    let launched = false;
    h.launch.mockImplementation((extension, tabId) => {
      launched = true;
      return launchExtension({ ...extension, executable }, tabId);
    });
    h.tab.url.mockImplementation(async () => {
      if (launched) await new Promise(resolve => setTimeout(resolve, 75));
      return config.origin + '/';
    });
    const result = await h.call(start);
    const text = result.contentItems[0]?.type === 'inputText' ? result.contentItems[0].text : '';
    const cleanup = await broker.close().then(() => 'confirmed', () => 'failed');
    broker = undefined!;
    expect(cleanup).toBe('failed');
    expect(result.success).toBe(false);
    expect(text).toContain('cleanup not confirmed');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

it('waits for extension and module teardown before reviving a dead runtime', async () => {
  let release!: () => void;
  let moduleClosed = false;
  let markStarted!: () => void;
  const moduleStarted = new Promise<void>(resolve => { markStarted = resolve; });
  const moduleClosing = new Promise<void>(resolve => {
    release = () => { moduleClosed = true; resolve(); };
  });
  const h = setup(true, {
    extensionClose: async () => { throw new Error('uncertain'); },
    moduleClose: () => { markStarted(); return moduleClosing; },
  });
  await h.call('claim_tab');
  expect((await h.call(start)).success).toBe(true);
  h.tab.reload.mockRejectedValueOnce(Error('Browser Node runtime exited: test'));
  let settled = false;
  const result = h.call('reload').then(value => { settled = true; return value; });
  await moduleStarted;
  await new Promise(resolve => setTimeout(resolve, 0));
  const settledBeforeRelease = settled;
  release();
  const failed = await result;
  const next = await h.call('list_tabs');
  const setupCount = h.setupRuntime.mock.calls.length;
  const closedBeforeRestart = moduleClosed;
  await broker.close().catch(() => {});
  broker = undefined!;
  expect(setupCount).toBe(2);
  expect(closedBeforeRestart).toBe(true);
  expect(settledBeforeRelease).toBe(false);
  expect(failed.success).toBe(false);
  expect(next.success).toBe(true);
});

it('reclaims and stops an extension when openTabs proves its tab disappeared', async () => {
  const h = setup();
  await h.call('claim_tab');
  expect((await h.call(start)).success).toBe(true);
  h.setOpenTabs(false);
  expect((await h.call('list_tabs')).success).toBe(true);
  expect(h.close).toHaveBeenCalledOnce();
  expect((await h.call(start)).success).toBe(false);
  expect(h.launch).toHaveBeenCalledOnce();
});

it.skipIf(process.platform === 'win32')('sends a fixed request to a child and waits for EOF cleanup', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'extension-test-'));
  try {
    const executable = join(dir, 'fixture with spaces');
    writeFileSync(executable, `#!/bin/sh
read -r request
test "$request" = '{"version":1,"id":"preview","origin":"https://example.test","tabId":"17"}' || exit 1
echo ready
if read -r extra; then exit 1; fi
exit 0
`, { mode: 0o700 });
    const instance = launchExtension({ ...config, executable }, '17');
    await instance.ready;
    await instance.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

it('invalidates the claim on transport loss while checking an extension target', async () => {
  const h = setup();
  await h.call('claim_tab');
  h.tab.url.mockRejectedValueOnce(Error('Browser is not available: lost'));
  expect((await h.call(start)).success).toBe(false);
  expect((await h.call(start)).success).toBe(false);
  expect(h.launch).not.toHaveBeenCalled();
});

it('never leaves an unowned process when cancellation races the final URL check', async () => {
  const h = setup();
  await h.call('claim_tab');
  vi.useFakeTimers();
  let resolve!: (url: string) => void;
  const url = new Promise<string>(done => { resolve = done; });
  h.tab.url.mockResolvedValueOnce(config.origin + '/').mockImplementationOnce(() => url);
  const result = h.call(start);
  await vi.advanceTimersByTimeAsync(1);
  resolve(config.origin + '/');
  await Promise.resolve();
  await broker.handleTurnEnded('turn');
  expect((await result).success).toBe(false);
  expect(h.close.mock.calls.length).toBe(h.launch.mock.calls.length);
});

it.skipIf(process.platform === 'win32')('distinguishes a clean refusal from a failed cleanup and conceals provider output', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'extension-failure-'));
  try {
    const executable = join(dir, 'fixture');
    writeFileSync(executable, '#!/bin/sh\nread -r request\nexit 0\n', { mode: 0o700 });
    const refused = launchExtension({ ...config, executable }, '17');
    await expect(refused.ready).rejects.toThrow('failed to start');
    await refused.close();
    writeFileSync(executable, '#!/bin/sh\nread -r request\necho private-payload\nexit 1\n');
    const broken = launchExtension({ ...config, executable }, '17');
    await expect(broken.ready).rejects.toThrow(/^Browser extension failed to start$/);
    await expect(broken.close()).rejects.toThrow(/^Browser extension cleanup not confirmed$/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

it.each(['reject', 'throw'])('waits for extension cleanup on shutdown after module %s', async mode => {
  vi.useFakeTimers();
  let released = false;
  const h = setup(true, {
    extensionClose: async () => {
      await new Promise(resolve => setTimeout(resolve, 200));
      released = true;
    },
    moduleClose: () => {
      if (mode === 'throw') throw new Error('module failed');
      return Promise.reject(new Error('module failed'));
    },
  });
  await h.call('claim_tab');
  expect((await h.call(start)).success).toBe(true);
  const result = broker.close().then(() => undefined, error => ({ error, released }));
  await vi.advanceTimersByTimeAsync(200);
  broker = undefined!;
  expect(await result).toEqual({ error: new Error('module failed'), released: true });
});
