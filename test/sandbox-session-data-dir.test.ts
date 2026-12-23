import { spawn, spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { prepareDirectSandbox } from '../src/adapters/backend/sandbox.js';
import type { FsPolicy } from '../src/adapters/cli/fs-policy.js';
import { seedPersistedSessionRows } from './helpers/session-store-disk.js';
import { tsRunnerPrefix } from './helpers/ts-runner.js';
import { ensureManagedOriginAttestationDirectory, RELAY_ORIGIN_CAPABILITY_BASENAME } from '../src/core/managed-origin-capability.js';
import { MANAGED_ORIGIN_PROOF_DOMAIN, writeManagedOriginAttestationProof } from '../src/core/managed-origin-attestation.js';
import { readRequestBodyJson } from './helpers/read-request-body.js';

const linux = process.platform === 'linux';
const hasBwrap = linux && spawnSync('bwrap', ['--version']).status === 0;
const canRunBwrap = hasBwrap && spawnSync('bwrap', [
  '--ro-bind', '/', '/', '--unshare-user', '--unshare-pid', '--proc', '/proc',
  '--', '/bin/true',
], { stdio: 'ignore', timeout: 5_000 }).status === 0;
const canRunRootBwrap = canRunBwrap && spawnSync('bwrap', [
  '--ro-bind', '/', '/', '--unshare-user', '--uid', '0', '--gid', '0',
  '--unshare-pid', '--proc', '/proc', '--', '/bin/bash', '-c', 'test "$EUID" = 0',
], { stdio: 'ignore', timeout: 5_000 }).status === 0;

function allowTestRuntime(policy: FsPolicy) {
  const repoRoot = realpathSync(fileURLToPath(new URL('..', import.meta.url)));
  const runtime = tsRunnerPrefix();
  // Review worktrees can share dependencies outside the mounted checkout.
  for (const path of [repoRoot, realpathSync(join(repoRoot, 'node_modules')), dirname(realpathSync(runtime.command))]) {
    policy.rules.push({ path, access: 'readOnly', source: 'internal' });
  }
  return { repoRoot, ...runtime };
}

function fixture(layout: 'home-link' | 'data-link' | 'canonical') {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'botmux-sandbox-data-')));
  const home = join(root, 'home');
  const dataDir = join(home, '.botmux/data');
  const ownStore = join(dataDir, 'session-stores/app-a');
  const ownBotHome = join(home, '.botmux/bots/app-a');
  const workspace = join(root, 'workspace');
  const origin = join(dataDir, 'read-isolation/origin-own');
  const attestation = join(dataDir, 'read-isolation/attest-own');
  for (const path of [ownStore, ownBotHome, workspace, origin, attestation]) {
    mkdirSync(path, { recursive: true });
  }
  writeFileSync(join(ownStore, 'sessions.db'), 'own-session');
  writeFileSync(join(origin, 'capability.json'), 'own-capability');
  writeFileSync(join(attestation, 'proof.json'), 'own-proof');
  const siblingStore = join(dataDir, 'session-stores/app-b');
  const siblingOrigin = join(dataDir, 'read-isolation/origin-other');
  for (const path of [siblingStore, siblingOrigin]) mkdirSync(path, { recursive: true });
  writeFileSync(join(siblingStore, 'sessions.db'), 'private-sibling');
  writeFileSync(join(siblingOrigin, 'capability.json'), 'private-sibling');
  const alias = join(root, 'alias');
  symlinkSync(layout === 'home-link' ? home : dataDir, alias);
  const configuredDataDir = layout === 'home-link'
    ? join(alias, '.botmux/data')
    : layout === 'data-link' ? alias : dataDir;
  const policy: FsPolicy = {
    rules: [
      ...['/usr', '/etc', ownStore, origin, attestation].map(path => ({
        path, access: 'readOnly' as const, source: 'internal' as const,
      })),
      ...[workspace, ownBotHome].map(path => ({
        path, access: 'readWrite' as const, source: 'internal' as const,
      })),
    ],
    net: true,
    writeRegexes: [],
  };
  return { root, home, dataDir, configuredDataDir, ownBotHome, workspace, policy };
}

