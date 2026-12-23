/**
 * Production-policy regression for trigger-user identity refreshes.
 *
 * Identity files are written atomically (tmp + rename), so each update gets a
 * new inode. A persistent sandbox must bind the per-session directory: binding
 * the file itself would pin the inode that existed when the pane was spawned.
 * The harness deliberately runs buildFsPolicy → compileToBwrap so it also locks
 * down the production authorization shape, not only bubblewrap's mount behavior.
 */
import { compileHostBwrap, hostBwrap, hostBwrapLaunch } from './helpers/host-bwrap.js';
import { describe, expect, it } from 'vitest';
import { spawn, spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { buildFsPolicy } from '../src/adapters/cli/fs-policy.js';
import {
  ensureSessionIdentityStorage,
  publishActiveTurn,
  renderIdentityWrapper,
  sessionIdentityBinDir,
  sessionIdentityPath,
  writeSessionIdentity,
} from '../src/core/cli-identity.js';
import { rmSandboxScratch } from './helpers/rm-sandbox-scratch.js';
import { atomicWriteFileSync } from '../src/utils/atomic-write.js';

const USRMERGE = ['/bin', '/lib', '/lib64', '/sbin', '/lib32', '/libx32'];

function bwrapUsable(): boolean {
  if (process.platform !== 'linux') return false;
  try {
    const probe = spawnSync(hostBwrap(), [
      '--unshare-user', '--die-with-parent',
      '--tmpfs', '/', '--proc', '/proc', '--dev', '/dev',
      '--ro-bind', '/usr', '/usr',
      '--ro-bind-try', '/lib', '/lib',
      '--ro-bind-try', '/lib64', '/lib64',
      '/usr/bin/true',
    ], { timeout: 10_000 });
    return probe.status === 0;
  } catch {
    return false;
  }
}

async function pollFor(predicate: () => boolean, what: string, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise(resolve => setTimeout(resolve, 50));
  }
}

interface IdentityPolicyHarness {
  root: string;
  ctlDir: string;
  dataDir: string;
  sessionId: string;
  identityPath: string;
  sessionDir: string;
  args: string[];
}

function compileIdentityPolicy(withEpochDirectory = false): IdentityPolicyHarness {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'botmux-identity-bwrap-')));
  const homeDir = join(root, 'home');
  const botmuxHome = join(homeDir, '.botmux');
  const dataDir = join(botmuxHome, 'data');
  const botHome = join(botmuxHome, 'bots', 'cli_app');
  const workingDir = join(root, 'project');
  const ctlDir = join(root, 'control');
  const emptyDir = join(root, 'masks', 'empty');
  const emptiesDir = join(root, 'masks', 'files');
  for (const dir of [botHome, workingDir, ctlDir, emptyDir, emptiesDir]) {
    mkdirSync(dir, { recursive: true });
  }

  if (withEpochDirectory) {
    const epochDir = join(homeDir, '.botmux', 'data', 'cli-auth-epoch');
    mkdirSync(epochDir, { recursive: true });
    atomicWriteFileSync(join(epochDir, 'on_persistent_epoch'), '0', { mode: 0o600 });
  }

  const sessionId = 'sess-live';
  ensureSessionIdentityStorage(dataDir, sessionId, ['lark-cli', 'bytedcli'], 'single');
  const identityPath = writeSessionIdentity(dataDir, sessionId, {
    tool: 'lark-cli', appId: 'cli_app', userAccessToken: 'token-first',
  }, 'single');
  const sessionDir = sessionIdentityBinDir(dataDir, sessionId);
  const policy = buildFsPolicy({
    platform: 'linux',
    homeDir,
    botmuxHome,
    sessionDataDir: dataDir,
    sessionId,
    workingDir,
    currentAppId: 'cli_app',
    botHome,
    redirectedCliData: true,
    execPaths: [dirname(realpathSync(process.execPath))],
    userPaths: { readWrite: [ctlDir] },
    net: true,
    writeRegexes: [],
  });

  // Mirror the worker's impure preparation: only existing grants survive,
  // while denies remain so reachable masks are still compiled fail-closed.
  policy.rules = policy.rules.filter(rule => rule.access === 'deny' || existsSync(rule.path));
  const symlinks: { path: string; target: string }[] = [];
  for (const path of USRMERGE) {
    try {
      if (lstatSync(path).isSymbolicLink()) symlinks.push({ path, target: readlinkSync(path) });
    } catch { /* absent on this distro */ }
  }
  const filePaths = new Set<string>();
  for (const rule of policy.rules) {
    if (rule.access !== 'deny') continue;
    try { if (statSync(rule.path).isFile()) filePaths.add(rule.path); } catch { /* absent → dir mask */ }
  }
  const compiled = compileHostBwrap(policy, {
    symlinks,
    emptyDir,
    emptiesDir,
    filePaths,
    chdir: workingDir,
  });
  chmodSync(emptyDir, 0o000);
  for (const file of compiled.emptyFiles) writeFileSync(file.path, '', { mode: 0o000 });
  for (const mount of compiled.maskMounts) {
    if (existsSync(mount.path)) continue;
    if (!mount.path.startsWith(`${root}/`)) {
      throw new Error(`refusing to create a test mask mount outside scratch: ${mount.path}`);
    }
    if (mount.kind === 'file') {
      mkdirSync(dirname(mount.path), { recursive: true });
      writeFileSync(mount.path, '');
    } else {
      mkdirSync(mount.path, { recursive: true });
    }
  }
  return { root, ctlDir, dataDir, sessionId, identityPath, sessionDir, args: compiled.args };
}

