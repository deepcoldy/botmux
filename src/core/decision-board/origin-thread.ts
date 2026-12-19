/**
 * 决策看板按「原话题（Origin Thread）」分组的共享纯契约：不碰磁盘、网络和 DOM，
 * 供飞书任务看板卡片（card.ts）与 Dashboard Web 决策看板（decision-board-model.ts / page）共用。
 *
 * 严格遵守浏览器导入边界：仅 type-import 模型与语言类型，仅值导入纯函数模块 overview.ts。
 */
import type { Locale } from '../../i18n/types.js';
import type { BoardLinkKind, BoardState } from './model.js';
import { effectiveParents } from './overview.js';

/** 未关联任何有效话题链接时的聚合分组键。 */
export const UNBOUND_ORIGIN_THREAD_KEY = '__unbound__' as const;

/** 合法飞书话题关联 ref 格式：`oc_<chatId>/omt_<threadId>`（与 model.ts LINK_REF_PATTERNS.thread 一致）。 */
export const BOARD_THREAD_REF_PATTERN = /^(oc_[A-Za-z0-9_-]{1,128})\/(omt_[A-Za-z0-9_-]{1,128})$/;

export interface ParsedBoardThreadRef {
  ref: string;
  chatId: string;
  threadId: string;
}

export interface OriginThreadLink {
  kind: BoardLinkKind;
  ref: string;
  label?: string;
  /** 可选：服务端已渲染的直达链接（Dashboard RenderedLink 携带）。 */
  url?: string;
}

export interface OriginThreadParentRef {
  seq: number;
  title: string;
}

export interface OriginThreadItemInput {
  seq: number;
  parentSeq?: number;
  title: string;
  state: BoardState;
  links: readonly OriginThreadLink[];
  /** 列表被筛选掉上级时，服务端带回的上级引用（用于孤儿子项回退组标题）。 */
  parent?: OriginThreadParentRef;
  /** 前向兼容字段：显式原话题 ref（`oc_.../omt_...`）。 */
  originThread?: string;
  /** 前向兼容字段：显式原话题标题。 */
  originThreadTitle?: string;
}

export type OriginThreadSource = 'explicit' | 'steward_link' | 'inherited' | 'first_thread_link';

export interface ResolvedOriginThread extends ParsedBoardThreadRef {
  source: OriginThreadSource;
  /** 该话题是否落在当前管家群（stewardChatId）。 */
  isStewardChat: boolean;
  /** 命中该 ref 的关联对象（用于读取 label / url）。 */
  link?: OriginThreadLink;
}

export interface OriginThreadGroup<T> {
  /** 规范化聚合键：`oc_.../omt_...` 或 `UNBOUND_ORIGIN_THREAD_KEY`。 */
  key: string;
  /** true 表示组内事项均无可用原话题链接。 */
  unbound: boolean;
  chatId?: string;
  threadId?: string;
  isStewardChat: boolean;
  /** 组内任一匹配链接已携带的直达 URL（如有）。 */
  url?: string;
  /** 派生后的人类可读原话题标题（自动过滤「管家群对话」等泛化占位标签）。 */
  title: string;
  /** 属于该原话题的事项列表，保持调用方输入顺序。 */
  items: T[];
}

export interface GroupByOriginThreadOptions {
  /** 管家群 chatId（用于优先识别管家群原话题、区分派发执行话题）。 */
  stewardChatId?: string;
  locale?: Locale;
}

const GENERIC_ORIGIN_THREAD_LABELS: ReadonlySet<string> = new Set([
  '管家群对话',
  '管家对话',
  '管家群',
  '管家主话题',
  '主话题',
  '主对话',
  '原话题',
  '原对话',
  '来源话题',
  '来源对话',
  '话题',
  '对话',
  'thread',
  'topic',
  'main topic',
  'main thread',
  'original',
  'original topic',
  'original thread',
  'source topic',
  'source thread',
  'steward',
  'steward chat',
  'steward topic',
  'steward thread',
]);

function collapseWhitespace(raw: string): string {
  return raw.replace(/\s+/g, ' ').trim();
}

/** 解析并校验 `oc_.../omt_...` 话题引用；不合法返回 undefined。 */
export function parseBoardThreadRef(ref: string | undefined): ParsedBoardThreadRef | undefined {
  if (!ref) return undefined;
  const trimmed = ref.trim();
  const match = BOARD_THREAD_REF_PATTERN.exec(trimmed);
  if (!match) return undefined;
  return { ref: trimmed, chatId: match[1]!, threadId: match[2]! };
}

/**
 * 判断话题标签是否属于无区分度的泛化占位文案（如 `boardSyncHook` / 预置规则模板写入的「管家群对话」）。
 * 被判定为泛化标签时，组标题派生会跳过它并回退到顶级父项标题，避免多个原话题全部同名。
 */
export function isGenericOriginThreadLabel(label: string | undefined): boolean {
  if (!label) return true;
  const normalized = collapseWhitespace(label).toLowerCase();
  if (!normalized) return true;
  if (/^\d+$/.test(normalized)) return true;
  return GENERIC_ORIGIN_THREAD_LABELS.has(normalized);
}

