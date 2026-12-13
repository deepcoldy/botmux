import { describe, it, expect } from 'vitest';
import { spawnSync } from 'node:child_process';
import { buildReproduceCommand, selectReproduceLaunch, shouldCaptureSpawnReproduceCommand } from '../src/adapters/backend/reproduce-command.js';

// Dashboard「复现命令」跨后端准确性（codex review issue 1）。
describe('buildReproduceCommand', () => {
  const baseEnv = {
    SESSION_DATA_DIR: '/home/u/.botmux/data/s1',
    BOTMUX_SESSION_ID: 'sess-1',
    BOTMUX_LARK_APP_ID: 'cli_app',
    CLAUDE_CONFIG_DIR: '/home/u/.botmux/claude/cli_app',
    // 不在注入 allowlist 里的键不应出现：
    PATH: '/usr/bin:/bin',
    HOME: '/home/u',
  } as NodeJS.ProcessEnv;

  it('riff backend returns null (no local command — never fabricate one)', () => {
    expect(buildReproduceCommand({
      backendType: 'riff',
      bin: '/opt/claude',
      args: ['--session-id', 's1'],
      cwd: '/repo',
      env: baseEnv,
    })).toBeNull();
  });

  it('remote-runner backend returns null (provider protocol is not a local CLI command)', () => {
    expect(buildReproduceCommand({
      backendType: 'remote-runner',
      bin: '/opt/example/provider',
      args: [],
      cwd: '/repo',
      env: baseEnv,
    })).toBeNull();
  });

  it('empty bin returns null', () => {
    expect(buildReproduceCommand({
      backendType: 'pty',
      bin: '',
      args: [],
      env: baseEnv,
    })).toBeNull();
  });

  it('pty backend: cd + injected botmux env + bin + args, shell-quoted', () => {
    const cmd = buildReproduceCommand({
      backendType: 'pty',
      bin: '/opt/claude',
      args: ['--session-id', 's1', '--model', 'x'],
      cwd: '/repo path',
      env: baseEnv,
    })!;
    expect(cmd).toContain("cd '/repo path' &&");
    // 权威注入 env（BOTMUX keys）必须在，带引号：
    expect(cmd).toContain("SESSION_DATA_DIR='/home/u/.botmux/data/s1'");
    expect(cmd).toContain("BOTMUX_SESSION_ID='sess-1'");
    expect(cmd).toContain("CLAUDE_CONFIG_DIR='/home/u/.botmux/claude/cli_app'");
    // 非 allowlist 的 PATH/HOME 不应作为前缀注入（由用户 rcfile 提供）：
    expect(cmd).not.toContain("PATH='/usr/bin:/bin'");
    expect(cmd).not.toContain("HOME='/home/u'");
    // bin + args：
    expect(cmd).toContain("'/opt/claude' '--session-id' 's1' '--model' 'x'");
  });

  it('tmux backend also emits the authoritative injected env (parity with pty)', () => {
    const cmd = buildReproduceCommand({
      backendType: 'tmux',
      bin: '/opt/codex',
      args: ['resume'],
      cwd: '/repo',
      env: { ...baseEnv, CODEX_HOME: '/home/u/.botmux/codex/cli_app' },
    })!;
    expect(cmd).toContain("CODEX_HOME='/home/u/.botmux/codex/cli_app'");
    expect(cmd).toContain("'/opt/codex' 'resume'");
  });

  it.each(['pty', 'tmux'] as const)('%s reproduce command scrubs an ambient runtime binding from the repro child', backendType => {
    const cmd = buildReproduceCommand({
      backendType,
      bin: '/usr/bin/printenv',
      args: ['BOTMUX_RUNTIME_BINDING_ID'],
      env: { ...baseEnv, BOTMUX_RUNTIME_BINDING_ID: 'original-launch-binding' },
    })!;
    expect(cmd).toContain('/usr/bin/env -u BOTMUX_RUNTIME_BINDING_ID');
    expect(cmd).not.toContain("BOTMUX_RUNTIME_BINDING_ID='");
    expect(cmd).toContain("BOTMUX_SESSION_ID='sess-1'");

    const result = spawnSync('/bin/bash', ['-c', cmd], {
      env: { ...process.env, BOTMUX_RUNTIME_BINDING_ID: 'ambient-pane-binding' },
      encoding: 'utf8',
    });
    expect(result.error).toBeUndefined();
    expect(result.status).toBe(1);
    expect(result.stdout).toBe('');
  });

  it('per-bot injectEnv (provider creds) are included and quoted', () => {
    const cmd = buildReproduceCommand({
      backendType: 'pty',
      bin: '/opt/claude',
      args: [],
      env: baseEnv,
      injectEnv: { ANTHROPIC_API_KEY: 'sk-secret with space' },
    })!;
    expect(cmd).toContain("ANTHROPIC_API_KEY='sk-secret with space'");
  });

  it('single quotes in values are safely escaped for bash paste', () => {
    const cmd = buildReproduceCommand({
      backendType: 'pty',
      bin: '/opt/claude',
      args: ["it's"],
      env: {},
    })!;
    // ' → '\'' 序列
    expect(cmd).toContain("'it'\\''s'");
  });

  it('no cwd → command without leading cd', () => {
    const cmd = buildReproduceCommand({
      backendType: 'pty',
      bin: '/opt/claude',
      args: [],
      env: {},
    })!;
    expect(cmd.startsWith('cd ')).toBe(false);
    expect(cmd).toContain("'/opt/claude'");
  });

  // Regression: the Dashboard command used to be built from the PRE-scrub env,
  // so a demoted/fresh dsh-tui session's "copy & run" still carried the
  // launcher's resume markers and would resume another conversation. A bare
  // `KEY=VAL` prefix cannot REMOVE an exported value either, so removals must
  // be expressed through `env -u` — and the builder must not silently drop the
  // `-u` tokens (its old `eq <= 0` loop did exactly that).
  it('expresses unsetEnv as `env -u KEY` before the CLI', () => {
    const cmd = buildReproduceCommand({
      backendType: 'pty',
      bin: '/opt/dsh-tui',
      args: ['--patch=/tmp/p.json'],
      cwd: '/repo',
      env: baseEnv,
      unsetEnv: ['DSH_TUI_RESUME_SESSION', 'DSH_TUI_RESUME_BACKEND', 'DSH_TUI_RESUME_RETRY'],
    })!;
    expect(cmd).toContain(
      '/usr/bin/env -u DSH_TUI_RESUME_SESSION -u DSH_TUI_RESUME_BACKEND -u DSH_TUI_RESUME_RETRY',
    );
    // Removals are not assignments: no `KEY='value'` for any of them.
    expect(cmd).not.toContain("DSH_TUI_RESUME_SESSION='");
    // The CLI and its argv still follow the env prefix.
    expect(cmd).toContain("'/opt/dsh-tui' '--patch=/tmp/p.json'");
    // The authoritative botmux assignments are still present.
    expect(cmd).toContain("BOTMUX_SESSION_ID='sess-1'");
  });

  it('keeps the session-env lock: reserved names are not emitted as removals', () => {
    const cmd = buildReproduceCommand({
      backendType: 'pty',
      bin: '/opt/claude',
      args: [],
      env: baseEnv,
      unsetEnv: ['PATH', 'BOTMUX_SESSION_ID', 'LEAKED_TOKEN'],
    })!;
    expect(cmd).toContain('/usr/bin/env -u LEAKED_TOKEN');
    expect(cmd).not.toContain('-u PATH');
    expect(cmd).not.toContain('-u BOTMUX_SESSION_ID');
  });

  it('no unsetEnv → no env(1) indirection at all (unchanged command shape)', () => {
    const cmd = buildReproduceCommand({
      backendType: 'pty',
      bin: '/opt/claude',
      args: [],
      env: baseEnv,
    })!;
    expect(cmd).not.toContain('/usr/bin/env');
  });
});

