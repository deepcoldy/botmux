/**
 * Local bot creation persists without a Feishu app, round-trips through the
 * registry, and is skipped by the fleet credential preflight. A normal Feishu
 * config is still rejected when its secret is missing and still validated when
 * present. No real Feishu call is made.
 *
 * Run: bunx vitest run test/local-bot-create.test.ts test/dashboard-bot-onboarding-local.test.ts
 */
import { execFile } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { getBotClient, parseBotConfigsFromText, registerBot } from '../src/bot-registry.js';
import { LarkTransportDisabledError } from '../src/bot-registry.js';
import { findInvalidFleetCredentials, isLocalBotId } from '../src/setup/local-bot.js';
import { resolveCliSelection } from '../src/setup/cli-selection.js';
import { tsRunnerPrefix } from './helpers/ts-runner.js';

const execFileAsync = promisify(execFile);
const homes: string[] = [];

async function runCli(home: string, args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  const { command, prefixArgs } = tsRunnerPrefix();
  try {
    const { stdout, stderr } = await execFileAsync(command, [...prefixArgs, 'src/cli.ts', ...args], {
      cwd: process.cwd(),
      env: { ...process.env, HOME: home, USERPROFILE: home },
      timeout: 60_000,
    });
    return { code: 0, stdout, stderr };
  } catch (error: any) {
    if (typeof error?.code !== 'number') throw error;
    return {
      code: error.code,
      stdout: String(error.stdout ?? ''),
      stderr: String(error.stderr ?? ''),
    };
  }
}

