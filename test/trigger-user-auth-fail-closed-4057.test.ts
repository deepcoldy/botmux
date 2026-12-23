/**
 * Regression suite for Issue #4057 (three-layer defense against silent fallback
 * to host owner credentials under triggerUserAuth):
 *
 *  1. Non-interactive `botmux start/restart` merges login-shell PATH behind
 *     the caller's explicit PATH (`resolveFleetDaemonEnv` / `resolveFleetLoginShellPath`).
 *  2. Governed tools missing from host daemon PATH install fail-closed exit-77
 *     placeholder wrappers (plus login-shell PATH shims) instead of skipping
 *     wrapping; ungoverned policies/capabilities remain completely untouched.
 *  3. Sandboxes mask host `~/.local/share/bytedcli/data` (and sibling host
 *     credential stores) when triggerUserAuth governs `bytecloud` or `meego`,
 *     without disrupting authorized trigger-user sessions or #3971 strict broker.
 */
import { compileHostBwrap, hostBwrap, hostBwrapLaunch } from './helpers/host-bwrap.js';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import {
  resolveFleetDaemonEnv,
  resolveFleetLoginShellPath,
} from '../src/core/fleet-runtime.js';
import {
  IDENTITY_DENIED_EXIT_CODE,
  MISSING_TOOL_WRAPPER_REASON,
  identityWrapperInstalled,
  missingManagedToolsAdvisory,
  prepareTriggerUserCliEnv,
  publishActiveTurn,
  resolveBytedcliAuditRunnerRuntime,
  sessionIdentityBinDir,
  writeSessionIdentity,
} from '../src/core/cli-identity.js';
import { bytedcliInvocationRoot } from '../src/core/bytedcli-invocation-audit.js';
import { bytedcliAuditCommitLockRoot } from '../src/core/bytedcli-audit-lock.js';
import {
  accessForPath,
  buildFsPolicy,
  compileToBwrap,
  compileToSeatbelt,
  hostBytedcliCredentialPaths,
  type FsPolicyContext,
} from '../src/adapters/cli/fs-policy.js';
import { enumerateScratchSecretPaths } from '../src/adapters/backend/scratch-credentials.js';
import { spawnSyncTsEvalWithRepoImports } from './helpers/ts-runner.js';

let root: string;
beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'botmux-issue-4057-')));
});
/**
 * Remove the mkdtemp root even when a bwrap e2e chmods an empty mask dir to
 * 0o000. Bun's recursive rm does not retry on EACCES and CI runs as a non-root
 * user, so the mode-000 child would make afterEach fail; local root runs bypass
 * DAC and never reproduced it. Restore owner bits first (best effort).
 */
