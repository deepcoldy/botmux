/**
 * 决策看板的持久层：`<dataDir>/decision-board.sqlite`，整机一个文件，按 app_id（管家 bot 的
 * larkAppId）分区；附图按 sha256 存在 `<dataDir>/decision-board/<app_id>/files/`。
 *
 * 写法照 grants.sqlite：WAL + busy_timeout，建表与版本判定在同一把写锁里。只有管家 bot
 * 自己的 daemon 会打开它（Dashboard 与 CLI 都经 daemon IPC），所以同一 app_id 的写入天然
 * 串行；多个管家 daemon 共用文件时由 SQLite 事务串行化。
 *
 * 第一次有人用看板时才打开 / 创建（见 decision-board/service.ts 的懒加载），没开管家的
 * 机器磁盘上不多任何文件。
 *
 * 不清理附件、不限历史条数：看板是给人读的台账，规模由人维护的事项数决定（几十到几百项）。
 */
import { createHash, randomUUID } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { openDatabaseSyncOrThrow, type DatabaseSyncLike, type StatementLike } from './sqlite-compat.js';
import type { Locale } from '../i18n/types.js';
import { DRAFT_ASK_KEY_RE, decisionAskKey, draftAskKey, isCurrentDraftAskKey } from '../core/decision-board/ask-key.js';
import { boardDraftContentFingerprint, boardSubtreeFingerprint } from '../core/decision-board/fingerprint.js';
import { BOARD_EXPLAINER_EXT, boardFileKind } from '../core/decision-board/files.js';
import {
  BOARD_LIMITS,
  BOARD_STATE_LABELS,
  CHAT_REF_PATTERN,
  type BoardActor,
  type BatchSource,
  type BoardBatch,
  type BoardChatCheck,
  type BoardDecision,
  type BoardDraft,
  type BoardEvent,
  type BoardEventKind,
  type BoardFile,
  type BoardItem,
  type BoardLink,
  type BoardOption,
  type BoardState,
  type BoardStep,
  type BoardStepUpdate,
  type BoardUnlink,
  type BoardView,
  applyBoardStepUpdates,
  boardStepsFromJson,
  isBoardState,
  isInstantBatchSource,
  normalizeBoardSteps,
  stateInView,
} from '../core/decision-board/model.js';
import {
  appendKey,
  closePrRefs,
  hintRestsOnPrs,
  closeWhenFromJson,
  dependsOnFromJson,
  evaluateHints,
  formatCloseWhen,
  hintEventText,
  hintFromJson,
  isEndedState,
  keyListFromJson,
  pickHint,
  type HintFacts,
} from '../core/decision-board/hints.js';
import type { BoardCloseWhen, BoardHint } from '../core/decision-board/model.js';
import { BOARD_TREE_MAX_DEPTH, boardChildStats, effectiveParents, subtreeLatest, type ChildStats } from '../core/decision-board/overview.js';
import { parseBoardThreadRef, resolveOriginThreadMap } from '../core/decision-board/origin-thread.js';

export const decisionBoardDbPath = (dataDir: string): string => join(dataDir, 'decision-board.sqlite');
export const decisionBoardFilesDir = (dataDir: string, appId: string): string =>
  join(dataDir, 'decision-board', appId, 'files');

// v2：board_links.ord（#2282）；v3：board_files.ord。高版本库 fail-closed（见 open），
// 所以降级到旧构建时看板会明确报错打不开，而不是读写一个结构对不上的库。
// 群关联的四列（board_items.primary_chat / no_chat_reason、board_links.chat_check / chat_name）都可空、
// 没有默认值约束，旧构建的 SELECT * 与显式列 INSERT 照常工作，所以不升版本号：回滚到旧构建
// 看板仍能打开。补列见 migrateChatColumns，回滚期间旧构建留下的不一致见 healChatFields。
// 「自动发现可以关的项」的六列（board_items.close_when / depends_on / next_check_at / hint_json /
// hint_notified / hint_dismissed）同理：都可空，存量行全是 NULL = 没写条件、没有提示，不升版本号。
// 补列见 migrateHintColumns。「子任务提醒」的 board_items.task_notified 同理；父子任务的 parent_seq 和「在等谁」的
// waiting_on 也一样（存量全是 NULL = 没有上级、没写在等谁，照常显示）。
// 分步骤进度的 steps_json 同理：可空补列，存量全是 NULL = 没有显式步骤；旧构建的
// SELECT * 与显式列 INSERT 不受影响，SCHEMA_VERSION 继续保持 3。
const SCHEMA_VERSION = 3;

export interface CloseItemOptions {
  /** 可选关闭说明，trim 后最多 200 字。 */
  reason?: string;
  /** 同事务关闭全部未结束子孙；缺省只关本项。 */
  closeChildren?: boolean;
  /** Card-confirmed subtree fingerprint; checked again inside the write transaction. */
  expectedTree?: string;
}

/** 管家写入的字段补丁。undefined = 不动；null = 清空（仅可选字段）。 */
export interface ItemPatch {
  title?: string;
  key?: string;
  state?: BoardState;
  stage?: string | null;
  kind?: string | null;
  repo?: string | null;
  summary?: string | null;
  progress?: string | null;
  question?: string | null;
  options?: BoardOption[];
  recommend?: string | null;
  recommendReason?: string | null;
  links?: BoardLink[];
  /** 先删这些关联再加 links：`--unlink 旧 --link 新` 一次完成替换。只在 update 里生效。 */
  unlinks?: BoardUnlink[];
  /** 主群：写完关联后必须是这一项的 chat 关联之一。 */
  primaryChat?: string;
  /** 无群原因：写完关联后这一项不能有 chat 关联；之后加了群自动清掉。 */
  noChatReason?: string;
  /** 关闭条件；null = 去掉显式条件（回到默认）。 */
  closeWhen?: BoardCloseWhen | null;
  /** 依赖的事项编号，整组替换；空数组 = 清空。 */
  dependsOn?: number[];
  /** 下次复查时间；null = 清空。 */
  nextCheckAt?: number | null;
  /** 收起当前提示（记下它的 key，同一条提示之后不再出现）。只在 update 里生效。 */
  dismissHint?: boolean;
  /** 上级事项（挂到它下面当子任务）；null = 取消上级。 */
  parentSeq?: number | null;
  /** 在等谁；null 或空串 = 清空。 */
  waitingOn?: string | null;
  /** 显式步骤整组替换；null / 空数组 = 清空。 */
  steps?: BoardStep[] | null;
  /** 在 steps 替换后的结果上按 id / 序号 / 精确标题局部更新。 */
  stepUpdates?: BoardStepUpdate[];
  note?: string;
}

export interface ItemSummary extends BoardItem {
  links: BoardLink[];
  hasDraft: boolean;
  pendingDecisions: number;
  /** 管家在 owner 上次打开详情之后写过东西。 */
  unseen: boolean;
  /** 这一项附了几个图文说明（HTML 说明页 + 视频）；没有就不带。 */
  explainers?: number;
  /** 最近一次有人（管家或 owner）动过这一项或它的子孙：历史里最后一条非系统记录、字段更新时间里最晚的那个。 */
  lastActivityAt: number;
  /** 同上，只看这一项自己（复查时间之后有没有动过按它算，和巡检的「该看一眼」同一口径）。 */
  ownActivityAt: number;
  /** 上级事项（按整张看板算，不受视图和搜索影响）；没有上级时不带。 */
  parent?: BoardItemRef;
  /** 直接子任务的完成情况（按整张看板算）；没有子任务时不带。 */
  childStats?: ChildStats;
  /** 直接子任务引用（按编号），供列表派生分步骤进度；没有子任务时不带。 */
  children?: BoardItemRef[];
}

export type StewardBoardSnapshotView = 'all' | Exclude<BoardState, 'done' | 'closed'>;

export interface StewardBoardSnapshotResult {
  items: ItemSummary[];
  overview: {
    total: number;
    decide: number;
    accept: number;
    active: number;
    waiting: number;
    pendingDecisions: number;
    overdueChecks: number;
    staleItems: number;
    /** Total items in the requested view before applying the candidate limit. */
    matching: number;
  };
  omittedItems: number;
}

/** 页面上引用另一项时要的几个字段（上级、子任务列表）。 */
export interface BoardItemRef {
  seq: number;
  title: string;
  state: BoardState;
  stage?: string;
}

/** 已经写在暂存区里的图文说明（见 decision-board-staging.ts）：attach 时挪进 files/。 */
export interface StagedFileInput {
  path: string;
  sha256: string;
  bytes: number;
  mime: string;
  name: string;
}

interface StagedMoves {
  moved: Array<{ from: string; to: string }>;
  duplicates: string[];
}

export interface ItemDetail {
  item: BoardItem;
  links: BoardLink[];
  events: BoardEvent[];
  files: BoardFile[];
  draft?: BoardDraft;
  pendingDecisions: BoardDecision[];
  /** 见 {@link ItemSummary.lastActivityAt}、{@link ItemSummary.ownActivityAt}。 */
  lastActivityAt: number;
  ownActivityAt: number;
  parent?: BoardItemRef;
  /** 直接子任务（全部状态），按编号。 */
  children: BoardItemRef[];
  childStats?: ChildStats;
}

export interface SubmitInput {
  /** 草稿归属（Dashboard 固定为 'owner'：一张看板一份草稿，飞书侧栏与电脑上看到的是同一份）。 */
  author: string;
  /** 实际点提交的人（'local' 或 'u:<union_id>'），记进批次和历史；缺省同 author。 */
  submitter?: string;
  authorName?: string;
  nonce: string;
  /** 只提交这些项；每项带 Dashboard 看到的草稿更新时间，草稿在别的标签页被改过就拒绝。 */
  items: Array<{ seq: number; draftUpdatedAt: number; /** Card additionally pins content, not just the millisecond timestamp. */ contentHash?: string }>;
}

/** 管家会话里一项的拍板卡片：同轮原地更新，跨轮重入待拍板时沉底重发。 */
export interface BoardCardRecord {
  seq: number;
  chatId: string;
  messageId: string;
  /** 上次发出 / 更新的卡片内容指纹：没变就不 PATCH。 */
  hash: string;
  /** 这张卡发给哪一轮拍板（stateRound）；空 = 旧构建落库的记录。 */
  round?: string;
  /** 换会话补发尚未确认完成时的目标会话 id；发成且仍是当前目标、或不再需要时清空。 */
  pendingChatId?: string;
  /** 已交给飞书、但结果尚未确认的发送去重键；重启后据此回放并强制对齐实体卡。 */
  sendUuid?: string;
  /** 回调换卡已请求、但延迟 PATCH 尚未确认成功；每次请求都有独立 token，对账必须无视 hash 相等继续刷新。 */
  renderToken?: string;
  createdAt: number;
  updatedAt: number;
}

/** 卡片上点的一次决定（不经草稿）。 */
export interface CardSubmitInput {
  seq: number;
  choice?: string;
  text: string;
  /** 'u:<union_id>' 或 'owner'：记进批次和历史。 */
  submitter: string;
  authorName?: string;
  nonce: string;
  /** 在写锁里核对这一项还能按这张卡拍板（状态、选项指纹）；不能就抛 BoardError。 */
  verify(item: BoardItem): void;
}

export class BoardError extends Error {
  constructor(readonly code: string, message?: string) {
    super(message ?? code);
    this.name = 'BoardError';
  }
}

interface ItemRow {
  seq: number; item_key: string | null; title: string; state: string; stage: string | null;
  kind: string | null; repo: string | null; summary: string | null; progress: string | null;
  question: string | null; options_json: string; recommend: string | null; recommend_reason: string | null;
  rev: number; created_at: number; updated_at: number; state_at: number;
  steward_event_at: number | null; owner_seen_at: number | null;
  /** 旧库补列前读出来的行没有这两列（undefined），与 null 同样处理。 */
  primary_chat?: string | null; no_chat_reason?: string | null;
  /** 同上：补列前的旧行没有这几列。 */
  close_when?: string | null; depends_on?: string | null; next_check_at?: number | null;
  hint_json?: string | null; hint_notified?: string | null; hint_dismissed?: string | null;
  task_notified?: string | null;
  parent_seq?: number | null; waiting_on?: string | null;
  /** 补列前的旧行没有这一列（undefined），与 null 同样处理。 */
  steps_json?: string | null;
}

interface ItemSnapshotRow extends ItemRow {
  own_at: number;
  pending_n: number;
}

function rowToItem(r: ItemRow): BoardItem {
  let options: BoardOption[] = [];
  try {
    const parsed = JSON.parse(r.options_json);
    if (Array.isArray(parsed)) options = parsed as BoardOption[];
  } catch { /* 损坏的行按无选项处理 */ }
  return {
    seq: r.seq,
    ...(r.item_key ? { key: r.item_key } : {}),
    title: r.title,
    state: isBoardState(r.state) ? r.state : 'active',
    ...(r.stage ? { stage: r.stage } : {}),
    ...(r.kind ? { kind: r.kind } : {}),
    ...(r.repo ? { repo: r.repo } : {}),
    ...(r.summary ? { summary: r.summary } : {}),
    ...(r.progress ? { progress: r.progress } : {}),
    ...(r.question ? { question: r.question } : {}),
    options,
    ...(r.recommend ? { recommend: r.recommend } : {}),
    ...(r.recommend_reason ? { recommendReason: r.recommend_reason } : {}),
    rev: r.rev,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    stateAt: r.state_at,
    ...(r.steward_event_at ? { stewardEventAt: r.steward_event_at } : {}),
    ...(r.owner_seen_at ? { ownerSeenAt: r.owner_seen_at } : {}),
    ...(r.primary_chat ? { primaryChat: r.primary_chat } : {}),
    ...(r.no_chat_reason ? { noChatReason: r.no_chat_reason } : {}),
    ...withOptional('closeWhen', closeWhenFromJson(r.close_when)),
    ...withOptional('dependsOn', dependsOnFromJson(r.depends_on)),
    ...(typeof r.next_check_at === 'number' ? { nextCheckAt: r.next_check_at } : {}),
    ...withOptional('hint', hintFromJson(r.hint_json)),
    ...(typeof r.parent_seq === 'number' ? { parentSeq: r.parent_seq } : {}),
    ...(r.waiting_on ? { waitingOn: r.waiting_on } : {}),
    ...withOptional('steps', boardStepsFromJson(r.steps_json)),
  };
}

function itemRef(item: BoardItem): BoardItemRef {
  return { seq: item.seq, title: item.title, state: item.state, ...(item.stage ? { stage: item.stage } : {}) };
}

function withOptional<K extends string, V>(key: K, value: V | undefined): Partial<Record<K, V>> {
  return value === undefined ? {} : { [key]: value } as Record<K, V>;
}

function parseIds(json: string | null): string[] {
  if (!json) return [];
  try {
    const v = JSON.parse(json);
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
  } catch { return []; }
}

/** 没写 --note 时这次附件的默认历史文字。 */
function attachSummary(files: BoardFile[]): string {
  const count = (kind: string) => files.filter(f => boardFileKind(f.mime) === kind).length;
  const parts = [
    count('html') ? `说明页 ${count('html')} 个` : '',
    count('video') ? `视频 ${count('video')} 个` : '',
    count('image') ? `截图 ${count('image')} 张` : '',
  ].filter(Boolean);
  return `附了图文说明（${parts.join('、')}）`;
}

/** 每次显式步骤变更只留一条简明历史；完整步骤仍在事项字段里。 */
function stepsEditText(steps: readonly BoardStep[]): string {
  if (!steps.length) return '步骤进度：已清空';
  const done = steps.filter(step => step.status === 'done').length;
  const current = steps.find(step => step.status === 'blocked') ?? steps.find(step => step.status === 'active');
  return `步骤进度：${done}/${steps.length} 完成${current ? `；当前：${current.label}` : done === steps.length ? '；全部完成' : ''}`;
}

function checkLen(field: string, value: string | null | undefined, max: number): void {
  if (typeof value === 'string' && value.length > max) {
    throw new BoardError('field_too_long', `${field} 太长（上限 ${max} 字）`);
  }
}

const FILE_EXT: Record<string, string> = {
  'image/png': '.png', 'image/jpeg': '.jpg', 'image/gif': '.gif', 'image/webp': '.webp',
  ...BOARD_EXPLAINER_EXT,
};

/**
 * v2→v3：给 board_files 补 ord 列并回填。在 open() 的 BEGIN IMMEDIATE 里调用，所以与建表、
 * 改版本号同一把写锁，多个 daemon 同时冷启动也只迁一次。
 *   - 表不存在（全新库）：跳过，下面的 CREATE 直接建带 ord 的表；
 *   - 已有 ord 列：跳过（幂等）；
 *   - 缺列：ADD COLUMN（NOT NULL 需要默认值），再按 app_id 分区、按 (created_at, id) 从 1 编号。
 *     同毫秒的老图历史上就没有确定顺序，按 id 给一个确定序即可。
 *
 *   回填必须一次排名：附件「不清理、不限历史条数」，老图积累到上万行时，逐行 COUNT 的相关
 *   子查询是 O(n²)，迁移又卡在 open() 的写锁里，首次升级要停几秒到几十秒。窗口函数一遍
 *   ORDER BY 就是同样的序，UPDATE..FROM 把它写回。
 */
function migrateBoardFilesOrd(db: DatabaseSyncLike): void {
  const columns = db.prepare('PRAGMA table_info(board_files)').all() as Array<{ name?: unknown }>;
  if (columns.length === 0 || columns.some(c => c.name === 'ord')) return;
  db.exec('ALTER TABLE board_files ADD COLUMN ord INTEGER NOT NULL DEFAULT 0;');
  db.exec(`UPDATE board_files SET ord = t.n
    FROM (
      SELECT app_id, id, ROW_NUMBER() OVER (PARTITION BY app_id ORDER BY created_at, id) AS n
      FROM board_files
    ) t
    WHERE board_files.app_id = t.app_id AND board_files.id = t.id;`);
}

/**
 * 群关联的四列：board_items.primary_chat / no_chat_reason、board_links.chat_check / chat_name。
 * 照 migrateBoardFilesOrd 在 open() 的写锁里按「列在不在」补，幂等；表还不存在（全新库）时
 * 跳过，由 CREATE 直接建出带这几列的表。都是可空列，存量行全是 NULL = 旧数据，不回填。
 */
