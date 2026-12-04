import { createHash } from 'node:crypto';
import { opendirSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { dingtalkIdSchema, type DingtalkConfig } from '../config/config.js';
import {
  commitDingtalkConfiguration, readDingtalkConfiguration,
} from '../config/store.js';
import { dingtalkConnectionConfig } from '../contract/runtime-config.js';
import {
  dingtalkManagementIntentSchema, dingtalkWorkspaceSchema,
  type DingtalkManagementIntent, type DingtalkWorkspace,
} from '../contract/state.js';

export interface DingtalkManagementOptions { configFile: string; workingRoot: string; storageRoot?: string }
/** Instance-scoped effect seams; the default implementation is the real CAS store. */
export interface DingtalkManagementDependencies {
  readConfiguration?: typeof readDingtalkConfiguration;
  commitConfiguration?: typeof commitDingtalkConfiguration;
}
export class DingtalkManagementRefusedError extends Error {
  constructor() { super('dingtalk_management_refused'); }
}
function refuse(): never { throw new DingtalkManagementRefusedError(); }
const coreHash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const contained = (root: string, path: string) => {
  const name = relative(root, path);
  return !isAbsolute(name) && name !== '..' && !name.startsWith(`..${sep}`);
};
export function dingtalkManagementCommand(head: string): 'grant' | 'revoke' | 'repo' | undefined {
  return head === '/grant' ? 'grant' : head === '/revoke' ? 'revoke' : head === '/repo' ? 'repo' : undefined;
}

/** No remote calls or locks in snapshot/admit/freeze. Directory enumeration and
 * realpath validation belong to tick, never the Stream ACK admission path. */
export class DingtalkManagement {
  private readonly file: string;
  private readonly root: string;
  private readonly read: typeof readDingtalkConfiguration;
  private readonly commit: typeof commitDingtalkConfiguration;
  constructor(
    private readonly options: DingtalkManagementOptions,
    private readonly identity: DingtalkConfig,
    dependencies: DingtalkManagementDependencies = {},
  ) {
    if (!isAbsolute(options.configFile) || !isAbsolute(options.workingRoot)) refuse();
    this.file = resolve(options.configFile);
    this.read = dependencies.readConfiguration ?? readDingtalkConfiguration;
    this.commit = dependencies.commitConfiguration ?? commitDingtalkConfiguration;
    this.root = realpathSync(options.workingRoot);
    if (!statSync(this.root).isDirectory()) refuse();
    this.snapshot();
  }
  snapshot(): ReturnType<typeof readDingtalkConfiguration> {
    const snapshot = this.read(this.file, this.options.storageRoot), config = snapshot.config;
    if (config.clientId !== this.identity.clientId || config.corpId !== this.identity.corpId
      || config.robotCode !== this.identity.robotCode
      || resolve(config.managedCore.workingDirectory) !== resolve(this.options.workingRoot)) refuse();
    return snapshot;
  }
  policy(): DingtalkConfig { return dingtalkConnectionConfig(this.snapshot().config); }
  freeze(selected?: DingtalkWorkspace): DingtalkWorkspace {
    const current: DingtalkWorkspace = {
      configFile: this.file, coreHash: coreHash(this.snapshot().config.managedCore),
      root: this.root, relative: selected?.relative ?? '.',
    };
    // A restored route must not silently adopt a different core or approved root.
    if (selected && (selected.configFile !== current.configFile || selected.coreHash !== current.coreHash
      || selected.root !== current.root)) refuse();
    return dingtalkWorkspaceSchema.parse(current);
  }
  directory(workspace: DingtalkWorkspace): string {
    const parsed = dingtalkWorkspaceSchema.parse(workspace);
    const path = resolve(parsed.root, parsed.relative);
    if (!contained(parsed.root, path)) refuse();
    return path;
  }
  validateWorkspace(workspace: DingtalkWorkspace): void {
    const current = this.freeze(workspace);
    const path = this.directory(current);
    if (realpathSync(this.options.workingRoot) !== current.root
      || realpathSync(path) !== path || !statSync(path).isDirectory()) refuse();
  }
  admit(
    command: 'grant' | 'revoke' | 'repo', argument: string, userId: string,
    shared: boolean, busy: boolean, selected?: DingtalkWorkspace,
  ): DingtalkManagementIntent {
    const snapshot = this.snapshot();
    if (!snapshot.config.allowedUsers.includes(userId)
      || ((command !== 'repo' || shared) && !snapshot.config.admins.includes(userId))) refuse();
    if (command === 'repo') {
      if (busy) refuse();
      return dingtalkManagementIntentSchema.parse({
        command, ...(argument ? { path: argument } : {}),
        configFile: this.file, expectedRaw: snapshot.raw, workspace: this.freeze(selected),
      });
    }
    if (!dingtalkIdSchema.safeParse(argument).success || /\s/.test(argument)
      || (command === 'revoke' && snapshot.config.admins.includes(argument))) refuse();
    return { command, userId: argument, configFile: this.file, expectedRaw: snapshot.raw };
  }
  check(intent: DingtalkManagementIntent, actor: string, shared: boolean): ReturnType<typeof readDingtalkConfiguration> {
    const snapshot = this.snapshot();
    if (intent.configFile !== this.file || snapshot.raw !== intent.expectedRaw
      || !snapshot.config.allowedUsers.includes(actor)
      || ((intent.command !== 'repo' || shared) && !snapshot.config.admins.includes(actor))
      || (intent.command === 'revoke' && snapshot.config.admins.includes(intent.userId))) refuse();
    return snapshot;
  }
  async applyAcl(intent: DingtalkManagementIntent, actor: string): Promise<void> {
    if (intent.command === 'repo') refuse();
    const { config } = this.check(intent, actor, false);
    const allowed = new Set(config.allowedUsers);
    if (intent.command === 'grant') allowed.add(intent.userId);
    else allowed.delete(intent.userId);
    // Even an idempotent no-op uses the locked CAS. Otherwise a concurrent
    // revocation could be acknowledged as a successful grant without authority.
    await this.commit({
      file: this.file, root: this.options.storageRoot, expectedRaw: intent.expectedRaw,
      value: { ...config, allowedUsers: [...allowed] },
    });
  }
  repo(intent: DingtalkManagementIntent, actor: string, shared: boolean): { text: string; selected?: DingtalkWorkspace } {
    if (intent.command !== 'repo') refuse();
    this.check(intent, actor, shared);
    this.validateWorkspace(intent.workspace);
    if (intent.path !== undefined) {
      const requested = resolve(this.root, intent.path);
      if (!contained(this.root, requested)) refuse();
      const path = realpathSync(requested);
      if (!contained(this.root, path) || !statSync(path).isDirectory()) refuse();
      const selected = { ...intent.workspace, relative: relative(this.root, path) || '.' };
      this.validateWorkspace(selected);
      return { text: `工作目录已切换：${selected.relative}。下一条消息将开始新会话。`, selected };
    }
    // Bounded, non-recursive listing; never expose an absolute path or an error
    // containing one, including through a malicious filename or symlink.
    const names = new Set(['.']);
    const directory = opendirSync(this.root);
    try {
      for (let visited = 0; visited < 1000 && names.size <= 100; visited++) {
        const entry = directory.readSync();
        if (!entry) break;
        try {
          if (/[\u0000-\u001f\u007f]/.test(entry.name)) continue;
          const path = realpathSync(resolve(this.root, entry.name));
          if (contained(this.root, path) && statSync(path).isDirectory()) {
            names.add(dingtalkWorkspaceSchema.parse({ ...intent.workspace, relative: relative(this.root, path) || '.' }).relative);
          }
        } catch { /* inaccessible or escaped entries are not selectable */ }
      }
    } finally { directory.closeSync(); }
    return { text: `当前目录：${intent.workspace.relative}\n可选目录（最多 100 项）：\n${[...names].slice(0, 100).sort().join('\n')}` };
  }
}
