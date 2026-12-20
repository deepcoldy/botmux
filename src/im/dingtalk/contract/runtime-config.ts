import { createHash } from 'node:crypto';
import { isAbsolute, resolve } from 'node:path';
import { z } from 'zod';
import { parseDingtalkConfig, type DingtalkConfig } from '../config/config.js';

export const managedCoreSchema = z.object({
  botId: z.string().regex(/^local_[a-zA-Z0-9._-]+$/),
  cli: z.string().regex(/^[a-z][a-z0-9-]*$/),
  backend: z.preprocess(value => value === 'pty' ? 'hc' : value, z.enum(['hc', 'tmux'])),
  workingDirectory: z.string().refine(isAbsolute),
  stateDir: z.string().refine(isAbsolute),
  port: z.number().int().min(1024).max(65535),
  model: z.string().min(1).max(2048).optional(),
}).strict();
export type DingtalkManagedCoreSettings = z.infer<typeof managedCoreSchema>;
export interface DingtalkRuntimeConfig extends DingtalkConfig {
  displayName?: string;
  managedCore: DingtalkManagedCoreSettings;
}

/** Running settings extend, never relax, the original connection/ACL schema.
 * In-memory pairing drafts are a separate type and cannot pass this parser. */
export function parseDingtalkRuntimeConfig(input: unknown): DingtalkRuntimeConfig {
  try {
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error();
    const { managedCore, displayName, ...connection } = input as Record<string, unknown>;
    if (displayName !== undefined && (typeof displayName !== 'string' || !displayName.trim() || displayName.length > 256)) throw new Error();
    const settings = managedCoreSchema.parse(managedCore);
    return {
      ...parseDingtalkConfig(connection),
      ...(displayName === undefined ? {} : { displayName: displayName as string }),
      managedCore: { ...settings, workingDirectory: resolve(settings.workingDirectory), stateDir: resolve(settings.stateDir) },
    };
  } catch { throw new Error('dingtalk_invalid_runtime_configuration'); }
}

export function dingtalkConnectionConfig(config: DingtalkRuntimeConfig): DingtalkConfig {
  const { managedCore: _core, displayName: _name, ...connection } = config;
  return parseDingtalkConfig(connection);
}

/** Restart-only settings, shared by the running gateway and host projections.
 * Fixed field order is independent of JSON/property insertion order. Paths are
 * normalized lexically only: this function must never inspect the filesystem.
 * Model strings retain runtime semantics; callers normalize edits before save.
 */
export function dingtalkRestartSettingsFingerprint(config: DingtalkRuntimeConfig): string {
  const core = config.managedCore;
  return createHash('sha256').update(JSON.stringify({
    clientId: config.clientId,
    corpId: config.corpId,
    robotCode: config.robotCode,
    secretFile: config.secretFile,
    secretEnv: config.secretEnv,
    managedCore: {
      botId: core.botId,
      cli: core.cli,
      backend: core.backend,
      workingDirectory: resolve(core.workingDirectory),
      stateDir: resolve(core.stateDir),
      port: core.port,
      model: core.model,
    },
  })).digest('hex');
}