function compiledBinds(args: string[]): Array<{ mode: '--bind' | '--ro-bind'; source: string; target: string }> {
  const result: Array<{ mode: '--bind' | '--ro-bind'; source: string; target: string }> = [];
  for (let i = 0; i < args.length - 2; i += 1) {
    const mode = args[i];
    if (mode !== '--bind' && mode !== '--ro-bind') continue;
    result.push({ mode, source: args[i + 1]!, target: args[i + 2]! });
    i += 2;
  }
  return result;
}

describe('compileToBwrap × trigger-user identity', () => {
  it('emits one read-only session-directory bind and no mutable file binds', () => {
    const harness = compileIdentityPolicy();
    try {
      const identityRoot = join(harness.dataDir, 'cli-identity');
      const identityBinds = compiledBinds(harness.args).filter(bind =>
        bind.target === identityRoot || bind.target.startsWith(`${identityRoot}/`));
      expect(identityBinds).toEqual([
        { mode: '--ro-bind', source: harness.sessionDir, target: harness.sessionDir },
      ]);
      expect(identityBinds.some(bind =>
        bind.target.includes('/.data/') || bind.target.endsWith('/turn') || bind.target.endsWith('.env')))
        .toBe(false);
    } finally {
      rmSandboxScratch(harness.root);
    }
  });
});