function cleanup(f: ReturnType<typeof fixture>, plan: ReturnType<typeof prepareDirectSandbox>) {
  // Bun's recursive rm does not repair mode-000 directories like Node does.
  // Restore only this fixture's empty mask, after the sandbox child has exited.
  const empty = join(f.dataDir, 'sandboxes/session/empty');
  if (existsSync(empty)) chmodSync(empty, 0o700);
  plan?.cleanup();
  rmSync(f.root, { recursive: true, force: true });
}

describe.skipIf(!hasBwrap)('sandbox session-data root', () => {
  it('rejects a short temp alias without an exact writable scratch grant', () => {
    const f = fixture();
    const scratch = join(f.workspace, 'scratch');
    const alias = join(f.root, 'short-scratch');
    mkdirSync(scratch);
    symlinkSync(scratch, alias);
    let plan: ReturnType<typeof prepareDirectSandbox> = null;
    try {
      expect(() => {
        plan = prepareDirectSandbox({ sessionId: 'session', dataDir: f.dataDir, policy: f.policy,
          chdir: f.workspace, home: f.home, cliBin: '/bin/true', cliArgs: [], tempDir: alias });
      }).toThrow(/exact writable scratch grant/);
    } finally { cleanup(f, plan); }
  });

  it('keeps a short scratch alias writable without bypassing deny masks or exposing siblings', () => {
    const f = fixture();
    const scratch = join(f.root, 'cache', 'session');
    const sibling = join(f.root, 'cache', 'sibling');
    mkdirSync(scratch, { recursive: true });
    mkdirSync(sibling);
    writeFileSync(join(scratch, 'secret'), 'must-stay-hidden');
    const alias = join(f.root, 'short-scratch');
    symlinkSync(scratch, alias);
    f.policy.rules.push(
      { path: scratch, access: 'readWrite', source: 'internal' },
      { path: join(scratch, 'secret'), access: 'deny', source: 'internal' },
    );
    let plan: ReturnType<typeof prepareDirectSandbox> = null;
    try {
      plan = prepareDirectSandbox({ sessionId: 'session', dataDir: f.dataDir, policy: f.policy,
        chdir: f.workspace, home: f.home, cliBin: '/bin/bash',
        cliArgs: ['-c', 'printf artifact > "$TMPDIR/artifact"; test "$(cat "$TMPDIR/secret")" != must-stay-hidden && test ! -e "$TMPDIR/../sibling"'],
        tempDir: alias });
      expect(plan).not.toBeNull();
      expect(plan!.env.TMPDIR).toBe(alias);
      const index = plan!.args.findIndex((arg, i, args) => arg === '--symlink' && args[i + 1] === scratch && args[i + 2] === alias);
      expect(index).toBeGreaterThan(-1);
      expect(plan!.args.slice(index, index + 3)).toEqual(['--symlink', scratch, alias]);
      if (canRunBwrap) {
        const result = spawnSync(plan!.bin, plan!.args, { env: { ...process.env, ...plan!.env }, timeout: 10_000 });
        expect(result.status, result.stderr?.toString()).toBe(0);
        expect(readFileSync(join(scratch, 'artifact'), 'utf8')).toBe('artifact');
      }
    } finally { cleanup(f, plan); }
  });

  it.each(['home-link', 'data-link', 'canonical'] as const)(
    'pins the mounted root in both the child env and bwrap argv (%s)', layout => {
      const f = fixture(layout);
      let plan: ReturnType<typeof prepareDirectSandbox> = null;
      try {
        plan = prepareDirectSandbox({
          sessionId: 'session', dataDir: f.configuredDataDir, policy: f.policy,
          chdir: f.workspace, home: f.home, cliBin: '/bin/true', cliArgs: [],
        });
        expect(plan).not.toBeNull();
        expect(plan!.env.SESSION_DATA_DIR).toBe(f.dataDir);
        const keyAt = plan!.args.indexOf('SESSION_DATA_DIR');
        expect(plan!.args.slice(keyAt - 1, keyAt + 2)).toEqual([
          '--setenv', 'SESSION_DATA_DIR', f.dataDir,
        ]);
      } finally {
        cleanup(f, plan);
      }
    },
  );

  it.skipIf(!canRunBwrap)('resolves session state through a symlinked home without exposing siblings', () => {
    const f = fixture('home-link');
    let plan: ReturnType<typeof prepareDirectSandbox> = null;
    try {
      plan = prepareDirectSandbox({
        sessionId: 'session', dataDir: f.configuredDataDir, policy: f.policy,
        chdir: f.workspace, home: f.home, cliBin: '/bin/sh', cliArgs: ['-ec', `
          cat "$SESSION_DATA_DIR/session-stores/app-a/sessions.db"
          cat "$SESSION_DATA_DIR/read-isolation/origin-own/capability.json"
          cat "$SESSION_DATA_DIR/read-isolation/attest-own/proof.json"
          test ! -r "$SESSION_DATA_DIR/session-stores/app-b/sessions.db"
          test ! -r "$SESSION_DATA_DIR/read-isolation/origin-other/capability.json"
          printf schedule > "$SESSION_DATA_DIR/../bots/app-a/schedule-probe"
        `],
      });
      expect(plan).not.toBeNull();
      const result = spawnSync(plan!.bin, plan!.args, {
        env: { ...process.env, SESSION_DATA_DIR: f.configuredDataDir },
        encoding: 'utf8', timeout: 10_000,
      });
      expect(result.error).toBeUndefined();
      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout).toBe('own-sessionown-capabilityown-proof');
      expect(readFileSync(join(f.ownBotHome, 'schedule-probe'), 'utf8')).toBe('schedule');
    } finally {
      cleanup(f, plan);
    }
  });

  it.skipIf(!canRunBwrap)('does not inherit owner from an un-attested real sandbox', () => {
    const f = fixture('home-link');
    let plan: ReturnType<typeof prepareDirectSandbox> = null;
    try {
      rmSync(join(f.dataDir, 'session-stores/app-a/sessions.db'));
      seedPersistedSessionRows(f.dataDir, 'app-a', {
        session: {
          sessionId: 'session', chatId: 'oc_own', rootMessageId: 'om_own',
          title: 'own session', status: 'active', createdAt: new Date(0).toISOString(),
          larkAppId: 'app-a', cliId: 'codex', workingDir: f.workspace,
          ownerOpenId: 'ou_owner', chatType: 'p2p', scope: 'chat',
        },
      });
      const { repoRoot, command, prefixArgs } = allowTestRuntime(f.policy);
      plan = prepareDirectSandbox({
        sessionId: 'session', dataDir: f.configuredDataDir, policy: f.policy,
        chdir: repoRoot, home: f.home, cliBin: command,
        cliArgs: [...prefixArgs, join(repoRoot, 'src/cli.ts'),
          'schedule', 'add', '0 12 * * *', 'fixture reminder'],
      });
      expect(plan).not.toBeNull();
      const result = spawnSync(plan!.bin, plan!.args, {
        cwd: repoRoot,
        env: {
          ...process.env,
          SESSION_DATA_DIR: f.configuredDataDir,
          BOTMUX_SESSION_ID: 'session', BOTMUX_LARK_APP_ID: 'app-a',
          BOTMUX_API_ONLY: '0', BOTMUX_READ_ISOLATION: '1',
          BOTMUX_WORKFLOW: '',
        },
        encoding: 'utf8', timeout: 30_000,
      });
      expect(result.error).toBeUndefined();
      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain('无法验证本轮调用者');
      expect(existsSync(join(f.ownBotHome, 'schedules.json'))).toBe(false);
    } finally {
      cleanup(f, plan);
    }
  }, 60_000);

  it.skipIf(!canRunBwrap)('authenticates a callerless cross-chat bots invite through the host proof', async () => {
    const f = fixture('canonical');
    rmSync(join(f.dataDir, 'session-stores/app-a/sessions.db'));
    const channelId = 'ab'.repeat(32);
    const capability = 'cd'.repeat(32);
    const turnId = 'om_cross_sandbox';
    const followedChatId = 'oc_followed';
    let plan: ReturnType<typeof prepareDirectSandbox> = null;
    const server = createServer(async (req, res) => {
      if (req.method !== 'POST' || req.url !== '/api/session-origin/attest') {
        res.writeHead(404);
        res.end('{}');
        return;
      }
      const body = await readRequestBodyJson<Record<string, unknown>>(req, { strict: true }) ?? {};
      if (body.sessionId !== 'session' || body.channelId !== channelId
        || body.originCapability !== capability
        || typeof body.nonce !== 'string' || !/^[a-f0-9]{64}$/.test(body.nonce)) {
        res.writeHead(403);
        res.end('{}');
        return;
      }
      writeManagedOriginAttestationProof({ dataDir: f.dataDir, proof: {
        domain: MANAGED_ORIGIN_PROOF_DOMAIN, version: 1, nonce: body.nonce, channelId,
        sessionId: 'session', turnId, larkAppId: 'app-a', requiresCodexAppLedger: false,
        // Deliberately no generic callerOpenId and no session row in the sandbox.
        botsInviteCrossChat: {
          callerOpenId: 'ou_owner',
          crossChatOrigin: {
            sourceChatId: 'oc_own', followedChatId, followedRootMessageId: 'om_followed_root',
          },
          operator: { ok: true },
        },
        session: {
          status: 'active', chatId: 'oc_own', rootMessageId: 'om_own',
          scope: 'chat', chatType: 'group', workingDir: f.workspace,
        },
        issuedAtMs: Date.now(),
      } });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });
    try {
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', resolve);
      });
      const port = (server.address() as { port: number }).port;
      const attestationDir = ensureManagedOriginAttestationDirectory(f.dataDir, 'session', channelId);
      f.policy.rules.push(
        { path: join(f.dataDir, 'sandboxes/session/outbox'), access: 'readWrite', source: 'internal' },
        { path: attestationDir, access: 'readOnly', source: 'internal' },
      );
      const { repoRoot, command, prefixArgs } = allowTestRuntime(f.policy);
      plan = prepareDirectSandbox({
        sessionId: 'session', dataDir: f.dataDir, policy: f.policy,
        chdir: repoRoot, home: f.home, cliBin: command,
        cliArgs: [...prefixArgs, join(repoRoot, 'src/cli.ts'),
          'bots', 'invite', '--chat', followedChatId, '--bot', 'cli_target'],
      });
      expect(plan).not.toBeNull();
      writeFileSync(join(plan!.outbox, RELAY_ORIGIN_CAPABILITY_BASENAME), JSON.stringify({
        sessionId: 'session', channelId, capability, turnId, larkAppId: 'app-a', ipcPort: port,
      }), { mode: 0o600 });
      const env = {
        ...process.env,
        NO_COLOR: '1',
        SESSION_DATA_DIR: f.dataDir,
        BOTMUX_SESSION_ID: 'session', BOTMUX_LARK_APP_ID: 'app-a',
        BOTMUX_ORIGIN_CHANNEL_ID: channelId, BOTMUX_DAEMON_IPC_PORT: String(port),
        BOTMUX_API_ONLY: '0', BOTMUX_READ_ISOLATION: '1', BOTMUX_WORKFLOW: '',
      };
      delete env.BOTMUX_OWNER_OPEN_ID;
      delete env.__OWNER_OPEN_ID;
      delete env.BOTMUX_TURN_ID;
      const result = await new Promise<{ code: number | null; out: string }>((resolve, reject) => {
        const child = spawn(plan!.bin, plan!.args, { cwd: repoRoot, env, stdio: ['ignore', 'pipe', 'pipe'] });
        let out = '';
        child.stdout.on('data', chunk => { out += chunk; });
        child.stderr.on('data', chunk => { out += chunk; });
        const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error('bwrap invite timed out')); }, 45_000);
        child.on('error', error => { clearTimeout(timer); reject(error); });
        child.on('close', code => { clearTimeout(timer); resolve({ code, out }); });
      });
      expect(result.code, result.out).toBe(1);
      expect(result.out).toContain('无法解析的 --bot 引用');
      expect(result.out).not.toContain('无法核验本轮的发起人');
      expect(result.out).not.toContain('会话内补人只允许');
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()));
      cleanup(f, plan);
    }
  }, 60_000);

  it.skipIf(!canRunRootBwrap)('rejects a root sandbox forging the host relay flag and worker PID', () => {
    const f = fixture('canonical');
    let plan: ReturnType<typeof prepareDirectSandbox> = null;
    try {
      rmSync(join(f.dataDir, 'session-stores/app-a/sessions.db'));
      const workerPid = 64;
      const channelId = 'ac'.repeat(32);
      const attestationDir = ensureManagedOriginAttestationDirectory(f.dataDir, 'session', channelId);
      f.policy.rules.push({ path: attestationDir, access: 'readOnly', source: 'internal' });
      seedPersistedSessionRows(f.dataDir, 'app-a', {
        session: {
          sessionId: 'session', chatId: 'oc_own', rootMessageId: 'om_own',
          title: 'settled', status: 'active', createdAt: new Date(0).toISOString(),
          larkAppId: 'app-a', cliId: 'codex-app', pid: workerPid,
        },
      });
      const { repoRoot, command, prefixArgs } = allowTestRuntime(f.policy);
      // No external effects even if the regression returns: the later ledger
      // gate rejects this settled turn, and the sandbox has no network.
      f.policy.net = false;
      plan = prepareDirectSandbox({
        sessionId: 'session', dataDir: f.dataDir, policy: f.policy,
        chdir: repoRoot, home: f.home, cliBin: '/bin/bash',
        cliArgs: ['-c', `
          unset BOTMUX_SEND_RELAY BOTMUX_READ_ISOLATED
          export BOTMUX_HOST_RELAY_AUTHORIZED=1
          while :; do
            (
              if (( BASHPID == ${workerPid} )); then
                printf 'fixture uid=%s parent=%s\\n' "$EUID" "$BASHPID"
                "$@"
                exit $?
              fi
              if (( BASHPID > ${workerPid} )); then exit 99; fi
              exit 77
            )
            result=$?
            if (( result != 77 )); then exit "$result"; fi
          done
        `, 'pid-collision', command, ...prefixArgs, join(repoRoot, 'src/cli.ts'),
        'send', 'must not send', '--session-id', 'session', '--no-mention'],
      });
      expect(plan).not.toBeNull();
      const args = [...plan!.args];
      args.splice(args.indexOf('--'), 0, '--uid', '0', '--gid', '0');
      const result = spawnSync(plan!.bin, args, {
        cwd: repoRoot,
        env: {
          ...process.env,
          SESSION_DATA_DIR: f.dataDir,
          BOTMUX_SESSION_ID: 'session', BOTMUX_ORIGIN_CHANNEL_ID: channelId,
          BOTMUX_TURN_ID: 'turn-settled', BOTMUX_DISPATCH_ATTEMPT: '4',
          BOTMUX_HOST_RELAY_REQUIRES_CODEX_APP_LEDGER: '1',
          BOTMUX_API_ONLY: '0', BOTMUX_WORKFLOW: '',
          BOTMUX_LARK_APP_ID: '', BOTMUX_LARK_APP_SECRET: '',
        },
        encoding: 'utf8', timeout: 30_000,
      });
      expect(result.error).toBeUndefined();
      expect(result.stdout).toBe(`fixture uid=0 parent=${workerPid}\n`);
      expect(result.status, result.stderr).toBe(2);
      expect(result.stderr).toContain('read-isolated owning data-root locator is missing or ambiguous');
      expect(result.stderr).not.toContain('authorized Codex App origin');
    } finally {
      cleanup(f, plan);
    }
  }, 60_000);

  it.each([0, 65534])('rejects env-cleared direct sends inside a real sandbox (UID %s)', uid => {
    if (!canRunBwrap) return;
    const f = fixture('canonical');
    f.policy.net = false;
    let plan: ReturnType<typeof prepareDirectSandbox> = null;
    try {
      rmSync(join(f.dataDir, 'session-stores/app-a/sessions.db'));
      seedPersistedSessionRows(f.dataDir, 'app-a', {
        session: {
          sessionId: 'session', chatId: 'oc_own', rootMessageId: 'om_own',
          title: 'fixture', status: 'active', createdAt: new Date(0).toISOString(),
          larkAppId: 'app-a', cliId: 'codex',
        },
      });
      const { repoRoot, command, prefixArgs } = allowTestRuntime(f.policy);
      plan = prepareDirectSandbox({
        sessionId: 'session', dataDir: f.dataDir, policy: f.policy,
        chdir: repoRoot, home: f.home, cliBin: '/usr/bin/env',
        cliArgs: ['-i', `HOME=${f.home}`, `SESSION_DATA_DIR=${f.dataDir}`,
          'BOTMUX_SESSION_ID=session', 'BOTMUX_LARK_APP_ID=app-a',
          'BOTMUX_HOST_RELAY_AUTHORIZED=1', command, ...prefixArgs,
          // If classification ever regresses, stop at the later argument
          // validation gate. No credentials, provider request or network.
          join(repoRoot, 'src/cli.ts'), 'send', 'fixture', '--video', '/tmp/unused.mp4'],
      });
      expect(plan).not.toBeNull();
      const args = [...plan!.args];
      args.splice(args.indexOf('--'), 0, '--uid', String(uid), '--gid', String(uid));
      const result = spawnSync(plan!.bin, args, {
        cwd: repoRoot, encoding: 'utf8', timeout: 30_000,
      });
      expect(result.error).toBeUndefined();
      expect(result.status, result.stderr).toBe(2);
      expect(result.stderr).toContain('read-isolated pane authority channel is missing or invalid');
      expect(result.stderr).not.toContain('--video 需要路径参数');
    } finally {
      cleanup(f, plan);
    }
  }, 60_000);

  it.skipIf(!canRunBwrap)('does not let a forged relay and process marker authorize direct send', () => {
    const f = fixture('canonical');
    f.policy.net = false;
    let plan: ReturnType<typeof prepareDirectSandbox> = null;
    try {
      const { repoRoot, command, prefixArgs } = allowTestRuntime(f.policy);
      const fakeDataDir = join(f.ownBotHome, 'fake-data');
      plan = prepareDirectSandbox({
        sessionId: 'session', dataDir: f.dataDir, policy: f.policy,
        chdir: repoRoot, home: f.home, cliBin: '/usr/bin/env',
        cliArgs: ['-i', `HOME=${f.home}`, `SESSION_DATA_DIR=${fakeDataDir}`,
          `BOTMUX_SEND_RELAY=${join(f.ownBotHome, 'fake-relay')}`, 'BOTMUX_SESSION_ID=session',
          '/bin/sh', '-c', `
            mkdir -p "$SESSION_DATA_DIR/.botmux-cli-pids"
            printf session > "$SESSION_DATA_DIR/.botmux-cli-pids/$$"
            "$@"
          `, 'marker-fixture', command, ...prefixArgs, join(repoRoot, 'src/cli.ts'),
          'send', 'fixture', '--video', '/tmp/unused.mp4'],
      });
      expect(plan).not.toBeNull();
      const result = spawnSync(plan!.bin, plan!.args, {
        cwd: repoRoot, encoding: 'utf8', timeout: 30_000,
      });
      expect(result.error).toBeUndefined();
      expect(result.status, result.stderr).toBe(2);
      expect(result.stderr).toContain('managed host relay capability is stale or missing');
      expect(result.stderr).not.toContain('--video 需要路径参数');
    } finally {
      cleanup(f, plan);
    }
  }, 60_000);

  it.skipIf(!canRunBwrap)('keeps a valid sandbox capability on the relay path', () => {
    const f = fixture('canonical');
    f.policy.net = false;
    f.policy.rules.push({ path: join(f.dataDir, 'sandboxes/session/outbox'), access: 'readWrite', source: 'internal' });
    let plan: ReturnType<typeof prepareDirectSandbox> = null;
    try {
      const { repoRoot, command, prefixArgs } = allowTestRuntime(f.policy);
      plan = prepareDirectSandbox({
        sessionId: 'session', dataDir: f.dataDir, policy: f.policy,
        chdir: repoRoot, home: f.home, cliBin: command,
        // A syntactically valid proposal path whose file is missing is rejected
        // INSIDE relaySend, proving the normal relay path was reached without
        // issuing any real request (send's argv preflight accepts it first).
        cliArgs: [...prefixArgs, join(repoRoot, 'src/cli.ts'), 'send', 'fixture', '--completion-proposal-file', '/tmp/unused.json'],
      });
      expect(plan).not.toBeNull();
      writeFileSync(join(plan!.outbox, RELAY_ORIGIN_CAPABILITY_BASENAME), JSON.stringify({
        token: 'ab'.repeat(32), turnId: 'turn', dispatchAttempt: 1,
      }), { mode: 0o600 });
      const result = spawnSync(plan!.bin, plan!.args, {
        cwd: repoRoot, env: { ...process.env, BOTMUX_SESSION_ID: 'session' },
        encoding: 'utf8', timeout: 30_000,
      });
      expect(result.error).toBeUndefined();
      // Relay reached: it owns the missing-proposal-file error (exit 1), not
      // send's argv preflight.
      expect(result.status, result.stderr).toBe(1);
      expect(result.stderr).toContain('relay: 文件不存在: /tmp/unused.json');
    } finally {
      cleanup(f, plan);
    }
  }, 60_000);
});
