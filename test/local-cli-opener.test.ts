/**
 * local-cli-opener: local terminal command construction and launch guards.
 * Run: pnpm vitest run test/local-cli-opener.test.ts
 */
import { describe, it, expect, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  appleScriptQuote,
  buildItermAppleScript,
  buildLocalCliOpenCommand,
  buildTerminalAppleScript,
  isLocalCliOpenCapable,
  isLocalCliOpenReady,
  LOCAL_CLI_IDS,
  openLocalCliInIterm,
  preflightLocalCliOpen,
  shellQuote,
  supportsLocalCliOpen,
} from '../src/services/local-cli-opener.js';
import { createCliAdapterSync } from '../src/adapters/cli/registry.js';
import type { DaemonSession } from '../src/core/types.js';

async function withCommandFileTempRoot<T>(run: (root: string) => Promise<T>): Promise<T> {
  const root = mkdtempSync(join(tmpdir(), 'botmux-local-cli-opener-test-'));
  vi.stubEnv('TMPDIR', root);
  try {
    return await run(root);
  } finally {
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  }
}

function ds(overrides: Partial<DaemonSession> = {}): DaemonSession {
  return {
    larkAppId: 'app_test',
    chatId: 'oc_chat',
    chatType: 'group',
    scope: 'thread',
    spawnedAt: Date.now(),
    cliVersion: '',
    lastMessageAt: Date.now(),
    hasHistory: true,
    worker: null,
    workerPort: null,
    workerToken: null,
    workingDir: "/tmp/project's dir",
    session: {
      sessionId: 'botmux sid',
      cliSessionId: "native'id",
      cliId: 'codex',
      chatId: 'oc_chat',
      rootMessageId: 'om_root',
      title: 'task',
      status: 'active',
      createdAt: new Date().toISOString(),
      workingDir: '/tmp/ignored',
    },
    ...overrides,
  } as DaemonSession;
}

