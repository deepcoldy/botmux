import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  TMUX_REMOTE_INSTALLER_TIMEOUT_MS,
  TmuxUpgradeAdvisor,
  killTmuxServer,
  readTmuxUpgradeStoreFrom,
  resolveLiveSocketPath,
  retireEmptyTmuxServer,
  tmuxNoticeKey,
  tmuxUpgradeStorePathIn,
  writeTmuxUpgradeStoreTo,
  type TmuxFacts,
  type TmuxUpgradeAdvisorDeps,
  type TmuxUpgradeStore,
} from '../src/core/tmux-upgrade.js';
import {
  TMUX_UPGRADE_ACTION_RUN,
  TMUX_UPGRADE_ACTION_SWITCH_IDLE,
  TMUX_UPGRADE_ACTION_SWITCH_NOW,
} from '../src/core/tmux-upgrade-card.js';
import { TMUX_RECOMMENDED_MIN, parseTmuxRelease } from '../src/setup/tmux-recommended.js';
import type { TmuxUpgradePlan } from '../src/setup/tmux-upgrade-plan.js';

const min = parseTmuxRelease(TMUX_RECOMMENDED_MIN.version)!;
const OLD = `${min.major}.${min.minor - 1}a`;
const NEW = `${min.major}.${min.minor + 1}a`;
const NEWER = `${min.major}.${min.minor + 2}a`;

const AUTO_PLAN: TmuxUpgradePlan = {
  auto: true,
  owner: { kind: 'system', pm: 'apt' },
  tmuxPath: '/usr/bin/tmux',
  display: 'apt-get update && apt-get install -y --no-install-recommends tmux',
};

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function makeHarness(over: Partial<TmuxUpgradeAdvisorDeps> = {}, initial?: Partial<TmuxFacts>) {
  const dataDir = mkdtempSync(join(tmpdir(), 'tmux-upgrade-security-'));
  dirs.push(dataDir);
  const state = {
    now: 1_000_000,
    facts: { client: NEW, serverRunning: true, server: OLD, serverUnknown: false, sessions: 3, ...initial } as TmuxFacts,
    sent: [] as { openId: string; card: any }[],
    patches: [] as { messageId: string; card: any }[],
    log: [] as string[],
    nonce: 0,
  };
  const deps: TmuxUpgradeAdvisorDeps = {
    dataDir,
    larkAppId: 'cli_primary',
    ownerOpenId: () => 'ou_owner',
    isAdmin: (_app, openId) => openId === 'ou_owner',
    locale: () => 'zh',
    now: () => state.now,
    tmuxBackendInUse: () => true,
    socketName: () => 'botmux',
    probeFacts: vi.fn(async () => ({ ...state.facts })),
    plan: async () => AUTO_PLAN,
    executeUpgrade: vi.fn(async () => {
      state.facts = { ...state.facts, client: NEW };
      return { ok: true, ran: ['apt-get install'] };
    }),
    onBinaryChanged: vi.fn(),
    sendCard: vi.fn(async (openId: string, card: string) => {
      state.sent.push({ openId, card: JSON.parse(card) });
      return `om_${state.sent.length}`;
    }),
    updateCard: vi.fn(async (messageId: string, card: string) => {
      state.patches.push({ messageId, card: JSON.parse(card) });
    }),
    isUpdateExpired: () => false,
    fanOutSuspend: vi.fn(async () => ({ candidates: 0, affected: 0, failed: 0 })),
    killServer: vi.fn(async () => {
      state.facts = { ...state.facts, serverRunning: false, server: null, sessions: 0 };
    }),
    retireEmptyServer: vi.fn(async () => {
      state.facts = { ...state.facts, serverRunning: false, server: null, sessions: 0 };
    }),
    sleep: vi.fn(async (ms: number) => { state.now += ms; }),
    processStart: pid => (pid === process.pid ? 'self-start' : undefined),
    signalInstaller: vi.fn(),
    log: m => state.log.push(m),
    newNonce: () => `nonce-${++state.nonce}`,
    progressPatchMs: 0,
    serverPollMs: 1_000,
    minFinalPatchDelayMs: 0,
    ...over,
  };
  const advisor = new TmuxUpgradeAdvisor(deps);
  const store = () => readTmuxUpgradeStoreFrom(dataDir);
  const click = (action: string, opts: { nonce?: string; messageId?: string } = {}) => {
    const s = store();
    return advisor.handleAction({
      action,
      nonce: opts.nonce ?? s.card?.nonce,
      messageId: opts.messageId ?? s.card?.messageId,
      operatorOpenId: 'ou_owner',
      larkAppId: 'cli_primary',
    });
  };
  const buttonsOf = (card: any) => (card?.elements ?? [])
    .filter((e: any) => e.tag === 'action')
    .flatMap((e: any) => e.actions.map((a: any) => a.value.action));
  const noncesOf = (card: any) => (card?.elements ?? [])
    .filter((e: any) => e.tag === 'action')
    .flatMap((e: any) => e.actions.map((a: any) => a.value.nonce));
  return { advisor, deps, state, store, click, buttonsOf, noncesOf, dataDir };
}