function migrateChatColumns(db: DatabaseSyncLike): void {
  const addMissing = (table: string, columns: string[]) => {
    const have = new Set((db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name?: unknown }>).map(c => c.name));
    if (have.size === 0) return;
    for (const column of columns) {
      if (!have.has(column)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} TEXT;`);
    }
  };
  addMissing('board_items', ['primary_chat', 'no_chat_reason']);
  addMissing('board_links', ['chat_check', 'chat_name']);
}

/**
 * 「自动发现可以关的项」的六列，照 migrateChatColumns 按「列在不在」补，幂等；全新库由 CREATE 建出。
 * 都是可空列，存量行全是 NULL = 没写关闭条件、没有依赖和复查时间、没有提示，行为与之前相同。
 */
function migrateHintColumns(db: DatabaseSyncLike): void {
  const have = new Set((db.prepare('PRAGMA table_info(board_items)').all() as Array<{ name?: unknown }>).map(c => c.name));
  if (have.size === 0) return;
  const columns: Array<[string, string]> = [
    ['close_when', 'TEXT'], ['depends_on', 'TEXT'], ['next_check_at', 'INTEGER'],
    ['hint_json', 'TEXT'], ['hint_notified', 'TEXT'], ['hint_dismissed', 'TEXT'],
    ['task_notified', 'TEXT'],
    ['parent_seq', 'INTEGER'], ['waiting_on', 'TEXT'],
  ];
  for (const [column, type] of columns) {
    if (!have.has(column)) db.exec(`ALTER TABLE board_items ADD COLUMN ${column} ${type};`);
  }
}

/** 显式分步骤进度：可空补列，不回填、不升 schema 版本；旧构建可继续读写同一份 v3 库。 */
function migrateStepsColumn(db: DatabaseSyncLike): void {
  const have = new Set((db.prepare('PRAGMA table_info(board_items)').all() as Array<{ name?: unknown }>).map(c => c.name));
  if (have.size > 0 && !have.has('steps_json')) db.exec('ALTER TABLE board_items ADD COLUMN steps_json TEXT;');
}

/**
 * 回滚到旧构建期间，旧构建删群关联不会清主群指定、挂群不会清无群原因。每次打开时在同一把写锁里
 * 收拾一遍（幂等，正常数据上什么都不改）：主群指向的群已不在关联里就清掉指定（否则那个群以后
 * 再挂回来会悄悄复位成主群）；已经有群的事项清掉无群原因（否则群删光后显示的是过期原因而不是缺群）。
 */
/**
 * 拍板卡片先在 board_batches / board_decisions 上补 source、superseded_by、ask_key 三列；
 * board_cards 后续按同一方式补轮次、换群目标、未确认发送身份与回调渲染标记。都可空，
 * 旧构建的 SELECT * 与显式列 INSERT 照常工作，不升版本号。
 * 卡片记录是单独的 board_cards 表（CREATE IF NOT EXISTS），旧构建不读它。
 */
function migrateCardColumns(db: DatabaseSyncLike): void {
  const addMissing = (table: string, column: string, type: string) => {
    const have = new Set((db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name?: unknown }>).map(c => c.name));
    if (have.size === 0 || have.has(column)) return;
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type};`);
  };
  addMissing('board_batches', 'source', 'TEXT');
  addMissing('board_decisions', 'superseded_by', 'INTEGER');
  addMissing('board_decisions', 'ask_key', 'TEXT');
  addMissing('board_cards', 'round', 'TEXT');
  addMissing('board_cards', 'pending_chat_id', 'TEXT');
  addMissing('board_cards', 'send_uuid', 'TEXT');
  addMissing('board_cards', 'render_token', 'INTEGER');
}

/**
 * 草稿写给哪一轮拍板：board_drafts.ask_key（见 ask-key.ts 的 draftAskKey）和写下它时的 ask_key_at（= 那次保存的
 * updated_at）。照 migrateChatColumns 按列在不在补，幂等；可空，存量草稿是 NULL = 旧构建存的、不知道写给哪一轮
 *（reconcileDrafts 对它们只认已结束和「存下之后离开了待拍板」两种情况）。旧构建的显式列 INSERT 照常可用，不升版本号。
 * 旧构建改草稿走 UPSERT，只改内容和 updated_at、不碰这两列：ask_key_at 对不上 updated_at 时按旧构建存的处理，
 * 不拿上一轮的指纹去判回滚期间重写的草稿。
 */
function migrateDraftColumns(db: DatabaseSyncLike): void {
  const have = new Set((db.prepare('PRAGMA table_info(board_drafts)').all() as Array<{ name?: unknown }>).map(c => c.name));
  if (have.size === 0) return;
  if (!have.has('ask_key')) db.exec('ALTER TABLE board_drafts ADD COLUMN ask_key TEXT;');
  if (!have.has('ask_key_at')) db.exec('ALTER TABLE board_drafts ADD COLUMN ask_key_at INTEGER;');
  // 收进历史的草稿写给的那一轮（只有 kind = draft 的事件有）：迟到的保存只和同一轮收进去的那条比，判重。
  const events = new Set((db.prepare('PRAGMA table_info(board_events)').all() as Array<{ name?: unknown }>).map(c => c.name));
  if (events.size > 0 && !events.has('ask_key')) db.exec('ALTER TABLE board_events ADD COLUMN ask_key TEXT;');
  // 结构化内容 + 生命周期的去重指纹；不拿带 locale 标签的渲染文本判等。
  if (events.size > 0 && !events.has('dedupe_key')) db.exec('ALTER TABLE board_events ADD COLUMN dedupe_key TEXT;');
}

/**
 * 自动提示事件属于哪一轮（key）。旧行没有这一列时无法判定轮次，只在下一次新提示时补记，不回填猜测。
 * 可空补列、不升 schema 版本：旧构建的显式列 INSERT 与 SELECT * 照常工作。
 */
function migrateHintEventColumns(db: DatabaseSyncLike): void {
  const events = new Set((db.prepare('PRAGMA table_info(board_events)').all() as Array<{ name?: unknown }>).map(c => c.name));
  if (events.size > 0 && !events.has('hint_key')) db.exec('ALTER TABLE board_events ADD COLUMN hint_key TEXT;');
}

function healChatFields(db: DatabaseSyncLike): void {
  db.exec(`UPDATE board_items SET primary_chat = NULL
    WHERE primary_chat IS NOT NULL AND NOT EXISTS (SELECT 1 FROM board_links l
      WHERE l.app_id = board_items.app_id AND l.seq = board_items.seq AND l.kind = 'chat' AND l.ref = board_items.primary_chat);`);
  db.exec(`UPDATE board_items SET no_chat_reason = NULL
    WHERE no_chat_reason IS NOT NULL AND EXISTS (SELECT 1 FROM board_links l
      WHERE l.app_id = board_items.app_id AND l.seq = board_items.seq AND l.kind IN ('chat', 'thread'));`);
}

interface DraftRow {
  seq: number; author: string; choice: string | null; text: string; file_ids_json: string; base_rev: number; updated_at: number;
  /** 补列前的旧库读出来没有这两列（undefined），与 NULL 同样处理。 */
  ask_key?: string | null;
  ask_key_at?: number | null;
}

/**
 * 草稿写给哪一轮；旧构建存的、之后被旧构建改过（ask_key_at 对不上）、或是旧版本指纹算法算的，都返回 null
 *（不知道写给哪一轮）。
 */
function draftRowAskKey(r: DraftRow): string | null {
  return typeof r.ask_key === 'string' && r.ask_key_at === r.updated_at && isCurrentDraftAskKey(r.ask_key) ? r.ask_key : null;
}

function rowToDraft(r: DraftRow): BoardDraft {
  return { seq: r.seq, author: r.author, ...(r.choice ? { choice: r.choice } : {}), text: r.text,
    fileIds: parseIds(r.file_ids_json), baseRev: r.base_rev, updatedAt: r.updated_at };
}

const isAskingState = (state: BoardState): boolean => state === 'decide' || state === 'accept';

/** 草稿为什么不再算待提交：这一项结束了（owner 自己关的单独说）、离开了待拍板、或待拍板的问题 / 选项换了。 */
export type DraftArchiveReason = 'ended' | 'owner_closed' | 'left' | 'ask_changed' | 'unsaved';

/**
 * 这份草稿还算不算待提交；不算时给出原因。
 *   - 这一项已结束：不算（结束的事项不再收决定）。
 *   - 写给某一轮拍板（ask_key 非空）：这一项还在待拍板、问题和选项也还是那一版才算。
 *   - 不针对哪个问题的说明（ask_key 为空串）：只要没结束就算。
 *   - 旧构建存的（ask_key 为 NULL，不知道写给哪一轮）：只认得出「存下之后这一项离开了待拍板」——现在不在
 *     待拍板，且状态是草稿最后一次保存之后才变的；问题 / 选项改没改看不出来，留着（页面照旧标「管家改过」）。
 */
export function draftArchiveReason(draft: { askKey: string | null; updatedAt: number }, item: Pick<BoardItem, 'state' | 'stateAt' | 'question' | 'options'>):
  DraftArchiveReason | undefined {
  if (isEndedState(item.state)) return 'ended';
  if (draft.askKey === null) {
    return !isAskingState(item.state) && draft.updatedAt < item.stateAt ? 'left' : undefined;
  }
  if (draft.askKey === '' || draft.askKey === draftAskKey(item)) return undefined;
  return isAskingState(item.state) ? 'ask_changed' : 'left';
}

/**
 * 草稿收进历史时的那一条（owner 自己的话原样保留，不截断）：为什么收、选了什么、写了什么、附了几张图。
 * 选项原文只在草稿写给的就是 labels 这一版时附上（问题 / 选项换过之后同一个键可能是别的意思）。
 */
export function draftArchiveText(draft: BoardDraft, reason: DraftArchiveReason, item: Pick<BoardItem, 'state'>,
  labels: readonly BoardOption[] | undefined, locale: Locale): string {
  const zh = locale !== 'en';
  const stateLabel = BOARD_STATE_LABELS[zh ? 'zh' : 'en'][item.state];
  const why = reason === 'owner_closed' ? (zh ? '你关闭了这一项' : 'You closed this item')
    : reason === 'ended' ? (zh ? `这一项${stateLabel}` : `This item is ${stateLabel.toLowerCase()}`)
      : reason === 'left' ? (zh ? `这一项改成了「${stateLabel}」` : `This item moved to "${stateLabel}"`)
        : reason === 'unsaved' ? (zh ? '编辑器已经清空' : 'The editor had been cleared')
          : (zh ? '待拍板的问题或选项改了' : 'The question or options changed');
  const lines = [zh ? `${why}，这份草稿没有提交（没有发给管家），收在这里留底。` : `${why}. This draft was not submitted (nothing was sent to the steward); it is kept here for reference.`];
  if (draft.choice) {
    const label = labels?.find(o => o.key === draft.choice)?.label;
    lines.push(zh ? `选：${draft.choice}${label ? ` ${label}` : ''}` : `Choice: ${draft.choice}${label ? ` ${label}` : ''}`);
  }
  if (draft.text.trim()) lines.push(`${zh ? '说明：' : 'Note:'}\n${draft.text}`);
  if (draft.fileIds.length) lines.push(zh ? `附图：${draft.fileIds.length} 张` : `Images: ${draft.fileIds.length}`);
  return lines.join('\n');
}

/**
 * 迟到保存的结构化去重指纹：选项键、原始文字和附图集合直接参与计算，不经带 locale 标签的历史文案。
 * lifecycle 用最近一次状态事件的自增 id（老数据没有状态事件时才退回 stateAt），同毫秒重开也能隔开；
 * 空串 askKey 也是有效的一轮，不能按 falsy 跳过去重。
 */
function draftDedupeKey(draft: BoardDraft, lifecycle: number | string, askKey: string): string {
  return createHash('sha256').update(JSON.stringify({
    v: 1, askKey, lifecycle, choice: draft.choice ?? '', text: draft.text,
    fileIds: [...new Set(draft.fileIds)].sort(),
  })).digest('hex');
}

export class DecisionBoardStore {
  private readonly statements = new Map<string, StatementLike>();

  private constructor(private readonly db: DatabaseSyncLike, private readonly dataDir: string) {}

  static open(dataDir: string): DecisionBoardStore {
    const path = decisionBoardDbPath(dataDir);
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    const db = openDatabaseSyncOrThrow(path);
    try {
      db.exec('PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;');
      db.exec('BEGIN IMMEDIATE;');
      const version = Number((db.prepare('PRAGMA user_version').get() as { user_version?: unknown } | undefined)?.user_version ?? 0);
      if (version > SCHEMA_VERSION) {
        throw new Error(`decision board store ${path} has schema v${version}, newer than this botmux (v${SCHEMA_VERSION})`);
      }
      // v1→v2：board_links 加 ord 列。功能尚未发版，v1 只可能存在于开发机，里面是合成数据；
      // links 无 FK 引用，直接丢表由下面的 CREATE 重建，items/events/批次数据保留。
      if (version === 1) db.exec('DROP TABLE IF EXISTS board_links;');
      // v2→v3：v1/v2 库的 board_files 都可能没有 ord 列；helper 按列存在性决定是否迁移，
      // 与版本号无关（本身幂等），所以不加版本门槛。
      migrateBoardFilesOrd(db);
      migrateChatColumns(db);
      migrateCardColumns(db);
      migrateHintColumns(db);
      migrateStepsColumn(db);
      migrateDraftColumns(db);
      migrateHintEventColumns(db);
      db.exec(`
        CREATE TABLE IF NOT EXISTS board_items (
          app_id TEXT NOT NULL,
          seq INTEGER NOT NULL,
          item_key TEXT,
          title TEXT NOT NULL,
          state TEXT NOT NULL,
          stage TEXT,
          kind TEXT,
          repo TEXT,
          summary TEXT,
          progress TEXT,
          question TEXT,
          options_json TEXT NOT NULL DEFAULT '[]',
          recommend TEXT,
          recommend_reason TEXT,
          rev INTEGER NOT NULL DEFAULT 1,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL,
          state_at INTEGER NOT NULL,
          steward_event_at INTEGER,
          owner_seen_at INTEGER,
          primary_chat TEXT,
          no_chat_reason TEXT,
          -- 关闭条件（JSON，见 BoardCloseWhen）；NULL = 挂了 PR 就按 PR 全部合入判断。
          close_when TEXT,
          -- 依赖的事项编号（JSON 数组）。
          depends_on TEXT,
          next_check_at INTEGER,
          -- 后台巡检当前的提示（JSON，见 BoardHint）；只提示，不改 state。
          hint_json TEXT,
          -- 已通知过管家的提示 key（JSON 数组）：同一个 key 只通知一次。
          hint_notified TEXT,
          -- 管家收起过的提示 key（JSON 数组）：之后不再标出。
          hint_dismissed TEXT,
          -- 已提醒过管家的子任务结果 key（JSON 数组）：同一次交付 / 举手 / 中断只提醒一次。
          task_notified TEXT,
          -- 上级事项的编号（这一项是它的子任务）；NULL = 顶层。写入时防环、限层数。
          parent_seq INTEGER,
          -- 管家写的「在等谁」。
          waiting_on TEXT,
          -- 显式分步骤进度（JSON 数组，见 BoardStep）；NULL = 没有显式步骤。
          steps_json TEXT,
          PRIMARY KEY (app_id, seq)
        ) WITHOUT ROWID;
        CREATE UNIQUE INDEX IF NOT EXISTS board_items_key ON board_items(app_id, item_key) WHERE item_key IS NOT NULL;
        CREATE TABLE IF NOT EXISTS board_links (
          app_id TEXT NOT NULL,
          seq INTEGER NOT NULL,
          kind TEXT NOT NULL,
          ref TEXT NOT NULL,
          label TEXT,
          created_at INTEGER NOT NULL,
          -- 同一事项内严格单调的写入序号：created_at 只有毫秒精度，一次动作里多条关联
          -- （或先 add 后 update 落在同一毫秒）时间戳会打平，ord 保证按管家给出的顺序展示，
          -- 不退回主键的 kind/ref 字母序。upsert 已存在的关联时不改 ord。
          ord INTEGER NOT NULL,
          -- 仅 chat：verified / unverified；NULL = 核实功能上线前写的旧关联。
          chat_check TEXT,
          -- 仅 chat：最近一次核实查到的群名；和管家的 label 分开，重新核实只刷新这一列。
          chat_name TEXT,
          PRIMARY KEY (app_id, seq, kind, ref)
        ) WITHOUT ROWID;
        CREATE TABLE IF NOT EXISTS board_events (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          app_id TEXT NOT NULL,
          seq INTEGER NOT NULL,
          at INTEGER NOT NULL,
          actor TEXT NOT NULL,
          actor_ref TEXT,
          kind TEXT NOT NULL,
          text TEXT NOT NULL,
          file_ids_json TEXT,
          batch_id INTEGER,
          -- 只有 kind = draft：这份草稿写给的那一轮（ask-key.ts 的 draftAskKey）；NULL = 不知道。
          ask_key TEXT,
          -- 只有 kind = draft：结构化内容 + 事项生命周期的去重指纹，不随界面语言变化。
          dedupe_key TEXT,
          -- 自动提示的轮次 key；只有系统新标提示时写，owner / 管家的收起说明不写。
          hint_key TEXT
        );
        CREATE INDEX IF NOT EXISTS board_events_item ON board_events(app_id, seq, id);
        CREATE TABLE IF NOT EXISTS board_files (
          app_id TEXT NOT NULL,
          id TEXT NOT NULL,
          seq INTEGER,
          sha256 TEXT NOT NULL,
          mime TEXT NOT NULL,
          bytes INTEGER NOT NULL,
          name TEXT NOT NULL,
          uploader TEXT NOT NULL,
          created_at INTEGER NOT NULL,
          -- 看板内（按 app_id，不按事项）的写入序号，从 1 起：owner 上传时还没归属事项（seq 为空），
          -- 提交时才补 seq，按事项计数会撞号。主键 id 是随机串，同一毫秒的几张图要靠它排出上传顺序。
          ord INTEGER NOT NULL,
          PRIMARY KEY (app_id, id)
        ) WITHOUT ROWID;
        CREATE TABLE IF NOT EXISTS board_drafts (
          app_id TEXT NOT NULL,
          seq INTEGER NOT NULL,
          author TEXT NOT NULL,
          choice TEXT,
          text TEXT NOT NULL,
          file_ids_json TEXT NOT NULL DEFAULT '[]',
          base_rev INTEGER NOT NULL,
          updated_at INTEGER NOT NULL,
          -- 写给哪一轮拍板（ask-key.ts 的 draftAskKey）：'' = 不针对哪个问题的说明；NULL = 旧构建存的。
          ask_key TEXT,
          -- 写下 ask_key 那次保存的 updated_at；对不上 = 之后被旧构建改过，按旧构建存的处理。
          ask_key_at INTEGER,
          PRIMARY KEY (app_id, seq, author)
        ) WITHOUT ROWID;
        CREATE TABLE IF NOT EXISTS board_batches (
          app_id TEXT NOT NULL,
          id INTEGER NOT NULL,
          author TEXT NOT NULL,
          author_name TEXT,
          nonce TEXT NOT NULL,
          created_at INTEGER NOT NULL,
          delivery TEXT NOT NULL,
          attempts INTEGER NOT NULL DEFAULT 0,
          session_id TEXT,
          turn_id TEXT,
          delivered_at INTEGER,
          error TEXT,
          -- 'card' = 管家群拍板卡片上点的；'local' = 本机外部客户端；NULL = 网页看板。
          source TEXT,
          PRIMARY KEY (app_id, id)
        ) WITHOUT ROWID;
        CREATE UNIQUE INDEX IF NOT EXISTS board_batches_nonce ON board_batches(app_id, nonce);
        CREATE TABLE IF NOT EXISTS board_decisions (
          app_id TEXT NOT NULL,
          batch_id INTEGER NOT NULL,
          seq INTEGER NOT NULL,
          choice TEXT,
          text TEXT NOT NULL,
          file_ids_json TEXT NOT NULL DEFAULT '[]',
          item_rev INTEGER NOT NULL,
          handled_at INTEGER,
          -- 同一项后来又提交了决定（卡片与网页之间以后提交的为准）：覆盖它的批次号；被覆盖的不再算待执行。
          superseded_by INTEGER,
          -- 决定时「问题 + 选项 + 推荐」的指纹：之后选项改过就对不上（同一个选项键可能换了意思）。
          ask_key TEXT,
          PRIMARY KEY (app_id, batch_id, seq)
        ) WITHOUT ROWID;
        CREATE TABLE IF NOT EXISTS board_cards (
          app_id TEXT NOT NULL,
          seq INTEGER NOT NULL,
          chat_id TEXT NOT NULL,
          message_id TEXT NOT NULL,
          hash TEXT NOT NULL,
          round TEXT,
          pending_chat_id TEXT,
          send_uuid TEXT,
          render_token INTEGER,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL,
          PRIMARY KEY (app_id, seq)
        ) WITHOUT ROWID;
      `);
      healChatFields(db);
      if (version < SCHEMA_VERSION) db.exec(`PRAGMA user_version = ${SCHEMA_VERSION};`);
      db.exec('COMMIT;');
      return new DecisionBoardStore(db, dataDir);
    } catch (error) {
      try { db.exec('ROLLBACK;'); } catch { /* no transaction */ }
      try { db.close(); } catch { /* preserve the initialization error */ }
      throw error;
    }
  }

