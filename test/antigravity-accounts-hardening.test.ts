import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  inspectAntigravityAccounts,
  parseAntigravityTokenRaw,
  reconcileActiveAntigravityToken,
  removeAntigravityAccount,
  rotateAntigravityAccountOnQuotaLimit,
  saveAntigravityAccount,
  setAntigravityAutoRotate,
  useAntigravityAccount,
  type AntigravityAccountStoreOptions,
} from '../src/services/antigravity-accounts.js';
import { spawnNodeTsScript } from './helpers/ts-runner.js';

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));
const SERVICE_IMPORT_URL = new URL('../src/services/antigravity-accounts.js', import.meta.url).href;

function makeTokenJson(opts: {
  email?: string;
  accessToken?: string;
  refreshToken?: string;
  expiry?: string;
  authMethod?: string;
  unified?: boolean;
  extraPadding?: string;
} = {}): string {
  const payload: Record<string, unknown> = {
    token: {
      access_token: opts.accessToken ?? `access-${opts.email ?? 'anon'}`,
      token_type: 'Bearer',
      refresh_token: opts.refreshToken ?? `refresh-${opts.email ?? 'anon'}`,
      expiry: opts.expiry ?? '2026-12-20T14:00:00Z',
      expires_in: 3599,
    },
    auth_method: opts.authMethod ?? 'consumer',
  };
  if (opts.email !== undefined) payload.id_token_email = opts.email;
  if (opts.unified !== undefined) payload.unified = opts.unified;
  if (opts.extraPadding !== undefined) payload.extra_padding = opts.extraPadding;
  return JSON.stringify(payload);
}

function writeToken(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeFileSync(path, content, { mode: 0o600 });
}

function createFifoIfSupported(fifoPath: string): boolean {
  if (process.platform === 'win32') return false;
  mkdirSync(dirname(fifoPath), { recursive: true, mode: 0o700 });
  const res = spawnSync('mkfifo', [fifoPath], { stdio: 'ignore' });
  return res.status === 0;
}

