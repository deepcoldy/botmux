/**
 * dispatch-launch-reasoning-effort.test.ts
 *
 * Locks the P1 regression closed for the direct-IPC dispatch launch path:
 * when the source requests `reasoningEffort: 'high'`, the value stamped in
 * `session.dispatchLaunchSpec.effective` MUST survive to the spawn config.
 *
 * Before the fix, only `dispatchLaunchSpec` was written by
 * `createDispatchLaunchSession` — `session.reasoningEffort` stayed undefined,
 * so `sessionAgentConfig`'s non-frozen branch fell back to `botCfg.reasoningEffort`,
 * silently downgrading the launch to the target bot's default while the
 * operation record still claimed `high`.
 *
 * The classic Lark `--repo` path, which stamps `session.reasoningEffort` via
 * `evaluateDispatchLaunchBindingApplication`, already worked; this test also captures that
 * shape so future refactors can't diverge the two paths again.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../src/bot-registry.js', () => ({
  getBot: vi.fn(() => ({
    config: { cliId: 'codex', larkAppId: 'cli_target_app' },
    botName: 'TargetBot',
  })),
  getAllBots: vi.fn(() => []),
  getBotBrand: vi.fn(() => 'feishu'),
}));

vi.mock('../src/global-config.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/global-config.js')>();
  return { ...actual, readGlobalConfig: vi.fn(() => ({})) };
});

vi.mock('../src/core/dashboard-events.js', () => ({
  dashboardEventBus: { publish: vi.fn() },
}));

vi.mock('../src/services/session-store.js', async (importOriginal) => {
  const actual = await importOriginal<any>();
  return {
    ...actual,
    updateSession: vi.fn(),
    updateSessionPid: vi.fn(),
    registerSessionBridgeSendMarkerCleanupFence: vi.fn(),
    cleanupSessionBridgeSendMarkers: vi.fn(),
    cleanupSessionBridgeSendMarkersNow: vi.fn(),
  };
});

import {
  __testOnly_sessionAgentConfig as sessionAgentConfig,
} from '../src/core/worker-pool.js';
import { resolveDispatchLaunchSpec } from '../src/core/dispatch-launch-spec.js';
import { createDispatchLaunchSession, init as initSessionStore } from '../src/services/session-store.js';
import { config } from '../src/config.js';
import type { DaemonSession } from '../src/core/types.js';

const TARGET_APP = 'cli_target_app';
const CHAT_ID = 'oc_target_chat';
const ROOT_MESSAGE = 'om_target_root';

function makeDs(sessionOverrides: any, dsOverrides: Partial<DaemonSession> = {}): DaemonSession {
  return {
    session: {
      chatId: CHAT_ID,
      rootMessageId: ROOT_MESSAGE,
      title: 'dispatched',
      status: 'active',
      createdAt: new Date().toISOString(),
      scope: 'thread',
      chatType: 'group',
      larkAppId: TARGET_APP,
      workingDir: '/tmp/project',
      ...sessionOverrides,
    } as any,
    worker: null,
    workerPort: null,
    workerToken: null,
    larkAppId: TARGET_APP,
    chatId: CHAT_ID,
    chatType: 'group',
    scope: 'thread',
    spawnedAt: Date.now(),
    cliVersion: 'unknown',
    lastMessageAt: Date.now(),
    hasHistory: false,
    workingDir: '/tmp/project',
    ownerOpenId: undefined,
    ...dsOverrides,
  } as DaemonSession;
}

describe('P1 — dispatchLaunchSpec.effective.reasoningEffort survives to spawn config', () => {
  let storeDir: string;
  let prevDataDir: string;

  beforeEach(() => {
    vi.clearAllMocks();
    // createDispatchLaunchSession persists through the durable store; bootstrap a
    // private owned SQLite store in a temp data dir for each case.
    storeDir = mkdtempSync(join(tmpdir(), 'p1-ipc-store-'));
    prevDataDir = config.session.dataDir;
    config.session.dataDir = storeDir;
    initSessionStore(TARGET_APP);
  });

  afterEach(() => {
    config.session.dataDir = prevDataDir;
    rmSync(storeDir, { recursive: true, force: true });
  });

  it('honors requested high on the direct-IPC path even when the target bot defaults to medium', () => {
    // Reproduces pi's probe: the direct-IPC session (only `dispatchLaunchSpec`,
    // no `session.reasoningEffort` in v1) must not let the target bot's
    // configured `medium` silently override the requested `high`.
    const dir = mkdtempSync(join(tmpdir(), 'p1-ipc-'));
    const session = createDispatchLaunchSession({
      dispatchId: `dl_${'a'.repeat(32)}`,
      chatId: CHAT_ID, rootMessageId: ROOT_MESSAGE, title: 'run codex',
      chatType: 'group', workingDir: dir, larkAppId: TARGET_APP, sandbox: undefined,
      requestedOverride: { model: 'gpt-5.6-sol', reasoningEffort: 'high' },
      effectiveOverride: { model: 'gpt-5.6-sol', reasoningEffort: 'high' },
      createdAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    });
    expect(session.reasoningEffort).toBe('high');
    const ds = makeDs(session);
    const cfg = sessionAgentConfig(ds, {
      cliId: 'codex', model: 'gpt-5.6-sol', reasoningEffort: 'medium',
    } as any);
    expect(cfg.model).toBe('gpt-5.6-sol');
    expect(cfg.reasoningEffort).toBe('high');
  });

  it('honors requested high when the target bot has no effort configured', () => {
    // Same probe with `reasoningEffort` unset on the bot: the old bug returned
    // undefined here (falling through the `?? botCfg.reasoningEffort` gap).
    const dir = mkdtempSync(join(tmpdir(), 'p1-ipc-'));
    const session = createDispatchLaunchSession({
      dispatchId: `dl_${'b'.repeat(32)}`,
      chatId: CHAT_ID, rootMessageId: ROOT_MESSAGE, title: 'run codex',
      chatType: 'group', workingDir: dir, larkAppId: TARGET_APP, sandbox: undefined,
      requestedOverride: { model: 'gpt-5.6-sol', reasoningEffort: 'high' },
      effectiveOverride: { model: 'gpt-5.6-sol', reasoningEffort: 'high' },
      createdAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    });
    const ds = makeDs(session);
    const cfg = sessionAgentConfig(ds, { cliId: 'codex', model: 'gpt-5.6-sol' } as any);
    expect(cfg.reasoningEffort).toBe('high');
  });

  it('classic --repo path (session.reasoningEffort stamped) keeps the same outcome', () => {
    // Guarantee that the IPC and classic paths converge: both end up with the
    // effective effort stamped on the session BEFORE `sessionAgentConfig` runs,
    // so future refactors cannot diverge them by dropping either write site.
    const ds = makeDs({
      cliId: undefined,
      reasoningEffort: 'high',
      dispatchLaunchSpec: {
        version: 1, targetLarkAppId: TARGET_APP, chatId: CHAT_ID,
        rootMessageId: ROOT_MESSAGE,
        requested: { model: 'gpt-5.6-sol', reasoningEffort: 'high' },
        effective: { model: 'gpt-5.6-sol', reasoningEffort: 'high' },
        createdAt: new Date().toISOString(),
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
      },
    });
    const cfg = sessionAgentConfig(ds, {
      cliId: 'codex', model: 'gpt-5.6-sol', reasoningEffort: 'medium',
    } as any);
    expect(cfg.reasoningEffort).toBe('high');
  });

  it('clears the effort when the effective model does not support it (worker-pool safety net kept)', () => {
    // The pre-existing safety net (worker-pool.ts) must still clear an effort
    // that the resolved model cannot honor. Use a model whose verified table
    // row has no `ultra` (a model without a row is the launch-time check's).
    const dir = mkdtempSync(join(tmpdir(), 'p1-ipc-'));
    const session = createDispatchLaunchSession({
      dispatchId: `dl_${'c'.repeat(32)}`,
      chatId: CHAT_ID, rootMessageId: ROOT_MESSAGE, title: 'run codex',
      chatType: 'group', workingDir: dir, larkAppId: TARGET_APP, sandbox: undefined,
      requestedOverride: { model: 'gpt-6-luna', reasoningEffort: 'ultra' as any },
      effectiveOverride: { model: 'gpt-6-luna', reasoningEffort: 'ultra' as any },
      createdAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    });
    expect(session.reasoningEffort).toBe('ultra');
    const ds = makeDs(session);
    const cfg = sessionAgentConfig(ds, { cliId: 'codex', model: 'gpt-6-luna' } as any);
    expect(cfg.reasoningEffort).toBeUndefined();
  });

  it('does not leak target bot default reasoningEffort into a model-only dispatch override for Antigravity or Claude Haiku', () => {
    const dir = mkdtempSync(join(tmpdir(), 'p1-ipc-no-leak-'));
    const agySession = createDispatchLaunchSession({
      dispatchId: `dl_${'d'.repeat(32)}`,
      chatId: CHAT_ID, rootMessageId: ROOT_MESSAGE, title: 'run agy',
      chatType: 'group', workingDir: dir, larkAppId: TARGET_APP, sandbox: undefined,
      requestedOverride: { model: 'gemini-4-neon-xhigh' },
      effectiveOverride: { model: 'gemini-4-neon-xhigh' },
      createdAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    });
    const agyCfg = sessionAgentConfig(makeDs(agySession), {
      cliId: 'antigravity', model: 'gemini-4-neon', reasoningEffort: 'high',
    } as any);
    expect(agyCfg.model).toBe('gemini-4-neon-xhigh');
    expect(agyCfg.reasoningEffort).toBeUndefined();

    const haikuSession = createDispatchLaunchSession({
      dispatchId: `dl_${'e'.repeat(32)}`,
      chatId: CHAT_ID, rootMessageId: ROOT_MESSAGE, title: 'run claude haiku',
      chatType: 'group', workingDir: dir, larkAppId: TARGET_APP, sandbox: undefined,
      requestedOverride: { model: 'haiku' },
      effectiveOverride: { model: 'haiku' },
      createdAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    });
    const haikuCfg = sessionAgentConfig(makeDs(haikuSession), {
      cliId: 'claude-code', model: 'opus', reasoningEffort: 'high',
    } as any);
    expect(haikuCfg.model).toBe('haiku');
    expect(haikuCfg.reasoningEffort).toBeUndefined();
  });

  it('keeps an explicit effort-less dispatchLaunchSpec isolated when bot default reasoningEffort changes later', () => {
    const dir = mkdtempSync(join(tmpdir(), 'p1-ipc-no-effort-drift-'));
    const codexSession = createDispatchLaunchSession({
      dispatchId: `dl_${'f'.repeat(32)}`,
      chatId: CHAT_ID, rootMessageId: ROOT_MESSAGE, title: 'codex model-only',
      chatType: 'group', workingDir: dir, larkAppId: TARGET_APP, sandbox: undefined,
      requestedOverride: { model: 'gpt-5.6-sol' },
      effectiveOverride: { model: 'gpt-5.6-sol' },
      createdAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    });
    const ds = makeDs(codexSession);
    // Even if the target bot later gains a default reasoningEffort before first
    // fork, the frozen dispatchLaunchSpec explicitly has no reasoningEffort.
    const cfg = sessionAgentConfig(ds, {
      cliId: 'codex', model: 'gpt-5.6-sol', reasoningEffort: 'xhigh',
    } as any);
    expect(cfg.model).toBe('gpt-5.6-sol');
    expect(cfg.reasoningEffort).toBeUndefined();
    expect(ds.session.reasoningEffort).toBeUndefined();
  });

  it('preserves saved Antigravity session effort across cold restore on a tier model and restores it when switching back to a base model', () => {
    const ds = makeDs({
      cliId: 'antigravity',
      agentFrozen: true,
      model: 'gemini-4-neon',
      reasoningEffort: 'medium',
    });
    // Cold restore while bot default temporarily points to a built-in tier model:
    // launch omits effort, while saved session.reasoningEffort stays intact.
    const tierLaunch = sessionAgentConfig(ds, {
      cliId: 'antigravity', model: 'gemini-4-neon-high',
    } as any);
    expect(tierLaunch.model).toBe('gemini-4-neon-high');
    expect(tierLaunch.reasoningEffort).toBeUndefined();
    expect(ds.session.reasoningEffort).toBe('medium');

    // Switching back to an effort-capable base model restores the saved session effort.
    const baseLaunch = sessionAgentConfig(ds, {
      cliId: 'antigravity', model: 'gemini-4-neon',
    } as any);
    expect(baseLaunch.model).toBe('gemini-4-neon');
    expect(baseLaunch.reasoningEffort).toBe('medium');
  });
});

describe('resolveDispatchLaunchSpec Antigravity inherited effort', () => {
  const detectModels = async () => ['gemini-4-neon', 'gemini-4-neon-high', 'gemini-pro-orchestrator'];
  it('omits an inherited effort for a model-only tier override instead of rejecting', async () => {
    const resolved = await resolveDispatchLaunchSpec({
      requested: { model: 'gemini-4-neon-high' },
      target: { cliId: 'antigravity', model: 'gemini-4-neon', reasoningEffort: 'high' },
      detectModels,
    });
    expect(resolved.ok).toBe(true);
    if (!resolved.ok) throw new Error(resolved.error);
    expect(resolved.effective).toEqual({ model: 'gemini-4-neon-high' });
    expect(resolved.requested).toEqual({ model: 'gemini-4-neon-high' });
  });

  it('omits an inherited effort for an orchestrator override', async () => {
    const resolved = await resolveDispatchLaunchSpec({
      requested: { model: 'gemini-pro-orchestrator' },
      target: { cliId: 'antigravity', model: 'gemini-4-neon', reasoningEffort: 'high' },
      detectModels,
    });
    expect(resolved.ok).toBe(true);
    if (!resolved.ok) throw new Error(resolved.error);
    expect(resolved.effective.reasoningEffort).toBeUndefined();
  });

  it('still rejects an explicitly requested incompatible effort', async () => {
    const resolved = await resolveDispatchLaunchSpec({
      requested: { model: 'gemini-4-neon-high', reasoningEffort: 'high' },
      target: { cliId: 'antigravity', model: 'gemini-4-neon', reasoningEffort: 'high' },
      detectModels,
    });
    expect(resolved.ok).toBe(false);
  });
});