function writeRawStore(dataDir: string, payload: unknown): void {
  writeFileSync(tmuxUpgradeStorePathIn(dataDir), JSON.stringify(payload, null, 2));
}

function validCardJson(socketName: unknown) {
  return {
    larkAppId: 'cli_primary',
    recipientOpenId: 'ou_owner',
    messageId: 'om_1',
    nonce: 'nonce-1',
    updatedAt: 1000,
    model: {
      phase: 'pending_switch',
      min: TMUX_RECOMMENDED_MIN.version,
      why: 'why',
      client: NEW,
      server: OLD,
      socketName,
      serverSessions: 2,
    },
  };
}

describe('dedicated tmux socket boundary hardening', () => {
  const INVALID_DEDICATED_SOCKETS = [
    '',
    '   ',
    'default',
    ' default ',
    '.',
    '..',
    '../default',
    'dir/socket',
    'bot mux',
    'bot\nmux',
    'a'.repeat(65),
  ];

  it.each(INVALID_DEDICATED_SOCKETS)(
    'killTmuxServer and retireEmptyTmuxServer refuse %j before spawning tmux',
    async (badSocket) => {
      await expect(killTmuxServer(badSocket)).rejects.toThrow(/refusing to kill/i);
      await expect(retireEmptyTmuxServer(badSocket)).rejects.toThrow(/refusing to touch/i);
    },
  );

  it('resolveLiveSocketPath accepts valid sockets and fails closed on traversal or malformed names', () => {
    expect(resolveLiveSocketPath('/tmp', 1000, undefined)).toBe('/tmp/tmux-1000/default');
    expect(resolveLiveSocketPath('/tmp', 1000, 'default')).toBe('/tmp/tmux-1000/default');
    expect(resolveLiveSocketPath('/tmp', 1000, 'botmux')).toBe('/tmp/tmux-1000/botmux');

    for (const bad of ['', '   ', '.', '..', '../default', 'foo/bar', 'foo bar', 'foo\nbar', 'a'.repeat(65)]) {
      expect(resolveLiveSocketPath('/tmp', 1000, bad)).toBeNull();
    }
  });

  it('readTmuxUpgradeStoreFrom drops default or invalid card/idleSwitch sockets and normalises valid ones', () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'tmux-upgrade-store-sock-'));
    dirs.push(dataDir);

    for (const bad of INVALID_DEDICATED_SOCKETS) {
      writeRawStore(dataDir, {
        card: validCardJson(bad),
        idleSwitch: { requestedAt: 1000, requestedBy: 'ou_owner', socketName: bad },
      });
      const loaded = readTmuxUpgradeStoreFrom(dataDir);
      expect(loaded.card).toBeUndefined();
      expect(loaded.idleSwitch).toBeUndefined();
    }

    // Shared default server card (socketName: null) remains loadable, while an idleSwitch on default is dropped.
    writeRawStore(dataDir, {
      card: validCardJson(null),
      idleSwitch: { requestedAt: 1000, requestedBy: 'ou_owner', socketName: 'default' },
    });
    const shared = readTmuxUpgradeStoreFrom(dataDir);
    expect(shared.card?.model.socketName).toBeNull();
    expect(shared.idleSwitch).toBeUndefined();

    // Whitespace-padded valid dedicated sockets are normalised cleanly.
    writeRawStore(dataDir, {
      card: validCardJson('  botmux  '),
      idleSwitch: { requestedAt: 1000, requestedBy: 'ou_owner', socketName: '  botmux  ' },
    });
    const dedicated = readTmuxUpgradeStoreFrom(dataDir);
    expect(dedicated.card?.model.socketName).toBe('botmux');
    expect(dedicated.idleSwitch?.socketName).toBe('botmux');
  });

  it.each(['default', ' default ', '../default', 'a/b', 'bot mux', '..', '.'])(
    'TmuxUpgradeAdvisor normalises %j to undefined and blocks switch-now and switch-idle',
    async (badSocket) => {
      const h = makeHarness({ socketName: () => badSocket });
      await h.advisor.tick();
      expect(h.deps.probeFacts).toHaveBeenCalledWith(undefined);
      expect(h.store().card?.model.socketName).toBeNull();
      expect(h.buttonsOf(h.state.sent[0]!.card)).toEqual([]);

      const nowRes = await h.click(TMUX_UPGRADE_ACTION_SWITCH_NOW);
      expect(nowRes).toHaveProperty('toast.type', 'warning');
      const idleRes = await h.click(TMUX_UPGRADE_ACTION_SWITCH_IDLE);
      expect(idleRes).toHaveProperty('toast.type', 'warning');

      expect(h.store().job).toBeUndefined();
      expect(h.store().idleSwitch).toBeUndefined();
      expect(h.deps.fanOutSuspend).not.toHaveBeenCalled();
      expect(h.deps.killServer).not.toHaveBeenCalled();
      expect(h.deps.retireEmptyServer).not.toHaveBeenCalled();
    },
  );

  it('clears notification suppression when a malformed card is dropped', async () => {
    const h = makeHarness({ socketName: () => undefined });
    const facts = h.state.facts;
    const notifiedKey = tmuxNoticeKey('pending_switch', facts, TMUX_RECOMMENDED_MIN.version, {
      larkAppId: 'cli_primary', recipientOpenId: 'ou_owner', socketName: undefined,
    });
    writeRawStore(h.dataDir, {
      notifiedKey,
      notifyFailedAt: h.state.now,
      notifyFailedKey: notifiedKey,
      card: validCardJson('default'),
    });

    expect(h.store().card).toBeUndefined();
    expect(h.store().notifiedKey).toBeUndefined();
    expect(h.store().notifyFailedKey).toBeUndefined();
    await h.advisor.tick();
    expect(h.state.sent).toHaveLength(1);
    expect(h.store().card?.model.socketName).toBeNull();
  });
});

