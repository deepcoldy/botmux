/**
 * Unit tests for freezeSessionSandboxDecision (core/worker-pool): the pending-
 * session freeze that closes the auto-worktree fail-open window.
 *
 * The auto-worktree fail-closed gate runs BEFORE any git/notice await; the worker
 * fork runs AFTER the up-to-30s build. Both must consume ONE sandbox snapshot.
 * Freezing the decision (sandbox tri-state, with legacy readIsolation folded
 * in as oncall, + path/network/scratch options) on the session at pending-
 * session establishment — and making the fork read the session fields — means a dashboard `PUT /api/bot-sandbox` toggle landing
 * mid-build changes NEITHER side: the gate can't degrade on the old value while
 * the fork isolates on the new one (the write-escape the gate exists to
 * prevent).
 *
 * Run: bun run vitest run test/session-sandbox-freeze.test.ts
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const mocks = vi.hoisted(() => {
  process.env.SESSION_DATA_DIR =
    `${process.env.TMPDIR ?? '/tmp'}/botmux-session-sandbox-freeze-${process.pid}`;
  delete process.env.BOTMUX_SESSION_ID;
  delete process.env.BOTMUX_LARK_APP_ID;
  return { updateSession: vi.fn() };
});

vi.mock('../src/im/lark/client.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/im/lark/client.js')>();
  return { ...actual };
});
vi.mock('../src/services/session-store.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/services/session-store.js')>();
  return { ...actual, updateSession: (...args: any[]) => mocks.updateSession(...args) };
});
vi.mock('../src/bot-registry.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/bot-registry.js')>();
  return {
    ...actual,
    getBot: vi.fn(() => ({
      config: { larkAppId: 'app-freeze', cliId: 'claude-code' },
      botName: 'TestBot', botOpenId: 'ou_bot', resolvedAllowedUsers: [],
    })),
  };
});

import { freezeSessionSandboxDecision } from '../src/core/worker-pool.js';
import { frozenReadOnlyWorkerInitFields } from '../src/core/bot-read-only-admission.js';
import type { DaemonSession } from '../src/core/types.js';
import type { BotConfig } from '../src/bot-registry.js';

function makeSession(): DaemonSession {
  return {
    session: {
      sessionId: 'sess_freeze', chatId: 'oc_freeze', rootMessageId: 'om_freeze', title: 'freeze',
      status: 'active', createdAt: new Date().toISOString(), scope: 'thread', chatType: 'group',
      larkAppId: 'app_freeze', ownerOpenId: 'ou_owner', workingDir: '/tmp', cliId: 'claude-code',
    },
    worker: null, workerPort: null, workerToken: null, larkAppId: 'app_freeze',
    chatId: 'oc_freeze', chatType: 'group', scope: 'thread', spawnedAt: Date.now(),
    cliVersion: '1.0.0', lastMessageAt: Date.now(), hasHistory: false, workingDir: '/tmp',
  } as DaemonSession;
}

function botCfg(overrides: Partial<BotConfig> = {}): BotConfig {
  return { larkAppId: 'app_freeze', larkAppSecret: 'secret', ...overrides } as BotConfig;
}

beforeEach(() => {
  mocks.updateSession.mockClear();
});

describe('freezeSessionSandboxDecision', () => {
  it('keeps configured all-off grants for readonly substitute sessions instead of defaulting them', () => {
    const ds = makeSession();
    ds.session.substituteReadOnly = { schemaVersion: 1, external: false, trust: 'internal' };
    const allOff = {
      workspaceCode: false, chatHistory: false, larkRead: false,
      ghRead: false, extensionsRead: false, webRead: false,
    };
    freezeSessionSandboxDecision(ds, botCfg({
      sandbox: false, guestToolPolicy: 'readonly', readOnlyTools: allOff,
    }));
    expect(frozenReadOnlyWorkerInitFields(ds.session)?.readOnlyTools).toEqual(allOff);
  });

  it.each(['claude-code', 'codex'])('deeply freezes protected tool maps and does not replace them on restore (%s)', cliId => {
    const ds = makeSession(); ds.session.cliId = cliId;
    const cfg = botCfg({ sandbox: true, protectedResults: true,
      protectedResultTools: { 'data-plugin': ['query', 'export'] } });
    freezeSessionSandboxDecision(ds, cfg);
    const expected = { 'data-plugin': ['query', 'export'] };
    expect(mocks.updateSession).toHaveBeenCalledWith(expect.objectContaining({ protectedResultTools: expected }));
    cfg.protectedResultTools!['data-plugin'].push('unapproved_live_tool');
    cfg.protectedResultTools!['new-plugin'] = ['new_tool'];
    expect(ds.session.protectedResultTools).toEqual(expected);
    freezeSessionSandboxDecision(ds, cfg, { resume: true });
    expect(ds.session.protectedResultTools).toEqual(expected);
    expect(mocks.updateSession).toHaveBeenCalledTimes(1);
    ds.session.protectedResultTools!['data-plugin'].push('session_only');
    expect(cfg.protectedResultTools!['data-plugin']).not.toContain('session_only');
  });
  it.each(['claude-code', 'codex'])('freezes protected result isolation before live configuration changes (%s)', cliId => {
    const ds = makeSession();
    ds.session.cliId = cliId;
    const cfg = botCfg({ sandbox: true, protectedResults: true });
    freezeSessionSandboxDecision(ds, cfg);
    expect(ds.session.protectedResults).toBe(true);
    expect(ds.session.sandboxWithholdBotSecret).toBeUndefined();
    cfg.protectedResults = false;
    cfg.sandbox = false;
    freezeSessionSandboxDecision(ds, cfg);
    expect(ds.session.protectedResults).toBe(true);
    expect(ds.session.sandboxWithholdBotSecret).toBeUndefined();
    expect(ds.session.sandbox).toBe(true);
  });

  it('gives a guarded session the sandbox once it moves to a CLI without a tool hook, and never takes it back', () => {
    const cfg = botCfg({ cliId: 'claude-code', guestToolPolicy: 'guarded' });
    const move = (ds: DaemonSession, cliId: string) => { ds.session.cliLaunchSnapshot = { schemaVersion: 1, cliId } as never; };
    const guest = makeSession();
    guest.session.guestGuard = { schemaVersion: 1, external: false, trust: 'internal' };
    const owner = makeSession();
    for (const ds of [guest, owner]) {
      freezeSessionSandboxDecision(ds, cfg);
      expect(ds.session.sandbox).toBe(false);
      move(ds, 'kimi');
      freezeSessionSandboxDecision(ds, cfg);
    }
    expect(guest.session.sandbox).toBe(true);
    expect(owner.session.sandbox).toBe(false);
    expect(mocks.updateSession.mock.calls.filter(([saved]) => saved === guest.session)).toHaveLength(2);
    move(guest, 'claude-code');
    freezeSessionSandboxDecision(guest, cfg);
    expect(guest.session.sandbox).toBe(true);
  });

  it('records the live bot config on the session at freeze time and persists it', () => {
    const ds = makeSession();
    freezeSessionSandboxDecision(ds, botCfg({
      sandbox: true, sandboxNetwork: false,
      sandboxHidePaths: ['/secret'], sandboxReadonlyPaths: ['/ro'],
    }));
    expect(ds.session.sandbox).toBe(true);
    expect(ds.session.sandboxNetwork).toBe(false);
    expect(ds.session.sandboxHidePaths).toEqual(['/secret']);
    expect(ds.session.sandboxReadonlyPaths).toEqual(['/ro']);
    expect(mocks.updateSession).toHaveBeenCalledTimes(1);
    expect(mocks.updateSession).toHaveBeenCalledWith(ds.session);
  });

  it('does not clear withholding already frozen on a protected session', () => {
    const ds = makeSession();
    ds.session.sandbox = true;
    ds.session.protectedResults = true;
    ds.session.sandboxWithholdBotSecret = true;
    freezeSessionSandboxDecision(ds, botCfg({ sandbox: true, protectedResults: true }), { resume: true });
    expect(ds.session.sandboxWithholdBotSecret).toBe(true);
    expect(mocks.updateSession).not.toHaveBeenCalled();
  });

  it('records sandboxWithholdBotSecret for the file sandbox only, and keeps it frozen', () => {
    const ds = makeSession();
    const cfg = botCfg({ sandbox: true, sandboxWithholdBotSecret: true });
    freezeSessionSandboxDecision(ds, cfg);
    expect(ds.session.sandboxWithholdBotSecret).toBe(true);
    cfg.sandboxWithholdBotSecret = false;
    freezeSessionSandboxDecision(ds, cfg);
    expect(ds.session.sandboxWithholdBotSecret).toBe(true);
    // Scratch / off sessions never carry it: only the file-sandbox arm builds
    // the outbox-only pane.
    for (const sandbox of ['scratch', false] as const) {
      const other = makeSession();
      freezeSessionSandboxDecision(other, botCfg({ sandbox, sandboxWithholdBotSecret: true } as Partial<BotConfig>));
      expect(other.session.sandboxWithholdBotSecret).toBeUndefined();
    }
  });

  it('BOTMUX_SANDBOX=1 forcing oncall on a sandbox-off bot still freezes sandboxWithholdBotSecret', () => {
    const prev = process.env.BOTMUX_SANDBOX;
    try {
      process.env.BOTMUX_SANDBOX = '1';
      const forced = makeSession();
      freezeSessionSandboxDecision(forced, botCfg({ sandboxWithholdBotSecret: true }));
      expect(forced.session.sandbox).toBe(false);
      expect(forced.session.sandboxWithholdBotSecret).toBe(true);
      process.env.BOTMUX_SANDBOX = 'scratch';
      const scratch = makeSession();
      freezeSessionSandboxDecision(scratch, botCfg({ sandboxWithholdBotSecret: true }));
      expect(scratch.session.sandboxWithholdBotSecret).toBeUndefined();
      delete process.env.BOTMUX_SANDBOX;
      const plain = makeSession();
      freezeSessionSandboxDecision(plain, botCfg({ sandboxWithholdBotSecret: true }));
      expect(plain.session.sandboxWithholdBotSecret).toBeUndefined();
    } finally {
      if (prev === undefined) delete process.env.BOTMUX_SANDBOX; else process.env.BOTMUX_SANDBOX = prev;
    }
  });

  it('folds legacy readIsolation into the frozen tri-state as oncall', () => {
    const ds = makeSession();
    freezeSessionSandboxDecision(ds, botCfg({ sandbox: false, readIsolation: true }));
    expect(ds.session.sandbox).toBe(true);
  });

  it('records scratch with its storage options', () => {
    const ds = makeSession();
    freezeSessionSandboxDecision(ds, botCfg({ sandbox: 'scratch', scratchStorage: 'disk', sandboxNetwork: false } as Partial<BotConfig>));
    expect(ds.session.sandbox).toBe('scratch');
    expect(ds.session.sandboxScratch).toEqual({ storage: 'disk', network: false });
  });

  it('is FROZEN: a live sandbox off→on flip after the freeze does not change the recorded decision', () => {
    // The fail-open window: freeze with sandbox OFF, then the dashboard flips
    // the live bot config ON while the worktree build is in flight
    // (updateBotSandbox publishes bot.config.sandbox immediately). The fork
    // consumes ds.session.sandbox — it must stay OFF, so no oncall sandbox
    // engages on the real default dir the gate already degraded to.
    const ds = makeSession();
    const cfg = botCfg({ sandbox: false });
    freezeSessionSandboxDecision(ds, cfg);
    expect(ds.session.sandbox).toBe(false);

    cfg.sandbox = true;       // PUT /api/bot-sandbox during the build
    freezeSessionSandboxDecision(ds, cfg); // the fork-time call is a no-op
    expect(ds.session.sandbox).toBe(false);
    expect(mocks.updateSession).toHaveBeenCalledTimes(1); // only the first freeze persisted
  });

  it('is FROZEN in the other direction too: a live on→off flip keeps the recorded ON decision', () => {
    const ds = makeSession();
    const cfg = botCfg({ sandbox: true });
    freezeSessionSandboxDecision(ds, cfg);
    cfg.sandbox = false;      // dashboard flips OFF during the build
    freezeSessionSandboxDecision(ds, cfg);
    expect(ds.session.sandbox).toBe(true);
  });

  it.each([
    { sandbox: true },
    { sandbox: false, readIsolation: true },
  ] as const)('freezes exact readonly grants with oncall/readIsolation rather than reviving defaults (%j)', config => {
    const ds = makeSession();
    const allOff = { workspaceCode: false, chatHistory: false, larkRead: false, ghRead: false, extensionsRead: false, webRead: false } as const;
    const extensions = [{ name: 'reader', executable: '/opt/reader', commands: { lookup: ['lookup'] } }];
    const cfg = botCfg({ ...config, guestToolPolicy: 'readonly', readOnlyTools: allOff, readOnlyExtensions: extensions });
    freezeSessionSandboxDecision(ds, cfg);
    expect(ds.session.sandbox).toBe(true);
    expect(ds.session.guestToolPolicy).toBe('readonly');
    expect(ds.session.readOnlyTools).toEqual(allOff);
    expect(ds.session.readOnlyExtensions).toEqual(extensions);
    expect(ds.session.readOnlyTools).not.toBe(cfg.readOnlyTools);
    expect(ds.session.readOnlyExtensions).not.toBe(cfg.readOnlyExtensions);
  });

  it.each([
    // The tool hook holds these guests; the owner's own sandbox choice stands.
    { cliId: 'claude-code', sandbox: false, frozen: false },
    { cliId: 'claude-code', sandbox: 'scratch', frozen: 'scratch' },
    // Without a hook the file sandbox is what holds them.
    { cliId: 'kimi', sandbox: false, frozen: true },
    { cliId: 'claude-code', wrapperCli: 'wrap claude', sandbox: false, frozen: true },
  ] as const)('puts guarded guests in the file sandbox only where no hook holds them (%j)', ({ frozen, ...config }) => {
    const guest = makeSession();
    guest.session.cliId = config.cliId;
    guest.session.guestGuard = { schemaVersion: 1, external: false, trust: 'internal' };
    freezeSessionSandboxDecision(guest, botCfg({ ...config, guestToolPolicy: 'guarded' }));
    expect(guest.session.sandbox).toBe(frozen);
    const owner = makeSession();
    owner.session.cliId = config.cliId;
    freezeSessionSandboxDecision(owner, botCfg({ ...config, guestToolPolicy: 'guarded' }));
    expect(owner.session.sandbox).toBe(config.sandbox);
  });

  it('resume session pre-dating the field stays NOT sandboxed', () => {
    const ds = makeSession();
    freezeSessionSandboxDecision(ds, botCfg({ sandbox: true, readIsolation: true }), { resume: true });
    expect(ds.session.sandbox).toBe('off');
    expect(ds.session.sandboxHidePaths).toEqual([]);
    expect(ds.session.sandboxNetwork).toBe(true);
  });

  it('throws on an invalid live sandbox value (the caller then leaves the snapshot unfrozen → gate fails closed)', () => {
    const ds = makeSession();
    expect(() => freezeSessionSandboxDecision(ds, botCfg({ sandbox: 'bogus' } as unknown as Partial<BotConfig>))).toThrow();
    expect(ds.session.sandbox).toBeUndefined();
  });
});
