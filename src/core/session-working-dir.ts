import { realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import type { Session } from '../types.js';
import type { DaemonSession } from './types.js';

/** Persist the launch directory for peer bots without turning a default into a user pin. */
export function bindSessionWorkingDir(session: Session, dir: string, fromDefault = false): void {
  session.workingDir = dir;
  session.workingDirSource = fromDefault ? 'bot-default' : 'pinned';
}

/** Re-evaluate only a local conversation's default at cold launch. An import,
 * detached checkout or shared backend owns its cwd independently of this bot. */
export function canFollowBotDirectory(ds: DaemonSession): boolean {
  const s = ds.session;
  return (!s.creationSource || s.creationSource === 'ordinary-feishu' || s.creationSource === 'other')
    && !s.projectImportSource && !s.adoptedFrom && !ds.adoptedFrom && !s.assistantOwnerOpenId
    && !s.sharedServer && !s.sharedThreadOpening && !s.antigravitySharedOpening
    && !s.principalLane && !s.principalLaneSource && !s.xpiSharedCwdAdmissionGroupId
    && !s.workflowNode && !Object.hasOwn(s, 'internalTask') && !s.dispatchLaunchId && !s.messageListenerExecution
    && !s.riffRepoDirs && !s.autoWorktreeFallbackDir && s.pendingRepoSetup?.mode !== 'auto_worktree'
    && !s.headless && s.backendType !== 'remote-runner'
    && (!ds.workingDir || !s.workingDir || ds.workingDir === s.workingDir);
}

/** Before origin tracking, a versioned bot installation was recorded as a
 * literal path. Only substitute the revision, never a sibling, subdirectory,
 * arbitrary checkout, or a path reached by resolving a user's symlink. */
const versionedBotRoot = /^(\/.*\/versions\/)[0-9a-f]{40}(\/bots\/[^/]+)$/;

/** True if `p` resolves (via realpath) to the user's home dir. Used to exclude
 *  $HOME — including a symlinked/aliased home or a different textual form — from
 *  the session-workingDir back-fill, so a sibling bot never inherits the home dir.
 *  Falls back to a string compare if realpath can't resolve (e.g. transient race). */
export function resolvesToHome(p: string): boolean {
  try { return realpathSync(p) === realpathSync(homedir()); }
  catch { return p === homedir(); }
}

// Caller has established this is an ordinary cold start. Resolve via the
// normal unpinned lookup without mutating either copy of the previous cwd.
export function resolveColdDefault(ds: DaemonSession, lookup: (ds: DaemonSession) => string): string | undefined {
  const { workingDir: saved, workingDirSource: origin } = ds.session;
  if (!saved || origin === 'pinned') return undefined;
  const previous = origin === undefined ? versionedBotRoot.exec(saved) : undefined;
  if (origin !== 'bot-default' && !previous) return undefined;
  const current = lookup({ ...ds, workingDir: undefined });
  if (!current || resolvesToHome(current)) return undefined;
  if (origin === 'bot-default') return current;
  const next = versionedBotRoot.exec(current);
  if (!previous || !next || previous[1] !== next[1] || previous[2] !== next[2]) return undefined;
  if (saved.split('/').some(part => part === '.' || part === '..')) return undefined;
  return current;
}
