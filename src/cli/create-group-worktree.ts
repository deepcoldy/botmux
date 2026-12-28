/** `create-group --worktree` lifecycle: create/register before chat creation,
 * roll back only while no chat exists, and retain the directory after Lark has
 * committed a chatId so a retry never strands or adopts an ambiguous checkout. */
import { lstatSync } from 'node:fs';
import { resolve } from 'node:path';
import { config } from '../config.js';
import { validateWorkingDir } from '../core/working-dir.js';
import {
  createRepoWorktree,
  isValidBranchName,
  mainWorktreeFor,
  readWorktreeCurrentBranch,
  recoverCleanWorktreeRollback,
  removeCleanWorktree,
  removeCleanWorktreeAtomically,
  resolveDeletedWorktreeOrigin,
  slugFromWorktreeText,
  withWorktreeTargetLock,
  type AtomicCleanWorktreeRemovalExpectation,
  type AtomicCleanWorktreeRollbackJournal,
  type DeletedWorktreeOrigin,
  type WorktreeCreation,
} from '../services/git-worktree.js';
import {
  clearBotmuxWorktreeRollback,
  deleteBotmuxWorktree,
  findBotmuxWorktreeFor,
  getBotmuxWorktree,
  recordCreatedWorktree,
  setBotmuxWorktreeRollback,
} from '../services/botmux-worktree-store.js';

export interface CreateGroupWorktreeInput {
  repoPath: string;
  branch?: string;
  baseRef?: string;
  name?: string;
  prompt?: string;
  larkAppId: string;
  now?: () => number;
}

export interface PreparedCreateGroupWorktree {
  repoPath: string;
  /** Canonical main checkout used to validate a missing-directory registration. */
  mainRepoPath: string;
  creation: WorktreeCreation;
  /** Ownership proof (dev/ino/ctime) captured before registration and checked
   * under the target lock immediately before rollback. */
  identity: { dev: number; ino: number; ctimeMs: number };
}

export interface CreateGroupWorktreeDeps {
  create: typeof createRepoWorktree;
  record: typeof recordCreatedWorktree;
  remove: typeof removeCleanWorktree;
  removeClaimed(repo: string, path: string, expected: AtomicCleanWorktreeRemovalExpectation): Promise<void>;
  recoverClaimed(repo: string, path: string, expected: AtomicCleanWorktreeRemovalExpectation): Promise<boolean>;
  hasRecord(dir: string): boolean;
  deleteRecord(dir: string): boolean;
  validBranch(name: string): Promise<boolean>;
  identify(dir: string): { dev: number; ino: number; ctimeMs: number };
  currentBranch: typeof readWorktreeCurrentBranch;
  mainWorktree: typeof mainWorktreeFor;
  deletedOrigin: typeof resolveDeletedWorktreeOrigin;
  withTargetLock: typeof withWorktreeTargetLock;
}

function worktreeRollbackJournal(path: string): AtomicCleanWorktreeRollbackJournal | undefined {
  const dataDir = config.session.dataDir;
  try {
    if (!getBotmuxWorktree(dataDir, path)) return undefined;
  } catch {
    // No valid ownership row can carry a journal (e.g. the strict malformed-store
    // rollback path). FD-bound deletion remains safe and must not rewrite it.
    return undefined;
  }
  return {
    load: () => getBotmuxWorktree(dataDir, path)?.rollback,
    save: state => { setBotmuxWorktreeRollback(dataDir, path, state); },
    clear: () => { clearBotmuxWorktreeRollback(dataDir, path); },
  };
}

