import { existsSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { handleCardAction, type CardHandlerDeps } from '../src/im/lark/card-handler.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CLI_RUNTIME_UPGRADE_ACTION, CLI_RUNTIME_UPDATE_CHECK_INTERVAL_MS, cliRuntimeUpgradeJobPathIn,
  sendCliRuntimeUpgradeNotice,
  createCliRuntimeUpgradeHandler, getCliRuntimeUpgradeNoticeKey,
  readCliRuntimeUpdateStoreFrom, reconcileCliRuntimeUpgrade, runCliRuntimeUpdateAudit, writeCliRuntimeUpdateStoreTo,
  startCliRuntimeUpdateMonitor, stopCliRuntimeUpdateMonitor,
  type CliRuntimeUpdateMonitorWiring, type CliRuntimeUpdateTarget,
} from '../src/core/cli-runtime-update.js';

type Install = typeof import('../src/core/cli-runtime-install.js').installCliRuntime;

function actions(card: string) {
  return JSON.parse(card).elements.find((element: { tag: string }) => element.tag === 'action')?.actions ?? [];
}

describe('CLI update owner card', () => {
  let dataDir: string;
  let target: CliRuntimeUpdateTarget;
  let wiring: CliRuntimeUpdateMonitorWiring;
  let permitted: boolean;
  let card: string;
  let patch: ReturnType<typeof vi.fn<(id: string, card: string) => Promise<void>>>;

  beforeEach(async () => {
    dataDir = mkdtempSync(join(tmpdir(), 'botmux-cli-upgrade-test-'));
    const prefix = join(dataDir, 'npm');
    const root = join(prefix, 'lib/node_modules/@openai/codex');
    const binPath = join(prefix, 'bin/codex');
    mkdirSync(join(root, 'bin'), { recursive: true });
    mkdirSync(dirname(binPath), { recursive: true });
    writeFileSync(join(root, 'package.json'), JSON.stringify({ name: '@openai/codex', bin: { codex: 'bin/codex.js' } }));
    writeFileSync(join(root, 'bin/codex.js'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
    symlinkSync('../lib/node_modules/@openai/codex/bin/codex.js', binPath);
    target = { cliId: 'codex', runtimeId: 'codex', displayName: 'Codex', binPath, provider: 'internal' };
    patch = vi.fn(async (_id: string, _card: string) => {});
    permitted = true;
    wiring = {
      dataDir,
      primaryLarkAppId: 'cli_primary',
      ownerOpenId: () => 'ou_owner',
      targets: async () => [target],
      sendCard: async (_openId, json) => { card = json; return 'om_notice'; },
      cardUpgrade: { isAdmin: () => permitted, updateCard: patch },
    };
    await runCliRuntimeUpdateAudit({
      now: Date.now,
      targets: () => [target],
      probe: async () => ({ current: '0.172.0', latest: '0.177.1', managed: true, updateCommand: null }),
      upgradeNoticeKey: (entry, runtime) => getCliRuntimeUpgradeNoticeKey(entry, runtime, wiring, 'ou_owner'),
      notify: (entry, runtime) => sendCliRuntimeUpgradeNotice(entry, runtime, wiring, 'ou_owner'),
      readStore: () => readCliRuntimeUpdateStoreFrom(dataDir),
      writeStore: store => writeCliRuntimeUpdateStoreTo(dataDir, store),
    });
  });

  afterEach(() => {
    stopCliRuntimeUpdateMonitor();
    rmSync(dataDir, { force: true, recursive: true });
  });

  async function notice() {
    const [entry] = Object.values(readCliRuntimeUpdateStoreFrom(dataDir).entries);
    await sendCliRuntimeUpgradeNotice(entry!, target, wiring, 'ou_owner');
    return card;
  }

  function approvedClick() {
    const button = actions(card)[0];
    expect(button.value.action).toBe(CLI_RUNTIME_UPGRADE_ACTION);
    return { larkAppId: 'cli_primary', operatorOpenId: 'ou_owner', messageId: 'om_notice', nonce: button.value.nonce };
  }

  const jobFile = (nonce: string) => cliRuntimeUpgradeJobPathIn(dataDir, nonce);
  const writeJob = (nonce: string, entry: unknown, binPath: string) => {
    const path = jobFile(nonce);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, JSON.stringify({ entry, binPath }));
  };

  it('patches the original card while the approved, pinned install runs and verifies the live launcher', async () => {
    const click = approvedClick();
    let version = '0.172.0';
    let finish!: () => void;
    const waiting = new Promise<void>(resolve => { finish = resolve; });
    const install = vi.fn<Install>(async () => {
      await waiting;
      version = '0.177.1';
      return true;
    });
    const handle = createCliRuntimeUpgradeHandler(wiring, { install, readVersion: async () => version });
    const accepted = handle(click, 'en');
    expect(accepted.toast.type).toBe('info');
    expect(install).not.toHaveBeenCalled();
    const update = accepted.afterAck?.();
    await vi.waitFor(() => expect(install).toHaveBeenCalledOnce());
    expect(handle(click, 'en').toast.type).toBe('warning');
    expect(patch.mock.calls[0]?.[0]).toBe(click.messageId);
    expect(actions(patch.mock.calls[0]![1])[0].value.nonce).toBe(click.nonce);
    expect(install.mock.calls[0]?.[0]).toMatchObject({
      kind: 'npm', version: '0.177.1', packageName: '@openai/codex', prefix: realpathSync(join(dataDir, 'npm')),
    });
    finish();
    await update;
    await vi.waitFor(() => expect(patch).toHaveBeenCalledTimes(2));
    expect(JSON.parse(patch.mock.calls[1]![1]).header.template).toBe('green');
    expect(actions(patch.mock.calls[1]![1])).toHaveLength(0);
  });

  it('requires the receiving app, admin owner and the issued card binding', async () => {
    const click = approvedClick();
    const install = vi.fn(async () => true);
    const handle = createCliRuntimeUpgradeHandler(wiring, { install });
    expect(handle({ ...click, operatorOpenId: 'ou_other' }, 'en').toast.type).toBe('warning');
    expect(handle({ ...click, larkAppId: 'cli_other' }, 'en').toast.type).toBe('warning');
    expect(handle({ ...click, nonce: 'fake' }, 'en').toast.type).toBe('warning');
    expect(handle({ ...click, messageId: 'om_other' }, 'en').toast.type).toBe('warning');
    permitted = false;
    expect(handle(click, 'en').toast.type).toBe('warning');
    expect(install).not.toHaveBeenCalled();
    expect(patch).not.toHaveBeenCalled();
    expect(actions(await notice())).toHaveLength(0);
  });

  it('keeps unsupported and wrapped launchers in the manual flow', async () => {
    target.wrapped = true;
    expect(actions(await notice())).toHaveLength(0);
    delete target.wrapped;
    target.binPath = realpathSync(target.binPath);
    expect(actions(await notice())).toHaveLength(0);
  });

  it('revalidates the installation policy again after staging', async () => {
    const click = approvedClick();
    const install = vi.fn<Install>(
      async (_plan, stillCurrent) => {
        target.wrapped = true;
        return stillCurrent();
      },
    );
    const handle = createCliRuntimeUpgradeHandler(wiring, { install, readVersion: async () => '0.172.0' });
    await handle(click, 'en').afterAck?.();
    await vi.waitFor(() => expect(patch).toHaveBeenCalledTimes(2));
    expect(install).toHaveBeenCalledOnce();
    expect(JSON.parse(patch.mock.calls[1]![1]).header.template).not.toBe('green');
    expect(actions(patch.mock.calls[1]![1])).toHaveLength(0);
  });

  it('aborts without installing when the live launcher already moved past the card baseline', async () => {
    const click = approvedClick();
    const install = vi.fn<Install>(async () => true);
    // The host launcher reports a version newer than the card's recorded
    // current (e.g. the CLI was updated outside botmux after the notice).
    const handle = createCliRuntimeUpgradeHandler(wiring, {
      install,
      readVersion: async () => '0.178.0',
    });
    await handle(click, 'en').afterAck?.();
    await vi.waitFor(() => expect(patch).toHaveBeenCalledTimes(1));
    // Never reinstall/downgrade; the already-ahead launcher is a verified
    // success, so the card converges to a green done state rather than stale.
    expect(install).not.toHaveBeenCalled();
    const doneCard = JSON.parse(patch.mock.calls[0]![1]);
    expect(doneCard.header.template).toBe('green');
    expect(doneCard.elements.some((el: { tag?: string; content?: string }) =>
      el.tag === 'markdown' && el.content?.includes('0.178.0'))).toBe(true);
    expect(actions(patch.mock.calls[0]![1])).toHaveLength(0);
    expect(existsSync(jobFile(click.nonce))).toBe(false);
  });

  it('routes the Lark action envelope and defers installation until after acknowledgment', async () => {
    startCliRuntimeUpdateMonitor(wiring);
    const click = approvedClick();
    const handlerDeps = {
      activeSessions: new Map(), sessionReply: vi.fn(), lastRepoScan: new Map(),
    } as unknown as CardHandlerDeps;
    const event = {
      event: {
        operator: { open_id: click.operatorOpenId },
        context: { open_message_id: click.messageId },
        action: { value: { action: CLI_RUNTIME_UPGRADE_ACTION, nonce: click.nonce } },
      },
    };
    const refused = await handleCardAction(event, handlerDeps, 'cli_other');
    expect(refused.toast.type).toBe('warning');
    expect(refused.afterAck).toBeUndefined();
    const accepted = await handleCardAction(event, handlerDeps, click.larkAppId);
    expect(accepted.toast.type).toBe('info');
    expect(typeof accepted.afterAck).toBe('function');
    expect(patch).not.toHaveBeenCalled();
  });

  it('issues a new approval when PATH switches to an independent installation inside the TTL', async () => {
    const oldClick = approvedClick();
    const oldEntry = Object.values(readCliRuntimeUpdateStoreFrom(dataDir).entries)[0]!;
    const differentPrefix = join(dataDir, 'updated-prefix');
    renameSync(join(dataDir, 'npm'), differentPrefix);
    target = { ...target, binPath: join(differentPrefix, 'bin/codex') };
    wiring.sendCard = async (_owner, json) => { card = json; return 'om_different_prefix'; };
    const probe = vi.fn(async () => ({ current: '0.172.0', latest: '0.177.1', managed: true, updateCommand: null }));
    await runCliRuntimeUpdateAudit({
      now: () => oldEntry.lastCheckedAt + 1,
      targets: () => [target],
      readStore: () => readCliRuntimeUpdateStoreFrom(dataDir),
      writeStore: store => writeCliRuntimeUpdateStoreTo(dataDir, store),
      upgradeNoticeKey: (entry, runtime) => getCliRuntimeUpgradeNoticeKey(entry, runtime, wiring, wiring.ownerOpenId()),
      notify: (entry, runtime) => sendCliRuntimeUpgradeNotice(entry, runtime, wiring, wiring.ownerOpenId()!),
      probe,
    });
    expect(probe).toHaveBeenCalledOnce();
    expect(approvedClick().nonce).not.toBe(oldClick.nonce);
    const handle = createCliRuntimeUpgradeHandler(wiring);
    expect(handle(oldClick, 'en').toast.type).toBe('warning');
  });

  it('issues a new action when the owner or installed version changes for the same advertised release', async () => {
    const oldClick = approvedClick();
    const initial = Object.values(readCliRuntimeUpdateStoreFrom(dataDir).entries)[0]!;
    wiring.ownerOpenId = () => 'ou_new_owner';
    wiring.sendCard = async (owner, json) => {
      expect(owner).toBe('ou_new_owner');
      card = json;
      return 'om_new_notice';
    };
    await runCliRuntimeUpdateAudit({
      now: () => initial.lastCheckedAt + CLI_RUNTIME_UPDATE_CHECK_INTERVAL_MS,
      targets: () => [target],
      probe: async () => ({ current: '0.175.0', latest: '0.177.1', managed: true, updateCommand: null }),
      upgradeNoticeKey: (entry, runtime) => getCliRuntimeUpgradeNoticeKey(entry, runtime, wiring, wiring.ownerOpenId()),
      notify: (entry, runtime) => sendCliRuntimeUpgradeNotice(entry, runtime, wiring, wiring.ownerOpenId()!),
      readStore: () => readCliRuntimeUpdateStoreFrom(dataDir),
      writeStore: store => writeCliRuntimeUpdateStoreTo(dataDir, store),
    });
    expect(approvedClick().nonce).not.toBe(oldClick.nonce);
    const install = vi.fn<Install>();
    expect(createCliRuntimeUpgradeHandler(wiring, { install })(oldClick, 'en').toast.type).toBe('warning');
    expect(install).not.toHaveBeenCalled();
  });

  it('recovers a completed update on the original message after the final patch fails', async () => {
    const click = approvedClick();
    patch.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('unreachable'));
    let version = '0.172.0';
    const readVersion = async () => version;
    const install = vi.fn<Install>(async () => {
      version = '0.177.1';
      return true;
    });
    await createCliRuntimeUpgradeHandler(wiring, { install, readVersion })(click, 'en').afterAck?.();
    await vi.waitFor(() => expect(patch).toHaveBeenCalledTimes(2));
    const journal = jobFile(click.nonce);
    expect(existsSync(journal)).toBe(true);
    await vi.waitFor(async () => {
      await reconcileCliRuntimeUpgrade(wiring, 'en', readVersion);
      expect(existsSync(journal)).toBe(false);
    });
    expect(patch.mock.lastCall?.[0]).toBe(click.messageId);
    expect(JSON.parse(patch.mock.lastCall![1]).header.template).toBe('green');
    expect(install).toHaveBeenCalledOnce();
  });

  it('allows a retry when an old card patch is still failing', async () => {
    const click = approvedClick();
    patch.mockRejectedValue(new Error('cannot patch card'));
    const install = vi.fn<Install>().mockRejectedValueOnce(new Error('download failed')).mockResolvedValueOnce(true);
    const handle = createCliRuntimeUpgradeHandler(wiring, { install, readVersion: async () => '0.172.0' });
    await handle(click, 'en').afterAck?.();
    expect(install).toHaveBeenCalledOnce();
    expect(existsSync(jobFile(click.nonce))).toBe(true);
    await handle(click, 'en').afterAck?.();
    expect(install).toHaveBeenCalledTimes(2);
  });

  it('does not overwrite the recovered green card with stale on a same-card retry', async () => {
    const click = approvedClick();
    let version = '0.172.0';
    const install = vi.fn<Install>(async () => {
      version = '0.177.1';
      return true;
    });
    // The handler's final green patch fails once (transient API error), so the
    // job stays; the reconcile green patch on the retry must then win.
    let greenPatches = 0;
    patch.mockImplementation(async (_id: string, card: string) => {
      if (JSON.parse(card).header.template === 'green') {
        greenPatches += 1;
        if (greenPatches === 1) throw new Error('transient patch failure');
      }
    });
    const handle = createCliRuntimeUpgradeHandler(wiring, { install, readVersion: async () => version });
    await handle(click, 'en').afterAck?.();
    expect(install).toHaveBeenCalledOnce();
    const journal = jobFile(click.nonce);
    expect(existsSync(journal)).toBe(true);

    await handle(click, 'en').afterAck?.();
    await vi.waitFor(() => expect(greenPatches).toBe(2));
    expect(install).toHaveBeenCalledOnce();
    expect(existsSync(journal)).toBe(false);
    const lastCard = JSON.parse(patch.mock.lastCall![1]);
    expect(lastCard.header.template).toBe('green');
    expect(actions(patch.mock.lastCall![1])).toHaveLength(0);
  });

  it('leaves a retry when the installer fails or reports success without changing the live version', async () => {
    const click = approvedClick();
    const install = vi.fn(async () => true);
    const handle = createCliRuntimeUpgradeHandler(wiring, { install, readVersion: async () => '0.172.0' });
    await handle(click, 'en').afterAck?.();
    await vi.waitFor(() => expect(patch).toHaveBeenCalledTimes(2));
    expect(actions(patch.mock.calls[1]![1])[0].value.nonce).toBe(click.nonce);
  });

  it('keeps each card journal separate and scopes reconcile by nonce', async () => {
    const click = approvedClick();
    const [ownEntry] = Object.values(readCliRuntimeUpdateStoreFrom(dataDir).entries);
    expect(ownEntry?.upgradeCard?.nonce).toBe(click.nonce);
    // A second CLI's card (distinct nonce/message) with its own recovery journal.
    const foreignNonce = 'b'.repeat(48);
    const foreignEntry = {
      ...ownEntry,
      runtimeId: 'claude-code',
      cliId: 'claude-code' as const,
      upgradeCard: { ...ownEntry!.upgradeCard, nonce: foreignNonce, messageId: 'om_claude_other' },
    };
    const ownJob = jobFile(click.nonce);
    const foreignJob = cliRuntimeUpgradeJobPathIn(dataDir, foreignNonce);
    writeJob(click.nonce, ownEntry, target.binPath);
    writeJob(foreignNonce, foreignEntry, target.binPath);
    const readVersion = async () => '0.177.1';

    // A click-scoped reconcile only resolves this card's journal and must not
    // repaint/consume the other CLI's card.
    const scoped = await reconcileCliRuntimeUpgrade(wiring, 'en', readVersion, click.nonce);
    expect(scoped.map((o) => o.nonce)).toEqual([click.nonce]);
    // The outcome carries the entry so the monitor can force a re-probe (#6).
    expect(scoped[0]?.entry.cliId).toBe(ownEntry.cliId);
    expect(existsSync(ownJob)).toBe(false);
    expect(existsSync(foreignJob)).toBe(true);
    expect(patch.mock.calls.some(([id]) => id === 'om_claude_other')).toBe(false);

    // The full timer/tick reconcile settles the foreign journal too.
    const all = await reconcileCliRuntimeUpgrade(wiring, 'en', readVersion);
    expect(all.map((o) => o.nonce)).toContain(foreignNonce);
    expect(existsSync(foreignJob)).toBe(false);
    expect(patch.mock.calls.some(([id]) => id === 'om_claude_other')).toBe(true);
  });

  it('re-issues an actionable card when eligibility returns after dropping the binding', async () => {
    const initial = Object.values(readCliRuntimeUpdateStoreFrom(dataDir).entries)[0]!;
    // Simulate a tick that could not build an install plan: the binding is
    // dropped while the notification watermark survives.
    const gapped = { ...initial, upgradeCard: undefined };
    writeCliRuntimeUpdateStoreTo(dataDir, { entries: { [Object.keys(readCliRuntimeUpdateStoreFrom(dataDir).entries)[0]!]: gapped } });
    const notify = vi.fn(async (_entry: unknown, _target: unknown) =>
      sendCliRuntimeUpgradeNotice(initial, target, wiring, 'ou_owner'));
    const before = notify.mock.calls.length;
    await runCliRuntimeUpdateAudit({
      now: () => initial.lastCheckedAt + CLI_RUNTIME_UPDATE_CHECK_INTERVAL_MS + 1,
      targets: () => [target],
      probe: async () => ({ current: '0.172.0', latest: '0.177.1', managed: true, updateCommand: null }),
      upgradeNoticeKey: (entry, runtime) => getCliRuntimeUpgradeNoticeKey(entry, runtime, wiring, 'ou_owner'),
      notify,
      readStore: () => readCliRuntimeUpdateStoreFrom(dataDir),
      writeStore: store => writeCliRuntimeUpdateStoreTo(dataDir, store),
    });
    expect(notify.mock.calls.length).toBeGreaterThan(before);
    const refreshed = Object.values(readCliRuntimeUpdateStoreFrom(dataDir).entries)[0]!;
    expect(refreshed.upgradeCard?.nonce).toBeTruthy();
    expect(refreshed.upgradeCard?.nonce).not.toBe(initial.upgradeCard?.nonce);
  });

  it('does not paint a Cursor same-release-day different hash as a failed retry', async () => {
    const nonce = 'c'.repeat(48);
    const cursorEntry = {
      cliId: 'cursor' as const,
      runtimeId: 'cursor',
      displayName: 'Cursor CLI',
      binPath: '/root/.local/bin/cursor-agent',
      installationPath: '/root/.local/share/cursor-agent/versions/2026.12.10-bbbbbbb/cursor-agent',
      provider: 'vendor' as const,
      sourceFingerprint: JSON.stringify(['vendor', '']),
      managed: true,
      current: '2026.12.09-aaaaaaaa',
      latest: '2026.12.10-bbbbbbb',
      updateAvailable: true,
      lastCheckedAt: Date.now(),
      upgradeCard: { nonce, messageId: 'om_cursor', appId: 'cli_primary', ownerOpenId: 'ou_owner' },
    };
    const job = cliRuntimeUpgradeJobPathIn(dataDir, nonce);
    writeJob(nonce, cursorEntry, cursorEntry.binPath);
    // The official updater landed on another build of the same release day.
    const outcomes = await reconcileCliRuntimeUpgrade(
      wiring, 'en', async () => '2026.12.10-ccccccc',
    );
    expect(outcomes).toHaveLength(1);
    expect(outcomes[0]?.status).toBe('stale');
    expect(existsSync(job)).toBe(false);
    const lastCard = JSON.parse(patch.mock.lastCall![1]);
    expect(lastCard.header.template).not.toBe('green');
    // A stale card offers no retry button.
    expect(actions(patch.mock.lastCall![1])).toHaveLength(0);
  });
});
