/**
 * hook-installer.test.ts
 *
 * 测试 installHook 对 claude-settings 格式的行为：
 *   (a) 写入 PreToolUse AskUserQuestion hook 指向给定 hookCommand
 *   (b) 幂等——二次调用内容不变
 *   (c) 既有无关配置保留（合并而非覆盖）
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync, mkdirSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';
import { PEER_SCAN_BUDGET_MS } from '../src/core/loopback-peer-process.js';
import { NATIVE_WAKE_CLAIM_RETRY_MS } from '../src/services/claude-native-wake.js';
import { botmuxShellCommand } from '../src/adapters/hook-command.js';
import {
  cleanupTraexAskHooks,
  hasInstalledSessionReadyHook,
  hasInstalledPromptHook,
  hasInstalledPromptHookCached,
  hasInstalledSessionRulesHookCached,
  invalidatePromptHookPreflightCache,
  installHook,
} from '../src/adapters/hook-installer.js';

// ─── 辅助：在临时目录创建独立的 configPath ─────────────────────────────────

function makeTmpDir(): string {
  return mkdtempSync(join(tmpdir(), 'botmux-hook-test-'));
}

function extractEmbeddedArgs(content: string): string[] {
  const match = content.match(/const ARGS = (\[[^\n]*\]);/);
  if (!match) throw new Error('generated plugin has no argv array');
  return JSON.parse(match[1]);
}

function hasCliEntry(args: readonly string[]): boolean {
  return args.some((arg) => /[/\\](?:src[/\\]cli\.ts|dist[/\\]cli\.js)$/.test(arg));
}

// ─── claude-settings 格式 ─────────────────────────────────────────────────────

describe('installHook — claude-settings', () => {
  let tmpDir: string;
  let configPath: string;
  const hookCommand = '/usr/bin/node /path/to/cli.js hook claude-code';

  beforeEach(() => {
    tmpDir = makeTmpDir();
    configPath = join(tmpDir, '.claude', 'settings.json');
  });

  it('幂等安装 PreCompact 维护 hook，保留用户已有 hook 与压缩开关', () => {
    mkdirSync(join(tmpDir, '.claude'), { recursive: true });
    const userHook = { hooks: [{ type: 'command', command: '/usr/local/bin/user-compact-hook' }] };
    writeFileSync(configPath, JSON.stringify({ idleCompaction: true, hooks: { PreCompact: [userHook] } }));
    for (let i = 0; i < 2; i++) {
      installHook('claude-code', { configPath, format: 'claude-settings', preCompactCommand: '/usr/bin/node /path/to/cli.js __claude-compaction-v1' }, hookCommand);
    }
    const settings = JSON.parse(readFileSync(configPath, 'utf8'));
    expect(settings.idleCompaction).toBe(true);
    expect(settings.hooks.PreCompact).toHaveLength(2);
    expect(settings.hooks.PreCompact[0]).toEqual(userHook);
    expect(settings.hooks.PreCompact[1].hooks[0].command).toBe('/usr/bin/node /path/to/cli.js __claude-compaction-v1');
  });

  it('(a) 写入 PreToolUse AskUserQuestion hook 指向给定 hookCommand', () => {
    installHook('claude-code', { configPath, format: 'claude-settings' }, hookCommand);

    const settings = JSON.parse(readFileSync(configPath, 'utf-8'));
    const groups: any[] = settings.hooks?.PreToolUse ?? [];
    expect(groups.length).toBeGreaterThanOrEqual(1);

    // 找到含有我们 hookCommand 的 group
    const found = groups.find((g: any) =>
      g.hooks?.some((e: any) => e.command === hookCommand),
    );
    expect(found).toBeDefined();
    expect(found.matcher).toBe('AskUserQuestion');

    // 对应 entry 应有 timeout
    const entry = found.hooks.find((e: any) => e.command === hookCommand);
    expect(entry.type).toBe('command');
    expect(typeof entry.timeout).toBe('number');
    expect(entry.timeout).toBeGreaterThan(0);
  });

  it('keeps source hook installation idempotent across checkout paths', () => {
    const command = (checkout: string, subcommand: string[]) => botmuxShellCommand(
      subcommand, false, pathToFileURL(join(tmpDir, checkout, 'src', 'adapters', 'hook-command.ts')).href,
    );
    for (const checkout of ['first checkout', "second ' checkout"]) {
      const hookInstall = {
        configPath, format: 'claude-settings' as const,
        sessionStartCommand: command(checkout, ['session-ready']),
        userPromptSubmitCommand: command(checkout, ['user-prompt-hook']),
      };
      installHook('claude-code', hookInstall, command(checkout, ['hook', 'claude-code']));
      expect(hasInstalledSessionReadyHook(hookInstall)).toBe(true);
      expect(hasInstalledPromptHook(hookInstall)).toBe(true);
    }
    const hooks = JSON.parse(readFileSync(configPath, 'utf8')).hooks;
    for (const event of ['PreToolUse', 'SessionStart', 'UserPromptSubmit']) {
      expect(hooks[event]).toHaveLength(1);
      expect(hooks[event][0].hooks).toHaveLength(1);
      expect(hooks[event][0].hooks[0].command).toContain('second');
    }
  });

  it('(b) 幂等——二次调用后文件内容与第一次完全相同', () => {
    installHook('claude-code', { configPath, format: 'claude-settings' }, hookCommand);
    const contentAfterFirst = readFileSync(configPath, 'utf-8');

    installHook('claude-code', { configPath, format: 'claude-settings' }, hookCommand);
    const contentAfterSecond = readFileSync(configPath, 'utf-8');

    expect(contentAfterSecond).toBe(contentAfterFirst);
  });

  it('(c) 既有无关配置（其他 key 和其他事件）在安装后保留', () => {
    // 预先写入一个含无关 key 和另一事件 hook 的 settings.json
    const existing = {
      theme: 'dark',
      someOtherSetting: 42,
      hooks: {
        PreToolUse: [
          {
            matcher: 'Bash',
            hooks: [{ type: 'command', command: '/usr/bin/some-other-hook' }],
          },
        ],
      },
    };
    mkdirSync(join(tmpDir, '.claude'), { recursive: true });
    writeFileSync(configPath, JSON.stringify(existing, null, 2) + '\n', 'utf-8');

    installHook('claude-code', { configPath, format: 'claude-settings' }, hookCommand);

    const settings = JSON.parse(readFileSync(configPath, 'utf-8'));

    // 无关顶层 key 未被破坏
    expect(settings.theme).toBe('dark');
    expect(settings.someOtherSetting).toBe(42);

    // 其他事件（PreToolUse）的 hook 仍在
    const preToolGroups: any[] = settings.hooks?.PreToolUse ?? [];
    expect(preToolGroups.some((g) => g.hooks?.some((e: any) => e.command === '/usr/bin/some-other-hook'))).toBe(true);

    // PreToolUse 中有我们新写的 hook
    const found = preToolGroups.find((g: any) =>
      g.hooks?.some((e: any) => e.command === hookCommand),
    );
    expect(found).toBeDefined();
    expect(found.matcher).toBe('AskUserQuestion');
  });

  it('(d) sessionStartCommand 时同时写入 SessionStart 就绪 hook，且幂等去重（路径变化也算同一条）', () => {
    const readyCmd = '/usr/bin/node /path/to/cli.js session-ready';
    const hookInstall = {
      configPath,
      format: 'claude-settings' as const,
      sessionStartCommand: readyCmd,
    };
    expect(hasInstalledSessionReadyHook(hookInstall)).toBe(false);
    installHook('claude-code', hookInstall, hookCommand);

    let settings = JSON.parse(readFileSync(configPath, 'utf-8'));
    let ss: any[] = settings.hooks?.SessionStart ?? [];
    expect(ss.some((g) => g.hooks?.some((e: any) => e.command === readyCmd))).toBe(true);
    expect(hasInstalledSessionReadyHook(hookInstall)).toBe(true);

    // 幂等：用 npm-global 风格的不同 cli.js 绝对路径再装，应替换而非叠加（仍只有一条 botmux 就绪 hook）
    const readyCmd2 = '/opt/npm/lib/node_modules/botmux/dist/cli.js session-ready';
    installHook('claude-code', { configPath, format: 'claude-settings', sessionStartCommand: readyCmd2 }, hookCommand);
    settings = JSON.parse(readFileSync(configPath, 'utf-8'));
    ss = settings.hooks?.SessionStart ?? [];
    const botmuxReady = ss.filter((g) => g.hooks?.some((e: any) => e.command.includes('cli.js') && e.command.trimEnd().endsWith('session-ready')));
    expect(botmuxReady.length).toBe(1);
    expect(botmuxReady[0].hooks[0].command).toBe(readyCmd2);
    expect(hasInstalledSessionReadyHook(hookInstall)).toBe(true);
    expect(hasInstalledSessionReadyHook({ ...hookInstall, sessionStartCommand: readyCmd2 })).toBe(true);
  });

  it('ready preflight recognizes a standalone hook after switching to a Node launch path', () => {
    mkdirSync(join(tmpDir, '.claude'), { recursive: true });
    writeFileSync(configPath, JSON.stringify({
      hooks: {
        SessionStart: [
          { hooks: [{ type: 'command', command: '/home/u/.botmux/bin/botmux session-ready' }] },
        ],
      },
    }));

    expect(hasInstalledSessionReadyHook({
      configPath,
      format: 'claude-settings',
      sessionStartCommand: '/usr/bin/node /opt/botmux/dist/cli.js session-ready',
    })).toBe(true);
  });

  it.each([
    '/repo/dist-bin/botmux-linux-x64 session-ready',
    '/repo/dist-bin/botmux-future-riscv64 session-ready',
  ])('ready preflight preserves an exact command match: %s', (installedCommand) => {
    mkdirSync(join(tmpDir, '.claude'), { recursive: true });
    writeFileSync(configPath, JSON.stringify({
      hooks: {
        SessionStart: [
          { hooks: [{ type: 'command', command: installedCommand }] },
        ],
      },
    }));

    expect(hasInstalledSessionReadyHook({
      configPath,
      format: 'claude-settings',
      sessionStartCommand: installedCommand,
    })).toBe(true);
  });

  it.each([
    '/repo/dist-bin/botmux-linux-x64',
    '/repo/dist-bin/botmux-linux-arm64',
    '/repo/dist-bin/botmux-linux-x64-musl',
    '/repo/dist-bin/botmux-linux-arm64-musl',
    '/repo/dist-bin/botmux-darwin-x64',
    '/repo/dist-bin/botmux-darwin-arm64',
    'C:\\repo\\dist-bin\\botmux-windows-x64',
    'C:\\repo\\dist-bin\\botmux-windows-x64.exe',
    'C:\\repo\\dist-bin\\botmux-windows-arm64',
    'C:\\repo\\dist-bin\\botmux-windows-arm64.exe',
  ])('识别 dev dist-bin 产物并保持三类 hook 幂等: %s', (first) => {
    const second = '/opt/botmux/bin/botmux';
    const firstInstall = {
      configPath,
      format: 'claude-settings' as const,
      sessionStartCommand: `${first} session-ready`,
      userPromptSubmitCommand: `${first} user-prompt-hook`,
    };
    installHook('claude-code', firstInstall, `${first} hook claude-code`);
    installHook('claude-code', {
      ...firstInstall,
      sessionStartCommand: `${second} session-ready`,
      userPromptSubmitCommand: `${second} user-prompt-hook`,
    }, `${second} hook claude-code`);

    const hooks = JSON.parse(readFileSync(configPath, 'utf-8')).hooks;
    for (const event of ['PreToolUse', 'SessionStart', 'UserPromptSubmit']) {
      expect(hooks[event]).toHaveLength(1);
      expect(hooks[event][0].hooks).toHaveLength(1);
      expect(hooks[event][0].hooks[0].command).toContain(second);
    }
  });

  it.each([
    'botmux-helper',
    'botmux-wrapper',
    'botmux-linux',
    'botmux-x64',
    'botmux-linux-x64-extra',
    'botmux-linux-x64.exe',
    'botmux-linux-arm64-musl.exe',
    'botmux-darwin-arm64.exe',
    'botmux-darwin-arm64-musl',
    'botmux-windows-x64-musl',
    'botmux-windows-arm64-musl.exe',
  ])('不把第三方同前缀程序 %s 当成 botmux hook', (basename) => {
    const thirdPartyCommand = `/usr/local/bin/${basename} session-ready`;
    mkdirSync(join(tmpDir, '.claude'), { recursive: true });
    writeFileSync(configPath, JSON.stringify({
      hooks: { SessionStart: [{ hooks: [{ type: 'command', command: thirdPartyCommand }] }] },
    }));

    const currentBinary = '/repo/dist-bin/botmux-linux-x64';
    installHook('claude-code', {
      configPath,
      format: 'claude-settings',
      sessionStartCommand: `${currentBinary} session-ready`,
    }, `${currentBinary} hook claude-code`);

    const commands = JSON.parse(readFileSync(configPath, 'utf-8'))
      .hooks.SessionStart.flatMap((group: any) => group.hooks.map((entry: any) => entry.command));
    expect(commands).toContain(thirdPartyCommand);
  });

  it('ready preflight fails closed for malformed or unrelated SessionStart config', () => {
    mkdirSync(join(tmpDir, '.claude'), { recursive: true });
    writeFileSync(configPath, JSON.stringify({
      hooks: {
        SessionStart: [
          { matcher: 'malformed-without-hooks' },
          { hooks: [{ type: 'command', command: '/usr/bin/unrelated-ready-hook' }] },
        ],
      },
    }));
    expect(hasInstalledSessionReadyHook({
      configPath,
      format: 'claude-settings',
      sessionStartCommand: '/usr/bin/node /path/to/cli.js session-ready',
    })).toBe(false);
  });

  it('ready preflight does not accept a third-party command with the same suffix', () => {
    mkdirSync(join(tmpDir, '.claude'), { recursive: true });
    writeFileSync(configPath, JSON.stringify({
      hooks: {
        SessionStart: [
          { hooks: [{ type: 'command', command: '/usr/bin/botmux-helper session-ready' }] },
        ],
      },
    }));
    expect(hasInstalledSessionReadyHook({
      configPath,
      format: 'claude-settings',
      sessionStartCommand: '/usr/bin/node /path/to/cli.js session-ready',
    })).toBe(false);
  });

  it('(e) 不传 sessionStartCommand 时不写 SessionStart（保持旧行为）', () => {
    installHook('claude-code', { configPath, format: 'claude-settings' }, hookCommand);
    const settings = JSON.parse(readFileSync(configPath, 'utf-8'));
    expect(settings.hooks?.SessionStart).toBeUndefined();
  });

  it('(f) userPromptSubmitCommand 时写入 UserPromptSubmit hook，幂等且结构化识别', () => {
    const promptCmd = '/usr/bin/node /path/to/cli.js user-prompt-hook';
    const hookInstall = {
      configPath,
      format: 'claude-settings' as const,
      userPromptSubmitCommand: promptCmd,
    };
    expect(hasInstalledPromptHook(hookInstall)).toBe(false);
    installHook('claude-code', hookInstall, hookCommand);

    let settings = JSON.parse(readFileSync(configPath, 'utf-8'));
    let ups: any[] = settings.hooks?.UserPromptSubmit ?? [];
    const entry = ups.find((g) => g.hooks?.some((e: any) => e.command === promptCmd));
    expect(entry).toBeDefined();
    // 无 matcher（对所有 prompt 生效），留出完整的进程归属扫描、worker ACK 与进程启动时间。
    expect(entry.matcher).toBeUndefined();
    expect(entry.hooks[0].timeout * 1000).toBeGreaterThan(PEER_SCAN_BUDGET_MS + NATIVE_WAKE_CLAIM_RETRY_MS);
    expect(hasInstalledPromptHook(hookInstall)).toBe(true);

    // 幂等：换 cli.js 绝对路径再装，应替换而非叠加
    const promptCmd2 = '/opt/npm/lib/node_modules/botmux/dist/cli.js user-prompt-hook';
    installHook('claude-code', { configPath, format: 'claude-settings', userPromptSubmitCommand: promptCmd2 }, hookCommand);
    settings = JSON.parse(readFileSync(configPath, 'utf-8'));
    ups = settings.hooks?.UserPromptSubmit ?? [];
    const botmuxUps = ups.filter((g) => g.hooks?.some((e: any) => e.command.includes('cli.js') && e.command.trimEnd().endsWith('user-prompt-hook')));
    expect(botmuxUps.length).toBe(1);
    expect(botmuxUps[0].hooks[0].command).toBe(promptCmd2);
    // 结构化识别：换路径后 preflight 仍为 true。
    expect(hasInstalledPromptHook({ configPath, format: 'claude-settings', userPromptSubmitCommand: promptCmd2 })).toBe(true);
  });

  it('(g) UserPromptSubmit preflight 对损坏/无关配置 fail-closed', () => {
    mkdirSync(join(tmpDir, '.claude'), { recursive: true });
    writeFileSync(configPath, JSON.stringify({
      hooks: {
        UserPromptSubmit: [
          { matcher: 'malformed' },
          { hooks: [{ type: 'command', command: '/usr/bin/other-tool' }] },
        ],
      },
    }));
    expect(hasInstalledPromptHook({
      configPath,
      format: 'claude-settings',
      userPromptSubmitCommand: '/usr/bin/node /path/to/cli.js user-prompt-hook',
    })).toBe(false);
  });

  it('(h) 不传 userPromptSubmitCommand 时不写 UserPromptSubmit（保持旧行为）', () => {
    installHook('claude-code', { configPath, format: 'claude-settings' }, hookCommand);
    const settings = JSON.parse(readFileSync(configPath, 'utf-8'));
    expect(settings.hooks?.UserPromptSubmit).toBeUndefined();
  });

  it('(i) UserPromptSubmit 与用户自装 hook 共存（合并而非覆盖）', () => {
    mkdirSync(join(tmpDir, '.claude'), { recursive: true });
    writeFileSync(configPath, JSON.stringify({
      hooks: {
        UserPromptSubmit: [
          { hooks: [{ type: 'command', command: '/usr/bin/my-own-hook' }] },
        ],
      },
    }));
    installHook('claude-code', {
      configPath,
      format: 'claude-settings',
      userPromptSubmitCommand: '/usr/bin/node /path/to/cli.js user-prompt-hook',
    }, hookCommand);
    const settings = JSON.parse(readFileSync(configPath, 'utf-8'));
    const ups: any[] = settings.hooks?.UserPromptSubmit ?? [];
    expect(ups.some((g) => g.hooks?.some((e: any) => e.command === '/usr/bin/my-own-hook'))).toBe(true);
    expect(ups.some((g) => g.hooks?.some((e: any) => e.command.endsWith('user-prompt-hook')))).toBe(true);
  });

  it('(i2) 打包二进制命令（不含 cli.js）在重装时被去重，不重复追加', () => {
    // 编译态单文件二进制写入的命令是打包二进制路径，根本不含 cli.js。
    // 旧判据 `command.includes('cli.js')` 会把它永远误判为「未安装」，每次叠加一条。
    const binAsk = '"/opt/botmux/node_modules/botmux-linux-x64/botmux" hook claude-code';
    const binReady = '"/opt/botmux/node_modules/botmux-linux-x64/botmux" session-ready';
    const binPrompt = '"/opt/botmux/node_modules/botmux-linux-x64/botmux" user-prompt-hook';

    const hookInstall = {
      configPath,
      format: 'claude-settings' as const,
      sessionStartCommand: binReady,
      userPromptSubmitCommand: binPrompt,
    };
    installHook('claude-code', hookInstall, binAsk);
    const afterFirst = readFileSync(configPath, 'utf-8');

    // 再装一次（幂等），内容与首次完全一致 → 说明三条去重都认出了二进制命令
    installHook('claude-code', hookInstall, binAsk);
    const afterSecond = readFileSync(configPath, 'utf-8');
    expect(afterSecond).toBe(afterFirst);

    const settings = JSON.parse(afterFirst);
    const asks: any[] = settings.hooks?.PreToolUse ?? [];
    const askGroups = asks.filter((g) => g.matcher === 'AskUserQuestion');
    expect(askGroups.length).toBe(1);
    expect(askGroups[0].hooks[0].command).toBe(binAsk);

    const ss: any[] = settings.hooks?.SessionStart ?? [];
    expect(ss).toHaveLength(1);
    expect(ss[0].hooks[0].command).toBe(binReady);

    const ups: any[] = settings.hooks?.UserPromptSubmit ?? [];
    expect(ups).toHaveLength(1);
    expect(ups[0].hooks[0].command).toBe(binPrompt);

    // preflight 也应认出二进制命令
    expect(hasInstalledPromptHook(hookInstall)).toBe(true);
  });

  it('(i3) Node cli.js 命令替换旧的打包二进制命令（两种形态互相去重）', () => {
    // ⚠️ 方向很重要：这里必须 **先装二进制、再装 Node**。
    // 反过来（先 Node 后二进制）旧判据 `includes('cli.js')` 也能认出被替换的旧条目
    // （它含 cli.js），那条用例在**未修复的代码上照样绿** —— 测不到本次修复。
    // 只有本方向能打死旧判据：旧条目是二进制命令、不含 cli.js，旧判据认不出 →
    // 不删旧的、直接追加 → PreToolUse 变 2 条（实测 master 如此）。
    const binAsk = '"/opt/botmux/node_modules/botmux-linux-x64/botmux" hook claude-code';
    const nodeAsk = '/usr/bin/node /path/to/cli.js hook claude-code';
    // 先装编译态（不含 cli.js）
    installHook('claude-code', { configPath, format: 'claude-settings' }, binAsk);
    // 再用 Node 态命令重装，应替换旧的而非叠加
    installHook('claude-code', { configPath, format: 'claude-settings' }, nodeAsk);

    const settings = JSON.parse(readFileSync(configPath, 'utf-8'));
    const asks: any[] = settings.hooks?.PreToolUse ?? [];
    const askGroups = asks.filter((g) => g.matcher === 'AskUserQuestion');
    expect(askGroups.length).toBe(1);
    expect(askGroups[0].hooks[0].command).toBe(nodeAsk);
  });

  it('(i4) 已堆叠的重复条目在一次安装后收敛为单条（存量自愈）', () => {
    // 线上失效形态不是「装两次多一条」，而是 installHook 在 read-isolation 路径下
    // **每次冷 spawn 都跑**（worker.ts provisionIsolatedBotHome），编译态盒子每开一个
    // 会话就 +1、无上限。所以真正要守的性质是：**已经堆坏的 settings.json，装一次就收敛回 1**。
    // 实测未修复的代码在此场景下不仅不收敛，还会继续叠（5 条 → 6 条）。
    const bin = '/opt/botmux/node_modules/botmux-linux-x64/botmux';
    const binAsk = `"${bin}" hook claude-code`;
    const binReady = `"${bin}" session-ready`;
    const binPrompt = `"${bin}" user-prompt-hook`;

    // 预置一份已经堆了 5 条重复 botmux 条目的 settings.json（模拟存量机器）
    const stacked = (cmd: string) => Array.from({ length: 5 }, () => ({ hooks: [{ type: 'command', command: cmd }] }));
    mkdirSync(join(tmpDir, '.claude'), { recursive: true });
    writeFileSync(configPath, JSON.stringify({
      hooks: {
        PreToolUse: Array.from({ length: 5 }, () => ({ matcher: 'AskUserQuestion', hooks: [{ type: 'command', command: binAsk }] })),
        SessionStart: stacked(binReady),
        UserPromptSubmit: stacked(binPrompt),
      },
    }, null, 2));

    installHook('claude-code', {
      configPath,
      format: 'claude-settings',
      sessionStartCommand: binReady,
      userPromptSubmitCommand: binPrompt,
    }, binAsk);

    const settings = JSON.parse(readFileSync(configPath, 'utf-8'));
    const askGroups = (settings.hooks?.PreToolUse ?? []).filter((g: any) => g.matcher === 'AskUserQuestion');
    expect(askGroups).toHaveLength(1);
    expect(settings.hooks?.SessionStart ?? []).toHaveLength(1);
    expect(settings.hooks?.UserPromptSubmit ?? []).toHaveLength(1);
  });

  it('(j) stopFailureCommand 时写入 StopFailure hook：无 matcher、幂等且换安装路径不叠加', () => {
    const nodeCmd = '/usr/bin/node /path/to/cli.js __claude-stop-failure-v1';
    const binCmd = '"/opt/botmux/node_modules/botmux-linux-x64/botmux" __claude-stop-failure-v1';
    installHook('claude-code', { configPath, format: 'claude-settings', stopFailureCommand: nodeCmd }, hookCommand);
    const afterFirst = readFileSync(configPath, 'utf-8');
    installHook('claude-code', { configPath, format: 'claude-settings', stopFailureCommand: nodeCmd }, hookCommand);
    expect(readFileSync(configPath, 'utf-8')).toBe(afterFirst);

    let groups: any[] = JSON.parse(afterFirst).hooks?.StopFailure ?? [];
    expect(groups).toHaveLength(1);
    // 不写 matcher：所有错误类型都上报，分类由 worker 用 transcript 同一个分类器做。
    expect(groups[0].matcher).toBeUndefined();
    expect(groups[0].hooks[0].command).toBe(nodeCmd);

    installHook('claude-code', { configPath, format: 'claude-settings', stopFailureCommand: binCmd }, hookCommand);
    groups = JSON.parse(readFileSync(configPath, 'utf-8')).hooks?.StopFailure ?? [];
    expect(groups).toHaveLength(1);
    expect(groups[0].hooks[0].command).toBe(binCmd);
  });

  it('(k) StopFailure 与用户自装的 StopFailure hook 共存（如 claude-auto-retry）', () => {
    mkdirSync(join(tmpDir, '.claude'), { recursive: true });
    const userGroup = { matcher: 'overloaded|server_error', hooks: [{ type: 'command', command: 'claude-auto-retry _stopfailure-hook' }] };
    writeFileSync(configPath, JSON.stringify({ hooks: { StopFailure: [userGroup] } }));
    installHook('claude-code', {
      configPath,
      format: 'claude-settings',
      stopFailureCommand: '/usr/bin/node /path/to/cli.js __claude-stop-failure-v1',
    }, hookCommand);
    const groups: any[] = JSON.parse(readFileSync(configPath, 'utf-8')).hooks?.StopFailure ?? [];
    expect(groups).toContainEqual(userGroup);
    expect(groups.filter((g) => g.hooks?.some((e: any) => e.command.endsWith('__claude-stop-failure-v1')))).toHaveLength(1);
  });

  it('(l) 不传 stopFailureCommand 时不写 StopFailure（保持旧行为）', () => {
    installHook('claude-code', { configPath, format: 'claude-settings' }, hookCommand);
    expect(JSON.parse(readFileSync(configPath, 'utf-8')).hooks?.StopFailure).toBeUndefined();
  });

  it('read-isolation inherits only the global Claude env map and refreshes rotated auth', () => {
    const globalPath = join(tmpDir, '.claude-global', 'settings.json');
    mkdirSync(join(tmpDir, '.claude-global'), { recursive: true });
    mkdirSync(join(tmpDir, '.claude'), { recursive: true });
    writeFileSync(globalPath, JSON.stringify({
      env: {
        ANTHROPIC_AUTH_TOKEN: 'global-token-v1',
        ANTHROPIC_BASE_URL: 'https://provider.example',
        HTTP_PROXY: 'http://proxy.example',
      },
      hooks: {
        SessionStart: [
          { hooks: [{ type: 'command', command: '/usr/bin/global-unrelated-hook' }] },
        ],
      },
      theme: 'global-theme-must-not-be-copied',
    }));
    writeFileSync(configPath, JSON.stringify({
      env: {
        ANTHROPIC_AUTH_TOKEN: 'stale-local-token',
        BOT_LOCAL_ONLY: 'preserved',
      },
      theme: 'local-theme',
    }));

    const config = {
      configPath,
      format: 'claude-settings' as const,
      sessionStartCommand: '/usr/bin/node /path/to/cli.js session-ready',
      inheritClaudeEnvFrom: globalPath,
    };
    installHook('claude-code', config, hookCommand);

    let settings = JSON.parse(readFileSync(configPath, 'utf-8'));
    expect(settings.env).toEqual({
      ANTHROPIC_AUTH_TOKEN: 'global-token-v1',
      BOT_LOCAL_ONLY: 'preserved',
      ANTHROPIC_BASE_URL: 'https://provider.example',
      HTTP_PROXY: 'http://proxy.example',
    });
    expect(settings.theme).toBe('local-theme');
    expect(JSON.stringify(settings)).not.toContain('global-unrelated-hook');
    expect(statSync(configPath).mode & 0o777).toBe(0o600);

    // Shared provider auth rotates: the next cold-spawn install refreshes it.
    writeFileSync(globalPath, JSON.stringify({
      env: {
        ANTHROPIC_AUTH_TOKEN: 'global-token-v2',
        ANTHROPIC_BASE_URL: 'https://provider-2.example',
      },
    }));
    installHook('claude-code', config, hookCommand);
    settings = JSON.parse(readFileSync(configPath, 'utf-8'));
    expect(settings.env.ANTHROPIC_AUTH_TOKEN).toBe('global-token-v2');
    expect(settings.env.ANTHROPIC_BASE_URL).toBe('https://provider-2.example');
    expect(settings.env.BOT_LOCAL_ONLY).toBe('preserved');

    // Shared deletions are authoritative on the next cold spawn, while keys
    // that only ever existed in the per-bot file remain untouched.
    writeFileSync(globalPath, JSON.stringify({ env: {} }));
    installHook('claude-code', config, hookCommand);
    settings = JSON.parse(readFileSync(configPath, 'utf-8'));
    expect(settings.env.ANTHROPIC_AUTH_TOKEN).toBeUndefined();
    expect(settings.env.ANTHROPIC_BASE_URL).toBeUndefined();
    expect(settings.env.BOT_LOCAL_ONLY).toBe('preserved');
    expect(statSync(`${configPath}.botmux-inherited-env.json`).mode & 0o777).toBe(0o600);
  });

  it('credential-source mode excludes auth keys from the inherited env and scrubs stale ones', () => {
    const globalPath = join(tmpDir, '.claude-global', 'settings.json');
    mkdirSync(join(tmpDir, '.claude-global'), { recursive: true });
    mkdirSync(join(tmpDir, '.claude'), { recursive: true });
    writeFileSync(globalPath, JSON.stringify({
      env: { ANTHROPIC_API_KEY: 'shared-key', ANTHROPIC_AUTH_TOKEN: 'shared-token', HTTPS_PROXY: 'http://proxy.example' },
    }));
    // Previously inherited (before the bot got its own account) + a local one.
    writeFileSync(configPath, JSON.stringify({ env: { ANTHROPIC_AUTH_TOKEN: 'old-inherited', CLAUDE_CODE_OAUTH_TOKEN: 'local', KEEP: '1' } }));
    installHook('claude-code', {
      configPath,
      format: 'claude-settings' as const,
      inheritClaudeEnvFrom: globalPath,
      inheritClaudeEnvExclude: ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN'],
    }, hookCommand);
    const settings = JSON.parse(readFileSync(configPath, 'utf-8'));
    expect(settings.env).toEqual({ KEEP: '1', HTTPS_PROXY: 'http://proxy.example' });
    // Excluded keys are not recorded as inherited-from-shared.
    const state = JSON.parse(readFileSync(`${configPath}.botmux-inherited-env.json`, 'utf-8'));
    expect(state.keys).toEqual(['HTTPS_PROXY']);
  });

  it('(c2) 已有同 hookCommand 的 PreToolUse entry 不会重复追加', () => {
    // 第一次安装
    installHook('claude-code', { configPath, format: 'claude-settings' }, hookCommand);
    const afterFirst = JSON.parse(readFileSync(configPath, 'utf-8'));
    const countFirst = (afterFirst.hooks?.PreToolUse ?? []).filter((g: any) =>
      g.hooks?.some((e: any) => e.command === hookCommand),
    ).length;

    // 第二次安装（幂等）
    installHook('claude-code', { configPath, format: 'claude-settings' }, hookCommand);
    const afterSecond = JSON.parse(readFileSync(configPath, 'utf-8'));
    const countSecond = (afterSecond.hooks?.PreToolUse ?? []).filter((g: any) =>
      g.hooks?.some((e: any) => e.command === hookCommand),
    ).length;

    expect(countFirst).toBe(1);
    expect(countSecond).toBe(1); // 不重复
  });

  it('(c3) 不同安装路径的旧 botmux hook 在重装时被去重（避免双卡）', () => {
    // 模拟 dev 源码安装残留的 hook，命令路径与本次 npm-global 安装不同
    const devCommand =
      '"/home/user/.local/share/fnm/.../bin/node" "/workspace/botmux/dist/cli.js" hook claude-code';
    const existing = {
      hooks: {
        PreToolUse: [
          {
            matcher: 'AskUserQuestion',
            hooks: [{ type: 'command', command: devCommand, timeout: 86400 }],
          },
        ],
      },
    };
    mkdirSync(join(tmpDir, '.claude'), { recursive: true });
    writeFileSync(configPath, JSON.stringify(existing, null, 2) + '\n', 'utf-8');

    // 用另一安装路径的 hookCommand 重装
    installHook('claude-code', { configPath, format: 'claude-settings' }, hookCommand);

    const settings = JSON.parse(readFileSync(configPath, 'utf-8'));
    const groups: any[] = settings.hooks?.PreToolUse ?? [];
    // 旧 dev 路径 hook 应被结构化识别并移除，只留下本次安装的一条
    const askGroups = groups.filter((g) => g.matcher === 'AskUserQuestion');
    expect(askGroups.length).toBe(1);
    expect(askGroups[0].hooks.some((e: any) => e.command === devCommand)).toBe(false);
    expect(askGroups[0].hooks.some((e: any) => e.command === hookCommand)).toBe(true);
  });

  it('(d) 旧 PermissionRequest botmux entry 收敛为唯一的权限确认桥 entry，并补上 PreToolUse', () => {
    const existing = {
      hooks: {
        PermissionRequest: [
          {
            matcher: '*',
            hooks: [{ type: 'command', command: hookCommand, timeout: 86400 }],
          },
          {
            matcher: 'Bash',
            hooks: [{ type: 'command', command: '/usr/bin/other-permission-hook' }],
          },
        ],
      },
    };
    mkdirSync(join(tmpDir, '.claude'), { recursive: true });
    writeFileSync(configPath, JSON.stringify(existing, null, 2) + '\n', 'utf-8');

    installHook('claude-code', { configPath, format: 'claude-settings' }, hookCommand);

    const settings = JSON.parse(readFileSync(configPath, 'utf-8'));
    const permGroups: any[] = settings.hooks?.PermissionRequest ?? [];
    const botmuxPermGroups = permGroups.filter((g) => g.hooks?.some((e: any) => e.command === hookCommand));
    // 旧的 matcher='*'/timeout 86400 条目被替换成唯一一条：无 matcher、timeout 900
    expect(botmuxPermGroups).toEqual([{ hooks: [{ type: 'command', command: hookCommand, timeout: 900 }] }]);
    expect(permGroups.some((g) => g.hooks?.some((e: any) => e.command === '/usr/bin/other-permission-hook'))).toBe(true);

    const preToolGroups: any[] = settings.hooks?.PreToolUse ?? [];
    expect(preToolGroups.some((g) => g.matcher === 'AskUserQuestion' && g.hooks?.some((e: any) => e.command === hookCommand))).toBe(true);
  });

  it('(e) 权限确认桥 entry 重复安装保持幂等（只一条，文件内容不变）', () => {
    installHook('claude-code', { configPath, format: 'claude-settings' }, hookCommand);
    const first = readFileSync(configPath, 'utf-8');
    installHook('claude-code', { configPath, format: 'claude-settings' }, hookCommand);
    expect(readFileSync(configPath, 'utf-8')).toBe(first);
    const settings = JSON.parse(first);
    expect(settings.hooks.PermissionRequest).toEqual([
      { hooks: [{ type: 'command', command: hookCommand, timeout: 900 }] },
    ]);
  });
});

// ─── codex-hooks 格式 ──────────────────────────────────────────────────────────

describe('installHook — codex-hooks', () => {
  let tmpDir: string;
  let configPath: string;
  const promptCommand = '/usr/bin/node /first/cli.js user-prompt-hook';
  const watchGroup = {
    matcher: '*',
    hooks: [{ type: 'command', command: '/home/u/.botmux/bin/botmux codex-watch-hook', timeout: 10 }],
  };
  const userGroup = { hooks: [{ type: 'command', command: '/usr/bin/my-own-codex-hook' }] };

  beforeEach(() => {
    tmpDir = makeTmpDir();
    configPath = join(tmpDir, '.codex', 'hooks.json');
    mkdirSync(join(tmpDir, '.codex'), { recursive: true });
    writeFileSync(configPath, JSON.stringify({
      hooks: { UserPromptSubmit: [watchGroup, userGroup], Stop: [watchGroup] },
      unrelated: { kept: true },
    }));
  });

  it('与 codex-watch-hook、Stop 和用户 hook 共存，换 checkout 幂等替换', () => {
    const hookInstall = { configPath, format: 'codex-hooks' as const, userPromptSubmitCommand: promptCommand };
    expect(hasInstalledPromptHook(hookInstall)).toBe(false);
    installHook('codex', hookInstall, '/usr/bin/node /first/cli.js hook codex');
    installHook('codex', {
      ...hookInstall,
      userPromptSubmitCommand: '/opt/botmux/bin/botmux user-prompt-hook',
    }, '/opt/botmux/bin/botmux hook codex');

    const doc = JSON.parse(readFileSync(configPath, 'utf8'));
    expect(doc.unrelated).toEqual({ kept: true });
    expect(doc.hooks.Stop).toEqual([watchGroup]);
    expect(doc.hooks.UserPromptSubmit).toContainEqual(watchGroup);
    expect(doc.hooks.UserPromptSubmit).toContainEqual(userGroup);
    const botmuxPromptGroups = doc.hooks.UserPromptSubmit.filter((group: any) =>
      group.hooks?.some((entry: any) => entry.command?.endsWith('user-prompt-hook')));
    expect(botmuxPromptGroups).toHaveLength(1);
    expect(botmuxPromptGroups[0].hooks[0].command).toMatch(/ \/opt\/botmux\/bin\/botmux user-prompt-hook$/);
    expect(hasInstalledPromptHook(hookInstall)).toBe(true);
    expect(statSync(configPath).mode & 0o777).toBe(0o600);
  });

  it('混合 matcher group 只移除 Botmux 条目，保留 notifier 与用户命令', () => {
    const mixed = {
      matcher: 'keep-this-matcher',
      hooks: [
        { type: 'command', command: '/usr/bin/node /old/cli.js user-prompt-hook', timeout: 10 },
        { type: 'command', command: '/home/u/.botmux/bin/botmux codex-watch-hook', timeout: 10 },
        { type: 'command', command: '/usr/bin/operator-owned-hook', timeout: 30 },
      ],
    };
    writeFileSync(configPath, JSON.stringify({ hooks: { UserPromptSubmit: [mixed] } }));
    installHook('codex', {
      configPath, format: 'codex-hooks', userPromptSubmitCommand: promptCommand,
    }, '/usr/bin/node /first/cli.js hook codex');
    const groups = JSON.parse(readFileSync(configPath, 'utf8')).hooks.UserPromptSubmit;
    expect(groups[0].matcher).toBe('keep-this-matcher');
    expect(groups[0].hooks).toEqual([
      { type: 'command', command: '/home/u/.botmux/bin/botmux codex-watch-hook', timeout: 10 },
      { type: 'command', command: '/usr/bin/operator-owned-hook', timeout: 30 },
    ]);
    expect(groups).toHaveLength(2);
    expect(hasInstalledPromptHook({
      configPath, format: 'codex-hooks', userPromptSubmitCommand: promptCommand,
    })).toBe(true);
  });

  it('压缩后补回规则的 hook 只在 compact 时触发，换 checkout 幂等替换，不动用户自己的 SessionStart', () => {
    writeFileSync(configPath, JSON.stringify({ hooks: { SessionStart: [userGroup] } }));
    const install = (command: string) => installHook('codex', {
      configPath, format: 'codex-hooks', userPromptSubmitCommand: command,
    }, `${command} codex`);
    install(promptCommand);
    install('/opt/botmux/bin/botmux user-prompt-hook');
    const installed = readFileSync(configPath, 'utf8');
    const groups = JSON.parse(installed).hooks.SessionStart;
    expect(groups).toHaveLength(2);
    expect(groups).toContainEqual(userGroup);
    expect(groups.find((group: any) => group.matcher === 'compact')?.hooks[0].command)
      .toMatch(/ \/opt\/botmux\/bin\/botmux user-prompt-hook$/);
    install('/opt/botmux/bin/botmux user-prompt-hook');
    expect(readFileSync(configPath, 'utf8')).toBe(installed);
  });

  it('命令跑起来能说出自己装在哪个文件', () => {
    const script = join(tmpDir, 'cli.js');
    writeFileSync(script, 'process.stdout.write(process.env.BOTMUX_CODEX_HOOKS_FILE ?? "")');
    const userPromptSubmitCommand = `${JSON.stringify(process.execPath)} ${JSON.stringify(script)} user-prompt-hook`;
    const commandsIn = (path: string) => {
      mkdirSync(dirname(path), { recursive: true });
      installHook('codex', { configPath: path, format: 'codex-hooks', userPromptSubmitCommand }, 'botmux hook codex');
      const { hooks } = JSON.parse(readFileSync(path, 'utf8'));
      return ['UserPromptSubmit', 'SessionStart'].map(event => hooks[event].at(-1).hooks[0].command as string);
    };
    const quoted = join(tmpDir, `it's a bot`, 'hooks.json');
    for (const path of [configPath, quoted]) {
      for (const command of commandsIn(path)) {
        expect(execFileSync('sh', ['-c', command], { encoding: 'utf8' })).toBe(path);
      }
    }
    // Windows 的 shell 不支持 `A=b 命令`。
    vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');
    try {
      expect(commandsIn(quoted)).toEqual([userPromptSubmitCommand, userPromptSubmitCommand]);
    } finally {
      vi.restoreAllMocks();
    }
  });

  it.each(['UserPromptSubmit', 'SessionStart'])('%s 不是数组时整个文件保持原样', eventName => {
    const original = JSON.stringify({ hooks: { [eventName]: { broken: true } } });
    writeFileSync(configPath, original);
    installHook('codex', {
      configPath, format: 'codex-hooks', userPromptSubmitCommand: promptCommand,
    }, '/usr/bin/node /first/cli.js hook codex');
    expect(readFileSync(configPath, 'utf8')).toBe(original);
  });

  it('只有装了压缩 hook 的配置才算能补回规则；旧版本装的配置仍可用于每轮注入', () => {
    const hookInstall = { configPath, format: 'codex-hooks' as const, userPromptSubmitCommand: promptCommand };
    installHook('codex', hookInstall, '/usr/bin/node /first/cli.js hook codex');
    expect(hasInstalledSessionRulesHookCached(configPath)).toBe(true);

    const doc = JSON.parse(readFileSync(configPath, 'utf8'));
    delete doc.hooks.SessionStart;
    writeFileSync(configPath, JSON.stringify(doc));
    expect(hasInstalledPromptHookCached(configPath)).toBe(true);
    expect(hasInstalledSessionRulesHookCached(configPath)).toBe(false);

    writeFileSync(configPath, JSON.stringify({ hooks: {} }));
    expect(hasInstalledSessionRulesHookCached(configPath)).toBe(false);
  });

  it.each(['startup', 'resume', '*', 'startup|resume', undefined])('botmux 的 SessionStart 挂在 matcher=%s 上时不算能补回规则', matcher => {
    installHook('codex', { configPath, format: 'codex-hooks', userPromptSubmitCommand: promptCommand }, '/usr/bin/node /first/cli.js hook codex');
    const doc = JSON.parse(readFileSync(configPath, 'utf8'));
    const { hooks } = doc.hooks.SessionStart[0];
    // 用户自己的 compact 组不能替它作数。
    doc.hooks.SessionStart = [{ ...(matcher === undefined ? {} : { matcher }), hooks },
      { matcher: 'compact', hooks: [{ type: 'command', command: 'echo user' }] }];
    writeFileSync(configPath, JSON.stringify(doc));
    expect(hasInstalledPromptHookCached(configPath)).toBe(true);
    expect(hasInstalledSessionRulesHookCached(configPath)).toBe(false);
  });

  it('损坏的 hooks.json 不被覆盖，preflight fail-closed', () => {
    writeFileSync(configPath, '{not-json');
    installHook('codex', {
      configPath, format: 'codex-hooks', userPromptSubmitCommand: promptCommand,
    }, '/usr/bin/node /first/cli.js hook codex');
    expect(readFileSync(configPath, 'utf8')).toBe('{not-json');
    expect(hasInstalledPromptHook({
      configPath, format: 'codex-hooks', userPromptSubmitCommand: promptCommand,
    })).toBe(false);
  });
});

// ─── opencode-plugin 格式 ─────────────────────────────────────────────────────

describe('installHook — opencode-plugin', () => {
  let tmpDir: string;
  let configPath: string;
  // 注意：opencode-plugin 路径下 installHook 会忽略传入的 hookCommand 字符串，
  // 改用 hookCommandParts('opencode') 自行解析 argv（见 P1.2 修复）。这里传个占位即可。
  const hookCommand = '/usr/bin/node /path/to/cli.js hook opencode';

  beforeEach(() => {
    tmpDir = makeTmpDir();
    configPath = join(tmpDir, '.config', 'opencode', 'plugin', 'botmux-ask.js');
  });

  it('插件用 argv 形式 spawn(cmd, args)，不拆 shell 字符串（Codex P1.2 回归）', () => {
    installHook('opencode', { configPath, format: 'opencode-plugin' }, hookCommand);
    const content = readFileSync(configPath, 'utf-8');

    // 监听 question.asked 事件并经 event 钩子拦截（OpenCode 插件无专用 question 钩子）
    expect(content).toContain('question.asked');
    expect(content).toContain('event:');
    // 插件导出必须是「函数」（OpenCode 要求；导出对象会报 "Plugin export is not a function"）
    expect(content).toContain('export const BotmuxAsk = async');
    // 异步 spawn（绝不能用 spawnSync 同步阻塞 OpenCode 单线程事件总线）
    expect(content).toContain('spawn(');
    expect(content).not.toContain('spawnSync(');
    // 答案 POST 回 OpenCode 的 reply 端点解阻塞
    expect(content).toContain('/question/');
    expect(content).toContain('/reply');
    // args 以 JSON 数组嵌入，包含当前运行时的 CLI 入口、hook 子命令与 cliId。
    const args = extractEmbeddedArgs(content);
    expect(args).toContain('hook');
    expect(args).toContain('opencode');
    expect(hasCliEntry(args)).toBe(true);
    // 绝不能再出现「把带引号命令字符串 .split(" ")」的旧写法
    expect(content).not.toContain('.split(');
    expect(content).not.toContain('parts[0]');
  });

  it('幂等——二次调用后文件内容与第一次完全相同', () => {
    installHook('opencode', { configPath, format: 'opencode-plugin' }, hookCommand);
    const afterFirst = readFileSync(configPath, 'utf-8');

    installHook('opencode', { configPath, format: 'opencode-plugin' }, hookCommand);
    const afterSecond = readFileSync(configPath, 'utf-8');

    expect(afterSecond).toBe(afterFirst);
  });
});

// ─── opencode2-plugin 格式（OpenCode 2.0 新插件 API）─────────────────────────

describe('installHook — opencode2-plugin', () => {
  let tmpDir: string;
  let configPath: string;
  const hookCommand = '/usr/bin/node /path/to/cli.js hook opencode2';

  beforeEach(() => {
    tmpDir = makeTmpDir();
    configPath = join(tmpDir, '.config', 'opencode', 'plugins', 'botmux-ask.js');
  });

  it('V2 插件：default export { id, setup }，事件走 ctx.event.subscribe() 异步迭代流', () => {
    installHook('opencode2', { configPath, format: 'opencode2-plugin' }, hookCommand);
    const content = readFileSync(configPath, 'utf-8');

    // V2 插件契约：default export 必须是对象（V1 的函数导出会被 V2 loader 拒绝）
    expect(content).toContain('export default {');
    expect(content).toContain('id: "botmux.ask"');
    expect(content).toContain('setup: async (ctx) =>');
    expect(content).not.toContain('export const BotmuxAsk = async');
    // 事件流 API（回调式 subscribe 会被静默忽略）
    expect(content).toContain('ctx.event.subscribe()');
    expect(content).toContain('for await (const ev of iterator)');
    expect(content).toContain('question.asked');
    // 异步 spawn（绝不能用 spawnSync 同步阻塞服务端）
    expect(content).toContain('spawn(');
    expect(content).not.toContain('spawnSync(');
    // session-scoped 新 reply 端点（V1 的 /question/{id}/reply 在 V2 是 404）
    expect(content).toContain('/api/session/');
    expect(content).toContain('/question/');
    expect(content).toContain('/reply');
    expect(content).not.toContain('/question/" + id + "/reply');
    // 注册文件发现 + Basic auth + 多 worktree 路由头
    expect(content).toContain('service.json');
    expect(content).toContain('x-opencode-directory');
    expect(content).toContain('"opencode:"');
    // args 以 JSON 数组嵌入，包含当前运行时的 CLI 入口、hook 子命令与 cliId。
    const args = extractEmbeddedArgs(content);
    expect(args).toContain('hook');
    expect(args).toContain('opencode2');
    expect(hasCliEntry(args)).toBe(true);
    expect(content).not.toContain('.split(');
  });

  it('幂等——二次调用后文件内容与第一次完全相同', () => {
    installHook('opencode2', { configPath, format: 'opencode2-plugin' }, hookCommand);
    const afterFirst = readFileSync(configPath, 'utf-8');

    installHook('opencode2', { configPath, format: 'opencode2-plugin' }, hookCommand);
    const afterSecond = readFileSync(configPath, 'utf-8');

    expect(afterSecond).toBe(afterFirst);
  });
});

// ─── TRAE legacy hook cleanup ────────────────────────────────────────────────

describe('cleanupTraexAskHooks', () => {
  let tmpDir: string;
  let configPath: string;

  beforeEach(() => {
    tmpDir = makeTmpDir();
    configPath = join(tmpDir, '.trae', 'hooks.json');
  });

  it('removes only legacy botmux TraeX ask hooks and preserves unrelated hooks', () => {
    const existing = {
      version: 1,
      hooks: {
        UserPromptSubmit: [{ hooks: [{ type: 'command', command: 'era-cli ... UserPromptSubmit' }] }],
        PostToolUse: [{ matcher: '*', hooks: [{ type: 'command', command: 'era-cli ... PostToolUse' }] }],
        Stop: [{ hooks: [{ type: 'command', command: 'era-cli ... Stop' }] }],
        PreToolUse: [
          {
            matcher: '^(AskUserQuestion|request_user_input)$',
            hooks: [
              { type: 'command', command: '/repo/dist/cli.js hook traex' },
              { type: 'command', command: 'era-cli ... PreToolUse' },
            ],
          },
        ],
        PermissionRequest: [
          { hooks: [{ type: 'command', command: '/opt/botmux/dist/cli.js hook traex' }] },
        ],
      },
    };
    mkdirSync(join(tmpDir, '.trae'), { recursive: true });
    writeFileSync(configPath, JSON.stringify(existing, null, 2) + '\n', 'utf-8');

    cleanupTraexAskHooks([configPath]);

    const settings = JSON.parse(readFileSync(configPath, 'utf-8'));
    expect(settings.version).toBe(1);
    expect(settings.hooks.UserPromptSubmit[0].hooks[0].command).toContain('UserPromptSubmit');
    expect(settings.hooks.PostToolUse[0].hooks[0].command).toContain('PostToolUse');
    expect(settings.hooks.Stop[0].hooks[0].command).toContain('Stop');
    expect(settings.hooks.PreToolUse).toEqual([
      {
        matcher: '^(AskUserQuestion|request_user_input)$',
        hooks: [{ type: 'command', command: 'era-cli ... PreToolUse' }],
      },
    ]);
    expect(settings.hooks.PermissionRequest).toBeUndefined();
  });

  it('ignores malformed hook groups instead of blocking daemon startup', () => {
    const existing = {
      hooks: {
        PreToolUse: 'not-an-array',
        PermissionRequest: [{ hooks: [null, { type: 'command', command: 'not-botmux' }] }],
      },
    };
    mkdirSync(join(tmpDir, '.trae'), { recursive: true });
    writeFileSync(configPath, JSON.stringify(existing, null, 2) + '\n', 'utf-8');

    expect(() => cleanupTraexAskHooks([configPath])).not.toThrow();
    expect(JSON.parse(readFileSync(configPath, 'utf-8'))).toEqual(existing);
  });
});

const OPENCODE_PLUGIN_CASES = [
  { label: 'V1 (opencode-plugin)', cliId: 'opencode', format: 'opencode-plugin' as const },
  { label: 'V2 (opencode2-plugin)', cliId: 'opencode', format: 'opencode2-plugin' as const },
];

/**
 * The generated plugins must not reach a loopback service through the global
 * `fetch`, and — the part a `toContain` check cannot see — the helper they call
 * has to actually EXIST in each generated file.
 *
 * WHY THIS IS EXECUTED, NOT GREPPED: the helper was first interpolated into the
 * V2 template only, while BOTH templates had their call switched over. The V1
 * plugin then died with `ReferenceError: loopbackSafeFetch is not defined` on its
 * fallback path — and every source-contains assertion stayed green, because the
 * call site is present in both. "Changed the call, forgot the definition" is the
 * characteristic generated-template defect, so these tests import the emitted
 * file and run the function.
 *
 * The plugins run inside OpenCode's Bun process, where `fetch` auto-uses
 * `$http_proxy` and `no_proxy` is literal-match only. For the V2 reply path that
 * also means the Basic password from the registration file would be handed to the
 * corporate proxy, not just a failed reply.
 */