function validThreadLinks(links: readonly OriginThreadLink[]): Array<{ link: OriginThreadLink; parsed: ParsedBoardThreadRef }> {
  const seen = new Set<string>();
  const out: Array<{ link: OriginThreadLink; parsed: ParsedBoardThreadRef }> = [];
  for (const link of links) {
    if (link.kind !== 'thread') continue;
    const parsed = parseBoardThreadRef(link.ref);
    if (!parsed || seen.has(parsed.ref)) continue;
    seen.add(parsed.ref);
    out.push({ link, parsed });
  }
  return out;
}

/**
 * 解析单个事项的直接原话题（不沿父链继承）：
 *   1. 显式 `originThread`（合法 `oc_.../omt_...`）；
 *   2. 传入 `stewardChatId` 时，取 `links` 中第一条 `chatId === stewardChatId` 的合法 `thread` 链接；
 *   3. 回退取 `links` 中第一条合法 `thread` 链接。
 */
export function resolveDirectOriginThread(
  item: Pick<OriginThreadItemInput, 'links' | 'originThread'>,
  stewardChatId?: string,
): ResolvedOriginThread | undefined {
  const threads = validThreadLinks(item.links);
  const explicit = parseBoardThreadRef(item.originThread);
  if (explicit) {
    const matched = threads.find(t => t.parsed.ref === explicit.ref);
    return {
      ...explicit,
      source: 'explicit',
      isStewardChat: !!stewardChatId && explicit.chatId === stewardChatId,
      ...(matched ? { link: matched.link } : {}),
    };
  }
  if (stewardChatId) {
    const stewardThread = threads.find(t => t.parsed.chatId === stewardChatId);
    if (stewardThread) {
      return {
        ...stewardThread.parsed,
        source: 'steward_link',
        isStewardChat: true,
        link: stewardThread.link,
      };
    }
  }
  const first = threads[0];
  if (!first) return undefined;
  return {
    ...first.parsed,
    source: 'first_thread_link',
    isStewardChat: !!stewardChatId && first.parsed.chatId === stewardChatId,
    link: first.link,
  };
}

/**
 * 批量解析事项的原话题映射（支持沿 `parentSeq` 无环继承）：
 * - 当事项自身已有 `explicit` 或 `steward_link` 原话题时直接采用，不被祖先覆盖；
 * - 否则沿父链向上查找：若存在 `explicit` / `steward_link` 祖先，优先继承最近的该类祖先
 *   （即使中间隔着 `first_thread_link`）；
 * - 若父链上没有 `explicit` / `steward_link` 祖先，则继承最近的有原话题的祖先（包含非管家群的
 *   `first_thread_link`），即使子任务自身挂着派发执行话题（`first_thread_link`）也不拆成新原话题；
 * - 没有任何祖先原话题时才回退到自身话题；父链环路由 `effectiveParents` 打断。
 */
export function resolveOriginThreadMap<T extends OriginThreadItemInput>(
  items: readonly T[],
  options: { stewardChatId?: string } = {},
): Map<number, ResolvedOriginThread> {
  const { stewardChatId } = options;
  const parentOf = effectiveParents(items);
  const direct = new Map<number, ResolvedOriginThread | undefined>();
  for (const item of items) {
    direct.set(item.seq, resolveDirectOriginThread(item, stewardChatId));
  }

  const resolved = new Map<number, ResolvedOriginThread>();
  for (const item of items) {
    const own = direct.get(item.seq);
    if (own && (own.source === 'explicit' || own.source === 'steward_link')) {
      resolved.set(item.seq, own);
      continue;
    }
    let inherited: ResolvedOriginThread | undefined;
    for (let p = parentOf.get(item.seq); p !== undefined; p = parentOf.get(p)) {
      const ancestor = direct.get(p);
      if (!ancestor) continue;
      if (ancestor.source === 'explicit' || ancestor.source === 'steward_link') {
        inherited = { ...ancestor, source: 'inherited' };
        break;
      }
      if (!inherited) {
        inherited = { ...ancestor, source: 'inherited' };
      }
    }
    const chosen = inherited ?? own;
    if (chosen) resolved.set(item.seq, chosen);
  }
  return resolved;
}

function shortThreadFallback(threadId: string): string {
  return threadId.length > 16 ? `${threadId.slice(0, 15)}…` : threadId;
}

/**
 * 派生原话题分组的人类可读标题，避免多组同时显示「管家群对话」：
 *   1. 未绑定分组 → 本地化「未关联原话题 / No original topic」；
 *   2. 组内任一顶层项（优先最小 seq）或成员的显式 `originThreadTitle`；
 *   3. 匹配原话题链接上的非泛化 `label`（排除「管家群对话」「thread」等占位文案，顶层项优先）；
 *   4. 组内顶级父项（无组内上级）中编号最小者的 `title`；
 *   5. 若组内均为上级已被筛掉的孤儿子项，且具备 `parent.title`，取编号最小孤儿的 `parent.title`；
 *   6. 组内编号最小事项的 `title`；
 *   7. 最终兜底：缩略 `threadId`。
 */
