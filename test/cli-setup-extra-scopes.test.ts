/**
 * `botmux setup add|configure --extra-scopes-file`：记下的路径怎么落盘、怎么沿用、怎么降级。
 *
 * 直接跑 cmdSetupScripted，读写 vitest 临时 HOME 下的真 bots.json；只替换开放平台自动配置、
 * 官方注册、supervisor 启动、旧 pm2 清理和凭证 / owner 校验这些要出网或碰进程的出口。
 *
 * Run: pnpm vitest run test/cli-setup-extra-scopes.test.ts
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  automateOpenPlatformSetup: vi.fn(),
  createFeishuOpenPlatformApp: vi.fn(),
  inspectCachedFeishuOpenPlatformSession: vi.fn(),
  tryRegisterApp: vi.fn(),
  completeRegisteredApp: vi.fn(),
  onReadDefaultScopeManifest: vi.fn(),
  startBotViaSupervisor: vi.fn(),
  validateCredentials: vi.fn(),
  normalizeManagedOwnerEntries: vi.fn(),
  resolveScannerAllowedUser: vi.fn(),
  rmwBotEntry: vi.fn(),
}));
const configStoreActual = vi.hoisted(() => ({ rmwBotEntry: undefined as any }));

vi.mock('../src/setup/open-platform-automation.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/setup/open-platform-automation.js')>();
  return {
    ...actual,
    automateOpenPlatformSetup: mocks.automateOpenPlatformSetup,
    createFeishuOpenPlatformApp: mocks.createFeishuOpenPlatformApp,
    inspectCachedFeishuOpenPlatformSession: mocks.inspectCachedFeishuOpenPlatformSession,
    readStoredCookiesFromSessionFile: () => [],
    readDefaultScopeManifest: () => {
      mocks.onReadDefaultScopeManifest();
      return actual.readDefaultScopeManifest();
    },
  };
});

vi.mock('../src/setup/register-app.js', () => ({
  tryRegisterApp: mocks.tryRegisterApp,
}));

vi.mock('../src/setup/registration-manifest.js', async importOriginal => ({
  ...(await importOriginal<Record<string, unknown>>()),
  completeRegisteredApp: mocks.completeRegisteredApp,
}));

vi.mock('../src/services/config-store.js', async importOriginal => {
  const actual = await importOriginal<Record<string, unknown>>();
  configStoreActual.rmwBotEntry = actual.rmwBotEntry;
  return { ...actual, rmwBotEntry: mocks.rmwBotEntry };
});

vi.mock('../src/core/fleet-runtime.js', async importOriginal => ({
  ...(await importOriginal<Record<string, unknown>>()),
  startBotViaSupervisor: mocks.startBotViaSupervisor,
}));

vi.mock('../src/core/legacy-pm2-reaper.js', async importOriginal => ({
  ...(await importOriginal<Record<string, unknown>>()),
  reapLegacyPm2: () => ({ found: false, unresolved: false }),
}));

vi.mock('../src/setup/verify-permissions.js', async importOriginal => ({
  ...(await importOriginal<Record<string, unknown>>()),
  validateCredentials: mocks.validateCredentials,
}));

vi.mock('../src/setup/owner-identity.js', async importOriginal => ({
  ...(await importOriginal<Record<string, unknown>>()),
  normalizeManagedOwnerEntries: mocks.normalizeManagedOwnerEntries,
  resolveScannerAllowedUser: mocks.resolveScannerAllowedUser,
  detectUnusableOwnerEntries: async () => [],
}));

vi.mock('../src/setup/cli-availability.js', async importOriginal => ({
  ...(await importOriginal<Record<string, unknown>>()),
  checkCliAvailability: () => ({ available: true }),
}));

// Bun 1.5 exposes the test filename in argv[2]; cli.ts would treat it as an
// unknown subcommand, print help and poison the file's exit status. Enter the
// real dispatcher through its harmless --version arm before taking the export.
const cliTestArgv = process.argv;
let cmdSetupScripted: typeof import('../src/cli.js').cmdSetupScripted;
try {
  process.argv = [cliTestArgv[0]!, cliTestArgv[1]!, '--version'];
  ({ cmdSetupScripted } = await import('../src/cli.js'));
} finally {
  process.argv = cliTestArgv;
}
import { mutateBotsJsonAtomic } from '../src/setup/bots-store.js';

const botsFile = join(homedir(), '.botmux', 'bots.json');
const scratch = mkdtempSync(join(tmpdir(), 'botmux-cli-extra-scopes-'));
const extraFile = join(scratch, 'extra.json');
const otherFile = join(scratch, 'other.json');
const emptyFile = join(scratch, 'empty.json');
writeFileSync(extraFile, '{"scopes":{"tenant":["spark:app:read"]}}');
writeFileSync(otherFile, '{"scopes":["spark:app:write"]}');
writeFileSync(emptyFile, '{"scopes":{}}');

function botEntry(appId: string, extra: Record<string, unknown> = {}) {
  return { larkAppId: appId, larkAppSecret: `secret-${appId}`, cliId: 'claude-code', allowedUsers: ['a@b.com'], ...extra };
}

function writeBots(bots: unknown[]): void {
  mkdirSync(join(homedir(), '.botmux'), { recursive: true });
  writeFileSync(botsFile, JSON.stringify(bots, null, 2));
}

function readBots(): any[] {
  return JSON.parse(readFileSync(botsFile, 'utf8'));
}

let logSpy: ReturnType<typeof vi.spyOn>;
let warnSpy: ReturnType<typeof vi.spyOn>;

function lastJson(): any {
  const calls = logSpy.mock.calls.map(args => String(args[0]));
  for (let i = calls.length - 1; i >= 0; i--) {
    if (calls[i].trimStart().startsWith('{')) return JSON.parse(calls[i]);
  }
  throw new Error(`no JSON output: ${calls.join('\n')}`);
}

function manifestPassedToAutomation(): any {
  expect(mocks.automateOpenPlatformSetup).toHaveBeenCalledTimes(1);
  return mocks.automateOpenPlatformSetup.mock.calls[0][0].scopeManifest;
}

beforeEach(() => {
  for (const fn of Object.values(mocks)) fn.mockReset();
  mocks.rmwBotEntry.mockImplementation((...args) => configStoreActual.rmwBotEntry(...args));
  mocks.automateOpenPlatformSetup.mockResolvedValue({
    ok: true,
    sessionSource: 'botmux_cache',
    scopeCount: 3,
    skippedScopeCount: 0,
    redirectConfigured: true,
    versionId: 'v1',
  });
  mocks.startBotViaSupervisor.mockReturnValue({ ok: false, reason: 'fleet_down', message: 'daemon 未在运行' });
  mocks.validateCredentials.mockResolvedValue({ ok: true });
  mocks.normalizeManagedOwnerEntries.mockImplementation(async entries => entries);
  logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
  warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
  delete process.env.BOTMUX_COORDINATION_MODE;
  process.exitCode = 0;
});

describe('setup configure --extra-scopes-file', () => {
  it('显式传入：合并清单交给自动配置，并把绝对路径记到该机器人', async () => {
    writeBots([botEntry('cli_a')]);

    await cmdSetupScripted(['configure', 'cli_a', '--extra-scopes-file', extraFile, '--json']);

    expect(manifestPassedToAutomation().scopes.tenant).toContain('spark:app:read');
    expect(readBots()[0].extraScopesFile).toBe(extraFile);
    const out = lastJson();
    expect(out).toMatchObject({ ok: true, extraScopes: { file: extraFile, merged: true, addedScopeCount: 1 } });
    expect(out.bot.extraScopesFile).toBe(extraFile);
    expect(process.exitCode).toBeUndefined();
  });

  it('不带参重跑沿用已记的路径，且不重写 bots.json', async () => {
    writeBots([botEntry('cli_a', { extraScopesFile: extraFile })]);
    const before = readFileSync(botsFile, 'utf8');

    await cmdSetupScripted(['configure', 'cli_a', '--json']);

    expect(manifestPassedToAutomation().scopes.tenant).toContain('spark:app:read');
    expect(readFileSync(botsFile, 'utf8')).toBe(before);
    expect(lastJson()).toMatchObject({ ok: true, extraScopes: { file: extraFile, merged: true } });
  });

  it('显式传入的新文件覆盖已记的路径', async () => {
    writeBots([botEntry('cli_a', { extraScopesFile: extraFile })]);

    await cmdSetupScripted(['configure', 'cli_a', '--extra-scopes-file', otherFile, '--json']);

    const manifest = manifestPassedToAutomation();
    expect(manifest.scopes.user).toContain('spark:app:write');
    expect(manifest.scopes.tenant).not.toContain('spark:app:read');
    expect(readBots()[0].extraScopesFile).toBe(otherFile);
  });

  it('已记的文件不见了：告警后按内置清单继续，路径保留', async () => {
    const gone = join(scratch, 'gone.json');
    writeBots([botEntry('cli_a', { extraScopesFile: gone })]);

    await cmdSetupScripted(['configure', 'cli_a', '--json']);

    expect(manifestPassedToAutomation()).toBeUndefined();
    const out = lastJson();
    expect(out).toMatchObject({ ok: true, extraScopes: { file: gone, merged: false } });
    expect(out.extraScopes.warning).toMatch(/gone\.json/);
    expect(readBots()[0].extraScopesFile).toBe(gone);
  });

  it('已记的文件不见了时 --switch-account 重跑也不被卡住', async () => {
    writeBots([botEntry('cli_a', { extraScopesFile: join(scratch, 'gone.json') })]);

    await cmdSetupScripted(['configure', 'cli_a', '--switch-account', '--json']);

    expect(mocks.automateOpenPlatformSetup).toHaveBeenCalledTimes(1);
    expect(mocks.automateOpenPlatformSetup.mock.calls[0][0]).toMatchObject({ forceQrLogin: true, scopeManifest: undefined });
  });

  it('显式传入的文件有问题直接失败：不跑自动配置、不动 bots.json', async () => {
    writeBots([botEntry('cli_a', { extraScopesFile: extraFile })]);
    const before = readFileSync(botsFile, 'utf8');

    await cmdSetupScripted(['configure', 'cli_a', '--extra-scopes-file', join(scratch, 'gone.json'), '--json']);

    expect(mocks.automateOpenPlatformSetup).not.toHaveBeenCalled();
    expect(lastJson()).toMatchObject({ ok: false });
    expect(readFileSync(botsFile, 'utf8')).toBe(before);
    expect(process.exitCode).toBe(1);
  });

  it('--extra-scopes-file - 清除已记的路径，本次只申请内置清单', async () => {
    writeBots([botEntry('cli_a', { extraScopesFile: join(scratch, 'gone.json') })]);

    await cmdSetupScripted(['configure', 'cli_a', '--extra-scopes-file', '-', '--json']);

    expect(manifestPassedToAutomation()).toBeUndefined();
    expect(readBots()[0]).not.toHaveProperty('extraScopesFile');
    const out = lastJson();
    expect(out).toMatchObject({ ok: true, extraScopes: { file: null, merged: false, cleared: true } });
    expect(out.bot).not.toHaveProperty('extraScopesFile');
  });

  it('只改这一个机器人的字段：运行期间并发写入 bots.json 的变更不丢', async () => {
    writeBots([botEntry('cli_a')]);
    mocks.onReadDefaultScopeManifest.mockImplementation(() => {
      const current = readBots();
      current[0].displayName = '并发改名';
      writeBots([...current, botEntry('cli_b')]);
    });

    await cmdSetupScripted(['configure', 'cli_a', '--extra-scopes-file', extraFile, '--json']);

    const bots = readBots();
    expect(bots.map(b => b.larkAppId)).toEqual(['cli_a', 'cli_b']);
    expect(bots[0]).toMatchObject({ extraScopesFile: extraFile, displayName: '并发改名' });
  });

  it('primary 协调模式下记不下路径时返回结构化错误，不跑自动配置', async () => {
    writeBots([botEntry('cli_a')]);
    const before = readFileSync(botsFile, 'utf8');
    process.env.BOTMUX_COORDINATION_MODE = 'primary';

    await cmdSetupScripted(['configure', 'cli_a', '--extra-scopes-file', extraFile, '--json']);

    expect(mocks.automateOpenPlatformSetup).not.toHaveBeenCalled();
    const out = lastJson();
    expect(out.ok).toBe(false);
    expect(out.error).toMatch(/记录追加权限清单路径失败/);
    expect(readFileSync(botsFile, 'utf8')).toBe(before);
    expect(process.exitCode).toBe(1);
  });

  it('primary 协调模式下不带参重跑不需要写盘，照常沿用（路径写法未规范化也一样）', async () => {
    for (const saved of [extraFile, `${scratch}/./extra.json`]) {
      writeBots([botEntry('cli_a', { extraScopesFile: saved })]);
      const before = readFileSync(botsFile, 'utf8');
      process.env.BOTMUX_COORDINATION_MODE = 'primary';
      mocks.automateOpenPlatformSetup.mockClear();

      await cmdSetupScripted(['configure', 'cli_a', '--json']);

      expect(manifestPassedToAutomation().scopes.tenant).toContain('spark:app:read');
      expect(lastJson()).toMatchObject({ ok: true, extraScopes: { file: extraFile, merged: true } });
      expect(readFileSync(botsFile, 'utf8')).toBe(before);
    }
  });

  it('Lark 机器人显式传清单直接失败，不记路径、不跑自动配置；- 清除照常可用', async () => {
    writeBots([botEntry('cli_a', { brand: 'lark', extraScopesFile: extraFile })]);
    const before = readFileSync(botsFile, 'utf8');

    await cmdSetupScripted(['configure', 'cli_a', '--extra-scopes-file', otherFile, '--json']);

    expect(mocks.automateOpenPlatformSetup).not.toHaveBeenCalled();
    expect(lastJson()).toMatchObject({ ok: false });
    expect(lastJson().error).toMatch(/Lark/);
    expect(readFileSync(botsFile, 'utf8')).toBe(before);

    await cmdSetupScripted(['configure', 'cli_a', '--extra-scopes-file', '-', '--json']);
    expect(readBots()[0]).not.toHaveProperty('extraScopesFile');
  });

  it('清单未贡献内置清单之外的权限时给告警（JSON 与人类可读输出）', async () => {
    writeBots([botEntry('cli_a')]);
    await cmdSetupScripted(['configure', 'cli_a', '--extra-scopes-file', emptyFile, '--json']);
    expect(lastJson().extraScopes).toMatchObject({ merged: true, addedScopeCount: 0 });
    expect(lastJson().extraScopes.warning).toMatch(/未贡献内置清单之外的权限/);

    mocks.automateOpenPlatformSetup.mockClear();
    await cmdSetupScripted(['configure', 'cli_a']);
    expect(warnSpy.mock.calls.map(args => String(args[0])).join('\n')).toMatch(/未贡献内置清单之外的权限/);
  });

  it('自动配置未完成时 partial JSON 也带 extraScopes', async () => {
    writeBots([botEntry('cli_a')]);
    mocks.automateOpenPlatformSetup.mockResolvedValue({ ok: false, reason: 'network', message: 'console 不可达' });

    await cmdSetupScripted(['configure', 'cli_a', '--extra-scopes-file', extraFile, '--json']);

    expect(lastJson()).toMatchObject({ ok: false, partial: true, extraScopes: { file: extraFile, merged: true } });
    expect(readBots()[0].extraScopesFile).toBe(extraFile);
  });
});

describe('setup add across concurrent fleet changes', () => {
  beforeEach(() => {
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('network disabled for concurrent setup fixtures'));
  });
  function addWithCredentials(appId: string, options: string[] = []) {
    return cmdSetupScripted(['add', '--app-id', appId, '--app-secret', 'secret-new', '--allowed-users', 'a@b.com',
      '--working-dir', scratch, '--json', ...options]);
  }

  function registerWebApp() {
    mocks.inspectCachedFeishuOpenPlatformSession.mockResolvedValue({
      ok: true, identity: { userId: 'u_1', tenantId: 't_1' },
    });
    mocks.createFeishuOpenPlatformApp.mockResolvedValue({
      ok: true, appId: 'cli_created', appSecret: 'secret-created', brand: 'feishu',
    });
  }

  it('can register the newly created application after an unrelated concurrent fleet edit', async () => {
    writeBots([botEntry('cli_a')]);
    registerWebApp();
    mocks.validateCredentials.mockImplementationOnce(async () => {
      mutateBotsJsonAtomic(botsFile, current => ({
        bots: [...current.map(bot => ({ ...bot, model: 'concurrent-model' })), botEntry('cli_b')], result: undefined,
      }));
      return { ok: true };
    });
    await cmdSetupScripted(['add', '--create-app', '--allowed-users', 'a@b.com', '--working-dir', scratch, '--json']);
    expect(mocks.createFeishuOpenPlatformApp).toHaveBeenCalledTimes(1);
    expect(lastJson()).toMatchObject({ ok: true, appId: 'cli_created', appName: 'botmux-1', bot: { processName: 'botmux-2' } });
    expect(mocks.automateOpenPlatformSetup.mock.calls[0][0].appId).toBe('cli_created');
    expect(readBots().map(bot => bot.larkAppId)).toEqual(['cli_a', 'cli_b', 'cli_created']);
    expect(readBots()[0].model).toBe('concurrent-model');
  });

  it('keeps both independent additions whose credential checks overlapped', async () => {
    writeBots([]);
    // Enter the second command after the first has read its snapshot and
    // reached credential validation, before allowing its commit to proceed.
    mocks.validateCredentials.mockImplementationOnce(async () => {
      await addWithCredentials('cli_second');
      return { ok: true };
    });
    await addWithCredentials('cli_first');
    expect(mocks.validateCredentials).toHaveBeenCalledTimes(2);
    expect(globalThis.fetch).not.toHaveBeenCalled();
    const rows = readBots();
    expect(rows.map(bot => bot.larkAppId).sort()).toEqual(['cli_first', 'cli_second']);
    const receipts = logSpy.mock.calls.map(args => String(args[0])).filter(line => line.startsWith('{')).map(line => JSON.parse(line));
    expect(receipts).toHaveLength(2);
    for (const receipt of receipts) {
      expect(receipt).toMatchObject({ ok: true, bot: { processName: `botmux-${rows.findIndex(row => row.larkAppId === receipt.appId)}` } });
    }
    expect(mocks.createFeishuOpenPlatformApp).not.toHaveBeenCalled();
  });

  it.each(['app ID', 'process name'])('retains the winning concurrent %s and returns a recoverable refusal', async collision => {
    writeBots([botEntry('cli_a')]);
    registerWebApp();
    const winner = botEntry(collision === 'app ID' ? 'cli_created' : 'cli_winner', { name: 'shared-process', model: 'winner' });
    mocks.validateCredentials.mockImplementationOnce(async () => {
      mutateBotsJsonAtomic(botsFile, current => ({ bots: [...current, winner], result: undefined }));
      return { ok: true };
    });
    await cmdSetupScripted(['add', '--create-app', '--name', 'shared-process', '--allowed-users', 'a@b.com', '--working-dir', scratch, '--json']);
    expect(lastJson()).toMatchObject({ ok: false, partial: true, appId: 'cli_created' });
    expect(lastJson().error).toContain(collision === 'app ID' ? 'AppID cli_created' : '进程名');
    expect(lastJson().continueCommand).toContain('--app-id cli_created');
    expect(readBots()).toEqual([botEntry('cli_a'), winner]);
    expect(mocks.createFeishuOpenPlatformApp).toHaveBeenCalledTimes(1);
    expect(mocks.automateOpenPlatformSetup).not.toHaveBeenCalled();
  });

  it.each(['malformed', 'invalid entry', 'removed'])('does not replace a %s registry and can continue with the already-created credentials', async state => {
    writeBots([botEntry('cli_a')]);
    registerWebApp();
    mocks.validateCredentials.mockImplementationOnce(async () => {
      if (state === 'malformed') writeFileSync(botsFile, '{"incomplete"');
      else if (state === 'invalid entry') writeFileSync(botsFile, '[{"note":"incomplete entry"}]');
      else rmSync(botsFile);
      return { ok: true };
    });
    await cmdSetupScripted(['add', '--create-app', '--allowed-users', 'a@b.com', '--working-dir', scratch, '--json']);
    expect(lastJson()).toMatchObject({ ok: false, partial: true, appId: 'cli_created' });
    expect(lastJson().continueCommand).toContain('--app-id cli_created');
    if (state === 'malformed') expect(readFileSync(botsFile, 'utf8')).toBe('{"incomplete"');
    else if (state === 'invalid entry') expect(readFileSync(botsFile, 'utf8')).toBe('[{"note":"incomplete entry"}]');
    else expect(existsSync(botsFile)).toBe(false);
    writeBots([botEntry('cli_a')]);
    await addWithCredentials('cli_created');
    expect(lastJson()).toMatchObject({ ok: true, appId: 'cli_created' });
    expect(readBots().map(bot => bot.larkAppId)).toEqual(['cli_a', 'cli_created']);
    expect(mocks.createFeishuOpenPlatformApp).toHaveBeenCalledTimes(1);
  });

  it.each(['clone', 'source owner'])('preserves the snapshot check for an addition based on the %s', async source => {
    const original = botEntry('cli_source');
    writeBots([original]);
    registerWebApp();
    const owner = await vi.importActual<typeof import('../src/setup/owner-identity.js')>('../src/setup/owner-identity.js');
    mocks.normalizeManagedOwnerEntries.mockImplementation(owner.normalizeManagedOwnerEntries);
    mocks.resolveScannerAllowedUser.mockResolvedValue('on_stable');
    vi.stubEnv('BOTMUX_LARK_APP_ID', 'cli_source');
    vi.stubEnv('BOTMUX_OWNER_OPEN_ID', 'ou_owner');
    try {
      mocks.validateCredentials.mockImplementationOnce(async () => {
        mutateBotsJsonAtomic(botsFile, current => ({ bots: current.map(bot => ({ ...bot, model: 'updated-source' })), result: undefined }));
        return { ok: true };
      });
      const allowed = source === 'source owner' ? 'ou_owner' : 'a@b.com';
      await cmdSetupScripted(['add', '--create-app', '--allowed-users', allowed, '--working-dir', scratch, '--json'],
        source === 'clone' ? original : undefined);
      expect(mocks.resolveScannerAllowedUser).toHaveBeenCalledTimes(source === 'source owner' ? 1 : 0);
      expect(lastJson()).toMatchObject({ ok: false, partial: true, appId: 'cli_created' });
      expect(readBots()).toEqual([{ ...original, model: 'updated-source' }]);
    } finally { vi.unstubAllEnvs(); }
  });

  it('CLI 克隆托管源时，直连目标不继承源托管绑定且源配置不变', async () => {
    const original = botEntry('cli_hosted_source', {
      model: 'source-model',
      larkTransport: {
        mode: 'hosted',
        platformUrl: 'https://source-platform.example.com',
        hostedBotId: 'hb_source',
        credentialRef: '/source/hosted-credential.json',
      },
    });
    writeBots([original]);
    registerWebApp();

    await cmdSetupScripted(
      ['add', '--create-app', '--allowed-users', 'a@b.com', '--working-dir', scratch, '--json'],
      original,
    );

    expect(lastJson()).toMatchObject({ ok: true, appId: 'cli_created' });
    const bots = readBots();
    expect(bots).toHaveLength(2);
    expect(bots[0]).toEqual(original);
    expect(bots[1]).toMatchObject({
      larkAppId: 'cli_created',
      larkAppSecret: 'secret-created',
      model: 'source-model',
    });
    expect(bots[1]).not.toHaveProperty('larkTransport');
    expect(mocks.validateCredentials).toHaveBeenCalledWith(
      'cli_created',
      'secret-created',
      'feishu',
      expect.objectContaining({ larkTransport: undefined }),
    );
  });

  it('leaves a pending legacy migration to the operator when another registry has been created', async () => {
    writeBots([]);
    rmSync(botsFile);
    const legacyPath = join(homedir(), '.botmux', '.env');
    const prior = existsSync(legacyPath) ? readFileSync(legacyPath) : null;
    const legacy = 'LARK_APP_ID=cli_legacy\nLARK_APP_SECRET=test-legacy\n';
    writeFileSync(legacyPath, legacy);
    try {
      mocks.validateCredentials.mockImplementationOnce(async () => {
        mutateBotsJsonAtomic(botsFile, current => ({ bots: [...current, botEntry('cli_other')], result: undefined }));
        return { ok: true };
      });
      await addWithCredentials('cli_new');
      expect(lastJson().ok).toBe(false);
      expect(readBots()).toEqual([botEntry('cli_other')]);
      expect(readFileSync(legacyPath, 'utf8')).toBe(legacy);
    } finally {
      if (prior) writeFileSync(legacyPath, prior);
      else rmSync(legacyPath, { force: true });
    }
  });

});

describe('setup add --extra-scopes-file', () => {
  it('新机器人写入时带上路径，合并清单交给自动配置', async () => {
    writeBots([botEntry('cli_a')]);

    await cmdSetupScripted([
      'add', '--app-id', 'cli_new', '--app-secret', 'secret-new', '--allowed-users', 'a@b.com',
      '--working-dir', scratch, '--open-platform-auto', '--extra-scopes-file', extraFile, '--json',
    ]);

    expect(manifestPassedToAutomation().scopes.tenant).toContain('spark:app:read');
    const bots = readBots();
    expect(bots.map(b => b.larkAppId)).toEqual(['cli_a', 'cli_new']);
    expect(bots[1].extraScopesFile).toBe(extraFile);
    expect(lastJson()).toMatchObject({ ok: true, action: 'add', extraScopes: { file: extraFile, merged: true } });
  });

  it.each([false, true])('Lark 走官方注册时按实际申请的 addons 决定是否回读（跳过自动配置：%s）', async skipAuto => {
    writeBots([botEntry('cli_a')]);
    mocks.tryRegisterApp.mockResolvedValue({
      ok: true, appId: 'cli_registered', appSecret: crypto.randomUUID(), brand: 'feishu',
    });
    mocks.completeRegisteredApp.mockResolvedValue({
      ok: true, scopeCount: 42, skippedScopeCount: 0, redirectConfigured: true, publishSkipped: true,
    });

    await cmdSetupScripted([
      'add', '--create-app', '--allowed-users', 'a@b.com', '--working-dir', scratch,
      '--brand', 'lark', '--json', ...(skipAuto ? ['--no-open-platform-auto'] : []),
    ]);

    expect(mocks.createFeishuOpenPlatformApp).not.toHaveBeenCalled();
    expect(readBots()[1]).toMatchObject({ larkAppId: 'cli_registered' });
    expect(mocks.automateOpenPlatformSetup).not.toHaveBeenCalled();
    const registration = mocks.tryRegisterApp.mock.calls[0][0];
    if (skipAuto) {
      expect(registration.addons).toBeUndefined();
      expect(mocks.completeRegisteredApp).not.toHaveBeenCalled();
      expect(lastJson().openPlatform.status).toBe('skipped');
    } else {
      expect(registration.addons.scopes.tenant).toContain('im:message');
      expect(mocks.completeRegisteredApp).toHaveBeenCalledWith(
        expect.objectContaining({ appId: 'cli_registered' }), registration.addons,
        expect.any(Function), expect.objectContaining({ disableQrLogin: true, autoAvoidApproval: true }),
      );
      expect(lastJson().openPlatform).toMatchObject({ status: 'ready', scopeCount: 42 });
    }
  });

  it('Lark 跳过自动配置时拒绝 --app-name，不建应用', async () => {
    writeBots([botEntry('cli_a')]);
    await cmdSetupScripted([
      'add', '--create-app', '--brand', 'lark', '--app-name', 'my-bot', '--no-open-platform-auto',
      '--allowed-users', 'a@b.com', '--working-dir', scratch, '--json',
    ]);
    expect(mocks.tryRegisterApp).not.toHaveBeenCalled();
    expect(lastJson()).toMatchObject({ ok: false });
    expect(readBots()).toHaveLength(1);
  });

  it('应用已创建、配置未写入时的 partial JSON 也带 extraScopes，续跑命令带上清单路径', async () => {
    writeBots([botEntry('cli_a')]);
    const before = readFileSync(botsFile, 'utf8');
    mocks.inspectCachedFeishuOpenPlatformSession.mockResolvedValue({
      ok: true,
      identity: { userId: 'u_1', userName: 'Alice', tenantId: 't_1', tenantName: 'Example' },
    });
    mocks.createFeishuOpenPlatformApp.mockResolvedValue({ ok: true, appId: 'cli_created', appSecret: 'secret-created', brand: 'feishu' });
    mocks.validateCredentials.mockResolvedValue({ ok: false, error: 'invalid_secret', message: '凭证无效' });

    await cmdSetupScripted([
      'add', '--create-app', '--allowed-users', 'a@b.com', '--working-dir', scratch,
      '--extra-scopes-file', extraFile, '--json',
    ]);

    // 飞书默认沿用网页登录态创建：有效登录态下免扫码，不走确认链接。
    expect(mocks.tryRegisterApp).not.toHaveBeenCalled();
    expect(mocks.createFeishuOpenPlatformApp).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      disableQrLogin: true,
      expectedIdentity: { userId: 'u_1', tenantId: 't_1' },
    }));
    const out = lastJson();
    expect(out).toMatchObject({ ok: false, partial: true, appId: 'cli_created', extraScopes: { file: extraFile, merged: true } });
    expect(out.continueCommand).toContain(`--extra-scopes-file ${extraFile}`);
    expect(mocks.automateOpenPlatformSetup).not.toHaveBeenCalled();
    expect(readFileSync(botsFile, 'utf8')).toBe(before);
  });

  it('setup add --create-app 合并 1.0.0 与 1.0.1 暂缓权限、透传 excludeScopes 并落盘到 bots.json', async () => {
    writeBots([botEntry('cli_a')]);
    mocks.inspectCachedFeishuOpenPlatformSession.mockResolvedValue({
      ok: true,
      identity: { userId: 'u_1', userName: 'Alice', tenantId: 't_1', tenantName: 'Example' },
    });
    mocks.createFeishuOpenPlatformApp.mockResolvedValue({
      ok: true,
      appId: 'cli_compat_cli',
      appSecret: 'secret-compat',
      brand: 'feishu',
      approvalDeferredScopes: [
        { bucket: 'user', name: 'offline_access', isolation: 'exact', group: 'offline_access' },
      ],
      approvalDisabledRefreshToken: true,
      approvalCompatibility: {
        triggered: true,
        resolvedAutoApproved: true,
        deferredScopes: [{ bucket: 'user', name: 'offline_access', isolation: 'exact', group: 'offline_access' }],
        disabledRefreshToken: true,
        initialHumanApprovers: ['王审核'],
        remainingHumanApprovers: [],
        probeCount: 3,
        stopReason: 'resolved_exact',
      },
    });
    mocks.automateOpenPlatformSetup.mockResolvedValue({
      ok: true,
      sessionSource: 'botmux_cache',
      scopeCount: 10,
      skippedScopeCount: 0,
      privilegeRangeCount: 0,
      subscribedEventCount: 5,
      missingVcEvents: [],
      eventModeReady: true,
      redirectConfigured: true,
      versionId: 'v-101',
      approvalAutoPassed: true,
      approvalDeferredScopes: [
        { bucket: 'tenant', name: 'im:message.group_msg', isolation: 'exact', group: 'core_im' },
      ],
    });

    await cmdSetupScripted([
      'add', '--create-app', '--allowed-users', 'a@b.com', '--working-dir', scratch, '--json',
    ]);

    expect(mocks.automateOpenPlatformSetup).toHaveBeenCalledWith(expect.objectContaining({
      appId: 'cli_compat_cli',
      excludeScopes: { user: ['offline_access'] },
      autoAvoidApproval: true,
    }));
    const out = lastJson();
    expect(out.ok).toBe(true);
    expect(out.openPlatform).toMatchObject({
      status: 'ready_with_warnings',
      approvalDisabledRefreshToken: true,
      approvalDeferredScopes: expect.arrayContaining([
        expect.objectContaining({ bucket: 'user', name: 'offline_access' }),
        expect.objectContaining({ bucket: 'tenant', name: 'im:message.group_msg' }),
      ]),
    });
    expect(out.bot.approvalDeferredScopes).toEqual({
      tenant: ['im:message.group_msg'],
      user: ['offline_access'],
    });
    const saved = readBots().find(b => b.larkAppId === 'cli_compat_cli');
    expect(saved?.approvalDeferredScopes).toEqual({
      tenant: ['im:message.group_msg'],
      user: ['offline_access'],
    });
  });

  it('setup configure 干净通过时清除 bots.json 中旧的 approvalDeferredScopes，失败时保留原值', async () => {
    writeBots([
      botEntry('cli_cfg_clear', {
        approvalDeferredScopes: { tenant: ['im:message.group_msg'], user: ['offline_access'] },
      }),
    ]);

    // 1) 失败时绝不抹掉已记录的 approvalDeferredScopes
    mocks.automateOpenPlatformSetup.mockResolvedValueOnce({
      ok: false,
      reason: 'app_under_review',
      message: '审核中',
    });
    await cmdSetupScripted(['configure', 'cli_cfg_clear', '--json']);
    expect(readBots()[0]?.approvalDeferredScopes).toEqual({
      tenant: ['im:message.group_msg'],
      user: ['offline_access'],
    });

    // 2) 非干净通过（approval_nodes/get 不可用 / versionWarning / 进人工审批）绝不误清历史暂缓集
    for (const nonClean of [
      { approvalAutoPassed: undefined },
      { approvalAutoPassed: false },
      { approvalAutoPassed: true, versionWarning: '仍停留在草稿态' },
    ]) {
      mocks.automateOpenPlatformSetup.mockResolvedValueOnce({
        ok: true,
        sessionSource: 'botmux_cache',
        scopeCount: 12,
        skippedScopeCount: 0,
        privilegeRangeCount: 0,
        subscribedEventCount: 5,
        missingVcEvents: [],
        eventModeReady: true,
        redirectConfigured: true,
        versionId: 'v-nonclean',
        ...nonClean,
      });
      await cmdSetupScripted(['configure', 'cli_cfg_clear', '--json']);
      expect(readBots()[0]?.approvalDeferredScopes).toEqual({
        tenant: ['im:message.group_msg'],
        user: ['offline_access'],
      });
      expect(lastJson().bot.approvalDeferredScopes).toEqual({
        tenant: ['im:message.group_msg'],
        user: ['offline_access'],
      });
    }

    // 3) 后续干净重配（0 暂缓权限、无 scopeWarning/versionWarning 且已确认自动通过）时自动清除旧的 approvalDeferredScopes
    mocks.automateOpenPlatformSetup.mockResolvedValueOnce({
      ok: true,
      sessionSource: 'botmux_cache',
      scopeCount: 12,
      skippedScopeCount: 0,
      privilegeRangeCount: 0,
      subscribedEventCount: 5,
      missingVcEvents: [],
      eventModeReady: true,
      redirectConfigured: true,
      versionId: 'v-102',
      approvalAutoPassed: true,
    });
    await cmdSetupScripted(['configure', 'cli_cfg_clear', '--json']);
    const out = lastJson();
    expect(out.ok).toBe(true);
    expect(out.bot.approvalDeferredScopes).toBeUndefined();
    expect(readBots()[0]?.approvalDeferredScopes).toBeUndefined();
  });

  it('commit 失败结果中的新暂缓权限仍与历史记录并集落盘', async () => {
    writeBots([botEntry('cli_commit_unknown', {
      approvalDeferredScopes: { user: ['offline_access'] },
    })]);
    mocks.automateOpenPlatformSetup.mockResolvedValue({
      ok: false,
      reason: 'api_error',
      message: 'commit response lost',
      approvalAutoPassed: true,
      approvalDeferredScopes: [{ bucket: 'tenant', name: 'im:message.group_msg', isolation: 'exact', group: 'core_im' }],
      approvalCompatibility: {
        triggered: true,
        resolvedAutoApproved: true,
        deferredScopes: [{ bucket: 'tenant', name: 'im:message.group_msg', isolation: 'exact', group: 'core_im' }],
        disabledRefreshToken: false,
        initialHumanApprovers: ['审批人'],
        remainingHumanApprovers: [],
        probeCount: 2,
        stopReason: 'resolved_exact',
      },
    });

    await cmdSetupScripted(['configure', 'cli_commit_unknown', '--json']);

    expect(readBots()[0].approvalDeferredScopes).toEqual({
      tenant: ['im:message.group_msg'],
      user: ['offline_access'],
    });
    expect(lastJson()).toMatchObject({ ok: false, partial: true });
  });

  it('configure --json 将暂缓记录落盘失败返回为结构化 partial failure', async () => {
    writeBots([botEntry('cli_json_persist_failure')]);
    mocks.automateOpenPlatformSetup.mockResolvedValue({
      ok: true,
      sessionSource: 'botmux_cache',
      scopeCount: 0,
      skippedScopeCount: 0,
      privilegeRangeCount: 0,
      subscribedEventCount: 5,
      missingVcEvents: [],
      eventModeReady: true,
      redirectConfigured: true,
      versionId: 'v-deferred',
      approvalAutoPassed: true,
      approvalDeferredScopes: [{ bucket: 'tenant', name: 'im:message.group_msg', isolation: 'exact', group: 'core_im' }],
    });
    mocks.rmwBotEntry.mockResolvedValue({ ok: false, reason: 'forced_disk_full' });

    await cmdSetupScripted(['configure', 'cli_json_persist_failure', '--json']);

    const out = lastJson();
    expect(out).toMatchObject({
      ok: false,
      partial: true,
      action: 'configure',
      next: 'botmux setup configure cli_json_persist_failure',
    });
    expect(out.openPlatform.approvalDeferredPersistWarning).toContain('forced_disk_full');
    expect(mocks.startBotViaSupervisor).not.toHaveBeenCalled();
  });

  it('add --json 将暂缓记录落盘失败返回为结构化 partial failure 且不重复创建应用', async () => {
    writeBots([]);
    mocks.validateCredentials.mockImplementationOnce(async () => {
      mutateBotsJsonAtomic(botsFile, current => ({ bots: [...current, botEntry('cli_other')], result: undefined }));
      return { ok: true };
    });
    mocks.automateOpenPlatformSetup.mockResolvedValue({
      ok: true,
      sessionSource: 'botmux_cache',
      scopeCount: 0,
      skippedScopeCount: 0,
      privilegeRangeCount: 0,
      subscribedEventCount: 5,
      missingVcEvents: [],
      eventModeReady: true,
      redirectConfigured: true,
      versionId: 'v-deferred',
      approvalAutoPassed: true,
      approvalDeferredScopes: [{ bucket: 'tenant', name: 'im:message.group_msg', isolation: 'exact', group: 'core_im' }],
    });
    mocks.rmwBotEntry.mockResolvedValue({ ok: false, reason: 'forced_disk_full' });

    await cmdSetupScripted([
      'add', '--app-id', 'cli_add_persist_failure', '--app-secret', 'secret',
      '--allowed-users', 'a@b.com', '--working-dir', scratch, '--open-platform-auto', '--json',
    ]);

    const out = lastJson();
    expect(out).toMatchObject({
      ok: false,
      partial: true,
      action: 'add',
      appId: 'cli_add_persist_failure',
      bot: { processName: 'botmux-1' },
      next: 'botmux setup configure cli_add_persist_failure',
    });
    expect(out.openPlatform.approvalDeferredPersistWarning).toContain('forced_disk_full');
    expect(mocks.startBotViaSupervisor).not.toHaveBeenCalled();
    expect(mocks.createFeishuOpenPlatformApp).not.toHaveBeenCalled();
  });

  it('1.0.0 commit 失败的 partial JSON 保留续跑所需审批诊断与恢复链接', async () => {
    writeBots([]);
    mocks.inspectCachedFeishuOpenPlatformSession.mockResolvedValue({
      ok: true,
      identity: { userId: 'u_create_fail', userName: 'Create Owner', tenantId: 't_create', tenantName: 'Create Corp' },
    });
    mocks.createFeishuOpenPlatformApp.mockResolvedValue({
      ok: false,
      reason: 'api_error',
      message: 'commit response lost',
      appId: 'cli_create_failure',
      approvalDeferredScopes: [{ bucket: 'user', name: 'offline_access', isolation: 'exact', group: 'offline_access' }],
      approvalDisabledRefreshToken: true,
      approvalCompatibility: {
        triggered: true,
        resolvedAutoApproved: true,
        deferredScopes: [{ bucket: 'user', name: 'offline_access', isolation: 'exact', group: 'offline_access' }],
        disabledRefreshToken: true,
        initialHumanApprovers: ['审批人'],
        remainingHumanApprovers: [],
        probeCount: 2,
        stopReason: 'resolved_exact',
      },
    });

    await cmdSetupScripted([
      'add', '--create-app', '--allowed-users', 'a@b.com', '--working-dir', scratch, '--json',
    ]);

    const out = lastJson();
    expect(out).toMatchObject({
      ok: false,
      partial: true,
      appId: 'cli_create_failure',
      approvalDisabledRefreshToken: true,
      approvalInitialApprovers: ['审批人'],
      approvalConsoleUrl: 'https://open.feishu.cn/app/cli_create_failure/auth',
    });
    expect(out.approvalDeferredScopes).toEqual([
      expect.objectContaining({ bucket: 'user', name: 'offline_access' }),
    ]);
  });

  it('clone 源显式关闭避审时，创建 1.0.0 前就透传 autoAvoidApproval=false', async () => {
    writeBots([botEntry('cli_clone_optout', { autoAvoidApproval: false })]);
    mocks.inspectCachedFeishuOpenPlatformSession.mockResolvedValue({
      ok: true,
      identity: { userId: 'u_clone', userName: 'Clone Owner', tenantId: 't_clone', tenantName: 'Clone Corp' },
    });
    mocks.createFeishuOpenPlatformApp.mockResolvedValue({
      ok: true, appId: 'cli_clone_target', appSecret: 'secret-clone', brand: 'feishu',
    });

    await cmdSetupScripted([
      'add', '--create-app', '--allowed-users', 'a@b.com', '--working-dir', scratch, '--json',
    ], readBots()[0]);

    expect(mocks.createFeishuOpenPlatformApp).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      autoAvoidApproval: false,
    }));
  });

  it('setup configure 尊重 bots.json 中 autoAvoidApproval: false 开关', async () => {
    writeBots([botEntry('cli_cfg_optout', { autoAvoidApproval: false })]);
    await cmdSetupScripted(['configure', 'cli_cfg_optout', '--json']);
    expect(mocks.automateOpenPlatformSetup).toHaveBeenCalledWith(expect.objectContaining({
      appId: 'cli_cfg_optout',
      autoAvoidApproval: false,
    }));
  });
});

describe('setup configure 手动步骤写出的权限 JSON', () => {
  // 两个品牌的清单内容不同，必须各写各的文件；飞书沿用历史路径。
  const scopeFile = (brand: 'feishu' | 'lark'): string =>
    join(homedir(), '.botmux', brand === 'lark' ? 'lark-scopes.lark.json' : 'lark-scopes.json');
  const readScopes = (brand: 'feishu' | 'lark'): { tenant: string[]; user: string[] } =>
    JSON.parse(readFileSync(scopeFile(brand), 'utf8')).scopes;

  it('Lark 机器人：去掉 Lark 批量导入不接受的权限项，其余照常', async () => {
    writeBots([botEntry('cli_a', { brand: 'lark' })]);
    mocks.automateOpenPlatformSetup.mockResolvedValue({ ok: false, reason: 'unsupported_brand', message: 'lark' });

    await cmdSetupScripted(['configure', 'cli_a']);

    const scopes = readScopes('lark');
    expect(scopes.tenant).not.toContain('vc:meeting.bot.realtime:write');
    expect(scopes.user).not.toContain('im:message.urgent.status:write');
    expect(scopes.tenant).toContain('im:message:send_as_bot');
    expect(scopes.tenant).toHaveLength(210);
    expect(scopes.user).toHaveLength(173);
  });

  it('飞书机器人：清单保持完整并写历史路径', async () => {
    writeBots([botEntry('cli_a')]);
    mocks.automateOpenPlatformSetup.mockResolvedValue({ ok: false, reason: 'event_verification_failed', message: 'feishu' });

    await cmdSetupScripted(['configure', 'cli_a']);

    const scopes = readScopes('feishu');
    expect(scopes.tenant).toContain('vc:meeting.bot.realtime:write');
    expect(scopes.user).toContain('im:message.urgent.status:write');
    expect(scopes.tenant).toHaveLength(225);
    expect(scopes.user).toHaveLength(183);
  });

  it('混合品牌顺序 setup（Lark → 飞书 → Lark）：两个品牌文件互不覆盖', async () => {
    writeBots([botEntry('cli_lark', { brand: 'lark' }), botEntry('cli_feishu')]);
    mocks.automateOpenPlatformSetup.mockResolvedValue({ ok: false, reason: 'automation_unavailable', message: 'seq' });

    await cmdSetupScripted(['configure', 'cli_lark']);
    expect(readScopes('lark').tenant).toHaveLength(210);
    expect(readScopes('lark').user).toHaveLength(173);

    await cmdSetupScripted(['configure', 'cli_feishu']);
    expect(readScopes('feishu').tenant).toHaveLength(225);
    expect(readScopes('feishu').user).toHaveLength(183);
    // Lark 文件不能被随后的飞书 setup 覆盖回全量清单。
    expect(readScopes('lark').tenant).toHaveLength(210);
    expect(readScopes('lark').user).toHaveLength(173);
    expect(readScopes('lark').tenant).not.toContain('vc:meeting.bot.realtime:write');

    await cmdSetupScripted(['configure', 'cli_lark']);
    expect(readScopes('lark').tenant).toHaveLength(210);
    expect(readScopes('lark').user).toHaveLength(173);
    expect(readScopes('feishu').tenant).toHaveLength(225);
    expect(readScopes('feishu').user).toHaveLength(183);
    expect(readScopes('feishu').tenant).toContain('vc:meeting.bot.realtime:write');
  });

  it('混合品牌顺序 setup（飞书 → Lark → 飞书）：反向顺序同样隔离', async () => {
    writeBots([botEntry('cli_feishu'), botEntry('cli_lark', { brand: 'lark' })]);
    mocks.automateOpenPlatformSetup.mockResolvedValue({ ok: false, reason: 'automation_unavailable', message: 'seq-rev' });

    await cmdSetupScripted(['configure', 'cli_feishu']);
    expect(readScopes('feishu').tenant).toHaveLength(225);

    await cmdSetupScripted(['configure', 'cli_lark']);
    expect(readScopes('lark').tenant).toHaveLength(210);
    expect(readScopes('lark').user).toHaveLength(173);
    // 飞书历史路径不能被随后的 Lark setup 覆盖成过滤版。
    expect(readScopes('feishu').tenant).toHaveLength(225);
    expect(readScopes('feishu').user).toHaveLength(183);
    expect(readScopes('feishu').tenant).toContain('vc:meeting.bot.realtime:write');

    await cmdSetupScripted(['configure', 'cli_feishu']);
    expect(readScopes('feishu').tenant).toHaveLength(225);
    expect(readScopes('lark').tenant).toHaveLength(210);
    expect(readScopes('lark').tenant).not.toContain('im:message.urgent.status:write');
  });
});
