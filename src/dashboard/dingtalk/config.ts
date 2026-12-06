import { createHash } from 'node:crypto';
import { lstatSync, opendirSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { ALL_CLI_IDS } from '../../adapters/cli/registry.js';
import { dingtalkIdSchema } from '../../im/dingtalk/config/config.js';
import {
  canonicalDingtalkPath, dingtalkConfigId, dingtalkPrivateDirectoryExists, dingtalkRoot,
} from '../../im/dingtalk/config/discovery.js';
import {
  commitDingtalkConfiguration, DingtalkConfigurationConflictError, readDingtalkConfiguration,
} from '../../im/dingtalk/config/store.js';
import { dingtalkRestartSettingsFingerprint } from '../../im/dingtalk/contract/runtime-config.js';
import type { DingtalkRuntimeConfig } from '../../im/dingtalk/contract/runtime-config.js';
import type { DingtalkConfigViewDto } from '../../im/dingtalk/contract/dashboard-dto.js';

export class DingtalkDashboardError extends Error {
  constructor(readonly status: number, code: string) { super(code); }
}
export const dingtalkError = (status: number, code: string): never => { throw new DingtalkDashboardError(status, code); };
export interface RegisteredDingtalkConnection { id: string; file: string; botRoot: string }
export interface DingtalkRegistry { root: string; entries: RegisteredDingtalkConnection[] }

/** Deliberately independent of config/desired JSON health. Fleet's stricter
 * discovery fails closed on damaged intent; the diagnostic UI must keep rows. */
export function dingtalkRegistry(root?: string): DingtalkRegistry {
  try {
    root = canonicalDingtalkPath(root ?? dingtalkRoot());
    const entries: RegisteredDingtalkConnection[] = [];
    if (!dingtalkPrivateDirectoryExists(root)) return { root, entries };
    const directory = join(root, 'connections');
    if (!dingtalkPrivateDirectoryExists(directory, root)) return { root, entries };
    const dir = opendirSync(directory);
    try {
      let visited = 0;
      for (let entry = dir.readSync(); entry; entry = dir.readSync()) {
        if (++visited > 10_000) throw new Error();
        if (!/^[a-f0-9]{64}$/.test(entry.name)) continue;
        const botRoot = join(directory, entry.name);
        if (!entry.isDirectory() || !dingtalkPrivateDirectoryExists(botRoot, root)) throw new Error();
        const file = join(botRoot, 'config.json');
        try { lstatSync(file); } catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
          // An inaccessible leaf is diagnostic evidence, not an absent bot.
        }
        entries.push({ id: dingtalkConfigId(file), file, botRoot });
      }
    } finally { dir.closeSync(); }
    const names = new Set<string>();
    for (const entry of entries) {
      const name = entry.id.slice(0, 12);
      if (names.has(name)) throw new Error();
      names.add(name);
    }
    entries.sort((a, b) => a.id.localeCompare(b.id));
    return { root, entries };
  } catch { return dingtalkError(409, 'dingtalk_registry_unavailable'); }
}

/** Hot-path hint, not an authoritative count on storage failure. A positive
 * sentinel lets admins reach diagnostics without breaking the session board. */
export function dingtalkConnectionCount(root?: string): number {
  try {
    const candidate = root ?? resolve(process.env.BOTMUX_DINGTALK_ROOT
      ?? join(process.env.HOME ?? homedir(), '.botmux', 'dingtalk'));
    try { lstatSync(candidate); } catch (error) {
      return (error as NodeJS.ErrnoException).code === 'ENOENT' ? 0 : 1;
    }
    return dingtalkRegistry(candidate).entries.length;
  } catch { return 1; }
}
export function registeredDingtalkConnection(id: string, root?: string): RegisteredDingtalkConnection & { root: string } {
  if (!/^[a-f0-9]{64}$/.test(id)) return dingtalkError(404, 'dingtalk_connection_not_found');
  const registry = dingtalkRegistry(root);
  const entry = registry.entries.find(candidate => candidate.id === id);
  if (!entry) return dingtalkError(404, 'dingtalk_connection_not_found');
  return { ...entry, root: registry.root };
}
const revision = (raw: string) => createHash('sha256').update(raw).digest('hex');
const hint = (id: string) => `…${id.slice(-6)}`;