describe('generated OpenCode plugins — loopback requests bypass the proxy', () => {
  for (const { label, cliId, format } of OPENCODE_PLUGIN_CASES) {
    it(`${label}: defines loopbackSafeFetch wherever it is called`, () => {
      const dir = makeTmpDir();
      const configPath = join(dir, 'plugin', 'botmux-ask.js');
      installHook(cliId, { configPath, format }, '/usr/bin/node /x/cli.js hook opencode');
      const src = readFileSync(configPath, 'utf-8');
      // A call without a definition is the defect; assert on the PAIR.
      const calls = (src.match(/loopbackSafeFetch\(/g) ?? []).length;
      const defs = (src.match(/(?:async\s+)?function\s+loopbackSafeFetch\b/g) ?? []).length;
      expect(calls).toBeGreaterThan(0);
      expect(defs).toBe(1);
      // And it must be built on node:http — that is the whole point.
      expect(src).toContain("await import(\"node:http\")");
      expect(src).toContain('isLiteralLoopback');
    });

    it(`${label}: the emitted helper RUNS and reaches a loopback server directly`, async () => {
      const dir = makeTmpDir();
      const configPath = join(dir, 'plugin', 'botmux-ask.js');
      installHook(cliId, { configPath, format }, '/usr/bin/node /x/cli.js hook opencode');
      const src = readFileSync(configPath, 'utf-8');

      // Pull just the two helper functions out of the generated file and evaluate
      // them. Importing the whole plugin would start its OpenCode wiring; this
      // still executes the REAL emitted text, which is what the guard is about.
      const from = src.indexOf('function isLiteralLoopback');
      expect(from).toBeGreaterThan(-1);
      const to = src.indexOf('\n}', src.indexOf('function loopbackSafeFetch'));
      expect(to).toBeGreaterThan(from);
      const helperSrc = src.slice(from, to + 2);

      const { createServer } = await import('node:http');
      const servers: import('node:http').Server[] = [];
      try {
        let direct = 0;
        const server = createServer((_q, r) => {
          direct++;
          r.writeHead(200, { 'content-type': 'application/json' });
          r.end('{"ok":true}');
        });
        servers.push(server);
        await new Promise<void>(res => server.listen(0, '127.0.0.1', () => res()));
        const port = (server.address() as { port: number }).port;

        // `new Function` has no dynamic-import callback, so the generated
        // `await import("node:http")` cannot resolve inside it. Hand the module in
        // through a local `import` binding instead of rewriting the emitted text —
        // the body under test stays byte-for-byte what we ship.
        const nodeHttp = await import('node:http');
        // eslint-disable-next-line no-new-func
        const make = new Function('__import', `const _i = __import; ${helperSrc.replace(/await import\("node:http"\)/g, '_i("node:http")')}\nreturn { isLiteralLoopback, loopbackSafeFetch };`);
        const { isLiteralLoopback, loopbackSafeFetch } = make(
          (spec: string) => (spec === 'node:http' ? nodeHttp : (() => { throw new Error(`unexpected import ${spec}`); })()),
        ) as {
          isLiteralLoopback: (u: string) => boolean;
          loopbackSafeFetch: (u: string, i?: unknown) => Promise<{ ok: boolean; status: number; text: () => Promise<string> }>;
        };

        // Classification: loopback vs remote (remote must keep the native fetch).
        expect(isLiteralLoopback(`http://127.0.0.1:${port}/x`)).toBe(true);
        expect(isLiteralLoopback('http://localhost:1/x')).toBe(true);
        expect(isLiteralLoopback('https://api.example.com/x')).toBe(false);

        const res = await loopbackSafeFetch(`http://127.0.0.1:${port}/api/x`, {
          method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}',
        });
        expect(res.ok).toBe(true);
        expect(res.status).toBe(200);
        expect(await res.text()).toBe('{"ok":true}');
        expect(direct).toBe(1);
      } finally {
        await Promise.all(servers.splice(0).map(s => new Promise<void>(r => s.close(() => r()))));
      }
    });
  }
});

