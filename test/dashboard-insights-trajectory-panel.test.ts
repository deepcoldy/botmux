import React from 'react';
import TestRenderer, { act, type ReactTestInstance } from 'react-test-renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { requestJson, sendJson } from '../src/dashboard/web/dashboard-api.js';
import { TrajectoryExplorerPanel } from '../src/dashboard/web/insights-trajectory-panel.js';

vi.mock('../src/dashboard/web/dashboard-api.js', () => ({
  requestJson: vi.fn(),
  sendJson: vi.fn(),
}));
vi.mock('../src/dashboard/web/control-csrf.js', () => ({ controlCsrfHeaders: () => ({}) }));

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

const requestMock = vi.mocked(requestJson);
const sendMock = vi.mocked(sendJson);
const renderers: TestRenderer.ReactTestRenderer[] = [];

function textOf(node: ReactTestInstance): string {
  return node.children.map(child => typeof child === 'string' ? child : textOf(child)).join('');
}

function buttonWithText(renderer: TestRenderer.ReactTestRenderer, ...texts: string[]): ReactTestInstance {
  const button = renderer.root.findAllByType('button').find(candidate => texts.some(text => textOf(candidate).includes(text)));
  if (!button) throw new Error(`Button containing ${texts.join(' / ')} not found`);
  return button;
}

function session(id: string, cleanTitle: string) {
  return {
    id, agent: 'claude', project: 'synthetic', cleanTitle,
    startedAt: '2026-12-27T00:00:00.000Z', endedAt: '2026-12-27T00:01:00.000Z',
    messageCount: 1, userMessageCount: 1, totalOutputTokens: 10, peakContextTokens: 100,
    compactionCount: 0, toolFailureCount: 0, healthGrade: 'A', healthScore: 100,
    cwd: '/tmp/synthetic', gitBranch: 'main', models: [], botmuxSessionId: null, botmux: null,
  };
}