describe('SWITCH_NOW click revalidation fail-closed', () => {
  it('fails closed without claiming a switch job when fresh probe has serverUnknown=true', async () => {
    const h = makeHarness({}, { client: NEW, server: OLD, sessions: 1 });
    await h.advisor.tick();
    expect(h.store().card?.model.phase).toBe('pending_switch');

    // Simulate a transient unreadable server during click revalidation.
    h.state.facts = { client: NEW, serverRunning: true, server: null, serverUnknown: true, sessions: 0 };
    const res = await h.click(TMUX_UPGRADE_ACTION_SWITCH_NOW);
    expect(res).toHaveProperty('toast.type', 'warning');
    expect(res).not.toHaveProperty('afterAck');
    expect(h.store().job).toBeUndefined();
    expect(h.store().card?.model.phase).toBe('pending_switch');
    expect(h.deps.fanOutSuspend).not.toHaveBeenCalled();
    expect(h.deps.killServer).not.toHaveBeenCalled();
  });

  it('fails closed when fresh probe has client=null or unreadable protocolMismatch', async () => {
    const h = makeHarness({}, { client: NEW, server: OLD, sessions: 2 });
    await h.advisor.tick();

    h.state.facts = { client: null, serverRunning: true, server: OLD, serverUnknown: false, sessions: 2 };
    const missingClient = await h.click(TMUX_UPGRADE_ACTION_SWITCH_NOW);
    expect(missingClient).toHaveProperty('toast.type', 'warning');
    expect(h.store().job).toBeUndefined();

    h.state.facts = {
      client: NEW, serverRunning: true, server: null, serverUnknown: true, sessions: 0, protocolMismatch: true,
    };
    const mismatch = await h.click(TMUX_UPGRADE_ACTION_SWITCH_NOW);
    expect(mismatch).toHaveProperty('toast.type', 'warning');
    expect(h.store().job).toBeUndefined();
    expect(h.deps.killServer).not.toHaveBeenCalled();
  });

  it('settles directly to done without claiming a switch job when server is already upgraded or exited', async () => {
    const h = makeHarness({}, { client: NEW, server: OLD, sessions: 2 });
    await h.advisor.tick();
    await h.click(TMUX_UPGRADE_ACTION_SWITCH_IDLE); // arm idleSwitch first
    expect(h.store().idleSwitch).toBeDefined();

    // Server already exited before the owner clicked switch-now.
    h.state.facts = { client: NEW, serverRunning: false, server: null, serverUnknown: false, sessions: 0 };
    const res: any = await h.click(TMUX_UPGRADE_ACTION_SWITCH_NOW);
    expect(res).toHaveProperty('card');
    expect(res.afterAck).toBeUndefined();
    expect(h.store().job).toBeUndefined();
    expect(h.store().idleSwitch).toBeUndefined();
    expect(h.store().card?.model.phase).toBe('done');
    expect(h.store().notifiedKey).toContain('done|');
    expect(h.deps.fanOutSuspend).not.toHaveBeenCalled();
    expect(h.deps.killServer).not.toHaveBeenCalled();
  });

  it('forces re-confirmation when the card lacks serverSessions or client/server versions drifted', async () => {
    const h = makeHarness({}, { client: NEW, server: OLD, sessions: 2 });
    await h.advisor.tick();

    // Simulate a pending_switch card produced when the server probe was unknown (no serverSessions).
    const s = h.store();
    const withoutSessions: TmuxUpgradeStore = {
      ...s,
      card: {
        ...s.card!,
        model: { ...s.card!.model, serverSessions: undefined },
      },
    };
    writeTmuxUpgradeStoreTo(h.dataDir, withoutSessions);

    const first: any = await h.click(TMUX_UPGRADE_ACTION_SWITCH_NOW);
    expect(first).toHaveProperty('card');
    expect(first.afterAck).toBeUndefined();
    expect(h.store().job).toBeUndefined();
    expect(h.store().card?.model).toMatchObject({ phase: 'pending_switch', serverSessions: 2 });

    // Also refresh if client version changed while session count stayed identical.
    h.state.facts = { ...h.state.facts, client: NEWER };
    const driftedClient: any = await h.click(TMUX_UPGRADE_ACTION_SWITCH_NOW);
    expect(driftedClient).toHaveProperty('card');
    expect(driftedClient.afterAck).toBeUndefined();
    expect(h.store().job).toBeUndefined();
    expect(h.store().card?.model).toMatchObject({ phase: 'pending_switch', client: NEWER, serverSessions: 2 });

    // Once the owner confirms the refreshed card with matching snapshot, switch proceeds.
    const confirmed: any = await h.click(TMUX_UPGRADE_ACTION_SWITCH_NOW);
    expect(typeof confirmed.afterAck).toBe('function');
    expect(h.store().job?.kind).toBe('switch');
    await confirmed.afterAck();
    expect(h.deps.killServer).toHaveBeenCalledWith('botmux');
  });

  it('rejects a duplicate callback from the pre-refresh confirmation', async () => {
    const h = makeHarness({}, { client: NEW, server: OLD, sessions: 1 });
    await h.advisor.tick();
    const oldNonce = h.store().card!.nonce;
    const oldMessageId = h.store().card!.messageId;

    h.state.facts = { ...h.state.facts, sessions: 5 };
    const refreshed: any = await h.click(TMUX_UPGRADE_ACTION_SWITCH_NOW, { nonce: oldNonce, messageId: oldMessageId });
    expect(refreshed).toHaveProperty('card');
    expect(refreshed.afterAck).toBeUndefined();
    expect(h.store().job).toBeUndefined();
    expect(h.store().card?.model.serverSessions).toBe(5);
    expect(h.store().card?.nonce).not.toBe(oldNonce);
    const responseNonces = h.noncesOf(refreshed.card.data);
    expect(responseNonces.length).toBeGreaterThan(0);
    expect(responseNonces).not.toContain(oldNonce);
    expect(responseNonces).toContain(h.store().card!.nonce);

    const duplicate: any = await h.click(TMUX_UPGRADE_ACTION_SWITCH_NOW, { nonce: oldNonce, messageId: oldMessageId });
    expect(duplicate).toHaveProperty('toast.type', 'warning');
    expect(duplicate.afterAck).toBeUndefined();
    expect(h.store().job).toBeUndefined();
    expect(h.deps.killServer).not.toHaveBeenCalled();

    const confirmed: any = await h.click(TMUX_UPGRADE_ACTION_SWITCH_NOW);
    expect(typeof confirmed.afterAck).toBe('function');
    await confirmed.afterAck();
    expect(h.deps.killServer).toHaveBeenCalledWith('botmux');
  });

  it('rotates confirmation identity when a periodic tick changes the switch facts', async () => {
    const h = makeHarness({}, { client: NEW, server: OLD, sessions: 1 });
    await h.advisor.tick();
    const originalNonce = h.store().card!.nonce;

    h.state.facts = { ...h.state.facts, sessions: 5 };
    const refreshed: any = await h.click(TMUX_UPGRADE_ACTION_SWITCH_NOW);
    expect(refreshed).toHaveProperty('card');
    const fiveSessionNonce = h.store().card!.nonce;
    expect(fiveSessionNonce).not.toBe(originalNonce);

    h.state.facts = { ...h.state.facts, sessions: 9 };
    await h.advisor.tick();
    const nineSessionNonce = h.store().card!.nonce;
    expect(h.store().card?.model.serverSessions).toBe(9);
    expect(nineSessionNonce).not.toBe(fiveSessionNonce);
    expect(h.noncesOf(h.state.patches.at(-1)!.card)).toContain(nineSessionNonce);

    const replayed = await h.click(TMUX_UPGRADE_ACTION_SWITCH_NOW, {
      nonce: fiveSessionNonce, messageId: h.store().card!.messageId,
    });
    expect(replayed).toHaveProperty('toast.type', 'warning');
    expect(h.store().job).toBeUndefined();
    expect(h.deps.killServer).not.toHaveBeenCalled();
  });

  it('does not revive the pre-refresh nonce when a remote patch succeeds but its store write fails', async () => {
    const h = makeHarness({}, { client: NEW, server: OLD, sessions: 1 });
    await h.advisor.tick();
    const originalNonce = h.store().card!.nonce;
    const originalMessageId = h.store().card!.messageId;
    h.state.facts = { ...h.state.facts, sessions: 5 };

    const blockedTmp = `${tmuxUpgradeStorePathIn(h.dataDir)}.${process.pid}.tmp`;
    mkdirSync(blockedTmp);
    const failed: any = await h.click(TMUX_UPGRADE_ACTION_SWITCH_NOW);
    expect(failed).toHaveProperty('toast.type', 'warning');
    expect(h.state.patches).toHaveLength(1);
    expect(h.store().card?.nonce).toBe(originalNonce);
    expect(h.store().card?.model.serverSessions).toBe(1);
    rmSync(blockedTmp, { recursive: true, force: true });

    await h.advisor.tick();
    expect(h.store().card?.model.serverSessions).toBe(5);
    expect(h.store().card?.nonce).not.toBe(originalNonce);
    const replayed = await h.click(TMUX_UPGRADE_ACTION_SWITCH_NOW, {
      nonce: originalNonce, messageId: originalMessageId,
    });
    expect(replayed).toHaveProperty('toast.type', 'warning');
    expect(h.store().job).toBeUndefined();
    expect(h.deps.killServer).not.toHaveBeenCalled();
  });

  it('rejects the original confirmation after an idle switch returns to waiting with new facts', async () => {
    const h = makeHarness({
      fanOutSuspend: vi.fn(async req => ({ candidates: 5, affected: req.dryRun ? 0 : 5, failed: 0 })),
    }, { client: NEW, server: OLD, sessions: 1 });
    await h.advisor.tick();
    const originalNonce = h.store().card!.nonce;
    const originalMessageId = h.store().card!.messageId;
    await h.click(TMUX_UPGRADE_ACTION_SWITCH_IDLE);

    h.state.facts = { ...h.state.facts, sessions: 5 };
    await h.advisor.tick();
    await vi.waitFor(() => expect(h.store().job).toBeUndefined());
    expect(h.store().card?.model).toMatchObject({ phase: 'awaiting_idle', serverSessions: 5 });
    expect(h.store().card?.nonce).not.toBe(originalNonce);

    const replayed = await h.click(TMUX_UPGRADE_ACTION_SWITCH_NOW, {
      nonce: originalNonce, messageId: originalMessageId,
    });
    expect(replayed).toHaveProperty('toast.type', 'warning');
    expect(h.store().job).toBeUndefined();
    expect(h.deps.killServer).not.toHaveBeenCalled();
  });

  it('rejects the original confirmation after an idle switch fails with new facts', async () => {
    const h = makeHarness({
      fanOutSuspend: vi.fn(async req => {
        if (req.dryRun) return { candidates: 5, affected: 0, failed: 0 };
        throw new Error('fanout failed');
      }),
    }, { client: NEW, server: OLD, sessions: 1 });
    await h.advisor.tick();
    const originalNonce = h.store().card!.nonce;
    const originalMessageId = h.store().card!.messageId;
    await h.click(TMUX_UPGRADE_ACTION_SWITCH_IDLE);

    h.state.facts = { ...h.state.facts, sessions: 5 };
    await h.advisor.tick();
    await vi.waitFor(() => expect(h.store().job).toBeUndefined());
    expect(h.store().card?.model).toMatchObject({ phase: 'switch_failed', serverSessions: 5 });
    expect(h.store().card?.nonce).not.toBe(originalNonce);

    const replayed = await h.click(TMUX_UPGRADE_ACTION_SWITCH_NOW, {
      nonce: originalNonce, messageId: originalMessageId,
    });
    expect(replayed).toHaveProperty('toast.type', 'warning');
    expect(h.store().job).toBeUndefined();
  });

  it('does not pair a failed final delivery model with the confirmed old nonce during dirty retry', async () => {
    const expired = new Error('update expired');
    const sent: any[] = [];
    const delivered: any[] = [];
    let updateAttempts = 0;
    const h = makeHarness({
      sendCard: vi.fn(async (_openId, raw) => {
        if (sent.length > 0) throw new Error('replacement send failed');
        const card = JSON.parse(raw);
        sent.push(card);
        return 'om_1';
      }),
      updateCard: vi.fn(async (_messageId, raw) => {
        updateAttempts++;
        if (updateAttempts === 1) throw expired;
        delivered.push(JSON.parse(raw));
      }),
      isUpdateExpired: err => err === expired,
      killServer: vi.fn(async () => {}),
      progressPatchMs: 10_000_000,
    }, { client: NEW, server: OLD, sessions: 1 });
    (h.deps.fanOutSuspend as any).mockImplementation(async () => {
      h.state.facts = { ...h.state.facts, sessions: 5 };
      return { candidates: 1, affected: 0, failed: 0 };
    });
    await h.advisor.tick();
    const confirmedNonce = h.store().card!.nonce;
    const confirmedMessageId = h.store().card!.messageId;

    const res: any = await h.click(TMUX_UPGRADE_ACTION_SWITCH_NOW);
    expect(h.store().job?.kind).toBe('switch');
    await res.afterAck();
    expect(h.store().card?.model).toMatchObject({ phase: 'switch_failed', serverSessions: 5 });
    expect(h.store().card?.dirty).toBe(true);
    expect(h.store().card?.nonce).not.toBe(confirmedNonce);

    await h.advisor.tick();
    expect(delivered).toHaveLength(1);
    expect(h.store().card?.dirty).toBeUndefined();
    const replayed = await h.click(TMUX_UPGRADE_ACTION_SWITCH_NOW, {
      nonce: confirmedNonce, messageId: confirmedMessageId,
    });
    expect(replayed).toHaveProperty('toast.type', 'warning');
    expect(h.store().job).toBeUndefined();
    expect(h.deps.killServer).toHaveBeenCalledTimes(1);
  });

  it('does not let a tick that started during the click probe overwrite a newer done commit', async () => {
    const pending: TmuxFacts = { client: NEW, serverRunning: true, server: OLD, serverUnknown: false, sessions: 2 };
    const done: TmuxFacts = { client: NEW, serverRunning: false, server: null, serverUnknown: false, sessions: 0 };
    let probes = 0;
    let markClickStarted!: () => void;
    let markTickStarted!: () => void;
    let resolveClick!: (facts: TmuxFacts) => void;
    const clickStarted = new Promise<void>(resolve => { markClickStarted = resolve; });
    const tickStarted = new Promise<void>(resolve => { markTickStarted = resolve; });
    const clickProbe = new Promise<TmuxFacts>(resolve => { resolveClick = resolve; });
    const h = makeHarness({
      probeFacts: () => {
        probes++;
        if (probes === 1) return Promise.resolve({ ...pending });
        if (probes === 2) { markClickStarted(); return clickProbe; }
        if (probes === 3) { markTickStarted(); return Promise.resolve({ ...pending }); }
        return Promise.resolve({ ...done });
      },
    });
    await h.advisor.tick();

    const clickPromise = h.click(TMUX_UPGRADE_ACTION_SWITCH_NOW);
    await clickStarted;
    const tickPromise = h.advisor.tick();
    await tickStarted;
    resolveClick(done);
    const res: any = await clickPromise;
    expect(res).toHaveProperty('card');
    await tickPromise;

    expect(h.store().card?.model.phase).toBe('done');
    expect(h.state.sent).toHaveLength(1);
  });

  it('keeps done dirty when its patch fails and retries delivery on the next tick', async () => {
    const delivered: any[] = [];
    let attempts = 0;
    const h = makeHarness({
      updateCard: vi.fn(async (_messageId, raw) => {
        attempts++;
        if (attempts === 1) throw new Error('patch transport lost');
        delivered.push(JSON.parse(raw));
      }),
    });
    await h.advisor.tick();
    h.state.facts = { ...h.state.facts, serverRunning: false, server: null, sessions: 0 };

    const res: any = await h.click(TMUX_UPGRADE_ACTION_SWITCH_NOW);
    expect(res).toHaveProperty('card');
    expect(attempts).toBe(1);
    expect(h.store().card?.model.phase).toBe('done');
    expect(h.store().card?.dirty).toBe(true);

    await h.advisor.tick();
    expect(attempts).toBe(2);
    expect(delivered).toHaveLength(1);
    expect(h.store().card?.dirty).toBeUndefined();
  });
});