export function resolveOriginThreadTitle(
  groupItems: readonly OriginThreadItemInput[],
  origin: Pick<ResolvedOriginThread, 'ref' | 'threadId'> | undefined,
  locale: Locale = 'zh',
): string {
  if (!origin) return locale === 'en' ? 'No original topic' : '未关联原话题';

  const parentOf = effectiveParents(groupItems);
  const bySeqAsc = [...groupItems].sort((a, b) => a.seq - b.seq);
  const roots = bySeqAsc.filter(item => !parentOf.has(item.seq));
  const prioritized = roots.length ? [...roots, ...bySeqAsc.filter(item => parentOf.has(item.seq))] : bySeqAsc;

  for (const item of prioritized) {
    const explicitTitle = item.originThreadTitle ? collapseWhitespace(item.originThreadTitle) : '';
    if (explicitTitle) return explicitTitle;
  }

  for (const item of prioritized) {
    const matched = validThreadLinks(item.links).find(t => t.parsed.ref === origin.ref);
    if (matched && !isGenericOriginThreadLabel(matched.link.label)) {
      return collapseWhitespace(matched.link.label!);
    }
  }

  // 若顶层项本身无外部上级（真正的根任务），优先用其标题。
  const trueRoots = roots.filter(item => item.parentSeq === undefined);
  for (const item of trueRoots) {
    const title = collapseWhitespace(item.title);
    if (title) return title;
  }

  // 若列表因筛选只剩下某大任务的子任务，优先用服务端带回的 parent.title。
  for (const item of roots) {
    const parentTitle = item.parent?.title ? collapseWhitespace(item.parent.title) : '';
    if (parentTitle) return parentTitle;
  }

  for (const item of prioritized) {
    const title = collapseWhitespace(item.title);
    if (title) return title;
  }

  return shortThreadFallback(origin.threadId);
}

/**
 * 将已排序的事项列表按规范化「原话题」分组：
 * - 分组顺序保留各组首个事项在输入列表中的首次出现顺序；
 * - 未绑定原话题的分组（`UNBOUND_ORIGIN_THREAD_KEY`）固定排在最后；
 * - 组内事项严格保持调用方输入顺序（Web 端可直接传给 `nestBoardList(group.items)`）。
 */
export function groupItemsByOriginThread<T extends OriginThreadItemInput>(
  items: readonly T[],
  options: GroupByOriginThreadOptions = {},
): Array<OriginThreadGroup<T>> {
  const { stewardChatId, locale = 'zh' } = options;
  const originMap = resolveOriginThreadMap(items, { stewardChatId });
  const buckets = new Map<string, { origin?: ResolvedOriginThread; items: T[]; url?: string }>();

  for (const item of items) {
    const origin = originMap.get(item.seq);
    const key = origin?.ref ?? UNBOUND_ORIGIN_THREAD_KEY;
    let bucket = buckets.get(key);
    if (!bucket) {
      bucket = { origin, items: [] };
      buckets.set(key, bucket);
    }
    bucket.items.push(item);
    if (origin && !bucket.url) {
      const matched = validThreadLinks(item.links).find(t => t.parsed.ref === origin.ref);
      const url = matched?.link.url ?? origin.link?.url;
      if (url) bucket.url = url;
    }
  }

  const orderedKeys = [...buckets.keys()].filter(k => k !== UNBOUND_ORIGIN_THREAD_KEY);
  if (buckets.has(UNBOUND_ORIGIN_THREAD_KEY)) orderedKeys.push(UNBOUND_ORIGIN_THREAD_KEY);

  return orderedKeys.map(key => {
    const bucket = buckets.get(key)!;
    const origin = bucket.origin;
    const unbound = key === UNBOUND_ORIGIN_THREAD_KEY || !origin;
    return {
      key,
      unbound,
      ...(origin ? { chatId: origin.chatId, threadId: origin.threadId } : {}),
      isStewardChat: origin?.isStewardChat ?? false,
      ...(bucket.url ? { url: bucket.url } : {}),
      title: resolveOriginThreadTitle(bucket.items, unbound ? undefined : origin, locale),
      items: bucket.items,
    };
  });
}

/**
 * 过滤掉与当前分组原话题重复的 `thread` 链接，仅保留其余去重后的有效 `thread` 链接（如派发执行话题）。
 * 用于在「按原话题分组」视图中避免每行重复展示组头已给出的原话题链接，节省飞书卡片空间。
 */
export function filterNonOriginThreadLinks<L extends OriginThreadLink>(
  links: readonly L[],
  originRef: string | undefined,
): L[] {
  const normalizedOrigin = originRef && originRef !== UNBOUND_ORIGIN_THREAD_KEY
    ? parseBoardThreadRef(originRef)?.ref
    : undefined;
  const seen = new Set<string>();
  const out: L[] = [];
  for (const link of links) {
    if (link.kind !== 'thread') continue;
    const parsed = parseBoardThreadRef(link.ref);
    if (!parsed || parsed.ref === normalizedOrigin || seen.has(parsed.ref)) continue;
    seen.add(parsed.ref);
    out.push(link);
  }
  return out;
}
