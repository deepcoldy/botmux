/**
 * Secretary v2：把群里任务的整体状态写成群名前缀（【进行中 1/2】/【等你决定】/【待验收】/【已完成】）。
 *
 * 纯函数部分只看总账；真正改名由宿主在 host.ts 里调用，不经过模型。
 * 只认、只改自己加的前缀：成员手动起的群名主体原样保留。
 */
import { join } from 'node:path';
import { readJsonStrict, withDirLock, writeJsonAtomic } from './fs-atomic.js';
import type { SecretaryStateFile, SecretaryTask } from './types.js';

export const GROUP_TITLE_MAX_CHARS = 50;
export const GROUP_TITLE_FILE = 'group-titles.json';

export type GroupTitleLabel = '等你决定' | '待验收' | '已完成' | `进行中 ${number}/${number}`;

const STATUS_PREFIX_RE = /^【(?:进行中 \d+\/\d+|等你决定|待验收|已完成)】\s*/;

/** 群（含其下话题）当前活跃任务的整体状态；没有活跃任务返回 null。 */
export function groupTitleLabel(state: SecretaryStateFile, chatId: string): GroupTitleLabel | null {
  const tasks: SecretaryTask[] = [];
  for (const node of Object.values(state.nodes)) {
    if (node.archived || node.chatId !== chatId || (node.kind !== 'group' && node.kind !== 'topic')) continue;
    tasks.push(...node.tasks);
  }
  if (tasks.length === 0) return null;
  if (tasks.some(t => t.status === 'waiting_you')) return '等你决定';
  const delivered = tasks.filter(t => t.status === 'delivered').length;
  if (delivered === tasks.length) return '待验收';
  return `进行中 ${delivered}/${tasks.length}`;
}

/** 去掉本功能加过的状态前缀；别的【…】开头（成员自己写的）不动。 */
export function stripStatusPrefix(name: string): string {
  return name.replace(STATUS_PREFIX_RE, '');
}

/** 给群名主体加上状态前缀，按字符（不是 UTF-16 码元）截断到群名上限。 */
export function withStatusPrefix(name: string, label: GroupTitleLabel): string {
  const prefix = `【${label}】`;
  const base = Array.from(stripStatusPrefix(name).trim());
  const room = Math.max(0, GROUP_TITLE_MAX_CHARS - Array.from(prefix).length);
  return prefix + base.slice(0, room).join('');
}

export interface GroupTitleRecord {
  /** 上次成功写上去的完整群名。 */
  title: string;
  label: GroupTitleLabel;
  updatedAt: string;
  /** 没有改名权限等不可重试的失败：同一状态不再重试，状态变了再试。 */
  blocked?: boolean;
}

export interface GroupTitlesFile {
  version: 1;
  groups: Record<string, GroupTitleRecord>;
}

export function loadGroupTitles(boardDir: string): GroupTitlesFile {
  try {
    const raw = readJsonStrict<GroupTitlesFile>(join(boardDir, GROUP_TITLE_FILE));
    if (raw && raw.version === 1 && raw.groups && typeof raw.groups === 'object') return raw;
  } catch { /* 损坏按空处理：最坏多改一次名 */ }
  return { version: 1, groups: {} };
}

export function saveGroupTitles(boardDir: string, file: GroupTitlesFile): void {
  writeJsonAtomic(join(boardDir, GROUP_TITLE_FILE), file);
}

/** 在 board 锁内重读并按 chat 合并，避免整文件覆盖抹掉其它群刚写入的记录。 */
export function mergeGroupTitles(boardDir: string, updates: ReadonlyMap<string, GroupTitleRecord>): void {
  if (updates.size === 0) return;
  withDirLock(boardDir, () => {
    const latest = loadGroupTitles(boardDir);
    for (const [chatId, record] of updates) latest.groups[chatId] = record;
    saveGroupTitles(boardDir, latest);
  });
}

/** 默认开；设 BOTMUX_SECRETARY_GROUP_TITLE=off（或 0/false）关闭。 */
export function groupTitleEnabledFromEnv(env: NodeJS.ProcessEnv = process.env): boolean {
  const v = (env.BOTMUX_SECRETARY_GROUP_TITLE ?? '').trim().toLowerCase();
  return !(v === 'off' || v === '0' || v === 'false' || v === 'no');
}

/**
 * 本轮该把群名改成什么。返回 null 表示不动：
 * - 群里从没有过活跃任务（也没被本功能管过）；
 * - 状态和上次写上去的一样；
 * - 状态和上次写上去的一样；
 * - 上次因权限等原因写不上去，且状态没变。
 * 记录丢失时，当前群名上的本功能前缀仍证明它被管理过：活跃任务清空后应收尾为已完成。
 */
export function desiredGroupTitleLabel(
  state: SecretaryStateFile,
  chatId: string,
  record: GroupTitleRecord | undefined,
  currentName?: string,
): GroupTitleLabel | null {
  const live = groupTitleLabel(state, chatId);
  const hasManagedPrefix = currentName !== undefined && stripStatusPrefix(currentName) !== currentName;
  const label: GroupTitleLabel | null = live ?? (record || hasManagedPrefix ? '已完成' : null);
  if (!label) return null;
  if (record && record.label === label) return null;
  return label;
}