describe('installer PID identity safety and POSIX kill(-1) prevention', () => {
  it('readTmuxUpgradeStoreFrom rejects non-integer, out-of-range, or orphan installer PIDs', () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'tmux-upgrade-store-pid-'));
    dirs.push(dataDir);

    // Invalid job.pid drops the entire job.
    for (const badJobPid of [0, -1, -1.5, 1.5, 0x80000000, 0x100000001, Number.MAX_SAFE_INTEGER]) {
      writeRawStore(dataDir, {
        job: { kind: 'upgrade', pid: badJobPid, startedAt: 1000 },
      });
      expect(readTmuxUpgradeStoreFrom(dataDir).job).toBeUndefined();
    }

    // Invalid installerPid (including 1, floats like 1.5/-1.5, 32-bit wrap 2**32+1) is stripped.
    for (const badInstallerPid of [0, 1, -1, -1.5, 1.5, 2.5, 0x80000000, 0x100000001]) {
      writeRawStore(dataDir, {
        job: {
          kind: 'upgrade',
          pid: 4242,
          startedAt: 1000,
          installerPid: badInstallerPid,
          installerStart: 'apt-start',
        },
      });
      const loaded = readTmuxUpgradeStoreFrom(dataDir);
      expect(loaded.job?.pid).toBe(4242);
      expect(loaded.job?.installerPid).toBeUndefined();
      expect(loaded.job?.installerStart).toBeUndefined();
    }

    // Identity-less installerPid is retained for bounded quarantine, never paired with a fabricated start.
    writeRawStore(dataDir, {
      job: { kind: 'upgrade', pid: 4242, startedAt: 1000, installerPid: 777 },
    });
    const orphan = readTmuxUpgradeStoreFrom(dataDir);
    expect(orphan.job?.pid).toBe(4242);
    expect(orphan.job?.installerPid).toBe(777);
    expect(orphan.job?.installerStart).toBeUndefined();

    // Valid pair (pid >= 2 + non-empty installerStart) is preserved.
    writeRawStore(dataDir, {
      job: { kind: 'upgrade', pid: 4242, startedAt: 1000, installerPid: 777, installerStart: 'apt-start' },
    });
    const valid = readTmuxUpgradeStoreFrom(dataDir);
    expect(valid.job).toMatchObject({ pid: 4242, installerPid: 777, installerStart: 'apt-start' });
  });

  it('legacy job without installerStart does not deadlock when the recycled installerPid is alive', async () => {
    const signalInstaller = vi.fn();
    const h = makeHarness({
      processStart: pid => (pid === process.pid ? 'self-start' : pid === 777 ? 'recycled-unrelated-proc' : undefined),
      signalInstaller,
    }, { client: OLD, server: OLD });
    await h.advisor.tick();
    const card = h.store().card!;

    // Persist a legacy-shape job missing installerStart whose owner daemon died and installerPid was recycled.
    writeRawStore(h.dataDir, {
      card: { ...card, model: { ...card.model, phase: 'upgrading' } },
      job: { kind: 'upgrade', pid: 2_147_000_001, startedAt: 1, installerPid: 777 },
    });

    const restarted = new TmuxUpgradeAdvisor(h.deps);
    await restarted.tick();
    expect(signalInstaller).not.toHaveBeenCalled();
    expect(h.store().job).toBeUndefined();
    expect(h.store().card?.model.phase).toBe('needs_upgrade');
  });

  it('quarantines a recent identity-less live installer without signalling it, then releases after the recovery deadline', async () => {
    const signalInstaller = vi.fn();
    const h = makeHarness({
      processStart: pid => (pid === process.pid ? 'self-start' : pid === 777 ? 'untracked-live-installer' : undefined),
      processZombie: () => false,
      signalInstaller,
    }, { client: OLD, server: OLD });
    await h.advisor.tick();
    const card = h.store().card!;
    writeRawStore(h.dataDir, {
      card: { ...card, model: { ...card.model, phase: 'upgrading' } },
      job: { kind: 'upgrade', pid: 2_147_000_001, startedAt: h.state.now - 60_000, installerPid: 777 },
    });
    const restarted = new TmuxUpgradeAdvisor(h.deps);
    const click = (action: string) => {
      const current = h.store().card!;
      return restarted.handleAction({
        action, nonce: current.nonce, messageId: current.messageId,
        operatorOpenId: 'ou_owner', larkAppId: 'cli_primary',
      });
    };

    await restarted.tick();
    expect(h.store().job?.installerPid).toBe(777);
    const blocked: any = await click(TMUX_UPGRADE_ACTION_RUN);
    expect(blocked).toHaveProperty('toast.type', 'info');
    expect(h.deps.executeUpgrade).not.toHaveBeenCalled();
    expect(signalInstaller).not.toHaveBeenCalled();

    h.state.now += TMUX_REMOTE_INSTALLER_TIMEOUT_MS + 1;
    await restarted.tick();
    expect(h.store().job).toBeUndefined();
    expect(h.store().card?.model.phase).toBe('needs_upgrade');
    expect(signalInstaller).not.toHaveBeenCalled();

    const run: any = await click(TMUX_UPGRADE_ACTION_RUN);
    expect(typeof run.afterAck).toBe('function');
    await run.afterAck();
    expect(h.deps.executeUpgrade).toHaveBeenCalledTimes(1);
    expect(signalInstaller).not.toHaveBeenCalled();
  });

  it('never signals an expired identity-less installer even while the old daemon PID is still alive', async () => {
    const signalInstaller = vi.fn();
    const h = makeHarness({
      processStart: pid => pid === process.pid ? 'self-start'
        : pid === 4242 ? 'old-daemon-start'
          : pid === 777 ? 'recycled-unrelated-process' : undefined,
      processZombie: () => false,
      signalInstaller,
    }, { client: OLD, server: OLD });
    await h.advisor.tick();
    const card = h.store().card!;
    writeRawStore(h.dataDir, {
      card: { ...card, model: { ...card.model, phase: 'upgrading' } },
      job: {
        kind: 'upgrade', pid: 4242, pidStart: 'old-daemon-start',
        startedAt: h.state.now - TMUX_REMOTE_INSTALLER_TIMEOUT_MS - 1_000,
        installerPid: 777,
      },
    });

    const restarted = new TmuxUpgradeAdvisor(h.deps);
    await restarted.tick();
    expect(h.store().job?.pid).toBe(4242);
    expect(h.store().job?.timeoutRequestedAt).toBeUndefined();
    expect(signalInstaller).not.toHaveBeenCalled();
  });

  it('recoverRemoteInstaller and jobAlive reject fractional, <=1, or 32-bit-wrapping PIDs directly', () => {
    const signalInstaller = vi.fn();
    const h = makeHarness({
      processStart: () => 'some-start',
      signalInstaller,
    });
    const internal = h.advisor as unknown as {
      jobAlive(job: TmuxUpgradeStore['job']): boolean;
      recoverRemoteInstaller(store: TmuxUpgradeStore): TmuxUpgradeStore;
    };

    // Missing installerStart must fail closed in jobAlive even if bypassing store deserialization.
    expect(internal.jobAlive({
      kind: 'upgrade',
      pid: 2_147_000_001,
      pidStart: 'dead-daemon',
      startedAt: 1,
      installerPid: 777,
    })).toBe(false);

    for (const dangerousPid of [0, 1, -1, -1.5, 1.5, 2.9, 0x100000001]) {
      const forgedStore: TmuxUpgradeStore = {
        job: {
          kind: 'upgrade',
          pid: 2_147_000_001,
          pidStart: 'dead-daemon',
          startedAt: h.state.now - TMUX_REMOTE_INSTALLER_TIMEOUT_MS - 1_000,
          installerPid: dangerousPid,
          installerStart: 'some-start',
        },
      };
      expect(internal.jobAlive(forgedStore.job)).toBe(false);
      internal.recoverRemoteInstaller(forgedStore);
    }
    expect(signalInstaller).not.toHaveBeenCalled();
  });

  it('recordInstaller never reuses a stale start identity across step transitions or invalid PIDs', async () => {
    const snapshots: Array<{ installerPid?: number; installerStart?: string }> = [];
    const seenStartPids: number[] = [];
    const h = makeHarness({
      processStart: pid => {
        seenStartPids.push(pid);
        if (pid === process.pid) return 'self-start';
        if (pid === 4321) return 'step-1-start';
        if (pid === 4323) return 'step-3-start';
        return undefined; // step 2 (4322) exited before start identity could be read
      },
      executeUpgrade: vi.fn(async (_plan, _onLine, onSpawn) => {
        onSpawn(4321);
        await new Promise(r => setTimeout(r, 10));
        const s1 = readTmuxUpgradeStoreFrom(h.dataDir).job;
        snapshots.push({ installerPid: s1?.installerPid, installerStart: s1?.installerStart });

        // Step 2: processStart(4322) returns undefined; must NOT pair (4322, 'step-1-start').
        onSpawn(4322);
        await new Promise(r => setTimeout(r, 10));
        const s2 = readTmuxUpgradeStoreFrom(h.dataDir).job;
        snapshots.push({ installerPid: s2?.installerPid, installerStart: s2?.installerStart });

        // Step 3: valid new installer records fresh pair.
        onSpawn(4323);
        await new Promise(r => setTimeout(r, 10));
        const s3 = readTmuxUpgradeStoreFrom(h.dataDir).job;
        snapshots.push({ installerPid: s3?.installerPid, installerStart: s3?.installerStart });

        // Invalid PIDs (<=1, float, wrap) must clear prior installer identity and never probe processStart.
        onSpawn(1.5);
        await new Promise(r => setTimeout(r, 10));
        const s4 = readTmuxUpgradeStoreFrom(h.dataDir).job;
        snapshots.push({ installerPid: s4?.installerPid, installerStart: s4?.installerStart });

        h.state.facts = { ...h.state.facts, client: NEW };
        return { ok: true, ran: ['apt-get update', 'apt-get install'] };
      }),
    }, { client: OLD, server: OLD });

    await h.advisor.tick();
    const res: any = await h.click(TMUX_UPGRADE_ACTION_RUN);
    await res.afterAck();

    expect(snapshots).toEqual([
      { installerPid: 4321, installerStart: 'step-1-start' },
      { installerPid: 4322, installerStart: undefined },
      { installerPid: 4323, installerStart: 'step-3-start' },
      { installerPid: undefined, installerStart: undefined },
    ]);
    expect(seenStartPids).not.toContain(1.5);
  });
});
