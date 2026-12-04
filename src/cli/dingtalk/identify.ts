import * as fs from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { withDingtalkInstanceLock } from '../../im/dingtalk/config/instance-lock.js';
import {
  runDingtalkIdentityChallenge,
  type DingtalkIdentityChallengeOptions,
  type DingtalkVerifiedIdentity,
} from '../../im/dingtalk/protocol/identity-challenge.js';

export interface DingtalkIdentifyInput {
  clientId: string;
  robotCode?: string;
  corpId?: string;
  secret: () => string;
  botRoot: string;
  output: string;
  onChallenge: (code: string) => void;
  signal?: AbortSignal;
  timeoutMs?: number;
}
type IdentityFiles = Pick<typeof fs,
  'openSync' | 'fstatSync' | 'lstatSync' | 'mkdirSync' | 'fchmodSync'
  | 'writeFileSync' | 'fsyncSync' | 'closeSync' | 'unlinkSync' | 'realpathSync'>;
export interface DingtalkIdentifyDeps {
  createStream?: DingtalkIdentityChallengeOptions['createStream'];
  /** Explicit filesystem seam for fault/durability tests; no module mocks. */
  files?: Partial<IdentityFiles>;
}

function requireAbsent(file: string, files: IdentityFiles): void {
  try { files.lstatSync(file); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw new Error('dingtalk_identify_output_failed');
  }
  throw new Error('dingtalk_identify_output_exists');
}

interface PreparedIdentityOutput {
  file: string;
  parent: string;
  directory: number;
  parentStat: fs.Stats;
}

/** Resolve parent aliases only, never the leaf (including dangling symlinks).
 * Missing directories are created below the canonical existing ancestor, not
 * through an alias that could be retargeted while the challenge is pending. */
function prepareIdentityOutput(file: string, files: IdentityFiles): PreparedIdentityOutput {
  let directory: number | undefined;
  try {
    let ancestor = dirname(file);
    const missing: string[] = [];
    for (;;) {
      try { files.lstatSync(ancestor); break; }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || dirname(ancestor) === ancestor) throw error;
        missing.push(basename(ancestor));
        ancestor = dirname(ancestor);
      }
    }
    // A dangling ancestor symlink is an error, not a missing directory to fill.
    let parent = files.realpathSync(ancestor);
    for (const name of missing.reverse()) {
      parent = join(parent, name);
      try { files.mkdirSync(parent, { mode: 0o700 }); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      }
      // Another creator may win mkdir, but must not redirect it through a link.
      if (!files.lstatSync(parent).isDirectory()) throw new Error();
    }
    directory = files.openSync(parent, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
    const parentStat = files.fstatSync(directory);
    if (!parentStat.isDirectory()) throw new Error();
    return { file: join(parent, basename(file)), parent, directory, parentStat };
  } catch {
    if (directory !== undefined) {
      try { files.closeSync(directory); } catch { /* Preserve the sanitized preflight error. */ }
    }
    throw new Error('dingtalk_identify_output_failed');
  }
}

function checkOutputParent(output: PreparedIdentityOutput, files: IdentityFiles): void {
  try {
    const current = files.lstatSync(output.parent);
    if (!current.isDirectory() || current.dev !== output.parentStat.dev || current.ino !== output.parentStat.ino) {
      throw new Error();
    }
  } catch { throw new Error('dingtalk_identify_output_failed'); }
}

function writePrivateIdentity(
  output: PreparedIdentityOutput, identity: DingtalkVerifiedIdentity, files: IdentityFiles, checkActive: () => void,
): void {
  const { file, directory } = output;
  let fd: number | undefined;
  let owned: fs.Stats | undefined;
  try {
    checkActive();
    checkOutputParent(output, files);
    fd = files.openSync(file,
      fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW, 0o600);
    owned = files.fstatSync(fd);
    files.fchmodSync(fd, 0o600);
    checkActive();
    files.writeFileSync(fd, `${JSON.stringify(identity)}\n`);
    files.fsyncSync(fd);
    files.fsyncSync(directory);
    checkActive();
    checkOutputParent(output, files);
    const current = files.lstatSync(file);
    if (current.isSymbolicLink() || current.dev !== owned.dev || current.ino !== owned.ino) {
      throw new Error('dingtalk_identify_output_failed');
    }
  } catch (error) {
    // Remove only the inode we created, never a pre-existing/replaced output.
    if (owned) {
      try {
        const current = files.lstatSync(file);
        if (!current.isSymbolicLink() && current.dev === owned.dev && current.ino === owned.ino) {
          files.unlinkSync(file);
          files.fsyncSync(directory);
        }
      } catch { /* A failed result is never reported as verified/durable. */ }
    }
    checkActive();
    const code = (error as NodeJS.ErrnoException).code;
    throw new Error(code === 'EEXIST' || code === 'ELOOP'
      ? 'dingtalk_identify_output_exists' : 'dingtalk_identify_output_failed');
  } finally {
    // Keep the file descriptor pinned until rollback is no longer possible:
    // otherwise a replacement could reuse its inode before the directory sync.
    try { if (fd !== undefined) files.closeSync(fd); }
    catch { throw new Error('dingtalk_identify_output_failed'); }
  }
}

/**
 * Thin CLI leaf: caller owns parsing, config loading and printing only the
 * private filename. Draft identity never becomes an allow-list automatically.
 */
export async function runDingtalkIdentify(
  input: DingtalkIdentifyInput,
  deps: DingtalkIdentifyDeps = {},
): Promise<DingtalkVerifiedIdentity> {
  const { clientId, robotCode, corpId, secret, botRoot, onChallenge, signal } = input;
  const timeoutMs = input.timeoutMs ?? 120_000;
  if (!Number.isInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > 120_000) {
    throw new Error('dingtalk_identify_invalid_timeout');
  }
  const deadline = performance.now() + timeoutMs;
  const checkActive = () => {
    if (signal?.aborted) throw new Error('dingtalk_identify_cancelled');
    if (performance.now() >= deadline) throw new Error('dingtalk_identify_timeout');
  };
  checkActive();
  const output = resolve(input.output);
  const files: IdentityFiles = { ...fs, ...deps.files };
  requireAbsent(output, files);
  try {
    return await withDingtalkInstanceLock(botRoot, async () => {
      checkActive();
      requireAbsent(output, files);
      // Open/pin the canonical parent BEFORE consuming a challenge. Keep it
      // through Stream drain and persistence; /tmp and symlinked HOME work
      // without weakening the exclusive, no-follow leaf creation.
      const prepared = prepareIdentityOutput(output, files);
      try {
        checkActive();
        checkOutputParent(prepared, files);
        requireAbsent(prepared.file, files);
        const identity = await runDingtalkIdentityChallenge({
          clientId, robotCode, corpId, secret, onChallenge, signal,
          timeoutMs: Math.max(1, Math.ceil(deadline - performance.now())),
          createStream: deps.createStream,
        });
        checkActive();
        writePrivateIdentity(prepared, identity, files, checkActive);
        return identity;
      } finally {
        try { files.closeSync(prepared.directory); }
        catch { throw new Error('dingtalk_identify_output_failed'); }
      }
    }, { timeoutMs: Math.min(100, timeoutMs) });
  } catch (error) {
    // The shared lock has a short bounded wait, not a cancellable lease.
    // Cancellation/expiry during that wait still cannot start a connection.
    checkActive();
    throw error;
  }
}
