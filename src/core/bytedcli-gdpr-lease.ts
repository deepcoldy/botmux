import { constants, closeSync, fstatSync, lstatSync, mkdtempSync, openSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { dirname, basename, isAbsolute, join, resolve } from 'node:path';
import { snapshotBytedcliTrustedFiles } from './bytedcli-runtime-integrity.js';
import { bytedcliSafeFingerprint, type BytedcliCredentialLease, type BytedcliLeaseResolver, type BytedcliLeaseRequest } from './bytedcli-broker-credentials.js';
import { BytedcliBrokerError, bytedcliMinimalEnv, runBoundedBytedcliChild, type BytedcliChildRunner } from './bytedcli-broker-process.js';
import { ensureBytedcliPrivateDirectory } from './bytedcli-broker-audit.js';
import { atomicWriteFileSync } from '../utils/atomic-write.js';
import { withFileLock, FileLockTimeoutError } from '../utils/file-lock.js';

export interface BytedcliGdprDoasPaths {
  readonly temporaryDirectory: string;
  readonly cacheDirectory: string;
  readonly identityDirectory: string;
}

/** Resolve the nearest existing ancestor and append any not-yet-created tail.
 * macOS /tmp is a symlink to /private/tmp; the private-directory validator
 * deliberately rejects symlink components, so host paths must be canonicalized
 * before validation and before being passed to DoAs. */
function canonicalizeBytedcliGdprDirectory(path: string): string {
  if (!isAbsolute(path) || resolve(path) !== path) throw new Error('invalid GDPR identity directory');
  const suffix: string[] = [];
  let ancestor = path;
  for (;;) {
    try { return join(realpathSync(ancestor), ...suffix); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      const parent = dirname(ancestor);
      if (parent === ancestor) throw error;
      suffix.unshift(basename(ancestor));
      ancestor = parent;
    }
  }
}

/** Derive the host DoAs login-cache locations from operator config. This is
 * independent of whether the DoAs executable can be discovered/trusted: even
 * with no usable binary, an explicitly configured cache/identity directory may
 * already hold a login and must be hidden from sessions. */
export function deriveBytedcliGdprDoasPaths(machineFile: string): BytedcliGdprDoasPaths {
  const temporaryDirectory = canonicalizeBytedcliGdprDirectory(process.env.BOTMUX_BYTEDCLI_GDPR_DOAS_TMPDIR || dirname(machineFile));
  // DoAs GDPR login state is rooted in TMPDIR/doas-<uid>, independently of
  // --identity-dir (which also serves ZTI). Freeze and protect both locations.
  const cacheDirectory = join(temporaryDirectory, `doas-${process.getuid?.() ?? 'unknown'}`);
  const identityDirectory = canonicalizeBytedcliGdprDirectory(process.env.BOTMUX_BYTEDCLI_GDPR_DOAS_IDENTITY_DIR || cacheDirectory);
  return Object.freeze({ temporaryDirectory, cacheDirectory, identityDirectory });
}

export interface BytedcliGdprDoas extends BytedcliGdprDoasPaths {
  readonly executable: string; readonly home: string;
  readonly networkEnv: Readonly<NodeJS.ProcessEnv>; readonly stillCurrent: () => boolean;
}
/** Discover fixed host locations or an explicit operator selection. Never use
 * session PATH, install code, or take login options from the request. */
export function discoverBytedcliGdprDoas(home: string, paths: BytedcliGdprDoasPaths | undefined, networkEnv: Readonly<NodeJS.ProcessEnv>): BytedcliGdprDoas | undefined {
  if (!paths) return undefined;
  // The caller derives and protects these exact paths once. Discovery must never
  // canonicalize again: a symlink retarget between two reads would split the
  // sandbox deny roots from the paths actually used by DoAs.
  const configured = process.env.BOTMUX_BYTEDCLI_GDPR_DOAS_BIN;
  const candidates = configured ? [configured] : [join(home, '.local', 'bin', 'doas'), '/usr/local/bin/doas', '/usr/bin/doas'];
  for (const candidate of candidates) {
    try {
      if (!isAbsolute(candidate) || resolve(candidate) !== candidate) continue;
      const executable = realpathSync(candidate), stat = lstatSync(executable);
      if (!stat.isFile() || !(stat.mode & 0o111)) continue;
      const snapshot = snapshotBytedcliTrustedFiles([candidate, executable]);
      return Object.freeze({ ...paths, executable, home, networkEnv, stillCurrent: snapshot.stillCurrent });
    } catch { /* unavailable host code cannot become refresh authority */ }
  }
  return undefined;
}
function readCredential(file: string) {
  assertCredentialDirectory(file);
  const before = lstatSync(file);
  if (!before.isFile() || before.nlink !== 1 || before.mode & 0o077 || before.size > 16 * 1024
    || process.getuid && before.uid !== process.getuid()) throw new Error('unsafe');
  const snapshot = snapshotBytedcliTrustedFiles([file]);
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  let jwt: string;
  try {
    const opened = fstatSync(fd);
    if (opened.dev !== before.dev || opened.ino !== before.ino) throw new Error('changed');
    jwt = readFileSync(fd, 'utf8').trim();
  } finally { closeSync(fd); }
  assertCredentialDirectory(file);
  if (!/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(jwt) || !snapshot.stillCurrent()) throw new Error('unsafe');
  const claims = JSON.parse(Buffer.from(jwt.split('.')[1]!, 'base64url').toString());
  const expiration = claims.exp ?? claims.expireTime;
  if (!Number.isSafeInteger(expiration) || !Number.isSafeInteger(expiration * 1000)) throw new Error('invalid expiry');
  return { jwt, expiresAt: expiration * 1000, snapshot };
}
/** Fresh-cache reads enforce the same directory boundary as renewal. */
function assertCredentialDirectory(file: string): void {
  const parent = dirname(file), stat = lstatSync(parent);
  if (!stat.isDirectory() || stat.isSymbolicLink() || (stat.mode & 0o077) !== 0
    || process.getuid && stat.uid !== process.getuid()) throw new Error('unsafe');
  for (let path = dirname(parent); dirname(path) !== path; path = dirname(path)) {
    if (lstatSync(path).isSymbolicLink()) throw new Error('unsafe');
  }
}
const fresh = (expiresAt: number) => expiresAt > Date.now() + 60_000;
async function check(request: BytedcliLeaseRequest) {
  if (request.signal.aborted) throw new BytedcliBrokerError('cancelled');
  const stale = await request.recheck();
  if (request.signal.aborted) throw new BytedcliBrokerError('cancelled');
  if (stale) throw new BytedcliBrokerError(stale);
}
function exists(file: string) {
  try { lstatSync(file); return true; } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false; throw error;
  }
}
/** JWT claims bound freshness, never prove a ByteCloud subject or an actor. */
export function createBytedcliGdprLeaseResolver(machineFile?: string, options: { readonly doas?: BytedcliGdprDoas; readonly run?: BytedcliChildRunner; readonly write?: typeof atomicWriteFileSync } = {}): NonNullable<BytedcliLeaseResolver['realm']> {
  if (machineFile && (!isAbsolute(machineFile) || resolve(machineFile) !== machineFile)) throw new BytedcliBrokerError('invalid_request');
  return async (realm, kind, request): Promise<BytedcliCredentialLease> => {
    if (kind !== 'machine') throw new BytedcliBrokerError('actor_identity_unverified');
    if (realm !== 'gdpr' || !machineFile) throw new BytedcliBrokerError('region_auth_required');
    await check(request);
    try {
      let credential: ReturnType<typeof readCredential> | undefined;
      try { credential = readCredential(machineFile); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
      if (!credential || !fresh(credential.expiresAt)) {
        const doas = options.doas;
        if (!doas || !doas.stillCurrent()) throw new BytedcliBrokerError('region_auth_required');
        ensureBytedcliPrivateDirectory(dirname(machineFile));
        ensureBytedcliPrivateDirectory(doas.identityDirectory);
        ensureBytedcliPrivateDirectory(doas.cacheDirectory);
        // Each caller owns cancellation. A cancelled refresher releases the
        // lock; another waiter retries rather than inheriting its signal.
        credential = await withFileLock(machineFile + '.refresh', async ({ lendToChild }) => {
          await check(request);
          let current: ReturnType<typeof readCredential> | undefined;
          try { current = readCredential(machineFile); }
          catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
          if (current && fresh(current.expiresAt)) return current;
          if (!doas.stillCurrent()) throw new BytedcliBrokerError('region_auth_required');
          if (request.signal.aborted) throw new BytedcliBrokerError('cancelled');
          const temporary = mkdtempSync(join(dirname(machineFile), '.gdpr-refresh-'));
          try {
            const output = join(temporary, 'gdpr.jwt');
            const result = await (options.run ?? runBoundedBytedcliChild)({ executable: doas.executable,
              argv: ['--login-type', 'deviceflow', '--type', 'gdpr', '--env', 'cn', '--no-interaction',
                '--identity-dir', doas.identityDirectory, '--print-env', '--write', output],
              cwd: temporary, env: { ...bytedcliMinimalEnv(doas.home, temporary, '/usr/local/bin:/usr/bin:/bin', doas.networkEnv),
                TMPDIR: doas.temporaryDirectory, TMP: doas.temporaryDirectory, TEMP: doas.temporaryDirectory },
              signal: request.signal, timeoutMs: 30_000, outputLimitBytes: 64 * 1024,
              // The bounded runner start-gates the real DoAs behind a thin
              // wrapper. Claim the wrapper before releasing its token: exec keeps
              // the same PID/process group, while parent death before release
              // closes stdin and exits the wrapper without starting DoAs.
              claimBeforeExec: lendToChild });
            await check(request);
            if (!doas.stillCurrent()) throw new BytedcliBrokerError('region_auth_required');
            if (result.exitCode !== 0) throw new BytedcliBrokerError('gdpr_login_required');
            if (!exists(output)) throw new BytedcliBrokerError('gdpr_login_required');
            const next = readCredential(output);
            if (!fresh(next.expiresAt)) throw new BytedcliBrokerError('region_auth_required');
            // Respect operator changes made while acquisition was in flight.
            if (current ? !current.snapshot.stillCurrent() : exists(machineFile)) throw new BytedcliBrokerError('region_auth_required');
            ensureBytedcliPrivateDirectory(dirname(machineFile));
            if (request.signal.aborted) throw new BytedcliBrokerError('cancelled');
            // The pre-rename re-check runs after the temp file's durable fsync,
            // closing the window where an operator replacement during fsync would
            // otherwise be clobbered. The atomic writer invokes this synchronously
            // immediately before rename, so a caught change vetoes the commit.
            (options.write ?? atomicWriteFileSync)(machineFile, next.jwt, { mode: 0o600, durable: true, followTargetSymlink: false,
              preRename: () => {
                if (current) {
                  if (!current.snapshot.stillCurrent()) throw new BytedcliBrokerError('region_auth_required');
                } else if (exists(machineFile)) {
                  throw new BytedcliBrokerError('region_auth_required');
                }
              } });
            return readCredential(machineFile);
          } finally { rmSync(temporary, { recursive: true, force: true }); }
        }, { maxWaitMs: 35_000, signal: request.signal });
      }
      const { jwt, expiresAt, snapshot } = credential;
      const stillCurrent = async (signal = request.signal) => {
        if (signal.aborted) return 'cancelled' as const;
        try { assertCredentialDirectory(machineFile); } catch { return 'region_auth_required' as const; }
        const code = await request.recheck(); if (code) return code;
        if (signal.aborted) return 'cancelled' as const;
        if (!snapshot.stillCurrent() || !fresh(expiresAt)) return 'region_auth_required' as const;
        return undefined;
      };
      const code = await stillCurrent(); if (code) throw new BytedcliBrokerError(code);
      return Object.freeze({ realm: 'gdpr', jwt, kind, source: 'machine', region: 'cn', expiresAt,
        accountFingerprint: bytedcliSafeFingerprint(['gdpr', 'host-operator-machine-cache', machineFile, jwt]), stillCurrent });
    } catch (error) {
      if (request.signal.aborted) throw new BytedcliBrokerError('cancelled');
      if (error instanceof BytedcliBrokerError) throw error;
      if (error instanceof FileLockTimeoutError) throw new BytedcliBrokerError('timeout');
      throw new BytedcliBrokerError('region_auth_required');
    }
  };
}