async function runNodeFaultScript<T>(rootDir: string, scriptBody: string): Promise<T> {
  const scriptPath = join(rootDir, `fault-probe-${Math.random().toString(16).slice(2)}.mts`);
  writeFileSync(scriptPath, scriptBody, 'utf8');
  const child = spawnNodeTsScript(scriptPath, [], {
    cwd: REPO_ROOT,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  child.stdout!.on('data', chunk => { stdout += chunk; });
  child.stderr!.on('data', chunk => { stderr += chunk; });
  const timer = setTimeout(() => child.kill('SIGKILL'), 15_000);
  try {
    const code = await new Promise<number | null>((resolve, reject) => {
      child.once('error', reject);
      child.once('close', resolve);
    });
    expect(code, stderr).toBe(0);
    return JSON.parse(stdout) as T;
  } finally {
    clearTimeout(timer);
  }
}

describe('antigravity-accounts security & reconcile hardening', () => {
  let root: string;
  let botmuxDir: string;
  let homeDir: string;
  let cliDir: string;
  let liveTokenPath: string;
  let vaultDir: string;
  let statePath: string;
  let nowMs: number;
  let storeOpts: AntigravityAccountStoreOptions;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'botmux-agy-hardening-'));
    botmuxDir = join(root, '.botmux');
    homeDir = join(root, 'home');
    cliDir = join(homeDir, '.gemini', 'antigravity-cli');
    liveTokenPath = join(cliDir, 'antigravity-oauth-token');
    vaultDir = join(botmuxDir, 'antigravity-accounts');
    statePath = join(vaultDir, 'state.json');
    nowMs = Date.parse('2026-12-20T12:00:00Z');
    storeOpts = {
      botmuxConfigDir: botmuxDir,
      homeDir,
      now: () => nowMs,
      platform: 'linux',
      env: {},
    };
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  describe('no-follow safe reads & dangling/symlink/FIFO/size guards', () => {
    it('fails closed when state.json is a dangling symlink instead of treating the host as unmanaged', () => {
      mkdirSync(vaultDir, { recursive: true, mode: 0o700 });
      symlinkSync(join(root, 'does-not-exist-state.json'), statePath);

      const rec = reconcileActiveAntigravityToken(storeOpts);
      expect(rec.managed).toBe(true);
      expect(rec.error).toMatch(/symlink|软链接/i);

      const rot = rotateAntigravityAccountOnQuotaLimit({ failedAccountId: 'acc1' }, storeOpts);
      expect(rot.outcome).toBe('write_failed');
      if (rot.outcome === 'write_failed') {
        expect(rot.error).toMatch(/symlink|软链接/i);
      }

      const inspected = inspectAntigravityAccounts(storeOpts);
      expect(inspected.stateError).toMatch(/symlink|软链接/i);
      expect(inspected.autoRotate).toBe(false);
    });

    it('refuses to follow a live symlink at state.json across inspect, save, reconcile, and rotate', () => {
      const externalState = join(root, 'external-state.json');
      writeFileSync(externalState, JSON.stringify({
        version: 1,
        autoRotate: true,
        activeId: null,
        accounts: [],
      }), { mode: 0o600 });
      mkdirSync(vaultDir, { recursive: true, mode: 0o700 });
      symlinkSync(externalState, statePath);
      writeToken(liveTokenPath, makeTokenJson({ email: 'a@example.com' }));

      expect(inspectAntigravityAccounts(storeOpts).stateError).toMatch(/symlink|软链接/i);
      expect(() => saveAntigravityAccount('acc1', storeOpts)).toThrow(/symlink|软链接/i);

      const rec = reconcileActiveAntigravityToken(storeOpts);
      expect(rec.managed).toBe(true);
      expect(rec.error).toMatch(/symlink|软链接/i);

      const rot = rotateAntigravityAccountOnQuotaLimit({ failedAccountId: 'acc1' }, storeOpts);
      expect(rot.outcome).toBe('write_failed');
    });

    it('rejects FIFO special files at state.json, live token, and source token without blocking', () => {
      const stateFifo = statePath;
      if (!createFifoIfSupported(stateFifo)) return;

      const rec = reconcileActiveAntigravityToken(storeOpts);
      expect(rec.managed).toBe(true);
      expect(rec.error).toMatch(/not_regular_file|普通文件/i);

      const rot = rotateAntigravityAccountOnQuotaLimit({ failedAccountId: 'acc1' }, storeOpts);
      expect(rot.outcome).toBe('write_failed');

      const inspected = inspectAntigravityAccounts(storeOpts);
      expect(inspected.stateError).toMatch(/not_regular_file|普通文件/i);

      // Remove state FIFO and test FIFO at source token and live token.
      rmSync(stateFifo);
      const sourceFifo = join(root, 'source.fifo');
      expect(createFifoIfSupported(sourceFifo)).toBe(true);
      expect(() => saveAntigravityAccount('acc1', { ...storeOpts, sourceTokenPath: sourceFifo }))
        .toThrow(/not_regular_file/);

      // Save a valid account first, then swap live token to a FIFO and ensure reconcile fails closed without hanging.
      writeToken(liveTokenPath, makeTokenJson({ email: 'a@example.com' }));
      saveAntigravityAccount('acc1', storeOpts);
      rmSync(liveTokenPath);
      expect(createFifoIfSupported(liveTokenPath)).toBe(true);
      const recLiveFifo = reconcileActiveAntigravityToken(storeOpts);
      expect(recLiveFifo.managed).toBe(true);
      expect(recLiveFifo.error).toMatch(/not a regular file/);
    });

    it('enforces the 1 MiB cap on state.json, source tokens, and vault tokens', () => {
      const oversizePadding = 'x'.repeat(1024 * 1024 + 64);
      const bigSource = join(root, 'big-token.json');
      writeToken(bigSource, makeTokenJson({ email: 'big@example.com', extraPadding: oversizePadding }));
      expect(() => saveAntigravityAccount('big', { ...storeOpts, sourceTokenPath: bigSource }))
        .toThrow(/too_large/);

      // Oversized vault token marks account invalid and fails reconcile cleanly when live cannot repair it.
      writeToken(liveTokenPath, makeTokenJson({ email: 'a@example.com' }));
      saveAntigravityAccount('acc1', storeOpts);
      rmSync(liveTokenPath);
      writeFileSync(
        join(vaultDir, 'tokens', 'acc1.json'),
        makeTokenJson({ email: 'a@example.com', extraPadding: oversizePadding }),
        { mode: 0o600 },
      );
      expect(inspectAntigravityAccounts(storeOpts).accounts[0]?.hasValidToken).toBe(false);
      const recVaultBig = reconcileActiveAntigravityToken(storeOpts);
      expect(recVaultBig.managed).toBe(true);
      expect(recVaultBig.error).toBe('active_token_too_large');

      // Oversized state.json fails closed across inspect, reconcile, and rotate.
      writeFileSync(statePath, JSON.stringify({ version: 1, autoRotate: true, activeId: null, accounts: [], pad: oversizePadding }));
      expect(inspectAntigravityAccounts(storeOpts).stateError).toMatch(/too_large|超出上限/);
      const recStateBig = reconcileActiveAntigravityToken(storeOpts);
      expect(recStateBig.managed).toBe(true);
      expect(recStateBig.error).toMatch(/too_large|超出上限/);
      const rotStateBig = rotateAntigravityAccountOnQuotaLimit({ failedAccountId: 'acc1' }, storeOpts);
      expect(rotStateBig.outcome).toBe('write_failed');
    });
  });

  describe('private directory hardening & preRename symlink race protection', () => {
    it('rejects symlinked vaultDir, tokensDir, and recoveryDir without mutating external dir permissions', () => {
      if (process.platform === 'win32') return;
      writeToken(liveTokenPath, makeTokenJson({ email: 'a@example.com' }));

      // 1. vaultDir is a symlink -> refuse and keep target mode 0o755 intact.
      const externalVault = join(root, 'ext-vault');
      mkdirSync(externalVault, { recursive: true, mode: 0o755 });
      chmodSync(externalVault, 0o755);
      mkdirSync(botmuxDir, { recursive: true, mode: 0o700 });
      symlinkSync(externalVault, vaultDir);

      expect(() => saveAntigravityAccount('acc1', storeOpts)).toThrow(/symlink/);
      expect(statSync(externalVault).mode & 0o777).toBe(0o755);
      rmSync(vaultDir);

      // 2. tokensDir is a symlink -> refuse and keep target mode 0o755 intact.
      const externalTokens = join(root, 'ext-tokens');
      mkdirSync(externalTokens, { recursive: true, mode: 0o755 });
      chmodSync(externalTokens, 0o755);
      mkdirSync(vaultDir, { recursive: true, mode: 0o700 });
      symlinkSync(externalTokens, join(vaultDir, 'tokens'));

      expect(() => saveAntigravityAccount('acc1', storeOpts)).toThrow(/symlink/);
      expect(statSync(externalTokens).mode & 0o777).toBe(0o755);
      rmSync(join(vaultDir, 'tokens'));

      // 3. recoveryDir is a symlink -> independent-source save refuses and leaves target mode 0o755 intact.
      const externalRecovery = join(root, 'ext-recovery');
      mkdirSync(externalRecovery, { recursive: true, mode: 0o755 });
      chmodSync(externalRecovery, 0o755);
      symlinkSync(externalRecovery, join(vaultDir, 'recovery'));
      const sourcePath = join(root, 'source-b.json');
      writeToken(sourcePath, makeTokenJson({ email: 'b@example.com' }));

      expect(() => saveAntigravityAccount('acc2', { ...storeOpts, sourceTokenPath: sourcePath })).toThrow(/symlink/);
      expect(statSync(externalRecovery).mode & 0o777).toBe(0o755);
    });

    it('tightens loose vault directories to 0o700 and skips chmodSync when live parent dir is a symlink', () => {
      if (process.platform === 'win32') return;
      mkdirSync(join(vaultDir, 'tokens'), { recursive: true, mode: 0o755 });
      chmodSync(vaultDir, 0o755);
      chmodSync(join(vaultDir, 'tokens'), 0o755);

      const externalCliTarget = join(root, 'dotfiles-agy-cli');
      mkdirSync(externalCliTarget, { recursive: true, mode: 0o755 });
      chmodSync(externalCliTarget, 0o755);
      mkdirSync(dirname(cliDir), { recursive: true, mode: 0o700 });
      symlinkSync(externalCliTarget, cliDir);

      writeToken(join(externalCliTarget, 'antigravity-oauth-token'), makeTokenJson({ email: 'a@example.com' }));
      saveAntigravityAccount('acc1', storeOpts);
      const bSrc = join(root, 'b.json');
      writeToken(bSrc, makeTokenJson({ email: 'b@example.com' }));
      saveAntigravityAccount('acc2', { ...storeOpts, sourceTokenPath: bSrc });

      // Vault-owned directories were tightened to 0o700.
      expect(statSync(vaultDir).mode & 0o777).toBe(0o700);
      expect(statSync(join(vaultDir, 'tokens')).mode & 0o777).toBe(0o700);

      // Switching writes into the symlinked live dir WITHOUT chmodding the external target!
      useAntigravityAccount('acc2', storeOpts);
      expect(JSON.parse(readFileSync(liveTokenPath, 'utf8')).id_token_email).toBe('b@example.com');
      expect(statSync(externalCliTarget).mode & 0o777).toBe(0o755);
    });

    it('fails closed if chmodSync leaves a vault directory with group/other permission bits', async () => {
      if (process.platform === 'win32') return;
      const result = await runNodeFaultScript<{ thrown: string; stateExists: boolean }>(root, `
        import fs from 'node:fs';
        import { syncBuiltinESMExports } from 'node:module';
        import { dirname, join } from 'node:path';

        const rootDir = ${JSON.stringify(root)};
        const botmuxConfigDir = join(rootDir, 'perm-fail-botmux');
        const homeDir = join(rootDir, 'perm-fail-home');
        const liveTokenPath = join(homeDir, '.gemini', 'antigravity-cli', 'antigravity-oauth-token');
        const targetVaultDir = join(botmuxConfigDir, 'antigravity-accounts');

        fs.mkdirSync(targetVaultDir, { recursive: true, mode: 0o755 });
        fs.chmodSync(targetVaultDir, 0o755);
        fs.mkdirSync(dirname(liveTokenPath), { recursive: true, mode: 0o700 });
        fs.writeFileSync(liveTokenPath, JSON.stringify({
          id_token_email: 'a@example.com',
          token: { access_token: 'a', refresh_token: 'r', expiry: '2026-12-20T14:00:00Z' },
        }), { mode: 0o600 });

        const originalChmod = fs.chmodSync;
        fs.chmodSync = function patched(path: fs.PathLike, mode: fs.Mode): void {
          if (String(path) === targetVaultDir) return; // Simulate ineffective chmod leaving 0o755
          return originalChmod(path, mode);
        };
        syncBuiltinESMExports();

        const svc = await import(${JSON.stringify(SERVICE_IMPORT_URL)});
        let thrown = '';
        try {
          svc.saveAntigravityAccount('acc1', { botmuxConfigDir, homeDir, platform: 'linux', env: {} });
        } catch (err) {
          thrown = err instanceof Error ? err.message : String(err);
        }
        console.log(JSON.stringify({
          thrown,
          stateExists: fs.existsSync(join(targetVaultDir, 'state.json')),
        }));
      `);

      expect(result.thrown).toMatch(/insecure mode|0o755/i);
      expect(result.stateExists).toBe(false);
    });

    it('aborts in preRename when liveTokenPath is swapped to a symlink after the pre-check', async () => {
      const result = await runNodeFaultScript<{
        thrown: string;
        swapped: boolean;
        liveIsSymlink: boolean;
        decoyEmail: string;
        activeId: string | null;
      }>(root, `
        import fs from 'node:fs';
        import { syncBuiltinESMExports } from 'node:module';
        import { dirname, join } from 'node:path';

        const rootDir = ${JSON.stringify(root)};
        const botmuxConfigDir = join(rootDir, 'prerename-botmux');
        const homeDir = join(rootDir, 'prerename-home');
        const liveTokenPath = join(homeDir, '.gemini', 'antigravity-cli', 'antigravity-oauth-token');
        const decoyPath = join(rootDir, 'prerename-decoy.json');
        const bSource = join(rootDir, 'prerename-b.json');

        const mk = (email: string) => JSON.stringify({
          id_token_email: email,
          token: { access_token: 'a-' + email, refresh_token: 'r-' + email, expiry: '2026-12-20T14:00:00Z' },
        });
        fs.mkdirSync(dirname(liveTokenPath), { recursive: true, mode: 0o700 });
        fs.writeFileSync(liveTokenPath, mk('a@example.com'), { mode: 0o600 });
        fs.writeFileSync(decoyPath, mk('decoy@example.com'), { mode: 0o600 });
        fs.writeFileSync(bSource, mk('b@example.com'), { mode: 0o600 });

        let armed = false;
        let swapped = false;
        const originalFsync = fs.fsyncSync;
        fs.fsyncSync = function patched(fd: number): void {
          originalFsync(fd);
          // Inject the symlink swap right after temp-file fsync and BEFORE preRename/renameSync.
          if (armed && !swapped && fs.fstatSync(fd).isFile()) {
            swapped = true;
            fs.rmSync(liveTokenPath, { force: true });
            fs.symlinkSync(decoyPath, liveTokenPath);
          }
        };
        syncBuiltinESMExports();

        const svc = await import(${JSON.stringify(SERVICE_IMPORT_URL)});
        const opts = { botmuxConfigDir, homeDir, liveTokenPath, platform: 'linux' as const, env: {} };
        svc.saveAntigravityAccount('acc1', opts);
        svc.saveAntigravityAccount('acc2', { ...opts, sourceTokenPath: bSource });

        armed = true;
        let thrown = '';
        try {
          svc.useAntigravityAccount('acc2', opts);
        } catch (err) {
          thrown = err instanceof Error ? err.message : String(err);
        } finally {
          armed = false;
        }

        console.log(JSON.stringify({
          thrown,
          swapped,
          liveIsSymlink: fs.lstatSync(liveTokenPath).isSymbolicLink(),
          decoyEmail: JSON.parse(fs.readFileSync(decoyPath, 'utf8')).id_token_email,
          activeId: svc.inspectAntigravityAccounts(opts).activeId,
        }));
      `);

      expect(result.swapped).toBe(true);
      expect(result.thrown).toMatch(/symlink/);
      expect(result.liveIsSymlink).toBe(true);
      expect(result.decoyEmail).toBe('decoy@example.com');
      expect(result.activeId).toBe('acc1');
    });
  });

  describe('saveAntigravityAccount pre-sync before uniqueness & --force checks', () => {
    it('syncs a newly discovered live email before cross-alias duplicate check and persists metadata on rejection', () => {
      writeToken(liveTokenPath, makeTokenJson({
        accessToken: 'OLD_ACCESS',
        refreshToken: 'SHARED_REFRESH',
        expiry: '2026-12-20T13:00:00Z',
      }));
      saveAntigravityAccount('noemail', storeOpts);
      expect(inspectAntigravityAccounts(storeOpts).accounts[0]?.email).toBeUndefined();

      // Running agy refreshes live token and populates id_token_email for noemail.
      writeToken(liveTokenPath, makeTokenJson({
        email: 'alice@example.com',
        accessToken: 'REFRESHED_ACCESS',
        refreshToken: 'SHARED_REFRESH',
        expiry: '2026-12-20T15:00:00Z',
      }));

      // Importing alice@example.com under a SECOND alias without activating must STILL be rejected!
      const aliceSource = join(root, 'alice-isolated.json');
      writeToken(aliceSource, makeTokenJson({
        email: 'alice@example.com',
        accessToken: 'ISOLATED_ACCESS',
        refreshToken: 'ISOLATED_REFRESH',
        expiry: '2026-12-20T16:00:00Z',
      }));
      expect(() => saveAntigravityAccount('acc2', { ...storeOpts, sourceTokenPath: aliceSource }))
        .toThrow(/已托管在账号 "noemail"/);
      expect(existsSync(join(vaultDir, 'recovery', 'acc2.json'))).toBe(false);
      expect(existsSync(aliceSource)).toBe(true);

      // No duplicate alias was created, and state.json durably persisted noemail's synced email.
      const persistedState = JSON.parse(readFileSync(statePath, 'utf8'));
      expect(persistedState.accounts.map((a: { id: string }) => a.id)).toEqual(['noemail']);
      expect(persistedState.accounts[0]?.email).toBe('alice@example.com');
    });

    it('syncs a newly discovered live email before same-alias --force check and persists metadata on rejection', () => {
      writeToken(liveTokenPath, makeTokenJson({
        accessToken: 'OLD_ACCESS',
        refreshToken: 'SHARED_REFRESH',
        expiry: '2026-12-20T13:00:00Z',
      }));
      saveAntigravityAccount('noemail', storeOpts);

      // Running agy refreshes live token and reveals noemail actually belongs to alice@example.com.
      writeToken(liveTokenPath, makeTokenJson({
        email: 'alice@example.com',
        accessToken: 'REFRESHED_ACCESS',
        refreshToken: 'SHARED_REFRESH',
        expiry: '2026-12-20T15:00:00Z',
      }));

      // Attempting to overwrite alias "noemail" with bob@example.com WITHOUT --force must fail.
      const bobSource = join(root, 'bob-isolated.json');
      writeToken(bobSource, makeTokenJson({ email: 'bob@example.com' }));
      expect(() => saveAntigravityAccount('noemail', { ...storeOpts, sourceTokenPath: bobSource }))
        .toThrow(/--force/);
      expect(existsSync(join(vaultDir, 'recovery', 'noemail.json'))).toBe(false);

      // Attempting to overwrite alias "noemail" with an email-less token WITHOUT --force must also fail.
      const anonSource = join(root, 'anon-isolated.json');
      writeToken(anonSource, makeTokenJson({ accessToken: 'ANON_A', refreshToken: 'ANON_R' }));
      expect(() => saveAntigravityAccount('noemail', { ...storeOpts, sourceTokenPath: anonSource }))
        .toThrow(/--force/);
      expect(existsSync(join(vaultDir, 'recovery', 'noemail.json'))).toBe(false);

      // Synced email metadata was persisted to state.json and vault token remains alice@example.com.
      const persistedState = JSON.parse(readFileSync(statePath, 'utf8'));
      expect(persistedState.accounts[0]?.email).toBe('alice@example.com');
      expect(JSON.parse(readFileSync(join(vaultDir, 'tokens', 'noemail.json'), 'utf8')).id_token_email)
        .toBe('alice@example.com');
    });
  });

  describe('recovery cleanup', () => {
    it('only removes an orphan recovery file for the exact alias spelling', () => {
      const recovery = join(vaultDir, 'recovery', 'Foo.json');
      writeToken(recovery, makeTokenJson({ email: 'a@example.com' }));
      expect(() => removeAntigravityAccount('foo', storeOpts)).toThrow(/尚未托管/);
      expect(existsSync(recovery)).toBe(true);
      expect(removeAntigravityAccount('Foo', storeOpts)).toEqual({ removedId: 'Foo', newActiveId: null, wasActive: false });
      expect(existsSync(recovery)).toBe(false);
    });

    it('keeps the only copy when a rejected import uses the recovery file itself', () => {
      writeToken(liveTokenPath, makeTokenJson({ email: 'a@example.com' }));
      saveAntigravityAccount('acc1', storeOpts);
      const recovery = join(vaultDir, 'recovery', 'acc2.json');
      writeToken(recovery, makeTokenJson({ email: 'a@example.com' }));
      expect(() => saveAntigravityAccount('acc2', { ...storeOpts, sourceTokenPath: recovery })).toThrow(/已托管/);
      expect(existsSync(recovery)).toBe(true);
    });

    it('removes recovery with or without an account, keeping missing-account errors after cleanup', () => {
      const recovery = join(vaultDir, 'recovery', 'acc1.json');
      writeToken(recovery, makeTokenJson({ email: 'a@example.com' }));
      expect(removeAntigravityAccount('acc1', storeOpts)).toEqual({ removedId: 'acc1', newActiveId: null, wasActive: false });
      expect(existsSync(recovery)).toBe(false);
      expect(existsSync(statePath)).toBe(false);
      expect(() => removeAntigravityAccount('acc1', storeOpts)).toThrow(/尚未托管/);

      writeToken(liveTokenPath, makeTokenJson({ email: 'a@example.com' }));
      saveAntigravityAccount('acc1', storeOpts);
      const orphan = join(vaultDir, 'recovery', 'other.json');
      writeToken(orphan, makeTokenJson({ email: 'b@example.com' }));
      expect(removeAntigravityAccount('other', storeOpts)).toEqual({ removedId: 'other', newActiveId: 'acc1', wasActive: false });
      expect(existsSync(orphan)).toBe(false);
      expect(() => removeAntigravityAccount('other', storeOpts)).toThrow(/账号不存在/);

      writeToken(recovery, makeTokenJson({ email: 'b@example.com' }));
      removeAntigravityAccount('acc1', storeOpts);
      expect(existsSync(recovery)).toBe(false);
      expect(existsSync(join(vaultDir, 'tokens', 'acc1.json'))).toBe(false);
    });

    it('never deletes external files through a symlinked recovery directory or leaf', () => {
      if (process.platform === 'win32') return;
      const external = join(root, 'external');
      const target = join(external, 'acc1.json');
      writeToken(target, makeTokenJson({ email: 'external@example.com' }));
      const recovery = join(vaultDir, 'recovery');
      mkdirSync(vaultDir, { recursive: true, mode: 0o700 });
      symlinkSync(external, recovery);
      writeToken(liveTokenPath, makeTokenJson({ email: 'a@example.com' }));
      saveAntigravityAccount('acc1', storeOpts);
      expect(existsSync(target)).toBe(true);
      expect(() => removeAntigravityAccount('acc1', storeOpts)).toThrow(/凭据快照删除失败/);
      expect(existsSync(target)).toBe(true);
      expect(JSON.parse(readFileSync(statePath, 'utf8')).accounts).toEqual([]);
      rmSync(recovery);
      mkdirSync(recovery, { mode: 0o700 });
      symlinkSync(target, join(recovery, 'acc1.json'));
      removeAntigravityAccount('acc1', storeOpts);
      expect(existsSync(target)).toBe(true);
      expect(lstatSync(join(recovery, 'acc1.json'), { throwIfNoEntry: false })).toBeUndefined();
    });

    it('keeps the recovery copy when synced metadata persistence fails after rejection', async () => {
      const rec = await runNodeFaultScript<{ err: string; recoveryKept: boolean; sourceKept: boolean }>(root, `
        import fs from 'node:fs';
        import { syncBuiltinESMExports } from 'node:module';
        const statePath = ${JSON.stringify(statePath)};
        const recoveryPath = ${JSON.stringify(join(vaultDir, 'recovery', 'acc2.json'))};
        const sourcePath = ${JSON.stringify(join(root, 'acc2-source.json'))};
        const oldToken = ${JSON.stringify(makeTokenJson({ email: 'a@example.com', expiry: '2026-12-20T13:00:00Z' }))};
        const freshToken = ${JSON.stringify(makeTokenJson({ email: 'a@example.com', accessToken: 'FRESH_A', expiry: '2026-12-20T15:00:00Z' }))};
        const duplicateToken = ${JSON.stringify(makeTokenJson({ email: 'a@example.com', accessToken: 'ISOLATED_A', expiry: '2026-12-20T16:00:00Z' }))};
        fs.mkdirSync(${JSON.stringify(dirname(liveTokenPath))}, { recursive: true, mode: 0o700 });
        fs.writeFileSync(${JSON.stringify(liveTokenPath)}, oldToken, { mode: 0o600 });
        const svc = await import(${JSON.stringify(SERVICE_IMPORT_URL)});
        const opts = { ...${JSON.stringify(storeOpts)}, now: () => ${nowMs} };
        svc.saveAntigravityAccount('acc1', opts);
        // A later live refresh is synced back before the duplicate check.
        fs.writeFileSync(${JSON.stringify(liveTokenPath)}, freshToken, { mode: 0o600 });
        fs.writeFileSync(sourcePath, duplicateToken, { mode: 0o600 });

        const originalRename = fs.renameSync;
        const realStatePath = fs.realpathSync(statePath);
        fs.renameSync = function (from, to) {
          if (String(to) === realStatePath) {
            throw Object.assign(new Error('injected state rename EIO'), { code: 'EIO' });
          }
          return originalRename(from, to);
        };
        syncBuiltinESMExports();

        let err = '';
        try {
          svc.saveAntigravityAccount('acc2', { ...opts, sourceTokenPath: sourcePath });
        } catch (e) {
          err = e instanceof Error ? e.message : String(e);
        }
        console.log(JSON.stringify({
          err,
          recoveryKept: fs.existsSync(recoveryPath),
          sourceKept: fs.existsSync(sourcePath),
        }));
      `);
      expect(rec.err).toMatch(/已托管/);
      expect(rec.sourceKept).toBe(true);
      // Metadata write failed: the pre-written recovery copy must survive.
      expect(rec.recoveryKept).toBe(true);
    });
  });

  describe('reconcileActiveAntigravityToken convergence, rollback & unified self-heal', () => {
    it.each([
      ['active_account_identity_conflict', 'acc1', makeTokenJson({ email: 'wrong@example.com' })],
      ['active_token_expired', 'acc1', makeTokenJson({ email: 'b@example.com', refreshToken: '', expiry: '2020-01-01T00:00:00Z' })],
      ['active_token_missing', null, null],
    ] as const)('reports the persisted identity after a candidate changes during selection (%s)', async (error, activeId, replacement) => {
      writeToken(liveTokenPath, makeTokenJson({ email: 'a@example.com' }));
      saveAntigravityAccount('acc1', storeOpts);
      const source = join(root, 'b.json');
      writeToken(source, makeTokenJson({ email: 'b@example.com' }));
      saveAntigravityAccount('acc2', { ...storeOpts, sourceTokenPath: source });
      const before = JSON.parse(readFileSync(statePath, 'utf8'));
      before.activeId = activeId;
      before.accounts[0].cooldownUntilMs = nowMs + 60_000;
      before.accounts[1].cooldownUntilMs = nowMs - 1;
      writeFileSync(statePath, JSON.stringify(before));

      // 候选通过健康检查后、最终读取前，模拟外部进程替换或移除凭据。
      const rec = await runNodeFaultScript<{ activeId?: string; email?: string; error?: string }>(root, `
        import fs from 'node:fs';
        import { syncBuiltinESMExports } from 'node:module';
        const path = ${JSON.stringify(join(vaultDir, 'tokens', 'acc2.json'))};
        const replacement = ${JSON.stringify(replacement)};
        const open = fs.openSync;
        let reads = 0;
        fs.openSync = function (file, ...args) {
          if (file === path && ++reads === 2) {
            if (replacement === null) fs.unlinkSync(path);
            else fs.writeFileSync(path, replacement);
          }
          return open(file, ...args);
        };
        syncBuiltinESMExports();
        const svc = await import(${JSON.stringify(SERVICE_IMPORT_URL)});
        const opts = { ...${JSON.stringify(storeOpts)}, now: () => ${nowMs} };
        console.log(JSON.stringify(svc.reconcileActiveAntigravityToken(opts)));
      `);
      const after = JSON.parse(readFileSync(statePath, 'utf8'));
      expect(after.activeId).toBe(activeId);
      expect(after.accounts[1].lastUsedAt).toBeUndefined();
      expect(after.accounts[1].cooldownUntilMs).toBeUndefined();
      expect(rec.error).toBe(error);
      expect(rec.activeId).toBe(after.activeId ?? undefined);
      expect(rec.email).toBe(after.accounts.find((a: { id: string }) => a.id === after.activeId)?.email);
    });

    it('converges corrupt state.json and writeStateLocked failures into { managed: true, error } instead of throwing', async () => {
      writeToken(liveTokenPath, makeTokenJson({ email: 'a@example.com' }));
      saveAntigravityAccount('acc1', storeOpts);
      writeFileSync(statePath, '{corrupted-json');

      const corruptRes = reconcileActiveAntigravityToken(storeOpts);
      expect(corruptRes).toMatchObject({ managed: true });
      expect(corruptRes.error).toMatch(/损坏|无法解析/);

      // Also verify writeStateLocked failure during reconcile converges cleanly.
      const writeFailRes = await runNodeFaultScript<{
        managed: boolean;
        error?: string;
        injected: boolean;
      }>(root, `
        import fs from 'node:fs';
        import { syncBuiltinESMExports } from 'node:module';
        import { dirname, join } from 'node:path';

        const rootDir = ${JSON.stringify(root)};
        const botmuxConfigDir = join(rootDir, 'rec-writefail-botmux');
        const homeDir = join(rootDir, 'rec-writefail-home');
        const liveTokenPath = join(homeDir, '.gemini', 'antigravity-cli', 'antigravity-oauth-token');
        const nowMs = Date.parse('2026-12-20T12:00:00Z');
        const mk = (email: string, access: string, expiry: string) => JSON.stringify({
          id_token_email: email,
          token: { access_token: access, refresh_token: 'r-' + email, expiry },
        });
        fs.mkdirSync(dirname(liveTokenPath), { recursive: true, mode: 0o700 });
        fs.writeFileSync(liveTokenPath, mk('a@example.com', 'OLD', '2026-12-20T13:00:00Z'), { mode: 0o600 });

        let failTarget: string | undefined;
        let injected = false;
        const originalRename = fs.renameSync;
        fs.renameSync = function patched(from: fs.PathLike, to: fs.PathLike): void {
          if (failTarget && String(to) === failTarget) {
            failTarget = undefined;
            injected = true;
            throw Object.assign(new Error('injected reconcile state rename EIO'), { code: 'EIO' });
          }
          return originalRename(from, to);
        };
        syncBuiltinESMExports();

        const svc = await import(${JSON.stringify(SERVICE_IMPORT_URL)});
        const opts = { botmuxConfigDir, homeDir, liveTokenPath, now: () => nowMs, platform: 'linux' as const, env: {} };
        svc.saveAntigravityAccount('acc1', opts);
        // Trigger a metadata-only state write (fresher live token matching activeId).
        fs.writeFileSync(liveTokenPath, mk('a@example.com', 'FRESH', '2026-12-20T15:00:00Z'), { mode: 0o600 });
        const stPath = join(botmuxConfigDir, 'antigravity-accounts', 'state.json');
        failTarget = join(fs.realpathSync(dirname(stPath)), 'state.json');

        const res = svc.reconcileActiveAntigravityToken(opts);
        console.log(JSON.stringify({ managed: res.managed, error: res.error, injected }));
      `);

      expect(writeFailRes.injected).toBe(true);
      expect(writeFailRes.managed).toBe(true);
      expect(writeFailRes.error).toContain('injected reconcile state rename EIO');
    });

    it('persists syncedBackId metadata even when reconcile stops on active_account_identity_conflict', () => {
      writeToken(liveTokenPath, makeTokenJson({ email: 'a@example.com' }));
      saveAntigravityAccount('acc1', storeOpts);

      const acc2Source = join(root, 'acc2-noemail.json');
      writeToken(acc2Source, makeTokenJson({
        accessToken: 'ACC2_OLD',
        refreshToken: 'ACC2_SHARED_REFRESH',
        expiry: '2026-12-20T13:00:00Z',
      }));
      saveAntigravityAccount('acc2', { ...storeOpts, sourceTokenPath: acc2Source });
      setAntigravityAutoRotate(false, storeOpts);

      // Corrupt acc1 vault identity so active acc1 hits active_account_identity_conflict.
      writeToken(join(vaultDir, 'tokens', 'acc1.json'), makeTokenJson({ email: 'conflict@example.com' }));
      // Meanwhile live holds a fresher refresh for acc2 that discovers acc2's email.
      writeToken(liveTokenPath, makeTokenJson({
        email: 'acc2@example.com',
        accessToken: 'ACC2_FRESH',
        refreshToken: 'ACC2_SHARED_REFRESH',
        expiry: '2026-12-20T15:00:00Z',
      }));

      const rec = reconcileActiveAntigravityToken(storeOpts);
      expect(rec).toMatchObject({
        managed: true,
        activeId: 'acc1',
        syncedBackId: 'acc2',
        error: 'active_account_identity_conflict',
      });

      const persistedState = JSON.parse(readFileSync(statePath, 'utf8'));
      expect(persistedState.accounts.find((a: { id: string }) => a.id === 'acc2')?.email).toBe('acc2@example.com');
    });

    it('rolls back state.activeId, reports the real persisted activeId, and persists dirty metadata when writeLiveThenStateLocked fails', () => {
      writeToken(liveTokenPath, makeTokenJson({ email: 'a@example.com' }));
      saveAntigravityAccount('acc1', storeOpts);
      const bSrc = join(root, 'b.json');
      writeToken(bSrc, makeTokenJson({ email: 'b@example.com' }));
      saveAntigravityAccount('acc2', { ...storeOpts, sourceTokenPath: bSrc });
      const cSrc = join(root, 'c.json');
      writeToken(cSrc, makeTokenJson({ email: 'c@example.com' }));
      saveAntigravityAccount('acc3', { ...storeOpts, sourceTokenPath: cSrc });

      // Put acc1 into active cooldown (until +2h) and acc3 into a cooldown that is already expired at nowMs.
      const state = JSON.parse(readFileSync(statePath, 'utf8'));
      state.activeId = 'acc1';
      state.accounts.find((a: { id: string }) => a.id === 'acc1').cooldownUntilMs = nowMs + 7_200_000;
      state.accounts.find((a: { id: string }) => a.id === 'acc3').cooldownUntilMs = nowMs - 1_000;
      state.accounts.find((a: { id: string }) => a.id === 'acc3').cooldownReason = 'expired_limit';
      writeFileSync(statePath, JSON.stringify(state, null, 2) + '\n', { mode: 0o600 });

      // Replace liveTokenPath with a symlink so advancing acc1 -> acc2 fails in writeLiveThenStateLocked.
      const decoy = join(root, 'live-decoy.json');
      writeToken(decoy, makeTokenJson({ email: 'a@example.com' }));
      rmSync(liveTokenPath);
      symlinkSync(decoy, liveTokenPath);

      const rec = reconcileActiveAntigravityToken(storeOpts);
      expect(rec.managed).toBe(true);
      expect(rec.activeId).toBe('acc1');
      expect(rec.email).toBe('a@example.com');
      expect(rec.error).toMatch(/symlink/);

      // Disk state kept activeId='acc1', did not stamp acc2.lastUsedAt, AND persisted acc3's cleared cooldown.
      const afterState = JSON.parse(readFileSync(statePath, 'utf8'));
      expect(afterState.activeId).toBe('acc1');
      expect(afterState.accounts.find((a: { id: string }) => a.id === 'acc2')?.lastUsedAt).toBeUndefined();
      expect(afterState.accounts.find((a: { id: string }) => a.id === 'acc3')?.cooldownUntilMs).toBeUndefined();
    });

    it('records unified flag in parseAntigravityTokenRaw, requires unified:true on unified slot, and self-heals missing selector flag', () => {
      const parsedTrue = parseAntigravityTokenRaw(makeTokenJson({ email: 'u@example.com', unified: true }));
      expect(parsedTrue.ok && parsedTrue.token.unified).toBe(true);
      const parsedFalse = parseAntigravityTokenRaw(makeTokenJson({ email: 'u@example.com', unified: false }));
      expect(parsedFalse.ok && parsedFalse.token.unified).toBe(false);
      const parsedAbsent = parseAntigravityTokenRaw(makeTokenJson({ email: 'u@example.com' }));
      expect(parsedAbsent.ok && parsedAbsent.token.unified).toBeUndefined();

      const unifiedTokenPath = join(cliDir, 'antigravity-oauth-token-unified');
      const unifiedFlagPath = join(cliDir, 'antigravity-oauth-token-unified-session');
      mkdirSync(cliDir, { recursive: true, mode: 0o700 });

      // 1. Unified token exists WITHOUT `unified: true` discriminator -> must NOT count as matching,
      //    and reconcileActiveAntigravityToken must restore/stamp `unified: true` + selector flag.
      writeToken(unifiedTokenPath, makeTokenJson({ email: 'alice@example.com' }));
      writeFileSync(unifiedFlagPath, '', { mode: 0o600 });
      saveAntigravityAccount('alice', storeOpts);

      expect(inspectAntigravityAccounts(storeOpts).liveTokenMatchesActive).toBe(false);

      const recStamp = reconcileActiveAntigravityToken(storeOpts);
      expect(recStamp.managed).toBe(true);
      expect(recStamp.restored).toBe(true);
      expect(JSON.parse(readFileSync(unifiedTokenPath, 'utf8')).unified).toBe(true);
      expect(inspectAntigravityAccounts(storeOpts).liveTokenMatchesActive).toBe(true);

      // 2. Live matches active with `unified: true`, but selector flag was deleted ->
      //    reconcile must STILL self-heal the missing selector flag without needing a token rewrite.
      rmSync(unifiedFlagPath);
      expect(existsSync(unifiedFlagPath)).toBe(false);
      const recHeal = reconcileActiveAntigravityToken(storeOpts);
      expect(recHeal.managed).toBe(true);
      expect(recHeal.restored).toBeUndefined();
      expect(existsSync(unifiedFlagPath)).toBe(true);
      expect(lstatSync(unifiedFlagPath).isFile()).toBe(true);

      // 3. rotateAntigravityAccountOnQuotaLimit already_rotated + liveMatches branch ALSO self-heals missing flag.
      const bobSrc = join(root, 'bob-unified.json');
      writeToken(bobSrc, makeTokenJson({ email: 'bob@example.com' }));
      saveAntigravityAccount('bob', { ...storeOpts, sourceTokenPath: bobSrc });
      const firstRot = rotateAntigravityAccountOnQuotaLimit({ failedAccountId: 'alice' }, storeOpts);
      expect(firstRot).toMatchObject({ outcome: 'rotated', fromId: 'alice', toId: 'bob' });

      // Remove selector flag while unified token already matches bob with unified: true.
      rmSync(unifiedFlagPath);
      expect(existsSync(unifiedFlagPath)).toBe(false);
      const secondRot = rotateAntigravityAccountOnQuotaLimit({ failedAccountId: 'alice' }, storeOpts);
      expect(secondRot).toMatchObject({ outcome: 'already_rotated', fromId: 'alice', toId: 'bob' });
      expect(existsSync(unifiedFlagPath)).toBe(true);

      // 4. Grace-window unknown-account already_rotated + liveMatches branch ALSO self-heals missing flag.
      rmSync(unifiedFlagPath);
      nowMs += 5_000;
      const graceRot = rotateAntigravityAccountOnQuotaLimit({}, storeOpts);
      expect(graceRot).toMatchObject({ outcome: 'already_rotated', toId: 'bob' });
      expect(existsSync(unifiedFlagPath)).toBe(true);
    });
  });

  describe('live write/read size symmetry after the unified-slot stamp', () => {
    const CAP = 1024 * 1024;
    const unifiedLivePath = (): string => join(cliDir, 'antigravity-oauth-token-unified');

    function writeSizedUnifiedSource(targetBytes: number): string {
      mkdirSync(cliDir, { recursive: true, mode: 0o700 });
      const obj = JSON.parse(makeTokenJson({ email: 'big@example.com' })) as Record<string, unknown>;
      const shell = JSON.stringify({ ...obj, padding: '' });
      const padding = 'x'.repeat(Math.max(0, targetBytes - Buffer.byteLength(shell)));
      const raw = JSON.stringify({ ...obj, padding });
      const sourcePath = join(root, `sized-${targetBytes}.json`);
      writeFileSync(sourcePath, raw, { mode: 0o600 });
      return sourcePath;
    }

    it('rejects a cap-sized token whose stamp would overflow before replacing live', () => {
      const sourcePath = writeSizedUnifiedSource(CAP);
      const livePath = unifiedLivePath();
      expect(() => saveAntigravityAccount('big', {
        ...storeOpts,
        liveTokenPath: livePath,
        sourceTokenPath: sourcePath,
        activate: true,
      })).toThrow(/maximum allowed size|超出上限/);
      // The pre-write rejection must not leave an oversized, unreadable live file.
      expect(existsSync(livePath)).toBe(false);
    });

    it('stamps and reads back a near-cap token with headroom', () => {
      const sourcePath = writeSizedUnifiedSource(CAP - 64);
      const livePath = unifiedLivePath();
      saveAntigravityAccount('big', {
        ...storeOpts,
        liveTokenPath: livePath,
        sourceTokenPath: sourcePath,
        activate: true,
      });
      expect(statSync(livePath).size).toBeLessThanOrEqual(CAP);
      const opts = { ...storeOpts, liveTokenPath: livePath };
      const inspection = inspectAntigravityAccounts(opts);
      expect(inspection.liveTokenPresent).toBe(true);
      expect(inspection.liveTokenMatchesActive).toBe(true);
      const rec = reconcileActiveAntigravityToken(opts);
      expect(rec.error).toBeUndefined();
      expect(rec.restored).toBeUndefined();
    });
  });

  describe('state write/read size symmetry and exact-byte rollback', () => {
    const CAP = 1024 * 1024;

    it('rejects an oversized pretty-printed state before replacing the compact readable file', () => {
      mkdirSync(vaultDir, { recursive: true, mode: 0o700 });
      // Compact JSON stays under the cap; the 2-space indent pretty write expands
      // past it (roughly 1.4x), which used to brick the file for the reader.
      const accounts = Array.from({ length: 6000 }, (_, i) => ({
        id: `a${i}`,
        email: `u${i}@example.com`,
        enabled: true,
        addedAt: '2026-12-20T12:00:00Z',
        lastUsedAt: '2026-12-20T12:00:00Z',
        authMethod: 'consumer',
      }));
      const compact = JSON.stringify({ version: 1, autoRotate: true, activeId: 'a0', accounts });
      expect(Buffer.byteLength(compact)).toBeLessThan(CAP);
      const statePath = join(vaultDir, 'state.json');
      writeFileSync(statePath, compact, { mode: 0o600 });

      expect(() => setAntigravityAutoRotate(false, storeOpts)).toThrow(/too_large|超出上限/);

      // The previous state stays byte-identical and still parses.
      expect(readFileSync(statePath, 'utf8')).toBe(compact);
      expect(statSync(statePath).size).toBeLessThan(CAP);
      const inspection = inspectAntigravityAccounts(storeOpts);
      expect(inspection.stateError).toBeUndefined();
    });

    it('rollback restores the exact previous live bytes without re-stamping and keeps state consistent', async () => {
      const result = await runNodeFaultScript<{
        err: string;
        activeId: string;
        liveBytes: number;
        liveExact: boolean;
        liveReadable: boolean;
      }>(root, `
        import fs from 'node:fs';
        import { syncBuiltinESMExports } from 'node:module';
        import { join } from 'node:path';
        const rootDir = ${JSON.stringify(root)};
        const botmuxConfigDir = join(rootDir, 'botmux');
        const homeDir = join(rootDir, 'home');
        const cliDir = join(homeDir, '.gemini', 'antigravity-cli');
        const livePath = join(cliDir, 'antigravity-oauth-token-unified');
        fs.mkdirSync(cliDir, { recursive: true, mode: 0o700 });
        const tok = (email, access) => JSON.stringify({ id_token_email: email, token: { access_token: access, refresh_token: 'r-' + email, expiry: '2026-12-20T14:00:00Z' } });
        fs.writeFileSync(livePath, tok('a@example.com', 'A'), { mode: 0o600 });
        const originalRename = fs.renameSync;
        let armed = false;
        fs.renameSync = function (from, to) {
          if (armed && String(to).endsWith('state.json')) {
            const e = new Error('injected state rename EIO'); e.code = 'EIO'; throw e;
          }
          return originalRename(from, to);
        };
        syncBuiltinESMExports();
        const svc = await import(${JSON.stringify(SERVICE_IMPORT_URL)});
        const opts = { botmuxConfigDir, homeDir, liveTokenPath: livePath, now: () => Date.parse('2026-12-20T12:00:00Z'), platform: 'linux', env: {} };
        svc.saveAntigravityAccount('acc1', opts);
        const bSource = join(rootDir, 'b.json');
        fs.writeFileSync(bSource, tok('b@example.com', 'B'));
        svc.saveAntigravityAccount('acc2', { ...opts, sourceTokenPath: bSource });

        const cap = 1024 * 1024;
        const shell = JSON.stringify({ id_token_email: 'a@example.com', token: { access_token: 'A', refresh_token: 'r-a@example.com', expiry: '2026-12-20T14:00:00Z' }, pad: '' });
        const pad = 'x'.repeat(Math.max(0, cap - Buffer.byteLength(shell)));
        const big = JSON.stringify({ id_token_email: 'a@example.com', token: { access_token: 'A', refresh_token: 'r-a@example.com', expiry: '2026-12-20T14:00:00Z' }, pad });
        fs.writeFileSync(livePath, big, { mode: 0o600 });

        let err = '';
        armed = true;
        try { svc.useAntigravityAccount('acc2', opts); }
        catch (e) { err = (e && e.name ? e.name + ': ' : '') + (e instanceof Error ? e.message : String(e)); }

        const state = JSON.parse(fs.readFileSync(join(botmuxConfigDir, 'antigravity-accounts', 'state.json'), 'utf8'));
        const liveRaw = fs.readFileSync(livePath, 'utf8');
        let liveReadable = true;
        try { svc.inspectAntigravityAccounts(opts); } catch { liveReadable = false; }
        console.log(JSON.stringify({
          err,
          activeId: state.activeId,
          liveBytes: Buffer.byteLength(liveRaw),
          liveExact: liveRaw === big,
          liveReadable,
        }));
      `);

      // The original state-write failure surfaces; rollback must succeed instead
      // of throwing a nested AggregateError (which happened when re-stamping the
      // cap-sized previous token).
      expect(result.err).toMatch(/injected state rename EIO/);
      expect(result.err).not.toMatch(/AggregateError|both failed|normalization/);
      expect(result.activeId).toBe('acc1');
      expect(result.liveBytes).toBe(CAP);
      expect(result.liveExact).toBe(true);
      expect(result.liveReadable).toBe(true);
    });
  });
});
