import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { promises as fsp, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

vi.mock('@larksuiteoapi/node-sdk', () => ({
  Client: class FakeClient { constructor(readonly opts: Record<string, unknown>) {} },
}));

import { __testOnly_resetBotRegistry, getBot, loadBotConfigs, registerBot } from '../src/bot-registry.js';
import { abortBotMemoryCompile, BotMemoryError, enableBotMemory } from '../src/services/bot-memory.js';
import { unbindOncall } from '../src/services/oncall-store.js';
import { acquireFileLockSync, type FileLockSyncLease } from '../src/utils/file-lock.js';
import { oncallBotMemoryFailureReceipt, isBotMemoryError } from '../src/core/oncall-command-receipt.js';
import { t, type Locale } from '../src/i18n/index.js';

const APP = 'cli_oncall_post_commit_receipt';
const TARGET = 'oc_oncall_post_commit_receipt';

describe('/oncall coordinator error receipts', () => {
  let root: string;
  let botsPath: string;
  let heldStateLock: FileLockSyncLease | undefined;

  beforeEach(() => {
    __testOnly_resetBotRegistry();
    root = mkdtempSync(join(tmpdir(), 'oncall-post-commit-receipt-'));
    botsPath = join(root, 'cfg', 'bots.json');
  });

  afterEach(() => {
    heldStateLock?.release();
    abortBotMemoryCompile();
    __testOnly_resetBotRegistry();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  });

  it('keeps the chat timeout receipt outcome-unknown after the unbind has committed', async () => {
    const homeDir = join(root, 'home');
    const dataDir = join(homeDir, '.botmux', 'data');
    const stateDir = join(root, 'memory-state');
    const managedRoot = join(root, 'managed');
    const managedWorkingDir = join(managedRoot, 'a'.repeat(40));
    const retentionState = join(root, 'retention-state.json');
    mkdirSync(dataDir, { recursive: true });
    mkdirSync(join(root, 'cfg'), { recursive: true });
    mkdirSync(managedWorkingDir, { recursive: true });
    writeFileSync(botsPath, JSON.stringify([{
      larkAppId: APP,
      larkAppSecret: 'secret',
      cliId: 'codex',
      // Keep a managed reference after unbind so reservation release is real.
      defaultWorkingDir: managedWorkingDir,
      oncallChats: [{ chatId: TARGET, workingDir: join(root, 'repo') }],
    }], null, 2));
    writeFileSync(join(root, 'cfg', '.managed-directories.json'), JSON.stringify({
      schemaVersion: 1,
      statePath: retentionState,
      roots: [{ path: managedRoot, hashLength: 40 }],
    }), { mode: 0o600 });
    vi.stubEnv('HOME', homeDir);
    vi.stubEnv('BOTS_CONFIG', botsPath);
    vi.stubEnv('SESSION_DATA_DIR', dataDir);
    vi.stubEnv('BOTMUX_GLOBAL_CONFIG_FILE', join(homeDir, '.botmux', 'config.json'));
    for (const bot of loadBotConfigs()) registerBot(bot);

    await enableBotMemory(APP, {}, {
      homeDir,
      dataDir,
      stateDir,
      loadedBotsConfigPath: botsPath,
      lockWaitMs: 25,
    });
    expect(getBot(APP).config.compiledWiki?.root).toBeTruthy();

    // Hold the retention state lock only after the real bots.json rename. The
    // real release then waits its normal budget and times out post-commit.
    const realRename = fsp.rename;
    let afterRenameCommitted = false;
    vi.spyOn(fsp, 'rename').mockImplementation(async (from, to) => {
      await realRename(from, to);
      if (String(to) === botsPath && !afterRenameCommitted) {
        afterRenameCommitted = true;
        heldStateLock = acquireFileLockSync(retentionState);
      }
    });

    let failure: unknown;
    try {
      await unbindOncall(APP, TARGET);
    } catch (error) {
      failure = error;
    }

    expect(afterRenameCommitted).toBe(true);
    expect(failure).toBeInstanceOf(BotMemoryError);
    expect((failure as BotMemoryError).code).toBe('lock_timeout');
    const persisted = JSON.parse(readFileSync(botsPath, 'utf8'))[0];
    expect(persisted.oncallChats).toEqual([]);
    expect(persisted.defaultOncallAutoboundChats).toContain(TARGET);

    for (const loc of ['zh', 'en'] as const satisfies readonly Locale[]) {
      const receipt = oncallBotMemoryFailureReceipt('unbind', failure as BotMemoryError, loc);
      expect(receipt).toBe(t('cmd.oncall.lock_timeout', undefined, loc));
      expect(receipt).toContain('/oncall status');
      // An absolute no-change claim is false on this already-committed path.
      expect(receipt).not.toMatch(/本次操作未生效|No changes were made|nothing was changed/i);
    }
  }, 60000);
});

describe('isBotMemoryError', () => {
  it('recognizes the real class by its stable name and code', () => {
    expect(isBotMemoryError(new BotMemoryError(409, 'lock_timeout'))).toBe(true);
  });

  it('rejects plain errors and look-alikes without a string code', () => {
    expect(isBotMemoryError(new Error('boom'))).toBe(false);
    expect(isBotMemoryError({ name: 'BotMemoryError' })).toBe(false);
    expect(isBotMemoryError({ name: 'OtherError', code: 'lock_timeout' })).toBe(false);
    expect(isBotMemoryError(null)).toBe(false);
    expect(isBotMemoryError(undefined)).toBe(false);
  });
});