const defaultDeps: CreateGroupWorktreeDeps = {
  create: createRepoWorktree,
  record: recordCreatedWorktree,
  remove: removeCleanWorktree,
  removeClaimed: (repo, path, expected) => {
    const journal = worktreeRollbackJournal(path);
    return removeCleanWorktreeAtomically(repo, path, expected, journal ? { journal } : {});
  },
  recoverClaimed: (repo, path, expected) => {
    const journal = worktreeRollbackJournal(path);
    return journal ? recoverCleanWorktreeRollback(repo, path, expected, journal) : Promise.resolve(false);
  },
  hasRecord: dir => findBotmuxWorktreeFor(config.session.dataDir, dir)?.dir === resolve(dir),
  deleteRecord: dir => deleteBotmuxWorktree(config.session.dataDir, dir),
  validBranch: isValidBranchName,
  identify: dir => {
    const stat = lstatSync(dir);
    if (!stat.isDirectory()) throw new Error(`not a directory: ${dir}`);
    return { dev: stat.dev, ino: stat.ino, ctimeMs: stat.ctimeMs };
  },
  currentBranch: readWorktreeCurrentBranch,
  mainWorktree: mainWorktreeFor,
  deletedOrigin: resolveDeletedWorktreeOrigin,
  withTargetLock: withWorktreeTargetLock,
};

export async function prepareCreateGroupWorktree(
  input: CreateGroupWorktreeInput,
  overrides: Partial<CreateGroupWorktreeDeps> = {},
): Promise<PreparedCreateGroupWorktree> {
  const deps: CreateGroupWorktreeDeps = { ...defaultDeps, ...overrides };
  const rawRepo = input.repoPath.trim();
  if (!rawRepo) throw new Error('--worktree 不能为空。');
  const validation = validateWorkingDir(rawRepo);
  if (!validation.ok) throw new Error(`--worktree ${validation.error}`);
  const repoPath = resolve(validation.resolvedPath);
  const branch = input.branch?.trim() || undefined;
  if (branch && !(await deps.validBranch(branch))) {
    throw new Error(`--worktree-branch 不是合法的 Git 分支名: ${branch}`);
  }
  const baseRef = input.baseRef?.trim() || undefined;
  // Prefer the group title, then the task text. An all-CJK title/prompt has no
  // portable ASCII slug, so use a timestamp rather than an opaque hash.
  const slug = slugFromWorktreeText(input.name)
    ?? slugFromWorktreeText(input.prompt)
    ?? `task-${(input.now?.() ?? Date.now()).toString(36)}`;

  let creation: WorktreeCreation;
  let mainRepoPath: string;
  try {
    mainRepoPath = resolve(await deps.mainWorktree(repoPath));
    creation = await deps.create(repoPath, { branch, baseRef, slug });
  } catch (error) {
    throw new Error(`--worktree 创建隔离 worktree 失败: ${error instanceof Error ? error.message : String(error)}`);
  }
  let identity: { dev: number; ino: number; ctimeMs: number };
  try {
    identity = deps.identify(creation.path);
  } catch (error) {
    throw new Error(`无法固定新建 worktree 的目录身份，未继续建群: ${error instanceof Error ? error.message : String(error)}；路径: ${creation.path}`);
  }
  const prepared = { repoPath, mainRepoPath, creation, identity };
  try {
    await deps.withTargetLock(creation.path, async () => {
      const record = await deps.record(input.larkAppId, creation);
      if (!creation.reused && !record) throw new Error('worktree_registration_failed');
      if (record && (record.dev !== identity.dev || record.ino !== identity.ino)) {
        throw new Error('worktree_identity_changed_during_registration');
      }
      // The record's dev/ino came from another pre-write lstat. Re-read the
      // live path after the durable store write, including ctime and branch,
      // before allowing any chat/binding side effect.
      const current = deps.identify(creation.path);
      if (current.dev !== identity.dev || current.ino !== identity.ino || current.ctimeMs !== identity.ctimeMs) {
        throw new Error('worktree_identity_changed_after_registration');
      }
      const currentBranch = await deps.currentBranch(creation.path);
      if (currentBranch !== creation.branch) {
        throw new Error(`worktree_branch_changed_after_registration: expected ${creation.branch}`);
      }
    });
  } catch (error) {
    // Unlike session-start best-effort recording, this command promises a
    // registered cleanup card. Fail before chat creation and roll back only the
    // exact directory this invocation created.
    const rollback = await rollbackCreateGroupWorktree(prepared, deps);
    throw new Error(`登记 worktree 失败: ${error instanceof Error ? error.message : String(error)}`
      + (rollback.error ? `；回滚也未完成: ${rollback.error}` : '；已回滚新建 worktree。'));
  }
  return prepared;
}