describe.skipIf(!bwrapUsable())('bwrap persistent pane × trigger-user identity', () => {
  it('requires namespace recreation when a restored pane lacks the live epoch directory bind', async () => {
    const harness = compileIdentityPolicy(true);
    const epochDir = join(harness.root, 'home', '.botmux', 'data', 'cli-auth-epoch');
    const openId = 'ou_namespace_migration_fixture';
    const epochPath = join(epochDir, openId);
    atomicWriteFileSync(epochPath, '0', { mode: 0o600 });
    const real = join(harness.sessionDir, 'fixture-lark-real');
    const wrapper = join(harness.sessionDir, 'lark-cli');
    writeFileSync(real, '#!/bin/sh\nprintf executed\n', { mode: 0o700 });
    writeFileSync(wrapper, renderIdentityWrapper('lark-cli', real, 'single'), { mode: 0o700 });

    // Simulate the mount table retained by a pre-upgrade namespace: all current
    // grants are present except the epoch-directory bind introduced on upgrade.
    const oldArgs: string[] = [];
    for (let i = 0; i < harness.args.length; i += 1) {
      if (harness.args[i] === '--ro-bind' && harness.args[i + 1] === epochDir) { i += 2; continue; }
      oldArgs.push(harness.args[i]!);
    }
    const republish = () => {
      writeSessionIdentity(harness.dataDir, harness.sessionId, {
        tool: 'lark-cli', appId: 'cli_app', userAccessToken: 'fixture-user', openId, turnId: 'migration',
      }, 'single');
      // The policy has an isolated HOME. Map the generated snapshot's absolute
      // authority path into that HOME while retaining the captured epoch.
      const body = readFileSync(harness.identityPath, 'utf8').replace(
        /^BOTMUX_IDENTITY_AUTH_EPOCH_PATH=.*$/m, `BOTMUX_IDENTITY_AUTH_EPOCH_PATH='${epochPath}'`);
      atomicWriteFileSync(harness.identityPath, body, { mode: 0o600 });
      publishActiveTurn(harness.dataDir, harness.sessionId, 'migration', undefined, openId);
    };
    const ready = join(harness.ctlDir, 'migration-ready');
    const script = [
      `printf ready > ${JSON.stringify(ready)}`,
      ...[1, 2].flatMap(attempt => [
        `while [ ! -f ${JSON.stringify(join(harness.ctlDir, `migration-go-${attempt}`))} ]; do sleep 0.05; done`,
        `if ${JSON.stringify(wrapper)} docx get --as user > ${JSON.stringify(join(harness.ctlDir, `migration-out-${attempt}`))}; then result=0; else result=$?; fi`,
        `printf '%s' "$result" > ${JSON.stringify(join(harness.ctlDir, `migration-status-${attempt}`))}`,
      ]),
    ].join('\n');
    const env = { ...process.env, SESSION_DATA_DIR: harness.dataDir, BOTMUX_SESSION_ID: harness.sessionId };
    const oldPane = spawn(...hostBwrapLaunch([...oldArgs, '/usr/bin/sh', '-c', script]), { env, stdio: ['ignore', 'ignore', 'pipe'] });
    try {
      await pollFor(() => existsSync(ready), 'restored namespace ready');
      for (const attempt of [1, 2]) {
        republish();
        writeFileSync(join(harness.ctlDir, `migration-go-${attempt}`), '1');
        const status = join(harness.ctlDir, `migration-status-${attempt}`);
        await pollFor(() => existsSync(status) && readFileSync(status, 'utf8').length > 0, 'restored wrapper result');
        expect(readFileSync(status, 'utf8')).toBe('77');
        expect(readFileSync(join(harness.ctlDir, `migration-out-${attempt}`), 'utf8')).toBe('');
      }
      const recreated = spawnSync(...hostBwrapLaunch([...harness.args, wrapper, 'docx', 'get', '--as', 'user']), {
        env, encoding: 'utf8', timeout: 10_000,
      });
      expect(recreated.status).toBe(0);
      expect(recreated.stdout).toBe('executed');
    } finally {
      try { oldPane.kill('SIGKILL'); } catch { /* already gone */ }
      rmSandboxScratch(harness.root);
    }
  });

  it('observes an atomic revocation replacement while refusing writes to the numeric epoch directory', async () => {
    const harness = compileIdentityPolicy(true);
    const epochPath = join(harness.root, 'home', '.botmux', 'data', 'cli-auth-epoch', 'on_persistent_epoch');
    const inodeBefore = statSync(epochPath).ino;
    const ready = join(harness.ctlDir, 'epoch-ready'), go = join(harness.ctlDir, 'epoch-go');
    const before = join(harness.ctlDir, 'epoch-before'), after = join(harness.ctlDir, 'epoch-after'), writable = join(harness.ctlDir, 'epoch-writable');
    const script = [
      `cat ${JSON.stringify(epochPath)} > ${JSON.stringify(before)}`,
      `printf ready > ${JSON.stringify(ready)}`,
      `while [ ! -f ${JSON.stringify(go)} ]; do sleep 0.05; done`,
      `if printf 99 > ${JSON.stringify(epochPath)} 2>/dev/null; then printf yes > ${JSON.stringify(writable)}; else printf no > ${JSON.stringify(writable)}; fi`,
      `cat ${JSON.stringify(epochPath)} > ${JSON.stringify(after)}`,
    ].join('\n');
    const pane = spawn(...hostBwrapLaunch([...harness.args, '/usr/bin/sh', '-c', script]), { stdio: ['ignore', 'ignore', 'pipe'] });
    try {
      await pollFor(() => existsSync(ready), 'epoch reader ready');
      expect(readFileSync(before, 'utf8')).toBe('0');
      atomicWriteFileSync(epochPath, '1', { mode: 0o600 });
      expect(statSync(epochPath).ino).not.toBe(inodeBefore);
      writeFileSync(go, '1');
      await pollFor(() => existsSync(after) && readFileSync(after, 'utf8').length > 0, 'live replacement epoch read');
      expect(readFileSync(writable, 'utf8')).toBe('no');
      expect(readFileSync(after, 'utf8')).toBe('1');
      expect(readFileSync(epochPath, 'utf8')).toBe('1');
    } finally {
      try { pane.kill('SIGKILL'); } catch { /* already gone */ }
      rmSandboxScratch(harness.root);
    }
  });

  it('reads an atomically replaced identity through the production directory bind', async () => {
    const harness = compileIdentityPolicy();
    const firstInode = statSync(harness.identityPath).ino;
    const script = [
      `printf ready > ${JSON.stringify(join(harness.ctlDir, 'ready'))}`,
      `while [ ! -f ${JSON.stringify(join(harness.ctlDir, 'go'))} ]; do sleep 0.05; done`,
      `cat ${JSON.stringify(harness.identityPath)} > ${JSON.stringify(join(harness.ctlDir, 'out'))}`,
    ].join('\n');
    const pane = spawn(...hostBwrapLaunch([
      ...harness.args,
      '/usr/bin/sh', '-c', script,
    ]), { stdio: ['ignore', 'inherit', 'inherit'] });

    try {
      await pollFor(() => existsSync(join(harness.ctlDir, 'ready')), 'sandbox reader ready');
      writeSessionIdentity(harness.dataDir, harness.sessionId, {
        tool: 'lark-cli', appId: 'cli_app', userAccessToken: 'token-second',
      }, 'single');
      expect(statSync(sessionIdentityPath(harness.dataDir, harness.sessionId, 'lark-cli')).ino)
        .not.toBe(firstInode);
      writeFileSync(join(harness.ctlDir, 'go'), '1');
      // Wait for the REFRESHED CONTENT, not merely for the file's existence:
      // the reader publishes `out` with a plain `cat identity > out`, which
      // truncates-creates the file a beat before the bytes land. Under CI
      // contention a 50 ms poll could observe that empty window (the observed
      // flake: "expected '' to contain 'token-second'"). An existence predicate
      // cannot tell "publishing" from "published"; only content can. A stale
      // read (the regression this test exists to catch — token-first) never
      // satisfies this predicate, so it fails via timeout instead of a false
      // green.
      const outPath = join(harness.ctlDir, 'out');
      let body = '';
      await pollFor(() => {
        body = existsSync(outPath) ? readFileSync(outPath, 'utf8') : '';
        return body.includes('token-second');
      }, 'sandbox identity read containing the refreshed token');
      expect(body).toContain('token-second');
      expect(body).not.toContain('token-first');
    } finally {
      try { pane.kill('SIGKILL'); } catch { /* already gone */ }
      rmSandboxScratch(harness.root);
    }
  });
});
