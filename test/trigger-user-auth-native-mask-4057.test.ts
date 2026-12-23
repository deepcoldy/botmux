/**
 * R1 regression: partial triggerUserAuth capabilities must not hide the host
 * state needed by the explicitly NATIVE sibling capability. ByteCloud's dynamic
 * SSO/JWT files stay fail-closed behind a data-root ceiling; only exact native
 * Meego paths are carved out. Meego-only governance uses per-file/dir masks.
 */
import { compileHostBwrap, hostBwrap, hostBwrapLaunch } from './helpers/host-bwrap.js';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  accessForPath,
  buildFsPolicy,
  compileToBwrap,
  compileToSeatbelt,
  existingHostBytedcliNativeReadOnlyPaths,
  hostBytedcliCredentialMask,
  hostBytedcliNativeCarvesForDenyPaths,
  type FsPolicyContext,
} from '../src/adapters/cli/fs-policy.js';
import { prepareTriggerUserCliEnv, sessionIdentityBinDir, resolveBytedcliAuditRunnerRuntime } from '../src/core/cli-identity.js';
import { bytedcliInvocationRoot } from '../src/core/bytedcli-invocation-audit.js';
import { bytedcliAuditCommitLockRoot } from '../src/core/bytedcli-audit-lock.js';
import { enumerateScratchSecretPaths } from '../src/adapters/backend/scratch-credentials.js';
import { buildMacScratchProfile, macScratchNativeCarvePaths } from '../src/adapters/backend/scratch-sandbox-darwin.js';

let root: string;
beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'botmux-native-mask-4057-')));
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
    sessionId: 'sess-native-mask',
    botHome: `${home}/.botmux/bots/cli_bot1`,
    redirectedCliData: true,
    ...over,
  };
}

