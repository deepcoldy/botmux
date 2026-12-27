import React from 'react';
import TestRenderer, { act, type ReactTestInstance } from 'react-test-renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  BotOnboardingCreateButton,
  LazyBotOnboardingHost,
  OPEN_BOT_ONBOARDING_EVENT,
  createBotOnboardingModuleLoader,
  requestOpenBotOnboarding,
  type BotOnboardingDialogProps,
  type BotOnboardingModule,
  type OpenBotOnboardingOptions,
} from '../src/dashboard/web/bot-onboarding-events.js';

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function textOf(node: ReactTestInstance | string): string {
  if (typeof node === 'string') return node;
  return node.children.map(child => textOf(child as ReactTestInstance | string)).join('');
}

async function flush(turns = 8): Promise<void> {
  await act(async () => {
    for (let i = 0; i < turns; i += 1) await Promise.resolve();
  });
}

function createWindowStub(): EventTarget & {
  setTimeout: typeof setTimeout;
  clearTimeout: typeof clearTimeout;
  setInterval: typeof setInterval;
  clearInterval: typeof clearInterval;
  location: { hash: string };
} {
  const target = new EventTarget();
  return Object.assign(target, {
    setTimeout: (fn: () => void, ms?: number) => setTimeout(fn, ms),
    clearTimeout: (id: ReturnType<typeof setTimeout>) => clearTimeout(id),
    setInterval: (fn: () => void, ms?: number) => setInterval(fn, ms),
    clearInterval: (id: ReturnType<typeof setInterval>) => clearInterval(id),
    location: { hash: '#/' },
  });
}

let renderer: TestRenderer.ReactTestRenderer | undefined;
let windowStub: ReturnType<typeof createWindowStub>;

beforeEach(() => {
  windowStub = createWindowStub();
  vi.stubGlobal('window', windowStub);
});

afterEach(async () => {
  if (renderer) {
    await act(async () => {
      renderer!.unmount();
    });
    renderer = undefined;
  }
  vi.unstubAllGlobals();
});

