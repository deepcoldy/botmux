/**
 * Codex rollout 里 `type === 'compacted'` 条目的增量计数与边界身份。
 *
 * 为什么不放进 cost-calculator 的 `foldCodexLine`：Codex 的用量读取会在已跟踪的
 * 源偏移处重放一个有界窗口，并且每次窗口都从全新的聚合开始（见 cost-calculator
 * 的 `scanFromWindow`）——对「最新快照」这类 latest-wins 指标无害，对计数却会把窗口
 * 之前的压缩次数丢掉。所以这里单独维护一个按文件的游标：已计数的字节前沿 + 计数，
 * 文件只追加就从前沿继续，被替换/截断才重扫。
 *
 * 只数 `compacted`，不数 `event_msg/context_compacted`：同一次压缩两个条目都会写，
 * 一起数会翻倍。每条 boundary 同时保留原生 uuid/id/timestamp；缺失时留下 undefined，
 * 让上层 fail-open，而不是把无法证明连续的 transcript 当成同一代。
 *
 * 叶子模块：只依赖 node:fs 与 jsonl-cursor。
 */
import { statSync } from 'node:fs';
import { hashFilePrefix } from './file-prefix-hash.js';
import { scanJsonlFromOffset } from './jsonl-cursor.js';

export interface CodexCompactionObservation {
  count: number;
  boundaries: Array<string | undefined>;
}

interface CompactionCursor {
  dev: number;
  ino: number;
  /** 最后一个完整行之后的字节偏移（只前进，不回退）。 */
  offset: number;
  /** Exact consumed-prefix hash required by fresh boundary-identity reads. */
  prefixHash?: string;
  /** offset 之前（含）已确认的 compacted 条目数。 */
  count: number;
  /** 完整行中的原生 boundary 身份，与 count 一一对应。 */
  boundaries: Array<string | undefined>;
  /** 写到一半、还没有换行的尾行是否已经是一条完整的 compacted 记录（预览，不进 count）。 */
  tailCounts: boolean;
  tailBoundaryId?: string;
  mtimeMs: number;
  size: number;
}

const CURSOR_MAX_ENTRIES = 512;
const cursors = new Map<string, CompactionCursor>();

export function __resetCodexCompactionCountForTest(): void {
  cursors.clear();
}

function compactedBoundary(line: string): { matched: boolean; id?: string } {
  // 先做廉价的子串过滤：compacted 条目往往带很长的 replacement_history，
  // 其余绝大多数行不含这个词，不必 JSON.parse。命中后再解析确认是顶层 type。
  if (!line.includes('"compacted"')) return { matched: false };
  try {
    const entry = JSON.parse(line);
    if (entry?.type !== 'compacted') return { matched: false };
    for (const key of ['uuid', 'id', 'timestamp'] as const) {
      const value = entry[key];
      if (typeof value === 'string' && value.trim()) return { matched: true, id: value };
    }
    return { matched: true };
  } catch {
    return { matched: false };
  }
}

function remember(path: string, cursor: CompactionCursor): void {
  if (cursors.size >= CURSOR_MAX_ENTRIES && !cursors.has(path)) {
    const oldest = cursors.keys().next().value;
    if (oldest !== undefined) cursors.delete(oldest);
  }
  cursors.set(path, cursor);
}

function withTail(cursor: CompactionCursor): CodexCompactionObservation {
  return {
    count: cursor.count + (cursor.tailCounts ? 1 : 0),
    boundaries: cursor.tailCounts
      ? [...cursor.boundaries, cursor.tailBoundaryId]
      : [...cursor.boundaries],
  };
}

/**
 * 返回 rollout 的 compacted 计数及每条 boundary 的原生身份；读不到或不可信时返回
 * null（调用方据此省略，不要当 0 用）。
 *
 * `maxColdScanBytes`：没有可复用游标（冷启动 / 文件被替换）时，超过这个大小的文件不扫，
 * 返回 null——和用量读取对超大 rollout 的保护一致。已有游标时从前沿继续追加部分，不受此限。
 */
export function readCodexCompactionObservation(
  path: string,
  opts: { maxColdScanBytes: number; fresh?: boolean },
): CodexCompactionObservation | null {
  let st;
  try {
    st = statSync(path);
  } catch {
    cursors.delete(path);
    return null;
  }
  if (!st.isFile()) {
    cursors.delete(path);
    return null;
  }

  const prior = cursors.get(path);
  const reusable = prior !== undefined
    && prior.dev === st.dev
    && prior.ino === st.ino
    && st.size >= prior.offset
    && (!opts.fresh || hashFilePrefix(path, prior.offset, prior) === prior.prefixHash);
  if (reusable && !opts.fresh && prior.size === st.size && prior.mtimeMs === st.mtimeMs) {
    return withTail(prior);
  }
  if (!reusable && st.size > opts.maxColdScanBytes) {
    cursors.delete(path);
    return null;
  }

  let count = reusable ? prior.count : 0;
  const boundaries = reusable ? [...prior.boundaries] : [];
  const fromOffset = reusable ? prior.offset : 0;
  let scanError = false;
  const scanned = scanJsonlFromOffset(path, fromOffset, {
    endOffset: st.size,
    onLine: (line) => {
      const boundary = compactedBoundary(line);
      if (boundary.matched) {
        count++;
        boundaries.push(boundary.id);
      }
    },
    onError: () => { scanError = true; },
  });
  if (!scanned || scanError) {
    cursors.delete(path);
    return null;
  }

  const tail = scanned.pendingTail.trim();
  const tailBoundary = tail.length > 0 ? compactedBoundary(tail) : { matched: false };
  const prefixHash = opts.fresh
    ? hashFilePrefix(path, scanned.newOffset, st)
    : reusable
      ? prior.prefixHash
      : undefined;
  if (opts.fresh && !prefixHash) {
    cursors.delete(path);
    return null;
  }
  remember(path, {
    dev: st.dev,
    ino: st.ino,
    offset: scanned.newOffset,
    ...(prefixHash ? { prefixHash } : {}),
    count,
    boundaries,
    tailCounts: tailBoundary.matched,
    ...(tailBoundary.id !== undefined ? { tailBoundaryId: tailBoundary.id } : {}),
    mtimeMs: st.mtimeMs,
    size: st.size,
  });
  return withTail(cursors.get(path)!);
}

/** Compatibility wrapper for callers that only need the count. */
export function readCodexCompactionCount(
  path: string,
  opts: { maxColdScanBytes: number; fresh?: boolean },
): number | null {
  return readCodexCompactionObservation(path, opts)?.count ?? null;
}