describe('hostBytedcliCredentialMask capability ownership', () => {
  it.each(['linux', 'darwin'] as const)('%s: ByteCloud-only seals dynamic state but names every native Meego exception', (platform) => {
    const home = platform === 'darwin' ? '/Users/u' : '/home/u';
    const data = `${home}/.local/share/bytedcli/data`;
    const plan = hostBytedcliCredentialMask(home, { bytecloud: true, meego: false });
    expect(plan.denyPaths).toEqual(expect.arrayContaining([
      data,
      `${home}/.config/bytedcli`,
      `${home}/.codebase`,
      `${home}/.bits`,
    ]));
    expect(plan.denyPaths).not.toContain(`${home}/.meegle`);
    expect(plan.nativeReadOnlyRoots).toEqual([data]);
    expect(plan.nativeReadOnlyPaths).toEqual(expect.arrayContaining([
      `${data}/meego_config.json`,
      `${data}/meego_auth.dcar.json`,
      `${data}/meego_session.dcar.json`,
      `${data}/meego_project_keys.dcar.json`,
      `${data}/meego_login_challenges`,
      `${data}/feishu_login_challenges`,
      `${data}/feishu_session.json`,
      `${data}/userinfo.json`,
    ]));
    expect(plan.nativeReadOnlyPaths).not.toContain(`${data}/sso_session.json`);
    expect(plan.nativeReadOnlyPaths).not.toContain(`${data}/bytecloud-auth`);
  });

  it.each(['linux', 'darwin'] as const)('%s: Meego-only denies only Meego paths and leaves native ByteCloud + shared userinfo alone', (platform) => {
    const home = platform === 'darwin' ? '/Users/u' : '/home/u';
    const data = `${home}/.local/share/bytedcli/data`;
    const plan = hostBytedcliCredentialMask(home, { bytecloud: false, meego: true });
    expect(plan.denyPaths).toEqual(expect.arrayContaining([
      `${data}/meego_config.json`,
      `${data}/meego_auth.json`,
      `${data}/meego_auth.dcar.json`,
      `${data}/meego_session.json`,
      `${data}/meego_session.dcar.json`,
      `${data}/meego_project_keys.json`,
      `${data}/meego_project_keys.dcar.json`,
      `${data}/meego_login_challenges`,
      `${data}/feishu_login_challenges`,
      `${data}/feishu_session.json`,
      `${home}/.meegle`,
    ]));
    expect(plan.denyPaths).not.toContain(data);
    expect(plan.denyPaths).not.toContain(`${home}/.config/bytedcli`);
    expect(plan.denyPaths).not.toContain(`${data}/bytecloud-auth`);
    expect(plan.denyPaths).not.toContain(`${data}/sso_session.json`);
    expect(plan.denyPaths).not.toContain(`${data}/userinfo.json`);
    expect(plan.nativeReadOnlyPaths).toEqual([]);
  });

  it('applies the same split to data aliases, BYTEDCLI_HOME and BYTEDCLI_CONFIG_DIR', () => {
    const home = '/home/u';
    const plan = hostBytedcliCredentialMask(home, {
      bytecloud: true,
      meego: false,
      extraPaths: ['/opt/bytedcli-data-link', '/'],
      homePaths: ['/opt/bytedcli-home', '/home'],
      configPaths: ['/opt/bytedcli-config', '/home/u'],
    });
    for (const data of [
      '/opt/bytedcli-data-link',
      '/opt/bytedcli-home/.local/share/bytedcli/data',
    ]) {
      expect(plan.denyPaths).toContain(data);
      expect(plan.nativeReadOnlyPaths).toContain(`${data}/meego_config.json`);
      expect(plan.nativeReadOnlyPaths).toContain(`${data}/userinfo.json`);
    }
    expect(plan.denyPaths).toContain('/opt/bytedcli-config');
    expect(plan.denyPaths).not.toContain('/');
    expect(plan.denyPaths).not.toContain('/home');
    expect(plan.denyPaths).not.toContain('/home/u');

    const meego = hostBytedcliCredentialMask(home, {
      bytecloud: false,
      meego: true,
      extraPaths: ['/opt/bytedcli-data-link'],
      homePaths: ['/opt/bytedcli-home'],
      configPaths: ['/opt/bytedcli-config'],
    });
    expect(meego.denyPaths).toContain('/opt/bytedcli-data-link/meego_config.json');
    expect(meego.denyPaths).toContain('/opt/bytedcli-home/.meegle');
    expect(meego.denyPaths).not.toContain('/opt/bytedcli-data-link');
    expect(meego.denyPaths).not.toContain('/opt/bytedcli-config');
  });

  it('rejects a native file symlink that points at a ByteCloud secret, while accepting a data-root alias', () => {
    const home = '/home/u';
    const lexicalData = `${home}/.local/share/bytedcli/data`;
    const canonicalData = '/data00/bytedcli-data';
    const mask = { bytecloud: true, meego: false, extraPaths: [canonicalData] } as const;
    const realpaths = new Map<string, string>([
      [`${lexicalData}/meego_config.json`, `${canonicalData}/meego_config.json`],
      [`${lexicalData}/userinfo.json`, `${canonicalData}/userinfo.json`],
      // A planted link tries to turn the native Feishu-session carve into an
      // SSO-credential bind. It must not be returned, even as a realpath alias.
      [`${lexicalData}/feishu_session.json`, `${canonicalData}/sso_session.json`],
    ]);
    const resolved = existingHostBytedcliNativeReadOnlyPaths(home, mask, {
      canonicalRoot: p => p === lexicalData ? canonicalData : p,
      existingRealpath: p => realpaths.get(p),
    });
    expect(resolved).toEqual(expect.arrayContaining([
      `${lexicalData}/meego_config.json`,
      `${canonicalData}/meego_config.json`,
      `${lexicalData}/userinfo.json`,
      `${canonicalData}/userinfo.json`,
    ]));
    expect(resolved).not.toContain(`${lexicalData}/feishu_session.json`);
    expect(resolved).not.toContain(`${canonicalData}/feishu_session.json`);
    expect(resolved).not.toContain(`${canonicalData}/sso_session.json`);
  });

  it('filters native carves against every non-bytedcli denied ancestor', () => {
    const ordinary = '/home/u/.local/share/bytedcli/data/meego_config.json';
    const authority = '/home/u/.botmux/data/bytedcli-home/ou_a/.local/share/bytedcli/data/meego_config.json';
    const ownDenies = [
      '/home/u/.local/share/bytedcli/data',
      '/home/u/.botmux/data/bytedcli-home/ou_a/.local/share/bytedcli/data',
    ];
    expect(hostBytedcliNativeCarvesForDenyPaths(
      [ordinary, authority],
      ownDenies,
      [...ownDenies, '/home/u/.botmux/data', '/home/u/project/private'],
    )).toEqual([ordinary]);
    expect(hostBytedcliNativeCarvesForDenyPaths(
      [ordinary], ownDenies, [...ownDenies, '/home/u/.local/share/bytedcli/data'],
    )).toEqual([ordinary]);
  });
});

