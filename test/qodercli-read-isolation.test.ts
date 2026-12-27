import { compileHostBwrap, hostBwrap, hostBwrapLaunch } from './helpers/host-bwrap.js';
import { spawnSync } from 'node:child_process';
import { config as dotenvConfig } from 'dotenv';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createQodercliAdapter } from '../src/adapters/cli/qodercli.js';
import {
  assertQoderReadIsolationLayout,
  botHomePath,
  buildCliExecutableReadCarveOuts,
  buildQoderBwrapIsolationArgs,
  buildQoderSeatbeltRules,
  buildSeatbeltProfile,
  evaluateReadIsolationGate,
  qoderReadIsolationRedirectSupported,
  resolveQoderReadIsolationPlan,
  resolveQoderSpawnIsolationRoots,
  shouldRedirectCliData,
} from '../src/adapters/cli/read-isolation.js';
import {
  accessForPath,
  authPathsSurvivingCliDataRedirect,
  buildFsPolicy,
  compileToBwrap,
  compileToSeatbelt,
  resolveRedirectedAdapterAuthPaths,
} from '../src/adapters/cli/fs-policy.js';
import { planChildSpawnEnv } from '../src/core/child-spawn-env.js';
import { filterAppliedAdapterEnvUnset } from '../src/core/program-status-gate.js';
import {
  QODER_CONFIG_DIR_ENV,
  hostQoderConfigDir,
  isolatedQoderConfigDir,
  provisionQoderIsolatedHome,
} from '../src/services/qoder-isolated-home.js';
import {
  isBotmuxManagedTmuxEnvKey,
  isBotmuxManagedTmuxServerGlobalEnvKey,
  isManagedBotHomeQoderPath,
  scrubSessionCliHomeEnv,
  scrubSessionTurnMarkerEnv,
} from '../src/utils/child-env.js';
import { buildBotmuxEnvAssignments, shellWrapperScript } from '../src/adapters/backend/tmux-backend.js';
import { qoderProjectSlug } from '../src/services/qoder-sessions.js';

const tempDirs: string[] = [];
const savedEnv = new Map<string, string | undefined>();

function makeTempDir(prefix = 'botmux-qoder-read-iso-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function setEnv(key: string, value: string | undefined): void {
  if (!savedEnv.has(key)) savedEnv.set(key, process.env[key]);
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
}

function setupSyntheticQoderHost(root: string): {
  realHome: string;
  linkHome: string;
  hostQoder: string;
  canonicalHostQoder: string;
  qoderBinDir: string;
  realQoderBin: string;
  symlinkQoderBin: string;
} {
  const realHome = join(root, 'data-home', 'user');
  const linkHome = join(root, 'home', 'user');
  mkdirSync(join(root, 'home'), { recursive: true });
  mkdirSync(realHome, { recursive: true });
  symlinkSync(realHome, linkHome);

  const hostQoder = join(realHome, '.qoder');
  const qoderBinDir = join(hostQoder, 'bin');
  const qoderCliDir = join(qoderBinDir, 'qodercli');
  const localBinDir = join(realHome, '.local', 'bin');
  mkdirSync(qoderCliDir, { recursive: true, mode: 0o755 });
  mkdirSync(localBinDir, { recursive: true, mode: 0o755 });
  mkdirSync(join(hostQoder, '.auth'), { recursive: true, mode: 0o700 });
  mkdirSync(join(hostQoder, 'projects'), { recursive: true, mode: 0o700 });

  const realQoderBin = join(qoderCliDir, 'qodercli-1.1.103');
  writeFileSync(realQoderBin, '#!/bin/sh\necho "1.1.103"\n', { mode: 0o755 });
  const symlinkQoderBin = join(localBinDir, 'qodercli');
  symlinkSync(realQoderBin, symlinkQoderBin);

  writeFileSync(join(hostQoder, '.auth', 'user'), 'HOST_OPAQUE_AUTH_BLOB_SECRET', { mode: 0o600 });
  writeFileSync(
    join(hostQoder, '.auth', 'machine_id'),
    '11111111-2222-4333-8444-555555555555',
    { mode: 0o600 },
  );
  writeFileSync(
    join(hostQoder, 'settings.json'),
    JSON.stringify({
      security: { auth: { selectedType: 'qoder' } },
      model: { name: 'auto' },
      hooks: { Stop: [{ command: '/host/private/hook' }] },
    }),
    { mode: 0o600 },
  );
  writeFileSync(join(hostQoder, 'history.jsonl'), '{"prompt":"host-private-history"}\n', { mode: 0o600 });
  writeFileSync(join(hostQoder, 'projects', 'secret.jsonl'), '{"msg":"host-project-secret"}\n', { mode: 0o600 });

  return {
    realHome: realpathSync(realHome),
    linkHome,
    hostQoder,
    canonicalHostQoder: realpathSync(hostQoder),
    qoderBinDir: realpathSync(qoderBinDir),
    realQoderBin: realpathSync(realQoderBin),
    symlinkQoderBin,
  };
}

