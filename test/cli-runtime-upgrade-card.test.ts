import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CLI_RUNTIME_UPGRADE_ACTION, CLI_RUNTIME_UPDATE_CHECK_INTERVAL_MS, sendCliRuntimeUpgradeNotice,
  createCliRuntimeUpgradeHandler, getCliRuntimeUpgradeNoticeKey,
  readCliRuntimeUpdateStoreFrom, reconcileCliRuntimeUpgrade, runCliRuntimeUpdateAudit, writeCliRuntimeUpdateStoreTo,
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

  afterEach(() => rmSync(dataDir, { force: true, recursive: true }));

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
    expect(handle(click, 'en').toast.type).toBe('info');
    await vi.waitFor(() => expect(install).toHaveBeenCalledOnce());
    expect(handle(click, 'en').toast.type).toBe('warning');
    expect(patch.mock.calls[0]?.[0]).toBe(click.messageId);
    expect(actions(patch.mock.calls[0]![1])[0].value.nonce).toBe(click.nonce);
    expect(install.mock.calls[0]?.[0]).toMatchObject({
      kind: 'npm', version: '0.177.1', packageName: '@openai/codex', prefix: realpathSync(join(dataDir, 'npm')),
    });
    finish();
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
    handle(click, 'en');
    await vi.waitFor(() => expect(patch).toHaveBeenCalledTimes(2));
    expect(install).toHaveBeenCalledOnce();
    expect(JSON.parse(patch.mock.calls[1]![1]).header.template).not.toBe('green');
    expect(actions(patch.mock.calls[1]![1])).toHaveLength(0);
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
    createCliRuntimeUpgradeHandler(wiring, { install, readVersion })(click, 'en');
    await vi.waitFor(() => expect(patch).toHaveBeenCalledTimes(2));
    const journal = join(dataDir, 'cli-runtime-upgrade-job.json');
    expect(existsSync(journal)).toBe(true);
    await vi.waitFor(async () => {
      await reconcileCliRuntimeUpgrade(wiring, 'en', readVersion);
      expect(existsSync(journal)).toBe(false);
    });
    expect(patch.mock.lastCall?.[0]).toBe(click.messageId);
    expect(JSON.parse(patch.mock.lastCall![1]).header.template).toBe('green');
    expect(install).toHaveBeenCalledOnce();
  });

  it('leaves a retry when the installer fails or reports success without changing the live version', async () => {
    const click = approvedClick();
    const install = vi.fn(async () => true);
    const handle = createCliRuntimeUpgradeHandler(wiring, { install, readVersion: async () => '0.172.0' });
    handle(click, 'en');
    await vi.waitFor(() => expect(patch).toHaveBeenCalledTimes(2));
    expect(actions(patch.mock.calls[1]![1])[0].value.nonce).toBe(click.nonce);
  });
});