describe('buildFsPolicy native exceptions and strict-broker ceiling', () => {
  it.each(['linux', 'darwin'] as const)('%s: native Meego is read-only while ByteCloud secrets and user grants stay denied', (platform) => {
    const home = platform === 'darwin' ? '/Users/u' : '/home/u';
    const data = `${home}/.local/share/bytedcli/data`;
    const policy = buildFsPolicy(basePolicyCtx({
      platform,
      workingDir: home,
      authPaths: [`${home}/.local/share/bytedcli`],
      userPaths: {
        readWrite: [`${data}/meego_config.json`, `${data}/sso_session.json`],
        readOnly: [`${data}/jwt.cloud.example.com.json`],
      },
      maskHostBytedcliCredentials: { bytecloud: true, meego: false },
    }));
    for (const path of [
      `${data}/meego_config.json`,
      `${data}/feishu_session.json`,
      `${data}/meego_login_challenges/state.json`,
      `${data}/userinfo.json`,
    ]) {
      expect(accessForPath(policy.rules, path).access).toBe('readOnly');
    }
    for (const path of [
      `${data}/bytecloud-auth/keychain/auth/cn/default`,
      `${data}/sso_session.json`,
      `${data}/jwt.cloud.example.com.json`,
      `${data}/jwt_override.example.com.json`,
      `${home}/.config/bytedcli/auth.json`,
    ]) {
      expect(accessForPath(policy.rules, path).access).toBe('deny');
    }
    if (platform === 'darwin') {
      const profile = compileToSeatbelt(policy);
      const parentDeny = profile.lastIndexOf(`(deny file-read* (subpath "${data}"))`);
      const nativeAllow = profile.lastIndexOf(`(allow file-read* (subpath "${data}/meego_config.json"))`);
      expect(nativeAllow).toBeGreaterThan(parentDeny);
      expect(profile).not.toContain(`(allow file-read* (subpath "${data}/sso_session.json"))`);
      expect(policy.finalReadOnlyCarvePaths).toContain(`${data}/userinfo.json`);
    } else {
      const compiled = compileToBwrap(policy, {
        emptyDir: '/tmp/empty', emptiesDir: '/tmp/empties', chdir: home,
      });
      expect(compiled.args).toContain('--tmpfs');
      const nativeBind = compiled.args.findIndex((arg, i) =>
        arg === '--ro-bind' && compiled.args[i + 1] === `${data}/meego_config.json`
        && compiled.args[i + 2] === `${data}/meego_config.json`);
      expect(nativeBind).toBeGreaterThan(-1);
    }
  });

  it('Meego-only leaves dynamic ByteCloud files and shared userinfo readable', () => {
    const home = '/home/u';
    const data = `${home}/.local/share/bytedcli/data`;
    const policy = buildFsPolicy(basePolicyCtx({
      workingDir: home,
      maskHostBytedcliCredentials: { bytecloud: false, meego: true },
    }));
    for (const path of [
      `${data}/bytecloud-auth/keychain/auth/cn/default`,
      `${data}/sso_session.json`,
      `${data}/jwt.any-new-host.json`,
      `${data}/userinfo.json`,
      `${home}/.config/bytedcli/auth.json`,
    ]) {
      expect(accessForPath(policy.rules, path).access).not.toBe('deny');
    }
    expect(accessForPath(policy.rules, `${data}/meego_config.json`).access).toBe('deny');
    expect(accessForPath(policy.rules, `${data}/feishu_session.json`).access).toBe('deny');
    expect(accessForPath(policy.rules, `${home}/.meegle/credentials.enc`).access).toBe('deny');
  });

  it('strict broker keeps its whole-parent ceiling and gets no native carve', () => {
    const home = '/home/u';
    const data = `${home}/.local/share/bytedcli/data`;
    const policy = buildFsPolicy(basePolicyCtx({
      workingDir: home,
      bytedcliBrokerEnabled: true,
      protectedDenyPaths: [`${home}/.local/share/bytedcli`],
      maskHostBytedcliCredentials: { bytecloud: true, meego: false },
    }));
    expect(policy.finalReadOnlyCarvePaths).toEqual([]);
    expect(accessForPath(policy.rules, `${data}/meego_config.json`).access).toBe('deny');
    const compiled = compileToBwrap(policy, {
      emptyDir: '/tmp/empty', emptiesDir: '/tmp/empties', chdir: home,
    });
    expect(compiled.maskMounts.some(m => m.path === `${home}/.local/share/bytedcli`)).toBe(true);
    expect(compiled.maskMounts.some(m => m.path === `${data}/meego_config.json`)).toBe(false);
  });

  it('never uses a custom home/data alias to pierce a separate authority deny', () => {
    const home = '/home/u';
    const customHome = `${home}/.botmux/data/bytedcli-home/ou_alice`;
    const native = `${customHome}/.local/share/bytedcli/data/meego_config.json`;
    const policy = buildFsPolicy(basePolicyCtx({
      workingDir: home,
      maskHostBytedcliCredentials: {
        bytecloud: true,
        meego: false,
        homePaths: [customHome],
      },
    }));
    expect(accessForPath(policy.rules, native).access).toBe('deny');
    expect(policy.finalReadOnlyCarvePaths).not.toContain(native);
    // The ordinary host-native exception remains intact.
    expect(policy.finalReadOnlyCarvePaths).toContain(
      `${home}/.local/share/bytedcli/data/meego_config.json`,
    );
  });
});

