import { randomUUID } from 'node:crypto';
import { closeSync, constants, fchmodSync, fsyncSync, openSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { atomicWriteFileSync } from '../../../utils/atomic-write.js';
import { withFileLock } from '../../../utils/file-lock.js';
import { parseDingtalkRuntimeConfig, type DingtalkRuntimeConfig } from '../contract/runtime-config.js';
import { canonicalDingtalkPath, ensureDingtalkPrivateDirectory, readDingtalkPrivateText, syncDingtalkDirectory } from './discovery.js';

export interface DingtalkConfigurationCommit {
  file: string;
  /** Exact read snapshot; undefined means create-only, NEVER unconditional. */
  expectedRaw: string | undefined;
  value: unknown;
  secret?: string;
  /** Enforce the entire registered private tree, not host HOME/mount ancestors. */
  root?: string;
}

export class DingtalkConfigurationConflictError extends Error {
  readonly code = 'DINGTALK_CONFIG_CONFLICT';
  constructor() { super('dingtalk_configuration_conflict'); }
}

export interface DingtalkConfigurationStoreDependencies {
  /** Publication seam: may throw before OR after rename. Must be atomic/durable. */
  writeConfiguration?: (file: string, text: string) => void;
}

function writeConfiguration(file: string, text: string): void {
  atomicWriteFileSync(file, text, { mode: 0o600, durable: true, followTargetSymlink: false });
}

function writeSecretGeneration(file: string, secret: string): void {
  // Never replace an existing generation, even when its contents would match.
  const fd = openSync(file, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try {
    fchmodSync(fd, 0o600);
    writeFileSync(fd, secret, 'utf8');
    fsyncSync(fd);
  } finally { closeSync(fd); }
  syncDingtalkDirectory(dirname(file));
}

export function readDingtalkConfiguration(file: string, root?: string): { config: DingtalkRuntimeConfig; raw: string } {
  try {
    const raw = readDingtalkPrivateText(resolve(file), root);
    if (raw === undefined) throw new Error();
    return { config: parseDingtalkRuntimeConfig(JSON.parse(raw)), raw };
  } catch { throw new Error('dingtalk_configuration_unavailable'); }
}

/** Per-instance DI, never a module-global test hook or a replacement module. */
export function createDingtalkConfigurationStore(dependencies: DingtalkConfigurationStoreDependencies = {}) {
  return {
    readDingtalkConfiguration,
    async commitDingtalkConfiguration(input: DingtalkConfigurationCommit): Promise<DingtalkRuntimeConfig> {
      try {
        const file = canonicalDingtalkPath(input.file);
        const { expectedRaw, secret } = input;
        if (expectedRaw !== undefined && typeof expectedRaw !== 'string') throw new Error();
        let candidate = input.value;
        let secretFile: string | undefined;
        if (secret !== undefined) {
          if (typeof secret !== 'string' || !secret || Buffer.byteLength(secret) > 8192
            || /[\s\u0000-\u001f\u007f]/.test(secret)) throw new Error();
          if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) throw new Error();
          secretFile = join(dirname(file), 'secrets', `${randomUUID()}.secret`);
          const { secretEnv: _env, secretFile: _file, ...rest } = candidate as Record<string, unknown>;
          candidate = { ...rest, secretFile };
        }
        const config = parseDingtalkRuntimeConfig(candidate);
        const text = `${JSON.stringify(config, null, 2)}\n`;
        if (Buffer.byteLength(text) > 1024 * 1024) throw new Error();
        ensureDingtalkPrivateDirectory(dirname(resolve(input.file)), input.root);
        return await withFileLock(file, async () => {
          if (readDingtalkPrivateText(file, input.root) !== expectedRaw) throw new DingtalkConfigurationConflictError();
          if (secretFile !== undefined) {
            ensureDingtalkPrivateDirectory(dirname(secretFile), input.root);
            writeSecretGeneration(secretFile, secret!);
          }
          // Do not delete generations on failure: a writer may have renamed the
          // config before its directory fsync failed. Old generations also stay
          // available to already-running readers. GC is a separate operation.
          if (readDingtalkPrivateText(file, input.root) !== expectedRaw) throw new DingtalkConfigurationConflictError();
          (dependencies.writeConfiguration ?? writeConfiguration)(file, text);
          return config;
        });
      } catch (error) {
        if (error instanceof DingtalkConfigurationConflictError) throw error;
        // Neither input/JSON parse errors nor filesystem/DI errors (including
        // paths or credential contents) are safe to expose as an error cause.
        throw new Error('dingtalk_configuration_write_failed');
      }
    },
  };
}

export const commitDingtalkConfiguration = createDingtalkConfigurationStore().commitDingtalkConfiguration;