/**
 * A hook that dies before reading its stdin (crashes at startup, gets killed)
 * turns the plugin's pending stdin write into EPIPE. The plugin runs inside
 * OpenCode's own process, so an unhandled stream error there takes OpenCode down;
 * the ask must fall back to passthrough instead. Executed rather than grepped for
 * the reason given above: the guard has to exist in BOTH emitted templates.
 */
describe('generated OpenCode plugins — a hook that exits before reading stdin', () => {
  for (const { label, cliId, format } of OPENCODE_PLUGIN_CASES) {
    it(`${label}: askBotmux resolves passthrough instead of throwing EPIPE`, async () => {
      const dir = makeTmpDir();
      const configPath = join(dir, 'plugin', 'botmux-ask.js');
      installHook(cliId, { configPath, format }, '/usr/bin/node /x/cli.js hook opencode');
      const src = readFileSync(configPath, 'utf-8');
      const from = src.indexOf('function askBotmux');
      expect(from).toBeGreaterThan(-1);
      const askSrc = src.slice(from, src.indexOf('\n}', from) + 2);

      const hook = join(dir, 'hook.mjs');
      writeFileSync(hook, 'process.exit(7);\n');
      const { spawn } = await import('node:child_process');
      // eslint-disable-next-line no-new-func
      const askBotmux = new Function('spawn', 'CMD', 'ARGS', `${askSrc}\nreturn askBotmux;`)(
        spawn, process.execPath, [hook],
      ) as (payload: string) => Promise<string>;
      // Larger than the pipe buffer, so the write is still pending when the hook exits.
      await expect(askBotmux(JSON.stringify({ text: 'x'.repeat(256 * 1024) }))).resolves.toBe('');
    });
  }
});