export interface DingtalkDashboardConfigOptions {
  root?: string;
  read?: typeof readDingtalkConfiguration;
  commit?: typeof commitDingtalkConfiguration;
}
export class DingtalkDashboardConfig {
  constructor(private readonly options: DingtalkDashboardConfigOptions = {}) {}
  private snapshot(id: string) {
    const entry = registeredDingtalkConnection(id, this.options.root);
    try { return { ...entry, ...(this.options.read ?? readDingtalkConfiguration)(entry.file, entry.root) }; }
    catch { return dingtalkError(409, 'dingtalk_configuration_unavailable'); }
  }
  private view(id: string, config: DingtalkRuntimeConfig, raw: string): DingtalkConfigViewDto {
    return {
      id, revision: revision(raw), displayName: config.displayName ?? 'DingTalk',
      cli: config.managedCore.cli, backend: config.managedCore.backend, model: config.managedCore.model ?? '',
      workingDirectory: config.managedCore.workingDirectory, groupSessionMode: config.groupSessionMode,
      hideLocalAddresses: config.hideLocalAddresses !== false,
      allowedUsers: [...config.allowedUsers], admins: [...config.admins],
      clientIdHint: hint(config.clientId), corpIdHint: hint(config.corpId), robotCodeHint: hint(config.robotCode),
      managedCorePort: config.managedCore.port, credentialSource: config.secretEnv ? 'env' : 'file',
      ...(config.secretEnv ? { secretEnvName: config.secretEnv } : {}),
      availableClis: [...ALL_CLI_IDS], availableBackends: ['pty', 'tmux'],
      requiresRestartFields: ['cli', 'backend', 'model', 'workingDirectory'],
    };
  }
  get(id: string): DingtalkConfigViewDto {
    const snapshot = this.snapshot(id);
    return this.view(id, snapshot.config, snapshot.raw);
  }
  async patch(id: string, input: unknown): Promise<DingtalkConfigViewDto & { restartFieldsChanged: boolean }> {
    const allowed = new Set(['revision','displayName','cli','backend','model','workingDirectory','groupSessionMode','allowedUsers','hideLocalAddresses']);
    if (!input || typeof input !== 'object' || Array.isArray(input)
      || ![Object.prototype, null].includes(Object.getPrototypeOf(input))
      || Object.keys(input).some(key => !allowed.has(key))) return dingtalkError(400, 'dingtalk_invalid_configuration');
    const body = input as Record<string, unknown>;
    if (typeof body.revision !== 'string' || !/^[a-f0-9]{64}$/.test(body.revision)) return dingtalkError(400, 'dingtalk_invalid_configuration');
    const before = this.snapshot(id);
    if (body.revision !== revision(before.raw)) return dingtalkError(409, 'dingtalk_configuration_changed');
    const next: DingtalkRuntimeConfig = { ...before.config, managedCore: { ...before.config.managedCore } };
    const text = (key: string, max: number): string => {
      const value = body[key];
      if (typeof value !== 'string' || value.length > max || /[\u0000-\u001f\u007f]/.test(value)) {
        return dingtalkError(400, 'dingtalk_invalid_configuration');
      }
      return value.trim();
    };
    if (Object.hasOwn(body, 'displayName')) {
      const name = text('displayName', 256);
      if (!name) return dingtalkError(400, 'dingtalk_invalid_configuration');
      next.displayName = name;
    }
    if (Object.hasOwn(body, 'cli')) {
      const cli = text('cli', 64);
      if (!(ALL_CLI_IDS as readonly string[]).includes(cli)) return dingtalkError(400, 'dingtalk_invalid_configuration');
      next.managedCore.cli = cli;
    }
    if (Object.hasOwn(body, 'backend')) {
      if (body.backend !== 'pty' && body.backend !== 'tmux') return dingtalkError(400, 'dingtalk_invalid_configuration');
      next.managedCore.backend = body.backend;
    }
    if (Object.hasOwn(body, 'model')) {
      const model = text('model', 2048);
      if (model) next.managedCore.model = model; else delete next.managedCore.model;
    }
    if (Object.hasOwn(body, 'workingDirectory')) {
      try {
        if (typeof body.workingDirectory !== 'string' || !isAbsolute(body.workingDirectory)
          || body.workingDirectory.length > 8192 || body.workingDirectory.includes('\0')) throw new Error();
        const directory = realpathSync(resolve(body.workingDirectory));
        if (!statSync(directory).isDirectory()) throw new Error();
        next.managedCore.workingDirectory = directory;
      } catch { return dingtalkError(400, 'dingtalk_working_directory_unavailable'); }
    }
    if (Object.hasOwn(body, 'groupSessionMode')) {
      if (body.groupSessionMode !== 'per_user' && body.groupSessionMode !== 'shared') return dingtalkError(400, 'dingtalk_invalid_configuration');
      next.groupSessionMode = body.groupSessionMode;
    }
    if (Object.hasOwn(body, 'hideLocalAddresses')) {
      if (typeof body.hideLocalAddresses !== 'boolean') return dingtalkError(400, 'dingtalk_invalid_configuration');
      next.hideLocalAddresses = body.hideLocalAddresses;
    }
    if (Object.hasOwn(body, 'allowedUsers')) {
      if (!Array.isArray(body.allowedUsers) || body.allowedUsers.length > 500
        || body.allowedUsers.some(id => typeof id !== 'string' || /\s/u.test(id) || !dingtalkIdSchema.safeParse(id).success)) {
        return dingtalkError(400, 'dingtalk_invalid_configuration');
      }
      next.allowedUsers = [...new Set(body.allowedUsers as string[])];
      if (next.admins.some(admin => !next.allowedUsers.includes(admin))) return dingtalkError(400, 'dingtalk_invalid_configuration');
    }
    const restartFieldsChanged = dingtalkRestartSettingsFingerprint(before.config) !== dingtalkRestartSettingsFingerprint(next);
    try {
      await (this.options.commit ?? commitDingtalkConfiguration)({
        file: before.file, root: before.root, expectedRaw: before.raw, value: next,
      });
    } catch (error) {
      if (error instanceof DingtalkConfigurationConflictError) return dingtalkError(409, 'dingtalk_configuration_changed');
      return dingtalkError(409, 'dingtalk_configuration_write_unconfirmed');
    }
    return { ...this.get(id), restartFieldsChanged };
  }
}
