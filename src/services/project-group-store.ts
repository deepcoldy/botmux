import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { atomicWriteFileSync } from '../utils/atomic-write.js';
import { withFileLock } from '../utils/file-lock.js';

export const PROJECT_GROUP_STORE_FILE = 'project-groups.json';

export type ProjectGroupStatus = 'active' | 'paused' | 'completed';
export type ProjectWorkstreamStatus = 'pending' | 'in_progress' | 'blocked' | 'completed' | 'failed';

export interface ProjectWorkstream {
  dispatchRoot: string;
  /** Imported association metadata, not business completion. Missing on legacy
   * dispatch rows; never turn a closed/moved CLI into a completed task. */
  attachment?: {
    sourceSessionId: string;
    sourceLarkAppId: string;
    revision: number;
    routeRevision?: number;
    source?: 'relay' | 'bind' | 'adopt' | 'resume_import' | 'fork' | 'manual';
    state: 'pending' | 'active' | 'moved' | 'closed' | 'unknown';
    reportCapability: 'verified' | 'manual' | 'unavailable';
  };
  threadId?: string;
  title: string;
  purpose: string;
  owners: string[];
  status: ProjectWorkstreamStatus;
  progress: number;
  remaining?: string;
  lastReport?: string;
  blocker?: string;
  createdAt: string;
  updatedAt: string;
}

export interface ProjectMilestone {
  content: string;
  createdAt: string;
}

export interface ProjectGroupState {
  schemaVersion: 1;
  revision: number;
  chatId: string;
  larkAppId: string;
  coordinatorSessionId: string;
  title: string;
  goal: string;
  phase: string;
  focus: string;
  status: ProjectGroupStatus;
  manualProgress?: number;
  remaining?: string;
  blockers: string[];
  workstreams: ProjectWorkstream[];
  milestones: ProjectMilestone[];
  nextMilestone?: string;
  card?: {
    messageId: string;
    pinned: boolean;
    updatedAt: string;
    /** Business state committed by a producer that leaves publication to sync. */
    refreshPending?: true;
    /** Only newly sent cards awaiting pin confirmation are eligible for repair. */
    pinRetryAt?: number;
  };
  createdAt: string;
  updatedAt: string;
}

interface ProjectGroupRegistry {
  schemaVersion: 1;
  projects: Record<string, ProjectGroupState>;
}

function storePath(dataDir: string): string {
  return join(dataDir, PROJECT_GROUP_STORE_FILE);
}

function emptyRegistry(): ProjectGroupRegistry {
  return { schemaVersion: 1, projects: {} };
}

function readRegistry(path: string): ProjectGroupRegistry {
  if (!existsSync(path)) return emptyRegistry();
  const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'));
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`${PROJECT_GROUP_STORE_FILE} must contain an object`);
  }
  const raw = parsed as Partial<ProjectGroupRegistry>;
  if (raw.schemaVersion !== 1 || !raw.projects || typeof raw.projects !== 'object' || Array.isArray(raw.projects)) {
    throw new Error(`${PROJECT_GROUP_STORE_FILE} has an unsupported schema`);
  }
  return raw as ProjectGroupRegistry;
}

function writeRegistry(path: string, registry: ProjectGroupRegistry): void {
  atomicWriteFileSync(path, JSON.stringify(registry, null, 2), {
    mode: 0o600,
    followTargetSymlink: false,
  });
}

export function readProjectGroup(dataDir: string, chatId: string): ProjectGroupState | undefined {
  return readRegistry(storePath(dataDir)).projects[chatId];
}

export function listProjectGroups(dataDir: string): ProjectGroupState[] {
  return Object.values(readRegistry(storePath(dataDir)).projects).map(project => structuredClone(project));
}

export async function mutateProjectGroup(
  dataDir: string,
  chatId: string,
  mutate: (current: ProjectGroupState | undefined) => ProjectGroupState | undefined | Promise<ProjectGroupState | undefined>,
): Promise<ProjectGroupState | undefined> {
  const path = storePath(dataDir);
  let result: ProjectGroupState | undefined;
  await withFileLock(path, async () => {
    const registry = readRegistry(path);
    const current = registry.projects[chatId];
    const next = await mutate(current ? structuredClone(current) : undefined);
    if (next === undefined) {
      delete registry.projects[chatId];
      result = undefined;
    } else {
      registry.projects[chatId] = next;
      result = structuredClone(next);
    }
    writeRegistry(path, registry);
  });
  return result;
}

export function isVisibleProjectWorkstream(item: ProjectWorkstream): boolean {
  return item.attachment?.state !== 'moved';
}

export function visibleProjectWorkstreams(project: ProjectGroupState): ProjectWorkstream[] {
  return project.workstreams.filter(isVisibleProjectWorkstream);
}

export function projectOverallProgress(project: ProjectGroupState): number {
  if (project.manualProgress !== undefined) return project.manualProgress;
  const visible = visibleProjectWorkstreams(project);
  if (visible.length === 0) return project.status === 'completed' ? 100 : 0;
  const total = visible.reduce((sum, item) => sum + item.progress, 0);
  return Math.round(total / visible.length);
}

export const PROJECT_TITLE_MAX_LENGTH = 80;
const TASK_TITLE_MARKER_RE = /\s*\[task:[a-f0-9]{32}\]\s*$/i;

/** 仅对群内展示隐藏任务标记。只有达到存储上限时，尾部未闭合的编号才可能由截断产生。 */
export function projectTitleWithoutTaskMarker(title: string): string {
  if (title.length === PROJECT_TITLE_MAX_LENGTH) {
    const fragment = /\[task:[a-f0-9]{1,32}$/i.exec(title);
    if (fragment) return title.slice(0, fragment.index).trim();
  }
  return title.replace(TASK_TITLE_MARKER_RE, '').trim();
}

export function projectRemainingSummary(project: ProjectGroupState): string {
  if (project.remaining?.trim()) return project.remaining.trim();
  const visible = visibleProjectWorkstreams(project);
  if (visible.length === 0) return project.status === 'completed' ? '无' : '待拆解';
  const pending = visible.filter(item => item.status !== 'completed').length;
  return pending === 0 ? '无' : `${pending} 个子任务`;
}