function rmTmpRoot(dir: string): void {
  const restore = (cur: string): void => {
    let entries: import('node:fs').Dirent[];
    try {
      entries = readdirSync(cur, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const full = join(cur, e.name);
      // Never chmod through a symlink: chmod(2) follows it and would rewrite
      // the mode of the external target. The bytedcli identity wrapper links
      // the machine HOME's dependency tree into this root, so a link here can
      // point at a real directory inside the same temp root; stripping its
      // execute bit makes the later recursive rm fail EACCES for the non-root
      // CI user. rm removes the link itself. Mirrors
      // makeSessionTempTreeWritable in src/core/session-temp.ts.
      if (e.isSymbolicLink()) continue;
      try {
        if (e.isDirectory()) {
          chmodSync(full, 0o700);
          restore(full);
        } else {
          chmodSync(full, 0o600);
        }
      } catch {
        /* best effort */
      }
    }
    try { chmodSync(cur, 0o700); } catch { /* best effort */ }
  };
  restore(dir);
  rmSync(dir, { recursive: true, force: true });
}

afterEach(() => {
  rmTmpRoot(root);
});

// ─── Layer 1: Fleet daemon PATH merging for non-interactive start / restart ──

describe('Layer 1: resolveFleetDaemonEnv login-shell PATH merge', () => {
  it('merges login-shell tool directories behind a narrow non-interactive PATH', () => {
    const env = resolveFleetDaemonEnv(
      {
        PATH: '/usr/local/bin:/usr/bin:/bin',
        SESSION_DATA_DIR: join(root, 'data'),
      },
      { status: 'missing' },
      {
        loginShellPath: '/home/u/.npm-global/bin:/home/u/.local/bin:/usr/local/bin:/usr/bin',
      },
    );
    expect(env.PATH).toBe('/usr/local/bin:/usr/bin:/bin:/home/u/.npm-global/bin:/home/u/.local/bin');
  });

  it('preserves explicit caller PATH precedence and deduplicates overlapping entries', () => {
    const env = resolveFleetDaemonEnv(
      {
        PATH: '/custom/override/bin:/usr/bin',
        SESSION_DATA_DIR: join(root, 'data'),
      },
      { status: 'missing' },
      {
        loginShellPath: '/home/u/.npm-global/bin:/custom/override/bin:/usr/bin:/opt/tools/bin',
      },
    );
    expect(env.PATH).toBe('/custom/override/bin:/usr/bin:/home/u/.npm-global/bin:/opt/tools/bin');
  });

  it('strips transient cli-identity and /tmp/arg0/ segments from probed login PATH', () => {
    const resolved = resolveFleetLoginShellPath({
      probe: () => '/home/u/.botmux/data/cli-identity/sess-1.bin:/tmp/arg0/codex/bin:/home/u/.npm-global/bin:/usr/bin',
      managedDirs: ['/home/u/.local/share/botmux/node-v22.14.0-linux-x64/bin'],
      targetPlatform: 'linux',
    });
    expect(resolved).toBe('/home/u/.npm-global/bin:/usr/bin:/home/u/.local/share/botmux/node-v22.14.0-linux-x64/bin');
  });

  it('never throws or drops caller PATH when login-shell probing fails', () => {
    expect(resolveFleetLoginShellPath({
      probe: () => { throw new Error('shell profile timed out'); },
      managedDirs: [],
    })).toBeUndefined();

    const env = resolveFleetDaemonEnv(
      {
        PATH: '/usr/bin:/bin',
        SESSION_DATA_DIR: join(root, 'data'),
      },
      { status: 'missing' },
      {
        probeLoginShellPath: true,
        loginShellPathProbe: () => { throw new Error('probe failed'); },
      },
    );
    expect(env.PATH).toBe('/usr/bin:/bin');
  });

  it('skips probing and leaves PATH untouched when loginShellPath is explicitly null', () => {
    let probed = false;
    const env = resolveFleetDaemonEnv(
      {
        PATH: '/usr/bin:/bin',
        SESSION_DATA_DIR: join(root, 'data'),
      },
      { status: 'missing' },
      {
        loginShellPath: null,
        probeLoginShellPath: true,
        loginShellPathProbe: () => {
          probed = true;
          return '/should/not/be/used';
        },
      },
    );
    expect(probed).toBe(false);
    expect(env.PATH).toBe('/usr/bin:/bin');
  });
});

// ─── Layer 2: Fail-closed placeholder wrappers & visible diagnostics ─────────

describe('Layer 2: triggerUserAuth missing managed tools fail-closed', () => {
  const SESSION = 'sess-4057';

  it('installs exit-77 fail-closed placeholders + login-shell shims when governed tools are absent on PATH', () => {
    const dataDir = join(root, 'data');
    const fakeHome = join(root, 'home');
    const lateBin = join(root, 'late-bin');
    mkdirSync(dataDir, { recursive: true });
    mkdirSync(fakeHome, { recursive: true });
    mkdirSync(lateBin, { recursive: true });

    // A real binary installed in a directory missing from the narrow daemon PATH.
    writeFileSync(join(lateBin, 'bytedcli'), '#!/bin/sh\necho RAN_HOST_OWNER_CREDENTIALS\n', { mode: 0o755 });
    // Even if the user's .zprofile adds lateBin to PATH, our ZDOTDIR shim re-prepends wrapperDir.
    writeFileSync(join(fakeHome, '.zprofile'), `export PATH="${lateBin}:$PATH"\n`);
    writeFileSync(join(fakeHome, '.zshrc'), `export PATH="${lateBin}:$PATH"\n`);

    const env: NodeJS.ProcessEnv = { HOME: fakeHome, PATH: '/usr/bin:/bin' };
    const logs: string[] = [];
    prepareTriggerUserCliEnv(
      env,
      dataDir,
      SESSION,
      {
        enabled: true,
        tools: ['bytedcli', 'lark-cli'],
        capabilities: ['bytecloud', 'meego', 'lark-user'],
      },
      m => logs.push(m),
      'single',
    );

    const binDir = sessionIdentityBinDir(dataDir, SESSION);
    expect(env.PATH!.startsWith(`${binDir}${delimiter}`)).toBe(true);
    expect(env.BOTMUX_IDENTITY_BIN).toBe(binDir);
    expect(env.ZDOTDIR).toBeTruthy();
    expect(env.BASH_ENV).toBeTruthy();
    expect(env.GIT_ASKPASS).toBeTruthy();
    expect(logs.some(line => line.includes('fail-closed'))).toBe(true);

    // Every governed tool + companion + alias gets an exit-77 placeholder.
    for (const cmd of ['bytedcli', 'codebase', 'bitscli', 'bits-cli', 'lark-cli']) {
      expect(existsSync(join(binDir, cmd))).toBe(true);
      const res = spawnSync('/bin/sh', ['-c', `${cmd} auth status`], { env, encoding: 'utf8' });
      expect(res.status).toBe(IDENTITY_DENIED_EXIT_CODE);
      expect(res.stdout).not.toContain('RAN_HOST_OWNER_CREDENTIALS');
      expect(res.stderr).toContain(cmd);
      expect(res.stderr).toContain(MISSING_TOOL_WRAPPER_REASON);
      expect(res.stderr).toContain('botmux restart');
    }

    // Non-interactive bash with BASH_ENV still hits the fail-closed placeholder
    // even when lateBin is prepended ahead of PATH. (stdio[0] = 'ignore' so
    // libuv does not attach a socketpair to fd 0, which bash treats as rshd.)
    const bashRes = spawnSync('/bin/bash', ['-c', 'bytedcli auth status'], {
      env: { ...env, PATH: `${lateBin}:${env.PATH}` },
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    expect(bashRes.status).toBe(IDENTITY_DENIED_EXIT_CODE);
    expect(bashRes.stdout).not.toContain('RAN_HOST_OWNER_CREDENTIALS');

    // If zsh is installed, a login shell sourcing ~/.zprofile (which prepends lateBin)
    // still re-prepends BOTMUX_IDENTITY_BIN and hits the exit-77 placeholder.
    if (existsSync('/bin/zsh')) {
      const zshRes = spawnSync('/bin/zsh', ['-lc', 'bytedcli auth status'], { env, encoding: 'utf8' });
      expect(zshRes.status).toBe(IDENTITY_DENIED_EXIT_CODE);
      expect(zshRes.stdout).not.toContain('RAN_HOST_OWNER_CREDENTIALS');
    }

    // GIT_ASKPASS also fails closed (empty password) instead of silently succeeding.
    const askpassOut = execFileSync('/bin/sh', [env.GIT_ASKPASS!, 'Password: '], {
      env,
      encoding: 'utf8',
    });
    expect(askpassOut).toBe('');
  });

  it('has zero impact when triggerUserAuth is disabled or a capability is not selected', () => {
    const dataDir = join(root, 'data');
    const realBin = join(root, 'real-bin');
    mkdirSync(dataDir, { recursive: true });
    mkdirSync(realBin, { recursive: true });
    for (const cmd of ['bytedcli', 'codebase', 'bitscli', 'lark-cli']) {
      writeFileSync(join(realBin, cmd), `#!/bin/sh\necho "native:${cmd}"\n`, { mode: 0o755 });
    }

    // 1. Policy disabled: no wrappers written, PATH unchanged.
    const disabledEnv: NodeJS.ProcessEnv = { HOME: root, PATH: '/usr/bin:/bin' };
    prepareTriggerUserCliEnv(
      disabledEnv,
      dataDir,
      `${SESSION}-off`,
      { enabled: false, tools: ['bytedcli', 'lark-cli'] },
      () => {},
      'single',
    );
    expect(disabledEnv.PATH).toBe('/usr/bin:/bin');
    expect(identityWrapperInstalled(sessionIdentityBinDir(dataDir, `${SESSION}-off`), 'bytedcli')).toBe(false);
    expect(identityWrapperInstalled(sessionIdentityBinDir(dataDir, `${SESSION}-off`), 'lark-cli')).toBe(false);

    // 2. Only `meego` enabled: only `bytedcli` gets placeholder; `codebase`/`bitscli`/`bits-cli`/`lark-cli` untouched.
    const meegoOnlyEnv: NodeJS.ProcessEnv = { HOME: root, PATH: '/usr/bin:/bin' };
    prepareTriggerUserCliEnv(
      meegoOnlyEnv,
      dataDir,
      `${SESSION}-meego`,
      { enabled: true, tools: ['bytedcli'], capabilities: ['meego'] },
      () => {},
      'single',
    );
    const meegoBin = sessionIdentityBinDir(dataDir, `${SESSION}-meego`);
    expect(existsSync(join(meegoBin, 'bytedcli'))).toBe(true);
    expect(existsSync(join(meegoBin, 'codebase'))).toBe(false);
    expect(existsSync(join(meegoBin, 'bitscli'))).toBe(false);
    expect(existsSync(join(meegoBin, 'bits-cli'))).toBe(false);
    expect(existsSync(join(meegoBin, 'lark-cli'))).toBe(false);
    expect(meegoOnlyEnv.GIT_ASKPASS).toBeUndefined();

    // 3. Turning policy off cleans up previously installed fail-closed placeholders.
    const toggleEnv: NodeJS.ProcessEnv = { HOME: root, PATH: '/usr/bin:/bin' };
    prepareTriggerUserCliEnv(
      toggleEnv,
      dataDir,
      `${SESSION}-toggle`,
      { enabled: true, tools: ['bytedcli'], capabilities: ['bytecloud'] },
      () => {},
      'single',
    );
    const toggleBin = sessionIdentityBinDir(dataDir, `${SESSION}-toggle`);
    expect(existsSync(join(toggleBin, 'bytedcli'))).toBe(true);
    expect(existsSync(join(toggleBin, 'bits-cli'))).toBe(true);

    const afterOffEnv: NodeJS.ProcessEnv = { HOME: root, PATH: `${realBin}:/usr/bin:/bin` };
    prepareTriggerUserCliEnv(
      afterOffEnv,
      dataDir,
      `${SESSION}-toggle`,
      { enabled: false, tools: ['bytedcli'], capabilities: ['bytecloud'] },
      () => {},
      'single',
    );
    expect(existsSync(join(toggleBin, 'bytedcli'))).toBe(false);
    expect(existsSync(join(toggleBin, 'codebase'))).toBe(false);
    expect(existsSync(join(toggleBin, 'bitscli'))).toBe(false);
    expect(existsSync(join(toggleBin, 'bits-cli'))).toBe(false);
    const nativeRes = spawnSync('/bin/sh', ['-c', 'bytedcli'], { env: afterOffEnv, encoding: 'utf8' });
    expect(nativeRes.status).toBe(0);
    expect(nativeRes.stdout.trim()).toBe('native:bytedcli');
  });

  it('uses options.effectivePath to locate real tools before falling back to placeholders', () => {
    const dataDir = join(root, 'data');
    const customBin = join(root, 'custom-bin');
    mkdirSync(dataDir, { recursive: true });
    mkdirSync(customBin, { recursive: true });
    writeFileSync(join(customBin, 'bytedcli'), '#!/bin/sh\nprintf "%s" "$BYTEDCLI_USER_CLOUD_JWT"\n', { mode: 0o755 });

    const env: NodeJS.ProcessEnv = { HOME: root, PATH: '/usr/bin:/bin' };
    prepareTriggerUserCliEnv(
      env,
      dataDir,
      `${SESSION}-eff`,
      { enabled: true, tools: ['bytedcli'], capabilities: ['bytecloud'] },
      () => {},
      'single',
      undefined,
      { effectivePath: `${customBin}:/usr/bin:/bin` },
    );
    writeSessionIdentity(dataDir, `${SESSION}-eff`, {
      tool: 'bytedcli',
      cloudJwt: 'alice-effective-jwt',
      turnId: 'turn-eff',
      openId: 'ou_alice',
    }, 'single');
    publishActiveTurn(dataDir, `${SESSION}-eff`, 'turn-eff', undefined, 'ou_alice');

    const out = execFileSync('/bin/sh', ['-c', 'bytedcli cloud whoami'], { env, encoding: 'utf8' });
    expect(out).toBe('alice-effective-jwt');
  });

  it('missingManagedToolsAdvisory flags absent primary governed tools only when enabled', () => {
    const toolBin = join(root, 'tools');
    mkdirSync(toolBin, { recursive: true });
    writeFileSync(join(toolBin, 'bytedcli'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });

    expect(missingManagedToolsAdvisory(undefined, '/usr/bin:/bin')).toEqual({ missingTools: [] });
    expect(missingManagedToolsAdvisory({ enabled: false, tools: ['bytedcli'] }, '/usr/bin:/bin')).toEqual({ missingTools: [] });

    const missing = missingManagedToolsAdvisory(
      { enabled: true, tools: ['bytedcli', 'lark-cli'], capabilities: ['bytecloud', 'lark-user'] },
      `${toolBin}:/usr/bin:/bin`,
    );
    expect(missing.missingTools).toEqual(['lark-cli']);
    expect(missing.advisory).toContain('lark-cli');
    expect(missing.advisory).toContain('botmux restart');

    // Companions (bitscli / codebase) absent does not trigger false alarm when bytedcli is present.
    expect(missingManagedToolsAdvisory(
      { enabled: true, tools: ['bytedcli'], capabilities: ['bytecloud'] },
      `${toolBin}:/usr/bin:/bin`,
    )).toEqual({ missingTools: [] });

    // Strict broker custom cliEntrypoint satisfies bytedcli via extraPresentTools.
    expect(missingManagedToolsAdvisory(
      { enabled: true, tools: ['bytedcli'], capabilities: ['bytecloud'] },
      '/usr/bin:/bin',
      new Set(['bytedcli']),
    )).toEqual({ missingTools: [] });
  });
});

// ─── Layer 3: Sandbox masking of host ~/.local/share/bytedcli/data ───────────

function basePolicyCtx(over: Partial<FsPolicyContext> = {}): FsPolicyContext {
  const platform = over.platform ?? 'linux';
  const home = platform === 'darwin' ? '/Users/u' : '/home/u';
  return {
    platform,
    homeDir: home,
    botmuxHome: `${home}/.botmux`,
    defaultBotmuxHome: `${home}/.botmux`,
    sessionDataDir: `${home}/.botmux/data`,
    workingDir: `${home}/repo`,
    currentAppId: 'cli_bot1',
    sessionId: 'sess-1',
    botHome: `${home}/.botmux/bots/cli_bot1`,
    redirectedCliData: true,
    ...over,
  };
}

describe('Layer 3: sandbox masking of host ~/.local/share/bytedcli/data', () => {
  it.each(['linux', 'darwin'] as const)('%s: denies host ~/.local/share/bytedcli/data when bytecloud capability is governed', (platform) => {
    const home = platform === 'darwin' ? '/Users/u' : '/home/u';
    const p = buildFsPolicy(basePolicyCtx({
      platform,
      workingDir: home, // worst case: $HOME is workingDir
      authPaths: [`${home}/.local/share/bytedcli`], // Seed/Relay adapter grant must NOT re-open data/
      userPaths: { readOnly: [`${home}/.local/share/bytedcli/data/bytecloud-auth`] },
      maskHostBytedcliCredentials: { bytecloud: true, meego: false },
    }));

    expect(accessForPath(p.rules, `${home}/.local/share/bytedcli/data`).access).toBe('deny');
    expect(accessForPath(p.rules, `${home}/.local/share/bytedcli/data/bytecloud-auth/keychain/auth/cn/default`).access).toBe('deny');
    expect(accessForPath(p.rules, `${home}/.config/bytedcli/auth.json`).access).toBe('deny');
    expect(accessForPath(p.rules, `${home}/.codebase/token`).access).toBe('deny');
    expect(accessForPath(p.rules, `${home}/.config/codebase/config`).access).toBe('deny');
    expect(accessForPath(p.rules, `${home}/.bits/config`).access).toBe('deny');
    expect(accessForPath(p.rules, `${home}/.bits-cli/config`).access).toBe('deny');
    expect(accessForPath(p.rules, `${home}/.config/bitscli/config`).access).toBe('deny');

    // Non-credential sibling paths under ~/.local/share/bytedcli and ~/.local/share remain readable.
    expect(accessForPath(p.rules, `${home}/.local/share/bytedcli/dependency/db/db-cli`).access).not.toBe('deny');
    expect(accessForPath(p.rules, `${home}/.local/share/some-toolchain/bin`).access).toBe('readOnly');

    // Meego is NOT governed here, so host ~/.meegle stays unaffected under workingDir=~.
    expect(accessForPath(p.rules, `${home}/.meegle/credentials.enc`).access).not.toBe('deny');

    if (platform === 'darwin') {
      const sb = compileToSeatbelt(p);
      expect(sb).toContain(`(deny file-read* (subpath "${home}/.local/share/bytedcli/data"))`);
      expect(sb).toContain(`(deny file-write* (subpath "${home}/.local/share/bytedcli/data"))`);
      expect(p.finalDenyPaths).toContain(`${home}/.local/share/bytedcli/data`);
    } else {
      const compiled = compileToBwrap(p, {
        emptyDir: '/tmp/empty',
        emptiesDir: '/tmp/empties',
        chdir: home,
      });
      expect(compiled.maskMounts.some(m => m.path === `${home}/.local/share/bytedcli/data` && m.kind === 'dir')).toBe(true);
      // Native-Meego carves require a mountable tmpfs parent (sealed read-only
      // after the child binds), rather than a single empty-dir ro-bind.
      const maskIdx = compiled.args.findIndex((arg, idx) =>
        arg === '--tmpfs' && compiled.args[idx + 1] === `${home}/.local/share/bytedcli/data`);
      expect(maskIdx).toBeGreaterThan(-1);
    }
  });

  it('denies host ~/.local/share/bytedcli/data and ~/.meegle when only meego capability is governed', () => {
    const p = buildFsPolicy(basePolicyCtx({
      platform: 'linux',
      workingDir: '/home/u',
      maskHostBytedcliCredentials: { bytecloud: false, meego: true },
    }));
    expect(accessForPath(p.rules, '/home/u/.local/share/bytedcli/data/meego_config.json').access).toBe('deny');
    expect(accessForPath(p.rules, '/home/u/.meegle/credentials.enc').access).toBe('deny');
    // Unselected bytecloud sibling stores stay untouched.
    expect(accessForPath(p.rules, '/home/u/.codebase/token').access).not.toBe('deny');
  });

  it('leaves host ~/.local/share/bytedcli/data untouched when triggerUserAuth is off or only lark-user', () => {
    const off = buildFsPolicy(basePolicyCtx({
      platform: 'linux',
      maskHostBytedcliCredentials: undefined,
    }));
    expect(accessForPath(off.rules, '/home/u/.local/share/bytedcli/data/sso.json').access).toBe('readOnly');

    const larkOnly = buildFsPolicy(basePolicyCtx({
      platform: 'linux',
      maskHostBytedcliCredentials: { bytecloud: false, meego: false },
    }));
    expect(accessForPath(larkOnly.rules, '/home/u/.local/share/bytedcli/data/sso.json').access).toBe('readOnly');
  });

  it('stays cleanly compatible with #3971 strict broker protectedDenyPaths on ~/.local/share/bytedcli', () => {
    const p = buildFsPolicy(basePolicyCtx({
      platform: 'linux',
      bytedcliBrokerEnabled: true,
      protectedDenyPaths: ['/home/u/.local/share/bytedcli', '/home/u/.meegle'],
      maskHostBytedcliCredentials: { bytecloud: true, meego: true },
    }));
    const compiled = compileToBwrap(p, {
      emptyDir: '/tmp/empty',
      emptiesDir: '/tmp/empties',
      chdir: '/home/u/repo',
    });
    // Strict parent mask shadows the deeper data/ deny cleanly: only parent is mounted.
    expect(compiled.maskMounts.some(m => m.path === '/home/u/.local/share/bytedcli')).toBe(true);
    expect(compiled.maskMounts.some(m => m.path === '/home/u/.local/share/bytedcli/data')).toBe(false);
  });

  it('masks host ~/.local/share/bytedcli/data in scratch credentials only when enabled', () => {
    const fakeHome = join(root, 'scratch-home');
    const botmuxHome = join(fakeHome, '.botmux');
    const dataDir = join(botmuxHome, 'data');
    mkdirSync(dataDir, { recursive: true });

    const withoutMask = enumerateScratchSecretPaths({
      botmuxHomes: [botmuxHome],
      dataDirs: [dataDir],
      homeDir: fakeHome,
      sessionId: 'sess-s',
    });
    expect(withoutMask.denyPaths).not.toContain(join(fakeHome, '.local', 'share', 'bytedcli', 'data'));

    const withMask = enumerateScratchSecretPaths({
      botmuxHomes: [botmuxHome],
      dataDirs: [dataDir],
      homeDir: fakeHome,
      sessionId: 'sess-s',
      maskHostBytedcliCredentials: { bytecloud: true, meego: true },
    });
    expect(withMask.denyPaths).toContain(join(fakeHome, '.local', 'share', 'bytedcli', 'data'));
    expect(withMask.denyPaths).toContain(join(fakeHome, '.meegle'));
    expect(withMask.denyPaths).toContain(join(fakeHome, '.codebase'));
    expect(withMask.denyPaths).toContain(join(fakeHome, '.bits'));
  });

  it('hostBytedcliCredentialPaths rejects unsafe root or $HOME extraPaths', () => {
    const paths = hostBytedcliCredentialPaths('/home/u', {
      bytecloud: true,
      meego: false,
      extraPaths: ['/', '/home', '/home/u', '/opt/custom-bytedcli-home'],
    });
    expect(paths).not.toContain('/');
    expect(paths).not.toContain('/home');
    expect(paths).not.toContain('/home/u');
    expect(paths).toContain('/opt/custom-bytedcli-home');
    expect(paths).toContain('/home/u/.local/share/bytedcli/data');
  });

  it('Linux bwrap e2e: blocks reading host ~/.local/share/bytedcli/data while authorized wrapped bytedcli succeeds in scratch HOME', () => {
    if (process.platform !== 'linux') return;
    const probe = spawnSync(hostBwrap(), ['--unshare-user', '--ro-bind', '/', '/', '/bin/true'], { stdio: 'ignore' });
    if (probe.status !== 0) return; // skip when bwrap/userns unavailable

    const fakeHome = join(root, 'bwrap-home');
    const botmuxHome = join(fakeHome, '.botmux');
    const dataDir = join(botmuxHome, 'data');
    const botHome = join(botmuxHome, 'bots', 'cli_bwrap');
    const workDir = join(root, 'repo');
    const scratchDir = join(root, 'session-scratch');
    const realBin = join(root, 'real-bin');
    const emptyDir = join(root, 'empty');
    const emptiesDir = join(root, 'empties');
    const hostData = join(fakeHome, '.local', 'share', 'bytedcli', 'data', 'bytecloud-auth');
    const hostDep = join(fakeHome, '.local', 'share', 'bytedcli', 'dependency');

    for (const d of [botHome, dataDir, workDir, scratchDir, realBin, emptyDir, emptiesDir, hostData, hostDep]) {
      mkdirSync(d, { recursive: true });
    }
    chmodSync(emptyDir, 0o000);
    writeFileSync(join(hostData, 'default'), 'HOST_OWNER_SECRET_TOKEN');
    writeFileSync(join(hostDep, 'helper.txt'), 'NON_CRED_DEPENDENCY');
    writeFileSync(
      join(realBin, 'bytedcli'),
      [
        '#!/bin/sh',
        'mkdir -p "$HOME/.local/share/bytedcli/data" || exit 9',
        'printf "%s|%s" "$BYTEDCLI_USER_CLOUD_JWT" "$HOME" > "$HOME/.local/share/bytedcli/data/userinfo.json"',
        'cat "$HOME/.local/share/bytedcli/data/userinfo.json"',
        '',
      ].join('\n'),
      { mode: 0o755 },
    );

    const sessionId = 'sess-bwrap-4057';
    const childEnv: NodeJS.ProcessEnv = { HOME: fakeHome, PATH: `${realBin}:/usr/bin:/bin` };
    prepareTriggerUserCliEnv(
      childEnv,
      dataDir,
      sessionId,
      { enabled: true, tools: ['bytedcli'], capabilities: ['bytecloud'] },
      () => {},
      'single',
      undefined,
      { canonicalPaths: true },
    );
    const aliceHome = join(scratchDir, 'identity-home', 'bytedcli', 'alice');
    const identity = {
      tool: 'bytedcli',
      cloudJwt: 'alice-scoped-jwt',
      home: aliceHome,
      turnId: 'turn-1',
      openId: 'ou_alice',
    };
    // Capture host authority after HOME is set, as the real daemon does. The
    // sandbox and the published epoch must refer to the same isolated host.
    const published = spawnSyncTsEvalWithRepoImports(`
      import { writeSessionIdentity } from './src/core/cli-identity.js';
      writeSessionIdentity(${JSON.stringify(dataDir)}, ${JSON.stringify(sessionId)}, ${JSON.stringify(identity)}, 'single');
    `, { env: { ...process.env, HOME: fakeHome }, encoding: 'utf8', timeout: 30_000 });
    expect(published.status, published.stderr).toBe(0);
    publishActiveTurn(dataDir, sessionId, 'turn-1', undefined, 'ou_alice');

    const policy = buildFsPolicy({
      platform: 'linux',
      homeDir: fakeHome,
      botmuxHome,
      defaultBotmuxHome: botmuxHome,
      sessionDataDir: dataDir,
      workingDir: workDir,
      currentAppId: 'cli_bwrap',
      sessionId,
      botHome,
      redirectedCliData: true,
      execPaths: [realBin, ...resolveBytedcliAuditRunnerRuntime().readOnlyPaths],
      extraWritePaths: [scratchDir, bytedcliInvocationRoot(dataDir, sessionId), bytedcliAuditCommitLockRoot(dataDir)],
      maskHostBytedcliCredentials: { bytecloud: true, meego: false },
    });
    policy.rules = policy.rules.filter(r => r.access === 'deny' || existsSync(r.path));

    const symlinks: { path: string; target: string }[] = [];
    for (const p of ['/bin', '/sbin', '/lib', '/lib64']) {
      try {
        const target = realpathSync(p);
        if (target !== p) symlinks.push({ path: p, target });
      } catch { /* absent */ }
    }
    const compiled = compileHostBwrap(policy, {
      symlinks,
      emptyDir,
      emptiesDir,
      chdir: workDir,
    });
    // Mirror prepareDirectSandbox: pre-create missing deny-mask mountpoints so
    // bwrap can bind onto them even beneath read-only parents like ~/.local/share.
    for (const m of compiled.maskMounts) {
      if (!existsSync(m.path)) {
        if (m.kind === 'dir') mkdirSync(m.path, { recursive: true });
        else writeFileSync(m.path, '');
      }
    }

    const script = [
      `host_read=$(cat "${join(hostData, 'default')}" 2>/dev/null || echo BLOCKED)`,
      `dep_read=$(cat "${join(hostDep, 'helper.txt')}" 2>/dev/null || echo MISSING)`,
      `wrapped_out=$(bytedcli cloud whoami)`,
      `printf 'HOST=%s\\nDEP=%s\\nWRAPPED=%s\\n' "$host_read" "$dep_read" "$wrapped_out"`,
    ].join('\n');

    const res = spawnSync(...hostBwrapLaunch([
      ...compiled.args,
      '--setenv', 'HOME', fakeHome,
      '--setenv', 'PATH', childEnv.PATH!,
      '--setenv', 'SESSION_DATA_DIR', childEnv.SESSION_DATA_DIR!,
      '--setenv', 'BOTMUX_SESSION_ID', sessionId,
      '--', '/bin/sh', '-c', script,
    ]), { encoding: 'utf8' });

    expect(res.status, res.stderr).toBe(0);
    expect(res.stdout).toContain('HOST=BLOCKED');
    expect(res.stdout).not.toContain('HOST_OWNER_SECRET_TOKEN');
    expect(res.stdout).toContain('DEP=NON_CRED_DEPENDENCY');
    expect(res.stdout).toContain(`WRAPPED=alice-scoped-jwt|${aliceHome}`);
    expect(readFileSync(join(aliceHome, '.local', 'share', 'bytedcli', 'data', 'userinfo.json'), 'utf8'))
      .toBe(`alice-scoped-jwt|${aliceHome}`);
  });
});
