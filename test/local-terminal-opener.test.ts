import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { localCliCommandForSession, localTerminalCapable, terminalLaunchArgs } from '../src/core/local-terminal-opener.js';
import { probeTtadkDefaultModelFlag, resetTtadkDefaultModelSupportCache } from '../src/services/ttadk-model-catalog.js';
import type { DaemonSession } from '../src/core/types.js';
import { __testOnly_resetBotRegistry, registerBot } from '../src/bot-registry.js';

const originalPath = process.env.PATH;

afterEach(() => {
  if (originalPath === undefined) delete process.env.PATH;
  else process.env.PATH = originalPath;
});

function session(overrides: Partial<DaemonSession> = {}): DaemonSession {
  return {
    session: {
      sessionId: '1234567890abcdef',
      chatId: 'oc_1',
      rootMessageId: 'om_1',
      title: 'test',
      status: 'active',
      createdAt: new Date(0).toISOString(),
      backendType: 'tmux',
      workingDir: '/tmp/project with space',
      cliId: 'codex',
      cliPathOverride: '/bin/echo',
      cliSessionId: 'codex-native-session',
    },
    worker: null,
    workerPort: 7891,
    workerToken: 'tok',
    larkAppId: 'cli_app',
    chatId: 'oc_1',
    chatType: 'group',
    scope: 'thread',
    spawnedAt: 0,
    cliVersion: 'test',
    lastMessageAt: 0,
    hasHistory: false,
    ...overrides,
  } as DaemonSession;
}