afterEach(() => {
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

describe('fleet credential preflight', () => {
  it('skips a local bot and still checks a Feishu bot', async () => {
    const calls: string[] = [];
    const invalid = await findInvalidFleetCredentials([
      { larkAppId: 'local_lab', apiOnly: true, localIdentity: true },
      { larkAppId: 'cli_keyless', larkAppSecret: 'stale-secret', clientAssertion: { command: 'printf', args: ['assertion-token'] } },
      { larkAppId: 'cli_missing' },
      { larkAppId: 'cli_ok', larkAppSecret: 'secret-ok' },
      { larkAppId: 'cli_bad', larkAppSecret: 'secret-bad' },
    ], {
      validate: async (appId) => {
        calls.push(appId);
        if (appId === 'cli_bad') return { ok: false, error: 'invalid_credentials', message: 'rejected' };
        return { ok: true };
      },
      brandOf: () => 'feishu',
    });
    expect(calls).toEqual(['cli_ok', 'cli_bad']);
    expect(invalid).toEqual([
      { appId: 'cli_missing', reason: 'larkAppId/larkAppSecret 缺失' },
      { appId: 'cli_bad', reason: 'rejected' },
    ]);
  });

  it('warns instead of blocking when Feishu validation is inconclusive', async () => {
    const warnings: string[] = [];
    const invalid = await findInvalidFleetCredentials([
      { larkAppId: 'cli_net', larkAppSecret: 'secret' },
    ], {
      validate: async () => ({ ok: false, error: 'network', message: 'timeout' }),
      brandOf: () => 'feishu',
      warn: line => warnings.push(line),
    });
    expect(invalid).toEqual([]);
    expect(warnings.join('\n')).toContain('cli_net');
    expect(warnings.join('\n')).toContain('network');
  });

  it('validates hosted bots without requiring or inspecting residual direct credentials', async () => {
    const root = mkdtempSync(join(tmpdir(), 'pr4944-hosted-cred-'));
    const credentialRef = join(root, 'hosted.json');
    writeFileSync(credentialRef, JSON.stringify({ hbt: 'hbt-unit', hostedBotId: 'hb_unit' }), { mode: 0o600 });
    chmodSync(credentialRef, 0o600);
    const validate = vi.fn(async () => ({ ok: true as const }));
    try {
      const invalid = await findInvalidFleetCredentials([
        {
          larkAppId: 'cli_hosted',
          larkTransport: { mode: 'hosted', platformUrl: 'https://platform.example.com', credentialRef },
          // Residual direct fields are outside the hosted credential boundary.
          clientAssertion: {} as never,
        },
        {
          larkAppId: 'cli_hosted_missing_ref',
          larkTransport: { mode: 'hosted', platformUrl: 'https://platform.example.com' },
        },
      ], {
        validate,
        brandOf: () => 'feishu',
      });
      expect(invalid).toEqual([
        { appId: 'cli_hosted_missing_ref', reason: 'larkTransport.credentialRef 缺失' },
      ]);
      expect(validate).toHaveBeenCalledWith(
        'cli_hosted', '', 'feishu', undefined,
        expect.objectContaining({ larkTransport: expect.objectContaining({ mode: 'hosted' }) }),
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('treats a missing or unreadable persisted credential file as a deterministic config error', async () => {
    const validate = vi.fn(async () => ({ ok: true as const }));
    const warn = vi.fn();
    const missingRef = join(mkdtempSync(join(tmpdir(), 'pr4944-missing-')), 'does-not-exist.json');
    const invalid = await findInvalidFleetCredentials([
      {
        larkAppId: 'cli_missing_file',
        larkTransport: { mode: 'hosted', platformUrl: 'https://platform.example.com', credentialRef: missingRef },
      },
    ], {
      validate,
      brandOf: () => 'feishu',
      warn,
    });
    expect(invalid).toHaveLength(1);
    expect(invalid[0]?.appId).toBe('cli_missing_file');
    expect(invalid[0]?.reason).toContain('credential file');
    // The generic reason must not leak the absolute path.
    expect(JSON.stringify(invalid)).not.toContain(missingRef);
    // A local file failure must not become a network probe/warning.
    expect(validate).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();
  });

  it('classifies malformed hosted transport as deterministic config errors, not network warnings', async () => {
    const validate = vi.fn(async () => ({ ok: true as const }));
    const warn = vi.fn();
    const invalid = await findInvalidFleetCredentials([
      {
        larkAppId: 'cli_relative_ref',
        larkTransport: { mode: 'hosted', platformUrl: 'https://platform.example.com', credentialRef: 'relative.json' },
      },
      {
        larkAppId: 'cli_bad_platform',
        larkTransport: { mode: 'hosted', platformUrl: 'not-a-url' },
      },
    ], {
      validate,
      brandOf: () => 'feishu',
      warn,
    });
    expect(invalid).toHaveLength(2);
    expect(invalid[0]?.reason).toContain('absolute file path');
    expect(invalid[1]?.reason).toContain('OpenAPI base URL');
    // Deterministic format errors must not be probed as network failures.
    expect(validate).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();
  });

  it('keyless assertion bots still pass appId/structure gates; malformed keyless entries fail closed', async () => {
    const validate = vi.fn(async () => ({ ok: true as const }));
    const invalid = await findInvalidFleetCredentials([
      // 合法 assertion：跳过 App Secret 网络校验，但 appId 必须存在且无空白。
      { larkAppId: 'cli_keyless_ok', larkAppSecret: 'stale-secret', clientAssertion: { command: 'printf', args: ['a'] } },
      // 空 appId + 合法 assertion：不能因 keyless 身份跳过整条记录。
      { larkAppId: '', clientAssertion: { command: 'printf', args: ['a'] } },
      // appId 带首尾空白：预检必须拒绝，而不是拿 trim 后的值继续。
      { larkAppId: ' cli_ws ', clientAssertion: { command: 'printf' } },
      // 结构非法的 assertion（{} 既无 command 也无 tsp.psm）：fail closed。
      { larkAppId: 'cli_bad_assert', clientAssertion: {} as never },
      // tsp 缺 psm：归一化失败。
      { larkAppId: 'cli_bad_tsp', clientAssertion: { tsp: { mode: 'external-node' } } as never },
      // clientAssertion: null 等同未配置，仍走普通 secret 校验路径。
      { larkAppId: 'cli_null_assert', larkAppSecret: 'secret-ok', clientAssertion: null },
    ], {
      validate,
      brandOf: () => 'feishu',
    });
    expect(validate).toHaveBeenCalledTimes(1);
    expect(validate.mock.calls[0]?.[0]).toBe('cli_null_assert');
    expect(invalid.map(e => e.appId)).toEqual([
      '(空 appId)',
      'cli_ws',
      'cli_bad_assert',
      'cli_bad_tsp',
    ]);
    expect(invalid.find(e => e.appId === 'cli_bad_assert')?.reason).toContain('clientAssertion');
    expect(invalid.find(e => e.appId === 'cli_bad_tsp')?.reason).toContain('clientAssertion');
    expect(invalid.find(e => e.appId === 'cli_ws')?.reason).toContain('首尾空白');
  });

  it('rejects clientAssertion combined with a custom OpenAPI base at preflight', async () => {
    const validate = vi.fn(async () => ({ ok: true as const }));
    const invalid = await findInvalidFleetCredentials([
      // 组合：assertion + 私有网关自定义基址 → 启动预检明确拒绝（R13）。
      { larkAppId: 'cli_combo_custom', clientAssertion: { command: 'printf', args: ['a'] }, openApiBaseUrl: 'https://open-api.example.com' },
      // assertion + 显式官方域 → 允许，且按 keyless 路径跳过 secret 网络校验。
      { larkAppId: 'cli_combo_official', clientAssertion: { command: 'printf', args: ['a'] }, openApiBaseUrl: 'https://open.feishu.cn' },
      // 普通 appSecret + 自定义基址 → 不受组合限制，仍进入凭证校验并带上基址。
      { larkAppId: 'cli_secret_custom', larkAppSecret: 'secret-ok', openApiBaseUrl: 'https://open-api.example.com' },
    ], {
      validate,
      brandOf: () => 'feishu',
    });
    expect(invalid.map(e => e.appId)).toEqual(['cli_combo_custom']);
    expect(invalid[0]?.reason).toContain('clientAssertion');
    expect(invalid[0]?.reason).toContain('自定义 OpenAPI 基址');
    expect(validate).toHaveBeenCalledTimes(1);
    expect(validate.mock.calls[0]?.[0]).toBe('cli_secret_custom');
    expect(validate.mock.calls[0]?.[3]).toBe('https://open-api.example.com');
  });
});

describe('supported CLI selection', () => {
  it('maps the documented traecli alias onto the traex adapter id', () => {
    expect(resolveCliSelection('traecli')).toEqual({ cliId: 'traex' });
    expect(resolveCliSelection('traex')).toEqual({ cliId: 'traex' });
    expect(resolveCliSelection('14')).toEqual({ cliId: 'traex' });
  });
});

describe('setup add --local', () => {
  // A real executable on both Linux and macOS. No CLI is launched by setup.
  const executable = process.execPath;
  it('writes a startable local bot and leaves Feishu fields unset', async () => {
    const home = mkdtempSync(join(tmpdir(), 'botmux-local-home-'));
    homes.push(home);
    const work = mkdtempSync(join(tmpdir(), 'botmux-local-work-'));
    homes.push(work);
    const { stdout, stderr } = await runCli(home, [
      'setup', 'add', '--local',
      '--name', 'Lab Bot',
      '--cli', 'riff',
      '--default-working-dir', work,
      '--json',
    ]);
    expect(stderr).not.toMatch(/扫码|qrlogin|tenant_access_token/i);
    const payload = JSON.parse(stdout);
    expect(payload.ok).toBe(true);
    expect(payload.localIdentity).toBe(true);
    expect(payload.openPlatform).toEqual({ status: 'skipped' });
    expect(isLocalBotId(payload.appId)).toBe(true);
    expect(payload.appId).toBe('local_lab_bot');
    expect(payload.note).toContain('不是飞书');

    const raw = JSON.parse(readFileSync(join(home, '.botmux', 'bots.json'), 'utf8'));
    expect(raw).toHaveLength(1);
    expect(raw[0].larkAppSecret).toBeUndefined();
    expect(raw[0]).toMatchObject({
      larkAppId: 'local_lab_bot',
      apiOnly: true,
      localIdentity: true,
      cliId: 'riff',
      displayName: 'Lab Bot',
      defaultWorkingDir: work,
    });

    const loaded = parseBotConfigsFromText(JSON.stringify(raw));
    expect(loaded).toHaveLength(1);
    expect(loaded[0]).toMatchObject({
      larkAppId: 'local_lab_bot',
      apiOnly: true,
      localIdentity: true,
      larkAppSecret: '',
      cliId: 'riff',
    });
    const registered = registerBot(loaded[0]!);
    expect(registered.client).toBeNull();
    expect(() => getBotClient('local_lab_bot')).toThrow(LarkTransportDisabledError);

    const invalid = await findInvalidFleetCredentials(raw, {
      validate: async () => { throw new Error('Feishu credential check must not run'); },
      brandOf: () => 'feishu',
    });
    expect(invalid).toEqual([]);
  }, 60_000);

  it('defaults a new fixed bot to an isolated workspace without rewriting legacy bots', async () => {
    const home = mkdtempSync(join(tmpdir(), 'botmux-local-default-home-'));
    homes.push(home);
    const configDir = join(home, '.botmux');
    mkdirSync(configDir, { recursive: true });
    const legacy = {
      larkAppId: 'cli_legacy', larkAppSecret: 'keep-secret', cliId: 'claude-code',
      workingDir: '~', defaultWorkingDir: '~', custom: { keep: true },
    };
    writeFileSync(join(configDir, 'bots.json'), JSON.stringify([legacy], null, 2));

    const { code, stdout, stderr } = await runCli(home, [
      'setup', 'add', '--local', '--name', 'Fresh Workspace', '--cli', 'riff', '--json',
    ]);
    expect(code, stderr).toBe(0);
    expect(JSON.parse(stdout).ok).toBe(true);
    const raw = JSON.parse(readFileSync(join(configDir, 'bots.json'), 'utf8'));
    expect(raw[0]).toEqual(legacy);
    expect(raw[1]).toMatchObject({
      larkAppId: 'local_fresh_workspace',
      cliId: 'riff',
      defaultWorkingDir: '~/botmux-workspace',
    });
    expect(raw[1].workingDir).toBeUndefined();
    expect(existsSync(join(home, 'botmux-workspace'))).toBe(true);
  }, 60_000);

  it('accepts --cli traecli and stores cliId traex without launching Trae', async () => {
    const home = mkdtempSync(join(tmpdir(), 'botmux-local-trae-'));
    homes.push(home);
    const work = mkdtempSync(join(tmpdir(), 'botmux-local-trae-work-'));
    homes.push(work);
    const { stdout } = await runCli(home, [
      'setup', 'add', '--local',
      '--name', 'Trae Choice',
      '--cli', 'traecli',
      '--cli-path', executable,
      '--default-working-dir', work,
      '--json',
    ]);
    const payload = JSON.parse(stdout);
    expect(payload.ok).toBe(true);
    expect(payload.bot.cliId).toBe('traex');
    expect(payload.bot.cliPathOverride).toBe(executable);
    expect(payload.bot.larkAppId).toBe('local_trae_choice');
    const raw = JSON.parse(readFileSync(join(home, '.botmux', 'bots.json'), 'utf8'));
    expect(raw[0].cliId).toBe('traex');
    expect(raw[0].apiOnly).toBe(true);
    expect(raw[0].larkAppSecret).toBeUndefined();
  }, 60_000);
  it('persists the runtime path shadow so the saved bot passes registry parsing', async () => {
    const home = mkdtempSync(join(tmpdir(), 'botmux-local-runtime-'));
    homes.push(home);
    const { code, stdout } = await runCli(home, [
      'setup', 'add', '--local',
      '--name', 'Custom Runtime',
      '--cli', 'codex',
      '--cli-runtime', JSON.stringify({ id: 'vendor', executable }),
      '--default-working-dir', home,
      '--json',
    ]);
    expect(code).toBe(0);
    expect(JSON.parse(stdout).ok).toBe(true);
    const raw = JSON.parse(readFileSync(join(home, '.botmux', 'bots.json'), 'utf8'));
    expect(raw[0]).toMatchObject({
      cliId: 'codex',
      cliRuntime: { id: 'vendor', executable },
      cliPathOverride: executable,
    });
    expect(() => parseBotConfigsFromText(JSON.stringify(raw))).not.toThrow();
  }, 60_000);

  it('rejects null and conflicting runtime sources without writing a bot', async () => {
    const runtime = JSON.stringify({ id: 'vendor', executable });
    for (const testCase of [
      { name: 'json-null', runtime: 'null', cliPath: executable, expected: '--cli-runtime 必须是 JSON 对象或 -' },
      { name: 'dual-source', runtime, cliPath: '/bin/false', expected: 'cliRuntime conflicts with cliPathOverride' },
    ]) {
      const home = mkdtempSync(join(tmpdir(), `botmux-local-runtime-${testCase.name}-`));
      homes.push(home);
      const result = await runCli(home, [
        'setup', 'add', '--local', '--name', testCase.name, '--cli', 'codex',
        '--cli-runtime', testCase.runtime, '--cli-path', testCase.cliPath,
        '--default-working-dir', home, '--json',
      ]);
      expect(result.code).not.toBe(0);
      expect(`${result.stdout}${result.stderr}`).toContain(testCase.expected);
      expect(existsSync(join(home, '.botmux', 'bots.json'))).toBe(false);
    }
  }, 60_000);

  it('keeps every record and allocates unique ids for concurrent local additions', async () => {
    const scenarios = [
      { names: ['alpha', 'beta'], expectedIds: ['local_alpha', 'local_beta'] },
      { names: ['研究室', '实验室'], expectedIds: ['local_bot', 'local_bot_2'] },
    ];
    const failures: string[] = [];
    for (let round = 0; round < 4; round += 1) {
      for (const scenario of scenarios) {
        const home = mkdtempSync(join(tmpdir(), `botmux-local-concurrent-${round}-`));
        homes.push(home);
        try {
          const results = await Promise.all(scenario.names.map(name => runCli(home, [
            'setup', 'add', '--local',
            '--name', name,
            '--cli', 'riff',
            '--default-working-dir', home,
            '--json',
          ])));
          expect(results.map(result => result.code)).toEqual([0, 0]);
          const raw = JSON.parse(readFileSync(join(home, '.botmux', 'bots.json'), 'utf8'));
          expect(raw.map((bot: any) => bot.larkAppId).sort()).toEqual([...scenario.expectedIds].sort());
          expect(raw.map((bot: any) => bot.displayName).sort()).toEqual([...scenario.names].sort());
          expect(() => parseBotConfigsFromText(JSON.stringify(raw))).not.toThrow();
        } catch (error) {
          failures.push(`${scenario.names.join('/')} round ${round}: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
    }
    expect(failures).toEqual([]);
  }, 120_000);

  it('rejects changing a local id without modifying the saved config', async () => {
    const home = mkdtempSync(join(tmpdir(), 'botmux-local-edit-'));
    homes.push(home);
    await runCli(home, [
      'setup', 'add', '--local', '--name', 'Editable', '--cli', 'riff',
      '--default-working-dir', home, '--json',
    ]);
    const botsPath = join(home, '.botmux', 'bots.json');
    const before = readFileSync(botsPath, 'utf8');
    const edited = await runCli(home, [
      'setup', 'edit', 'local_editable', '--app-id', 'cli_changed', '--app-secret', 'invalid-secret', '--json',
    ]);
    expect(edited.code).not.toBe(0);
    expect(JSON.parse(edited.stdout)).toMatchObject({ ok: false });
    expect(`${edited.stdout}${edited.stderr}`).toContain('本地机器人 id 不可修改');
    expect(readFileSync(botsPath, 'utf8')).toBe(before);
    expect(() => parseBotConfigsFromText(before)).not.toThrow();
  }, 60_000);

  it('rejects cloning a local bot before any target app can be created', async () => {
    const home = mkdtempSync(join(tmpdir(), 'botmux-local-clone-'));
    homes.push(home);
    await runCli(home, [
      'setup', 'add', '--local', '--name', 'Clone Source', '--cli', 'riff',
      '--default-working-dir', home, '--json',
    ]);
    const botsPath = join(home, '.botmux', 'bots.json');
    const before = readFileSync(botsPath, 'utf8');
    const cloned = await runCli(home, ['clone', 'local_clone_source']);
    expect(cloned.code).not.toBe(0);
    expect(`${cloned.stdout}${cloned.stderr}`).toContain('本地机器人不支持克隆');
    expect(readFileSync(botsPath, 'utf8')).toBe(before);
  }, 60_000);
});

describe('Feishu config compatibility', () => {
  it('still requires a secret and does not mark a cli_ id as a local identity', () => {
    expect(() => parseBotConfigsFromText(JSON.stringify([
      { larkAppId: 'cli_feishu', cliId: 'claude-code' },
    ]))).toThrow(/larkAppSecret/);
    expect(() => parseBotConfigsFromText(JSON.stringify([
      { larkAppId: 'cli_feishu', larkAppSecret: 'secret', cliId: 'claude-code', localIdentity: true },
    ]))).toThrow(/requires apiOnly: true/);
    const [feishu] = parseBotConfigsFromText(JSON.stringify([
      { larkAppId: 'cli_feishu', larkAppSecret: 'secret', cliId: 'claude-code' },
    ]));
    expect(feishu?.apiOnly).toBeUndefined();
    expect(feishu?.localIdentity).toBeUndefined();
    expect(feishu?.larkAppSecret).toBe('secret');
  });
});