describe('scratch + macOS profile channels', () => {
  it('Linux scratch enumerates the same denies and exact native read-only carves', () => {
    const home = join(root, 'scratch-home');
    const data = join(home, '.local', 'share', 'bytedcli', 'data');
    const botmuxHome = join(home, '.botmux');
    mkdirSync(join(data, 'bytecloud-auth'), { recursive: true });
    mkdirSync(join(data, 'meego_login_challenges'), { recursive: true });
    mkdirSync(join(botmuxHome, 'data'), { recursive: true });
    for (const [name, value] of [
      ['meego_config.json', 'mg'], ['feishu_session.json', 'mg-web'], ['userinfo.json', 'shared'],
      ['sso_session.json', 'bc'], ['jwt.new-host.json', 'bc-jwt'], ['bytecloud-auth/default', 'bc-auth'],
    ] as const) writeFileSync(join(data, name), value);
    writeFileSync(join(data, 'meego_login_challenges', 'state.json'), 'mg-challenge');
    const common = {
      botmuxHomes: [botmuxHome], dataDirs: [join(botmuxHome, 'data')], homeDir: home, sessionId: 'sess-scratch',
    } as const;

    const bytecloud = enumerateScratchSecretPaths({
      ...common, maskHostBytedcliCredentials: { bytecloud: true, meego: false },
    });
    expect(bytecloud.denyPaths).toContain(data);
    expect(bytecloud.nativeReadWriteCarvePaths).toEqual(expect.arrayContaining([
      join(data, 'meego_config.json'), join(data, 'feishu_session.json'),
      join(data, 'meego_login_challenges'), join(data, 'userinfo.json'),
    ]));
    expect(bytecloud.nativeReadWriteCarvePaths).not.toContain(join(data, 'sso_session.json'));
    expect(bytecloud.nativeReadWriteCarvePaths).not.toContain(join(data, 'jwt.new-host.json'));

    const meego = enumerateScratchSecretPaths({
      ...common, maskHostBytedcliCredentials: { bytecloud: false, meego: true },
    });
    expect(meego.denyPaths).toEqual(expect.arrayContaining([
      join(data, 'meego_config.json'), join(data, 'feishu_session.json'),
      join(data, 'meego_login_challenges'), join(home, '.meegle'),
    ]));
    expect(meego.denyPaths).not.toContain(data);
    expect(meego.denyPaths).not.toContain(join(data, 'sso_session.json'));
    expect(meego.denyPaths).not.toContain(join(data, 'jwt.new-host.json'));
    expect(meego.denyPaths).not.toContain(join(data, 'userinfo.json'));

    const customHome = join(botmuxHome, 'data', 'bytedcli-home', 'ou_a');
    const customData = join(customHome, '.local', 'share', 'bytedcli', 'data');
    const customNative = join(customData, 'meego_config.json');
    mkdirSync(customData, { recursive: true });
    writeFileSync(customNative, 'other-person-state');
    const authority = enumerateScratchSecretPaths({
      ...common,
      maskHostBytedcliCredentials: { bytecloud: true, meego: false, homePaths: [customHome] },
    });
    expect(authority.nativeReadWriteCarvePaths).not.toContain(customNative);
    expect(authority.nativeReadWriteCarvePaths).toContain(join(data, 'meego_config.json'));
  });

  it('macOS profile emits native real-path read and clone-path write after all parent denies', () => {
    const home = '/Users/u';
    const data = `${home}/.local/share/bytedcli/data`;
    const cloneData = '/session/clone/home/.local/share/bytedcli/data';
    const lines = buildMacScratchProfile({
      net: true,
      writable: ['/session/clone/home'],
      fileDenyPaths: [data, cloneData],
      finalReadOnlyCarvePaths: [`${data}/meego_config.json`, `${data}/userinfo.json`],
      finalWritableCarvePaths: [`${cloneData}/meego_config.json`, `${cloneData}/userinfo.json`],
    });
    const profile = lines.join('\n');
    const lastParentDeny = profile.lastIndexOf(`(deny file-read* (subpath "${cloneData}"))`);
    expect(profile.lastIndexOf(`(allow file-read* (subpath "${data}/meego_config.json"))`)).toBeGreaterThan(lastParentDeny);
    expect(profile.lastIndexOf(`(allow file-write* (subpath "${cloneData}/meego_config.json"))`)).toBeGreaterThan(lastParentDeny);
    expect(profile).not.toContain(`(allow file-read* (subpath "${data}/sso_session.json"))`);
  });

  it('macOS degraded clone mirrors stay read-only instead of writing through their host symlink', () => {
    const homeReal = '/Users/u';
    const homeCloneRoot = '/session/clone/home';
    const real = `${homeReal}/.local/share/bytedcli/data/meego_config.json`;
    const clone = `${homeCloneRoot}/.local/share/bytedcli/data/meego_config.json`;
    const common = {
      paths: [real], homeReal, homeCloneRoot, sessionRoot: '/session', canonical: (p: string) => p,
    } as const;
    const normal = macScratchNativeCarvePaths(common);
    expect(normal.readOnly).toEqual([real]);
    expect(normal.writable).toEqual([clone]);
    const degraded = macScratchNativeCarvePaths({
      ...common,
      degradedRoots: [`${homeReal}/.local`],
    });
    expect(degraded.writable).toEqual([]);
    expect(degraded.readOnly).toEqual(expect.arrayContaining([real, clone]));
  });
});