// selectReproduceLaunch：复现命令的 bin/args 决策——绝不含 sandbox wrapper（codex P1）。
// 输入永远是**基础 CLI** bin/args（sandbox 包装前的快照）；此函数只决定是否套 wrapperCli。
describe('selectReproduceLaunch (never surfaces sandbox wrapper)', () => {
  const base = { baseBin: '/opt/claude', baseArgs: ['--session-id', 's1'] };

  it('Linux bwrap/sandbox on: returns the base CLI, never bwrap', () => {
    const r = selectReproduceLaunch({ ...base, sandboxOn: true });
    expect(r.bin).toBe('/opt/claude');
    expect(r.args).toEqual(['--session-id', 's1']);
    expect(r.bin).not.toContain('bwrap');
  });

  it('macOS Seatbelt (write sandbox, sandboxOn=false but bin was going to be sandbox-exec): base only', () => {
    // reproduce 决策只看 base 快照——不含 sandbox-exec -f，无论平台。
    const r = selectReproduceLaunch({ ...base, sandboxOn: false });
    expect(r.bin).toBe('/opt/claude');
    expect(r.args.join(' ')).not.toContain('sandbox-exec');
    expect(r.args.join(' ')).not.toContain('-f ');
  });

  it('wrapperCli set + sandbox off: returns wrapper form (aiden x claude ...)', () => {
    const r = selectReproduceLaunch({
      ...base,
      wrapperCli: 'aiden x claude',
      sandboxOn: false,
      binResolver: (b) => b,
    });
    expect(r.bin).toBe('aiden');
    // wrapper tokens 前置，基础 CLI args 跟随（aiden wrapper 会 strip 部分 unsafe args，
    // 但 --session-id 应保留）。
    expect(r.args[0]).toBe('x');
    expect(r.args).toContain('--session-id');
  });

  it('Forge x TraeX launch mode returns forge run with shell-quoted agent args', () => {
    const r = selectReproduceLaunch({
      baseBin: '/opt/traex',
      baseArgs: ['resume', "thread's id"],
      cliLaunchMode: 'forge-traex',
      sandboxOn: false,
      binResolver: (b) => `/usr/local/bin/${b}`,
    });
    expect(r.bin).toBe('/usr/local/bin/forge');
    expect(r.args).toEqual([
      'run',
      '--agent',
      'traex',
      '--agent-args',
      "'resume' 'thread'\\''s id'",
    ]);
  });

  it('wrapperCli set + sandbox ON + wrapper runs inside the sandbox: returns wrapper form, never the bwrap layer', () => {
    const r = selectReproduceLaunch({
      ...base,
      wrapperCli: 'aiden x claude',
      sandboxOn: true,
      wrapperInsideSandbox: true,
      binResolver: (b) => b,
    });
    expect(r.bin).toBe('aiden');
    expect(r.args[0]).toBe('x');
    expect(r.args.join(' ')).not.toContain('bwrap');
  });

  it('wrapperCli set + sandbox ON on a backend that ignores the wrapper: base only', () => {
    const r = selectReproduceLaunch({
      ...base,
      wrapperCli: 'aiden x claude',
      sandboxOn: true,
      binResolver: (b) => b,
    });
    expect(r.bin).toBe('/opt/claude');
    expect(r.args).toEqual(['--session-id', 's1']);
  });

  it('Forge x TraeX launch mode + sandbox ON returns the base CLI like the worker snapshot', () => {
    const r = selectReproduceLaunch({
      baseBin: '/opt/traex',
      baseArgs: ['resume', 's1'],
      cliLaunchMode: 'forge-traex',
      sandboxOn: true,
      binResolver: (b) => `/usr/local/bin/${b}`,
    });
    expect(r.bin).toBe('/opt/traex');
    expect(r.args).toEqual(['resume', 's1']);
  });

  it('no wrapper, no sandbox: base CLI unchanged', () => {
    const r = selectReproduceLaunch({ ...base, sandboxOn: false });
    expect(r.bin).toBe('/opt/claude');
    expect(r.args).toEqual(['--session-id', 's1']);
  });
});

describe('shouldCaptureSpawnReproduceCommand (plugin credential leak guard)', () => {
  it('captures for a plain host launch', () => {
    expect(shouldCaptureSpawnReproduceCommand({ runtimePluginConfigured: false })).toBe(true);
  });

  it('suppresses for a configured plugin on the FRESH path (runtime resolved)', () => {
    expect(shouldCaptureSpawnReproduceCommand({ runtimePluginConfigured: true })).toBe(false);
  });

  it('suppresses for a configured plugin on the REATTACH path where runtime is undefined', () => {
    // Regression: the worker previously keyed suppression off the resolved
    // `runtime` object, which is absent on a verified reattach (hook not
    // re-run); the host reproduce command then leaked allowlist-stripped creds.
    expect(shouldCaptureSpawnReproduceCommand({ runtimePluginConfigured: true })).toBe(false);
  });

  it('still suppresses on trigger env or strict envPolicy even without a plugin', () => {
    expect(shouldCaptureSpawnReproduceCommand({ runtimePluginConfigured: false, triggerEnv: true })).toBe(false);
    expect(shouldCaptureSpawnReproduceCommand({ runtimePluginConfigured: false, strictEnvPolicy: true })).toBe(false);
  });
});