// ─── zcode-hooks 格式 ─────────────────────────────────────────────────────────
//
// ZCode 的生命周期 hook 是它拿到 native session id 与提交回执的唯一途径。
// 没有它：每条消息都误报 submit_unconfirmed（PTY 里其实已经执行），换绑/重启
// 时还会丢失精确 resume 能力。所以这里的合并语义必须是「只增删自己的条目」。

describe('installHook — zcode-hooks', () => {
  const install = (configPath: string) => installHook(
    'zcode',
    { configPath, format: 'zcode-hooks' },
    'node /path/to/dist/cli.js hook zcode',
  );

  it('registers all three lifecycle events and enables hooks', () => {
    const dir = makeTmpDir();
    const configPath = join(dir, 'config.json');
    install(configPath);
    const doc = JSON.parse(readFileSync(configPath, 'utf8'));
    expect(doc.hooks.enabled).toBe(true);
    for (const event of ['SessionStart', 'UserPromptSubmit', 'Stop']) {
      const groups = doc.hooks.events[event];
      expect(Array.isArray(groups)).toBe(true);
      const entry = groups.flatMap((g: any) => g.hooks)[0];
      expect(entry.type).toBe('process');
      expect(entry.args).toContain('zcode-session-hook');
      expect(entry.timeoutMs).toBe(3000);
    }
  });

  it('is idempotent — no duplicated hook groups, no mtime churn', () => {
    const dir = makeTmpDir();
    const configPath = join(dir, 'config.json');
    install(configPath);
    const first = readFileSync(configPath, 'utf8');
    const before = statSync(configPath).mtimeMs;
    install(configPath);
    expect(readFileSync(configPath, 'utf8')).toBe(first);
    expect(statSync(configPath).mtimeMs).toBe(before);
    const doc = JSON.parse(first);
    expect(doc.hooks.events.UserPromptSubmit).toHaveLength(1);
  });

  // 真实场景：用户自己的 ZCode 已经在 config.json 里配了别的 hook / 别的顶层键。
  it('merges — foreign hooks and unrelated top-level keys survive', () => {
    const dir = makeTmpDir();
    const configPath = join(dir, 'config.json');
    writeFileSync(configPath, JSON.stringify({
      mcp: { servers: { keep: { command: 'x' } } },
      hooks: {
        enabled: true,
        events: {
          PreToolUse: [{ hooks: [{ type: 'process', command: '/usr/bin/other-hook', args: [] }] }],
          Stop: [{ hooks: [{ type: 'process', command: '/usr/bin/user-stop', args: [] }] }],
        },
      },
    }, null, 2));
    install(configPath);
    const doc = JSON.parse(readFileSync(configPath, 'utf8'));
    expect(doc.mcp.servers.keep.command).toBe('x');
    expect(doc.hooks.events.PreToolUse).toHaveLength(1);
    const stopHooks = doc.hooks.events.Stop.flatMap((g: any) => g.hooks);
    // 用户的 Stop hook 保留，我们的追加；不是覆盖掉用户那条。
    expect(stopHooks.some((h: any) => h.command === '/usr/bin/user-stop')).toBe(true);
    expect(stopHooks.some((h: any) => h.args?.includes('zcode-session-hook'))).toBe(true);
  });

  // 手工装过的旧配置指向 .mjs 文件；升级后必须被替换，否则会同时留两条、每次都跑两遍。
  it('replaces a hand-installed legacy .mjs bridge entry', () => {
    const dir = makeTmpDir();
    const configPath = join(dir, 'config.json');
    writeFileSync(configPath, JSON.stringify({
      hooks: { enabled: true, events: { UserPromptSubmit: [{ hooks: [
        { type: 'process', command: '/usr/bin/node', args: ['/home/u/.botmux/bin/zcode-session-hook.mjs'], timeoutMs: 3000 },
      ] }] } },
    }));
    install(configPath);
    const doc = JSON.parse(readFileSync(configPath, 'utf8'));
    const hooks = doc.hooks.events.UserPromptSubmit.flatMap((g: any) => g.hooks);
    expect(hooks).toHaveLength(1);
    expect(hooks[0].args).toContain('zcode-session-hook');
    expect(hooks[0].args).not.toContain('/home/u/.botmux/bin/zcode-session-hook.mjs');
    expect(hasCliEntry(hooks[0].args)).toBe(true);
  });

  // 旧手工装法的另一种形态：`type: 'command'`，command 直接就是 .mjs 路径。
  // 只认 `process` 会让它活下来，与我们的新条目并存、每次事件跑两遍。
  it('replaces a legacy bare-command bridge entry', () => {
    const dir = makeTmpDir();
    const configPath = join(dir, 'config.json');
    writeFileSync(configPath, JSON.stringify({
      hooks: { enabled: true, events: { Stop: [{ hooks: [
        { type: 'command', command: '/home/u/.botmux/bin/zcode-session-hook.mjs', timeoutMs: 3000 },
      ] }] } },
    }));
    install(configPath);
    const doc = JSON.parse(readFileSync(configPath, 'utf8'));
    const hooks = doc.hooks.events.Stop.flatMap((g: any) => g.hooks);
    expect(hooks).toHaveLength(1);
    expect(hooks[0].type).toBe('process');
    expect(hooks[0].command).not.toBe('/home/u/.botmux/bin/zcode-session-hook.mjs');
    expect(hooks[0].args).toContain('zcode-session-hook');
    expect(hasCliEntry(hooks[0].args)).toBe(true);
  });

  // 用户显式关掉了 hooks（他自己的其它 hook 也靠这个开关），不能被我们悄悄打开。
  it('respects an explicit hooks.enabled: false', () => {
    const dir = makeTmpDir();
    const configPath = join(dir, 'config.json');
    writeFileSync(configPath, JSON.stringify({ hooks: { enabled: false } }));
    install(configPath);
    const doc = JSON.parse(readFileSync(configPath, 'utf8'));
    expect(doc.hooks.enabled).toBe(false);
    // 仍然注册事件：用户之后自己打开开关时无需重装。
    expect(doc.hooks.events.SessionStart.flatMap((g: any) => g.hooks)[0].args)
      .toContain('zcode-session-hook');
  });

  // 坏 JSON 时 readJsonFile 返回 null，若继续 `{...null, hooks}` 会把用户的
  // mcp / providers 等顶层配置整体抹掉。必须拒绝写入。
  it('refuses to overwrite a corrupt config file', () => {
    const dir = makeTmpDir();
    const configPath = join(dir, 'config.json');
    const corrupt = '{"mcp": {"servers": {"keep": {"command": "x"}}';
    writeFileSync(configPath, corrupt);
    install(configPath);
    expect(readFileSync(configPath, 'utf8')).toBe(corrupt);
  });
});