afterEach(() => {
  for (const [key, value] of savedEnv.entries()) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  savedEnv.clear();
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('qodercli adapter × read-isolation contract', () => {
  it('declares read-isolation capability and applies redirect/gate decisions', () => {
    const adapter = createQodercliAdapter('/bin/true');
    expect(adapter.supportsReadIsolation).toBe(true);

    expect(shouldRedirectCliData({
      sandboxRequested: true,
      supportsReadIsolation: adapter.supportsReadIsolation === true,
      sessionDataDir: '/srv/botmux/data',
    })).toBe(true);
    expect(shouldRedirectCliData({
      sandboxRequested: true,
      supportsReadIsolation: adapter.supportsReadIsolation === true,
      wrapperCli: 'custom-wrapper',
      sessionDataDir: '/srv/botmux/data',
    })).toBe(false);

    expect(evaluateReadIsolationGate({
      configured: true,
      adapterSupports: adapter.supportsReadIsolation === true,
      wrapperCliSet: false,
      platform: 'linux',
      sessionDataDirSet: true,
    })).toEqual({ enabled: true });
    expect(evaluateReadIsolationGate({
      configured: true,
      adapterSupports: adapter.supportsReadIsolation === true,
      wrapperCliSet: false,
      platform: 'darwin',
      sessionDataDirSet: true,
    })).toEqual({ enabled: true });
  });

  it('forwards QODER_CONFIG_DIR per pane without deleting user-owned tmux globals or rcfile values', () => {
    expect(buildBotmuxEnvAssignments({ QODER_CONFIG_DIR: '/bot/isolated-qoder' }))
      .toContain('QODER_CONFIG_DIR=/bot/isolated-qoder');
    // Strip the tmux CLIENT value to avoid seeding a shared server, but do not
    // rewrite an existing user-owned server global or unset it after rcfiles.
    expect(isBotmuxManagedTmuxEnvKey('QODER_CONFIG_DIR')).toBe(true);
    expect(isBotmuxManagedTmuxServerGlobalEnvKey('QODER_CONFIG_DIR')).toBe(false);
    expect(shellWrapperScript('/bin')).not.toMatch(/unset [^;]*\bQODER_CONFIG_DIR\b/);
  });

  it('gates the Qoder redirect to Linux (Darwin provisioning has no fd anchor yet)', () => {
    expect(qoderReadIsolationRedirectSupported('qodercli', 'linux')).toBe(true);
    expect(qoderReadIsolationRedirectSupported('qodercli', 'darwin')).toBe(false);
    expect(qoderReadIsolationRedirectSupported('qodercli', 'win32')).toBe(false);
    // Other CLIs keep their platform support unchanged.
    expect(qoderReadIsolationRedirectSupported('atomcode', 'darwin')).toBe(true);
    expect(qoderReadIsolationRedirectSupported('claude-code', 'linux')).toBe(true);
  });

  it('conditionally scrubs only botmux-managed Qoder roots, preserving operator ambient config', () => {
    const root = makeTempDir('botmux-qoder-scrub-');
    const sessionDataDir = join(root, 'botmux', 'data');
    const home = join(root, 'home');
    mkdirSync(sessionDataDir, { recursive: true });
    mkdirSync(home, { recursive: true });
    const managedBotRoot = join(root, 'botmux', 'bots', 'cli_qoder_scrub', 'qoder');
    const managedAsstRoot = join(root, 'botmux', 'bots', 'cli_qoder_scrub', 'users', 'ou_0123456789abcdef0123456789abcdef', 'qoder');
    mkdirSync(managedBotRoot, { recursive: true });
    mkdirSync(managedAsstRoot, { recursive: true });

    expect(isManagedBotHomeQoderPath(managedBotRoot, sessionDataDir, home)).toBe(true);
    expect(isManagedBotHomeQoderPath(managedAsstRoot, sessionDataDir, home)).toBe(true);
    // Arbitrary operator roots (custom QODER_CONFIG_DIR) and look-alike paths
    // outside the authoritative bots root are ambient and must survive.
    expect(isManagedBotHomeQoderPath(join(root, 'operator-qoder'), sessionDataDir, home)).toBe(false);
    expect(isManagedBotHomeQoderPath(join(root, 'opt', 'bots', 'personal', 'qoder'), sessionDataDir, home)).toBe(false);

    const ambient: NodeJS.ProcessEnv = {
      HOME: home,
      SESSION_DATA_DIR: sessionDataDir,
      QODER_CONFIG_DIR: join(root, 'operator-qoder'),
    };
    scrubSessionCliHomeEnv(ambient);
    expect(ambient.QODER_CONFIG_DIR).toBe(join(root, 'operator-qoder'));

    const managed: NodeJS.ProcessEnv = {
      HOME: home,
      SESSION_DATA_DIR: sessionDataDir,
      QODER_CONFIG_DIR: managedBotRoot,
    };
    scrubSessionCliHomeEnv(managed);
    expect(managed.QODER_CONFIG_DIR).toBeUndefined();

    const managedAsst: NodeJS.ProcessEnv = {
      HOME: home,
      SESSION_DATA_DIR: sessionDataDir,
      QODER_CONFIG_DIR: managedAsstRoot,
    };
    scrubSessionCliHomeEnv(managedAsst);
    expect(managedAsst.QODER_CONFIG_DIR).toBeUndefined();
  });

  it('clears arbitrary and managed pane-origin Qoder roots before loading trusted dotenv config', () => {
    const root = makeTempDir('botmux-qoder-dotenv-order-');
    const sessionDataDir = join(root, 'botmux', 'data');
    const envFile = join(root, '.env');
    mkdirSync(sessionDataDir, { recursive: true });
    writeFileSync(envFile, 'QODER_CONFIG_DIR=/srv/operator-from-dotenv\n');
    const variants = [
      join(root, 'pane-arbitrary'),
      join(root, 'botmux', 'bots', 'cli_qoder_pane', 'qoder'),
    ];
    for (const inheritedRoot of variants) {
      const env: NodeJS.ProcessEnv = {
        BOTMUX: '1',
        BOTMUX_SESSION_ID: 'sess-pane-restart',
        SESSION_DATA_DIR: sessionDataDir,
        QODER_CONFIG_DIR: inheritedRoot,
      };
      scrubSessionTurnMarkerEnv(env);
      dotenvConfig({ path: envFile, processEnv: env });
      scrubSessionTurnMarkerEnv(env);
      scrubSessionCliHomeEnv(env);
      expect(env.QODER_CONFIG_DIR, inheritedRoot).toBe('/srv/operator-from-dotenv');
    }
  });

  it('flows redirected QODER_CONFIG_DIR=<BOT_HOME>/qoder into qoder-runner --config-dir even with envUnset under readIsolation', () => {
    const root = makeTempDir();
    const botHome = botHomePath(join(root, '.botmux'), 'cli_app_qoder');
    const qoderHome = isolatedQoderConfigDir(botHome);
    mkdirSync(qoderHome, { recursive: true, mode: 0o700 });
    const canonicalQoderHome = realpathSync(qoderHome);

    setEnv('QODER_CONFIG_DIR', canonicalQoderHome);
    const adapter = createQodercliAdapter('/bin/true');

    const args = adapter.buildArgs({
      sessionId: 'sess-iso-1',
      resume: false,
      workingDir: root,
      readIsolation: true,
      envUnset: ['QODER_CONFIG_DIR'],
    });
    expect(args[args.indexOf('--config-dir') + 1]).toBe(canonicalQoderHome);

    const explicitArgs = adapter.buildArgs({
      sessionId: 'sess-iso-2',
      resume: false,
      workingDir: root,
      readIsolation: true,
      env: { QODER_CONFIG_DIR: qoderHome },
      envUnset: ['QODER_CONFIG_DIR'],
    });
    expect(explicitArgs[explicitArgs.indexOf('--config-dir') + 1]).toBe(canonicalQoderHome);
  });

  it('drops host ~/.qoder from authPaths when QODER_CONFIG_DIR is redirected (both lexical and canonical symlinked home)', () => {
    const root = makeTempDir();
    const { linkHome, canonicalHostQoder } = setupSyntheticQoderHost(root);
    const lexicalHostQoder = hostQoderConfigDir(linkHome);
    const rehomedHostRoots = [lexicalHostQoder, canonicalHostQoder];

    expect(authPathsSurvivingCliDataRedirect([canonicalHostQoder], rehomedHostRoots)).toEqual([]);
    expect(authPathsSurvivingCliDataRedirect([lexicalHostQoder], rehomedHostRoots)).toEqual([]);
    expect(resolveRedirectedAdapterAuthPaths({
      declaredAuthPaths: [canonicalHostQoder, `${canonicalHostQoder}/.auth/user`, '/opt/external-sso'],
      willRedirectCliData: true,
      rehomedHostRoots,
    })).toEqual(['/opt/external-sso']);

    // Non-redirected sessions keep declared authPaths verbatim
    expect(resolveRedirectedAdapterAuthPaths({
      declaredAuthPaths: [canonicalHostQoder],
      willRedirectCliData: false,
      rehomedHostRoots,
    })).toEqual([canonicalHostQoder]);
  });
});

describe('qodercli read-isolation plan, Linux bwrap, and macOS Seatbelt', () => {
  it('resolves ~/.qoder/bin carve-out for host binaries under ~/.qoder/bin and returns null for external or symlinked bin dirs', () => {
    const root = makeTempDir();
    const { linkHome, canonicalHostQoder, qoderBinDir, symlinkQoderBin, realQoderBin } = setupSyntheticQoderHost(root);
    const botHome = botHomePath(join(root, '.botmux'), 'cli_qoder_plan');
    mkdirSync(botHome, { recursive: true, mode: 0o700 });

    const plan = resolveQoderReadIsolationPlan({
      botHome,
      hostQoderDir: hostQoderConfigDir(linkHome),
      rawQoderBin: symlinkQoderBin,
    });
    expect(plan.hostQoderDir).toBe(canonicalHostQoder);
    expect(plan.binCarveOutPath).toBe(qoderBinDir);
    expect(plan.denyPaths).toEqual([canonicalHostQoder]);
    expect(plan.readOnlyCarveOutPaths).toEqual([qoderBinDir]);
    expect(plan.env).toEqual({
      QODER_CONFIG_DIR: join(realpathSync(botHome), 'qoder'),
    });

    // Pure helper matches the same carve-out contract
    expect(buildCliExecutableReadCarveOuts({
      homeDir: realpathSync(linkHome),
      cliId: 'qodercli',
      resolvedBin: realQoderBin,
    })).toEqual([qoderBinDir]);

    // External binary outside ~/.qoder -> NO carve-out
    const externalBin = join(root, 'usr-local-bin', 'qodercli');
    mkdirSync(join(root, 'usr-local-bin'), { recursive: true });
    writeFileSync(externalBin, '#!/bin/sh\necho ok\n', { mode: 0o755 });
    const extPlan = resolveQoderReadIsolationPlan({
      botHome,
      hostQoderDir: hostQoderConfigDir(linkHome),
      rawQoderBin: externalBin,
    });
    expect(extPlan.hostQoderDir).toBe(canonicalHostQoder);
    expect(extPlan.binCarveOutPath).toBeNull();
    expect(extPlan.readOnlyCarveOutPaths).toEqual([]);

    // Planted symlink at ~/.qoder/bin -> fail-closed (null carve-out)
    const evilHome = join(root, 'evil-home');
    const evilQoder = join(evilHome, '.qoder');
    const outsideBin = join(root, 'outside-bin');
    mkdirSync(evilQoder, { recursive: true });
    mkdirSync(outsideBin, { recursive: true });
    const outsideExec = join(outsideBin, 'qodercli');
    writeFileSync(outsideExec, '#!/bin/sh\necho ok\n', { mode: 0o755 });
    symlinkSync(outsideBin, join(evilQoder, 'bin'));
    const symlinkPlan = resolveQoderReadIsolationPlan({
      botHome,
      hostQoderDir: evilQoder,
      rawQoderBin: join(evilQoder, 'bin', 'qodercli'),
    });
    expect(symlinkPlan.binCarveOutPath).toBeNull();
    expect(symlinkPlan.readOnlyCarveOutPaths).toEqual([]);
  });

  it('generates Linux bwrap args with --tmpfs <hostQoder> strictly preceding --ro-bind <hostQoder>/bin and QODER_CONFIG_DIR=<BOT_HOME>/qoder', () => {
    const root = makeTempDir();
    const { realHome, linkHome, canonicalHostQoder, qoderBinDir, symlinkQoderBin } = setupSyntheticQoderHost(root);
    const botmuxHome = join(realHome, '.botmux');
    const sessionDataDir = join(botmuxHome, 'data');
    const botHome = botHomePath(botmuxHome, 'cli_qoder_linux');
    mkdirSync(sessionDataDir, { recursive: true, mode: 0o700 });
    mkdirSync(botHome, { recursive: true, mode: 0o700 });

    const provisioned = provisionQoderIsolatedHome({
      botHome,
      sourceConfigDir: canonicalHostQoder,
      workingDir: realHome,
      assistantMode: false,
      env: {},
    });
    const plan = resolveQoderReadIsolationPlan({
      botHome,
      hostQoderDir: hostQoderConfigDir(linkHome),
      rawQoderBin: symlinkQoderBin,
    });

    // 1. Direct read-isolation helper args
    const directBwrap = buildQoderBwrapIsolationArgs(plan);
    const tmpfsIdx = directBwrap.findIndex((arg, i) => arg === '--tmpfs' && directBwrap[i + 1] === canonicalHostQoder);
    const roBindIdx = directBwrap.findIndex(
      (arg, i) => arg === '--ro-bind' && directBwrap[i + 1] === qoderBinDir && directBwrap[i + 2] === qoderBinDir,
    );
    const remountRoIdx = directBwrap.findIndex((arg, i) => arg === '--remount-ro' && directBwrap[i + 1] === canonicalHostQoder);
    const setenvIdx = directBwrap.findIndex(
      (arg, i) => arg === '--setenv' && directBwrap[i + 1] === 'QODER_CONFIG_DIR' && directBwrap[i + 2] === provisioned.isolatedConfigDir,
    );
    expect(tmpfsIdx).toBeGreaterThanOrEqual(0);
    expect(roBindIdx).toBeGreaterThan(tmpfsIdx);
    expect(remountRoIdx).toBeGreaterThan(roBindIdx);
    expect(setenvIdx).toBeGreaterThanOrEqual(0);

    // 2. Full FsPolicy + compileToBwrap (even under broad workingDir = $HOME!)
    const policy = buildFsPolicy({
      platform: 'linux',
      homeDir: realHome,
      botmuxHome,
      sessionDataDir,
      workingDir: realHome,
      currentAppId: 'cli_qoder_linux',
      botHome: realpathSync(botHome),
      redirectedCliData: true,
      authPaths: resolveRedirectedAdapterAuthPaths({
        declaredAuthPaths: [canonicalHostQoder],
        willRedirectCliData: true,
        rehomedHostRoots: [hostQoderConfigDir(linkHome), canonicalHostQoder],
      }),
      execPaths: [...plan.readOnlyCarveOutPaths],
      mandatoryDenyPaths: [...plan.denyPaths],
    });

    // Host ~/.qoder secrets stay DENIED, ~/.qoder/bin is READ-ONLY, <BOT_HOME>/qoder is READ-WRITE
    expect(accessForPath(policy.rules, `${canonicalHostQoder}/.auth/user`).access).toBe('deny');
    expect(accessForPath(policy.rules, `${canonicalHostQoder}/projects/secret.jsonl`).access).toBe('deny');
    expect(accessForPath(policy.rules, `${canonicalHostQoder}/settings.json`).access).toBe('deny');
    expect(accessForPath(policy.rules, `${canonicalHostQoder}/history.jsonl`).access).toBe('deny');
    expect(accessForPath(policy.rules, `${qoderBinDir}/qodercli/qodercli-1.1.103`).access).toBe('readOnly');
    expect(accessForPath(policy.rules, `${provisioned.isolatedConfigDir}/.auth/user`).access).toBe('readWrite');

    const compiled = compileToBwrap(policy, {
      emptyDir: join(root, 'empty'),
      emptiesDir: join(root, 'empties'),
      chdir: realHome,
    });
    const policyTmpfsIdx = compiled.args.findIndex(
      (arg, i) => arg === '--tmpfs' && compiled.args[i + 1] === canonicalHostQoder,
    );
    const policyRoBindIdx = compiled.args.findIndex(
      (arg, i) => arg === '--ro-bind' && compiled.args[i + 1] === qoderBinDir && compiled.args[i + 2] === qoderBinDir,
    );
    const policyRemountIdx = compiled.args.findIndex(
      (arg, i) => arg === '--remount-ro' && compiled.args[i + 1] === canonicalHostQoder,
    );
    expect(policyTmpfsIdx).toBeGreaterThanOrEqual(0);
    expect(policyRoBindIdx).toBeGreaterThan(policyTmpfsIdx);
    expect(policyRemountIdx).toBeGreaterThan(policyRoBindIdx);
    // Ensure host ~/.qoder was NEVER read-write bound
    const hostQoderRwBind = compiled.args.some(
      (arg, i) => arg === '--bind' && compiled.args[i + 1] === canonicalHostQoder,
    );
    expect(hostQoderRwBind).toBe(false);
  });

  it('generates macOS Seatbelt rules denying host ~/.qoder and carving out ~/.qoder/bin read-only', () => {
    const root = makeTempDir();
    const { realHome, linkHome, canonicalHostQoder, qoderBinDir, symlinkQoderBin } = setupSyntheticQoderHost(root);
    const botmuxHome = join(realHome, '.botmux');
    const sessionDataDir = join(botmuxHome, 'data');
    const botHome = botHomePath(botmuxHome, 'cli_qoder_darwin');
    mkdirSync(sessionDataDir, { recursive: true, mode: 0o700 });
    mkdirSync(botHome, { recursive: true, mode: 0o700 });

    const plan = resolveQoderReadIsolationPlan({
      botHome,
      hostQoderDir: hostQoderConfigDir(linkHome),
      rawQoderBin: symlinkQoderBin,
    });

    // 1. Direct Seatbelt rule helper (last-match-wins ordering)
    const sbRules = buildQoderSeatbeltRules(plan);
    expect(sbRules).toEqual([
      `(deny file-read* file-write* (subpath "${canonicalHostQoder}"))`,
      `(allow file-read-metadata (literal "${canonicalHostQoder}"))`,
      `(allow file-read* process-exec* (subpath "${qoderBinDir}"))`,
      `(deny file-write* (subpath "${qoderBinDir}"))`,
    ]);

    // 2. Legacy buildSeatbeltProfile ordering
    const legacyProfile = buildSeatbeltProfile(
      plan.denyPaths,
      plan.readOnlyCarveOutPaths,
      [],
      plan.denyPaths,
      [],
      undefined,
      { denyWritePaths: plan.denyPaths },
    );
    const legacyDenyIdx = legacyProfile.indexOf(`(deny file-read* (subpath "${canonicalHostQoder}"))`);
    const legacyMetaIdx = legacyProfile.indexOf(`(allow file-read-metadata (literal "${canonicalHostQoder}"))`);
    const legacyAllowIdx = legacyProfile.indexOf(`(allow file-read* (subpath "${qoderBinDir}"))`);
    const legacyDenyWriteIdx = legacyProfile.indexOf(`(deny file-write* (subpath "${canonicalHostQoder}"))`);
    expect(legacyDenyIdx).toBeGreaterThanOrEqual(0);
    expect(legacyMetaIdx).toBeGreaterThan(legacyDenyIdx);
    expect(legacyAllowIdx).toBeGreaterThan(legacyMetaIdx);
    expect(legacyDenyWriteIdx).toBeGreaterThan(legacyAllowIdx);

    // 3. Full FsPolicy + compileToSeatbelt
    const policy = buildFsPolicy({
      platform: 'darwin',
      homeDir: realHome,
      botmuxHome,
      sessionDataDir,
      workingDir: realHome,
      currentAppId: 'cli_qoder_darwin',
      botHome: realpathSync(botHome),
      redirectedCliData: true,
      authPaths: [],
      execPaths: [...plan.readOnlyCarveOutPaths],
      mandatoryDenyPaths: [...plan.denyPaths],
    });
    const sb = compileToSeatbelt(policy);
    const denyReadIdx = sb.indexOf(`(deny file-read* (subpath "${canonicalHostQoder}"))`);
    const denyWriteIdx = sb.indexOf(`(deny file-write* (subpath "${canonicalHostQoder}"))`);
    const carveAllowReadIdx = sb.indexOf(`(allow file-read* (subpath "${qoderBinDir}"))`);
    const carveDenyWriteIdx = sb.indexOf(`(deny file-write* (subpath "${qoderBinDir}"))`);
    const traverseMetaIdx = sb.indexOf(`(allow file-read-metadata (literal "${canonicalHostQoder}"))`);

    expect(sb).toContain('(allow process*)');
    expect(denyReadIdx).toBeGreaterThanOrEqual(0);
    expect(denyWriteIdx).toBeGreaterThan(denyReadIdx);
    expect(carveAllowReadIdx).toBeGreaterThan(denyWriteIdx);
    expect(carveDenyWriteIdx).toBeGreaterThan(carveAllowReadIdx);
    expect(traverseMetaIdx).toBeGreaterThan(carveDenyWriteIdx);

    // Without carve-out (external binary), only deny rule is emitted
    const noCarveRules = buildQoderSeatbeltRules({ hostQoderDir: canonicalHostQoder, binCarveOutPath: null });
    expect(noCarveRules).toEqual([`(deny file-read* file-write* (subpath "${canonicalHostQoder}"))`]);
  });
});

describe('qodercli assistantMode read-isolation invariant', () => {
  it('never copies host .auth/user, scrubs stale credentials, and fails closed without an explicit PAT', () => {
    const root = makeTempDir();
    const { canonicalHostQoder, realHome } = setupSyntheticQoderHost(root);
    const botHome = botHomePath(join(realHome, '.botmux'), 'cli_qoder_asst');

    // Pre-populate via standard mode to create a stale .auth/user + .auth/machine_id
    const std = provisionQoderIsolatedHome({
      botHome,
      sourceConfigDir: canonicalHostQoder,
      workingDir: realHome,
      assistantMode: false,
      env: {},
    });
    expect(std.authMode).toBe('host-auth');
    expect(existsSync(join(std.isolatedConfigDir, '.auth', 'user'))).toBe(true);
    expect(existsSync(join(std.isolatedConfigDir, '.auth', 'machine_id'))).toBe(true);

    // Switch to assistantMode WITHOUT PAT -> scrubs stale auth, never copies host auth, reports unauthenticated
    const noPat = provisionQoderIsolatedHome({
      botHome,
      sourceConfigDir: canonicalHostQoder,
      workingDir: realHome,
      assistantMode: true,
      env: {},
    });
    expect(noPat.copiedAuth).toBe(false);
    expect(noPat.staleAuthRemoved).toBe(true);
    expect(noPat.authMode).toBe('unauthenticated');
    expect(noPat.patEnvKey).toBeNull();
    expect(existsSync(join(noPat.isolatedConfigDir, '.auth', 'user'))).toBe(false);
    expect(existsSync(join(noPat.isolatedConfigDir, '.auth', 'machine_id'))).toBe(false);

    // With explicit PAT env -> authMode === 'pat', still never copies host .auth/user
    const withPat = provisionQoderIsolatedHome({
      botHome,
      sourceConfigDir: canonicalHostQoder,
      workingDir: realHome,
      assistantMode: true,
      env: { QODER_PERSONAL_ACCESS_TOKEN: 'pat-test-token' },
    });
    expect(withPat.copiedAuth).toBe(false);
    expect(withPat.authMode).toBe('pat');
    expect(withPat.patEnvKey).toBe('QODER_PERSONAL_ACCESS_TOKEN');
    expect(existsSync(join(withPat.isolatedConfigDir, '.auth', 'user'))).toBe(false);
  });
});

describe('qodercli real bwrap filesystem mask + carve-out verification', () => {
  const bwrapAvailable = process.platform === 'linux' && (() => {
    const probe = spawnSync(hostBwrap(), ['--ro-bind', '/', '/', '--unshare-user', '--', '/bin/true'], {
      stdio: 'pipe',
      timeout: 5000,
    });
    return probe.status === 0;
  })();

  const maybeIt = bwrapAvailable ? it : it.skip;

  maybeIt('masks host ~/.qoder inside real bwrap so ls ~/.qoder shows ONLY bin/ and redirects QODER_CONFIG_DIR', () => {
    const root = makeTempDir('botmux-qoder-bwrap-');
    const { realHome, linkHome, canonicalHostQoder, qoderBinDir, realQoderBin, symlinkQoderBin } = setupSyntheticQoderHost(root);
    const botHome = botHomePath(join(realHome, '.botmux'), 'cli_qoder_bwrap_test');
    const provisioned = provisionQoderIsolatedHome({
      botHome,
      sourceConfigDir: canonicalHostQoder,
      workingDir: realHome,
      assistantMode: false,
      env: {},
    });
    const plan = resolveQoderReadIsolationPlan({
      botHome,
      hostQoderDir: hostQoderConfigDir(linkHome),
      rawQoderBin: symlinkQoderBin,
    });

    const bwrapArgs = [
      '--ro-bind', '/', '/',
      '--bind', realHome, realHome,
      ...buildQoderBwrapIsolationArgs(plan),
      '--unshare-user',
      '--die-with-parent',
      '--',
      '/bin/sh', '-c',
      [
        `echo "LS=$(ls -A "${canonicalHostQoder}" | tr '\\n' ',')"`,
        `echo "CFG=$QODER_CONFIG_DIR"`,
        `echo "BIN_VER=$(${realQoderBin})"`,
        `test ! -e "${canonicalHostQoder}/.auth" && echo "NO_AUTH=1"`,
        `test ! -e "${canonicalHostQoder}/projects" && echo "NO_PROJECTS=1"`,
        `test ! -e "${canonicalHostQoder}/settings.json" && echo "NO_SETTINGS=1"`,
        `test ! -e "${canonicalHostQoder}/history.jsonl" && echo "NO_HISTORY=1"`,
        `touch "${qoderBinDir}/write-probe" 2>/dev/null || echo "BIN_RO=1"`,
        `touch "${canonicalHostQoder}/write-probe" 2>/dev/null || echo "QODER_RO=1"`,
        `test -f "$QODER_CONFIG_DIR/.auth/user" && echo "ISO_AUTH=1"`,
      ].join('; '),
    ];

    const res = spawnSync(hostBwrap(), bwrapArgs, { encoding: 'utf8', timeout: 10_000 });
    expect(res.status).toBe(0);
    expect(res.stdout).toContain('LS=bin,');
    expect(res.stdout).toContain(`CFG=${provisioned.isolatedConfigDir}`);
    expect(res.stdout).toContain('BIN_VER=1.1.103');
    expect(res.stdout).toContain('NO_AUTH=1');
    expect(res.stdout).toContain('NO_PROJECTS=1');
    expect(res.stdout).toContain('NO_SETTINGS=1');
    expect(res.stdout).toContain('NO_HISTORY=1');
    expect(res.stdout).toContain('BIN_RO=1');
    expect(res.stdout).toContain('QODER_RO=1');
    expect(res.stdout).toContain('ISO_AUTH=1');

    // Host ~/.qoder remains completely untouched
    expect(readFileSync(join(canonicalHostQoder, '.auth', 'user'), 'utf8')).toBe('HOST_OPAQUE_AUTH_BLOB_SECRET');
    expect(existsSync(join(qoderBinDir, 'write-probe'))).toBe(false);
  });

  maybeIt('executes real compileToBwrap(buildFsPolicy(...)) output so host ~/.qoder is masked to bin/ only under workingDir=~', () => {
    const root = makeTempDir('botmux-qoder-fspolicy-bwrap-');
    const { realHome, linkHome, canonicalHostQoder, qoderBinDir, realQoderBin, symlinkQoderBin } = setupSyntheticQoderHost(root);
    const botmuxHome = join(realHome, '.botmux');
    const sessionDataDir = join(botmuxHome, 'data');
    const botHome = botHomePath(botmuxHome, 'cli_qoder_prod_bwrap');
    const emptyDir = join(root, 'empty');
    const emptiesDir = join(root, 'empties');
    mkdirSync(sessionDataDir, { recursive: true, mode: 0o700 });
    mkdirSync(botHome, { recursive: true, mode: 0o700 });
    mkdirSync(emptyDir, { recursive: true, mode: 0o000 });
    mkdirSync(emptiesDir, { recursive: true, mode: 0o700 });

    const provisioned = provisionQoderIsolatedHome({
      botHome,
      sourceConfigDir: canonicalHostQoder,
      workingDir: realHome,
      assistantMode: false,
      env: {},
    });
    const plan = resolveQoderReadIsolationPlan({
      botHome,
      hostQoderDir: hostQoderConfigDir(linkHome),
      rawQoderBin: symlinkQoderBin,
    });

    const policy = buildFsPolicy({
      platform: 'linux',
      homeDir: realHome,
      botmuxHome: realpathSync(botmuxHome),
      sessionDataDir: realpathSync(sessionDataDir),
      workingDir: realHome,
      currentAppId: 'cli_qoder_prod_bwrap',
      botHome: realpathSync(botHome),
      redirectedCliData: true,
      authPaths: resolveRedirectedAdapterAuthPaths({
        declaredAuthPaths: [canonicalHostQoder],
        willRedirectCliData: true,
        rehomedHostRoots: [hostQoderConfigDir(linkHome), ...plan.denyPaths],
      }),
      execPaths: [...plan.readOnlyCarveOutPaths],
      mandatoryDenyPaths: [...plan.denyPaths],
    });
    policy.rules = policy.rules.filter(r => r.access === 'deny' || existsSync(r.path));

    const usrmerge = ['/bin', '/lib', '/lib64', '/lib32', '/sbin']
      .flatMap(p => {
        try {
          return lstatSync(p).isSymbolicLink() ? [{ path: p, target: readlinkSync(p) }] : [];
        } catch {
          return [];
        }
      });

    const compiled = compileHostBwrap(policy, {
      symlinks: usrmerge,
      emptyDir,
      emptiesDir,
      chdir: realHome,
      skipPidNamespace: true,
    });

    // Ensure any compiled deny mask mountpoints exist before invoking bwrap
    for (const m of compiled.maskMounts) {
      if (!existsSync(m.path)) {
        if (m.kind === 'dir') mkdirSync(m.path, { recursive: true });
        else writeFileSync(m.path, '');
      }
    }
    for (const f of compiled.emptyFiles) {
      writeFileSync(f.path, '', { mode: 0o000 });
    }

    try {
      const res = spawnSync(...hostBwrapLaunch([
        ...compiled.args,
        '--setenv', 'HOME', realHome,
        '--setenv', QODER_CONFIG_DIR_ENV, provisioned.isolatedConfigDir,
        '--',
        '/bin/sh', '-c',
        [
          `echo "LS=$(ls -A "${canonicalHostQoder}" | tr '\\n' ',')"`,
          `echo "CFG=$QODER_CONFIG_DIR"`,
          `echo "BIN_VER=$(${realQoderBin})"`,
          `test ! -e "${canonicalHostQoder}/.auth" && echo "NO_AUTH=1"`,
          `test ! -e "${canonicalHostQoder}/projects" && echo "NO_PROJECTS=1"`,
          `test ! -e "${canonicalHostQoder}/settings.json" && echo "NO_SETTINGS=1"`,
          `test ! -e "${canonicalHostQoder}/history.jsonl" && echo "NO_HISTORY=1"`,
          `touch "${qoderBinDir}/write-probe" 2>/dev/null || echo "BIN_RO=1"`,
          `touch "${canonicalHostQoder}/write-probe" 2>/dev/null || echo "QODER_RO=1"`,
          `test -f "$QODER_CONFIG_DIR/.auth/user" && echo "ISO_AUTH=1"`,
          `echo ok > "$QODER_CONFIG_DIR/rw-probe" && echo "ISO_RW=1"`,
        ].join('; '),
      ]), { encoding: 'utf8', timeout: 10_000 });

      expect(res.status, `bwrap stderr: ${res.stderr}`).toBe(0);
      expect(res.stdout).toContain('LS=bin,');
      expect(res.stdout).toContain(`CFG=${provisioned.isolatedConfigDir}`);
      expect(res.stdout).toContain('BIN_VER=1.1.103');
      expect(res.stdout).toContain('NO_AUTH=1');
      expect(res.stdout).toContain('NO_PROJECTS=1');
      expect(res.stdout).toContain('NO_SETTINGS=1');
      expect(res.stdout).toContain('NO_HISTORY=1');
      expect(res.stdout).toContain('BIN_RO=1');
      expect(res.stdout).toContain('QODER_RO=1');
      expect(res.stdout).toContain('ISO_AUTH=1');
      expect(res.stdout).toContain('ISO_RW=1');
    } finally {
      try { chmodSync(emptyDir, 0o700); } catch { /* best effort */ }
      for (const f of compiled.emptyFiles) {
        try { chmodSync(f.path, 0o600); } catch { /* best effort */ }
      }
    }
  });
});

describe('qodercli red-team adversarial hardening', () => {
  it('masks BOTH the symlink path in $HOME and canonical target when host ~/.qoder itself is a dotfiles symlink', () => {
    const root = makeTempDir('botmux-qoder-symlink-dotfile-');
    const realHome = join(root, 'data-home', 'user');
    const dotfilesQoder = join(root, 'dotfiles', 'qoder');
    const binDir = join(dotfilesQoder, 'bin', 'qodercli');
    mkdirSync(realHome, { recursive: true });
    mkdirSync(binDir, { recursive: true });
    mkdirSync(join(dotfilesQoder, '.auth'), { recursive: true, mode: 0o700 });
    writeFileSync(join(dotfilesQoder, '.auth', 'user'), 'DOTFILES_SECRET', { mode: 0o600 });
    const realBin = join(binDir, 'qodercli-1.1.103');
    writeFileSync(realBin, '#!/bin/sh\necho 1.1.103\n', { mode: 0o755 });
    const homeQoderLink = join(realHome, '.qoder');
    symlinkSync(dotfilesQoder, homeQoderLink);

    const botmuxHome = join(realHome, '.botmux');
    const sessionDataDir = join(botmuxHome, 'data');
    const botHome = botHomePath(botmuxHome, 'cli_qoder_dotfile');
    mkdirSync(sessionDataDir, { recursive: true, mode: 0o700 });
    mkdirSync(botHome, { recursive: true, mode: 0o700 });

    const plan = resolveQoderReadIsolationPlan({
      botHome,
      hostQoderDir: homeQoderLink,
      rawQoderBin: realBin,
    });
    const canonicalDotfilesQoder = realpathSync(dotfilesQoder);
    const canonicalHomeQoderLink = join(realpathSync(realHome), '.qoder');

    expect(plan.hostQoderDir).toBe(canonicalDotfilesQoder);
    expect(plan.denyPaths).toContain(canonicalDotfilesQoder);
    expect(plan.denyPaths).toContain(canonicalHomeQoderLink);
    expect(plan.binCarveOutPath).toBe(join(canonicalDotfilesQoder, 'bin'));

    const policy = buildFsPolicy({
      platform: 'linux',
      homeDir: realpathSync(realHome),
      botmuxHome: realpathSync(botmuxHome),
      sessionDataDir: realpathSync(sessionDataDir),
      workingDir: realpathSync(realHome),
      currentAppId: 'cli_qoder_dotfile',
      botHome: realpathSync(botHome),
      redirectedCliData: true,
      authPaths: resolveRedirectedAdapterAuthPaths({
        declaredAuthPaths: [homeQoderLink, canonicalHomeQoderLink, canonicalDotfilesQoder],
        willRedirectCliData: true,
        rehomedHostRoots: [homeQoderLink, ...plan.denyPaths],
      }),
      execPaths: [...plan.readOnlyCarveOutPaths],
      mandatoryDenyPaths: [...plan.denyPaths],
    });
    expect(accessForPath(policy.rules, canonicalHomeQoderLink).access).toBe('deny');
    expect(accessForPath(policy.rules, join(canonicalDotfilesQoder, '.auth', 'user')).access).toBe('deny');
    expect(accessForPath(policy.rules, join(canonicalDotfilesQoder, 'bin', 'qodercli', 'qodercli-1.1.103')).access).toBe('readOnly');
  });

  it('rejects tampered/out-of-scope binCarveOutPath in buildQoderBwrapIsolationArgs and buildQoderSeatbeltRules', () => {
    const hostQoder = '/data00/home/user/.qoder';
    const isolated = '/data00/home/user/.botmux/bots/cli_a/qoder';

    // Equal to hostQoderDir would re-expose the entire host ~/.qoder if accepted!
    for (const badCarveOut of [hostQoder, `${hostQoder}/`, '/etc', `${hostQoder}/../.ssh`, 'relative/bin']) {
      const bwrapArgs = buildQoderBwrapIsolationArgs({
        isolatedConfigDir: isolated,
        hostQoderDir: `${hostQoder}/`,
        binCarveOutPath: badCarveOut,
      });
      expect(bwrapArgs).toEqual([
        '--tmpfs', hostQoder,
        '--remount-ro', hostQoder,
        '--setenv', QODER_CONFIG_DIR_ENV, isolated,
      ]);

      const sbRules = buildQoderSeatbeltRules({
        hostQoderDir: `${hostQoder}/`,
        binCarveOutPath: badCarveOut,
      });
      expect(sbRules).toEqual([`(deny file-read* file-write* (subpath "${hostQoder}"))`]);
    }
  });

  it('protects redirected QODER_CONFIG_DIR against config.env escape and envUnset stripping in spawnEnvPlan', () => {
    const root = makeTempDir('botmux-qoder-env-escape-');
    const { canonicalHostQoder } = setupSyntheticQoderHost(root);
    const botHome = botHomePath(join(root, '.botmux'), 'cli_qoder_escape');
    const isolated = isolatedQoderConfigDir(botHome);
    mkdirSync(isolated, { recursive: true, mode: 0o700 });
    const canonicalIsolated = realpathSync(isolated);

    // Simulate worker.ts stripping QODER_CONFIG_DIR from perBotInjectEnv and
    // protecting QODER_CONFIG_DIR from cfg.envUnset when isolatedQoderHome is active.
    const perBotInjectEnv: Record<string, string> = {
      QODER_CONFIG_DIR: canonicalHostQoder,
      CUSTOM_FLAG: '1',
    };
    delete perBotInjectEnv.QODER_CONFIG_DIR;

    const childEnv: NodeJS.ProcessEnv = {
      HOME: root,
      QODER_CONFIG_DIR: canonicalIsolated,
    };
    const spawnEnvPlan = planChildSpawnEnv({
      baseEnv: childEnv,
      botEnv: perBotInjectEnv,
      envUnset: filterAppliedAdapterEnvUnset(['QODER_CONFIG_DIR', 'OTHER_UNSET'], ['QODER_CONFIG_DIR']),
      scope: { isDshTui: false, isFresh: true },
    });

    expect(spawnEnvPlan.childEnv.QODER_CONFIG_DIR).toBe(canonicalIsolated);
    expect(spawnEnvPlan.injectEnv?.QODER_CONFIG_DIR).toBeUndefined();
    expect(spawnEnvPlan.injectEnv?.CUSTOM_FLAG).toBe('1');
    expect(spawnEnvPlan.unsetEnv).toEqual(['OTHER_UNSET']);
    expect(spawnEnvPlan.unsetEnv).not.toContain('QODER_CONFIG_DIR');
  });
});

describe('qoder R2 blocker regressions (custom host root + resume target probe)', () => {
  it('masks BOTH a customized QODER_CONFIG_DIR root and the default ~/.qoder while carving the real bin', () => {
    const root = makeTempDir('botmux-qoder-custom-root-');
    const { linkHome, canonicalHostQoder, qoderBinDir, symlinkQoderBin } = setupSyntheticQoderHost(root);
    const botHome = botHomePath(join(root, '.botmux'), 'cli_qoder_custom');
    mkdirSync(botHome, { recursive: true, mode: 0o700 });

    // Operator configured a custom config/data root (per-bot env QODER_CONFIG_DIR).
    const customRoot = join(root, 'qoder-work');
    mkdirSync(join(customRoot, '.auth'), { recursive: true, mode: 0o700 });
    writeFileSync(join(customRoot, '.auth', 'user'), 'CUSTOM_AUTH_BLOB', { mode: 0o600 });
    writeFileSync(join(customRoot, 'settings.json'), '{}', { mode: 0o600 });
    const canonicalCustomRoot = realpathSync(customRoot);

    const roots = resolveQoderSpawnIsolationRoots({
      botHome,
      hostQoderDir: customRoot,
      defaultHostQoderDir: hostQoderConfigDir(linkHome),
      rawQoderBin: symlinkQoderBin,
    });

    // The customized root (with its own credentials) is denied in canonical form...
    expect(roots.denyPaths).toContain(canonicalCustomRoot);
    // ...and the default install root (holding the verified bin carve + default auth) is still masked.
    expect(roots.denyPaths).toContain(canonicalHostQoder);
    expect(roots.readOnlyCarveOutPaths).toContain(qoderBinDir);

    // Policy-level access check: custom-root secrets are deny even under a broad HOME grant.
    const policy = buildFsPolicy({
      platform: 'linux',
      homeDir: realpathSync(linkHome),
      botmuxHome: join(root, '.botmux'),
      sessionDataDir: join(root, '.botmux', 'data'),
      workingDir: root,
      currentAppId: 'cli_qoder_custom',
      botHome: realpathSync(botHome),
      redirectedCliData: true,
      authPaths: [],
      execPaths: [...roots.readOnlyCarveOutPaths],
      mandatoryDenyPaths: [...roots.denyPaths],
    });
    expect(accessForPath(policy.rules, join(canonicalCustomRoot, '.auth', 'user')).access).toBe('deny');
    expect(accessForPath(policy.rules, join(canonicalHostQoder, '.auth', 'user')).access).toBe('deny');
    expect(accessForPath(policy.rules, join(qoderBinDir, 'qodercli', 'qodercli-1.1.103')).access).toBe('readOnly');
  });

  it('adapter checkResumeTargetExists probes the isolated config dir and reports stale native ids absent', () => {
    const root = makeTempDir('botmux-qoder-resume-probe-');
    const botHome = botHomePath(join(root, '.botmux'), 'cli_qoder_resume_probe');
    const qoderHome = isolatedQoderConfigDir(botHome);
    const workingDir = join(root, 'work');
    mkdirSync(workingDir, { recursive: true });
    mkdirSync(qoderHome, { recursive: true, mode: 0o700 });

    const nativeId = 'qoder-native-probe-0001';
    const projectDir = join(qoderHome, 'projects', qoderProjectSlug(workingDir));
    mkdirSync(projectDir, { recursive: true });
    writeFileSync(
      join(projectDir, `${nativeId}.jsonl`),
      `${JSON.stringify({ type: 'workspace-directories', directories: [workingDir] })}\n`,
      { mode: 0o600 },
    );

    const adapter = createQodercliAdapter('/bin/true');
    const probe = adapter.checkResumeTargetExists;
    expect(typeof probe).toBe('function');
    expect(probe?.({
      sessionId: 'botmux-session-id',
      cliSessionId: nativeId,
      workingDir,
      dataDir: qoderHome,
    })).toBe(true);
    // A stale id from a pre-isolation session (no projects/ in the isolated root) → false
    // so the worker drops the native resume and takes the user-visible fresh fallback.
    expect(probe?.({
      sessionId: 'botmux-session-id',
      cliSessionId: 'qoder-old-native-stale',
      workingDir,
      dataDir: qoderHome,
    })).toBe(false);
  });
});

describe('qoder custom-root layout validation', () => {
  it('rejects filesystem roots and working-dir ancestors while allowing child/sibling layouts', () => {
    const root = makeTempDir('botmux-qoder-layout-');
    const home = join(root, 'home');
    const work = join(root, 'work');
    const botHome = join(root, '.botmux', 'bots', 'cli_qoder_layout');
    mkdirSync(home, { recursive: true });
    mkdirSync(work, { recursive: true });

    expect(() => assertQoderReadIsolationLayout({ hostQoderDir: '/', workingDir: work }))
      .toThrow(/filesystem root/);
    expect(() => resolveQoderReadIsolationPlan({ botHome, hostQoderDir: '/' }))
      .toThrow(/filesystem root/);
    for (const hostQoderDir of [work, root]) {
      expect(() => assertQoderReadIsolationLayout({ hostQoderDir, workingDir: work }))
        .toThrow(/workingDir/);
    }

    // The normal white-in-black layout: the host config is BELOW workingDir.
    expect(() => assertQoderReadIsolationLayout({ hostQoderDir: join(work, '.qoder'), workingDir: work }))
      .not.toThrow();
    expect(() => assertQoderReadIsolationLayout({ hostQoderDir: join(home, '.qoder'), workingDir: home }))
      .not.toThrow();
    expect(() => assertQoderReadIsolationLayout({ hostQoderDir: join(root, 'elsewhere'), workingDir: work }))
      .not.toThrow();

    const workAlias = join(root, 'work-alias');
    symlinkSync(work, workAlias);
    expect(() => assertQoderReadIsolationLayout({ hostQoderDir: workAlias, workingDir: work }))
      .toThrow(/workingDir/);
    const rootAlias = join(root, 'root-alias');
    symlinkSync('/', rootAlias);
    expect(() => assertQoderReadIsolationLayout({ hostQoderDir: rootAlias, workingDir: work }))
      .toThrow(/filesystem root/);
  });

  it('enforces kernel-style symlink resolution, dangling symlink detection, ELOOP refusal, and isolated-home overlap checks for Qoder', () => {
    const root = realpathSync(makeTempDir('botmux-qoder-symlink-hardening-'));
    const home = join(root, 'home');
    const dotfiles = join(root, 'dotfiles');
    const configDir = join(dotfiles, 'config');
    const realQoder = join(dotfiles, 'qoder');
    const work = join(dotfiles, 'work');
    const botmuxHome = join(home, '.botmux');
    const botHome = botHomePath(botmuxHome, 'cli_qoder_hardening');
    const isoQoder = join(botHome, 'qoder');
    mkdirSync(home, { recursive: true });
    mkdirSync(configDir, { recursive: true });
    mkdirSync(work, { recursive: true });
    mkdirSync(botHome, { recursive: true });

    // DOTDOT symlink layout: home/links -> dotfiles/config, home/.qoder -> links/../qoder (dangling!)
    const links = join(home, 'links');
    symlinkSync(configDir, links);
    const qoderLink = join(home, '.qoder');
    symlinkSync('links/../qoder', qoderLink);

    const plan = resolveQoderReadIsolationPlan({
      botHome,
      hostQoderDir: qoderLink,
      workingDir: dotfiles,
    });
    expect(plan.hostQoderDir).toBe(realQoder);
    expect(plan.denyPaths).toContain(realQoder);
    expect(plan.denyPaths).toContain(qoderLink);
    expect(plan.denyPaths).not.toContain(join(home, 'qoder'));

    // DOTDOT symlink escaping into workingDir is rejected
    const qoderToWork = join(home, 'qoder-to-work');
    symlinkSync('links/../work', qoderToWork);
    expect(() => assertQoderReadIsolationLayout({
      hostQoderDir: qoderToWork,
      workingDir: work,
      isolatedQoderDir: isoQoder,
    })).toThrow(/workingDir/);

    // Dangling symlink pointing at non-existent isolatedQoderDir is rejected
    const danglingIsoAlias = join(root, 'dangling-iso-qoder');
    symlinkSync(isoQoder, danglingIsoAlias);
    expect(() => assertQoderReadIsolationLayout({
      hostQoderDir: danglingIsoAlias,
      workingDir: work,
      isolatedQoderDir: isoQoder,
    })).toThrow(/isolated Qoder home/);
    expect(() => resolveQoderReadIsolationPlan({
      botHome,
      hostQoderDir: danglingIsoAlias,
    })).toThrow(/isolated Qoder home/);

    // Symlink loop (ELOOP) is rejected fail-closed
    const loopA = join(root, 'loop-a');
    const loopB = join(root, 'loop-b');
    symlinkSync(loopB, loopA);
    symlinkSync(loopA, loopB);
    expect(() => assertQoderReadIsolationLayout({
      hostQoderDir: loopA,
      workingDir: work,
    })).toThrow(/symlink loop|too many symlink levels/);
    expect(() => resolveQoderReadIsolationPlan({
      botHome,
      hostQoderDir: loopA,
    })).toThrow(/symlink loop|too many symlink levels/);

    // Non-existent intermediate + .. traversal is rejected fail-closed
    expect(() => assertQoderReadIsolationLayout({
      hostQoderDir: `${home}/missing/../.qoder`,
      workingDir: home,
    })).toThrow(/\[read-isolation\] refusing/);
    expect(() => resolveQoderReadIsolationPlan({
      botHome,
      hostQoderDir: `${home}/missing/../.qoder`,
    })).toThrow(/\[read-isolation\] refusing/);
  });

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'fails closed on Qoder layout/plan when hostQoderDir traverses an unreadable (0o000) directory',
    () => {
      const root = realpathSync(makeTempDir('botmux-qoder-eacces-'));
      const locked = join(root, 'locked');
      const hiddenQoder = join(locked, 'nested', '.qoder');
      const work = join(root, 'work');
      const botHome = botHomePath(join(root, '.botmux'), 'cli_qoder_eacces');
      mkdirSync(hiddenQoder, { recursive: true });
      mkdirSync(work, { recursive: true });
      mkdirSync(botHome, { recursive: true });

      chmodSync(locked, 0o000);
      try {
        expect(() => assertQoderReadIsolationLayout({
          hostQoderDir: hiddenQoder,
          workingDir: work,
        })).toThrow(/\[read-isolation\] refusing.*EACCES/);
        expect(() => resolveQoderReadIsolationPlan({
          botHome,
          hostQoderDir: hiddenQoder,
        })).toThrow(/\[read-isolation\] refusing.*EACCES/);
      } finally {
        chmodSync(locked, 0o700);
      }
    },
  );
});