  close(): void { this.db.close(); }

  private stmt(sql: string): StatementLike {
    let s = this.statements.get(sql);
    if (!s) { s = this.db.prepare(sql); this.statements.set(sql, s); }
    return s;
  }

  private tx<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE;');
    try {
      const out = fn();
      this.db.exec('COMMIT;');
      return out;
    } catch (error) {
      try { this.db.exec('ROLLBACK;'); } catch { /* already rolled back */ }
      throw error;
    }
  }

  // ─── 事项 ───────────────────────────────────────────────────────────────

  private itemRow(appId: string, seq: number): ItemRow | undefined {
    return this.stmt('SELECT * FROM board_items WHERE app_id = ? AND seq = ?').get(appId, seq) as ItemRow | undefined;
  }

  /** `12` / `#12` / key → seq；找不到返回 undefined。 */
  resolveSeq(appId: string, ref: { seq: number } | { key: string }): number | undefined {
    if ('seq' in ref) return this.itemRow(appId, ref.seq) ? ref.seq : undefined;
    const row = this.stmt('SELECT seq FROM board_items WHERE app_id = ? AND item_key = ?').get(appId, ref.key) as { seq: number } | undefined;
    return row?.seq;
  }

  getItem(appId: string, seq: number): BoardItem | undefined {
    const row = this.itemRow(appId, seq);
    return row ? rowToItem(row) : undefined;
  }

  /** 本项及全部子孙（按实际生效的父子关系），用于级联动作后的定向卡片对账。 */
  subtreeSeqs(appId: string, seq: number): number[] {
    const rows = this.stmt('SELECT * FROM board_items WHERE app_id = ? ORDER BY seq').all(appId) as ItemRow[];
    const all = rows.map(rowToItem);
    const parents = effectiveParents(all);
    const out = [seq];
    const seen = new Set(out);
    for (let at = 0; at < out.length; at++) {
      const current = out[at]!;
      for (const child of all) {
        if (parents.get(child.seq) === current && !seen.has(child.seq)) {
          seen.add(child.seq);
          out.push(child.seq);
        }
      }
    }
    return out;
  }

  private insertEvent(appId: string, seq: number, at: number, actor: BoardActor, actorRef: string | undefined,
    kind: BoardEventKind, text: string, fileIds: string[] = [], batchId?: number, askKey?: string | null,
    dedupeKey?: string | null, hintKey?: string | null): number {
    const r = this.stmt(`INSERT INTO board_events (app_id, seq, at, actor, actor_ref, kind, text, file_ids_json, batch_id, ask_key, dedupe_key, hint_key)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(appId, seq, at, actor, actorRef ?? null, kind, text,
      fileIds.length ? JSON.stringify(fileIds) : null, batchId ?? null, askKey ?? null, dedupeKey ?? null, hintKey ?? null);
    if (actor === 'steward' && kind !== 'receipt') {
      this.stmt('UPDATE board_items SET steward_event_at = ? WHERE app_id = ? AND seq = ?').run(at, appId, seq);
    }
    return Number(r.lastInsertRowid);
  }

  private validatePatch(patch: ItemPatch): void {
    checkLen('标题', patch.title, BOARD_LIMITS.title);
    checkLen('key', patch.key, BOARD_LIMITS.ref);
    checkLen('阶段', patch.stage, BOARD_LIMITS.shortText);
    checkLen('类型', patch.kind, BOARD_LIMITS.shortText);
    checkLen('仓库', patch.repo, BOARD_LIMITS.shortText);
    checkLen('一句话说明', patch.summary, BOARD_LIMITS.shortText * 2);
    checkLen('当前进展', patch.progress, BOARD_LIMITS.longText);
    checkLen('待拍板问题', patch.question, BOARD_LIMITS.longText);
    checkLen('推荐理由', patch.recommendReason, BOARD_LIMITS.longText);
    checkLen('历史', patch.note, BOARD_LIMITS.note);
    checkLen('无群原因', patch.noChatReason, BOARD_LIMITS.shortText);
    checkLen('在等谁', patch.waitingOn, BOARD_LIMITS.shortText);
    if (patch.parentSeq !== undefined && patch.parentSeq !== null && (!Number.isSafeInteger(patch.parentSeq) || patch.parentSeq <= 0)) {
      throw new BoardError('invalid_parent', '上级要写事项编号');
    }
    if (patch.primaryChat !== undefined && !CHAT_REF_PATTERN.test(patch.primaryChat)) {
      throw new BoardError('invalid_primary_chat', `主群要写 oc_ 开头的群 ID：${patch.primaryChat}`);
    }
    if (patch.noChatReason !== undefined && !patch.noChatReason.trim()) {
      throw new BoardError('no_chat_reason_required', '--no-chat 要写明为什么没有群');
    }
    if (patch.noChatReason !== undefined && patch.links?.some(l => l.kind === 'chat' || l.kind === 'thread')) {
      throw new BoardError('no_chat_conflict', '同时给了群/话题（--link chat= 或 --link thread=）和无群原因（--no-chat），只能二选一');
    }
    if (patch.dependsOn && patch.dependsOn.length > BOARD_LIMITS.linksPerItem) {
      throw new BoardError('too_many_depends', `依赖最多 ${BOARD_LIMITS.linksPerItem} 项`);
    }
    if (patch.nextCheckAt !== undefined && patch.nextCheckAt !== null && !Number.isSafeInteger(patch.nextCheckAt)) {
      throw new BoardError('invalid_next_check', '复查时间不对');
    }
    if (patch.options && patch.options.length > BOARD_LIMITS.optionCount) {
      throw new BoardError('too_many_options', `选项最多 ${BOARD_LIMITS.optionCount} 个`);
    }
    if (patch.options) {
      const keys = new Set<string>();
      for (const o of patch.options) {
        if (keys.has(o.key)) throw new BoardError('duplicate_option', `选项 ${o.key} 重复`);
        keys.add(o.key);
      }
    }
    if (patch.links && patch.links.length > BOARD_LIMITS.linksPerItem) {
      throw new BoardError('too_many_links', `关联对象最多 ${BOARD_LIMITS.linksPerItem} 个`);
    }
    if (patch.steps !== undefined) {
      const parsed = normalizeBoardSteps(patch.steps);
      if (!parsed.ok) throw new BoardError('invalid_steps', parsed.error);
    }
  }

  private addLinks(appId: string, seq: number, links: BoardLink[], at: number, actorRef?: string): number {
    let added = 0;
    let nextOrd = (this.stmt('SELECT COALESCE(MAX(ord), -1) + 1 AS n FROM board_links WHERE app_id = ? AND seq = ?')
      .get(appId, seq) as { n: number }).n;
    // 先尝试纯插入：changes=1 才是新关联（此时才分配 ord）；冲突（DO NOTHING，changes=0）
    // 说明关联已存在，仅在本次带了 label 时更新显示名。这样 ord 严格按「新关联出现的顺序」
    // 单调、无空洞——不能用 upsert DO UPDATE 的 changes() 判断，它在命中更新时也返回 1。
    const insertLink = this.stmt(`INSERT INTO board_links (app_id, seq, kind, ref, label, created_at, ord, chat_check, chat_name)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(app_id, seq, kind, ref) DO NOTHING`);
    const relabelLink = this.stmt(`UPDATE board_links SET label = ?
      WHERE app_id = ? AND seq = ? AND kind = ? AND ref = ?`);
    // 已有的群再写一遍 = 重新核实：核实状态和群名作为一个整体以最新一次为准（旧关联借此补上群名），管家的
    // 标签不动。两列一起覆盖：分开处理的话，两次核实乱序落库会留下「未核实 + 新群名」这种自相矛盾的行。
    // 「这次没核实成」（暂态、bot 不在群）的已核实群由 service 原样放行，不带 chatCheck，不会走到这里。
    const recheckLink = this.stmt(`UPDATE board_links SET chat_check = ?, chat_name = ?
      WHERE app_id = ? AND seq = ? AND kind = ? AND ref = ?`);
    for (const l of links) {
      const check = l.kind === 'chat' ? l.chatCheck ?? null : null;
      const name = l.kind === 'chat' ? l.chatName ?? null : null;
      if (Number(insertLink.run(appId, seq, l.kind, l.ref, l.label ?? null, at, nextOrd, check, name).changes) > 0) {
        added++;
        nextOrd++;
        continue;
      }
      if (l.label !== undefined) relabelLink.run(l.label, appId, seq, l.kind, l.ref);
      if (check) recheckLink.run(check, name, appId, seq, l.kind, l.ref);
    }
    // 挂上了群或话题，「无群原因」就不再成立：清掉，之后这些关联再被删光时会重新标成缺群。
    if (links.some(l => l.kind === 'chat' || l.kind === 'thread')) {
      this.stmt('UPDATE board_items SET no_chat_reason = NULL WHERE app_id = ? AND seq = ?').run(appId, seq);
    }
    const count = (this.stmt('SELECT COUNT(*) AS n FROM board_links WHERE app_id = ? AND seq = ?').get(appId, seq) as { n: number }).n;
    if (count > BOARD_LIMITS.linksPerItem) throw new BoardError('too_many_links', `关联对象最多 ${BOARD_LIMITS.linksPerItem} 个`);
    if (links.length) {
      this.insertEvent(appId, seq, at, 'steward', actorRef, 'link',
        links.map(l => `${l.kind}=${l.ref}`).join('，'));
    }
    return added;
  }

  /**
   * 删关联。每条先按 `kind=` 后的原文精确匹配，没有再按去掉 `|标签` 的 ref 匹配——修复前
   * 存进去的、ref 里带着 `|标签` 的旧关联也能原样删掉。对不上任何关联就报错（整个改动回滚），
   * 不静默当成删过了；同一次里前面已经删掉的那条再写一遍（原样重复，或带标签 / 不带标签两种写法）
   * 按删过了算。
   */
  private removeLinks(appId: string, seq: number, unlinks: BoardUnlink[], at: number, actorRef?: string): void {
    const del = this.stmt('DELETE FROM board_links WHERE app_id = ? AND seq = ? AND kind = ? AND ref = ?');
    const removed: string[] = [];
    for (const u of unlinks) {
      let ref = u.raw;
      let changes = Number(del.run(appId, seq, u.kind, ref).changes);
      if (changes === 0 && u.ref) {
        ref = u.ref;
        changes = Number(del.run(appId, seq, u.kind, ref).changes);
      }
      if (changes > 0) {
        removed.push(`${u.kind}=${ref}`);
        continue;
      }
      if (removed.includes(`${u.kind}=${u.raw}`) || (u.ref && removed.includes(`${u.kind}=${u.ref}`))) continue;
      throw new BoardError('link_not_found', `#${seq} 没有关联 ${u.kind}=${u.raw}`);
    }
    if (removed.length) this.insertEvent(appId, seq, at, 'steward', actorRef, 'link', `移除 ${removed.join('，')}`);
    // 主群那条关联删掉了：清掉指定，主群退回第一条 chat 关联。
    this.stmt(`UPDATE board_items SET primary_chat = NULL WHERE app_id = ? AND seq = ? AND primary_chat IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM board_links l WHERE l.app_id = board_items.app_id AND l.seq = board_items.seq
        AND l.kind = 'chat' AND l.ref = board_items.primary_chat)`).run(appId, seq);
  }

  /**
   * 主群 / 无群原因。在关联写完之后调用（同一事务），按写完后的关联核对：主群必须是这一项的
   * chat 关联之一；有 chat 或 thread 关联时不收无群原因。不改 rev（与关联一样不算待拍板内容）。
   */
  private applyChatFields(appId: string, seq: number, patch: ItemPatch, at: number, actorRef?: string): void {
    if (patch.primaryChat === undefined && patch.noChatReason === undefined) return;
    const chats = new Set((this.stmt(`SELECT ref FROM board_links WHERE app_id = ? AND seq = ? AND kind = 'chat'`)
      .all(appId, seq) as Array<{ ref: string }>).map(r => r.ref));
    const locationCount = (this.stmt(`SELECT COUNT(*) AS n FROM board_links
      WHERE app_id = ? AND seq = ? AND kind IN ('chat', 'thread')`).get(appId, seq) as { n: number }).n;
    const row = this.itemRow(appId, seq)!;
    if (patch.primaryChat !== undefined) {
      if (!chats.has(patch.primaryChat)) {
        throw new BoardError('primary_chat_not_linked', `主群 ${patch.primaryChat} 不在 #${seq} 的群关联里，先 --link chat=${patch.primaryChat}`);
      }
      if (row.primary_chat !== patch.primaryChat) {
        this.stmt('UPDATE board_items SET primary_chat = ? WHERE app_id = ? AND seq = ?').run(patch.primaryChat, appId, seq);
        this.insertEvent(appId, seq, at, 'steward', actorRef, 'link', `主群 → chat=${patch.primaryChat}`);
      }
    }
    if (patch.noChatReason !== undefined) {
      if (locationCount > 0) {
        throw new BoardError('chat_already_linked', `#${seq} 已经关联了群或话题，--no-chat 只用于没有群的事项；要先去掉全部 chat/thread 关联`);
      }
      const reason = patch.noChatReason.trim();
      if ((row.no_chat_reason ?? '') !== reason) {
        this.stmt('UPDATE board_items SET no_chat_reason = ? WHERE app_id = ? AND seq = ?').run(reason, appId, seq);
        this.insertEvent(appId, seq, at, 'steward', actorRef, 'edit', `无群：${reason}`);
      }
    }
  }

  /**
   * 关闭条件和依赖里引用的事项必须存在、且不是这一项自己（写错编号就拒，不留一个永远不会满足的条件）。
   * 在写事务里调用；新建时 seq 是即将分配的编号。
   */
  private checkItemRefs(appId: string, seq: number, patch: ItemPatch): void {
    const refs = [
      ...(patch.closeWhen?.kind === 'item' ? [patch.closeWhen.seq] : []),
      ...(patch.dependsOn ?? []),
    ];
    for (const ref of refs) {
      if (ref === seq) throw new BoardError('self_reference', `#${seq} 不能依赖自己`);
      if (!this.itemRow(appId, ref)) throw new BoardError('item_not_found', `没有 #${ref}（--close-when / --depends-on 里的编号）`);
    }
  }

  /**
   * 父子关系写进去之前核对（写事务里，按这一项写完之后的上级和依赖算）：上级要存在、不是自己、不能是自己的
   * 子孙（会成环）；整棵树不超过 {@link BOARD_TREE_MAX_DEPTH} 层；这一项和它的子孙都不能依赖自己的上级——
   * 依赖是「等它先做完」，上级要等子任务都结束才收尾，两边会互相等。新建时 seq 是即将分配的编号。
   */
  private checkTree(appId: string, seq: number, next: { parentSeq: number | null; dependsOn?: number[]; parentChanged?: boolean }): void {
    const rows = this.stmt('SELECT seq, parent_seq, depends_on FROM board_items WHERE app_id = ?').all(appId) as
      Array<{ seq: number; parent_seq: number | null; depends_on: string | null }>;
    const exists = new Set(rows.map(r => r.seq));
    const parent = new Map<number, number>();
    const deps = new Map<number, number[]>();
    for (const r of rows) {
      if (typeof r.parent_seq === 'number') parent.set(r.seq, r.parent_seq);
      deps.set(r.seq, dependsOnFromJson(r.depends_on) ?? []);
    }
    if (next.parentSeq === null) parent.delete(seq);
    else parent.set(seq, next.parentSeq);
    if (next.dependsOn) deps.set(seq, next.dependsOn);
    const ancestors = (n: number): number[] => {
      const out: number[] = [];
      for (let cur = parent.get(n); cur !== undefined && !out.includes(cur) && cur !== n; cur = parent.get(cur)) out.push(cur);
      return out;
    };
    // 上级没变、只改依赖时只核对依赖：库里万一已有坏的父子数据（旧构建、手工改库），不拦着改依赖（先 --parent none 也能解开）。
    const parentChanged = next.parentChanged !== false;
    if (next.parentSeq !== null && parentChanged) {
      if (next.parentSeq === seq) throw new BoardError('invalid_parent', `#${seq} 不能挂在自己下面`);
      if (!exists.has(next.parentSeq)) throw new BoardError('item_not_found', `没有 #${next.parentSeq}（--parent 里的编号）`);
      if (ancestors(next.parentSeq).includes(seq) || parent.get(next.parentSeq) === seq) {
        throw new BoardError('parent_cycle', `#${next.parentSeq} 是 #${seq} 的子任务，#${seq} 不能再挂到它下面（会成环）`);
      }
    }
    // 子树（含自己）：层数和「不依赖上级」都要对整棵子树核对，挪动的是一整枝。
    const children = new Map<number, number[]>();
    for (const [c, p] of parent) children.set(p, [...(children.get(p) ?? []), c]);
    const subtree: Array<{ seq: number; depth: number }> = [];
    const walk = (n: number, depth: number) => {
      if (subtree.some(x => x.seq === n)) return;
      subtree.push({ seq: n, depth });
      for (const c of children.get(n) ?? []) walk(c, depth + 1);
    };
    walk(seq, 0);
    const levels = ancestors(seq).length + 1 + Math.max(...subtree.map(x => x.depth));
    if (parentChanged && levels > BOARD_TREE_MAX_DEPTH) {
      throw new BoardError('tree_too_deep', `挂上去之后这棵树有 ${levels} 层，最多 ${BOARD_TREE_MAX_DEPTH} 层；挂到更上面一层，或拆成几棵树`);
    }
    for (const { seq: n } of subtree) {
      const up = ancestors(n);
      const bad = (deps.get(n) ?? []).find(d => up.includes(d));
      if (bad !== undefined) {
        throw new BoardError('depends_on_ancestor', `#${n} 依赖了它的上级 #${bad}：上级要等子任务都结束才收尾，两边会互相等。`
          + '依赖是「等它先做完」，父子是「它是我的一部分」，二选一');
      }
    }
  }

  /** 收起当前提示：记下它的 key（之后同一条提示不再标出），清掉提示。 */
  private dismissCurrentHint(appId: string, seq: number, row: ItemRow): BoardHint | undefined {
    const hint = hintFromJson(row.hint_json);
    if (!hint) return undefined;
    const dismissed = appendKey(keyListFromJson(row.hint_dismissed), hint.key);
    this.stmt('UPDATE board_items SET hint_json = NULL, hint_dismissed = ? WHERE app_id = ? AND seq = ?')
      .run(JSON.stringify(dismissed), appId, seq);
    return hint;
  }

  /** 管家动了这一项（改字段、记历史）：「过了复查时间还没动」不再成立，清掉这类提示。 */
  private clearStaleHint(appId: string, seq: number): void {
    const row = this.itemRow(appId, seq);
    if (hintFromJson(row?.hint_json)?.kind === 'stale') {
      this.stmt('UPDATE board_items SET hint_json = NULL WHERE app_id = ? AND seq = ?').run(appId, seq);
    }
  }

  /**
   * 上级的「子任务都结束了，可以收尾」不再成立（有没结束的子任务、或一个子任务都没了）时清掉（不算收起）。还成立时不动，
   * 免得巡检又按原样标回来、多记一句历史。在调用方的事务里调用。
   */
  private refreshWrapUpHint(appId: string, parentSeq: number): void {
    const prow = this.itemRow(appId, parentSeq);
    if (!prow || !hintFromJson(prow.hint_json)?.key.startsWith('close:children:')) return;
    const all = (this.stmt('SELECT * FROM board_items WHERE app_id = ?').all(appId) as ItemRow[]).map(rowToItem);
    const parents = effectiveParents(all);
    const kids = all.filter(i => parents.get(i.seq) === parentSeq);
    if (kids.length && kids.every(k => isEndedState(k.state))) return;
    this.stmt('UPDATE board_items SET hint_json = NULL WHERE app_id = ? AND seq = ?').run(appId, parentSeq);
  }

  /**
   * 新建一项；带 key 且已存在时按 update 处理（管家不用记编号，同一件事反复 add 不会重复建）。
   */
  addItem(appId: string, patch: ItemPatch & { title: string }, actorRef?: string, now = Date.now(), locale: Locale = 'zh'):
    { item: BoardItem; created: boolean } {
    this.validatePatch(patch);
    if (!patch.title.trim()) throw new BoardError('title_required', '缺少标题');
    if (patch.stepUpdates?.length) throw new BoardError('invalid_steps', '新建时不能局部更新步骤，请直接传 steps');
    const initialSteps = patch.steps === undefined ? undefined : normalizeBoardSteps(patch.steps);
    if (initialSteps && !initialSteps.ok) throw new BoardError('invalid_steps', initialSteps.error);
    if (patch.key) {
      const existing = this.resolveSeq(appId, { key: patch.key });
      if (existing !== undefined) {
        // 已结束的不借 add 改：巡检按来源反复 add，误判一次就会把关掉的旧事改回待拍板。重开走 set。
        // 放在写入这一步判断：调用方在前面可能等过查群，期间事项可能刚被关掉。
        const state = this.getItem(appId, existing)!.state;
        if (state === 'done' || state === 'closed') {
          throw new BoardError('item_ended', `#${existing} ${BOARD_STATE_LABELS.zh[state]}，add 不改已结束的事项`);
        }
        return { item: this.updateItem(appId, existing, patch, actorRef, now, locale), created: false };
      }
    }
    return this.tx(() => {
      const next = ((this.stmt('SELECT MAX(seq) AS m FROM board_items WHERE app_id = ?').get(appId) as { m: number | null }).m ?? 0) + 1;
      const state: BoardState = patch.state ?? (patch.question ? 'decide' : 'active');
      this.checkItemRefs(appId, next, patch);
      const parentSeq = patch.parentSeq ?? null;
      if (parentSeq !== null) this.checkTree(appId, next, { parentSeq, ...(patch.dependsOn ? { dependsOn: patch.dependsOn } : {}) });
      const waitingOn = patch.waitingOn?.trim() || null;
      this.stmt(`INSERT INTO board_items (app_id, seq, item_key, title, state, stage, kind, repo, summary, progress,
        question, options_json, recommend, recommend_reason, rev, created_at, updated_at, state_at,
        close_when, depends_on, next_check_at, parent_seq, waiting_on, steps_json)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
        appId, next, patch.key ?? null, patch.title.trim(), state, patch.stage ?? null, patch.kind ?? null,
        patch.repo ?? null, patch.summary ?? null, patch.progress ?? null, patch.question ?? null,
        JSON.stringify(patch.options ?? []), patch.recommend ?? null, patch.recommendReason ?? null, now, now, now,
        patch.closeWhen ? JSON.stringify(patch.closeWhen) : null,
        patch.dependsOn?.length ? JSON.stringify(patch.dependsOn) : null,
        patch.nextCheckAt ?? null, parentSeq, waitingOn,
        initialSteps?.ok && initialSteps.value ? JSON.stringify(initialSteps.value) : null);
      this.insertEvent(appId, next, now, 'steward', actorRef, 'create', patch.note?.trim() || patch.title.trim());
      const treeEdits = [
        parentSeq !== null ? `上级：#${parentSeq} ${this.getItem(appId, parentSeq)!.title}` : '',
        waitingOn ? `在等：${waitingOn}` : '',
        initialSteps?.ok && initialSteps.value ? stepsEditText(initialSteps.value) : '',
      ].filter(Boolean);
      if (treeEdits.length) this.insertEvent(appId, next, now, 'steward', actorRef, 'edit', treeEdits.join('；'));
      // 新挂上一个没结束的子任务：上级的「可以收尾」不再成立，立刻清掉。
      if (parentSeq !== null) this.refreshWrapUpHint(appId, parentSeq);
      if (patch.links?.length) this.addLinks(appId, next, patch.links, now, actorRef);
      this.applyChatFields(appId, next, patch, now, actorRef);
      return { item: rowToItem(this.itemRow(appId, next)!), created: true };
    });
  }

  updateItem(appId: string, seq: number, patch: ItemPatch, actorRef?: string, now = Date.now(), locale: Locale = 'zh'): BoardItem {
    this.validatePatch(patch);
    return this.tx(() => this.updateItemInTransaction(appId, seq, patch, actorRef, now, locale));
  }

  /** Recheck every linked item under the same write lock as the native state/history update. */
  activateReassignedTarget(appId: string, links: BoardLink[], actorRef: string, now = Date.now(), locale: Locale = 'zh'): BoardItem | undefined {
    if (!links.length || links.length > 64 || links.some(link => link.kind !== 'session' && link.kind !== 'thread')) return undefined;
    return this.tx(() => {
      const matches = this.stmt(`SELECT DISTINCT i.* FROM board_items i JOIN board_links l USING (app_id, seq)
        WHERE i.app_id = ? AND (${links.map(() => '(l.kind = ? AND l.ref = ?)').join(' OR ')})`)
        .all(appId, ...links.flatMap(link => [link.kind, link.ref])) as ItemRow[];
      if (matches.length !== 1 || !['accept', 'waiting'].includes(matches[0]!.state)) return undefined;
      return this.updateItemInTransaction(appId, matches[0]!.seq, {
        state: 'active', nextCheckAt: now + 60 * 60_000, note: 'hook自动联动：原话题重派任务',
      }, actorRef, now, locale);
    });
  }

  private updateItemInTransaction(appId: string, seq: number, patch: ItemPatch, actorRef: string | undefined, now: number, locale: Locale): BoardItem {
    const row = this.itemRow(appId, seq);
    if (!row) throw new BoardError('item_not_found', `没有 #${seq}`);
    const before = rowToItem(row);
    const sets: string[] = [];
    const params: unknown[] = [];
    const set = (col: string, value: unknown) => { sets.push(`${col} = ?`); params.push(value); };
    let contentChanged = false;
    const textField = (col: string, next: string | null | undefined, prev: string | undefined) => {
      if (next === undefined) return false;
      const value = next === null || next.trim() === '' ? null : next;
      if ((value ?? undefined) === prev) return false;
      set(col, value);
      contentChanged = true;
      return true;
    };
    if (patch.title !== undefined && patch.title.trim() && patch.title.trim() !== before.title) {
      set('title', patch.title.trim()); contentChanged = true;
    }
    if (patch.key !== undefined && patch.key !== before.key) {
      const clash = this.resolveSeq(appId, { key: patch.key });
      if (clash !== undefined && clash !== seq) throw new BoardError('key_conflict', `key 已被 #${clash} 使用`);
      set('item_key', patch.key || null);
    }
    textField('stage', patch.stage, before.stage);
    textField('kind', patch.kind, before.kind);
    textField('repo', patch.repo, before.repo);
    textField('summary', patch.summary, before.summary);
    const progressChanged = textField('progress', patch.progress, before.progress);
    const questionChanged = textField('question', patch.question, before.question);
    let optionsChanged = false;
    if (patch.options !== undefined && JSON.stringify(patch.options) !== JSON.stringify(before.options)) {
      set('options_json', JSON.stringify(patch.options)); contentChanged = true; optionsChanged = true;
    }
    const recommendChanged = textField('recommend', patch.recommend, before.recommend);
    textField('recommend_reason', patch.recommendReason, before.recommendReason);
    let stepsChanged = false;
    let nextSteps: BoardStep[] = before.steps ?? [];
    if (patch.steps !== undefined) {
      const parsed = normalizeBoardSteps(patch.steps);
      if (!parsed.ok) throw new BoardError('invalid_steps', parsed.error);
      nextSteps = parsed.value ?? [];
    }
    if (patch.stepUpdates?.length) {
      const updated = applyBoardStepUpdates(nextSteps, patch.stepUpdates);
      if (!updated.ok) throw new BoardError('step_not_found', updated.error);
      nextSteps = updated.value;
    }
    if ((patch.steps !== undefined || patch.stepUpdates !== undefined)
      && JSON.stringify(nextSteps) !== JSON.stringify(before.steps ?? [])) {
      set('steps_json', nextSteps.length ? JSON.stringify(nextSteps) : null);
      contentChanged = true;
      stepsChanged = true;
    }
    let stateChanged = false;
    if (patch.state !== undefined && patch.state !== before.state) {
      set('state', patch.state); set('state_at', now); contentChanged = true; stateChanged = true;
    }
    // 关闭条件 / 依赖 / 复查时间：不算待拍板内容（不升 rev），改了记一句历史。
    this.checkItemRefs(appId, seq, patch);
    const trackEdits: string[] = [];
    if (stepsChanged) trackEdits.push(stepsEditText(nextSteps));
    let conditionChanged = false;
    if (patch.closeWhen !== undefined) {
      const value = patch.closeWhen ? JSON.stringify(patch.closeWhen) : null;
      if (value !== (row.close_when ?? null)) {
        set('close_when', value);
        conditionChanged = true;
        trackEdits.push(`关闭条件：${patch.closeWhen ? formatCloseWhen(patch.closeWhen) : '默认（挂的 PR 全部合入）'}`);
      }
    }
    if (patch.dependsOn !== undefined) {
      const value = patch.dependsOn.length ? JSON.stringify(patch.dependsOn) : null;
      if (value !== (row.depends_on ?? null)) {
        set('depends_on', value);
        conditionChanged = true;
        trackEdits.push(`依赖：${patch.dependsOn.length ? patch.dependsOn.map(n => `#${n}`).join('、') : '无'}`);
      }
    }
    if (patch.nextCheckAt !== undefined && patch.nextCheckAt !== (row.next_check_at ?? null)) {
      set('next_check_at', patch.nextCheckAt);
      trackEdits.push(`复查时间：${patch.nextCheckAt === null ? '无' : new Date(patch.nextCheckAt).toISOString()}`);
    }
    // 上级 / 在等谁：和依赖一样不算待拍板内容（不升 rev），改了记一句历史。
    const parentNow = typeof row.parent_seq === 'number' ? row.parent_seq : null;
    const parentNext = patch.parentSeq === undefined ? parentNow : patch.parentSeq;
    if (patch.parentSeq !== undefined || patch.dependsOn !== undefined) {
      if (parentNext !== null || patch.dependsOn !== undefined) {
        this.checkTree(appId, seq, { parentSeq: parentNext, parentChanged: parentNext !== parentNow,
          ...(patch.dependsOn ? { dependsOn: patch.dependsOn } : {}) });
      }
    }
    if (parentNext !== parentNow) {
      set('parent_seq', parentNext);
      trackEdits.push(parentNext === null ? `上级：无（原 #${parentNow}）` : `上级：#${parentNext} ${this.getItem(appId, parentNext)!.title}`);
    }
    // 「在等谁」跟着等待中走：改成别的状态时一并清掉（同一条命令里另写了 --waiting-on 的照写），不留过期的「在等：…」。
    const waitingNext = patch.waitingOn !== undefined ? (patch.waitingOn?.trim() || null)
      : patch.state !== undefined && patch.state !== 'waiting' && patch.state !== before.state ? null
        : (row.waiting_on ?? null);
    if (waitingNext !== (row.waiting_on ?? null)) {
      set('waiting_on', waitingNext);
      trackEdits.push(`在等：${waitingNext ?? '无'}`);
    }
    if (sets.length) {
      if (contentChanged) { sets.push('rev = rev + 1'); }
      set('updated_at', now);
      this.stmt(`UPDATE board_items SET ${sets.join(', ')} WHERE app_id = ? AND seq = ?`).run(...params, appId, seq);
    }
    // 状态和待拍板内容的变化自动进历史，管家不用再手写一遍。状态名按管家自己的界面语言。
    if (stateChanged) {
      const labels = BOARD_STATE_LABELS[locale];
      this.insertEvent(appId, seq, now, 'steward', actorRef, 'state', `${labels[before.state]} → ${labels[patch.state!]}`);
    }
    if (questionChanged || optionsChanged || recommendChanged) {
      this.insertEvent(appId, seq, now, 'steward', actorRef, 'edit', '更新了待拍板的问题 / 选项');
    } else if (progressChanged) {
      this.insertEvent(appId, seq, now, 'steward', actorRef, 'edit', '更新了当前进展');
    }
    if (trackEdits.length) this.insertEvent(appId, seq, now, 'steward', actorRef, 'edit', trackEdits.join('；'));
    if (patch.unlinks?.length) this.removeLinks(appId, seq, patch.unlinks, now, actorRef);
    if (patch.links?.length) this.addLinks(appId, seq, patch.links, now, actorRef);
    this.applyChatFields(appId, seq, patch, now, actorRef);
    if (patch.note?.trim()) this.insertEvent(appId, seq, now, 'steward', actorRef, 'note', patch.note.trim());
    // 提示：改了状态 = 管家已经处理了这条提示（收起，同一条不再出现）；--dismiss-hint 同理并记一句；
    // 其它改动只让「该看一眼」失效。
    if (stateChanged || patch.dismissHint) {
      const dismissed = this.dismissCurrentHint(appId, seq, this.itemRow(appId, seq)!);
      if (dismissed && patch.dismissHint) {
        this.insertEvent(appId, seq, now, 'steward', actorRef, 'hint', `收起提示：${hintEventText(dismissed, locale)}`);
      }
    } else if (conditionChanged) {
      // 条件换了，原来的提示不再作数：清掉（不算收起），下一轮巡检按新条件重算。
      this.stmt('UPDATE board_items SET hint_json = NULL WHERE app_id = ? AND seq = ?').run(appId, seq);
    } else if (sets.length || trackEdits.length) {
      this.clearStaleHint(appId, seq);
    }
    // 子任务的状态或上级变了：新旧上级的「子任务都结束了，可以收尾」不再成立的话立刻清掉（不算收起），不等下一轮巡检。
    if (stateChanged || parentNext !== parentNow) {
      for (const p of new Set([parentNow, parentNext].filter((x): x is number => x !== null))) this.refreshWrapUpHint(appId, p);
    }
    // 这一项离开了待拍板、结束了，或问题 / 选项换了：写给原来那一轮的草稿不再算待提交，同一事务里收进历史。
    if (stateChanged || questionChanged || optionsChanged) {
      this.archiveStaleDrafts(appId, { seq, locale, now, before });
    }
    return rowToItem(this.itemRow(appId, seq)!);
  }

  /** Owner marks an unfinished task done from the task board, without creating a batch. */
  finishTaskFromCard(
    appId: string,
    seq: number,
    actorRef: string,
    now = Date.now(),
    locale: Locale = 'zh',
  ): boolean {
    return this.finishTasksFromCard(appId, [seq], actorRef, now, locale, {
      cascadeChildren: false,
      groupAction: false,
    }).length > 0;
  }

  /**
   * Owner batch-finishes tasks from the task board card in a single transaction.
   * Single-task cascade keeps whole-tree semantics. A group action instead requires the
   * rendered origin ref and only walks that origin's subtree: an explicitly different-origin
   * child and all of its descendants are outside the group, even when parenthood crosses it.
   * Returns all seqs whose state actually changed to 'done'.
   */
  finishTasksFromCard(
    appId: string,
    seqs: readonly number[],
    actorRef: string,
    now = Date.now(),
    locale: Locale = 'zh',
    options: {
      cascadeChildren?: boolean;
      groupAction?: boolean;
      /** Required for groupAction; generated by buildTaskBoardCard from the resolved group key. */
      originThread?: string;
      /** Must match the card render context so steward links resolve to the same origin. */
      stewardChatId?: string;
    } = {},
  ): number[] {
    const cascadeChildren = options.cascadeChildren ?? true;
    const groupAction = options.groupAction ?? (seqs.length > 1);
    const originThread = groupAction ? parseBoardThreadRef(options.originThread)?.ref : undefined;
    if (groupAction && !originThread) throw new BoardError('invalid_origin', '整组完成缺少有效的原话题范围');
    const roots: number[] = [];
    const seenRoots = new Set<number>();
    for (const seq of seqs) {
      if (Number.isSafeInteger(seq) && seq > 0 && !seenRoots.has(seq)) {
        seenRoots.add(seq);
        roots.push(seq);
      }
    }
    if (!roots.length) return [];

    return this.tx(() => {
      const targetOrder: number[] = [];
      const seenTargets = new Set<number>();
      const cascadeSource = new Map<number, number>();
      const allRows = cascadeChildren || groupAction
        ? this.stmt('SELECT * FROM board_items WHERE app_id = ? ORDER BY seq').all(appId) as ItemRow[]
        : [];
      const all = allRows.map(rowToItem);
      const originBySeq = groupAction
        ? resolveOriginThreadMap(all.map(item => ({
          seq: item.seq,
          ...(item.parentSeq !== undefined ? { parentSeq: item.parentSeq } : {}),
          title: item.title,
          state: item.state,
          links: this.links(appId, item.seq),
        })), { stewardChatId: options.stewardChatId })
        : undefined;
      const inScope = (seq: number): boolean => !originBySeq || originBySeq.get(seq)?.ref === originThread;
      const parents = effectiveParents(all);
      const isActionRoot = (seq: number): boolean => {
        if (!inScope(seq)) return false;
        if (!originBySeq) return true;
        // Match the renderer's visible-main-root rule on the current tree. Without this,
        // a stale callback root moved under another-origin subtree could restart a pruned branch.
        for (let p = parents.get(seq); p !== undefined; p = parents.get(p)) {
          if (originBySeq.get(p)?.ref === originThread) return false;
        }
        return true;
      };

      if (cascadeChildren) {
        const childrenByParent = new Map<number, number[]>();
        for (const item of all) {
          const p = parents.get(item.seq);
          if (p !== undefined) {
            const list = childrenByParent.get(p) ?? [];
            list.push(item.seq);
            childrenByParent.set(p, list);
          }
        }
        for (const rootSeq of roots) {
          if (!isActionRoot(rootSeq)) continue;
          const queue = [rootSeq];
          const visited = new Set<number>([rootSeq]);
          for (let at = 0; at < queue.length; at++) {
            const current = queue[at]!;
            if (!seenTargets.has(current)) {
              seenTargets.add(current);
              targetOrder.push(current);
              if (current !== rootSeq && !seenRoots.has(current)) {
                cascadeSource.set(current, rootSeq);
              }
            }
            for (const childSeq of childrenByParent.get(current) ?? []) {
              // Group scope is a subtree boundary, not merely a per-node filter:
              // never walk through a different-origin child to rediscover its descendants.
              if (!visited.has(childSeq) && inScope(childSeq)) {
                visited.add(childSeq);
                queue.push(childSeq);
              }
            }
          }
        }
      } else {
        for (const rootSeq of roots) {
          if (!isActionRoot(rootSeq)) continue;
          seenTargets.add(rootSeq);
          targetOrder.push(rootSeq);
        }
      }

      const changedSeqs: number[] = [];
      const parentHints = new Set<number>();
      for (const target of targetOrder) {
        const row = this.itemRow(appId, target);
        if (!row) continue;
        const item = rowToItem(row);
        if (isEndedState(item.state)) continue;
        this.dismissCurrentHint(appId, target, row);
        this.stmt(`UPDATE board_items SET state = 'done', state_at = ?, updated_at = ?, waiting_on = NULL, rev = rev + 1
          WHERE app_id = ? AND seq = ?`).run(now, now, appId, target);
        const parentTrigger = cascadeSource.get(target);
        let eventText: string;
        if (groupAction) {
          eventText = parentTrigger !== undefined
            ? (locale === 'en'
              ? `Marked done in group from task board card (cascaded from parent #${parentTrigger})`
              : `在看板卡片上整组标记完成（由父项 #${parentTrigger} 级联完成）`)
            : (locale === 'en' ? 'Marked done in group from task board card' : '在看板卡片上整组标记完成');
        } else if (parentTrigger !== undefined) {
          eventText = locale === 'en'
            ? `Marked done from task board card (cascaded from parent #${parentTrigger})`
            : `在看板卡片上标记完成（由父项 #${parentTrigger} 级联完成）`;
        } else {
          eventText = '在看板卡片上标记完成';
        }
        this.insertEvent(appId, target, now, 'owner', actorRef, 'state', eventText);
        if (item.parentSeq !== undefined) parentHints.add(item.parentSeq);
        this.archiveStaleDrafts(appId, { seq: target, locale, now, before: item });
        changedSeqs.push(target);
      }
      for (const parent of parentHints) this.refreshWrapUpHint(appId, parent);
      return changedSeqs;
    });
  }

  /**
   * Owner closes any unfinished item without creating a batch/decision/outbox. With closeChildren,
   * all unfinished descendants are closed in the same transaction and each one's draft/hint is settled.
   */
  closeInChat(appId: string, seq: number, baseRev: number, actorRef: string, now = Date.now(), locale: Locale = 'zh',
    options: CloseItemOptions = {}) {
    if (options.reason !== undefined && typeof options.reason !== 'string') {
      throw new BoardError('invalid_close_reason', '关闭原因必须是字符串');
    }
    if (options.closeChildren !== undefined && typeof options.closeChildren !== 'boolean') {
      throw new BoardError('invalid_close_children', 'closeChildren 必须是布尔值');
    }
    if (options.expectedTree !== undefined && (typeof options.expectedTree !== 'string' || !/^[a-f0-9]{64}$/.test(options.expectedTree))) {
      throw new BoardError('invalid_close_tree', '级联关闭目标指纹无效');
    }
    const reason = options.reason?.trim() || undefined;
    checkLen('关闭原因', reason, 200);
    return this.tx(() => {
      const row = this.itemRow(appId, seq);
      if (!row) throw new BoardError('item_not_found', `没有 #${seq}`);
      const item = rowToItem(row);
      // Retried acknowledgements are idempotent, including after a process restart.
      if (isEndedState(item.state)) return { item, duplicate: true, closedSeqs: [] as number[] };
      if (!Number.isSafeInteger(baseRev) || baseRev !== item.rev) {
        throw new BoardError('item_changed', '事项刚改过，请刷新后再确认关闭');
      }
      const targetSeqs = options.closeChildren ? this.subtreeSeqs(appId, seq) : [seq];
      const targetRows = new Map<number, ItemRow>();
      for (const target of targetSeqs) {
        const targetRow = target === seq ? row : this.itemRow(appId, target);
        if (targetRow) targetRows.set(target, targetRow);
      }
      if (options.closeChildren && options.expectedTree !== undefined
        && boardSubtreeFingerprint([...targetRows.values()].map(rowToItem)) !== options.expectedTree) {
        throw new BoardError('item_changed', '子任务范围或状态刚变化，请按最新卡片重新确认级联关闭');
      }
      const targets = new Set<number>(targetSeqs);
      const closedSeqs: number[] = [];
      const parentHints = new Set<number>();
      for (const target of targets) {
        const targetRow = targetRows.get(target);
        if (!targetRow) continue;
        const before = rowToItem(targetRow);
        if (isEndedState(before.state)) continue;
        this.dismissCurrentHint(appId, target, targetRow);
        // owner 关闭也离开等待语境：直接状态更新不能留下以后重开时复活的 waiting_on。
        this.stmt(`UPDATE board_items SET state = 'closed', state_at = ?, updated_at = ?, waiting_on = NULL, rev = rev + 1
          WHERE app_id = ? AND seq = ?`).run(now, now, appId, target);
        const baseText = target !== seq
          ? (locale === 'en' ? `Closed by owner through parent #${seq}` : `本人关闭（由父项 #${seq} 联动结束）`)
          : before.state === 'decide' || before.state === 'accept'
            ? (locale === 'en' ? 'Owner closed this item (no further decision needed)' : '本人关闭（无需再拍板）')
            : (locale === 'en' ? 'Owner closed this item (will not proceed)' : '本人关闭（不再推进）');
        this.insertEvent(appId, target, now, 'owner', actorRef, 'state',
          `${baseText}${reason ? `${locale === 'en' ? '; reason: ' : '；原因：'}${reason}` : ''}`);
        // 每一项的草稿都在同一事务收进各自历史，之后的批量提交不会再带上原来的选项。
        this.archiveStaleDrafts(appId, { seq: target, locale, now, before, ownerClosed: true });
        if (before.parentSeq !== undefined) parentHints.add(before.parentSeq);
        closedSeqs.push(target);
      }
      // 所有子孙写完后再刷上级提示，避免级联中途的旧状态影响判断。
      for (const parent of parentHints) this.refreshWrapUpHint(appId, parent);
      return { item: rowToItem(this.itemRow(appId, seq)!), duplicate: false, closedSeqs };
    });
  }

  /**
   * 管家追加一条历史；handled=true 时把这一项【最早一个未执行批次】里的决定标为已执行
   * （时间线上这条历史就是对那条决定的回复）。只标最早批次：同一事项连提多个批次时，
   * 管家按 pending 的批次顺序逐项处理，一条 --handled 不能把后面批次的决定连带标掉。
   * receipt=true 只记录上报回执，保留原进展和巡检状态。
   */
  appendHistory(appId: string, seq: number, text: string,
    opts: { handled?: boolean; receipt?: boolean; actorRef?: string; fileIds?: string[] } = {},
    now = Date.now()): { eventId: number; handled: number } {
    checkLen('历史', text, BOARD_LIMITS.note);
    if (!text.trim()) throw new BoardError('text_required', '历史内容不能为空');
    if (opts.receipt && opts.handled) throw new BoardError('invalid_receipt', '--handled 与 --receipt 不能同时使用');
    return this.tx(() => {
      if (!this.itemRow(appId, seq)) throw new BoardError('item_not_found', `没有 #${seq}`);
      if (opts.receipt) {
        const eventId = this.insertEvent(appId, seq, now, 'steward', opts.actorRef, 'receipt', text.trim(), opts.fileIds ?? []);
        return { eventId, handled: 0 };
      }
      const eventId = this.insertEvent(appId, seq, now, 'steward', opts.actorRef, opts.handled ? 'reply' : 'note', text.trim(), opts.fileIds ?? []);
      let handled = 0;
      if (opts.handled) {
        handled = Number(this.stmt(`UPDATE board_decisions SET handled_at = ?
          WHERE app_id = ? AND seq = ? AND handled_at IS NULL
            AND batch_id = (SELECT MIN(batch_id) FROM board_decisions
              WHERE app_id = ? AND seq = ? AND handled_at IS NULL)`)
          .run(now, appId, seq, appId, seq).changes);
      }
      this.stmt('UPDATE board_items SET updated_at = ? WHERE app_id = ? AND seq = ?').run(now, appId, seq);
      this.clearStaleHint(appId, seq);
      return { eventId, handled };
    });
  }

  // ─── 自动发现可以关的项（后台巡检）──────────────────────────────────────

  /** 没结束的事项判断关闭要看的 PR（去重）：巡检先把它们查好，再调 {@link sweepHints}。 */
  hintPrRefs(appId: string): string[] {
    const rows = this.stmt('SELECT * FROM board_items WHERE app_id = ? ORDER BY seq').all(appId) as ItemRow[];
    const refs = new Set<string>();
    for (const row of rows) {
      const item = rowToItem(row);
      if (isEndedState(item.state)) continue;
      for (const ref of closePrRefs(item, this.links(appId, item.seq))) refs.add(ref);
    }
    return [...refs];
  }

  /**
   * 一个写事务里对每一项的最新内容求提示（判断与落库之间不会被管家的改动插队），只改提示，不改 state、
   * updated_at 和 rev：
   *   - 已结束的项：清掉提示；
   *   - 判断要用的 PR 这轮没查到：保留现有提示；
   *   - 新提示（与现有的 key 不同）：写上并记一条历史；条件不再成立：清掉（不记历史）；
   *   - 管家收起过的 key 跳过，取下一个。
   * 返回当前带提示、但这个 key 还没通知过管家的项（上一轮通知没送到的也在里面，下一轮重试）。
   */
  sweepHints(appId: string, facts: Omit<HintFacts, 'itemState'>, now = facts.now):
    { marked: number; cleared: number; pending: Array<{ seq: number; title: string; hint: BoardHint }> } {
    return this.tx(() => {
      const rows = this.stmt('SELECT * FROM board_items WHERE app_id = ? ORDER BY seq').all(appId) as ItemRow[];
      const states = new Map(rows.map(r => [r.seq, isBoardState(r.state) ? r.state : 'active' as BoardState]));
      const kids = new Map<number, number[]>();
      for (const [c, p] of effectiveParents(rows.map(rowToItem))) kids.set(p, [...(kids.get(p) ?? []), c]);
      const stateAt = new Map(rows.map(r => [r.seq, r.state_at]));
      const full: HintFacts = { ...facts, itemState: seq => states.get(seq), itemStateAt: seq => stateAt.get(seq), children: seq => kids.get(seq) ?? [] };
      // 「该看一眼」看这一项自己最近一次进展（历史里管家或 owner 写的、字段更新），和看板总览的复查口径一致：
      // owner 提交了决定、管家只改了关联，也算复查时间之后动过。
      const ownEvents = this.lastActivityTimes(appId);
      const setHint = this.stmt('UPDATE board_items SET hint_json = ? WHERE app_id = ? AND seq = ?');
      let marked = 0;
      let cleared = 0;
      const pending: Array<{ seq: number; title: string; hint: BoardHint }> = [];
      for (const row of rows) {
        const item = rowToItem(row);
        const current = item.hint;
        let next: BoardHint | undefined = current;
        if (isEndedState(item.state)) {
          next = undefined;
        } else {
          const links = this.links(appId, item.seq);
          const evaluation = evaluateHints({ ...item, updatedAt: Math.max(item.updatedAt, ownEvents.get(item.seq) ?? 0) }, links, full);
          // PR 这轮查不到：只保留靠这些 PR 得出的现有提示；其余照常重算（依赖重开了、条件改了就清掉）。
          const keep = evaluation.unknown && !!current && hintRestsOnPrs(current.key, closePrRefs(item, links));
          if (!keep) {
            const pick = pickHint(evaluation, keyListFromJson(row.hint_dismissed));
            if (!pick) next = undefined;
            // 「可以收尾」还挂着、条件一直成立：子任务集合变了（补记一个已完成的、挪走一个、完成改关闭）不算新的一轮，
            // 不换 key、不重复通知。条件不成立时这条会被清掉（updateItem / 下一轮巡检），之后再成立才是新的一轮。
            else if (current?.key.startsWith('close:children:') && pick.key.startsWith('close:children:')) next = current;
            else if (current?.key !== pick.key) next = { ...pick, at: now };
            // 同一个 key：原因文字可能因 PR 个数之类的写法微调，以第一次为准，不刷新。
          }
        }
        if (next !== current) {
          setHint.run(next ? JSON.stringify(next) : null, appId, item.seq);
          if (next) {
            marked++;
            // 同一 key 在这项的历史里只记一次；A→B→A 也不能把第一次 A 再记一遍。
            // 文案不能代表轮次：不同复查时间、子任务重开再结束都可能得到同一句原因，但新 key 必须留历史。
            const text = hintEventText(next, facts.locale);
            const seen = this.stmt(`SELECT 1 AS seen FROM board_events
              WHERE app_id = ? AND seq = ? AND kind = 'hint' AND hint_key = ? LIMIT 1`)
              .get(appId, item.seq, next.key) as { seen: number } | undefined;
            if (!seen) {
              this.insertEvent(appId, item.seq, now, 'system', undefined, 'hint', text, [], undefined, undefined, undefined, next.key);
            }
          } else {
            cleared++;
          }
        }
        if (next && !keyListFromJson(row.hint_notified).includes(next.key)) {
          pending.push({ seq: item.seq, title: item.title, hint: next });
        }
      }
      return { marked, cleared, pending };
    });
  }

  /**
   * 通知送进管家会话之后记下这些 key（同一个 key 不再通知）；送达失败的回执到了再 {@link unmarkHintsNotified}，
   * 下一轮重试。key 已经变了（期间换了提示）的项不动。
   */
  markHintsNotified(appId: string, entries: ReadonlyArray<{ seq: number; key: string }>): void {
    this.tx(() => {
      for (const e of entries) {
        const row = this.itemRow(appId, e.seq);
        if (!row) continue;
        this.stmt('UPDATE board_items SET hint_notified = ? WHERE app_id = ? AND seq = ?')
          .run(JSON.stringify(appendKey(keyListFromJson(row.hint_notified), e.key)), appId, e.seq);
      }
    });
  }

  unmarkHintsNotified(appId: string, entries: ReadonlyArray<{ seq: number; key: string }>): void {
    this.tx(() => {
      for (const e of entries) {
        const row = this.itemRow(appId, e.seq);
        if (!row) continue;
        const keys = keyListFromJson(row.hint_notified);
        if (!keys.includes(e.key)) continue;
        const next = keys.filter(k => k !== e.key);
        this.stmt('UPDATE board_items SET hint_notified = ? WHERE app_id = ? AND seq = ?')
          .run(next.length ? JSON.stringify(next) : null, appId, e.seq);
      }
    });
  }

  // ─── 子任务提醒 ────────────────────────────────────────────────────────────────

  /** 没结束、且关联了这些群之一的事项（chat 关联，或 thread 所属 chat；含已提醒过的 key）。 */
  itemsForChats(appId: string, chatIds: readonly string[]):
    Array<{ item: BoardItem; links: BoardLink[]; taskNotified: string[] }> {
    if (chatIds.length === 0) return [];
    const wanted = new Set(chatIds);
    const rows = this.stmt('SELECT * FROM board_items WHERE app_id = ? ORDER BY seq').all(appId) as ItemRow[];
    const out: Array<{ item: BoardItem; links: BoardLink[]; taskNotified: string[] }> = [];
    for (const row of rows) {
      const item = rowToItem(row);
      if (isEndedState(item.state)) continue;
      const links = this.links(appId, item.seq);
      const hit = (item.primaryChat && wanted.has(item.primaryChat)) || links.some(l =>
        (l.kind === 'chat' && wanted.has(l.ref))
        || (l.kind === 'thread' && wanted.has(l.ref.split('/')[0]!)));
      if (hit) out.push({ item, links, taskNotified: keyListFromJson(row.task_notified) });
    }
    return out;
  }

  /** 提醒送进管家会话之前记下这些 key；送不出去再 {@link unmarkTaskNotified}。 */
  markTaskNotified(appId: string, entries: ReadonlyArray<{ seq: number; key: string }>): void {
    this.tx(() => {
      for (const e of entries) {
        const row = this.itemRow(appId, e.seq);
        if (!row) continue;
        this.stmt('UPDATE board_items SET task_notified = ? WHERE app_id = ? AND seq = ?')
          .run(JSON.stringify(appendKey(keyListFromJson(row.task_notified), e.key)), appId, e.seq);
      }
    });
  }

  unmarkTaskNotified(appId: string, entries: ReadonlyArray<{ seq: number; key: string }>): void {
    this.tx(() => {
      for (const e of entries) {
        const row = this.itemRow(appId, e.seq);
        if (!row) continue;
        const keys = keyListFromJson(row.task_notified);
        if (!keys.includes(e.key)) continue;
        const next = keys.filter(k => k !== e.key);
        this.stmt('UPDATE board_items SET task_notified = ? WHERE app_id = ? AND seq = ?')
          .run(next.length ? JSON.stringify(next) : null, appId, e.seq);
      }
    });
  }

  links(appId: string, seq: number): BoardLink[] {
    // ord 是同一事项内严格单调的写入序号（见建表注释），单独按它排序即得稳定的作者顺序。
    return (this.stmt('SELECT kind, ref, label, chat_check, chat_name FROM board_links WHERE app_id = ? AND seq = ? ORDER BY ord')
      .all(appId, seq) as Array<{ kind: string; ref: string; label: string | null; chat_check: string | null; chat_name: string | null }>)
      .map(r => ({
        kind: r.kind as BoardLink['kind'], ref: r.ref, ...(r.label ? { label: r.label } : {}),
        ...(r.kind === 'chat' && (r.chat_check === 'verified' || r.chat_check === 'unverified')
          ? { chatCheck: r.chat_check as BoardChatCheck } : {}),
        ...(r.kind === 'chat' && r.chat_name ? { chatName: r.chat_name } : {}),
      }));
  }

  events(appId: string, seq: number, limit = 200): BoardEvent[] {
    return (this.stmt(`SELECT * FROM (SELECT * FROM board_events WHERE app_id = ? AND seq = ? ORDER BY id DESC LIMIT ?)
      ORDER BY id DESC`).all(appId, seq, limit) as Array<{
      id: number; seq: number; at: number; actor: string; actor_ref: string | null; kind: string; text: string;
      file_ids_json: string | null; batch_id: number | null;
    }>).map(r => ({
      id: r.id, seq: r.seq, at: r.at, actor: r.actor as BoardActor,
      ...(r.actor_ref ? { actorRef: r.actor_ref } : {}),
      kind: r.kind as BoardEventKind, text: r.text, fileIds: parseIds(r.file_ids_json),
      ...(r.batch_id !== null ? { batchId: r.batch_id } : {}),
    }));
  }

  listItems(appId: string, view: BoardView, opts: { author?: string; query?: string } = {}): ItemSummary[] {
    const rows = this.stmt('SELECT * FROM board_items WHERE app_id = ? ORDER BY seq').all(appId) as ItemRow[];
    const drafts = new Set(opts.author ? this.listDrafts(appId, opts.author).map(d => d.seq) : []);
    const pending = new Map((this.stmt('SELECT seq, COUNT(*) AS n FROM board_decisions WHERE app_id = ? AND handled_at IS NULL GROUP BY seq')
      .all(appId) as Array<{ seq: number; n: number }>).map(r => [r.seq, r.n]));
    const explainers = this.explainerCounts(appId);
    // 上级、子任务完成情况、最近进展按整张看板算：视图和搜索只决定列哪些项，不改它们的树。
    const all = rows.map(rowToItem);
    const bySeq = new Map(all.map(i => [i.seq, i]));
    const childStats = boardChildStats(all);
    const parents = effectiveParents(all);
    const childrenByParent = new Map<number, BoardItemRef[]>();
    for (const child of all) {
      const parent = parents.get(child.seq);
      if (parent !== undefined) childrenByParent.set(parent, [...(childrenByParent.get(parent) ?? []), itemRef(child)]);
    }
    const ownEvents = this.lastActivityTimes(appId);
    const activity = this.treeActivity(appId, all, ownEvents);
    const q = opts.query?.trim().toLowerCase();
    const out: ItemSummary[] = [];
    for (const item of all) {
      if (!stateInView(item.state, view)) continue;
      const links = this.links(appId, item.seq);
      if (q) {
        const hay = [item.title, item.summary, item.stage, item.repo, item.kind, item.key, `#${item.seq}`,
          ...links.map(l => l.ref), ...links.map(l => l.label), ...links.map(l => l.chatName)].filter(Boolean).join('\n').toLowerCase();
        if (!hay.includes(q)) continue;
      }
      // 上级给实际生效的那个（坏数据里成环、指向不存在的已经断开），页面按它排树，和 parent 字段一致。
      const { parentSeq: _raw, ...fields } = item;
      out.push({
        ...fields,
        ...(parents.has(item.seq) ? { parentSeq: parents.get(item.seq) } : {}),
        links,
        hasDraft: drafts.has(item.seq),
        pendingDecisions: pending.get(item.seq) ?? 0,
        unseen: !!item.stewardEventAt && (!item.ownerSeenAt || item.stewardEventAt > item.ownerSeenAt),
        ...(explainers.get(item.seq) ? { explainers: explainers.get(item.seq) } : {}),
        lastActivityAt: activity.get(item.seq)!,
        ownActivityAt: Math.max(ownEvents.get(item.seq) ?? 0, item.updatedAt, item.createdAt),
        ...(parents.has(item.seq) ? { parent: itemRef(bySeq.get(parents.get(item.seq)!)!) } : {}),
        ...(childStats.has(item.seq) ? { childStats: childStats.get(item.seq) } : {}),
        ...(childrenByParent.has(item.seq) ? { children: childrenByParent.get(item.seq) } : {}),
      });
    }
    // 待拍板按进入该状态的时间（先进先拍）；其它按最近更新。
    // 时间相同时按编号：待拍板里编号小的在前（先建的先拍），其它视图编号大的在前（新建的在前）。
    out.sort((a, b) => view === 'decide'
      ? a.stateAt - b.stateAt || a.seq - b.seq
      : b.updatedAt - a.updatedAt || b.seq - a.seq);
    return out;
  }

  /**
   * Read-only task-snapshot projection. Global counts and the candidate ordering stay in
   * SQLite; at most `limit` items (and only their links) cross into JavaScript. In particular,
   * this does not call listItems(), build the whole tree, or read every pending decision.
   */
  snapshotForSteward(appId: string, input: {
    view: StewardBoardSnapshotView;
    staleHours: number;
    now: number;
    limit: number;
  }): StewardBoardSnapshotResult {
    const limit = Number.isSafeInteger(input.limit) && input.limit > 0 ? Math.min(input.limit, 500) : 50;
    const staleCutoff = input.now - input.staleHours * 3_600_000;
    const cte = `
      WITH activity AS (
        SELECT seq, MAX(at) AS at FROM board_events
        WHERE app_id = ? AND actor != 'system' AND kind NOT IN ('draft', 'receipt') GROUP BY seq
      ), open_items AS (
        SELECT i.*, MAX(i.updated_at, i.created_at, COALESCE(a.at, 0)) AS own_at,
          (SELECT COUNT(*) FROM board_decisions d
            WHERE d.app_id = i.app_id AND d.seq = i.seq AND d.handled_at IS NULL) AS pending_n
        FROM board_items i LEFT JOIN activity a ON a.seq = i.seq
        WHERE i.app_id = ? AND i.state NOT IN ('done', 'closed')
    )`;
    const overviewRow = this.stmt(`${cte}
      SELECT COUNT(*) AS total,
        COALESCE(SUM(state = 'decide'), 0) AS decide,
        COALESCE(SUM(state = 'accept'), 0) AS accept,
        COALESCE(SUM(state = 'active'), 0) AS active,
        COALESCE(SUM(state = 'waiting'), 0) AS waiting,
        COALESCE(SUM(CASE WHEN next_check_at IS NOT NULL AND next_check_at <= ? AND own_at <= next_check_at THEN 1 ELSE 0 END), 0) AS overdueChecks,
        COALESCE(SUM(CASE WHEN own_at < ? THEN 1 ELSE 0 END), 0) AS staleItems,
        COALESCE(SUM(CASE WHEN ? = 'all' OR state = ? THEN 1 ELSE 0 END), 0) AS matching
      FROM open_items`).get(appId, appId, input.now, staleCutoff, input.view, input.view) as {
        total: number; decide: number; accept: number; active: number; waiting: number;
        overdueChecks: number; staleItems: number; matching: number;
      };
    const pending = this.stmt(`SELECT COUNT(DISTINCT d.batch_id) AS n FROM board_decisions d
      JOIN board_items i ON i.app_id = d.app_id AND i.seq = d.seq
      WHERE d.app_id = ? AND d.handled_at IS NULL AND i.state NOT IN ('done', 'closed')`).get(appId) as { n: number };
    const rows = this.stmt(`${cte}
      SELECT * FROM open_items WHERE (? = 'all' OR state = ?)
      ORDER BY CASE
        WHEN pending_n > 0 THEN 0
        WHEN next_check_at IS NOT NULL AND next_check_at <= ? AND own_at <= next_check_at THEN 1
        WHEN state IN ('decide', 'accept') OR own_at < ? THEN 2
        WHEN state = 'active' THEN 3 ELSE 4 END,
        own_at ASC, seq ASC
      LIMIT ?`).all(appId, appId, input.view, input.view, input.now, staleCutoff, limit) as ItemSnapshotRow[];
    const items = rows.map(row => {
      const { parentSeq: _raw, ...item } = rowToItem(row);
      return {
        ...item,
        links: this.links(appId, item.seq),
        // Drafts, tree-derived progress and explainers are intentionally outside this narrow projection.
        hasDraft: false,
        pendingDecisions: row.pending_n,
        unseen: !!item.stewardEventAt && (!item.ownerSeenAt || item.stewardEventAt > item.ownerSeenAt),
        lastActivityAt: row.own_at,
        ownActivityAt: row.own_at,
      };
    });
    return {
      items,
      overview: { ...overviewRow, pendingDecisions: pending.n },
      omittedItems: Math.max(0, overviewRow.matching - items.length),
    };
  }

  counts(appId: string): Record<BoardView, number> {
    const rows = this.stmt('SELECT state, COUNT(*) AS n FROM board_items WHERE app_id = ? GROUP BY state').all(appId) as Array<{ state: string; n: number }>;
    const counts: Record<BoardView, number> = { decide: 0, active: 0, all: 0 };
    for (const r of rows) {
      if (!isBoardState(r.state)) continue;
      counts.all += r.n;
      if (stateInView(r.state, 'decide')) counts.decide += r.n;
      if (stateInView(r.state, 'active')) counts.active += r.n;
    }
    return counts;
  }

  detail(appId: string, seq: number, author?: string): ItemDetail | undefined {
    const item = this.getItem(appId, seq);
    if (!item) return undefined;
    const files = (this.stmt('SELECT * FROM board_files WHERE app_id = ? AND seq = ? ORDER BY ord').all(appId, seq) as FileRow[]).map(rowToFile);
    const all = (this.stmt('SELECT * FROM board_items WHERE app_id = ? ORDER BY seq').all(appId) as ItemRow[]).map(rowToItem);
    const parents = effectiveParents(all);
    const parentSeq = parents.get(seq);
    const parent = parentSeq !== undefined ? all.find(i => i.seq === parentSeq) : undefined;
    const children = all.filter(i => parents.get(i.seq) === seq);
    const stats = boardChildStats(all).get(seq);
    return {
      item,
      links: this.links(appId, seq),
      events: this.events(appId, seq),
      files,
      ...(author ? { draft: this.getDraft(appId, seq, author) } : {}),
      pendingDecisions: this.decisionsFor(appId, seq, true),
      lastActivityAt: this.treeActivity(appId, all).get(seq)!,
      ownActivityAt: Math.max(this.lastActivityTimes(appId).get(seq) ?? 0, item.updatedAt, item.createdAt),
      ...(parent ? { parent: itemRef(parent) } : {}),
      children: children.map(itemRef),
      ...(stats ? { childStats: stats } : {}),
    };
  }

  /**
   * 每项最近一条「有人动过」的历史时间：管家和 owner 写的都算，系统自动记的（巡检提示、覆盖说明）和收进历史的
   * 草稿和上报回执不算进展。
   */
  lastActivityTimes(appId: string): Map<number, number> {
    const rows = this.stmt(`SELECT seq, MAX(at) AS at FROM board_events WHERE app_id = ? AND actor != 'system' AND kind NOT IN ('draft', 'receipt') GROUP BY seq`)
      .all(appId) as Array<{ seq: number; at: number }>;
    return new Map(rows.map(r => [r.seq, r.at]));
  }

  /** 每项的最近进展（历史、字段更新、建项里最晚的），有子任务的取它和子孙里最晚的。 */
  private treeActivity(appId: string, all: readonly BoardItem[], events = this.lastActivityTimes(appId)): Map<number, number> {
    return subtreeLatest(all, new Map(all.map(i => [i.seq, Math.max(events.get(i.seq) ?? 0, i.updatedAt, i.createdAt)])));
  }

  /**
   * Files safe to render on the shared steward-group card. Owner uploads stay private until a
   * non-draft event publishes them; inspect the complete event ledger, not detail()'s bounded window.
   */
  sharedFiles(appId: string, seq: number, files: readonly BoardFile[]): BoardFile[] {
    const rows = this.stmt(`SELECT file_ids_json FROM board_events
      WHERE app_id = ? AND seq = ? AND kind <> 'draft' AND file_ids_json IS NOT NULL`).all(appId, seq) as Array<{ file_ids_json: string | null }>;
    const published = new Set<string>();
    for (const row of rows) for (const id of parseIds(row.file_ids_json)) published.add(id);
    return files.filter(file => file.by === 'steward' || published.has(file.id));
  }

  markSeen(appId: string, seq: number, now = Date.now()): void {
    this.stmt('UPDATE board_items SET owner_seen_at = ? WHERE app_id = ? AND seq = ?').run(now, appId, seq);
  }

  // ─── 附件 ───────────────────────────────────────────────────────────────

  /** 落盘按 sha256 去重；同一张图传两次只存一份文件，但各自有一条元数据。 */
  addFile(appId: string, input: { seq?: number; bytes: Buffer; mime: string; name: string; by: 'owner' | 'steward' },
    now = Date.now()): BoardFile {
    const ext = FILE_EXT[input.mime];
    if (!ext || boardFileKind(input.mime) !== 'image') throw new BoardError('unsupported_file', '只支持 png / jpg / gif / webp 图片');
    const sha256 = createHash('sha256').update(input.bytes).digest('hex');
    const dir = decisionBoardFilesDir(this.dataDir, appId);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const path = join(dir, `${sha256}${ext}`);
    if (!existsSync(path)) {
      const tmp = `${path}.${randomUUID()}.tmp`;
      writeFileSync(tmp, input.bytes, { mode: 0o600 });
      renameSync(tmp, path);
      try { chmodSync(path, 0o600); } catch { /* best effort */ }
    }
    const id = randomUUID().replace(/-/g, '').slice(0, 20);
    if (input.seq !== undefined && !this.itemRow(appId, input.seq)) throw new BoardError('item_not_found', `没有 #${input.seq}`);
    this.stmt(`INSERT INTO board_files (app_id, id, seq, sha256, mime, bytes, name, uploader, created_at, ord)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, (SELECT COALESCE(MAX(ord), 0) + 1 FROM board_files WHERE app_id = ?))`)
      .run(appId, id, input.seq ?? null, sha256, input.mime, input.bytes.length, input.name, input.by, now, appId);
    return { id, ...(input.seq !== undefined ? { seq: input.seq } : {}), sha256, mime: input.mime, bytes: input.bytes.length,
      name: input.name, by: input.by, createdAt: now };
  }

  getFile(appId: string, id: string): { file: BoardFile; path: string } | undefined {
    const row = this.stmt('SELECT * FROM board_files WHERE app_id = ? AND id = ?').get(appId, id) as FileRow | undefined;
    if (!row) return undefined;
    const file = rowToFile(row);
    return { file, path: join(decisionBoardFilesDir(this.dataDir, appId), `${file.sha256}${FILE_EXT[file.mime] ?? ''}`) };
  }

  readFile(appId: string, id: string): { file: BoardFile; data: Buffer } | undefined {
    const found = this.getFile(appId, id);
    if (!found) return undefined;
    try { return { file: found.file, data: readFileSync(found.path) }; } catch { return undefined; }
  }

  /** 每项的图文说明个数（只数已经挂到事项上的）。 */
  explainerCounts(appId: string): Map<number, number> {
    const mimes = Object.keys(BOARD_EXPLAINER_EXT);
    const rows = this.stmt(`SELECT seq, COUNT(*) AS n FROM board_files WHERE app_id = ? AND seq IS NOT NULL
      AND mime IN (${mimes.map(() => '?').join(', ')}) GROUP BY seq`).all(appId, ...mimes) as Array<{ seq: number; n: number }>;
    return new Map(rows.map(r => [r.seq, r.n]));
  }

  /**
   * 暂存区里的文件挪到按 sha256 命名的位置再写元数据。只在 attachExplainers 的事务里调用：同一份暂存
   * 文件被并发 attach 两次时，后一个在写锁里发现它已不在，整个 attach 回滚。
   * 挪动记进 moves，由调用方在回滚时挪回去、提交后删掉内容重复的暂存副本。
   */
  private addStagedFile(appId: string, seq: number, input: StagedFileInput, now: number, moves: StagedMoves): BoardFile {
    const ext = FILE_EXT[input.mime];
    if (!ext || boardFileKind(input.mime) === 'image') throw new BoardError('unsupported_file', '图文说明只支持 .html 说明页和 .mp4 / .webm 视频');
    if (!existsSync(input.path)) throw new BoardError('unknown_file', '说明文件已经不在了，重新 attach');
    const dir = decisionBoardFilesDir(this.dataDir, appId);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const path = join(dir, `${input.sha256}${ext}`);
    if (existsSync(path)) {
      moves.duplicates.push(input.path);
    } else {
      renameSync(input.path, path);
      moves.moved.push({ from: input.path, to: path });
      try { chmodSync(path, 0o600); } catch { /* best effort */ }
    }
    const id = randomUUID().replace(/-/g, '').slice(0, 20);
    this.stmt(`INSERT INTO board_files (app_id, id, seq, sha256, mime, bytes, name, uploader, created_at, ord)
      VALUES (?, ?, ?, ?, ?, ?, ?, 'steward', ?, (SELECT COALESCE(MAX(ord), 0) + 1 FROM board_files WHERE app_id = ?))`)
      .run(appId, id, seq, input.sha256, input.mime, input.bytes, input.name, now, appId);
    return { id, seq, sha256: input.sha256, mime: input.mime, bytes: input.bytes, name: input.name, by: 'steward', createdAt: now };
  }

  /** 管家附截图：文件 + 一条历史，同一事务。 */
  attachFiles(appId: string, seq: number, files: Array<{ bytes: Buffer; mime: string; name: string }>, note: string | undefined,
    actorRef?: string, now = Date.now()): BoardFile[] {
    checkLen('说明', note, BOARD_LIMITS.note);
    return this.tx(() => {
      if (!this.itemRow(appId, seq)) throw new BoardError('item_not_found', `没有 #${seq}`);
      const saved = files.map(f => this.addFile(appId, { ...f, seq, by: 'steward' }, now));
      this.insertEvent(appId, seq, now, 'steward', actorRef, 'attach', note?.trim() || `附了 ${saved.length} 张截图`,
        saved.map(f => f.id));
      return saved;
    });
  }

  /** 管家附图文说明（可同时带截图）：文件 + 一条历史，同一事务。 */
  attachExplainers(appId: string, seq: number, input: { images: Array<{ bytes: Buffer; mime: string; name: string }>; staged: StagedFileInput[] },
    note: string | undefined, actorRef?: string, now = Date.now()): BoardFile[] {
    checkLen('说明', note, BOARD_LIMITS.note);
    const moves: StagedMoves = { moved: [], duplicates: [] };
    let saved: BoardFile[];
    try {
      saved = this.tx(() => {
        if (!this.itemRow(appId, seq)) throw new BoardError('item_not_found', `没有 #${seq}`);
        const files = [
          ...input.staged.map(f => this.addStagedFile(appId, seq, f, now, moves)),
          ...input.images.map(f => this.addFile(appId, { ...f, seq, by: 'steward' }, now)),
        ];
        this.insertEvent(appId, seq, now, 'steward', actorRef, 'attach', note?.trim() || attachSummary(files), files.map(f => f.id));
        return files;
      });
    } catch (error) {
      // 没提交：库里没有行指向这次挪进 files/ 的文件，挪回暂存区（挪不回就删），不留孤儿。
      for (const m of moves.moved) {
        try { renameSync(m.to, m.from); } catch { try { unlinkSync(m.to); } catch { /* 已经不在 */ } }
      }
      throw error;
    }
    for (const path of moves.duplicates) {
      try { unlinkSync(path); } catch { /* 暂存区下次上传时按时间清 */ }
    }
    return saved;
  }

  // ─── 草稿 ───────────────────────────────────────────────────────────────

  getDraft(appId: string, seq: number, author: string): BoardDraft | undefined {
    const r = this.stmt('SELECT * FROM board_drafts WHERE app_id = ? AND seq = ? AND author = ?').get(appId, seq, author) as DraftRow | undefined;
    return r ? rowToDraft(r) : undefined;
  }

  /**
   * 还算待提交的草稿（已结束事项上的不算）。读之前由 service 先 {@link reconcileDrafts}，所以正常情况下不会有
   * 要跳过的；这里再按状态挡一次，旧构建回滚期间留下的也不会算进「提交 N 项」。
   */
  listDrafts(appId: string, author: string): BoardDraft[] {
    // 同一毫秒保存的几份草稿按编号排，不留给 SQLite 自行决定。
    return (this.stmt(`SELECT d.* FROM board_drafts d JOIN board_items i ON i.app_id = d.app_id AND i.seq = d.seq
      WHERE d.app_id = ? AND d.author = ? AND i.state NOT IN ('done', 'closed') ORDER BY d.updated_at, d.seq`)
      .all(appId, author) as DraftRow[]).map(rowToDraft);
  }

  /**
   * 空草稿（没选项、没文字、没图）等于删除。
   *
   * askKey 是页面打开这一项时看到的那一轮拍板（详情接口给的 draftAskKey）；不带（旧页面）按现在这一轮算。
   * 页面看到的那一轮已经不在了（管家改了状态、问题或选项，原来的草稿已收进历史），或这一项已经结束：非空的内容不存成
   * 草稿，收进这一项的历史留底再拒绝（draft_outdated，旧 daemon 不会回这个码，页面据此才敢清空输入框）——不把写给旧问题
   * 的内容记到新的一轮上，也不让离开页面时补存的最后几个字悄悄丢掉。空草稿照常删除。
   *
   * 选项只在待拍板 / 待验收时能选：进行中、等待中的事项上留着的旧选项不再是要定的事，带了就去掉、只存文字和图
   *（新页面本来就不发，旧页面发了也不至于整份存不进去）；只剩一个选项、别的什么都没有时拒绝（choice_not_deciding）。
   */
  putDraft(appId: string, seq: number, author: string, input: { choice?: string; text?: string; fileIds?: string[]; baseRev: number; askKey?: string; archive?: boolean },
    now = Date.now(), locale: Locale = 'zh'): BoardDraft | undefined {
    const text = (input.text ?? '').replace(/\r\n/g, '\n');
    checkLen('决定', text, BOARD_LIMITS.longText);
    const fileIds = [...new Set(input.fileIds ?? [])];
    if (fileIds.length > BOARD_LIMITS.filesPerDraft) throw new BoardError('too_many_files', `每项最多附 ${BOARD_LIMITS.filesPerDraft} 张图`);
    const item = this.getItem(appId, seq);
    if (!item) throw new BoardError('item_not_found', `没有 #${seq}`);
    let choice = input.choice?.trim() || undefined;
    if (!choice && !text.trim() && fileIds.length === 0) {
      this.clearDraft(appId, seq, author);
      return undefined;
    }
    for (const id of fileIds) {
      const f = this.getFile(appId, id);
      if (!f || f.file.by !== 'owner') throw new BoardError('unknown_file', '附图不存在');
    }
    const current = draftAskKey(item);
    // 不带、格式不对、或是旧版本指纹算法算的（页面在服务端升级前打开）：按现在这一轮算。
    let seen = input.askKey !== undefined && DRAFT_ASK_KEY_RE.test(input.askKey) && isCurrentDraftAskKey(input.askKey) ? input.askKey : current;
    // 选了选项就是写给某一轮拍板的：页面报「不针对问题」（空串）却带着选项时，按现在这一轮记，不当成随手写的说明。
    if (choice && seen === '' && isAskingState(item.state)) seen = current;
    const late = isEndedState(item.state) ? 'ended' as const : seen !== '' && seen !== current ? (isAskingState(item.state) ? 'ask_changed' as const : 'left' as const) : undefined;
    // archive：页面清空输入框之后才传完的图——只收进历史，不存成草稿（不能顶掉别的标签页刚存的那份）。
    if (input.archive) {
      this.tx(() => this.archiveDraftContent(appId, { seq, author, ...(choice ? { choice } : {}), text, fileIds, baseRev: input.baseRev, updatedAt: now },
        late ?? 'unsaved', item, undefined, locale, now, { dedupe: true, askKey: seen }));
      return this.getDraft(appId, seq, author);
    }
    if (late) {
      this.tx(() => this.archiveDraftContent(appId, { seq, author, ...(choice ? { choice } : {}), text, fileIds, baseRev: input.baseRev, updatedAt: now },
        late, item, undefined, locale, now, { dedupe: true, askKey: seen }));
      throw new BoardError('draft_outdated', late === 'ended'
        ? '这一项已经结束，不能再保存决定草稿；刚写的内容已收进这一项的历史。'
        : '这一项在你写草稿时被管家改过（状态或待拍板的问题 / 选项变了），这次没有存成草稿，刚写的内容已收进这一项的历史。'
          + '先看一眼最新内容再决定要不要重写。');
    }
    if (choice && !isAskingState(item.state)) {
      if (!text.trim() && fileIds.length === 0) {
        throw new BoardError('choice_not_deciding', '这一项现在不在待拍板，不能选选项；要说什么写在说明里');
      }
      choice = undefined;
    }
    if (choice && !item.options.some(o => o.key === choice)) throw new BoardError('unknown_choice', `没有选项 ${choice}`);
    this.stmt(`INSERT INTO board_drafts (app_id, seq, author, choice, text, file_ids_json, base_rev, updated_at, ask_key, ask_key_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(app_id, seq, author) DO UPDATE SET choice = excluded.choice, text = excluded.text,
        file_ids_json = excluded.file_ids_json, base_rev = excluded.base_rev, updated_at = excluded.updated_at,
        ask_key = excluded.ask_key, ask_key_at = excluded.ask_key_at`)
      .run(appId, seq, author, choice ?? null, text, JSON.stringify(fileIds), input.baseRev, now, seen, now);
    return this.getDraft(appId, seq, author);
  }

  clearDraft(appId: string, seq: number, author: string): void {
    this.stmt('DELETE FROM board_drafts WHERE app_id = ? AND seq = ? AND author = ?').run(appId, seq, author);
  }

  /** 不再算待提交的草稿（见 {@link draftArchiveReason}），连同它所在的事项和原因。只给 seq 时只看这一项。 */
  private staleDrafts(appId: string, seq?: number): Array<{ row: DraftRow; item: BoardItem; reason: DraftArchiveReason }> {
    const rows = (seq === undefined
      ? this.stmt('SELECT * FROM board_drafts WHERE app_id = ? ORDER BY seq, author').all(appId)
      : this.stmt('SELECT * FROM board_drafts WHERE app_id = ? AND seq = ? ORDER BY author').all(appId, seq)) as DraftRow[];
    const out: Array<{ row: DraftRow; item: BoardItem; reason: DraftArchiveReason }> = [];
    for (const row of rows) {
      const item = this.getItem(appId, row.seq);
      const reason = item && draftArchiveReason({ askKey: draftRowAskKey(row), updatedAt: row.updated_at }, item);
      if (item && reason) out.push({ row, item, reason });
    }
    return out;
  }

  /**
   * 在调用方的事务里把不再算待提交的草稿收进历史：每份记一条 owner 的 draft 历史（原话、选项、附图），附图挂到
   * 这一项上，然后删掉草稿。返回收掉的事项编号。
   */
  private archiveStaleDrafts(appId: string, opts: { seq?: number; locale?: Locale; now?: number; before?: BoardItem; ownerClosed?: boolean }): number[] {
    const archived: number[] = [];
    const now = opts.now ?? Date.now();
    for (const { row, item, reason: found } of this.staleDrafts(appId, opts.seq)) {
      const reason: DraftArchiveReason = found === 'ended' && opts.ownerClosed ? 'owner_closed' : found;
      const askKey = draftRowAskKey(row);
      // 选项原文按草稿写给的那一版取：updateItem 里是改之前的事项；旧草稿不知道写给哪一版，按现在的取。
      const source = [opts.before, item].find(v => v && (askKey === null || draftAskKey(v) === askKey));
      this.archiveDraftContent(appId, rowToDraft(row), reason, item, source?.options, opts.locale ?? 'zh', now, { askKey });
      this.clearDraft(appId, row.seq, row.author);
      if (!archived.includes(row.seq)) archived.push(row.seq);
    }
    return archived;
  }

  /**
   * 在调用方的事务里把一份草稿内容记成一条 owner 的 draft 历史（原话、选项、附图），附图挂到这一项上。
   *
   * dedupe 只给迟到的保存用：离开页面时的补存常常就是刚收进去的那一份。按结构化内容 + 生命周期判重，
   * 不受历史文案 locale 影响；空串 askKey 也参与。最近一次状态事件的自增 id 能把同毫秒重开也隔开。
   * 管家改状态 / 选项时第一次收一份草稿不去重——同一个选项键在两轮里可能是两个意思。
   */
  private archiveDraftContent(appId: string, draft: BoardDraft, reason: DraftArchiveReason, item: BoardItem,
    labels: readonly BoardOption[] | undefined, locale: Locale, now: number, opts: { dedupe?: boolean; askKey?: string | null } = {}): void {
    const text = draftArchiveText(draft, reason, item, labels, locale);
    // updateItem / closeInChat 都先写状态事件再收草稿，所以首次归档和之后的迟到保存看到的是同一个 id。
    // 只有老数据可能没有状态事件，才退回毫秒时间戳；新一轮真实状态切换总会分配新的自增 id。
    const stateEvent = this.stmt(`SELECT id FROM board_events WHERE app_id = ? AND seq = ? AND kind = 'state' ORDER BY id DESC LIMIT 1`)
      .get(appId, draft.seq) as { id: number } | undefined;
    const lifecycle = stateEvent?.id ?? `at:${item.stateAt}`;
    const dedupeKey = typeof opts.askKey === 'string' ? draftDedupeKey(draft, lifecycle, opts.askKey) : null;
    if (opts.dedupe && dedupeKey) {
      const last = this.stmt(`SELECT dedupe_key FROM board_events WHERE app_id = ? AND seq = ? AND kind = 'draft' ORDER BY id DESC LIMIT 1`)
        .get(appId, draft.seq) as { dedupe_key: string | null } | undefined;
      if (last?.dedupe_key === dedupeKey) return;
    }
    for (const fid of draft.fileIds) {
      this.stmt('UPDATE board_files SET seq = ? WHERE app_id = ? AND id = ? AND seq IS NULL').run(draft.seq, appId, fid);
    }
    this.insertEvent(appId, draft.seq, now, 'owner', draft.author, 'draft', text, draft.fileIds, undefined, opts.askKey ?? null, dedupeKey);
  }

  /**
   * 把不再算待提交的草稿收进历史（单独调用，自己开事务）。列表、详情、提交之前都会调：管家改状态 / 问题时
   * updateItem 已经在同一事务里收过，这里兜住旧构建留下的（含已结束事项上的老草稿）。先在事务外看一眼，
   * 没有要收的就不加写锁。
   */
  reconcileDrafts(appId: string, opts: { seq?: number; locale?: Locale; now?: number } = {}): number[] {
    if (!this.staleDrafts(appId, opts.seq).length) return [];
    return this.tx(() => this.archiveStaleDrafts(appId, opts));
  }

  // ─── 提交批次 ───────────────────────────────────────────────────────────

  /**
   * 一个事务：核对草稿 → 建批次 → 写决定 → 历史记一笔 → 删草稿。同一个 nonce 重复提交
   * 返回已有批次（duplicate=true），不建第二个。
   */
  submit(appId: string, input: SubmitInput, now = Date.now()): { batch: BoardBatch; decisions: BoardDecision[]; duplicate: boolean } {
    if (!input.nonce || input.nonce.length > 100) throw new BoardError('invalid_nonce');
    if (!input.items.length) throw new BoardError('nothing_to_submit', '没有要提交的草稿');
    return this.tx(() => {
      const dup = this.stmt('SELECT id FROM board_batches WHERE app_id = ? AND nonce = ?').get(appId, input.nonce) as { id: number } | undefined;
      if (dup) {
        return { batch: this.getBatch(appId, dup.id)!, decisions: this.batchDecisions(appId, dup.id), duplicate: true };
      }
      const seen = new Set<number>();
      const drafts: Array<{ draft: BoardDraft; item: BoardItem }> = [];
      for (const it of input.items) {
        if (seen.has(it.seq)) continue;
        seen.add(it.seq);
        const draft = this.getDraft(appId, it.seq, input.author);
        if (!draft) throw new BoardError('draft_missing', `#${it.seq} 的草稿已经不在了，刷新后再提交`);
        if (draft.updatedAt !== it.draftUpdatedAt) throw new BoardError('draft_changed', `#${it.seq} 的草稿在别处改过，刷新后再提交`);
        if (it.contentHash !== undefined && boardDraftContentFingerprint(draft) !== it.contentHash) {
          throw new BoardError('draft_changed', `#${it.seq} 的草稿内容在确认后改过，刷新后再提交`);
        }
        const item = this.getItem(appId, it.seq);
        if (!item) throw new BoardError('item_not_found', `没有 #${it.seq}`);
        if (isEndedState(item.state)) throw new BoardError('item_ended', `#${it.seq} 已结束，不能再提交决定，刷新后去掉这一项再提交`);
        drafts.push({ draft, item });
      }
      const id = ((this.stmt('SELECT MAX(id) AS m FROM board_batches WHERE app_id = ?').get(appId) as { m: number | null }).m ?? 0) + 1;
      this.stmt(`INSERT INTO board_batches (app_id, id, author, author_name, nonce, created_at, delivery, attempts)
        VALUES (?, ?, ?, ?, ?, ?, 'pending', 0)`).run(appId, id, input.submitter ?? input.author, input.authorName ?? null, input.nonce, now);
      const decisions: BoardDecision[] = [];
      for (const { draft, item } of drafts) {
        this.stmt(`INSERT INTO board_decisions (app_id, batch_id, seq, choice, text, file_ids_json, item_rev, ask_key)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(appId, id, item.seq, draft.choice ?? null, draft.text,
          JSON.stringify(draft.fileIds), item.rev, decisionAskKey(item));
        for (const fid of draft.fileIds) {
          this.stmt('UPDATE board_files SET seq = ? WHERE app_id = ? AND id = ? AND seq IS NULL').run(item.seq, appId, fid);
        }
        const summary = [draft.choice ? `选 ${draft.choice}` : '', draft.text.trim()].filter(Boolean).join('：') || '（附图）';
        this.insertEvent(appId, item.seq, now, 'owner', input.submitter ?? input.author, 'decision', summary, draft.fileIds, id);
        // 网页草稿可能写在选项改动之前：选的选项已经不在、或事项已不在待拍板时，这份草稿不算「以后提交的
        // 决定」，不去覆盖卡片上的决定（照旧作为普通的一批送达，由管家按 guide 核对）。
        if (item.state === 'decide' && (!draft.choice || item.options.some(o => o.key === draft.choice))) {
          this.supersedeEarlier(appId, item.seq, id, 'web', now);
        }
        this.clearDraft(appId, item.seq, input.author);
        decisions.push({ batchId: id, seq: item.seq, ...(draft.choice ? { choice: draft.choice } : {}), text: draft.text,
          fileIds: draft.fileIds, itemRev: item.rev, askKey: decisionAskKey(item) });
      }
      return { batch: this.getBatch(appId, id)!, decisions, duplicate: false };
    });
  }

  /**
   * 卡片上点的一次决定：一个事务里建批次、写决定和历史，不经草稿（网页上那份草稿原样留着，
   * 之后网页再提交就按「以后提交的为准」覆盖这次）。同一个 nonce 重复提交返回已有批次。
   */
  submitCard(appId: string, input: CardSubmitInput, now = Date.now()): { batch: BoardBatch; decision: BoardDecision; duplicate: boolean; supersedes: number[] } {
    return this.submitSingle(appId, input, 'card', now);
  }

  /**
   * 本机外部客户端（`botmux owner-board decide`）的一次决定：和卡片一样一项一批、不经草稿、以后提交的为准，
   * 批次来源记 'local'，历史里注明「本机客户端」。
   */
  submitLocal(appId: string, input: CardSubmitInput, now = Date.now()): { batch: BoardBatch; decision: BoardDecision; duplicate: boolean; supersedes: number[] } {
    return this.submitSingle(appId, input, 'local', now);
  }

  private submitSingle(appId: string, input: CardSubmitInput, source: 'card' | 'local', now: number): { batch: BoardBatch; decision: BoardDecision; duplicate: boolean; supersedes: number[] } {
    if (!input.nonce || input.nonce.length > 100) throw new BoardError('invalid_nonce');
    const text = input.text.replace(/\r\n/g, '\n');
    checkLen('说明', text, BOARD_LIMITS.longText);
    const choice = input.choice?.trim() || undefined;
    if (!choice && !text.trim()) throw new BoardError('nothing_to_submit', '要选一个选项或写一句说明');
    return this.tx(() => {
      const dup = this.stmt('SELECT id FROM board_batches WHERE app_id = ? AND nonce = ?').get(appId, input.nonce) as { id: number } | undefined;
      if (dup) {
        const decision = this.batchDecisions(appId, dup.id)[0]!;
        return { batch: this.getBatch(appId, dup.id)!, decision, duplicate: true, supersedes: this.supersededBy(appId, dup.id, decision.seq) };
      }
      const item = this.getItem(appId, input.seq);
      if (!item) throw new BoardError('item_not_found', `没有 #${input.seq}`);
      input.verify(item);
      if (choice && !item.options.some(o => o.key === choice)) throw new BoardError('unknown_choice', `没有选项 ${choice}`);
      const id = ((this.stmt('SELECT MAX(id) AS m FROM board_batches WHERE app_id = ?').get(appId) as { m: number | null }).m ?? 0) + 1;
      this.stmt(`INSERT INTO board_batches (app_id, id, author, author_name, nonce, created_at, delivery, attempts, source)
        VALUES (?, ?, ?, ?, ?, ?, 'pending', 0, ?)`).run(appId, id, input.submitter, input.authorName ?? null, input.nonce, now, source);
      const askKey = decisionAskKey(item);
      this.stmt(`INSERT INTO board_decisions (app_id, batch_id, seq, choice, text, file_ids_json, item_rev, ask_key)
        VALUES (?, ?, ?, ?, ?, '[]', ?, ?)`).run(appId, id, item.seq, choice ?? null, text, item.rev, askKey);
      const summary = [choice ? `选 ${choice}` : '', text.trim()].filter(Boolean).join('：');
      this.insertEvent(appId, item.seq, now, 'owner', input.submitter, 'decision',
        `${summary}${source === 'card' ? '（飞书卡片）' : '（本机客户端）'}`, [], id);
      // 覆盖只在待拍板时发生（与网页提交同一口径）；卡片本身只在待拍板时可点，待验收的说明逐条都交给管家。
      const supersedes = item.state === 'decide' ? this.supersedeEarlier(appId, item.seq, id, source, now) : [];
      const decision: BoardDecision = { batchId: id, seq: item.seq, ...(choice ? { choice } : {}), text, fileIds: [], itemRev: item.rev, askKey };
      return { batch: this.getBatch(appId, id)!, decision, duplicate: false, supersedes };
    });
  }

  /**
   * 同一项又有了新决定时，较早的、还没执行的决定以新的为准（以后提交的为准）。只在点了就交的来源（卡片、
   * 本机客户端）参与时生效（新决定来自它们，或较早的那条来自它们）：网页上连续提交的几批仍按原来的规则逐批执行。
   *
   *   - 较早那批还没送到管家（pending / failed）：直接作废——记 superseded_by，同时记 handled_at，
   *     它不再算待执行，`--handled` 也不会落到它头上；之后真被投递时消息里写明「不用执行」。
   *   - 已经送到或正在送（dispatched / delivered）：管家可能已经在做，不能替它作废。只记 superseded_by，
   *     仍按批次顺序待执行：管家按 guide 先把那条按实际情况 `--handled`（做了什么，或「已被覆盖，未执行」），
   *     再执行新的一条。`--handled` 永远落在最早的未执行决定上，所以账本与管家实际做的事一致。
   *
   * 在调用方的事务里执行；返回被覆盖的批次号。
   */
  private supersedeEarlier(appId: string, seq: number, batchId: number, source: BatchSource, now: number): number[] {
    const rows = this.stmt(`SELECT d.batch_id AS batch_id, b.source AS source, b.delivery AS delivery FROM board_decisions d
      JOIN board_batches b ON b.app_id = d.app_id AND b.id = d.batch_id
      WHERE d.app_id = ? AND d.seq = ? AND d.batch_id < ? AND d.handled_at IS NULL AND d.superseded_by IS NULL
      ORDER BY d.batch_id`).all(appId, seq, batchId) as Array<{ batch_id: number; source: string | null; delivery: string }>;
    const hit = rows.filter(r => isInstantBatchSource(source) || isInstantBatchSource(r.source));
    for (const old of hit) {
      const voided = old.delivery === 'pending' || old.delivery === 'failed';
      this.stmt(`UPDATE board_decisions SET superseded_by = ?, handled_at = CASE WHEN ? THEN ? ELSE handled_at END
        WHERE app_id = ? AND batch_id = ? AND seq = ?`).run(batchId, voided ? 1 : 0, now, appId, old.batch_id, seq);
    }
    if (hit.length) {
      this.insertEvent(appId, seq, now, 'system', undefined, 'note',
        `批次 #${batchId} 覆盖了批次 ${hit.map(r => `#${r.batch_id}`).join('、')} 里对这一项的决定（以后提交的为准）`, [], batchId);
    }
    return hit.map(r => r.batch_id);
  }

  /** 这个批次里对 seq 的决定覆盖了哪些较早批次。 */
  supersededBy(appId: string, batchId: number, seq: number): number[] {
    return this.supersededDetail(appId, batchId, seq).map(r => r.batchId);
  }

  /** 同上，带上那条现在是否已不用执行（作废，或管家已经 --handled）。 */
  supersededDetail(appId: string, batchId: number, seq: number): Array<{ batchId: number; settled: boolean }> {
    return (this.stmt('SELECT batch_id, handled_at FROM board_decisions WHERE app_id = ? AND seq = ? AND superseded_by = ? ORDER BY batch_id')
      .all(appId, seq, batchId) as Array<{ batch_id: number; handled_at: number | null }>)
      .map(r => ({ batchId: r.batch_id, settled: r.handled_at !== null }));
  }

  /** 这一项最近的一条决定（含已执行 / 被覆盖的），卡片据此显示「已选 X」。 */
  latestDecision(appId: string, seq: number): BoardDecision | undefined {
    const r = this.stmt('SELECT * FROM board_decisions WHERE app_id = ? AND seq = ? ORDER BY batch_id DESC LIMIT 1').get(appId, seq) as DecisionRow | undefined;
    return r ? rowToDecision(r) : undefined;
  }

  // ─── 拍板卡片 ───────────────────────────────────────────────────────────

  /**
   * 事项当前状态轮次的严格单调标识：取最近一次 create/state 事件的自增 id，
   * 同一毫秒内多次状态切换也会分配不同轮次；老库无事件时退回 stateAt。
   */
  stateRound(appId: string, seq: number, item?: Pick<BoardItem, 'stateAt'>): string {
    const row = this.stmt(`SELECT id FROM board_events WHERE app_id = ? AND seq = ? AND kind IN ('create', 'state') ORDER BY id DESC LIMIT 1`)
      .get(appId, seq) as { id: number } | undefined;
    if (row) return `e:${row.id}`;
    const stateAt = item?.stateAt ?? this.getItem(appId, seq)?.stateAt ?? 0;
    return `at:${stateAt}`;
  }

  /**
   * 判断某批次的决定是否属于事项当前状态轮次：按 board_events 中 decision 与最新 create/state
   * 事件的自增 id 先后判定（同毫秒跨轮也能准确隔离）；老库缺失任一事件时回退到时间戳比较。
   */
  isDecisionInCurrentRound(
    appId: string,
    item: Pick<BoardItem, 'seq' | 'stateAt'>,
    batch: Pick<BoardBatch, 'id' | 'createdAt'>,
  ): boolean {
    const stateRow = this.stmt(`SELECT id FROM board_events WHERE app_id = ? AND seq = ? AND kind IN ('create', 'state') ORDER BY id DESC LIMIT 1`)
      .get(appId, item.seq) as { id: number } | undefined;
    const decisionRow = this.stmt(`SELECT id FROM board_events WHERE app_id = ? AND seq = ? AND kind = 'decision' AND batch_id = ? ORDER BY id DESC LIMIT 1`)
      .get(appId, item.seq, batch.id) as { id: number } | undefined;
    if (stateRow && decisionRow) return decisionRow.id > stateRow.id;
    return batch.createdAt >= item.stateAt;
  }

  getCard(appId: string, seq: number): BoardCardRecord | undefined {
    const r = this.stmt('SELECT * FROM board_cards WHERE app_id = ? AND seq = ?').get(appId, seq) as
      { seq: number; chat_id: string; message_id: string; hash: string; round?: string | null; pending_chat_id?: string | null;
        send_uuid?: string | null; render_token?: string | null; created_at: number; updated_at: number } | undefined;
    return r ? {
      seq: r.seq, chatId: r.chat_id, messageId: r.message_id, hash: r.hash,
      ...(r.round ? { round: r.round } : {}),
      ...(r.pending_chat_id ? { pendingChatId: r.pending_chat_id } : {}),
      ...(r.send_uuid ? { sendUuid: r.send_uuid } : {}),
      ...(r.render_token ? { renderToken: r.render_token } : {}),
      createdAt: r.created_at, updatedAt: r.updated_at,
    } : undefined;
  }

  /** 全部卡片记录（启动时对一遍：补发没发出去的、刷新内容过期的）。 */
  listCards(appId: string): BoardCardRecord[] {
    return (this.stmt('SELECT seq FROM board_cards WHERE app_id = ? ORDER BY seq').all(appId) as Array<{ seq: number }>)
      .map(r => this.getCard(appId, r.seq)!).filter(Boolean);
  }

  /** 卡片记录。messageId 为空串 = 要发、还没确认发出（发卡前先落这一行，发失败或进程死了之后据此重发）。 */
  putCard(
    appId: string,
    rec: { seq: number; chatId: string; messageId: string; hash: string; round?: string; pendingChatId?: string; sendUuid?: string; renderToken?: string },
    now = Date.now(),
  ): void {
    this.stmt(`INSERT INTO board_cards (app_id, seq, chat_id, message_id, hash, round, pending_chat_id, send_uuid, render_token, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(app_id, seq) DO UPDATE SET
        created_at = CASE WHEN board_cards.message_id = excluded.message_id THEN board_cards.created_at ELSE excluded.created_at END,
        round = CASE WHEN board_cards.message_id = excluded.message_id THEN COALESCE(board_cards.round, excluded.round) ELSE excluded.round END,
        chat_id = excluded.chat_id, message_id = excluded.message_id, hash = excluded.hash,
        pending_chat_id = excluded.pending_chat_id, send_uuid = excluded.send_uuid,
        render_token = excluded.render_token, updated_at = excluded.updated_at`)
      .run(appId, rec.seq, rec.chatId, rec.messageId, rec.hash, rec.round ?? null, rec.pendingChatId ?? null,
        rec.sendUuid ?? null, rec.renderToken ?? null, now, now);
  }

  deleteCard(appId: string, seq: number): void {
    this.stmt('DELETE FROM board_cards WHERE app_id = ? AND seq = ?').run(appId, seq);
  }

  getBatch(appId: string, id: number): BoardBatch | undefined {
    const r = this.stmt('SELECT * FROM board_batches WHERE app_id = ? AND id = ?').get(appId, id) as BatchRow | undefined;
    return r ? rowToBatch(r) : undefined;
  }

  /** Lark action retries carry the original nonce even after their drafts were consumed. */
  batchByNonce(appId: string, nonce: string): BoardBatch | undefined {
    const r = this.stmt('SELECT id FROM board_batches WHERE app_id = ? AND nonce = ?').get(appId, nonce) as { id: number } | undefined;
    return r ? this.getBatch(appId, r.id) : undefined;
  }

  listBatches(appId: string, limit = 20): BoardBatch[] {
    return (this.stmt('SELECT * FROM board_batches WHERE app_id = ? ORDER BY id DESC LIMIT ?').all(appId, limit) as BatchRow[]).map(rowToBatch);
  }

  /** 还没送达的批次（pending / failed），daemon 起来后补投。 */
  undeliveredBatches(appId: string): BoardBatch[] {
    return (this.stmt(`SELECT * FROM board_batches WHERE app_id = ? AND delivery != 'delivered' ORDER BY id`).all(appId) as BatchRow[]).map(rowToBatch);
  }

  batchDecisions(appId: string, batchId: number): BoardDecision[] {
    return (this.stmt('SELECT * FROM board_decisions WHERE app_id = ? AND batch_id = ? ORDER BY seq').all(appId, batchId) as DecisionRow[]).map(rowToDecision);
  }

  decisionsFor(appId: string, seq: number, onlyPending: boolean): BoardDecision[] {
    const sql = onlyPending
      ? 'SELECT * FROM board_decisions WHERE app_id = ? AND seq = ? AND handled_at IS NULL ORDER BY batch_id'
      : 'SELECT * FROM board_decisions WHERE app_id = ? AND seq = ? ORDER BY batch_id';
    return (this.stmt(sql).all(appId, seq) as DecisionRow[]).map(rowToDecision);
  }

  pendingDecisions(appId: string): BoardDecision[] {
    return (this.stmt('SELECT * FROM board_decisions WHERE app_id = ? AND handled_at IS NULL ORDER BY batch_id, seq').all(appId) as DecisionRow[]).map(rowToDecision);
  }

  markBatchAttempt(appId: string, id: number): void {
    this.stmt('UPDATE board_batches SET attempts = attempts + 1 WHERE app_id = ? AND id = ?').run(appId, id);
  }

  /**
   * 投递动作开始前把本批次置为 dispatched 并落下稳定回合 id（pending/failed → dispatched，
   * delivered 终态不倒退）。进程死在 deliver() 内部时，重启补投看到的是【结果未知】：
   * 横幅可能已发、回合也可能已经进过 CLI，无法确认——一律转 failed(delivery_interrupted)
   * 让 owner 重投（同 turnId，存活 worker 内存去重挡二次执行），绝不假设成功补登 delivered。
   * deliver() 抛错时由 markBatchFailed 退回 failed，批次可以重投。
   */
  markBatchDispatched(appId: string, id: number, turnId: string): void {
    // 只写状态与回合 id；dispatched 不代表已送达，delivered_at 留给 markBatchDelivered。
    this.stmt(`UPDATE board_batches SET delivery = 'dispatched', turn_id = ?, error = NULL
      WHERE app_id = ? AND id = ? AND delivery != 'delivered'`)
      .run(turnId, appId, id);
  }

  /**
   * deliver() 成功返回后落终态。返回 false 表示落库前批次已被异步失败回执标成 failed
   *（回执先于 deliver 的 resolve 到达，worker 判定权威）：不覆盖它，批次留 failed 可重投。
   */
  markBatchDelivered(appId: string, id: number, info: { sessionId?: string; turnId: string }, now = Date.now()): boolean {
    const result = this.stmt(`UPDATE board_batches SET delivery = 'delivered', session_id = ?, turn_id = ?, delivered_at = ?, error = NULL
      WHERE app_id = ? AND id = ? AND delivery != 'failed'`)
      .run(info.sessionId ?? null, info.turnId, now, appId, id);
    return result.changes > 0;
  }

  /** delivered 之后迟到的失败不改状态；dispatched/pending 期间收到失败回执回退 failed（结果未知，留给重投）。 */
  markBatchFailed(appId: string, id: number, error: string): void {
    // 顺带清掉 delivered_at：dispatched/failed 都不代表已送达，留着旧时间戳会误导报表与清理。
    this.stmt(`UPDATE board_batches SET delivery = 'failed', error = ?, delivered_at = NULL
      WHERE app_id = ? AND id = ? AND delivery != 'delivered'`)
      .run(error.slice(0, 500), appId, id);
  }
}

interface FileRow { id: string; seq: number | null; sha256: string; mime: string; bytes: number; name: string; uploader: string; created_at: number }
function rowToFile(r: FileRow): BoardFile {
  return { id: r.id, ...(r.seq !== null ? { seq: r.seq } : {}), sha256: r.sha256, mime: r.mime, bytes: r.bytes, name: r.name,
    by: r.uploader === 'steward' ? 'steward' : 'owner', createdAt: r.created_at };
}

interface BatchRow {
  id: number; author: string; author_name: string | null; created_at: number; delivery: string; attempts: number;
  session_id: string | null; turn_id: string | null; delivered_at: number | null; error: string | null;
  /** 补列前的旧库读出来没有这一列。 */
  source?: string | null;
}
function rowToBatch(r: BatchRow): BoardBatch {
  return {
    id: r.id, author: r.author, ...(r.author_name ? { authorName: r.author_name } : {}), createdAt: r.created_at,
    delivery: r.delivery === 'delivered' || r.delivery === 'failed' || r.delivery === 'dispatched' ? r.delivery : 'pending', attempts: r.attempts,
    ...(r.session_id ? { sessionId: r.session_id } : {}), ...(r.turn_id ? { turnId: r.turn_id } : {}),
    ...(r.delivered_at ? { deliveredAt: r.delivered_at } : {}), ...(r.error ? { error: r.error } : {}),
    ...(r.source === 'card' || r.source === 'local' ? { source: r.source } : {}),
  };
}

interface DecisionRow {
  batch_id: number; seq: number; choice: string | null; text: string; file_ids_json: string; item_rev: number; handled_at: number | null;
  superseded_by?: number | null;
  ask_key?: string | null;
}
function rowToDecision(r: DecisionRow): BoardDecision {
  return { batchId: r.batch_id, seq: r.seq, ...(r.choice ? { choice: r.choice } : {}), text: r.text, fileIds: parseIds(r.file_ids_json),
    itemRev: r.item_rev, ...(r.handled_at ? { handledAt: r.handled_at } : {}),
    ...(r.superseded_by ? { supersededBy: r.superseded_by } : {}), ...(r.ask_key ? { askKey: r.ask_key } : {}) };
}