describe('hasInstalledPromptHookCached — negative cache avoidance and invalidation', () => {
  it('never caches false when settings.json is provisioned externally after first check', () => {
    const dir = makeTmpDir();
    const settingsPath = join(dir, 'settings.json');
    invalidatePromptHookPreflightCache(settingsPath);
    expect(hasInstalledPromptHookCached(settingsPath)).toBe(false);

    // Simulate worker subprocess provisioning <BOT_HOME>/claude/settings.json externally.
    writeFileSync(settingsPath, JSON.stringify({
      hooks: {
        UserPromptSubmit: [{
          hooks: [{ type: 'command', command: 'node /opt/botmux/dist/cli.js user-prompt-hook', timeout: 10 }],
        }],
      },
    }));

    expect(hasInstalledPromptHookCached(settingsPath)).toBe(true);
  });

  it('validates stat on cached true entries so external edits/removals and disableAllHooks fail closed immediately', () => {
    const dir = makeTmpDir();
    const settingsPath = join(dir, 'settings.json');
    installHook('claude-code', {
      configPath: settingsPath,
      format: 'claude-settings',
      userPromptSubmitCommand: 'node /opt/botmux/dist/cli.js user-prompt-hook',
    }, 'node /opt/botmux/dist/cli.js hook claude-code');

    expect(hasInstalledPromptHookCached(settingsPath)).toBe(true);
    // External overwrite removing hooks invalidates immediately via stat check (no 60s blind spot).
    writeFileSync(settingsPath, JSON.stringify({ hooks: {} }));
    expect(hasInstalledPromptHookCached(settingsPath)).toBe(false);

    // Re-install via installHook immediately restores true.
    installHook('claude-code', {
      configPath: settingsPath,
      format: 'claude-settings',
      userPromptSubmitCommand: 'node /opt/botmux/dist/cli.js user-prompt-hook',
    }, 'node /opt/botmux/dist/cli.js hook claude-code');
    expect(hasInstalledPromptHookCached(settingsPath)).toBe(true);

    // Explicit disableAllHooks: true must fail closed even when hook entry exists.
    const parsed = JSON.parse(readFileSync(settingsPath, 'utf8'));
    parsed.disableAllHooks = true;
    writeFileSync(settingsPath, JSON.stringify(parsed));
    invalidatePromptHookPreflightCache(settingsPath);
    expect(hasInstalledPromptHookCached(settingsPath)).toBe(false);
  });
});