describe('LazyBotOnboardingHost lazy loading and event preservation', () => {
  it('does not load or render BotOnboardingDialog on initial mount', async () => {
    const importer = vi.fn<() => Promise<BotOnboardingModule>>();
    const loadModule = createBotOnboardingModuleLoader(importer);

    await act(async () => {
      renderer = TestRenderer.create(React.createElement(LazyBotOnboardingHost, { loadModule }));
    });
    await flush();

    expect(importer).not.toHaveBeenCalled();
    expect(renderer!.toJSON()).toBeNull();
  });

  it('shows loading fallback on first event, resolves lazily, and preserves event options', async () => {
    const gate = deferred<BotOnboardingModule>();
    const importer = vi.fn(() => gate.promise);
    const loadModule = createBotOnboardingModuleLoader(importer);
    const seenProps: BotOnboardingDialogProps[] = [];
    const syncSpy = vi.fn((sourceAppId?: string, sourceDefaults?: unknown) => {
      // Simulate real bot-onboarding.tsx openBotOnboarding dispatching an echo event.
      windowStub.dispatchEvent(new Event(OPEN_BOT_ONBOARDING_EVENT));
      return Promise.resolve({ sourceAppId, sourceDefaults }).then(() => undefined);
    });

    function FakeDialog(props: BotOnboardingDialogProps): React.JSX.Element {
      seenProps.push(props);
      return React.createElement(
        'dialog',
        { 'data-fake-onboarding-dialog': '', 'data-open': String(props.open) },
        React.createElement('button', { type: 'button', 'data-close-dialog': '', onClick: props.onClose }, 'close'),
      );
    }

    await act(async () => {
      renderer = TestRenderer.create(React.createElement(LazyBotOnboardingHost, { loadModule }));
    });

    const options: OpenBotOnboardingOptions = {
      initialProvider: 'wecom',
      sourceAppId: 'cli_source_1',
      sourceDefaults: { cliId: 'codex', workingDir: '/workspace/demo', dirMode: 'fixed' },
    };

    await act(async () => {
      requestOpenBotOnboarding(options);
    });

    expect(importer).toHaveBeenCalledTimes(1);
    expect(renderer!.root.findAll(n => n.props['data-onboarding-loading'] !== undefined)).toHaveLength(1);
    expect(renderer!.root.findAll(n => n.props['data-fake-onboarding-dialog'] !== undefined)).toHaveLength(0);

    gate.resolve({ BotOnboardingDialog: FakeDialog, openBotOnboarding: syncSpy });
    await flush();

    expect(renderer!.root.findAll(n => n.props['data-onboarding-loading'] !== undefined)).toHaveLength(0);
    const dialog = renderer!.root.find(n => n.props['data-fake-onboarding-dialog'] !== undefined);
    expect(dialog.props['data-open']).toBe('true');
    // Sync called exactly once (echo event ignored without re-entrancy loop).
    expect(syncSpy).toHaveBeenCalledTimes(1);
    expect(syncSpy).toHaveBeenCalledWith('cli_source_1', {
      cliId: 'codex',
      workingDir: '/workspace/demo',
      dirMode: 'fixed',
    });
    expect(seenProps.at(-1)?.initialOptions).toEqual(options);
  });

  it('does not clobber clone state on a plain OPEN_BOT_ONBOARDING_EVENT without detail', async () => {
    const syncSpy = vi.fn();
    function FakeDialog(props: BotOnboardingDialogProps): React.JSX.Element {
      return React.createElement('div', { 'data-fake-dialog': '', 'data-open': String(props.open) });
    }
    const loadModule = createBotOnboardingModuleLoader(async () => ({
      BotOnboardingDialog: FakeDialog,
      openBotOnboarding: syncSpy,
    }));

    await act(async () => {
      renderer = TestRenderer.create(React.createElement(LazyBotOnboardingHost, { loadModule }));
    });
    await act(async () => {
      windowStub.dispatchEvent(new Event(OPEN_BOT_ONBOARDING_EVENT));
    });
    await flush();

    expect(syncSpy).not.toHaveBeenCalled();
    expect(renderer!.root.find(n => n.props['data-fake-dialog'] !== undefined).props['data-open']).toBe('true');
  });

  it('deduplicates concurrent loads and applies the latest event options', async () => {
    const gate = deferred<BotOnboardingModule>();
    const importer = vi.fn(() => gate.promise);
    const loadModule = createBotOnboardingModuleLoader(importer);
    const received: Array<OpenBotOnboardingOptions | undefined> = [];

    function FakeDialog(props: BotOnboardingDialogProps): React.JSX.Element {
      received.push(props.initialOptions);
      return React.createElement('div', { 'data-fake-dialog': '', 'data-open': String(props.open) });
    }

    await act(async () => {
      renderer = TestRenderer.create(React.createElement(LazyBotOnboardingHost, { loadModule }));
    });

    await act(async () => {
      requestOpenBotOnboarding({ initialProvider: 'lark', sourceAppId: 'cli_first' });
      requestOpenBotOnboarding({ initialProvider: 'wecom', sourceAppId: 'cli_second' });
    });

    expect(importer).toHaveBeenCalledTimes(1);

    gate.resolve({ BotOnboardingDialog: FakeDialog });
    await flush();

    expect(received.at(-1)).toEqual({ initialProvider: 'wecom', sourceAppId: 'cli_second' });
  });

  it('supports close and instant second open without re-importing the module', async () => {
    const syncSpy = vi.fn();
    const received: Array<BotOnboardingDialogProps> = [];
    function FakeDialog(props: BotOnboardingDialogProps): React.JSX.Element {
      received.push(props);
      return React.createElement(
        'div',
        { 'data-fake-dialog': '', 'data-open': String(props.open) },
        React.createElement('button', { type: 'button', 'data-close-btn': '', onClick: props.onClose }, 'close'),
      );
    }
    const importer = vi.fn(async () => ({
      BotOnboardingDialog: FakeDialog,
      openBotOnboarding: syncSpy,
    }));
    const loadModule = createBotOnboardingModuleLoader(importer);

    await act(async () => {
      renderer = TestRenderer.create(React.createElement(LazyBotOnboardingHost, { loadModule }));
    });

    await act(async () => {
      requestOpenBotOnboarding({ initialProvider: 'lark' });
    });
    await flush();
    expect(importer).toHaveBeenCalledTimes(1);
    expect(renderer!.root.find(n => n.props['data-fake-dialog'] !== undefined).props['data-open']).toBe('true');

    // Close the dialog.
    await act(async () => {
      renderer!.root.find(n => n.props['data-close-btn'] !== undefined).props.onClick();
    });
    expect(renderer!.root.find(n => n.props['data-fake-dialog'] !== undefined).props['data-open']).toBe('false');

    // Re-open with new options — should not call importer again.
    await act(async () => {
      requestOpenBotOnboarding({ initialProvider: 'wecom', sourceAppId: 'cli_reopen', sourceDefaults: { cliId: 'codex' } });
    });
    expect(importer).toHaveBeenCalledTimes(1);
    expect(renderer!.root.find(n => n.props['data-fake-dialog'] !== undefined).props['data-open']).toBe('true');
    expect(received.at(-1)?.initialOptions).toEqual({
      initialProvider: 'wecom',
      sourceAppId: 'cli_reopen',
      sourceDefaults: { cliId: 'codex' },
    });
    expect(syncSpy).toHaveBeenCalledWith('cli_reopen', { cliId: 'codex' });
  });

  it('degrades gracefully on load failure and retries with preserved event options', async () => {
    const firstAttempt = deferred<BotOnboardingModule>();
    const secondAttempt = deferred<BotOnboardingModule>();
    const importer = vi.fn<() => Promise<BotOnboardingModule>>()
      .mockImplementationOnce(() => firstAttempt.promise)
      .mockImplementationOnce(() => secondAttempt.promise);
    const loadModule = createBotOnboardingModuleLoader(importer);
    const onLoadError = vi.fn(() => false);
    const received: Array<OpenBotOnboardingOptions | undefined> = [];
    const syncSpy = vi.fn();

    function FakeDialog(props: BotOnboardingDialogProps): React.JSX.Element {
      received.push(props.initialOptions);
      return React.createElement('div', { 'data-fake-dialog': '', 'data-open': String(props.open) });
    }

    await act(async () => {
      renderer = TestRenderer.create(React.createElement(LazyBotOnboardingHost, {
        loadModule,
        onLoadError,
      }));
    });

    const originalOptions: OpenBotOnboardingOptions = {
      initialProvider: 'wecom',
      sourceAppId: 'cli_retry',
      sourceDefaults: { cliId: 'codex' },
    };

    await act(async () => {
      requestOpenBotOnboarding(originalOptions);
    });

    const networkError = new Error('chunk fetch failed');
    firstAttempt.reject(networkError);
    await flush();

    expect(onLoadError).toHaveBeenCalledWith(networkError);
    const errorDialog = renderer!.root.find(n => n.props['data-onboarding-load-error'] !== undefined);
    expect(textOf(errorDialog)).toContain('chunk fetch failed');

    // Click Retry — must re-invoke importer and keep originalOptions intact.
    const retryBtn = errorDialog.find(n => n.type === 'button' && String(n.props.className ?? '').includes('primary'));
    await act(async () => {
      retryBtn.props.onClick();
    });

    expect(importer).toHaveBeenCalledTimes(2);
    expect(renderer!.root.findAll(n => n.props['data-onboarding-loading'] !== undefined)).toHaveLength(1);

    secondAttempt.resolve({ BotOnboardingDialog: FakeDialog, openBotOnboarding: syncSpy });
    await flush();

    expect(renderer!.root.findAll(n => n.props['data-onboarding-load-error'] !== undefined)).toHaveLength(0);
    expect(renderer!.root.find(n => n.props['data-fake-dialog'] !== undefined).props['data-open']).toBe('true');
    expect(received.at(-1)).toEqual(originalOptions);
    expect(syncSpy).toHaveBeenCalledWith('cli_retry', { cliId: 'codex' });
  });

  it('cancels opening when user dismisses the loading fallback before chunk resolves', async () => {
    const gate = deferred<BotOnboardingModule>();
    const importer = vi.fn(() => gate.promise);
    const loadModule = createBotOnboardingModuleLoader(importer);

    function FakeDialog(props: BotOnboardingDialogProps): React.JSX.Element {
      return React.createElement('div', { 'data-fake-dialog': '', 'data-open': String(props.open) });
    }

    await act(async () => {
      renderer = TestRenderer.create(React.createElement(LazyBotOnboardingHost, { loadModule }));
    });

    await act(async () => {
      requestOpenBotOnboarding({ initialProvider: 'lark' });
    });

    const loadingDialog = renderer!.root.find(n => n.props['data-onboarding-loading'] !== undefined);
    const closeBtn = loadingDialog.find(n => n.type === 'button');
    await act(async () => {
      closeBtn.props.onClick();
    });

    expect(renderer!.toJSON()).toBeNull();

    // Even after the slow chunk finishes, dialog must stay closed.
    gate.resolve({ BotOnboardingDialog: FakeDialog });
    await flush();
    expect(renderer!.toJSON()).toBeNull();

    // Next open uses the already-cached module immediately without re-importing.
    await act(async () => {
      requestOpenBotOnboarding({ initialProvider: 'wecom' });
    });
    expect(importer).toHaveBeenCalledTimes(1);
    expect(renderer!.root.find(n => n.props['data-fake-dialog'] !== undefined).props['data-open']).toBe('true');
  });

  it('keeps loading state when onLoadError handles recovery (e.g. stale chunk reload)', async () => {
    const gate = deferred<BotOnboardingModule>();
    const loadModule = createBotOnboardingModuleLoader(() => gate.promise);
    const onLoadError = vi.fn(() => true);

    await act(async () => {
      renderer = TestRenderer.create(React.createElement(LazyBotOnboardingHost, { loadModule, onLoadError }));
    });

    await act(async () => {
      requestOpenBotOnboarding();
    });
    gate.reject(new Error('Failed to fetch dynamically imported module'));
    await flush();

    expect(onLoadError).toHaveBeenCalledTimes(1);
    expect(renderer!.root.findAll(n => n.props['data-onboarding-load-error'] !== undefined)).toHaveLength(0);
    expect(renderer!.root.findAll(n => n.props['data-onboarding-loading'] !== undefined)).toHaveLength(1);
  });

  it('triggers lazy loading from lightweight BotOnboardingCreateButton', async () => {
    const syncSpy = vi.fn();
    function FakeDialog(props: BotOnboardingDialogProps): React.JSX.Element {
      return React.createElement('div', { 'data-fake-dialog': '', 'data-open': String(props.open) });
    }
    const importer = vi.fn(async () => ({
      BotOnboardingDialog: FakeDialog,
      openBotOnboarding: syncSpy,
    }));
    const loadModule = createBotOnboardingModuleLoader(importer);

    await act(async () => {
      renderer = TestRenderer.create(React.createElement(
        React.Fragment,
        null,
        React.createElement(BotOnboardingCreateButton, { className: 'sidebar-create-btn' }, 'Create Bot'),
        React.createElement(LazyBotOnboardingHost, { loadModule }),
      ));
    });

    expect(importer).not.toHaveBeenCalled();

    const trigger = renderer!.root.find(n => n.type === 'button' && n.props.className === 'sidebar-create-btn');
    await act(async () => {
      trigger.props.onClick();
    });
    await flush();

    expect(importer).toHaveBeenCalledTimes(1);
    expect(syncSpy).toHaveBeenCalledWith(undefined, undefined);
    expect(renderer!.root.find(n => n.props?.['data-fake-dialog'] !== undefined).props['data-open']).toBe('true');
  });

  it('integrates with real bot-onboarding.tsx lazily and preserves clone defaults on first trigger', async () => {
    const fetchCalls: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      fetchCalls.push(url);
      if (url === '/api/cli-options') {
        return new Response(JSON.stringify({
          canCreateWecomBot: true,
          options: [{ id: 'codex', label: 'Codex', modelChoices: [] }],
          ttadkModelSuggestions: [],
          webSession: { status: 'scan_required' },
        }), { status: 200 });
      }
      if (url.startsWith('/api/cli-options/')) {
        return new Response(JSON.stringify({ status: 'available', models: [] }), { status: 200 });
      }
      throw new Error(`unexpected fetch: ${url}`);
    }));

    let loadPromise: Promise<BotOnboardingModule> | undefined;
    const importer = vi.fn(() => {
      loadPromise = import('../src/dashboard/web/bot-onboarding.js');
      return loadPromise;
    });
    const loadModule = createBotOnboardingModuleLoader(importer);

    await act(async () => {
      renderer = TestRenderer.create(React.createElement(
        'div',
        null,
        React.createElement(BotOnboardingCreateButton, { className: 'sidebar-create-btn' }, 'Create Bot'),
        React.createElement(LazyBotOnboardingHost, { loadModule }),
      ));
    });
    await flush();

    // Before first trigger: module is not imported and no management CLI probe runs.
    expect(importer).not.toHaveBeenCalled();
    expect(fetchCalls).toEqual([]);

    // Trigger clone onboarding before bot-onboarding.tsx has ever been loaded.
    await act(async () => {
      requestOpenBotOnboarding({
        sourceAppId: 'cli_clone_src',
        sourceDefaults: { cliId: 'codex', workingDir: '/tmp/cloned-repo', dirMode: 'fixed' },
      });
    });
    expect(loadPromise).toBeDefined();
    await act(async () => {
      await loadPromise;
    });
    await flush(16);

    expect(importer).toHaveBeenCalledTimes(1);
    expect(fetchCalls).toContain('/api/cli-options');
    expect(renderer!.root.findAll(n => n.type === 'form' && n.props.id === 'onboarding-form')).toHaveLength(1);
    // Clone defaults preserved across lazy load: workingDir prefilled and WeCom switch hidden.
    expect(renderer!.root.findByProps({ id: 'ob-dir' }).props.value).toBe('/tmp/cloned-repo');
    expect(renderer!.root.findAll(n => n.props['data-onboarding-platform-switch'] !== undefined)).toHaveLength(0);

    // Close the real dialog via cancel event, then re-open via BotOnboardingCreateButton as a normal non-clone flow.
    const dialogEl = renderer!.root.find(n => n.type === 'dialog' && n.props.className === 'onboarding-dialog');
    await act(async () => {
      dialogEl.props.onCancel({ preventDefault() {} });
    });
    await flush();

    const createBtn = renderer!.root.find(n => n.type === 'button' && n.props.className === 'sidebar-create-btn');
    await act(async () => {
      createBtn.props.onClick();
    });
    await flush(16);

    expect(importer).toHaveBeenCalledTimes(1);
    expect(renderer!.root.findByProps({ id: 'ob-dir' }).props.value).toBe('');
    expect(renderer!.root.findAll(n => n.props['data-onboarding-platform-switch'] !== undefined)).toHaveLength(1);
  });
});