describe('localCliCommandForSession', () => {
  it('executes the frozen Codex Home with a custom binary after bot config changes', () => {
    const dir = mkdtempSync(join(tmpdir(), 'resume-codex-home-'));
    try {
      const bin = join(dir, 'codex fixture');
      writeFileSync(bin, '#!/bin/sh\nprintf "%s|%s" "$CODEX_HOME" "$*"\n', { mode: 0o700 });
      const home = join(dir, "home with ' quote");
      const ds = session();
      ds.workingDir = dir;
      Object.assign(ds.session, { cliConfigDir: home, agentFrozen: true, cliPathOverride: bin });
      const result = localCliCommandForSession(ds);
      expect(result.ok).toBe(true);
      if (!result.ok) throw new Error(result.error);
      const child = spawnSync('/bin/sh', ['-c', result.command], { encoding: 'utf8', env: { ...process.env, CODEX_HOME: '/wrong-home' } });
      expect(child.status, child.stderr).toBe(0);
      expect(child.stdout).toBe(`${home}|resume codex-native-session`);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('inherits the Bot Codex Home for an unfrozen fresh local launch and prefixes CODEX_HOME', () => {
    // Kimi R2 blocking finding: a session without a native id yet goes through the
    // fresh-launch path; effectiveCliConfig must fall back to the live Bot
    // cliConfigDir so the detached terminal does not read the ambient/default Home.
    const dir = mkdtempSync(join(tmpdir(), 'resume-codex-fresh-'));
    const appId = 'codex-fresh-bot-home';
    try {
      const bin = join(dir, 'codex fixture');
      writeFileSync(bin, '#!/bin/sh\nprintf "%s|%s" "$CODEX_HOME" "$*"\n', { mode: 0o700 });
      const home = join(dir, 'bot home A');
      registerBot({
        larkAppId: appId, larkAppSecret: '', apiOnly: true, cliId: 'codex', allowedUsers: [], cliConfigDir: home,
      } as Parameters<typeof registerBot>[0]);
      const ds = session({
        larkAppId: appId,
        workingDir: dir,
        session: {
          ...session().session,
          cliId: 'codex',
          cliPathOverride: bin,
          cliSessionId: undefined,
          cliConfigDir: undefined,
          agentFrozen: false,
        },
      });
      const result = localCliCommandForSession(ds);
      expect(result.ok).toBe(true);
      if (!result.ok) throw new Error(result.error);
      expect(result.mode).toBe('launch');
      expect(result.command).toContain(home);
      const child = spawnSync('/bin/sh', ['-c', result.command], { encoding: 'utf8', env: { ...process.env, CODEX_HOME: '/wrong-home' } });
      expect(child.status, child.stderr).toBe(0);
      expect(child.stdout).toBe(`${home}|`);
    } finally {
      __testOnly_resetBotRegistry();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('executes the instance-bound Codex Home for a resume command', () => {
    const dir = mkdtempSync(join(tmpdir(), 'resume-bound-codex-home-'));
    try {
      const bin = join(dir, 'codex fixture');
      writeFileSync(bin, '#!/bin/sh\nprintf "%s|%s" "$CODEX_HOME" "$*"\n', { mode: 0o700 });
      const home = join(dir, "bound home' with quote");
      const ds = session();
      ds.workingDir = dir;
      Object.assign(ds.session, {
        cliPathOverride: bin,
        cliConfigDir: '/wrong-frozen-home',
        cliInstanceBinding: {
          version: 1,
          source: 'pool',
          instanceId: 'instance-a',
          cliId: 'codex',
          codexHome: home,
          authMode: 'isolated',
        },
      });
      const result = localCliCommandForSession(ds);
      expect(result.ok).toBe(true);
      if (!result.ok) throw new Error(result.error);
      const child = spawnSync('/bin/sh', ['-c', result.command], {
        encoding: 'utf8',
        env: { ...process.env, CODEX_HOME: '/wrong-ambient-home' },
      });
      expect(child.status, child.stderr).toBe(0);
      expect(child.stdout).toBe(`${home}|resume codex-native-session`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('builds a native CLI resume command instead of attaching botmux tmux', () => {
    const result = localCliCommandForSession(session());

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.mode).toBe('resume');
      expect(result.command).toContain("cd '/tmp/project with space'");
      expect(result.command).toContain("exec '/bin/echo' resume codex-native-session");
      expect(result.command).not.toContain('tmux attach-session');
    }
  });

  it('builds a Claude Code resume command from cliSessionId', () => {
    const result = localCliCommandForSession(session({
      session: { ...session().session, cliId: 'claude-code', cliPathOverride: '/bin/echo', cliSessionId: 'claude-session-1' },
    }));

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.mode).toBe('resume');
      expect(result.command).toContain("exec '/bin/echo' --resume claude-session-1");
    }
  });

  it('decorates resume commands with wrapperCli', () => {
    const result = localCliCommandForSession(session({
      session: { ...session().session, cliId: 'codex', cliPathOverride: undefined, cliSessionId: 'codex-native-session', wrapperCli: 'sh' },
    }));

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.executable).toBe('sh');
      expect(result.command).toContain('exec sh resume codex-native-session');
    }
  });

  it('uses the probed default-model flag for TTADK resume and fresh launch commands', () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-local-ttadk-'));
    try {
      writeFileSync(join(dir, 'ttadk'), '#!/bin/sh\nexit 0\n');
      chmodSync(join(dir, 'ttadk'), 0o755);
      process.env.PATH = originalPath ? `${dir}:${originalPath}` : dir;
      const base = session({
        session: {
          ...session().session,
          cliId: 'codex', cliPathOverride: undefined, cliSessionId: 'codex-native-session', wrapperCli: 'ttadk codex',
        },
      });

      const resume = localCliCommandForSession(base, { ttadkUseDefaultModelFlag: true });
      expect(resume.ok).toBe(true);
      if (resume.ok) expect(resume.command).toContain('exec ttadk codex --default-model --skip-check resume codex-native-session');

      const fresh = localCliCommandForSession(session({
        session: { ...base.session, cliSessionId: undefined },
      }), { ttadkUseDefaultModelFlag: true });
      expect(fresh.ok).toBe(true);
      if (fresh.ok) {
        expect(fresh.mode).toBe('launch');
        expect(fresh.command).toContain("exec 'ttadk' 'codex' '--default-model' '--skip-check'");
        expect(fresh.command).not.toContain('-m glm-5.1');
      }
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('decorates TraeX resume commands with Forge launch mode', () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-local-terminal-'));
    try {
      writeFileSync(join(dir, 'forge'), '#!/bin/sh\nexit 0\n');
      chmodSync(join(dir, 'forge'), 0o755);
      process.env.PATH = originalPath ? `${dir}:${originalPath}` : dir;

      const result = localCliCommandForSession(session({
        session: {
          ...session().session,
          cliId: 'traex',
          cliPathOverride: undefined,
          cliLaunchMode: 'forge-traex',
          cliSessionId: 'trae-session',
        },
      }));

      expect(result.ok).toBe(true);
      if (result.ok) {
        expect(result.executable).toBe('forge');
        expect(result.command).toContain("exec forge run --agent traex --agent-args 'resume trae-session'");
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('reports a missing local CLI executable', () => {
    const result = localCliCommandForSession(session({
      session: { ...session().session, cliId: 'traex', cliPathOverride: '/definitely/missing/traex', cliSessionId: 'trae-session' },
    }));

    expect(result).toEqual({
      ok: false,
      error: 'cli_unavailable',
      cliId: 'traex',
      executable: '/definitely/missing/traex',
    });
  });

  it('fails structured instead of fresh-launching when the NCA resume home resolves to the filesystem root', () => {
    vi.stubEnv('NCA_DATA_HOME', '/');
    vi.stubEnv('CLI_EXTRA_ARGS', undefined);
    try {
      const result = localCliCommandForSession(session({
        session: {
          ...session().session,
          cliId: 'nca',
          cliPathOverride: '/bin/echo',
          cliSessionId: '01a2182c-5933-72f2-8087-38b0469d1e05',
        },
      }));
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.error).toBe('adapter_error');
        expect(result.detail).toContain('filesystem root');
      }
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('resumes an AtomCode session via native atomcode resume command without acp- prefix', () => {
    const result = localCliCommandForSession(session({
      session: {
        ...session().session,
        cliId: 'atomcode',
        cliPathOverride: '/bin/echo',
        cliSessionId: 'acp-01a2182c-5933-72f2-8087-38b0469d1e05',
      },
    }));
    expect(result).toEqual({
      ok: true,
      mode: 'resume',
      executable: '/bin/echo',
      command: "cd '/tmp/project with space' && exec '/bin/echo' resume '01a2182c-5933-72f2-8087-38b0469d1e05'",
    });
  });

  it('pins only the custom AtomCode home after rewriting the local executable', () => {
    const result = localCliCommandForSession(session({
      session: {
        ...session().session,
        cliId: 'atomcode',
        cliPathOverride: '/bin/echo',
        cliSessionId: 'acp-custom-home',
      },
      initConfig: {
        env: { ATOMCODE_HOME: "/srv/atomcode bot's", SECRET_TOKEN: 'do-not-leak' },
      } as DaemonSession['initConfig'],
    }));
    const assignment = String.raw`ATOMCODE_HOME='/srv/atomcode bot'\''s'`;
    expect(result).toEqual({
      ok: true,
      mode: 'resume',
      executable: '/bin/echo',
      command: `cd '/tmp/project with space' && ${assignment} exec '/bin/echo' resume 'custom-home'`,
    });
    expect(result.ok && result.command).not.toContain('do-not-leak');
  });

  it('does not export an ambient AtomCode home removed by envUnset', () => {
    vi.stubEnv('ATOMCODE_HOME', '/srv/ambient-atomcode');
    try {
      const result = localCliCommandForSession(session({
        session: {
          ...session().session,
          cliId: 'atomcode', cliPathOverride: '/bin/echo', cliSessionId: 'acp-unset-home',
        },
        initConfig: { env: {}, envUnset: ['ATOMCODE_HOME'] } as DaemonSession['initConfig'],
      }));
      expect(result).toEqual({
        ok: true,
        mode: 'resume',
        executable: '/bin/echo',
        command: "cd '/tmp/project with space' && exec env -u ATOMCODE_HOME '/bin/echo' resume 'unset-home'",
      });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('does not reapply the bot AtomCode home to a /cli-selected session resume', () => {
    const appId = 'atomcode-cli-resume';
    registerBot({
      larkAppId: appId, larkAppSecret: '', apiOnly: true, cliId: 'atomcode', allowedUsers: [],
      env: { ATOMCODE_HOME: '/srv/bot-default-atomcode' },
    });
    vi.stubEnv('ATOMCODE_HOME', undefined);
    try {
      const result = localCliCommandForSession(session({
        larkAppId: appId,
        session: {
          ...session().session,
          cliId: 'atomcode', cliPathOverride: '/bin/echo', cliSessionId: 'acp-cli-home',
          cliLaunchSnapshot: { version: 1, state: 'resolved', entryId: 'atomcode', cliId: 'atomcode' },
        },
      }));
      expect(result).toEqual({
        ok: true,
        mode: 'resume',
        executable: '/bin/echo',
        command: "cd '/tmp/project with space' && exec '/bin/echo' resume 'cli-home'",
      });
    } finally {
      __testOnly_resetBotRegistry();
      vi.unstubAllEnvs();
    }
  });

  it('executes the full resume command without ambient ATOMCODE_HOME and lets explicit env win', () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-atomcode-resume-shell-'));
    const executable = join(dir, 'atomcode');
    const ambient = join(dir, 'ambient');
    const explicit = join(dir, 'explicit');
    try {
      writeFileSync(executable, `#!/bin/sh
if [ "\${ATOMCODE_HOME+x}" = x ]; then
  printf 'ATOMCODE_HOME=%s\\n' "$ATOMCODE_HOME"
else
  printf 'ATOMCODE_HOME_UNSET\\n'
fi
`, { mode: 0o700 });
      chmodSync(executable, 0o700);
      const commandFor = (env: Record<string, string>, cwd = dir) => {
        const result = localCliCommandForSession(session({
          session: {
            ...session().session,
            cliId: 'atomcode', cliPathOverride: executable, cliSessionId: 'acp-shell-home', workingDir: cwd,
          },
          workingDir: cwd,
          initConfig: { env, envUnset: ['ATOMCODE_HOME'] } as DaemonSession['initConfig'],
        }));
        expect(result.ok).toBe(true);
        return result.ok ? result.command : '';
      };
      const run = (command: string) => spawnSync('/bin/sh', ['-c', command], {
        env: { ...process.env, ATOMCODE_HOME: ambient }, encoding: 'utf8',
      });

      const unset = run(commandFor({}));
      expect(unset.status).toBe(0);
      expect(unset.stdout.trim()).toBe('ATOMCODE_HOME_UNSET');

      const overridden = run(commandFor({ ATOMCODE_HOME: explicit }));
      expect(overridden.status).toBe(0);
      expect(overridden.stdout.trim()).toBe(`ATOMCODE_HOME=${explicit}`);

      const missingCwd = run(commandFor({}, join(dir, 'deleted-project')));
      expect(missingCwd.status).not.toBe(0);
      expect(missingCwd.stdout).toBe('');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('falls back to launching atomcode binary when no cliSessionId exists yet', () => {
    const result = localCliCommandForSession(session({
      session: {
        ...session().session,
        cliId: 'atomcode',
        cliPathOverride: '/bin/echo',
        cliSessionId: undefined,
      },
    }));
    expect(result).toEqual({
      ok: true,
      mode: 'launch',
      executable: '/bin/echo',
      command: "cd '/tmp/project with space' && exec '/bin/echo'",
    });
  });
});

describe('terminalLaunchArgs', () => {
  it('forwards via -e for the xterm lineage (konsole/alacritty/xterm) and unknown emulators', () => {
    for (const term of ['konsole', 'alacritty', 'xterm', 'foot']) {
      expect(terminalLaunchArgs(term, 'zsh', 'echo hi')).toEqual(['-e', 'zsh', '-lc', 'echo hi']);
    }
  });

  it('uses -- for gnome-terminal and -x for xfce4-terminal', () => {
    expect(terminalLaunchArgs('gnome-terminal', 'zsh', 'echo hi')).toEqual(['--', 'zsh', '-lc', 'echo hi']);
    expect(terminalLaunchArgs('xfce4-terminal', 'zsh', 'echo hi')).toEqual(['-x', 'zsh', '-lc', 'echo hi']);
  });

  it('passes the command positionally for kitty and xdg-terminal-exec', () => {
    expect(terminalLaunchArgs('kitty', 'zsh', 'echo hi')).toEqual(['zsh', '-lc', 'echo hi']);
    expect(terminalLaunchArgs('xdg-terminal-exec', 'zsh', 'echo hi')).toEqual(['zsh', '-lc', 'echo hi']);
  });
});

// macOS is unconditionally capable, so the env-driven cases only run on Linux.
describe.skipIf(process.platform !== 'linux')('localTerminalCapable (linux)', () => {
  afterEach(() => vi.unstubAllEnvs());

  function clearGuiEnv() {
    for (const key of ['DISPLAY', 'WAYLAND_DISPLAY', 'BOTMUX_TERMINAL', 'TERMINAL']) {
      vi.stubEnv(key, undefined);
    }
  }

  it('is false on headless hosts', () => {
    clearGuiEnv();
    expect(localTerminalCapable()).toBe(false);
  });

  it('is true with a GUI session or an explicit terminal override', () => {
    for (const key of ['DISPLAY', 'WAYLAND_DISPLAY', 'BOTMUX_TERMINAL', 'TERMINAL']) {
      clearGuiEnv();
      vi.stubEnv(key, key.endsWith('TERMINAL') ? 'kitty' : ':0');
      expect(localTerminalCapable()).toBe(true);
    }
  });
});

describe('localCliCommandForSession TTADK --default-model', () => {
  afterEach(resetTtadkDefaultModelSupportCache);

  it('uses --default-model for both resume and fresh launch when model is unset and ttadk supports it', async () => {
    const modernDir = mkdtempSync(join(tmpdir(), 'local-open-ttadk-modern-'));
    const legacyDir = mkdtempSync(join(tmpdir(), 'local-open-ttadk-legacy-'));
    try {
      const modernTtadk = join(modernDir, 'ttadk');
      writeFileSync(modernTtadk, '#!/bin/sh\necho "Usage: ttadk code\\n  --default-model  Use default model"\n');
      chmodSync(modernTtadk, 0o755);
      const legacyTtadk = join(legacyDir, 'ttadk');
      writeFileSync(legacyTtadk, '#!/bin/sh\necho "Usage: ttadk code\\n  -m, --model <model>"\n');
      chmodSync(legacyTtadk, 0o755);

      const modernResume = localCliCommandForSession(session({
        session: { ...session().session, wrapperCli: `${modernTtadk} codex` },
      }), { ttadkUseDefaultModelFlag: await probeTtadkDefaultModelFlag(`${modernTtadk} codex`, undefined, process.env) });
      expect(modernResume.ok).toBe(true);
      if (!modernResume.ok) throw new Error(modernResume.error);
      expect(modernResume.mode).toBe('resume');
      expect(modernResume.command).toContain(`${modernTtadk} codex --default-model --skip-check resume codex-native-session`);
      expect(modernResume.command).not.toContain('-m glm-5.1');

      const modernFresh = localCliCommandForSession(session({
        session: { ...session().session, cliSessionId: undefined, wrapperCli: `${modernTtadk} codex` },
      }), { ttadkUseDefaultModelFlag: await probeTtadkDefaultModelFlag(`${modernTtadk} codex`, undefined, process.env) });
      expect(modernFresh.ok).toBe(true);
      if (!modernFresh.ok) throw new Error(modernFresh.error);
      expect(modernFresh.mode).toBe('launch');
      expect(modernFresh.command).toContain(`'${modernTtadk}' 'codex' '--default-model' '--skip-check'`);
      expect(modernFresh.command).not.toContain('glm-5.1');

      const legacyResume = localCliCommandForSession(session({
        session: { ...session().session, wrapperCli: `${legacyTtadk} codex` },
      }), { ttadkUseDefaultModelFlag: await probeTtadkDefaultModelFlag(`${legacyTtadk} codex`, undefined, process.env) });
      expect(legacyResume.ok).toBe(true);
      if (!legacyResume.ok) throw new Error(legacyResume.error);
      expect(legacyResume.command).toContain(`${legacyTtadk} codex -m glm-5.1 --skip-check resume codex-native-session`);
      expect(legacyResume.command).not.toContain('--default-model');

      const explicitResume = localCliCommandForSession(session({
        session: { ...session().session, wrapperCli: `${modernTtadk} codex` },
        initConfig: { cliId: 'codex', model: 'gateway-explicit' } as DaemonSession['initConfig'],
      }));
      expect(explicitResume.ok).toBe(true);
      if (!explicitResume.ok) throw new Error(explicitResume.error);
      expect(explicitResume.command).toContain(`${modernTtadk} codex -m gateway-explicit --skip-check resume codex-native-session`);
      expect(explicitResume.command).not.toContain('--default-model');
    } finally {
      rmSync(modernDir, { recursive: true, force: true });
      rmSync(legacyDir, { recursive: true, force: true });
    }
  });
});