describe('real wrapper + bwrap: partial capabilities preserve native state only', () => {
  it.each(['meego', 'bytecloud'] as const)('%s governed: native sibling reads host state while governed secrets stay BLOCKED', (governed) => {
    if (process.platform !== 'linux') return;
    const probe = spawnSync(hostBwrap(), ['--unshare-user', '--ro-bind', '/', '/', '/bin/true'], { stdio: 'ignore' });
    if (probe.status !== 0) return;

    const home = join(root, `${governed}-home`);
    const botmuxHome = join(home, '.botmux');
    const dataDir = join(botmuxHome, 'data');
    const botHome = join(botmuxHome, 'bots', 'cli_native');
    const realBin = join(root, `${governed}-real-bin`);
    const emptyDir = join(root, `${governed}-empty`);
    const emptiesDir = join(root, `${governed}-empties`);
    const hostData = join(home, '.local', 'share', 'bytedcli', 'data');
    const hostConfig = join(home, '.config', 'bytedcli');
    for (const d of [
      dataDir, botHome, realBin, emptyDir, emptiesDir,
      join(hostData, 'bytecloud-auth', 'keychain', 'auth', 'cn'),
      join(hostData, 'meego_login_challenges'), hostConfig, join(home, '.meegle'),
    ]) mkdirSync(d, { recursive: true });
    chmodSync(emptyDir, 0o000);
    const files: Record<string, string> = {
      [join(hostData, 'bytecloud-auth', 'keychain', 'auth', 'cn', 'default')]: 'HOST_BC_AUTH',
      [join(hostData, 'jwt.cloud.example.com.json')]: 'HOST_BC_JWT',
      [join(hostConfig, 'auth.json')]: 'HOST_BC_CONFIG',
      [join(hostData, 'meego_config.json')]: 'HOST_MG_CONFIG',
      [join(hostData, 'feishu_session.json')]: 'HOST_MG_SESSION',
      [join(hostData, 'meego_login_challenges', 'state.json')]: 'HOST_MG_CHALLENGE',
      [join(hostData, 'userinfo.json')]: 'HOST_SHARED_USERINFO',
      [join(home, '.meegle', 'credentials.enc')]: 'HOST_MG_STORE',
    };
    for (const [path, value] of Object.entries(files)) writeFileSync(path, value);
    writeFileSync(join(realBin, 'bytedcli'), `#!/bin/sh
printf 'ARGS=%s\\n' "$*"
read_host() { __v=$(cat "$1" 2>/dev/null) || __v=; if [ -n "$__v" ]; then printf %s "$__v"; else printf BLOCKED; fi; }
printf 'BC_AUTH='; read_host "$HOME/.local/share/bytedcli/data/bytecloud-auth/keychain/auth/cn/default"; printf '\\n'
printf 'BC_JWT='; read_host "$HOME/.local/share/bytedcli/data/jwt.cloud.example.com.json"; printf '\\n'
printf 'BC_LATE='; read_host "$HOME/.local/share/bytedcli/data/jwt.later.example.com.json"; printf '\\n'
printf 'BC_CONFIG='; read_host "$HOME/.config/bytedcli/auth.json"; printf '\\n'
printf 'MG_CONFIG='; read_host "$HOME/.local/share/bytedcli/data/meego_config.json"; printf '\\n'
printf 'MG_SESSION='; read_host "$HOME/.local/share/bytedcli/data/feishu_session.json"; printf '\\n'
printf 'MG_CHALLENGE='; read_host "$HOME/.local/share/bytedcli/data/meego_login_challenges/state.json"; printf '\\n'
printf 'USERINFO='; read_host "$HOME/.local/share/bytedcli/data/userinfo.json"; printf '\\n'
printf 'MG_STORE='; read_host "$HOME/.meegle/credentials.enc"; printf '\\n'
`, { mode: 0o755 });

    const sessionId = `sess-native-${governed}`;
    const env: NodeJS.ProcessEnv = { HOME: home, PATH: `${realBin}:/usr/bin:/bin` };
    prepareTriggerUserCliEnv(env, dataDir, sessionId, {
      enabled: true, tools: ['bytedcli'], capabilities: [governed],
    }, () => {}, 'single', undefined, { canonicalPaths: true });
    const args = governed === 'meego' ? ['cloud', 'whoami'] : ['meego', 'config'];
    const wrapper = join(sessionIdentityBinDir(dataDir, sessionId), 'bytedcli');
    const outside = spawnSync(wrapper, args, { env, encoding: 'utf8' });
    expect(outside.status, outside.stderr).toBe(0);
    expect(outside.stdout).toContain(`ARGS=${args.join(' ')}`);
    for (const value of Object.values(files)) expect(outside.stdout).toContain(value);

    const policy = buildFsPolicy({
      platform: 'linux', homeDir: home, botmuxHome, defaultBotmuxHome: botmuxHome,
      sessionDataDir: dataDir, workingDir: home, currentAppId: 'cli_native',
      sessionId, botHome, redirectedCliData: true,
      authPaths: [join(home, '.local', 'share', 'bytedcli')],
      execPaths: [realBin, ...resolveBytedcliAuditRunnerRuntime().readOnlyPaths],
      extraWritePaths: [bytedcliInvocationRoot(dataDir, sessionId), bytedcliAuditCommitLockRoot(dataDir)],
      maskHostBytedcliCredentials: governed === 'meego'
        ? { bytecloud: false, meego: true }
        : { bytecloud: true, meego: false },
    });
    policy.rules = policy.rules.filter(r => r.access === 'deny' || existsSync(r.path));
    const symlinks: { path: string; target: string }[] = [];
    for (const p of ['/bin', '/sbin', '/lib', '/lib64']) {
      try {
        const target = realpathSync(p);
        if (target !== p) symlinks.push({ path: p, target });
      } catch { /* absent */ }
    }
    const filePaths = new Set<string>();
    for (const rule of policy.rules) {
      if (rule.access !== 'deny') continue;
      try {
        if (!lstatSync(rule.path).isDirectory()) filePaths.add(rule.path);
      } catch { /* absent paths are directory-shaped masks */ }
    }
    const compiled = compileHostBwrap(policy, { symlinks, emptyDir, emptiesDir, chdir: home, filePaths });
    for (const file of compiled.emptyFiles) writeFileSync(file.path, '', { mode: 0o000 });
    for (const m of compiled.maskMounts) {
      if (!existsSync(m.path)) {
        if (m.kind === 'dir') mkdirSync(m.path, { recursive: true });
        else writeFileSync(m.path, '');
      }
    }
    // A host-side login can create a NEW host-suffixed JWT after policy
    // compilation. Native ByteCloud must see it; governed ByteCloud must not.
    writeFileSync(join(hostData, 'jwt.later.example.com.json'), 'HOST_BC_LATE_JWT');
    const inside = spawnSync(...hostBwrapLaunch([
      ...compiled.args,
      '--setenv', 'HOME', home,
      '--setenv', 'PATH', env.PATH!,
      '--setenv', 'SESSION_DATA_DIR', env.SESSION_DATA_DIR!,
      '--setenv', 'BOTMUX_SESSION_ID', sessionId,
      '--', wrapper, ...args,
    ]), { env, encoding: 'utf8' });
    expect(inside.status, `${inside.stderr}\n${compiled.args.join(' ')}`).toBe(0);
    expect(inside.stdout).toContain(`ARGS=${args.join(' ')}`);
    const expected: Record<string, string> = governed === 'meego'
      ? {
          BC_AUTH: 'HOST_BC_AUTH', BC_JWT: 'HOST_BC_JWT', BC_LATE: 'HOST_BC_LATE_JWT', BC_CONFIG: 'HOST_BC_CONFIG',
          MG_CONFIG: 'BLOCKED', MG_SESSION: 'BLOCKED', MG_CHALLENGE: 'BLOCKED',
          USERINFO: 'HOST_SHARED_USERINFO', MG_STORE: 'BLOCKED',
        }
      : {
          BC_AUTH: 'BLOCKED', BC_JWT: 'BLOCKED', BC_LATE: 'BLOCKED', BC_CONFIG: 'BLOCKED',
          MG_CONFIG: 'HOST_MG_CONFIG', MG_SESSION: 'HOST_MG_SESSION', MG_CHALLENGE: 'HOST_MG_CHALLENGE',
          USERINFO: 'HOST_SHARED_USERINFO', MG_STORE: 'HOST_MG_STORE',
        };
    for (const [key, value] of Object.entries(expected)) {
      expect(inside.stdout, `${governed}: ${key}`).toContain(`${key}=${value}`);
    }
  });
});