async function flush(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

async function renderPanel(): Promise<TestRenderer.ReactTestRenderer> {
  let renderer!: TestRenderer.ReactTestRenderer;
  await act(async () => {
    renderer = TestRenderer.create(React.createElement(TrajectoryExplorerPanel));
    await Promise.resolve();
  });
  renderers.push(renderer);
  await flush();
  return renderer;
}

beforeEach(() => {
  requestMock.mockReset();
  sendMock.mockReset();
  sendMock.mockResolvedValue({ ok: true, body: { ok: true } } as any);
  requestMock.mockImplementation(async (url: string) => {
    if (url.includes('/status')) {
      return { available: true, totalSessions: 0, agents: [], botmuxAntigravityDirs: 0 } as any;
    }
    if (url.includes('/sessions?')) return { total: 0, sessions: [] } as any;
    if (url.includes('/by-session/')) return await new Promise(() => {});
    throw new Error(`Unexpected request: ${url}`);
  });
});

afterEach(() => {
  for (const renderer of renderers.splice(0)) act(() => renderer.unmount());
});

describe('TrajectoryExplorerPanel request state', () => {
  it('stops after a usage failure and retries only on explicit user action', async () => {
    requestMock.mockImplementation(async (url: string) => {
      if (url.includes('/usage')) throw new Error('synthetic usage unavailable');
      if (url.includes('/status')) return { available: true, totalSessions: 0, agents: [], botmuxAntigravityDirs: 0 } as any;
      if (url.includes('/sessions?')) return { total: 0, sessions: [] } as any;
      throw new Error(`Unexpected request: ${url}`);
    });
    const renderer = await renderPanel();
    const usageCalls = () => requestMock.mock.calls.filter(([url]) => String(url).includes('/usage')).length;

    await act(async () => { buttonWithText(renderer, 'Usage', '多端用量统计').props.onClick(); });
    await flush();
    expect(usageCalls()).toBe(1);
    expect(renderer.root.findByProps({ 'data-testid': 'trajectory-usage-error' })).toBeDefined();

    await act(async () => { buttonWithText(renderer, 'Sessions', '轨迹浏览').props.onClick(); });
    await act(async () => { buttonWithText(renderer, 'Usage', '多端用量统计').props.onClick(); });
    await flush();
    expect(usageCalls()).toBe(1);

    await act(async () => { buttonWithText(renderer, 'Retry', '重试').props.onClick(); });
    await flush();
    expect(usageCalls()).toBe(2);
  });

  it('requests and renders the next session page using its offset', async () => {
    requestMock.mockImplementation(async (url: string) => {
      if (url.includes('/status')) {
        return { available: true, totalSessions: 101, agents: [{ name: 'claude', sessionCount: 101 }], botmuxAntigravityDirs: 0 } as any;
      }
      if (url.includes('/sessions?')) {
        const offset = Number(new URL(`http://localhost${url}`).searchParams.get('offset'));
        return (offset === 100
          ? { total: 101, sessions: [session('session-page-2', 'second-page-title')] }
          : { total: 101, sessions: [session('session-page-1', 'first-page-title')] }) as any;
      }
      if (url.includes('/by-session/')) return await new Promise(() => {});
      throw new Error(`Unexpected request: ${url}`);
    });
    const renderer = await renderPanel();
    expect(textOf(renderer.root)).toContain('first-page-title');

    await act(async () => { buttonWithText(renderer, 'Next', '下一页').props.onClick(); });
    await flush();
    expect(requestMock.mock.calls.some(([url]) => String(url).includes('/sessions?') && String(url).includes('offset=100'))).toBe(true);
    expect(textOf(renderer.root)).toContain('second-page-title');
    expect(textOf(renderer.root.findByProps({ 'data-testid': 'trajectory-pagination' }))).toContain('101–101 / 101');
  });

  it('refreshes the current page when a deferred sync completes after paging', async () => {
    requestMock.mockImplementation(async (url: string) => {
      if (url.includes('/status')) {
        return { available: true, totalSessions: 101, agents: [{ name: 'claude', sessionCount: 101 }], botmuxAntigravityDirs: 0 } as any;
      }
      if (url.includes('/sessions?')) {
        const offset = Number(new URL(`http://localhost${url}`).searchParams.get('offset'));
        return (offset === 100
          ? { total: 101, sessions: [session('session-page-2', 'PAGE_TWO')] }
          : { total: 101, sessions: [session('session-page-1', 'PAGE_ONE')] }) as any;
      }
      if (url.includes('/by-session/')) return await new Promise(() => {});
      throw new Error(`Unexpected request: ${url}`);
    });
    const renderer = await renderPanel();
    await act(async () => { buttonWithText(renderer, 'Next', '下一页').props.onClick(); });
    await flush();
    expect(textOf(renderer.root)).toContain('PAGE_TWO');

    let releaseSync!: () => void;
    sendMock.mockImplementation(() => new Promise(resolve => {
      releaseSync = () => resolve({ ok: true, body: { ok: true } } as any);
    }) as any);
    await act(async () => {
      buttonWithText(renderer, 'Refresh & Sync', '刷新并同步').props.onClick();
      await Promise.resolve();
    });
    expect(sendMock).toHaveBeenCalledTimes(1);
    await act(async () => { buttonWithText(renderer, 'Previous', '上一页').props.onClick(); });
    await flush();
    expect(textOf(renderer.root)).toContain('PAGE_ONE');

    await act(async () => { releaseSync(); await Promise.resolve(); });
    await flush();
    const offsets = requestMock.mock.calls
      .map(([url]) => String(url))
      .filter(url => url.includes('/sessions?'))
      .map(url => Number(new URL(`http://localhost${url}`).searchParams.get('offset')));
    expect(offsets.filter(offset => offset === 100)).toHaveLength(1);
    expect(offsets.at(-1)).toBe(0);
    expect(textOf(renderer.root)).toContain('PAGE_ONE');
    expect(textOf(renderer.root.findByProps({ 'data-testid': 'trajectory-pagination' }))).toContain('1–1 / 101');
  });
});
