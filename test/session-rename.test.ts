import { describe, expect, it, vi } from 'vitest';
import type { DaemonSession } from '../src/core/types.js';
import { effectiveSessionCliId, requestAgentSessionRename, resolveAgentSessionAutoRename } from '../src/core/session-rename.js';

function makeDs(overrides: Partial<DaemonSession> = {}): DaemonSession {
  return {
    session: {
      sessionId: 'session-rename-1',
      chatId: 'oc_chat',
      rootMessageId: 'om_root',
      title: 'Old title',
      status: 'active',
      createdAt: '2026-07-15T00:00:00.000Z',
      cliId: 'codex',
      cliPathOverride: '/bin/codex',
      backendType: 'tmux',
    },
    worker: null,
    workerPort: null,
    workerToken: null,
    larkAppId: 'app',
    chatId: 'oc_chat',
    chatType: 'group',
    scope: 'thread',
    spawnedAt: Date.now(),
    cliVersion: '1',
    lastMessageAt: Date.now(),
    hasHistory: true,
    ...overrides,
  };
}

function liveWorker(send = vi.fn()): any {
  return { killed: false, connected: true, send };
}

describe('requestAgentSessionRename', () => {
  it.each([
    ['codex', '/bin/codex'],
    ['traex', '/bin/traex'],
    ['onlyloops', '/bin/onlyloops'],
    ['claude-code', '/bin/claude'],
  ] as const)('sends the dedicated IPC for live %s sessions', (cliId, cliPathOverride) => {
    const send = vi.fn();
    const ds = makeDs({
      session: { ...makeDs().session, cliId, cliPathOverride },
      worker: liveWorker(send),
    });

    expect(requestAgentSessionRename(ds, '统一标题')).toEqual({ status: 'requested', cliId });
    expect(send).toHaveBeenCalledOnce();
    expect(send).toHaveBeenCalledWith({ type: 'rename_session', title: '统一标题' });
  });

  it('uses adopted CLI metadata ahead of a stale persisted session CLI', () => {
    const send = vi.fn();
    const ds = makeDs({
      session: { ...makeDs().session, cliId: 'claude-code', cliPathOverride: '/bin/claude' },
      adoptedFrom: { cliId: 'codex', cwd: '/repo' },
      worker: liveWorker(send),
    });

    expect(effectiveSessionCliId(ds)).toBe('codex');
    expect(requestAgentSessionRename(ds, 'Adopt title')).toEqual({ status: 'requested', cliId: 'codex' });
    expect(send).toHaveBeenCalledWith({ type: 'rename_session', title: 'Adopt title' });
  });

  it.each([
    ['seed', '/bin/true'],
    ['codex-app', '/bin/codex'],
    ['coco', '/bin/coco'],
  ] as const)('does not leak native rename to unsupported %s adapters', (cliId, cliPathOverride) => {
    const send = vi.fn();
    const ds = makeDs({
      session: { ...makeDs().session, cliId, cliPathOverride },
      worker: liveWorker(send),
    });

    expect(requestAgentSessionRename(ds, 'No leak')).toEqual({ status: 'unsupported', cliId });
    expect(send).not.toHaveBeenCalled();
  });

  it.each(['riff', 'mojo', 'remote-runner'] as const)('never sends a TUI command through the %s backend', backendType => {
    const send = vi.fn();
    const ds = makeDs({
      session: { ...makeDs().session, backendType },
      worker: liveWorker(send),
    });

    expect(requestAgentSessionRename(ds, 'Remote')).toEqual({ status: 'unsupported', cliId: 'codex' });
    expect(send).not.toHaveBeenCalled();
  });

  it.each([
    ['missing', null],
    ['killed', { killed: true, connected: true, send: vi.fn() }],
    ['disconnected', { killed: false, connected: false, send: vi.fn() }],
  ])('reports not_running for a %s worker', (_label, worker) => {
    expect(requestAgentSessionRename(makeDs({ worker: worker as any }), 'Local only'))
      .toEqual({ status: 'not_running', cliId: 'codex' });
  });

  it('keeps the local rename successful when worker IPC throws', () => {
    const ds = makeDs({
      worker: liveWorker(vi.fn(() => { throw new Error('channel closed'); })),
    });

    expect(requestAgentSessionRename(ds, 'Still local')).toEqual({
      status: 'failed',
      cliId: 'codex',
      error: 'channel closed',
    });
  });
});

describe('resolveAgentSessionAutoRename', () => {
  const claude = { cliId: 'claude-code', cliPathOverride: '/bin/claude' } as const;

  it('offers the bare native /rename for a live Claude Code session', () => {
    const send = vi.fn();
    const ds = makeDs({ session: { ...makeDs().session, ...claude }, worker: liveWorker(send) });

    expect(resolveAgentSessionAutoRename(ds)).toEqual({ status: 'available', cliId: 'claude-code', command: '/rename' });
    expect(send).not.toHaveBeenCalled();
  });

  it('follows the adopted CLI ahead of a stale persisted session CLI', () => {
    const ds = makeDs({
      session: { ...makeDs().session, cliId: 'codex', cliPathOverride: '/bin/claude' },
      adoptedFrom: { cliId: 'claude-code', cwd: '/repo' },
      worker: liveWorker(),
    });

    expect(resolveAgentSessionAutoRename(ds)).toMatchObject({ status: 'available', cliId: 'claude-code' });
  });

  it.each([
    ['codex', '/bin/codex'],
    ['traex', '/bin/traex'],
    ['seed', '/bin/true'],
  ] as const)('has nothing to hand over for live %s sessions', (cliId, cliPathOverride) => {
    const ds = makeDs({ session: { ...makeDs().session, cliId, cliPathOverride }, worker: liveWorker() });

    expect(resolveAgentSessionAutoRename(ds)).toEqual({ status: 'unsupported', cliId });
  });

  it.each(['riff', 'mojo', 'remote-runner'] as const)('never offers it through the %s backend', backendType => {
    const ds = makeDs({ session: { ...makeDs().session, ...claude, backendType }, worker: liveWorker() });

    expect(resolveAgentSessionAutoRename(ds)).toEqual({ status: 'unsupported', cliId: 'claude-code' });
  });

  it.each([
    ['missing', null],
    ['killed', { killed: true, connected: true, send: vi.fn() }],
    ['disconnected', { killed: false, connected: false, send: vi.fn() }],
  ])('reports not_running for Claude Code with a %s worker', (_label, worker) => {
    const ds = makeDs({ session: { ...makeDs().session, ...claude }, worker: worker as any });

    expect(resolveAgentSessionAutoRename(ds)).toEqual({ status: 'not_running', cliId: 'claude-code' });
  });

  it('keeps unsupported CLIs on the usage path even without a worker', () => {
    expect(resolveAgentSessionAutoRename(makeDs())).toEqual({ status: 'unsupported', cliId: 'codex' });
  });
});