describe('local-cli-opener', () => {
  it('keeps GUI Linux hosts ineligible for the macOS-only iTerm opener', () => {
    const platform = vi.spyOn(process, 'platform', 'get').mockReturnValue('linux');
    vi.stubEnv('DISPLAY', ':0');

    expect(isLocalCliOpenCapable()).toBe(false);

    platform.mockRestore();
    vi.unstubAllEnvs();
  });

  it('resume mode supports every adapter with a portable local resume command', () => {
    for (const cliId of LOCAL_CLI_IDS) {
      const result = buildLocalCliOpenCommand(ds({
        // Kimi only resumes its own session_<uuid> ids; Doubao only its numeric ids.
        session: { ...ds().session, cliId, cliSessionId: cliId === 'kimi' ? 'session_nativeid' : cliId === 'doubao' ? '38450922917357570' : 'ses_nativeid' },
      }), {
        mode: 'resume',
        adapterFactory: (id) => id === 'oh-my-pi'
          ? ({ buildResumeCommand: () => "omp --resume '/tmp/omp/turn.jsonl' --session-dir '/tmp/omp'" })
          : createCliAdapterSync(id, '/bin/echo'),
      });

      expect(supportsLocalCliOpen(cliId)).toBe(true);
      expect(result.ok).toBe(true);
      if (result.ok) {
        expect(result.command).not.toContain('attach-session');
      }
    }
    for (const cliId of ['codex-app', 'dsh', 'mira', 'mir']) {
      expect(supportsLocalCliOpen(cliId)).toBe(false);
    }
  });

  it('opens a Kimi session with the flag Kimi 0.31 actually has', () => {
    const result = buildLocalCliOpenCommand(ds({
      session: { ...ds().session, cliId: 'kimi', cliSessionId: 'session_0a1b2c3d-0000-4000-8000-000000000000' },
    }), { mode: 'resume', adapterFactory: (id) => createCliAdapterSync(id, '/bin/echo') });
    expect(result).toEqual({
      ok: true,
      command: "cd '/tmp/project'\\''s dir' && kimi --session 'session_0a1b2c3d-0000-4000-8000-000000000000'",
    });
  });

  it('quotes shell arguments for cwd and resume id', () => {
    expect(shellQuote("a'b c")).toBe("'a'\\''b c'");

    const result = buildLocalCliOpenCommand(ds(), {
      mode: 'resume',
      adapterFactory: () => ({
        buildResumeCommand: () => "codex resume native'id",
      }),
    });

    expect(result).toEqual({
      ok: true,
      command: "cd '/tmp/project'\\''s dir' && codex resume 'native'\\''id'",
    });
  });

  it('executes the instance-bound Codex Home when the ambient home is different', () => {
    const root = mkdtempSync(join(tmpdir(), 'botmux-bound-home-cli-'));
    try {
      const bin = join(root, 'codex fixture');
      writeFileSync(bin, '#!/bin/sh\nprintf "%s|%s" "$CODEX_HOME" "$*"\n', { mode: 0o700 });
      const home = join(root, "pool home' with quote");
      const result = buildLocalCliOpenCommand(ds({
        workingDir: root,
        session: {
          ...ds().session,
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
        },
      }), { mode: 'resume' });
      expect(result.ok).toBe(true);
      if (!result.ok) throw new Error(result.error);
      const output = execFileSync('/bin/sh', ['-c', result.command], {
        encoding: 'utf8',
        env: { ...process.env, CODEX_HOME: '/wrong-ambient-home' },
      });
      expect(output).toBe(`${home}|resume native'id`);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('keeps a Pi resume command that points at the session\'s own dir, and nothing looser', () => {
    const session = ds({ session: { ...ds().session, cliId: 'pi', cliSessionId: undefined } });
    const open = (raw: string) => buildLocalCliOpenCommand(session, {
      mode: 'resume',
      adapterFactory: () => ({ buildResumeCommand: () => raw }),
    });
    const valid = "pi --session-id 'bm-1' --session-dir '/home/u/.pi/agent/sessions/botmux/bm-1'";
    expect(open(valid)).toEqual({ ok: true, command: `cd '/tmp/project'\\''s dir' && ${valid}` });
    // The plain form still gets its id quoted as before.
    expect(open('pi --session-id bm-1')).toEqual({ ok: true, command: "cd '/tmp/project'\\''s dir' && pi --session-id 'bm-1'" });
    for (const raw of [
      "pi --session-id 'bm-1' --session-dir '/home/u/x'; touch /tmp/pwn",
      "pi --session-id 'bm-1' --session-dir 'relative/dir'",
      "pi --session-id bm-1 --session-dir '/home/u/x'",
      "pi --session-id 'bm-1' --session-dir '/home/u/x' --model extra",
    ]) {
      expect(open(raw)).toMatchObject({ ok: false, error: 'missing_resume_id' });
    }
  });

  it('accepts only the exact shell-quoted OMP resume command shape', () => {
    const session = ds({
      session: { ...ds().session, cliId: 'oh-my-pi', cliSessionId: undefined },
    });
    const valid = "omp --resume '/tmp/omp/turn'\\''s.jsonl' --session-dir '/tmp/omp/session'\\''s'";
    const accepted = buildLocalCliOpenCommand(session, {
      mode: 'resume',
      adapterFactory: () => ({ buildResumeCommand: () => valid }),
    });
    expect(accepted).toEqual({
      ok: true,
      command: `cd '/tmp/project'\\''s dir' && ${valid}`,
    });

    for (const raw of [
      "omp --resume '/tmp/omp/turn.jsonl' --session-dir '/tmp/omp'; touch /tmp/pwn",
      "omp --resume '/tmp/omp/turn.jsonl' --session-dir '/tmp/omp'\ntouch /tmp/pwn",
      "omp --resume '/tmp/omp/turn.jsonl'",
      "omp --session-dir '/tmp/omp' --resume '/tmp/omp/turn.jsonl'",
      "omp --resume '/tmp/omp/turn.jsonl' --session-dir '/tmp/omp' --model extra",
      "omp --resume /tmp/omp/turn.jsonl --session-dir '/tmp/omp'",
      "omp --resume '/tmp/omp/turn.jsonl' --session-dir /tmp/omp",
      "omp --resume 'tmp/omp/turn.jsonl' --session-dir '/tmp/omp'",
      "omp --resume '$HOME/.omp/turn.jsonl' --session-dir '/tmp/omp'",
    ]) {
      const rejected = buildLocalCliOpenCommand(session, {
        mode: 'resume',
        adapterFactory: () => ({ buildResumeCommand: () => raw }),
      });
      expect(rejected).toMatchObject({ ok: false, error: 'missing_resume_id' });
    }
  });

  it('uses the frozen configured Codex executable for local resume', () => {
    const result = buildLocalCliOpenCommand(ds({
      session: {
        ...ds().session,
        cliRuntime: {
          id: 'vendor-codex',
          displayName: 'Vendor Codex',
          executable: "/opt/Vendor Codex/vendor'codex",
          source: 'configured',
          update: { provider: 'none' },
        },
      },
    }), { mode: 'resume' });

    expect(result).toEqual({
      ok: true,
      command: "cd '/tmp/project'\\''s dir' && '/opt/Vendor Codex/vendor'\\''codex' resume 'native'\\''id'",
    });
  });

  it('uses the frozen legacy-path Codex executable instead of the official command', () => {
    const result = buildLocalCliOpenCommand(ds({
      session: {
        ...ds().session,
        cliPathOverride: '/opt/legacy/vendor-codex',
        cliRuntime: {
          id: 'vendor-codex',
          displayName: 'vendor-codex',
          executable: '/opt/legacy/vendor-codex',
          source: 'legacy-path',
          update: { provider: 'auto' },
        },
      },
    }), { mode: 'resume' });

    expect(result).toEqual({
      ok: true,
      command: "cd '/tmp/project'\\''s dir' && '/opt/legacy/vendor-codex' resume 'native'\\''id'",
    });
    expect(result.ok && result.command).not.toContain("&& codex resume");
  });

  it('uses cliPathOverride from a path-only legacy Codex session', () => {
    const result = buildLocalCliOpenCommand(ds({
      session: {
        ...ds().session,
        agentFrozen: true,
        // A trailing space is a valid POSIX filename byte. Use trim only to
        // reject blank values; the frozen executable itself must stay exact.
        cliPathOverride: '/opt/legacy/path-only-codex ',
      },
    }), { mode: 'resume' });

    expect(result).toEqual({
      ok: true,
      command: "cd '/tmp/project'\\''s dir' && '/opt/legacy/path-only-codex ' resume 'native'\\''id'",
    });
  });

  it('does not apply a legacy runtime executable to another CLI adapter', () => {
    const adapterFactory = vi.fn(() => ({ buildResumeCommand: () => 'traex resume native-id' }));
    const result = buildLocalCliOpenCommand(ds({
      session: {
        ...ds().session,
        cliId: 'traex',
        cliSessionId: 'native-id',
        cliPathOverride: '/opt/legacy/custom-traex',
        cliRuntime: {
          id: 'custom-traex',
          displayName: 'custom-traex',
          executable: '/opt/legacy/custom-traex',
          source: 'legacy-path',
          update: { provider: 'auto' },
        },
      },
    }), { mode: 'resume', adapterFactory });

    expect(result).toEqual({
      ok: true,
      command: "cd '/tmp/project'\\''s dir' && traex resume 'native-id'",
    });
    expect(result.ok && result.command).not.toContain('/opt/legacy/custom-traex');
  });

  it('attach mode addresses the dedicated tmux server a session was created on', () => {
    const result = buildLocalCliOpenCommand(ds({
      session: {
        ...ds().session,
        sessionId: 'abcdef123456',
        backendType: 'tmux',
        cliSessionId: undefined,
        persistentBackendTarget: { backendType: 'tmux', sessionName: 'bmx-abcdef12', socketName: 'botmux' },
      },
    }), { mode: 'attach' });

    expect(result).toEqual({
      ok: true,
      command: "tmux -L 'botmux' attach-session -t '=bmx-abcdef12'",
    });
  });

  it('attach mode opens a managed tmux session with exact target syntax', () => {
    const adapterFactory = vi.fn(() => ({ buildResumeCommand: () => 'codex resume should-not-run' }));
    const result = buildLocalCliOpenCommand(ds({
      session: { ...ds().session, sessionId: 'abcdef123456', backendType: 'tmux', cliSessionId: undefined },
    }), { mode: 'attach', adapterFactory });

    expect(result).toEqual({
      ok: true,
      command: "tmux attach-session -t '=bmx-abcdef12'",
    });
    expect(result.ok && result.command).not.toContain("-t 'bmx-abcdef12'");
    expect(adapterFactory).not.toHaveBeenCalled();
    expect(isLocalCliOpenReady(ds({
      session: { ...ds().session, sessionId: 'abcdef123456', backendType: 'tmux', cliSessionId: undefined },
    }), { mode: 'attach', adapterFactory })).toBe(true);
  });

  it('attach mode opens a managed Herdr session with official session attach', () => {
    const adapterFactory = vi.fn(() => ({ buildResumeCommand: () => 'codex resume should-not-run' }));
    const result = buildLocalCliOpenCommand(ds({
      session: { ...ds().session, sessionId: 'abcdef123456', backendType: 'herdr', cliSessionId: undefined },
    }), { mode: 'attach', adapterFactory });

    expect(result).toEqual({
      ok: true,
      command: "herdr session attach 'bmx-abcdef12'",
    });
    expect(adapterFactory).not.toHaveBeenCalled();
  });

  it('attach mode opens the exact managed agent inside a shared Herdr session', () => {
    const result = buildLocalCliOpenCommand(ds({
      session: {
        ...ds().session,
        sessionId: 'abcdef123456',
        backendType: 'herdr',
        persistentBackendTarget: {
          backendType: 'herdr',
          sessionName: 'work',
          agentName: 'botmux-abcdef12',
        },
        cliSessionId: undefined,
      },
    }), { mode: 'attach' });

    expect(result).toEqual({
      ok: true,
      command: "herdr --session 'work' agent attach 'botmux-abcdef12'",
    });
  });

  it('opens the persisted ZMX directory even when the caller selects another namespace', () => {
    vi.stubEnv('ZMX_DIR', '/tmp/caller-zmx');
    vi.stubEnv('TMPDIR', '/tmp/caller-tmp');
    try {
      const result = buildLocalCliOpenCommand(ds({
        session: {
          ...ds().session,
          sessionId: 'abcdef123456',
          backendType: 'zmx',
          persistentBackendTarget: { backendType: 'zmx', sessionName: 'bmx-owned', socketDir: "/tmp/owner's zmx" },
        },
      }), { mode: 'attach' });
      expect(result.ok).toBe(true);
      if (result.ok) {
        expect(result.command).toContain("'__zmx-attach-managed' 'bmx-owned' 'abcdef123456' '/tmp/owner'\\''s zmx'");
        expect(result.command).not.toContain('/tmp/caller');
      }
    } finally { vi.unstubAllEnvs(); }
  });

  it('attach mode delegates ZMX to the identity-verifying CLI helper with the complete session id', () => {
    vi.stubEnv('ZMX_DIR', '/tmp/zmx socket');
    vi.stubEnv('ZMX_SESSION', 'outer');
    const adapterFactory = vi.fn(() => ({ buildResumeCommand: () => 'codex resume should-not-run' }));
    const result = buildLocalCliOpenCommand(ds({
      session: {
        ...ds().session,
        sessionId: 'abcdef123456',
        backendType: 'zmx',
        persistentBackendTarget: {
          backendType: 'zmx',
          sessionName: 'managed-zmx-target',
        },
        cliSessionId: undefined,
      },
    }), { mode: 'attach', adapterFactory });

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.command).toContain('unset ZMX_SESSION ZMX_SESSION_PREFIX');
      expect(result.command).toContain("export ZMX_DIR='/tmp/zmx socket'");
      expect(result.command).toContain('/dist/cli.js');
      expect(result.command).toContain("'__zmx-attach-managed' 'managed-zmx-target' 'abcdef123456'");
      expect(result.command).not.toContain('bmx-abcdef12');
      expect(result.command).not.toContain('grep ');
      expect(result.command).not.toContain('exec zmx attach');
    }
    expect(adapterFactory).not.toHaveBeenCalled();
    vi.unstubAllEnvs();
  });

  it('compiled binary attaches ZMX with the subcommand first, never a script path', () => {
    // A single-file binary IS the CLI: `<binary> <cli.js> __zmx-attach-managed …`
    // prints help and exits 0, so the terminal reported success without attaching.
    const realArgv1 = process.argv[1];
    process.argv[1] = '/$bunfs/root/cli.js';
    try {
      const result = buildLocalCliOpenCommand(ds({
        session: {
          ...ds().session,
          sessionId: 'abcdef123456',
          backendType: 'zmx',
          persistentBackendTarget: { backendType: 'zmx', sessionName: 'managed-zmx-target', socketDir: '/tmp/zmx' },
        },
      }), { mode: 'attach' });
      expect(result.ok).toBe(true);
      if (result.ok) {
        expect(result.command.split('; exec ')[1])
          .toBe(`${shellQuote(process.execPath)} '__zmx-attach-managed' 'managed-zmx-target' 'abcdef123456' '/tmp/zmx'`);
        expect(result.command).not.toContain('cli.js');
        expect(result.command).not.toContain('$bunfs');
      }
    } finally {
      process.argv[1] = realArgv1;
    }
  });

  describe('hc', () => {
    const hcSession = (target: Record<string, unknown>) => ds({
      session: {
        ...ds().session,
        sessionId: 'abcdef123456',
        backendType: 'hc',
        persistentBackendTarget: target as any,
        cliSessionId: undefined,
      },
    });
    const recorded = { backendType: 'hc', sessionName: 'bmx-abcdef12', hcSession: 'botmux', socket: "/tmp/owner's hc/herdr-core/botmux.sock" };

    function withFakeHc<T>(run: (bin: string) => T): T {
      const dir = mkdtempSync(join(tmpdir(), 'botmux-opener-hc-'));
      const bin = join(dir, 'herdr-core');
      writeFileSync(bin, "#!/bin/sh\necho 'hc 0.1.19'\n", { mode: 0o755 });
      vi.stubEnv('BOTMUX_HC_BIN', bin);
      try {
        return run(bin);
      } finally {
        vi.unstubAllEnvs();
        rmSync(dir, { recursive: true, force: true });
      }
    }

    it('attach mode delegates hc to the label-verifying helper on the recorded core, pinning the discovered binary', () => {
      withFakeHc((bin) => {
        const adapterFactory = vi.fn(() => ({ buildResumeCommand: () => 'codex resume should-not-run' }));
        const result = buildLocalCliOpenCommand(hcSession(recorded), { mode: 'attach', adapterFactory });
        expect(result.ok).toBe(true);
        if (!result.ok) return;
        const [prelude, helper] = result.command.split('; exec ');
        expect(prelude).toBe(`export BOTMUX_HC_BIN=${shellQuote(bin)}`);
        expect(helper.startsWith(`${shellQuote(process.execPath)} `)).toBe(true);
        expect(helper.endsWith(
          "'__hc-attach-managed' 'bmx-abcdef12' 'abcdef123456' 'botmux' '/tmp/owner'\\''s hc/herdr-core/botmux.sock'",
        )).toBe(true);
        expect(result.command).not.toMatch(/\battach '?bmx-/);
        expect(adapterFactory).not.toHaveBeenCalled();
      });
    });

    it('still hands hc to the helper when this process finds no usable hc, without pinning a binary', () => {
      vi.stubEnv('BOTMUX_HC_BIN', '/nonexistent/botmux-opener-hc');
      try {
        const result = buildLocalCliOpenCommand(hcSession(recorded), { mode: 'attach' });
        expect(result.ok).toBe(true);
        if (!result.ok) return;
        expect(result.command.startsWith('exec ')).toBe(true);
        expect(result.command).not.toContain('BOTMUX_HC_BIN');
        expect(result.command).toContain("'__hc-attach-managed' 'bmx-abcdef12' 'abcdef123456' 'botmux'");
      } finally { vi.unstubAllEnvs(); }
    });

    it('refuses an hc row whose core socket cannot be resolved', () => {
      vi.stubEnv('XDG_RUNTIME_DIR', `/tmp/${'x'.repeat(120)}`);
      try {
        const result = buildLocalCliOpenCommand(
          hcSession({ backendType: 'hc', sessionName: 'bmx-abcdef12', hcSession: 'botmux', socket: '' }),
          { mode: 'attach' },
        );
        expect(result).toMatchObject({ ok: false, error: 'missing_attach_target' });
      } finally { vi.unstubAllEnvs(); }
    });

    it('compiled binary attaches hc with the subcommand first, never a script path', () => {
      const realArgv1 = process.argv[1];
      process.argv[1] = '/$bunfs/root/cli.js';
      try {
        withFakeHc(() => {
          const result = buildLocalCliOpenCommand(hcSession(recorded), { mode: 'attach' });
          expect(result.ok).toBe(true);
          if (!result.ok) return;
          expect(result.command.split('; exec ')[1]).toBe(
            `${shellQuote(process.execPath)} '__hc-attach-managed' 'bmx-abcdef12' 'abcdef123456' 'botmux' '/tmp/owner'\\''s hc/herdr-core/botmux.sock'`,
          );
          expect(result.command).not.toContain('$bunfs');
        });
      } finally {
        process.argv[1] = realArgv1;
      }
    });
  });

  it('attach mode opens adopted Herdr by exact scoped terminal id when available', () => {
    const result = buildLocalCliOpenCommand(ds({
      adoptedFrom: { source: 'herdr', herdrSessionName: 'dev', herdrTerminalId: 'terminal_1', cwd: '/repo' },
      session: { ...ds().session, backendType: 'herdr', cliSessionId: undefined },
    }), { mode: 'attach' });

    expect(result).toEqual({
      ok: true,
      command: "herdr --session 'dev' terminal attach 'terminal_1'",
    });
  });

  it('attach mode fails closed for adopted Herdr session-only or pane-only metadata', () => {
    const sessionOnly = buildLocalCliOpenCommand(ds({
      adoptedFrom: { source: 'herdr', herdrSessionName: 'dev-session', cwd: '/repo' },
      session: { ...ds().session, backendType: 'herdr', cliSessionId: undefined },
    }), { mode: 'attach' });

    expect(sessionOnly).toMatchObject({ ok: false, error: 'missing_attach_target' });
    expect(!sessionOnly.ok && sessionOnly.message).toContain('scoped session and terminal');

    const paneOnly = buildLocalCliOpenCommand(ds({
      adoptedFrom: { source: 'herdr', herdrPaneId: 'pane_1', cwd: '/repo' },
      session: { ...ds().session, backendType: 'herdr', cliSessionId: undefined },
    }), { mode: 'attach' });

    expect(paneOnly).toMatchObject({ ok: false, error: 'missing_attach_target' });
    expect(!paneOnly.ok && paneOnly.message).toContain('scoped session and terminal');
  });

  it('attach mode fails closed for adopted tmux instead of trusting stale pane metadata', () => {
    const result = buildLocalCliOpenCommand(ds({
      adoptedFrom: { source: 'tmux', tmuxTarget: 'dev:1.2', originalCliPid: 1234, cliId: 'codex', cwd: '/repo' },
      session: { ...ds().session, backendType: 'tmux', cliSessionId: undefined },
    }), { mode: 'attach' });

    expect(result).toMatchObject({ ok: false, error: 'missing_attach_target' });
    expect(!result.ok && result.message).toContain('stale or reused');
  });

  it('attach mode fails closed for unsupported or unreliable targets without resume fallback', () => {
    const adapterFactory = vi.fn(() => ({ buildResumeCommand: () => 'codex resume should-not-run' }));
    const zellij = buildLocalCliOpenCommand(ds({
      session: { ...ds().session, backendType: 'zellij', cliSessionId: 'native-ready' },
    }), { mode: 'attach', adapterFactory });
    expect(zellij).toMatchObject({ ok: false, error: 'unsupported_backend' });

    const unsupported = buildLocalCliOpenCommand(ds({
      session: { ...ds().session, backendType: 'invalid-backend' as any, cliSessionId: 'native-ready' },
    }), { mode: 'attach', adapterFactory });
    expect(unsupported).toMatchObject({ ok: false, error: 'unsupported_backend' });

    const adoptedTmux = buildLocalCliOpenCommand(ds({
      adoptedFrom: { source: 'tmux', tmuxTarget: 'dev:1.2', cliId: 'codex', cwd: '/repo' },
      session: { ...ds().session, backendType: 'tmux', cliSessionId: 'native-ready' },
    }), { mode: 'attach', adapterFactory });
    expect(adoptedTmux).toMatchObject({ ok: false, error: 'missing_attach_target' });
    expect(adapterFactory).not.toHaveBeenCalled();
  });

  it('resume mode uses adapter resume for managed tmux sessions instead of attach', () => {
    const adapterFactory = vi.fn(() => ({ buildResumeCommand: () => 'codex resume native-managed' }));
    const result = buildLocalCliOpenCommand(ds({
      session: { ...ds().session, backendType: 'tmux', cliSessionId: 'native-managed' },
    }), { mode: 'resume', adapterFactory });

    expect(result).toEqual({
      ok: true,
      command: "cd '/tmp/project'\\''s dir' && codex resume 'native-managed'",
    });
    expect(adapterFactory).toHaveBeenCalledWith('codex');
    expect(result.ok && result.command).not.toContain('tmux');
    expect(result.ok && result.command).not.toContain('attach');
  });

  it('uses adapter resume for adopted tmux sessions and falls back to adopted session id', () => {
    const adapterFactory = vi.fn((cliId) => ({
      buildResumeCommand: ({ cliSessionId }: { cliSessionId?: string }) => `${cliId} resume ${cliSessionId}`,
    }));
    const result = buildLocalCliOpenCommand(ds({
      adoptedFrom: { source: 'tmux', tmuxTarget: 'dev:1.2', cliId: 'traex', cwd: '/repo', sessionId: 'adopt-native' },
      workingDir: undefined,
      session: { ...ds().session, cliId: 'traex', cliSessionId: undefined, workingDir: undefined },
    }), { mode: 'resume', adapterFactory });

    expect(result).toEqual({
      ok: true,
      command: "cd '/repo' && traex resume 'adopt-native'",
    });
    expect(adapterFactory).toHaveBeenCalledWith('traex');
    expect(result.ok && result.command).not.toContain('tmux');
    expect(result.ok && result.command).not.toContain('attach');
  });

  it('prefers adopted session id over a stale prior cliSessionId', () => {
    const result = buildLocalCliOpenCommand(ds({
      adoptedFrom: { source: 'tmux', tmuxTarget: 'dev:1.2', cliId: 'codex', cwd: '/repo', sessionId: 'current-adopt-native' },
      workingDir: undefined,
      session: {
        ...ds().session,
        cliId: 'codex',
        cliSessionId: 'stale-prior-native',
        workingDir: undefined,
      },
    }), {
      mode: 'resume',
      adapterFactory: () => ({ buildResumeCommand: ({ cliSessionId }) => `codex resume ${cliSessionId}` }),
    });

    expect(result).toEqual({
      ok: true,
      command: "cd '/repo' && codex resume 'current-adopt-native'",
    });
    expect(result.ok && result.command).not.toContain('stale-prior-native');
    expect(result.ok && result.command).not.toContain('tmux');
  });

  it('falls back to persisted adopted metadata when live adopted metadata is absent', () => {
    const result = buildLocalCliOpenCommand(ds({
      adoptedFrom: undefined,
      workingDir: undefined,
      session: {
        ...ds().session,
        cliId: 'codex',
        cliSessionId: undefined,
        workingDir: undefined,
        adoptedFrom: { source: 'tmux', tmuxTarget: 'dev:1.2', cliId: 'codex', cwd: '/persisted', sessionId: 'persisted-native' },
      },
    }), {
      mode: 'resume',
      adapterFactory: () => ({ buildResumeCommand: ({ cliSessionId }) => `codex resume ${cliSessionId}` }),
    });

    expect(result).toEqual({
      ok: true,
      command: "cd '/persisted' && codex resume 'persisted-native'",
    });
  });

  it('returns a clear error when adapter cannot resolve a resume id', () => {
    const result = buildLocalCliOpenCommand(ds(), {
      mode: 'resume',
      adapterFactory: () => ({ buildResumeCommand: () => null }),
    });

    expect(result.ok).toBe(false);
    expect(!result.ok && result.error).toBe('missing_resume_id');
  });

  it('reports readiness only after a native resume target is available', () => {
    const pending = ds({ session: { ...ds().session, cliSessionId: undefined } });
    const adapterFactory = () => ({
      buildResumeCommand: ({ cliSessionId }: { cliSessionId?: string }) =>
        cliSessionId ? `codex resume ${cliSessionId}` : null,
    });

    expect(isLocalCliOpenReady(pending, { mode: 'resume', adapterFactory })).toBe(false);
    expect(preflightLocalCliOpen(pending, { mode: 'resume', adapterFactory })).toMatchObject({
      ok: false,
      error: 'missing_resume_id',
    });

    pending.session.cliSessionId = 'native-ready';
    expect(isLocalCliOpenReady(pending, { mode: 'resume', adapterFactory })).toBe(true);
  });

  it('treats adopted ids and oh-my-pi exact transcript paths as ready resume targets', () => {
    const adopted = ds({
      adoptedFrom: { source: 'tmux', tmuxTarget: 'dev:1.2', cliId: 'traex', cwd: '/repo', sessionId: 'adopt-native' },
      workingDir: undefined,
      session: { ...ds().session, cliId: 'traex', cliSessionId: undefined, workingDir: undefined },
    });
    expect(isLocalCliOpenReady(adopted, {
      mode: 'resume',
      adapterFactory: () => ({ buildResumeCommand: ({ cliSessionId }) => `traex resume ${cliSessionId}` }),
    })).toBe(true);

    const ohMyPi = ds({
      session: { ...ds().session, cliId: 'oh-my-pi', cliSessionId: undefined },
    });
    expect(isLocalCliOpenReady(ohMyPi, {
      mode: 'resume',
      adapterFactory: () => ({
        buildResumeCommand: () => "omp --resume '/tmp/omp/turn.jsonl' --session-dir '/tmp/omp'",
      }),
    })).toBe(true);
  });

  it('rejects unsupported adapter resume commands, including URL schemes', () => {
    const unsupported = buildLocalCliOpenCommand(ds(), {
      mode: 'resume',
      adapterFactory: () => ({ buildResumeCommand: () => 'codex --resume sid' }),
    });
    expect(unsupported.ok).toBe(false);
    expect(!unsupported.ok && unsupported.error).toBe('missing_resume_id');
    expect(!unsupported.ok && unsupported.message).toContain('unsupported resume command');

    const scheme = buildLocalCliOpenCommand(ds({
      session: { ...ds().session, cliId: 'traex', cliSessionId: 'native1' },
    }), {
      mode: 'resume',
      adapterFactory: () => ({ buildResumeCommand: () => 'traex://resume/native1' }),
    });
    expect(scheme.ok).toBe(false);
    expect(!scheme.ok && scheme.error).toBe('missing_resume_id');
    expect(!scheme.ok && scheme.message).toContain('unsupported resume command');
  });

  it('escapes AppleScript string literals used by terminal launch scripts', () => {
    expect(appleScriptQuote('echo "x" \\ done')).toBe('"echo \\"x\\" \\\\ done"');
    expect(buildItermAppleScript('echo "x"')).toContain('write text "echo \\"x\\""');
    expect(buildTerminalAppleScript('echo "x"')).toContain('do script "echo \\"x\\""');
  });

  it('rejects non-macOS before probing local terminal apps', async () => {
    const runOsascript = vi.fn(async () => ({ ok: true }));
    const adapterFactory = vi.fn(() => ({ buildResumeCommand: () => 'codex resume sid' }));
    const result = await openLocalCliInIterm(ds(), {
      platform: 'linux',
      runOsascript,
      adapterFactory,
    });

    expect(result.ok).toBe(false);
    expect(!result.ok && result.error).toBe('unsupported_platform');
    expect(adapterFactory).not.toHaveBeenCalled();
    expect(runOsascript).not.toHaveBeenCalled();
  });

  it('launches iTerm by absolute app path first', async () => {
    const runOsascript = vi.fn(async () => ({ ok: true }));
    const result = await openLocalCliInIterm(ds(), {
      platform: 'darwin',
      mode: 'resume',
      runOsascript,
      adapterFactory: () => ({ buildResumeCommand: () => 'codex resume sid' }),
    });

    expect(result.ok).toBe(true);
    expect(runOsascript).toHaveBeenCalledTimes(1);
    expect(runOsascript.mock.calls[0][0][0]).toBe('-e');
    const script = runOsascript.mock.calls[0][0][1];
    expect(script).toContain('tell application "/Applications/iTerm.app"');
    expect(script).toContain("codex resume 'sid'");
  });

  it('tries iTerm absolute path, bundle id, then app name before Terminal fallback', async () => {
    const runOsascript = vi
      .fn()
      .mockResolvedValueOnce({ ok: false, stderr: 'path failed' })
      .mockResolvedValueOnce({ ok: false, stderr: 'bundle id failed' })
      .mockResolvedValueOnce({ ok: false, stderr: 'name failed' })
      .mockResolvedValueOnce({ ok: true });
    const result = await openLocalCliInIterm(ds(), {
      platform: 'darwin',
      mode: 'resume',
      runOsascript,
      adapterFactory: () => ({ buildResumeCommand: () => 'codex resume sid' }),
    });

    expect(result.ok).toBe(true);
    expect(runOsascript.mock.calls[0][0][1]).toContain('tell application "/Applications/iTerm.app"');
    expect(runOsascript.mock.calls[1][0][1]).toContain('tell application id "com.googlecode.iterm2"');
    expect(runOsascript.mock.calls[2][0][1]).toContain('tell application "iTerm"');
    expect(runOsascript.mock.calls[3][0][1]).toContain('tell application "/System/Applications/Utilities/Terminal.app"');
  });

  it('tries Terminal bundle id after the absolute Terminal path fails', async () => {
    const runOsascript = vi
      .fn()
      .mockResolvedValueOnce({ ok: false, stderr: 'path failed' })
      .mockResolvedValueOnce({ ok: false, stderr: 'bundle id failed' })
      .mockResolvedValueOnce({ ok: false, stderr: 'name failed' })
      .mockResolvedValueOnce({ ok: false, stderr: 'terminal path failed' })
      .mockResolvedValueOnce({ ok: true });
    const result = await openLocalCliInIterm(ds(), {
      platform: 'darwin',
      mode: 'resume',
      runOsascript,
      adapterFactory: () => ({ buildResumeCommand: () => 'codex resume sid' }),
    });

    expect(result.ok).toBe(true);
    expect(runOsascript.mock.calls[4][0][1]).toContain('tell application id "com.apple.Terminal"');
  });

  it('reports a local terminal error when neither iTerm nor Terminal.app can be opened', async () => {
    await withCommandFileTempRoot(async () => {
      const runOsascript = vi.fn(async () => ({ ok: false, stderr: 'automation denied' }));
      const scriptPaths: string[] = [];
      const runOpenCommand = vi.fn(async (args: string[]) => {
        scriptPaths.push(args[2]);
        return { ok: false, stderr: 'open failed' };
      });
      const result = await openLocalCliInIterm(ds(), {
        platform: 'darwin',
        mode: 'resume',
        runOsascript,
        runOpenCommand,
        adapterFactory: () => ({ buildResumeCommand: () => 'codex resume sid' }),
      });

      expect(result.ok).toBe(false);
      expect(!result.ok && result.error).toBe('terminal_unavailable');
      expect(!result.ok && result.message).toContain('AppleScript or Launch Services');
      expect(!result.ok && result.message).toContain('iTerm: open failed');
      expect(!result.ok && result.message).toContain('Terminal.app: open failed');
      expect(runOsascript).toHaveBeenCalledTimes(5);
      expect(runOpenCommand).toHaveBeenCalledTimes(2);
      expect(runOpenCommand.mock.calls.map(([args]) => args.slice(0, 2))).toEqual([
        ['-b', 'com.googlecode.iterm2'],
        ['-b', 'com.apple.Terminal'],
      ]);
      expect(scriptPaths[0]).toBe(scriptPaths[1]);
      expect(existsSync(dirname(scriptPaths[0]))).toBe(false);
    });
  });

  it('falls back to an async iTerm Launch Services request with a self-cleaning command file', async () => {
    await withCommandFileTempRoot(async (root) => {
      const fakeBin = mkdtempSync(join(root, 'bin-'));
      symlinkSync('/usr/bin/true', join(fakeBin, 'codex'));
      const runOsascript = vi.fn(async () => ({ ok: false, stderr: 'automation denied (-1743)' }));
      const runOpenCommand = vi.fn(async () => ({ ok: true }));
      const result = await openLocalCliInIterm(ds({ workingDir: root }), {
        platform: 'darwin',
        mode: 'resume',
        runOsascript,
        runOpenCommand,
        adapterFactory: () => ({ buildResumeCommand: () => 'codex resume sid' }),
      });

      expect(result.ok).toBe(true);
      expect(runOsascript).toHaveBeenCalledTimes(5);
      expect(runOpenCommand).toHaveBeenCalledTimes(1);
      const args = runOpenCommand.mock.calls[0][0];
      const scriptPath = args[2];
      const scriptDir = dirname(scriptPath);
      expect(args.slice(0, 2)).toEqual(['-b', 'com.googlecode.iterm2']);
      expect(scriptPath).toMatch(/botmux-open-command-.*open-cli\.command$/);
      expect(statSync(scriptPath).mode & 0o777).toBe(0o700);
      const script = readFileSync(scriptPath, 'utf8');
      const cleanup = `/bin/rm -rf -- '${scriptDir}' >/dev/null 2>&1 || true`;
      expect(script).toContain('#!/bin/bash\ncd /\n');
      expect(script).toContain(cleanup);
      expect(script.indexOf(cleanup)).toBeLessThan(script.indexOf("codex resume 'sid'"));
      execFileSync(scriptPath, [], { env: { ...process.env, PATH: `${fakeBin}:/usr/bin:/bin` } });
      expect(existsSync(scriptDir)).toBe(false);
    });
  });

  it('falls back to Terminal.app when iTerm is unavailable through Launch Services', async () => {
    await withCommandFileTempRoot(async () => {
      const runOsascript = vi.fn(async () => ({ ok: false, stderr: 'automation denied (-1743)' }));
      const runOpenCommand = vi
        .fn()
        .mockResolvedValueOnce({ ok: false, stderr: 'iTerm is not installed' })
        .mockResolvedValueOnce({ ok: true });
      const result = await openLocalCliInIterm(ds(), {
        platform: 'darwin',
        mode: 'resume',
        runOsascript,
        runOpenCommand,
        adapterFactory: () => ({ buildResumeCommand: () => 'codex resume sid' }),
      });

      expect(result.ok).toBe(true);
      expect(runOpenCommand).toHaveBeenCalledTimes(2);
      expect(runOpenCommand.mock.calls.map(([args]) => args.slice(0, 2))).toEqual([
        ['-b', 'com.googlecode.iterm2'],
        ['-b', 'com.apple.Terminal'],
      ]);
      expect(runOpenCommand.mock.calls[0][0][2]).toBe(runOpenCommand.mock.calls[1][0][2]);
    });
  });

  it('sweeps stale command dirs without touching similarly named botmux temp dirs', async () => {
    await withCommandFileTempRoot(async (root) => {
      const stale = mkdtempSync(join(root, 'botmux-open-command-'));
      const legacyStale = mkdtempSync(join(root, 'botmux-open-'));
      const recent = mkdtempSync(join(root, 'botmux-open-command-'));
      const unrelated = mkdtempSync(join(root, 'botmux-open-local-cli-'));
      const similarlyNamed = join(root, 'botmux-open-command-user-data');
      mkdirSync(similarlyNamed);
      const sentinel = join(similarlyNamed, 'keep.txt');
      writeFileSync(sentinel, 'keep');
      const old = new Date(Date.now() - 48 * 60 * 60 * 1000);
      utimesSync(stale, old, old);
      utimesSync(legacyStale, old, old);
      utimesSync(unrelated, old, old);
      utimesSync(similarlyNamed, old, old);

      const result = await openLocalCliInIterm(ds(), {
        platform: 'darwin',
        mode: 'resume',
        runOsascript: vi.fn(async () => ({ ok: false, stderr: 'automation denied' })),
        runOpenCommand: vi.fn(async () => ({ ok: false, stderr: 'open failed' })),
        adapterFactory: () => ({ buildResumeCommand: () => 'codex resume sid' }),
      });

      expect(result.ok).toBe(false);
      expect(existsSync(stale)).toBe(false);
      expect(existsSync(legacyStale)).toBe(false);
      expect(existsSync(recent)).toBe(true);
      expect(existsSync(unrelated)).toBe(true);
      expect(existsSync(sentinel)).toBe(true);
    });
  });

  it('launches TRAE in iTerm with traex resume instead of URL schemes', async () => {
    const runOsascript = vi.fn(async () => ({ ok: true }));
    const result = await openLocalCliInIterm(ds({
      session: { ...ds().session, cliId: 'traex', cliSessionId: 'trae-native' },
    }), {
      platform: 'darwin',
      mode: 'resume',
      runOsascript,
      adapterFactory: () => ({ buildResumeCommand: () => 'traex resume trae-native' }),
    });

    expect(result.ok).toBe(true);
    const script = runOsascript.mock.calls[0][0][1];
    expect(script).toContain('tell application "/Applications/iTerm.app"');
    expect(script).toContain("traex resume 'trae-native'");
    expect(script).not.toMatch(/\b(?:trae|traex):\/\//);
  });

  describe('qodercli', () => {
    it('supports qodercli in LOCAL_CLI_IDS and builds quoted --resume commands', () => {
      expect(LOCAL_CLI_IDS).toContain('qodercli');
      expect(supportsLocalCliOpen('qodercli')).toBe(true);

      const canonical = buildLocalCliOpenCommand(ds({
        session: { ...ds().session, cliId: 'qodercli', cliSessionId: "--help'bad" },
      }), {
        mode: 'resume',
        adapterFactory: (id) => createCliAdapterSync(id, '/bin/echo'),
      });
      expect(canonical).toEqual({
        ok: true,
        command: "cd '/tmp/project'\\''s dir' && qodercli --resume='--help'\\''bad'",
      });

      const spaceForm = buildLocalCliOpenCommand(ds({
        session: { ...ds().session, cliId: 'qodercli', cliSessionId: "native'id" },
      }), {
        mode: 'resume',
        adapterFactory: () => ({ buildResumeCommand: () => "qodercli --resume native'id" }),
      });
      expect(spaceForm).toEqual({
        ok: true,
        command: "cd '/tmp/project'\\''s dir' && qodercli --resume 'native'\\''id'",
      });

      const spaceQuotedForm = buildLocalCliOpenCommand(ds({
        session: { ...ds().session, cliId: 'qodercli', cliSessionId: 'uuid-123' },
      }), {
        mode: 'resume',
        adapterFactory: () => ({ buildResumeCommand: () => "qodercli --resume 'uuid-123'" }),
      });
      expect(spaceQuotedForm).toEqual({
        ok: true,
        command: "cd '/tmp/project'\\''s dir' && qodercli --resume 'uuid-123'",
      });
    });

    it('rejects malformed or shell-injected qodercli resume commands', () => {
      const session = ds({ session: { ...ds().session, cliId: 'qodercli', cliSessionId: 'uuid-123' } });
      for (const raw of [
        "qodercli --resume='uuid-123'; touch /tmp/pwn",
        "qodercli --resume='uuid-123'\ntouch /tmp/pwn",
        "qodercli --resume 'uuid-123'; touch /tmp/pwn",
        "qodercli --resume=''",
        "qodercli --resume ''",
        'qodercli --resume=unquoted',
        'qodercli --session uuid-123',
        'qodercli://resume/uuid-123',
      ]) {
        const result = buildLocalCliOpenCommand(session, {
          mode: 'resume',
          adapterFactory: () => ({ buildResumeCommand: () => raw }),
        });
        expect(result).toMatchObject({ ok: false, error: 'missing_resume_id' });
      }
    });

    it('injects QODER_CONFIG_DIR and honours envUnset without leaking secrets', () => {
      vi.stubEnv('QODER_CONFIG_DIR', '/srv/ambient-qoder');
      try {
        const explicit = buildLocalCliOpenCommand(ds({
          session: { ...ds().session, cliId: 'qodercli', cliSessionId: 'qoder-sess-1' },
          initConfig: {
            cliId: 'qodercli',
            env: {
              QODER_CONFIG_DIR: "/srv/qoder bot's",
              QODER_PERSONAL_ACCESS_TOKEN: 'pat-do-not-leak',
              SECRET_TOKEN: 'secret-do-not-leak',
            },
          } as DaemonSession['initConfig'],
        }), {
          mode: 'resume',
          adapterFactory: (id) => createCliAdapterSync(id, '/bin/echo'),
        });
        expect(explicit).toEqual({
          ok: true,
          command: "cd '/tmp/project'\\''s dir' && QODER_CONFIG_DIR='/srv/qoder bot'\\''s' qodercli --resume='qoder-sess-1'",
        });
        if (explicit.ok) {
          expect(explicit.command).not.toContain('pat-do-not-leak');
          expect(explicit.command).not.toContain('secret-do-not-leak');
        }

        const unset = buildLocalCliOpenCommand(ds({
          session: { ...ds().session, cliId: 'qodercli', cliSessionId: 'qoder-sess-1' },
          initConfig: {
            cliId: 'qodercli',
            env: {},
            envUnset: ['QODER_CONFIG_DIR'],
          } as DaemonSession['initConfig'],
        }), {
          mode: 'resume',
          adapterFactory: (id) => createCliAdapterSync(id, '/bin/echo'),
        });
        expect(unset).toEqual({
          ok: true,
          command: "cd '/tmp/project'\\''s dir' && env -u QODER_CONFIG_DIR qodercli --resume='qoder-sess-1'",
        });
        if (unset.ok) {
          expect(unset.command).not.toContain('/srv/ambient-qoder');
        }
      } finally {
        vi.unstubAllEnvs();
      }
    });
  });

  describe('atomcode', () => {
    it('supports atomcode in LOCAL_CLI_IDS and builds quoted resume commands without acp- prefix', () => {
      expect(LOCAL_CLI_IDS).toContain('atomcode');
      expect(supportsLocalCliOpen('atomcode')).toBe(true);

      const canonical = buildLocalCliOpenCommand(ds({
        session: { ...ds().session, cliId: 'atomcode', cliSessionId: "acp---help'bad" },
      }), {
        mode: 'resume',
        adapterFactory: (id) => createCliAdapterSync(id, '/bin/echo'),
      });
      expect(canonical).toEqual({
        ok: true,
        command: "cd '/tmp/project'\\''s dir' && atomcode resume '--help'\\''bad'",
      });

      const spaceForm = buildLocalCliOpenCommand(ds({
        session: { ...ds().session, cliId: 'atomcode', cliSessionId: "native'id" },
      }), {
        mode: 'resume',
        adapterFactory: () => ({ buildResumeCommand: () => "atomcode resume native'id" }),
      });
      expect(spaceForm).toEqual({
        ok: true,
        command: "cd '/tmp/project'\\''s dir' && atomcode resume 'native'\\''id'",
      });

      const bareQuoted = buildLocalCliOpenCommand(ds({
        session: { ...ds().session, cliId: 'atomcode', cliSessionId: 'uuid-123' },
      }), {
        mode: 'resume',
        adapterFactory: (id) => createCliAdapterSync(id, '/bin/echo'),
      });
      expect(bareQuoted).toEqual({
        ok: true,
        command: "cd '/tmp/project'\\''s dir' && atomcode resume 'uuid-123'",
      });
    });

    it('rejects malformed or shell-injected atomcode resume commands', () => {
      const session = ds({ session: { ...ds().session, cliId: 'atomcode', cliSessionId: 'acp-uuid-123' } });
      for (const raw of [
        "atomcode resume 'uuid-123'; touch /tmp/pwn",
        "atomcode resume 'uuid-123'\ntouch /tmp/pwn",
        "atomcode resume 'uuid-123' --extra",
        "atomcode resume ''",
        "atomcode resume 'a''b'",
        'atomcode --resume uuid-123',
        "atomcode --resume 'uuid-123'",
        'atomcode://resume/uuid-123',
      ]) {
        const result = buildLocalCliOpenCommand(session, {
          mode: 'resume',
          adapterFactory: () => ({ buildResumeCommand: () => raw }),
        });
        expect(result).toMatchObject({ ok: false, error: 'missing_resume_id' });
      }
    });

    it('injects ATOMCODE_HOME and honours envUnset without leaking secrets', () => {
      vi.stubEnv('ATOMCODE_HOME', '/srv/ambient-atomcode');
      try {
        const explicit = buildLocalCliOpenCommand(ds({
          session: { ...ds().session, cliId: 'atomcode', cliSessionId: 'acp-atom-sess-1' },
          initConfig: {
            cliId: 'atomcode',
            env: {
              ATOMCODE_HOME: "/srv/atomcode bot's",
              ATOMCODE_API_KEY: 'key-do-not-leak',
              SECRET_TOKEN: 'secret-do-not-leak',
            },
          } as DaemonSession['initConfig'],
        }), {
          mode: 'resume',
          adapterFactory: (id) => createCliAdapterSync(id, '/bin/echo'),
        });
        expect(explicit).toEqual({
          ok: true,
          command: "cd '/tmp/project'\\''s dir' && ATOMCODE_HOME='/srv/atomcode bot'\\''s' atomcode resume 'atom-sess-1'",
        });
        if (explicit.ok) {
          expect(explicit.command).not.toContain('key-do-not-leak');
          expect(explicit.command).not.toContain('secret-do-not-leak');
        }

        const unset = buildLocalCliOpenCommand(ds({
          session: { ...ds().session, cliId: 'atomcode', cliSessionId: 'acp-atom-sess-1' },
          initConfig: {
            cliId: 'atomcode',
            env: {},
            envUnset: ['ATOMCODE_HOME'],
          } as DaemonSession['initConfig'],
        }), {
          mode: 'resume',
          adapterFactory: (id) => createCliAdapterSync(id, '/bin/echo'),
        });
        expect(unset).toEqual({
          ok: true,
          command: "cd '/tmp/project'\\''s dir' && env -u ATOMCODE_HOME atomcode resume 'atom-sess-1'",
        });
        if (unset.ok) {
          expect(unset.command).not.toContain('/srv/ambient-atomcode');
        }
      } finally {
        vi.unstubAllEnvs();
      }
    });
  });
});