/** Remove only the exact clean checkout created by this invocation. A replaced
 * directory, changed branch, or unreadable identity is retained. The branch is
 * kept by `removeCleanWorktree`; the store record is deleted only after the
 * original directory is gone (or already absent). */
export async function rollbackCreateGroupWorktree(
  prepared: PreparedCreateGroupWorktree,
  overrides: Partial<CreateGroupWorktreeDeps> = {},
): Promise<{ removed: boolean; error?: string }> {
  const deps: CreateGroupWorktreeDeps = { ...defaultDeps, ...overrides };
  const { creation, repoPath, mainRepoPath, identity } = prepared;
  if (creation.reused) return { removed: false };
  const deleteRecord = (): { removed: true; error?: string } => {
    try {
      deps.deleteRecord(creation.path);
      return { removed: true };
    } catch (error) {
      return {
        removed: true,
        error: `目录已删除，但 worktree 登记清理失败: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
  };
  try {
    return await deps.withTargetLock(creation.path, async () => {
      const recovered = await deps.recoverClaimed(repoPath, creation.path, { identity, branch: creation.branch });
      if (recovered) return deleteRecord();
      let current: { dev: number; ino: number; ctimeMs: number };
      try {
        current = deps.identify(creation.path);
      } catch (error) {
        if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
          if (!deps.hasRecord(creation.path)) return { removed: true };
          // A direct rm -rf leaves Git's registration behind. Prove that the
          // stale registration still names this exact repo/branch before asking
          // git to remove it; otherwise retain the ownership record and report.
          let origin: DeletedWorktreeOrigin | null | undefined;
          try { origin = await deps.deletedOrigin(creation.path); } catch (originError) {
            return { removed: false, error: `目录缺失且 registration 无法核对，保留账本: ${originError instanceof Error ? originError.message : String(originError)}` };
          }
          if (!origin) {
            if (!deps.hasRecord(creation.path)) return { removed: true };
            return { removed: false, error: `目录缺失，且无法核对 Git registration，保留账本: ${creation.path}` };
          }
          if (resolve(origin.repo) !== mainRepoPath || origin.branch !== creation.branch) {
            return { removed: false, error: `目录缺失，但 Git registration 不属于本次 ${creation.branch}，保留账本: ${creation.path}` };
          }
          try {
            await deps.remove(origin.repo, creation.path);
          } catch (removeError) {
            return { removed: false, error: `清理缺失目录的 Git registration 失败: ${removeError instanceof Error ? removeError.message : String(removeError)}（账本保留: ${creation.path}）` };
          }
          return deleteRecord();
        }
        return { removed: false, error: `无法核对目录身份，保留 ${creation.path}: ${error instanceof Error ? error.message : String(error)}` };
      }
      if (current.dev !== identity.dev || current.ino !== identity.ino || current.ctimeMs !== identity.ctimeMs) {
        return { removed: false, error: `目录身份已变化，拒绝删除可能由人工/其他进程替换的 worktree: ${creation.path}` };
      }
      const currentBranch = await deps.currentBranch(creation.path);
      if (currentBranch !== creation.branch) {
        return { removed: false, error: `worktree 分支已变化或无法确认（预期 ${creation.branch}），保留: ${creation.path}` };
      }
      try {
        await deps.removeClaimed(repoPath, creation.path, { identity, branch: creation.branch });
      } catch (error) {
        return {
          removed: false,
          error: `${error instanceof Error ? error.message : String(error)}（目录保留: ${creation.path}）`,
        };
      }
      return deleteRecord();
    });
  } catch (error) {
    return { removed: false, error: `worktree 回滚锁失败: ${error instanceof Error ? error.message : String(error)}（目录保留: ${creation.path}）` };
  }
}
