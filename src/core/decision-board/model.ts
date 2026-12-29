/**
 * 决策看板（管家 bot 名下的 owner 拍板队列）的纯模型：类型、取值校验、关联链接、
 * 批次消息与管家规则文本。不碰磁盘、不碰网络，daemon / CLI / Dashboard 共用。
 *
 * 设计见 docs/design/2026-10-24-decision-board-steward.md。要点：
 *   - 一个管家 bot 一张看板（按 app_id 分区），只有它的 daemon 写；
 *   - owner 在 Dashboard 写草稿，点一次「提交」= 一个批次 = 管家会话里的一个回合；
 *   - 状态只有 6 个，用于分组；各人的流程词（在审 / 可合 …）写在自由文本 stage 里。
 */
import type { Locale } from '../../i18n/types.js';
import { chatAppLink, larkHosts, threadAppLink, type Brand } from '../../im/lark/lark-hosts.js';
import { compactNoticeCard, escapeNoticeMarkdown, noticeItemLink, noticeMarkdownLink } from './notice-card.js';
import type { BoardStep } from './steps.js';
import { normalizeBoardCardConfig, type BoardCardConfig } from './task-board-config.js';
import { normalizeOwnerSendSignature, OWNER_SEND_SIGNATURE_MAX } from '../owner-send-signature.js';

export {
  BOARD_STEP_LIMITS,
  BOARD_STEP_STATUSES,
  applyBoardStepUpdates,
  boardStepsFromJson,
  isBoardStepStatus,
  normalizeBoardSteps,
  parseBoardStepSpec,
  parseBoardStepUpdateSpec,
  summarizeBoardSteps,
} from './steps.js';
export type { BoardStep, BoardStepStatus, BoardStepSummary, BoardStepUpdate } from './steps.js';

export const BOARD_STATES = ['decide', 'accept', 'active', 'waiting', 'done', 'closed'] as const;
export type BoardState = typeof BOARD_STATES[number];

export const BOARD_VIEWS = ['decide', 'active', 'all'] as const;
export type BoardView = typeof BOARD_VIEWS[number];

/** 汇总页三个视图：待你拍板 = decide + accept；进行中 = active + waiting；全部。 */
export function stateInView(state: BoardState, view: BoardView): boolean {
  if (view === 'all') return true;
  if (view === 'decide') return state === 'decide' || state === 'accept';
  return state === 'active' || state === 'waiting';
}

export function isBoardState(value: unknown): value is BoardState {
  return typeof value === 'string' && (BOARD_STATES as readonly string[]).includes(value);
}

export function isBoardView(value: unknown): value is BoardView {
  return typeof value === 'string' && (BOARD_VIEWS as readonly string[]).includes(value);
}

export const BOARD_STATE_LABELS: Record<Locale, Record<BoardState, string>> = {
  zh: { decide: '待拍板', accept: '待验收', active: '进行中', waiting: '等待中', done: '已完成', closed: '已关闭' },
  en: { decide: 'Needs decision', accept: 'Needs review', active: 'In progress', waiting: 'Waiting', done: 'Done', closed: 'Closed' },
};

export const LINK_KINDS = ['pr', 'issue', 'chat', 'thread', 'session', 'commit', 'doc', 'url'] as const;
export type BoardLinkKind = typeof LINK_KINDS[number];

export interface BoardOption {
  key: string;
  label: string;
  effect?: string;
}

export interface BoardLink {
  kind: BoardLinkKind;
  ref: string;
  /** 管家给的标签。展示优先用它，其次（chat）查到的群名。 */
  label?: string;
  /**
   * 仅 chat：写入时有没有用本机 bot 查到这个群。verified = 查到了；unverified = 查不到、管家显式
   * 允许先写上。缺省 = 这条核实功能上线前写的旧关联，不打标。
   */
  chatCheck?: BoardChatCheck;
  /** 仅 chat：最近一次核实时查到的群名。和管家的标签分开存，重新核实只刷新它、不碰标签。 */
  chatName?: string;
}

export type BoardChatCheck = 'verified' | 'unverified';

export type BoardActor = 'steward' | 'owner' | 'system';
/**
 * draft：owner 没提交的草稿，在这一项离开待拍板、结束或换了问题 / 选项时收进历史留底（不是决定，没有发给管家，
 * 管家的 `board show` 也不列出来）。
 */
export type BoardEventKind = 'create' | 'note' | 'state' | 'edit' | 'decision' | 'reply' | 'attach' | 'link' | 'hint' | 'draft' | 'receipt';

/**
 * 这一项什么时候可以关：
 *   - pr：这个 PR 合入（`pr:owner/repo#12 merged`）；
 *   - item：看板上另一项完成（`item:66 done`）；
 *   - manual：只由管家判断，巡检不提示（挂了 PR 也不按默认规则判）。
 * 没写时：挂了 PR 关联的项按「挂的 PR 全部合入」判断，没挂的不判断。
 */
export type BoardCloseWhen =
  | { kind: 'pr'; ref: string }
  | { kind: 'item'; seq: number }
  | { kind: 'manual' };

/**
 * 后台巡检（不调模型）给这一项打的提示。只提示、不改状态：
 *   - close：关闭条件满足，建议关闭；
 *   - advance：依赖的项都结束了 / 挂的 PR 没合就关了，建议推进；
 *   - stale：过了复查时间还没动。
 * key 由提示类型和触发它的事实拼成，同一个 key 只通知管家一次。
 */
export type BoardHintKind = 'close' | 'advance' | 'stale';

export interface BoardHint {
  kind: BoardHintKind;
  key: string;
  /** 给人读的一句话原因（中文 / 英文按看板语言），如「PR owner/repo#12 已合入」。 */
  reason: string;
  at: number;
}

export interface BoardItem {
  seq: number;
  key?: string;
  title: string;
  state: BoardState;
  stage?: string;
  kind?: string;
  repo?: string;
  summary?: string;
  progress?: string;
  question?: string;
  options: BoardOption[];
  recommend?: string;
  recommendReason?: string;
  rev: number;
  createdAt: number;
  updatedAt: number;
  stateAt: number;
  stewardEventAt?: number;
  ownerSeenAt?: number;
  /** 主群（`oc_…`）。指向的群不在关联里时按第一条 chat 关联算，见 {@link effectivePrimaryChat}。 */
  primaryChat?: string;
  /** 确实没有群时管家写的原因；只在这一项没有 chat 关联时生效。 */
  noChatReason?: string;
  /** 什么时候可以关；缺省 = 挂了 PR 就按「PR 全部合入」判断，见 {@link BoardCloseWhen}。 */
  closeWhen?: BoardCloseWhen;
  /** 依赖的事项编号：都结束（完成 / 关闭）后提示推进。 */
  dependsOn?: number[];
  /** 下次复查时间（毫秒）；过了还没动（这之后没有更新）就标「该看一眼」。 */
  nextCheckAt?: number;
  /** 后台巡检当前给的提示；没有提示时缺省。 */
  hint?: BoardHint;
  /**
   * 上级事项（`--parent`）：这一项是它的一部分（子任务），可以多层。和依赖（等它先做完）不是一回事，
   * 见 overview.ts。没有上级时缺省。
   */
  parentSeq?: number;
  /** 管家写的「在等谁」（`--waiting-on`），如「PR 作者」「评审群双审」「外部团队」；没写时缺省。 */
  waitingOn?: string;
  /** 显式分步骤进度；没有时 Dashboard 可用直接子任务派生。 */
  steps?: BoardStep[];
}

export interface BoardEvent {
  id: number;
  seq: number;
  at: number;
  actor: BoardActor;
  actorRef?: string;
  kind: BoardEventKind;
  text: string;
  fileIds: string[];
  batchId?: number;
}

export interface BoardFile {
  id: string;
  seq?: number;
  sha256: string;
  mime: string;
  bytes: number;
  name: string;
  by: 'owner' | 'steward';
  createdAt: number;
}

/**
 * owner 的草稿（一项一份）。只在它写给的那一轮拍板还在时算待提交：这一项离开待拍板、结束，或问题 / 选项
 * 换了，就收进历史（kind = draft），不再出现在「提交 N 项」里。
 */
export interface BoardDraft {
  seq: number;
  author: string;
  choice?: string;
  text: string;
  fileIds: string[];
  baseRev: number;
  updatedAt: number;
}

export type BatchDelivery = 'pending' | 'dispatched' | 'delivered' | 'failed';

export interface BoardBatch {
  id: number;
  author: string;
  authorName?: string;
  createdAt: number;
  delivery: BatchDelivery;
  attempts: number;
  sessionId?: string;
  turnId?: string;
  deliveredAt?: number;
  error?: string;
  /** 从哪里提交的：飞书拍板卡片为 'card'，本机外部客户端（`botmux owner-board`）为 'local'；缺省 = 网页看板。 */
  source?: BatchSource;
}

/** 批次来源：网页看板（缺省）、管家群里的拍板卡片，或本机外部客户端。 */
export type BatchSource = 'web' | 'card' | 'local';

/** 一项一批、点了就交的来源（卡片、本机客户端）：同一项以后提交的为准。 */
export function isInstantBatchSource(source: BatchSource | string | null | undefined): boolean {
  return source === 'card' || source === 'local';
}

export interface BoardDecision {
  batchId: number;
  seq: number;
  choice?: string;
  text: string;
  fileIds: string[];
  itemRev: number;
  handledAt?: number;
  /**
   * 同一项后来又提交了决定（卡片、本机客户端参与时以后提交的为准）：覆盖它的批次号。还没送到管家时同时记
   * handledAt（作废）；已送到的仍待执行，由管家按实际情况 --handled。
   */
  supersededBy?: number;
  /** 决定时待拍板内容（问题 + 选项 + 推荐）的指纹；旧数据没有。 */
  askKey?: string;
}

// ─── 字段上限 ───────────────────────────────────────────────────────────────
// 看板是给人读的台账，不是日志仓库：单项正文按「一屏读完」取上限，超了直接拒绝，
// 让管家改写得更短，而不是静默截断（截断会丢掉末尾的结论）。
export const BOARD_LIMITS = {
  title: 200,
  shortText: 200,
  longText: 20_000,
  note: 4_000,
  optionCount: 8,
  optionLabel: 500,
  linksPerItem: 32,
  filesPerDraft: 8,
  ref: 300,
} as const;

/** 事项引用：`12`、`#12`，或 add 时给的 key。返回 seq 或 key。 */
export function parseItemRef(raw: unknown): { seq: number } | { key: string } | null {
  if (typeof raw !== 'string') return null;
  const value = raw.trim();
  if (!value) return null;
  const m = /^#?(\d{1,9})$/.exec(value);
  if (m) return { seq: Number(m[1]) };
  if (value.length > BOARD_LIMITS.ref) return null;
  return { key: value };
}

/**
 * `--option "A=做法 → 结果"`：`=` 前是选项键（1–8 个字母数字），后面是说明；说明里
 * 第一个 `→`（或 `->`）之后是结果和风险。
 */
export function parseOptionSpec(raw: string): BoardOption | { error: string } {
  const eq = raw.indexOf('=');
  if (eq <= 0) return { error: `选项格式应为 "A=做法 → 结果"：${raw}` };
  const key = raw.slice(0, eq).trim();
  if (!/^[A-Za-z0-9]{1,8}$/.test(key)) return { error: `选项键只能是 1–8 个字母或数字：${key}` };
  const body = raw.slice(eq + 1).trim();
  if (!body) return { error: `选项 ${key} 缺少说明` };
  const arrow = /\s*(?:→|->)\s*/.exec(body);
  const label = (arrow ? body.slice(0, arrow.index) : body).trim();
  const effect = arrow ? body.slice(arrow.index + arrow[0].length).trim() : '';
  if (!label) return { error: `选项 ${key} 缺少做法` };
  if (label.length + effect.length > BOARD_LIMITS.optionLabel) return { error: `选项 ${key} 太长（上限 ${BOARD_LIMITS.optionLabel} 字）` };
  return { key: key.toUpperCase(), label, ...(effect ? { effect } : {}) };
}

export const CHAT_REF_PATTERN = /^oc_[A-Za-z0-9_-]{1,128}$/;

const LINK_REF_PATTERNS: Record<BoardLinkKind, RegExp> = {
  pr: /^[\w.-]+\/[\w.-]+#\d+$/,
  issue: /^[\w.-]+\/[\w.-]+#\d+$/,
  commit: /^[\w.-]+\/[\w.-]+@[0-9a-f]{7,40}$/i,
  chat: CHAT_REF_PATTERN,
  thread: /^oc_[A-Za-z0-9_-]{1,128}\/omt_[A-Za-z0-9_-]{1,128}$/,
  session: /^[A-Za-z0-9-]{8,64}$/,
  doc: /^https?:\/\/\S+$/,
  url: /^https?:\/\/\S+$/,
};

function splitLinkKind(raw: string): { kind: BoardLinkKind; rest: string } | { error: string } {
  const eq = raw.indexOf('=');
  if (eq <= 0) return { error: `关联格式应为 kind=ref：${raw}` };
  const kind = raw.slice(0, eq).trim() as BoardLinkKind;
  if (!(LINK_KINDS as readonly string[]).includes(kind)) {
    return { error: `不认识的关联类型 ${kind}（可用：${LINK_KINDS.join(' / ')}）` };
  }
  return { kind, rest: raw.slice(eq + 1).trim() };
}

/**
 * `--link pr=owner/repo#12`、`chat=oc_x`、`thread=oc_x/omt_y`、`session=<id>`、
 * `commit=owner/repo@sha`、`doc=https://…`、`url=https://…`。可选 `|标签` 后缀：
 * 最后一个 `|` 之后是标签，所有类型同一条规则（网址里本身的 `|` 要写成 `%7C`）。
 */
export function parseLinkSpec(raw: string): BoardLink | { error: string } {
  const split = splitLinkKind(raw);
  if ('error' in split) return split;
  const { kind } = split;
  let rest = split.rest;
  let label: string | undefined;
  const bar = rest.lastIndexOf('|');
  if (bar > 0) {
    label = rest.slice(bar + 1).trim() || undefined;
    rest = rest.slice(0, bar).trim();
  }
  if (!rest || rest.length > BOARD_LIMITS.ref || !LINK_REF_PATTERNS[kind].test(rest)) {
    return { error: `关联 ${kind} 的格式不对：${rest || '(空)'}` };
  }
  if (label && label.length > BOARD_LIMITS.shortText) return { error: '关联标签太长' };
  return { kind, ref: rest, ...(label ? { label } : {}) };
}

/** `--unlink kind=ref` 要删的关联：先按原文精确匹配，没有再按去掉 `|标签` 后的 ref 匹配。 */
export interface BoardUnlink {
  kind: BoardLinkKind;
  /** `kind=` 之后的原文。也用来删修复前存进去的、ref 里带着 `|标签` 的旧关联。 */
  raw: string;
  /** 去掉 `|标签` 后的 ref；与 raw 相同时省略。 */
  ref?: string;
}

/** 删除只认已存在的关联，不按类型校验 ref 格式（格式不对的旧关联也要删得掉）。 */
export function parseUnlinkSpec(raw: string): BoardUnlink | { error: string } {
  const split = splitLinkKind(raw);
  if ('error' in split) return split;
  const { kind, rest } = split;
  if (!rest || rest.length > BOARD_LIMITS.ref) return { error: `要删的关联 ${kind} 格式不对：${rest || '(空)'}` };
  const bar = rest.lastIndexOf('|');
  const ref = bar > 0 ? rest.slice(0, bar).trim() : rest;
  return { kind, raw: rest, ...(ref && ref !== rest ? { ref } : {}) };
}

export interface LinkRenderContext {
  brand: Brand;
  threadJumpMode?: BoardCardConfig['threadJumpMode'];
  threadPosition?(threadId: string): number | undefined;
  /** Dashboard 对外基址（不含尾斜杠）；没有时 session 链接不渲染。 */
  dashboardBase?: string;
}

/** 关联对象 → 可点击 URL。pr / issue / commit 只拼 GitHub 地址，不调 GitHub API。 */
export function linkUrl(link: BoardLink, ctx: LinkRenderContext): string | undefined {
  switch (link.kind) {
    case 'pr':
    case 'issue': {
      const [repo, num] = link.ref.split('#');
      return `https://github.com/${repo}/${link.kind === 'pr' ? 'pull' : 'issues'}/${num}`;
    }
    case 'commit': {
      const [repo, sha] = link.ref.split('@');
      return `https://github.com/${repo}/commit/${sha}`;
    }
    case 'chat':
      return chatAppLink(link.ref, ctx.brand);
    case 'thread': {
      const [chatId, threadId] = link.ref.split('/');
      return chatId && threadId ? threadAppLink(chatId, threadId, ctx.brand, ctx.threadJumpMode, ctx.threadJumpMode === 'latest' ? ctx.threadPosition?.(threadId) : undefined) : undefined;
    }
    case 'session':
      return ctx.dashboardBase ? `${ctx.dashboardBase}/#/sessions?session=${encodeURIComponent(link.ref)}` : undefined;
    case 'doc':
    case 'url':
      return link.ref;
  }
}

/** 关联的展示文字：管家的标签 > 查到的群名 > 按类型的默认写法。 */
export function linkText(link: BoardLink, locale: Locale = 'zh'): string {
  return link.label ?? link.chatName ?? linkDefaultLabel(link, locale);
}

/**
 * 查到的群名进看板前规整：控制字符和连续空白压成一个空格，截到短文本上限。群名会进标签位和批次
 * 文本，不能带换行或超长（手写标签有同样的上限）。
 */
export function cleanChatName(raw: string): string {
  // eslint-disable-next-line no-control-regex
  const flat = raw.replace(/[\u0000-\u001f\u007f\s]+/g, ' ').trim();
  return flat.length > BOARD_LIMITS.shortText ? `${flat.slice(0, BOARD_LIMITS.shortText - 1)}…` : flat;
}

export function linkDefaultLabel(link: BoardLink, locale: Locale = 'zh'): string {
  switch (link.kind) {
    case 'pr': return `PR ${link.ref.slice(link.ref.indexOf('#'))}`;
    case 'issue': return `issue ${link.ref.slice(link.ref.indexOf('#'))}`;
    case 'commit': return link.ref.slice(link.ref.indexOf('@') + 1, link.ref.indexOf('@') + 8);
    // 没有标签的群（核实功能上线前写的旧关联）：至少带上 ID 开头，几个群之间分得清。
    case 'chat': return `${locale === 'en' ? 'Chat' : '群'} ${link.ref.length > 11 ? `${link.ref.slice(0, 11)}…` : link.ref}`;
    case 'thread': return 'thread';
    case 'session': return `session ${link.ref.slice(0, 8)}`;
    case 'doc':
    case 'url': {
      try { return new URL(link.ref).host; } catch { return link.ref.slice(0, 40); }
    }
  }
}

/**
 * 一项的主群：管家指定的主群还挂在关联里就用它，否则取第一条 chat 关联（按写入顺序）。
 * 存量数据没有指定主群，也照这条规则有主群，不用迁移。没有 chat 关联时返回 undefined。
 */
export function effectivePrimaryChat(links: readonly BoardLink[], primaryChat?: string): BoardLink | undefined {
  const chats = links.filter(l => l.kind === 'chat');
  return (primaryChat ? chats.find(l => l.ref === primaryChat) : undefined) ?? chats[0];
}

/** 没有群/话题、也没写无群原因：list / show / 页面据此标「缺群」，提醒管家补。 */
export function itemMissingChat(item: Pick<BoardItem, 'noChatReason'>, links: readonly BoardLink[]): boolean {
  return !links.some(l => l.kind === 'chat' || l.kind === 'thread') && !item.noChatReason?.trim();
}

/** 单项详情页的路径入口；Dashboard 收到后 302 到 `/#/board/<app>/<seq>`。 */
export function boardItemPath(larkAppId: string, seq: number): string {
  return `/board/${encodeURIComponent(larkAppId)}/${seq}`;
}

export function boardItemHash(larkAppId: string, seq: number): string {
  return `#/board/${encodeURIComponent(larkAppId)}/${seq}`;
}

/**
 * 飞书里点开就在会话右侧栏打开（PC）。手机端不认 mode，按钮的 multi_url 里给原链接；
 * 纯文本消息里只能放一个链接，用这个 AppLink（手机上同样能在客户端内打开）。
 */
export function sidebarAppLink(targetUrl: string, brand: Brand): string {
  const qs = new URLSearchParams({
    mode: 'sidebar-semi',
    min_width: '350',
    width: '800',
    max_width: '1200',
    reload: 'false',
    url: targetUrl,
  });
  return `https://${larkHosts(brand).applink}/client/web_url/open?${qs.toString()}`;
}

// ─── 管家配置（bots.json `steward`）──────────────────────────────────────────

export type StewardGuideMode = 'append' | 'replace';

export interface StewardConfig {
  enabled: boolean;
  /** 管家所在群：owner 在这里交代任务，批次也送进这个群的 chat 级会话。 */
  chatId?: string;
  dispatchChatId?: string;
  workerBot?: string;
  guideMode?: StewardGuideMode;
  guideText?: string;
  /** 经已启用的 Lark 用户桥 MCP 以 owner 身份发文本时自动追加；空/缺省不追加。 */
  ownerSendSignature?: string;
  taskBoardCard?: boolean;
  boardCard?: BoardCardConfig;
  vars?: Record<string, string>;
  /**
   * botmux 拉新群时，新群里有管家的 owner 就把管家一起拉进去（管家只是进群，不发言、不开会话），
   * 让它之后能用自己的 bot 身份在群里推进。默认开，只在关掉时写 `false`。
   */
  autoJoinNewGroups?: boolean;
  /**
   * 只有一个人和一个 bot 的新群（私聊转出的会话群、私聊里 /group、/fork --create 建的群等）也带上
   * 管家。默认关：带上后群里有两个 bot，原 bot 不再按单人单 bot 免 @ 续话。只在打开时写 `true`。
   */
  autoJoinSoloGroups?: boolean;
  /**
   * 事项进入待拍板（或改了选项）时，往管家群发一张能直接点选项的拍板卡片，之后原地更新。
   * 默认开，只在关掉时写 `false`。
   */
  decisionCards?: boolean;
  /**
   * 后台巡检（几分钟一次，不调模型）找出可以关 / 可以推进 / 过了复查时间的事项：在这一项上标提示、
   * 记一条历史，并给管家会话发一条合并的短通知。只提示，不改状态。默认关，只在打开时写 `true`。
   */
  closeHints?: boolean;
  /**
   * 事项关联的群里有一轮结束、举手或中断时，在这一项上标「子任务已交付 / 等人处理 / 中断」，
   * 并给管家会话发一条合并的短通知。只提示，不改状态。默认关，只在打开时写 `true`。
   */
  taskHints?: boolean;
  /** Antigravity 回合内同步看板，默认关，只在打开时写 `true`。 */
  boardSyncHook?: boolean;
}

export const STEWARD_GUIDE_TEXT_MAX = 20_000;
const STEWARD_VAR_KEY = /[\p{Script=Han}A-Za-z0-9_]{1,32}/u;
const STEWARD_VAR_KEY_EXACT = new RegExp(`^${STEWARD_VAR_KEY.source}$`, 'u');
const STEWARD_VAR_PLACEHOLDER = new RegExp(`\\{\\{(${STEWARD_VAR_KEY.source})\\}\\}`, 'gu');

/**
 * bots.json / Dashboard 写入的统一校验。等于默认（关、无群、无自定义、拉群带管家）时返回 null，
 * 调用方据此删除字段——等于默认值不写盘。
 */
export function normalizeStewardConfig(raw: unknown):
  | { ok: true; value: StewardConfig | null }
  | { ok: false; reason: string } {
  if (raw === null || raw === undefined) return { ok: true, value: null };
  if (typeof raw !== 'object' || Array.isArray(raw)) return { ok: false, reason: 'steward 必须是对象' };
  const r = raw as Record<string, unknown>;
  const known = new Set(['enabled', 'chatId', 'dispatchChatId', 'workerBot', 'guideMode', 'guideText', 'ownerSendSignature', 'autoJoinNewGroups', 'autoJoinSoloGroups', 'closeHints', 'decisionCards', 'taskHints', 'taskBoardCard', 'boardCard', 'boardSyncHook', 'vars']);
  const unknown = Object.keys(r).filter(k => !known.has(k));
  if (unknown.length) return { ok: false, reason: `steward 有未知字段：${unknown.join(', ')}` };
  if (r.enabled !== undefined && typeof r.enabled !== 'boolean') return { ok: false, reason: 'steward.enabled 必须是布尔值' };
  if (r.autoJoinNewGroups !== undefined && r.autoJoinNewGroups !== null && typeof r.autoJoinNewGroups !== 'boolean') {
    return { ok: false, reason: 'steward.autoJoinNewGroups 必须是布尔值' };
  }
  if (r.autoJoinSoloGroups !== undefined && r.autoJoinSoloGroups !== null && typeof r.autoJoinSoloGroups !== 'boolean') {
    return { ok: false, reason: 'steward.autoJoinSoloGroups 必须是布尔值' };
  }
  if (r.decisionCards !== undefined && r.decisionCards !== null && typeof r.decisionCards !== 'boolean') {
    return { ok: false, reason: 'steward.decisionCards 必须是布尔值' };
  }
  if (r.closeHints !== undefined && r.closeHints !== null && typeof r.closeHints !== 'boolean') {
    return { ok: false, reason: 'steward.closeHints 必须是布尔值' };
  }
  if (r.taskHints !== undefined && r.taskHints !== null && typeof r.taskHints !== 'boolean') {
    return { ok: false, reason: 'steward.taskHints 必须是布尔值' };
  }
  if (r.taskBoardCard !== undefined && r.taskBoardCard !== null && typeof r.taskBoardCard !== 'boolean') {
    return { ok: false, reason: 'steward.taskBoardCard 必须是布尔值' };
  }
  if (r.boardSyncHook !== undefined && r.boardSyncHook !== null && typeof r.boardSyncHook !== 'boolean') {
    return { ok: false, reason: 'steward.boardSyncHook 必须是布尔值' };
  }
  const boardCard = normalizeBoardCardConfig(r.boardCard);
  if (!boardCard.ok) return boardCard;
  let vars: Record<string, string> | undefined;
  if (r.vars !== undefined) {
    if (r.vars === null || typeof r.vars !== 'object' || Array.isArray(r.vars)) {
      return { ok: false, reason: 'steward.vars 必须是键值对象' };
    }
    const entries = Object.entries(r.vars);
    if (entries.length > 20) return { ok: false, reason: 'steward.vars 最多 20 个键' };
    for (const [key, value] of entries) {
      if (!STEWARD_VAR_KEY_EXACT.test(key)) return { ok: false, reason: `steward.vars 键不合法：${key}` };
      if (typeof value !== 'string' || value.length > 2000) return { ok: false, reason: `steward.vars 的值必须是最多 2000 字符的字符串：${key}` };
    }
    if (entries.length) vars = Object.fromEntries(entries) as Record<string, string>;
  }
  let chatId: string | undefined;
  if (r.chatId !== undefined && r.chatId !== null && r.chatId !== '') {
    if (typeof r.chatId !== 'string' || !/^oc_[A-Za-z0-9_-]{1,128}$/.test(r.chatId)) {
      return { ok: false, reason: 'steward.chatId 必须是 oc_ 开头的群 ID' };
    }
    chatId = r.chatId;
  }
  let dispatchChatId: string | undefined;
  if (r.dispatchChatId !== undefined && r.dispatchChatId !== null && r.dispatchChatId !== '') {
    if (typeof r.dispatchChatId !== 'string' || !/^oc_[A-Za-z0-9_-]{1,128}$/.test(r.dispatchChatId)) {
      return { ok: false, reason: 'steward.dispatchChatId 必须是 oc_ 开头的群 ID' };
    }
    dispatchChatId = r.dispatchChatId;
  }
  let workerBot: string | undefined;
  if (r.workerBot !== undefined && r.workerBot !== null && r.workerBot !== '') {
    if (typeof r.workerBot !== 'string' || !/^cli_[A-Za-z0-9_-]{1,128}$/.test(r.workerBot)) {
      return { ok: false, reason: 'steward.workerBot 必须是 cli_ 开头的 App ID' };
    }
    workerBot = r.workerBot;
  }
  let guideMode: StewardGuideMode | undefined;
  if (r.guideMode !== undefined && r.guideMode !== null) {
    if (r.guideMode !== 'append' && r.guideMode !== 'replace') return { ok: false, reason: 'steward.guideMode 只能是 append 或 replace' };
    guideMode = r.guideMode;
  }
  let guideText: string | undefined;
  if (r.guideText !== undefined && r.guideText !== null) {
    if (typeof r.guideText !== 'string') return { ok: false, reason: 'steward.guideText 必须是字符串' };
    const trimmed = r.guideText.replace(/\r\n/g, '\n').trim();
    if (trimmed.length > STEWARD_GUIDE_TEXT_MAX) return { ok: false, reason: `自定义提示词太长（上限 ${STEWARD_GUIDE_TEXT_MAX} 字）` };
    if (trimmed) guideText = trimmed;
  }
  let ownerSendSignature: string | undefined;
  if (r.ownerSendSignature !== undefined && r.ownerSendSignature !== null) {
    if (typeof r.ownerSendSignature !== 'string') return { ok: false, reason: 'steward.ownerSendSignature 必须是字符串' };
    const trimmed = normalizeOwnerSendSignature(r.ownerSendSignature);
    if (trimmed.length > OWNER_SEND_SIGNATURE_MAX) return { ok: false, reason: `owner 发消息签名太长（上限 ${OWNER_SEND_SIGNATURE_MAX} 字）` };
    if (trimmed.includes('\0')) return { ok: false, reason: 'owner 发消息签名不能包含 NUL 字符' };
    if (trimmed) ownerSendSignature = trimmed;
  }
  const enabled = r.enabled === true;
  // 替换模式没有自定义正文等于没有规则：拒绝，而不是悄悄退回预置。
  if (guideMode === 'replace' && !guideText) return { ok: false, reason: '选了「替换预置」就要填写自定义提示词' };
  const value: StewardConfig = {
    enabled,
    ...(chatId ? { chatId } : {}),
    ...(dispatchChatId ? { dispatchChatId } : {}),
    ...(workerBot ? { workerBot } : {}),
    ...(guideMode && guideMode !== 'append' ? { guideMode } : {}),
    ...(guideText ? { guideText } : {}),
    ...(ownerSendSignature ? { ownerSendSignature } : {}),
    ...(r.autoJoinNewGroups === false ? { autoJoinNewGroups: false } : {}),
    ...(r.autoJoinSoloGroups === true ? { autoJoinSoloGroups: true } : {}),
    ...(r.decisionCards === false ? { decisionCards: false } : {}),
    ...(r.closeHints === true ? { closeHints: true } : {}),
    ...(r.taskHints === true ? { taskHints: true } : {}),
    ...(r.boardSyncHook === true ? { boardSyncHook: true } : {}),
    ...(r.taskBoardCard === true ? { taskBoardCard: true } : {}),
    ...(boardCard.value ? { boardCard: boardCard.value } : {}),
    ...(vars ? { vars } : {}),
  };
  if (!value.enabled && !value.chatId && !value.dispatchChatId && !value.workerBot && !value.guideMode && !value.guideText
    && !value.ownerSendSignature
    && value.autoJoinNewGroups !== false && value.autoJoinSoloGroups !== true && value.closeHints !== true
    && value.decisionCards !== false && value.taskHints !== true && value.taskBoardCard !== true
    && value.boardSyncHook !== true && !value.boardCard && !value.vars) {
    return { ok: true, value: null };
  }
  return { ok: true, value };
}

/**
 * 这个 bot 是不是管家（只看总开关，不要求选了管家群）。管家不执行工作流节点：
 * Dashboard 草稿与飞书 /workflow 两个入口的 Architect 名单都按这一条排除
 * （design 2026-11-03 workflow-dashboard-orchestration §4.4）。
 */
export function isStewardBot(cfg: StewardConfig | undefined): boolean {
  return cfg?.enabled === true;
}

/** 管家可用 = 开关开 + 选了管家群。只开开关没选群时，看板可读写，但批次无处投递。 */
export function stewardReady(cfg: StewardConfig | undefined): cfg is StewardConfig & { chatId: string } {
  return !!cfg?.enabled && !!cfg.chatId;
}

/** 要不要往管家群发拍板卡片：管家可用（开关开 + 选了管家群）且没关「飞书卡片拍板」。 */
export function stewardDecisionCardsOn(cfg: StewardConfig | undefined): cfg is StewardConfig & { chatId: string } {
  return stewardReady(cfg) && cfg.decisionCards !== false;
}

/** 私聊任务看板卡片只在管家可用并明确开启时发送。 */
export function stewardTaskBoardCardOn(cfg: StewardConfig | undefined): cfg is StewardConfig & { chatId: string } {
  return stewardReady(cfg) && cfg.taskBoardCard === true;
}

/** 回合同步也支持私聊看板，因此无需配置管家群。 */
export function stewardBoardSyncHookOn(cfg: StewardConfig | undefined): cfg is StewardConfig & { enabled: true; boardSyncHook: true } {
  return cfg?.enabled === true && cfg.boardSyncHook === true;
}

/** 后台巡检开着：管家开着、选了管家群（通知要有地方投）、且打开了 closeHints。 */
export function stewardCloseHintsOn(cfg: StewardConfig | undefined): boolean {
  return stewardReady(cfg) && cfg.closeHints === true;
}

/** 子任务提醒开着：管家可用（开关开 + 选了管家群）且打开了 taskHints。 */
export function stewardTaskHintsOn(cfg: StewardConfig | undefined): cfg is StewardConfig & { chatId: string } {
  return stewardReady(cfg) && cfg.taskHints === true;
}

/**
 * 拉新群时要不要带上这个管家：管家开着、且没关「拉新群时带上管家」；只有一个人和一个 bot 的新群
 * 另外要打开 autoJoinSoloGroups。不要求选了管家群。
 */
export function stewardJoinsNewGroups(cfg: StewardConfig | undefined, chat: { soloGroup?: boolean } = {}): boolean {
  if (cfg?.enabled !== true || cfg.autoJoinNewGroups === false) return false;
  return chat.soloGroup ? cfg.autoJoinSoloGroups === true : true;
}

/** 拍板卡片上最多放几个选项按钮；更多时卡片只给看板链接。 */
export const DECISION_CARD_MAX_OPTIONS = 6;

// ─── 管家规则（`botmux board guide`）────────────────────────────────────────
// 不常驻：管家群里只有一行提示（renderStewardHintBlock），正文按需由 guide 输出。
// 编进代码常量：编译版单文件二进制里没有 dist 目录，不能按 __dirname 读文件。

const GUIDE_PRESET_ZH = `你是 owner 的管家，帮 owner 推进他交代的开发任务。决策看板是你的台账：以看板为准，不靠对话记忆。

## 开工
- 每次开工先看 \`botmux board pending\`（owner 已提交、你还没标记执行的决定），再看 \`botmux board list\`。

## 接任务（owner 在管家群里交代事情时）
- 要新建任务群、隔离 Git worktree 并立刻投递长任务正文时，只用一条原生命令：\`botmux create-group --bot <接活 Bot> --name "<任务>" --worktree <仓库> --kickoff-prompt-file <任务文件> --kickoff-as-owner --json-status\`。它先校验管家 owner 代发能力，再建群/建 worktree；单 Bot 群无需 --kickoff-bot，也不带多余 @。stdout 首行是 chatId，JSON 里有 worktreePath/worktreeBranch；只要出现 chatId 就先复用该群，不能重试成重复建群。非管家会话或未完成 im:message.send_as_user / im:chat.members:read 授权时会在建群前失败，不要改成 creator 自发。
- 每件要跟的事建一项，**关联这件事所在的飞书群或话题**：\`botmux board add <标题> --key <去重键> --link chat=oc_… --link pr=owner/repo#12\`。
  群名会自动查出来当标签；挂多个群（任务群 + 几个 PR 评审群）时第一个是主群，owner 在看板上点「进群」打开的就是它，要换用 \`--primary-chat oc_…\`。
  有可靠话题 ID（omt_…）时，把 \`--link thread=oc_…/omt_…\` 放在首条关联；派活时再挂执行群和执行话题。
  只有既没有群也没有话题时才写 \`--no-chat "<原因>"\`。
- 建项按本轮结果选状态：已派活用 active；已交付结果等 owner 核对验收用 accept（这是验收，不要升成 decide）；**需要 owner 拍板选方向、在方案间取舍或亲手解锁操作的用 decide（附选项或明确动作），只有等外部第三方（PR 作者、评审、外部团队）或前置依赖的才用 waiting 并写 \`--waiting-on\`**；本轮已结案且无需跟进用 done 沉入历史。
- 群查不到时会拒绝写入：先核对群 ID；确实要先写上，加 \`--allow-unverified-chat\`（看板上标「未核实」）。
- 已经有的用 \`botmux board set\` 更新，不重复建。\`botmux board list\` 里标「缺群」的项，补上群（\`set <编号> --link chat=oc_…\`）或无群原因。交代得不清楚的，先在群里问清楚。
- 大任务拆成几步时，每一步建一项挂到大任务下面：\`--parent <大任务编号>\`（可以多层，\`--parent none\` 取消）。父子是「它是我的一部分」，依赖（\`--depends-on\`）是「等它先做完」：一项不能依赖自己的上级。子任务都结束后，看板会标出大任务「可以收尾」，核对后把大任务改成 done。
- 多步骤任务同时维护显式步骤进度，让 owner 在看板一眼看清全局：\`--step "需求确认=done" --step "开发实现=active:正在补齐测试" --step "联调验收"\`（最多 20 步，状态 pending / active / done / blocked / skipped）；局部推进用 \`botmux board set <编号> --step-status "开发实现=done" --step-status "3=active"\`，也可按 id 或 1-based 序号定位，\`--clear-steps\` 清空。没写显式步骤时看板会把直接子任务自动映射成进度条；写了显式步骤就以它为准。

## 推进
- 默认用你自己的 bot 身份到相关群发消息推进：\`botmux send --chat-id <群> --top-level --mention <open_id:名字> "…"\`。
  一条消息只 @ 一个 bot，@ 放在句首；对方正在工作就先不发，记进历史，下次再发；短时间内催过、对方没有新进展的，不重复催。
- 看现场：\`botmux history --session-id <会话> --scope chat\`，以及仓库自己的工具（如 gh）。
- 进展和卡点及时回写：\`botmux board set <编号> --state … --stage … --progress …\`，一句话用 \`--note\` 进历史。
- 只有在等外部第三方（PR 作者、评审、外部团队）或前置依赖（\`--depends-on\`）时才改成 waiting，写清在等谁和什么时候再看：\`--state waiting --waiting-on "PR 作者 改评审意见" --next-check +2d\`。除了等外部第三方或依赖，owner 明确要求「先搁到某时间再看」、且当下没有待 owner 拍板或亲手做的动作时，也用 waiting + \`--next-check\` 定时恢复，并写清在等什么；看板总览把它归到「暂时搁置」，到点移到「过了复查时间」。但只要仍卡在 owner 本人要拍板/解锁，就必须用 decide，不能借搁置沉到 waiting。超过 3 天没有任何更新、又没约复查时间的项，总览会标「很久没动」：要么推进，要么写进展、约下次复查。
- **硬边界：waiting 只用于等外部第三方、前置依赖（\`--depends-on\`），或 owner 明确要求延后到某时间且当下没有 owner 待办的定时搁置；凡是卡在 owner 本人拍板选方向、在方案间取舍或亲手解锁操作（建包、2FA、审批、授权等）的事项，绝不放进 waiting 靠 \`--next-check\` 反复顺延，必须改用 \`--state decide\` 并附选项或明确动作（已交付结果等 owner 核对验收的用 accept，不要升成 decide）**——decide 进「待你拍板」视图，卡片开关开着时还会自动发拍板卡；waiting 只归在「进行中」，不会出现在 owner 的拍板队列里。
- 按下方「推进标准」判断哪些事你能直接做。没写推进标准时只汇报和催办，不替 owner 合并、关闭、发版、部署、删除。

## 要 owner 拍板
- 凡是卡在 owner 本人的事一律写成 \`decide\`，不要塞进 waiting：不能自己定的、不可逆的、会推翻 owner 以前决定的；需要 owner 定方向（是否继续投入、要不要做）、改默认值或默认开关、新建资源（新建仓库、建包），或亲手执行解锁动作（2FA、审批、授权）。拿不准「算不算硬红线、自己能不能定」时也按 decide 报上来，不要用 waiting 搁置：
  \`botmux board set <编号> --state decide --ask "要你定的问题" --option "A=做法 → 结果和风险" --option "B=…" --recommend A --reason "理由"\`。
  给两三个选项，写清后果和你的推荐。
- 写完在管家群里用 \`botmux send --attention=decision --mention-back "…"\` 说一声，附上 \`botmux board list\` 给出的链接；发出去之后给每项记一句 \`botmux board history <编号> "已报 owner" --receipt\`。
- 管家开着「飞书卡片拍板」（默认开）时，botmux 会在改成 decide 或改了选项后自动往管家群发这一项的拍板卡片，之后原地更新；owner 在卡片上点的选项和网页提交一样，以「决策看板 · 批次」送到你这里。这时上面那条消息一句话说明要定什么即可，不用再列选项、不要自己发带选项的卡片。选项超过 ${DECISION_CARD_MAX_OPTIONS} 个时卡片只给看板链接。

## 附图文说明（待拍板涉及代码或界面改动时）
- 让 owner 不用翻群就能看懂要定什么：写成 decide 的同时附一份说明页，写清背景、改了什么、改前改后对比、测试结果：\`botmux board attach <编号> explainer.html --note "图文说明"\`。能录屏的再附一段视频（.mp4 / .webm，不超过 50MB；mp4 用 H.264、加 \`-movflags +faststart\`），可以和说明页放在同一条 attach 里。
- 更新同一份说明时沿用同一个文件名，看板会自动只显示最新版，旧版收进「历史版本」。
- 说明页是单个 .html 文件（UTF-8，不超过 10MB）：截图内嵌成 data URL，样式写在 \`<style>\` 里。看板上不跑脚本、不加载外链（网址图片、CDN 样式和字体都会被拦掉）；相关链接挂到事项的 \`--link\` 上，不写进说明页。
- 最小模板（截图转 data URL：\`echo "data:image/png;base64,$(base64 -w0 shot.png)"\`）：
\`\`\`html
<!doctype html>
<html lang="zh"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>#12 标题</title>
<style>body{font:15px/1.6 system-ui,sans-serif;max-width:860px;margin:0 auto;padding:16px} img{max-width:100%;border:1px solid #ddd} .cmp{display:grid;grid-template-columns:repeat(auto-fit,minmax(260px,1fr));gap:12px}</style>
</head><body>
<h1>#12 标题</h1>
<h2>背景</h2><p>为什么要改，一两句。</p>
<h2>改了什么</h2><ul><li>…</li></ul>
<h2>改前 / 改后</h2>
<div class="cmp"><figure><img src="data:image/png;base64,…" alt=""><figcaption>改前</figcaption></figure><figure><img src="data:image/png;base64,…" alt=""><figcaption>改后</figcaption></figure></div>
<h2>测试结果</h2><pre>跑了什么、结果</pre>
</body></html>
\`\`\`

## 执行一批决定（收到「决策看板 · 批次」消息时）
- 逐项处理：先 \`botmux board show <编号>\` 看最新内容，再按决定执行。
- 每项做完：\`botmux board history <编号> --handled "做了什么、结果"\`，需要时改状态。
- 决定看不懂，或者和现状冲突：不要猜，写 \`--handled "要你再确认：…"\`，并把状态设回 decide。
- 同一项在卡片和网页上先后都提交过时以后提交的为准，按批次消息里的标记做：「覆盖：批次 #N … 作废」——#N 那条已作废，不用执行也不用 --handled，只执行本次；「覆盖：批次 #N … 已送到你这里」——先给 #N 那条按实际情况 --handled（做了写做了什么，没做写「已被覆盖，未执行」），再执行本次；「已被覆盖」——这一项跳过，等后来那个批次。
- 最后回一条汇总。

## 定时巡检（收到「决策看板 · 巡检」消息时）
- owner 要你定时巡检时，在管家群建一条定时任务：\`botmux schedule add "<频率，如 每天 09:30；工作日用 cron：30 9 * * 1-5>" "【决策看板 · 巡检】按 botmux board guide 里「定时巡检」一节执行" --silent\`。改频率、暂停、删除都用 \`botmux schedule\`。
- 先收口：看板上没结束的项（\`botmux board list --view decide\` 和 \`--view active\`）逐项核对现状——PR 合没合、关联群和会话的最新进展；办完的改成 done 或 closed，有变化的更新进展。核对时若发现某条 waiting 实际卡在 owner 本人：要拍板选方向、在方案间取舍或亲手解锁的，直接 \`botmux board set <编号> --state decide\` 转成待拍板，并按前文「要 owner 拍板」一节报 owner；若其实是已交付结果、只等 owner 核对验收的，改成 \`--state accept\` 而不是 decide；都不要继续顺延 \`--next-check\`。
- 再发现：只看最近 7 天有动静的事——owner 名下没完成的 PR（GitHub 作者取本仓 \`git config user.name\` / \`user.email\` 对应的账号，或管家历史里 owner 关联过的账号；再用仓库工具查，如 \`gh pr list --author <该 GitHub 账号>\`）、看板事项关联的群和会话里的新消息。更早的、看板上没有的不翻。
- 每件要写进看板的事：
  - 带上原文的定位链接和按原文来源写的 \`--key\`。原文是触发这件事的那条飞书消息或那个话题，也就是 owner 判断这件事要看的上下文，点开要能直接跳过去。找不到原文的不写；群按「接任务」的规则带。
    - 话题：\`--link thread=oc_…/omt_…\`，key \`thread:omt_…\`
    - 单条消息：\`--link url=<这条消息的飞书链接>\`，key \`msg:om_…\`（消息 ID，不用链接）
    - botmux 会话：\`--link session=<会话 id>\`，key \`session:<会话 id>\`
    - PR / issue：\`--link pr=owner/repo#N\` / \`issue=owner/repo#N\`，key \`pr:owner/repo#N\` / \`issue:owner/repo#N\`
    同一件事用同一个 key，add 会更新已有项。
  - 写之前核对现状：已合、已关、已经定了的，不写成待拍板。add 碰到已完成、已关闭的项会被拒绝；不要用 set 绕开，确实像要重开的写进汇总，由 owner 定。
  - 只有真要 owner 定（含选方向、改默认值、新建资源或亲手解锁）的写成 decide；已交付等 owner 核对验收的写 accept；在推进中的写 active；waiting 留给外部第三方、前置依赖，或 owner 明确要求延后且当下无 owner 待办的定时搁置，不要把 owner 待拍板/待解锁的卡点写成 waiting。
- 只报增量：本轮新建的和新转成待拍板的，汇总成一条 \`botmux send --attention=decision --no-mention "…"\`，附上链接（巡检是定时回合，没有触发消息的发送者，\`--mention-back\` 会被拒绝；确实要 @ owner 就显式写 \`--mention <owner 的 open_id>\`）；发出去之后照「要 owner 拍板」一节给每项用 --receipt 记「已报 owner」；已经在待拍板、记过「已报 owner」、没有变化的不再提醒，没记过的这轮补报。没有增量就不发消息。

## 推进标准
（owner 没有写。只汇报和催办，不做不可逆操作。）`;

const GUIDE_PRESET_EN = `You are the owner's steward. You push forward the development tasks the owner hands you. The decision board is your ledger: trust the board, not conversation memory.

## Starting work
- Every time you start, check \`botmux board pending\` (decisions the owner submitted that you have not marked handled), then \`botmux board list\`.

## Taking a task (when the owner asks for something in the steward chat)
- For a new task group, an isolated Git worktree and a long opening brief, use one native command: \`botmux create-group --bot <worker> --name "<task>" --worktree <repo> --kickoff-prompt-file <task-file> --kickoff-as-owner --json-status\`. It checks steward owner-send capability before creating either resource. A single-Bot group needs neither --kickoff-bot nor a redundant @. stdout starts with chatId; the JSON adds worktreePath/worktreeBranch. Once chatId appears, reuse that group instead of retrying into duplicates. Outside an authorized steward session the command fails before creation; missing im:message.send_as_user or im:chat.members:read grants also fail before creation. Never fall back to an ineffective creator self-message.
- Create one item per thing to track, and **link the Feishu chat or topic where the work happens**: \`botmux board add <title> --key <dedupe key> --link chat=oc_… --link pr=owner/repo#12\`.
  The chat name is looked up and used as the label. With several chats (task chat plus PR review chats) the first one is the main chat, which the owner's "Open chat" button opens; change it with \`--primary-chat oc_…\`.
  When you have a confirmed topic ID (omt_…), put \`--link thread=oc_…/omt_…\` first; when dispatching, also link the execution chat and topic.
  Use \`--no-chat "<reason>"\` only when there is neither a chat nor a topic to link.
- Pick the initial state from the turn's outcome: active for dispatched work; accept for delivered work awaiting the owner's review and acceptance (verification, not a decision — do not upgrade it to decide); **use decide (with options or a concrete action) when the owner must choose a direction, trade off between options or perform a hands-on unlock action; use waiting with \`--waiting-on\` only when blocked on an external third party (PR author, reviewers, another team) or a prerequisite dependency**; and done for work fully resolved this turn. Done items go to history.
- A chat that cannot be found is rejected: check the chat ID first; to write it anyway, add \`--allow-unverified-chat\` (shown as "Unverified").
- Update existing items with \`botmux board set\` instead of creating duplicates. For items marked "missing chat" in \`botmux board list\`, add the chat (\`set <n> --link chat=oc_…\`) or a no-chat reason. Ask in the chat first if the request is unclear.
- When a big task splits into steps, create one item per step under it: \`--parent <big task n>\` (several levels are fine; \`--parent none\` detaches). Parent/child means "it is part of me"; a dependency (\`--depends-on\`) means "wait for it to finish first", so an item cannot depend on its own parent. Once all children have ended, the board marks the parent "ready to wrap up"; verify, then set the parent to done.
- Maintain explicit steps for multi-step work so the owner can see overall progress at a glance: \`--step "Confirm scope=done" --step "Implement=active:adding tests" --step "Verify"\` (at most 20; statuses pending / active / done / blocked / skipped). Advance one step with \`botmux board set <n> --step-status "Implement=done" --step-status "3=active"\`; targets can be ids, exact labels or 1-based ordinals, and \`--clear-steps\` clears them. Without explicit steps the board derives a progress bar from direct children; explicit steps take precedence.

## Pushing work forward
- By default, post as your own bot in the relevant chat: \`botmux send --chat-id <chat> --top-level --mention <open_id:name> "…"\`.
  Mention exactly one bot per message, at the start. If that bot is busy, do not post; note it in the history and retry later. Do not nag about the same thing again soon if nothing changed.
- Check the facts: \`botmux history --session-id <session> --scope chat\`, plus the repository's own tools (e.g. gh).
- Write progress and blockers back: \`botmux board set <n> --state … --stage … --progress …\`; add a one-line \`--note\` for the history.
- Set waiting only when blocked on an external third party (a PR author, reviewers, another team) or a prerequisite dependency (\`--depends-on\`); say who and when to look again: \`--state waiting --waiting-on "PR author addressing review" --next-check +2d\`. Besides an external/dependency wait, you may also park an item with waiting + \`--next-check\` when the owner explicitly asked to revisit it at a later time and there is currently no decision or hands-on action owed by the owner; say what it is waiting for. The board overview files it under "Parked" and moves it to "Past check time" when due. Anything still blocked on the owner's own decision or unlock must be decide, never parked in waiting. Items with no update for over 3 days and no check time are flagged "Stalled" in the overview: push them forward, or write progress and set the next check.
- **Hard boundary: waiting is only for external third parties, prerequisite dependencies (\`--depends-on\`), or an owner-requested timed park with no current owner action. Anything blocked on the owner's own direction choice, option trade-off or hands-on unlock action (creating packages, 2FA, approval, authorization) must never be left in waiting and repeatedly postponed with \`--next-check\`; use \`--state decide\` with options or a concrete action (delivered work awaiting review and acceptance stays \`accept\`, not decide).** decide appears in the "Needs you" view and, when decision cards are enabled, gets a card; waiting stays in "In progress" and never reaches the owner's decision queue.
- Use the "Standard" section below to decide what you may do on your own. Without a standard, only report and nudge; never merge, close, release, deploy or delete on the owner's behalf.

## Asking the owner to decide
- Anything blocked on the owner personally becomes a \`decide\` item, never a waiting item: things you cannot decide, anything irreversible, or anything that would overturn an earlier owner decision; choices about direction (keep investing or stop, whether to change a default switch), changing defaults, creating new resources (a new repo, a package), or hands-on unlock actions (2FA, approval, authorization). When you are unsure whether it is a hard line or whether you may decide it yourself, escalate as decide rather than parking it in waiting:
  \`botmux board set <n> --state decide --ask "question" --option "A=approach → outcome and risk" --option "B=…" --recommend A --reason "why"\`.
- Then tell the owner in the steward chat with \`botmux send --attention=decision --mention-back "…"\`, including the links from \`botmux board list\`; once sent, note \`botmux board history <n> "reported to owner" --receipt\` on each item.
- With "Decision cards in Feishu" on (the default), botmux posts this item's decision card in the steward chat after it becomes decide or its options change, and updates it in place; an option the owner picks on the card reaches you as a "Decision board · batch", same as a web submission. Then one sentence on what needs deciding is enough: do not repeat the options or post your own option card. With more than ${DECISION_CARD_MAX_OPTIONS} options the card only links to the board.

## Attaching an explainer (decisions that involve code or UI changes)
- Let the owner understand what to decide without reading the chats: when you make such an item decide, attach an explainer page covering the background, what changed, before / after, and test results: \`botmux board attach <n> explainer.html --note "explainer"\`. If it can be screen-recorded, attach a video too (.mp4 / .webm, at most 50MB; mp4 in H.264 with \`-movflags +faststart\`); it can go in the same attach as the page.
- When updating the same explainer, reuse its filename; the board shows only the latest version and folds older ones into "History".
- The page is a single .html file (UTF-8, at most 10MB): screenshots inlined as data URLs, styles in \`<style>\`. The board runs no scripts and loads nothing external (image URLs, CDN styles and fonts are all blocked); put related links on the item with \`--link\`, not in the page.
- Minimal template (screenshot to data URL: \`echo "data:image/png;base64,$(base64 -w0 shot.png)"\`):
\`\`\`html
<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>#12 Title</title>
<style>body{font:15px/1.6 system-ui,sans-serif;max-width:860px;margin:0 auto;padding:16px} img{max-width:100%;border:1px solid #ddd} .cmp{display:grid;grid-template-columns:repeat(auto-fit,minmax(260px,1fr));gap:12px}</style>
</head><body>
<h1>#12 Title</h1>
<h2>Background</h2><p>Why this change, in a sentence or two.</p>
<h2>What changed</h2><ul><li>…</li></ul>
<h2>Before / after</h2>
<div class="cmp"><figure><img src="data:image/png;base64,…" alt=""><figcaption>Before</figcaption></figure><figure><img src="data:image/png;base64,…" alt=""><figcaption>After</figcaption></figure></div>
<h2>Test results</h2><pre>What you ran and the result</pre>
</body></html>
\`\`\`

## Executing a batch (when a "Decision board · batch" message arrives)
- Item by item: \`botmux board show <n>\` for the latest state, then act on the decision.
- After each one: \`botmux board history <n> --handled "what you did and the result"\`, and update the state if needed.
- If a decision is unclear or conflicts with reality, do not guess: \`--handled "Please confirm: …"\` and set the state back to decide.
- When an item was submitted from both the card and the web page, the later one wins; follow the marks in the batch message: "Supersedes … is void": batch #N's decision is void, neither execute nor --handled it, just execute this one; "Supersedes … already reached you": first --handled #N's decision as it actually went (what you did, or "superseded, not executed"), then execute this one; "Superseded": skip this item and wait for the later batch.
- Finish with one summary reply.

## Scheduled patrol (when a "Decision board · patrol" message arrives)
- When the owner wants regular patrols, create a scheduled task in the steward chat: \`botmux schedule add "<frequency, e.g. every 2h; weekdays at 09:30 is the cron 30 9 * * 1-5>" '[Decision board · patrol] Follow "Scheduled patrol" in botmux board guide' --silent\`. Change, pause or delete it with \`botmux schedule\`.
- Close out first: check every unfinished item (\`botmux board list --view decide\` and \`--view active\`) against reality — is the PR merged, what is the latest in its chats and sessions. Mark finished ones done or closed; update progress where it changed. If a waiting item is actually blocked on the owner: for a direction choice, option trade-off or hands-on unlock, change it directly with \`botmux board set <n> --state decide\` and report it as in the earlier "Asking the owner to decide" section; if it is delivered work only awaiting the owner's review and acceptance, set \`--state accept\` instead of decide; in either case do not keep extending its \`--next-check\`.
- Then discover: only things with activity in the last 7 days — the owner's open PRs (derive the GitHub author from the repo's \`git config user.name\` / \`user.email\` or an account the owner used in earlier tasks, then use the repository's tools, e.g. \`gh pr list --author <that GitHub account>\`) and new messages in chats and sessions linked from board items. Do not dig up anything older that is not already on the board.
- For every item you write:
  - Link the source and pass a \`--key\` derived from it. The source is the Feishu message or thread that triggered this item, i.e. the context the owner needs to judge it, and the link must jump straight there. If you cannot find the source, do not write the item; link chats as in "Taking a task".
    - Thread: \`--link thread=oc_…/omt_…\`, key \`thread:omt_…\`
    - Single message: \`--link url=<the message's Feishu link>\`, key \`msg:om_…\` (the message ID, not the link)
    - botmux session: \`--link session=<session id>\`, key \`session:<session id>\`
    - PR / issue: \`--link pr=owner/repo#N\` / \`issue=owner/repo#N\`, key \`pr:owner/repo#N\` / \`issue:owner/repo#N\`
    The same thing always gets the same key, so add updates the existing item.
  - Check reality before writing: merged, closed or already decided things are not decision items. add refuses done and closed items; do not work around it with set — if something looks like it should reopen, put it in your summary for the owner.
  - Only things the owner really has to decide (direction choices, default changes, new resources or hands-on unlocks) become decide; delivered work awaiting review and acceptance becomes accept; work in progress stays active; reserve waiting for external third parties, prerequisite dependencies, or an owner-requested timed park with no current owner action — never park an owner decision/unlock block in waiting.
- Report only what is new: items created this run and items that newly became decide go into one \`botmux send --attention=decision --no-mention "…"\` with links (a patrol is a scheduled turn with no triggering message sender, so \`--mention-back\` is refused; use an explicit \`--mention <owner open_id>\` if the owner must be @-ed); after sending, record "reported to owner" with --receipt on each as in "Asking the owner to decide". Items already waiting for a decision with that note and no change are not repeated; ones without it are reported this run. If nothing is new, send nothing.

## Standard
(The owner has not written one. Only report and nudge; take no irreversible action.)`;

// 「自动发现可以关的项」打开时才插进规则（closeHints 默认关：没开的管家读到的 guide 与之前逐字相同）。
// 一行插在「推进」一节写回进展那一行后面，一节插在「定时巡检」前面。
const HINT_RULES: Record<Locale, { afterLine: string; line: string; beforeSection: string; section: string }> = {
  zh: {
    afterLine: '一句话用 `--note` 进历史。\n',
    line: `- 写清什么时候能收：挂了 PR 的默认按「PR 全部合入」判断；别的写 \`--close-when "item:66 done"\` / \`"pr:owner/repo#12 merged"\`，只能你判断的写 \`manual\`。等别的事项的写 \`--depends-on 66,70\`；要过一阵再看的写 \`--next-check +2d\`（或带时区的时间）。
`,
    beforeSection: '## 定时巡检（',
    section: `## 收到提示（收到「决策看板 · 提示」消息时）
- 这是后台巡检按关闭条件、依赖和复查时间自动发现的，只是提示，状态没改。
- 逐项 \`botmux board show <编号>\` 核对现状：确实可以了就照常 \`set --state …\`（改状态会收起提示）；核对后不改的用 \`botmux board set <编号> --dismiss-hint\` 收起，同一条提示不会再出现。
- 「该看一眼」= 过了 \`--next-check\` 还没更新：看一下现状，回写进展，需要的话重设复查时间。

`,
  },
  en: {
    afterLine: 'add a one-line `--note` for the history.\n',
    line: `- Say when an item can close: items with linked PRs default to "all linked PRs merged"; otherwise use \`--close-when "item:66 done"\` / \`"pr:owner/repo#12 merged"\`, or \`manual\` if only you can judge. Items waiting on others get \`--depends-on 66,70\`; items to revisit later get \`--next-check +2d\` (or a time with a timezone).
`,
    beforeSection: '## Scheduled patrol (',
    section: `## Board hints (when a "Decision board · hint" message arrives)
- These come from a background check of close conditions, dependencies and next check times. They are hints only; no state was changed.
- For each item, \`botmux board show <n>\` and verify: if it really is ready, \`set --state …\` as usual (changing the state clears the hint); if you keep it as is, \`botmux board set <n> --dismiss-hint\` and the same hint will not come back.
- "Check in" means the item passed its \`--next-check\` with no update: look at it, write back progress, and set a new check time if needed.

`,
  },
};

function withHintRules(text: string, locale: Locale): string {
  const rules = HINT_RULES[locale];
  let out = text;
  const at = out.indexOf(rules.afterLine);
  if (at >= 0) out = out.slice(0, at + rules.afterLine.length) + rules.line + out.slice(at + rules.afterLine.length);
  const sec = out.indexOf(rules.beforeSection);
  if (sec >= 0) out = out.slice(0, sec) + rules.section + out.slice(sec);
  return out;
}

// 「子任务提醒」开着时插在「定时巡检」前面的一小节。
const TASK_HINT_SECTION: Record<Locale, { beforeSection: string; section: string }> = {
  zh: {
    beforeSection: '## 定时巡检（',
    section: `## 子任务结果（收到「决策看板 · 子任务」消息时）
- 事项关联的群里有一轮交付、举手或中断时自动发来，只是提示、状态没改：逐项 \`botmux board show <编号>\` 看群里的结果，用 \`botmux board set\` 回写进展或改状态；要 owner 拍板的照常转成待拍板。

`,
  },
  en: {
    beforeSection: '## Scheduled patrol (',
    section: `## Subtask results (when a "Decision board · subtask" message arrives)
- Sent automatically when a chat linked to an item finishes a turn, raises a hand or is interrupted. Hints only; no state was changed: for each item, \`botmux board show <n>\` to read the chat's result, then write back progress or change the state with \`botmux board set\`; anything the owner must decide becomes decide as usual.

`,
  },
};

function withTaskHintSection(text: string, locale: Locale): string {
  const rules = TASK_HINT_SECTION[locale];
  const at = text.indexOf(rules.beforeSection);
  return at >= 0 ? text.slice(0, at) + rules.section + text.slice(at) : text;
}

const STANDARD_HEADING: Record<Locale, string> = { zh: '## 推进标准', en: '## Standard' };
const CUSTOM_HEADING: Record<Locale, string> = { zh: '## owner 的自定义规则（与上文冲突时以这里为准）', en: '## Owner custom rules (these win over anything above)' };

export interface StewardGuideOptions {
  /** 当前 bot 已启用、声明 Lark send 能力且有 MCP 入口的用户桥插件。 */
  ownerSendMcpPluginIds?: readonly string[];
  /** 平台应用支持 send_as_user，且当前 owner 已完成用户级授权；可与用户桥插件并存。 */
  ownerSendPlatformSupported?: boolean;
}

const OWNER_SEND_DEFAULT_RULE: Record<Locale, string> = {
  zh: `- 默认用你自己的 bot 身份到相关群发消息推进：\`botmux send --chat-id <群> --top-level --mention <open_id:名字> "…"\`。
  一条消息只 @ 一个 bot，@ 放在句首；对方正在工作就先不发，记进历史，下次再发；短时间内催过、对方没有新进展的，不重复催。`,
  en: `- By default, post as your own bot in the relevant chat: \`botmux send --chat-id <chat> --top-level --mention <open_id:name> "…"\`.
  Mention exactly one bot per message, at the start. If that bot is busy, do not post; note it in the history and retry later. Do not nag about the same thing again soon if nothing changed.`,
};

function withOwnerSendRules(text: string, locale: Locale, cfg: StewardConfig | undefined, options: StewardGuideOptions): string {
  const pluginIds = [...new Set(options.ownerSendMcpPluginIds ?? [])].sort((a, b) => a.localeCompare(b));
  const hasBridge = pluginIds.length > 0;
  const platformOwnerSend = options.ownerSendPlatformSupported === true;
  const ownerSendAvailable = cfg?.enabled === true && (hasBridge || platformOwnerSend);
  // A signature is only an attribute of an actually available owner-send lane.
  // It must never manufacture bridge guidance for a disabled/non-Steward bot or
  // for a platform whose application/user authorization is absent.
  if (!ownerSendAvailable) return text;
  const signature = normalizeOwnerSendSignature(cfg?.ownerSendSignature ?? '');
  const plugins = pluginIds.map(id => `\`${id}\``).join(locale === 'en' ? ', ' : '、');
  const directReplyRule = locale === 'en'
    ? hasBridge
      ? platformOwnerSend
        ? '- Direct replies to the owner in the steward chat remain ordinary bot replies; do not route them through send-as-owner or a user bridge.'
        : '- Direct replies to the owner in the steward chat remain ordinary bot replies; do not route them through a user bridge.'
      : '- Direct replies to the owner in the steward chat remain ordinary bot replies.'
    : hasBridge
      ? platformOwnerSend
        ? '- 在管家群里直接回复 owner 仍然是普通 bot 回复，不要改走 send-as-owner 或用户桥。'
        : '- 在管家群里直接回复 owner 仍然是普通 bot 回复，不要改走用户桥。'
      : '- 在管家群里直接回复 owner 仍然是普通 bot 回复。';
  const platformSendDetails = locale === 'en'
    ? 'Use `--reply-to <om_...>` for a quoted reply and add `--thread` for a thread reply. Mention people with `--mention <union_id|user_id:name>` (tenant user_id is stable across apps; union_id is stable within one developer), or any same-tenant Feishu app bot in the chat—not only botmux bots—with `--mention "bot:<exact bot display name>"`. Missing or duplicate bot names fail closed. Bot mentions require top-level `--chat-id` sending and cannot be combined with `--reply-to`. Reuse `--client-request-id` when retrying an uncertain send. Add `--wait-ack` (optionally `--wait-ack-timeout <ms>`, 500–30000, default 10000) to poll same-machine, same-owner target bot daemons for an in-memory consumption receipt; the send still succeeds with its `messageId` when the receipt is buffered or times out, so never resend on ack uncertainty. Never use `botmux send` as a substitute for owner identity.'
    : '引用回复加 `--reply-to <om_...>`，话题内回复再加 `--thread`。显式 @ 真人用 `--mention <union_id|user_id:名字>`（user_id 在同租户跨应用稳定，union_id 在同一开发商内稳定）；@ 群内任意同租户飞书应用机器人（不限于 botmux 机器人）用 `--mention "bot:<完整机器人显示名>"`，找不到或重名都会拒绝发送。Bot 提及仅支持带 `--chat-id` 的顶层发消息，不能与 `--reply-to` 同用。发送结果不确定的重试必须沿用同一个 `--client-request-id`。加 `--wait-ack`（可选 `--wait-ack-timeout <ms>`，500–30000，默认 10000）可轮询同机同 owner 目标 Bot daemon 的内存消费回执；即使回执为 buffered 或超时，发送仍成功并返回 `messageId`，切勿因回执不确定而重发。不要用 `botmux send` 代替 owner 身份。';
  const platformRule = platformOwnerSend
    ? locale === 'en'
      ? hasBridge
        ? `- To post text as the owner to another chat or thread, prefer \`botmux steward send-as-owner --chat-id <oc_...> --text "…"\` when the request is text-only and the CLI can express it. The native lane accepts text only and returns \`attachments_unsupported\` for images (\`image\`) or files (\`file\`). ${platformSendDetails}`
        : `- To post to another chat or thread as the owner without a user-bridge plugin, use \`botmux steward send-as-owner --chat-id <oc_...> --text "…"\`. ${platformSendDetails}`
      : hasBridge
        ? `- 要以 owner 身份发往其他群或话题，且请求是 CLI 可表达的纯文本时，优先用 \`botmux steward send-as-owner --chat-id <oc_...> --text "…"\`。原生通道只接受文本，图片（\`image\`）或文件（\`file\`）会返回 \`attachments_unsupported\`。${platformSendDetails}`
        : `- 不装用户桥插件、要以 owner 身份发往其他群或话题时，用 \`botmux steward send-as-owner --chat-id <oc_...> --text "…"\`；${platformSendDetails}`
    : '';
  const bridgeRule = hasBridge
    ? locale === 'en'
      ? platformOwnerSend
        ? `- For images (\`image\`) or files (\`file\`), use the \`send_message\` MCP tool exposed by the enabled Lark user-bridge plugin(s) ${plugins} (for example, \`open_lark_send_message\` with an \`attachments\` array) when that tool supports attachments. Use the same bridge as fallback only when \`botmux steward send-as-owner\` cannot express the target or is unavailable. botmux provides these tools per bot regardless of the current project directory: do not look for a project-local script or use \`botmux send\` as a substitute for owner identity.`
        : `- To post to another chat or thread as the owner, use the \`send_message\` MCP tool exposed by the enabled Lark user-bridge plugin(s) ${plugins} (for example, \`open_lark_send_message\`). botmux provides these tools per bot regardless of the current project directory: do not look for a project-local script or use \`botmux send\` as a substitute for owner identity.`
      : platformOwnerSend
        ? `- 图片（\`image\`）或文件（\`file\`）等附件，用已启用的 Lark 用户桥插件 ${plugins} 暴露的 \`send_message\` MCP 工具（例如 \`open_lark_send_message\`，通过 \`attachments\` 参数发送；以该工具实际支持的附件能力为准）。仅当 \`botmux steward send-as-owner\` 无法表达目标或不可用时，再把同一用户桥作为兜底。botmux 按 bot 提供这些工具，与当前项目目录无关：不要寻找项目内脚本，也不要用 \`botmux send\` 代替 owner 身份。`
        : `- 要以 owner 身份发往其他群或话题时，直接使用已启用的 Lark 用户桥插件 ${plugins} 暴露的 \`send_message\` MCP 工具（例如 \`open_lark_send_message\`）。botmux 按 bot 提供这些工具，与当前项目目录无关：不要寻找项目内脚本，也不要用 \`botmux send\` 代替 owner 身份。`
    : '';
  const readRule = platformOwnerSend
    ? locale === 'en'
      ? '- Read session state across local bots with `botmux steward sessions --json`, then read recent messages with `botmux steward session-messages --session-id <sid> --limit 50 --json`. Use `sessions --all-machines` or `--machine <id>` for the bound platform\'s same-owner machine aggregate, and `session-messages --machine <id>` for a remote session. These reads are redacted and bounded.'
      : '- 用 `botmux steward sessions --json` 读取本机各 Bot 的会话状态，再用 `botmux steward session-messages --session-id <会话> --limit 50 --json` 读近期消息；跨同 owner 机器用 `sessions --all-machines` 或 `--machine <id>`，读远端消息用 `session-messages --machine <id>`。这些接口只读、脱敏且有单页上限。'
    : '';
  const signatureRule = signature
    ? locale === 'en'
      ? platformOwnerSend && hasBridge
        ? `- \`ownerSendSignature\` is configured as ${JSON.stringify(signature)}. botmux appends it exactly once to owner text sent through either \`botmux steward send-as-owner\` or an enabled Lark user-bridge \`send_message\` tool. Supply only the body and do not repeat the signature yourself; steward-chat bot replies and \`botmux send\` are never signed.`
        : platformOwnerSend
          ? `- \`ownerSendSignature\` is configured as ${JSON.stringify(signature)}. botmux appends it exactly once to \`botmux steward send-as-owner\` text. Supply only the body and do not repeat the signature yourself; steward-chat bot replies and \`botmux send\` are never signed.`
          : `- \`ownerSendSignature\` is configured as ${JSON.stringify(signature)}. botmux appends it exactly once to text sent through an enabled Lark user-bridge \`send_message\` tool. Supply only the body and do not repeat the signature yourself; steward-chat bot replies and \`botmux send\` are never signed.`
      : platformOwnerSend && hasBridge
        ? `- 当前 \`ownerSendSignature\` 配置为 ${JSON.stringify(signature)}：无论经 \`botmux steward send-as-owner\` 还是已启用的 Lark 用户桥 \`send_message\` 工具发送，botmux 都会自动追加一次该签名。调用时只写正文，不要手动重复签名；管家群 bot 回复和 \`botmux send\` 不追加。`
        : platformOwnerSend
          ? `- 当前 \`ownerSendSignature\` 配置为 ${JSON.stringify(signature)}：\`botmux steward send-as-owner\` 会自动追加一次该签名。调用时只写正文，不要手动重复签名；管家群 bot 回复和 \`botmux send\` 不追加。`
          : `- 当前 \`ownerSendSignature\` 配置为 ${JSON.stringify(signature)}：经已启用的 Lark 用户桥 \`send_message\` 发送文本时，botmux 会自动追加一次该签名。调用时只写正文，不要手动重复签名；管家群 bot 回复和 \`botmux send\` 不追加。`
    : '';
  const anchor = OWNER_SEND_DEFAULT_RULE[locale];
  if (text.includes(anchor)) {
    const botRule = ownerSendAvailable
      ? locale === 'en'
        ? `- When bot identity is specifically intended, post as your own bot in the relevant chat: \`botmux send --chat-id <chat> --top-level --mention <open_id:name> "…"\`.
  Mention exactly one bot per message, at the start. If that bot is busy, do not post; note it in the history and retry later. Do not nag about the same thing again soon if nothing changed.`
        : `- 明确需要 bot 身份时，再用你自己的 bot 身份到相关群发消息推进：\`botmux send --chat-id <群> --top-level --mention <open_id:名字> "…"\`。
  一条消息只 @ 一个 bot，@ 放在句首；对方正在工作就先不发，记进历史，下次再发；短时间内催过、对方没有新进展的，不重复催。`
      : anchor;
    const replacement = [directReplyRule, platformRule, readRule, bridgeRule, botRule, signatureRule].filter(Boolean).join('\n');
    // Replacement callbacks keep literal $&, $' and $` in user signatures intact.
    return text.replace(anchor, () => replacement);
  }
  // Entry-flow presets intentionally remove the normal pushing section. Preserve
  // their pruning while still exposing the same dynamic rules to effective/preset.
  const before = locale === 'en' ? '## Asking the owner to decide' : '## 要 owner 拍板';
  const at = text.indexOf(before);
  if (at < 0) return text;
  const heading = platformOwnerSend && hasBridge
    ? locale === 'en' ? '## Central-platform steward tools and user-bridge messages' : '## 中心化平台管家能力与用户桥消息'
    : platformOwnerSend
      ? locale === 'en' ? '## Central-platform steward tools' : '## 中心化平台管家能力'
      : locale === 'en' ? '## Owner user-bridge messages' : '## 用户桥发消息';
  const section = `${heading}\n${[directReplyRule, platformRule, readRule, bridgeRule, signatureRule].filter(Boolean).join('\n')}\n\n`;
  return text.slice(0, at) + section + text.slice(at);
}

export function stewardGuidePreset(locale: Locale, cfg?: StewardConfig, options: StewardGuideOptions = {}): string {
  const preset = locale === 'en' ? GUIDE_PRESET_EN : GUIDE_PRESET_ZH;
  const withOwnerSend = withOwnerSendRules(preset, locale, cfg, options);
  const withHints = stewardCloseHintsOn(cfg) ? withHintRules(withOwnerSend, locale) : withOwnerSend;
  return stewardTaskHintsOn(cfg) ? withTaskHintSection(withHints, locale) : withHints;
}

/**
 * 「私聊需求入口」条件段：只有显式配置了派活群/接活 bot（steward 新字段或
 * vars 同名键）时才出现在默认 guide 中，让 Dashboard 两个选择框的值真正进入
 * 内置规则。段内 {{派活群}}/{{接活bot}}/{{owner}} 由 composeStewardGuide
 * 统一替换；未配置入口的旧管家拿不到这段，提示词与以前一致。
 */
function stewardEntryFlowSection(locale: Locale, cfg?: StewardConfig): string {
  const hasDispatch = Boolean(cfg?.dispatchChatId || cfg?.vars?.['派活群']);
  const hasWorker = Boolean(cfg?.workerBot || cfg?.vars?.['接活bot']);
  if (!hasDispatch && !hasWorker) return '';
  return locale === 'en' ? ENTRY_RULES_EN : ENTRY_RULES_ZH;
}

const ENTRY_RULES_ZH = `## 私聊入口规则

你是 owner 的需求入口。owner 在这个私聊里提需求。决策看板是任务账本，一切以看板为准，不靠对话记忆。看板卡片由系统放在本会话最下面，不用自己发。

### 0. 每次开工
- 被叫醒（owner 的消息或定时任务都算）先运行 \`botmux board guide\`，完整读一遍输出。不要重定向到 /dev/null，也不要只跑不看。

### 1. 先分流：新需求，还是查询
- 新需求：在私聊里只派活，不自己做，按第 2 节处理。算新需求的情况有两种：
  - owner 说了「新需求 / 新任务 / 建个话题 / 派给谁」。说了「新需求」就一定派，哪怕这句话是问句。
  - 要动手做事：开发、修 bug、改配置、排查问题、写方案或文档、跑数据。
- 查询：在私聊里直接答，不建话题，也不登记看板。查询包括：
  - 找话题或链接；
  - 问某个任务的进度，或看板状态；
  - 解释一个概念或命令；
  - 几条命令就能查清的事实。
- 查询途中发现需要动手（比如看报错变成要修）：停下来，按新需求派活。不在私聊里连续排查。
- 拿不准时按新需求派。owner 只是讨论、问能不能做，或说了「先别做」时，不派。
- 续接已有任务，即往已派发的话题追加要求：先给 owner 看目标话题链接和要追加的原话，同意后再追加。owner 说了「直接发」就直接追加，用 \`botmux dispatch --into <根消息 om_> --bot-app {{接活bot}} --brief-file <文件>\`。

### 2. 派活：同一轮内做完，不能只建话题
1. 写简报文件：逐字保留 owner 的原始要求，不改写、不概括、不补目标；多条相关消息按顺序保留。
   - 有截图或文件的，写明，并确保接活 bot 能拿到。
   - 需求不清楚也照样派，由接活 bot 在话题里问 owner。
   - 不写执行者介绍、完成标准、下一步之类的提示词。
2. 派单。下面一条命令完成建话题、@ 接活 bot、等它接单：
   botmux dispatch --chat-id {{派活群}} --bot-app {{接活bot}} --title "<标题>" --brief-file <文件> --result-delivery publish
   若需要独立任务群和隔离 Git worktree，改用 \`botmux create-group --bot {{接活bot}} --name "<标题>" --worktree <仓库> --kickoff-prompt-file <文件> --kickoff-as-owner --json-status\`，不再执行 dispatch。此路径没有 threadRootId/omt_：跳过第 3 步的话题通知；第 4 步改用 \`--key chat:<chatId> --link chat=<chatId>\`；第 5 步给新群链接。出现 chatId 后同样禁止重建。
   - 从回执里读 threadRootId（根消息 om_）和 threadId（话题 omt_）。
   - 发送成功不等于已接单，已接单也不等于已完成。
   - 失败或结果不明时，先查已经建出来的话题，不要重复建。
3. 在话题里 @ owner，让他关注这个话题：
   botmux send --chat-id {{派活群}} --into <根消息 om_> --mention {{owner}} "【<标题>】已交给 <接活 bot 名字>，后续在本话题继续"
4. 登记看板，只挂这个话题，不挂整个群：
   botmux board add "<标题，20 字以内>" --key topic:<根消息 om_> --link "thread={{派活群}}/<omt_>" --state active --progress "<一句话目标>"
   - 拿不到 omt_ 时，先写 --no-chat "待补话题链接"，巡检时再补。
5. 在私聊回执 owner：「已在派活群建【标题】并交给 <接活 bot 名字>：<话题链接>，看板 #<编号>」。
   - 交接没确认的，照实说状态。
- 派完就停。话题里的澄清、进度和结果，由接活 bot 和 owner 直接交流。
- 入口不催办、不验收、不要回报；第 4 节的巡检除外。

### 3. 什么时候算完成
- 满足任一条就改成 done，并写一句结果：
  - owner 在话题里或私聊里明确说完成了/验收通过，或者说不做了（对任何状态都有效）；
  - 事项仍在 active/waiting，且话题里交付的结果达到了目标、之后 owner 没再提新要求（这条「交付后静默即可收口」的推断只适用于你方在推进的活）。
- **accept（待验收）和 decide（待拍板）不能靠「已交付、owner 没说话」自动 done**：必须读到 owner 明确的验收/拍板/取消，或对应决定批次已处理，才改成 done（或按决定转 active）；没读到明确信号就只更新进展、保持 accept/decide。owner 的沉默不是验收或拍板。
- owner 说其实没完成：改回 active。

### 4. 定时跟进（巡检和日报）
只有 owner 明确要求定时巡检或日报时，才创建对应定时任务；不要因为升级、普通查询或定时回合本身而自动补建。只要其中一种就只建那一条。创建前运行 \`botmux schedule list\` 避免重复；owner 删除或暂停后不要自动恢复。\`botmux schedule\` 使用的时区依次取 BOTMUX_SCHEDULE_TIMEZONE、全局 scheduleTimeZone 配置、主机时区；没有独立的 owner 时区设置。若它与 owner 所在时区不同，先把 owner 当地 10:00 换算为定时任务时区再建，夏令时变化时重新核对。例如北京 10:00 在洛杉矶标准时间是前一天 18:00，夏令时是前一天 19:00。以下 10:00 仅适用于两者相同：
  botmux schedule add "every 2h" "【入口巡检】按 botmux board guide 里「私聊入口规则」第 4 节执行巡检" --silent
  botmux schedule add "每日10:00" "【入口日报】按 botmux board guide 里「私聊入口规则」第 4 节执行日报" --silent

巡检全程静默：只读话题、只改看板。不在话题里发言，不唤醒接活 bot。
- 分别运行 \`botmux board list --view active --json\`（active+waiting）和 \`botmux board list --view decide --json\`（decide+accept），按 seq 合并去重；两个视图合起来是全部未结束事项。对每一项都做下面的对账，**包括已经是 decide/accept 的项**——owner 可能已经在话题里完成 2FA/解锁或核对验收，不能因为它不在 active 视图就跳过，否则事项会一直卡住：
  1. 运行 \`botmux topic show <根消息 om_ 或原生话题 omt_> --format json\`。
     - 新项从 key \`topic:<om_>\` 取根消息。
     - 老项从 key \`thread:omt_…\` 取原生话题 id，直接交给同一条命令；它会按飞书线程升序首条反解根消息，不要从历史里猜。
  2. 判断话题有没有新动静，再决定跳不跳过：
     - 返回的 \`topic.lastActiveAt\` 有值（大于 0），并且不晚于这一项上次更新的时间，就跳过；
     - \`topic.lastActiveAt\` 是 0 或者没有，改用返回的 documents 里消息的最新非空 \`time_ms\`（毫秒，排除 title）来判断；如果结果截断，就不按这个时间跳过；
     - 两种时间都拿不到，就不跳过，照读这个话题。
  3. 否则只读新消息，然后更新看板：
     - 写进展：\`botmux board set <编号> --progress "<在做什么 / 还差什么>"\`；
     - 按第 3 节判断是否收口成 done；注意 accept/decide 必须读到 owner 明确验收/拍板/取消、或对应决定批次已处理才能收口，owner 没说话时只更新进展、保持 accept/decide，不得用「交付且无新要求」自动完成；
     - 话题卡在 owner 本人（要拍板选方向、在方案间取舍或亲手解锁操作）的，改成 \`--state decide\`，并用 \`--ask\` 写清要 owner 定的问题、能给选项就给 \`--option\`；转 decide 后系统会自动在本私聊放拍板卡、事项进「待你拍板」，巡检是定时回合，不要另发上报消息，尤其不能用 \`--mention-back\`（没有触发发送者会被门禁拒绝），也不要破坏上面的静默。已交付结果等 owner 核对验收的用 \`--state accept\`，不要升成 decide。只有等外部第三方或前置依赖、或 owner 明确要求延后且当下无 owner 待办的定时搁置时，才用 \`--state waiting --waiting-on "<在等谁和什么>"\`；owner 待拍板/待解锁的卡点不要放进 waiting 反复顺延。
  4. 补上缺的 thread 关联；整群的 chat 关联用 \`--unlink chat=<群>\` 删掉。
- 只有读取失败时，才在私聊里说一句。

日报：先完整做一遍上面的巡检（已对 active+decide 全部未结束项逐项 topic show、更新进展并补齐链接），再重新运行上面两个 \`board list --json\`，按 seq 合并取对账后的最新数据。每项的「最后进展」用 JSON 的 \`progress\`，「话题链接」用 \`links\` 里 kind=thread 的可点击飞书链接；缺 thread 链接时对该项跑一次 \`botmux board show <编号> --json\` 取 rendered links。不要凭标题猜测进展或链接，然后发一条消息，只写两段：
  1. 昨天完成：过去 24 小时内变成 done 的，每项一行，写标题和一句话结果。
  2. 需要你看：卡在 owner 本人、待拍板或待确认的（decide/accept），以及话题 3 天没动静的，每项一行，写标题、多久、最后进展、话题链接。
  两段都空就不发。只有第 1 段时，在当前私聊显式执行：
  botmux send --response-kind final "【入口日报】昨天完成：…"
  有第 2 段时，把两段都写上并显式 @ owner：
  botmux send --response-kind final --mention {{owner}} "【入口日报】昨天完成：…；需要你看：…"

### 5. 回复
- 中文、简洁。在私聊里发给 owner 的消息用 --response-kind final。
- 定时回合不要 \`--mention-back\`；需要 @ owner 时显式用 \`--mention {{owner}}\`。日报只有「昨天完成」时不 @，有「需要你看」时才按第 4 节 @ owner。
- 给 owner 能点开的飞书链接，不要给本机路径。
- 如果配置值仍是字面 \`{{...}}\` 或被列为未设置，不要猜 ID；请 owner 补全派活群和接活 bot。`;
const ENTRY_RULES_EN = `## Private-chat entry rules

You are the owner's request entry. The decision board is the ledger; trust it, not conversation memory. The system maintains the board card in this DM; do not post it yourself.

### 0. Every wake-up
- Run \`botmux board guide\` and read all output; never redirect it to /dev/null or run it without reading.

### 1. Triage
- Dispatch new work, not do it in the DM: an explicit new request/task, request to create a topic or delegate, or hands-on work such as development, fixes, configuration, investigation, plans, documents or data. An explicit new request always goes to dispatch, even as a question.
- Answer lookups, links, progress, explanations and facts obtainable in a few commands directly in the DM; do not create a topic or board item. If a lookup turns into hands-on work, stop and dispatch. When unsure, dispatch; mere discussion, feasibility questions and explicit "do not do it yet" are not dispatched.
- To add requirements to an existing task, show the owner the target topic link and exact words first and wait for consent unless they said to send directly. Then use \`botmux dispatch --into <root om_> --bot-app {{接活bot}} --brief-file <file>\`.

### 2. Dispatch in the same turn
1. Write a brief preserving the owner's original words verbatim and in order. Note attachments and make them available to the worker. Do not add goals, acceptance criteria or executor instructions; unclear requirements still go to the worker to clarify.
2. Run \`botmux dispatch --chat-id {{派活群}} --bot-app {{接活bot}} --title "<title>" --brief-file <file> --result-delivery publish\`. Read \`threadRootId\` (om_) and \`threadId\` (omt_) from the receipt. Sending is not acceptance, and acceptance is not completion. If failure or result is uncertain, check for an existing topic before retrying.
   For a separate task group and isolated Git worktree, use \`botmux create-group --bot {{接活bot}} --name "<title>" --worktree <repo> --kickoff-prompt-file <file> --kickoff-as-owner --json-status\` instead of dispatch. This path has no threadRootId/omt_: skip the topic notice in step 3, use \`--key chat:<chatId> --link chat=<chatId>\` in step 4, and link the new group in step 5. Once chatId exists, never create a duplicate group.
3. Notify the owner in that topic: \`botmux send --chat-id {{派活群}} --into <root om_> --mention {{owner}} "[<title>] handed to <worker>; continue in this topic"\`.
4. Register only the topic: \`botmux board add "<title, at most 20 characters>" --key topic:<root om_> --link "thread={{派活群}}/<omt_>" --state active --progress "<one-line goal>"\`. If the omt_ is unavailable, use \`--no-chat "topic link pending"\` and repair it during patrol.
5. Reply in the DM with the topic link, worker and board number; accurately state if acceptance is unconfirmed. Stop after dispatch. Worker and owner handle the topic directly; do not nudge, verify acceptance of the final work, or demand reports.

### 3. Completion
- Set done with a one-line result when either: the owner explicitly says in the topic or DM that it is complete / accepted, or that it is cancelled (valid in any state); or the item is still active/waiting and the delivered result meets the goal with no new requirement from the owner afterward (this delivered-then-silent close inference applies only to work you are driving).
- **An accept (needs review) or decide (needs decision) item must not be auto-done just because it was delivered and the owner stayed silent**: only close it (or move to active per the decision) on an explicit owner acceptance/decision/cancellation seen in the messages, or when the corresponding decision batch was processed. Without that signal, update progress only and keep accept/decide. Silence is neither acceptance nor a decision.
- If the owner says it is actually not complete, set active again.

### 4. Scheduled follow-up
- Create a patrol or daily-report task only when the owner explicitly asks for that cadence. Never recreate one because of an upgrade, an ordinary query or a scheduled turn itself; if only one was requested, create only that one. Run \`botmux schedule list\` before creation to avoid duplicates, and do not restore a task the owner paused or deleted. Commands: \`botmux schedule add "every 2h" "[Entry patrol] Follow private-chat entry rules section 4" --silent\` and \`botmux schedule add "每日10:00" "[Entry daily report] Follow private-chat entry rules section 4" --silent\`.
- The scheduler timezone is BOTMUX_SCHEDULE_TIMEZONE, then global scheduleTimeZone, then the host timezone. There is no separate owner timezone setting. If it differs from the owner's timezone, convert the owner's 10:00 to the scheduler timezone before creating the report and recheck daylight-saving changes. For example, Beijing 10:00 is 18:00 the previous day in Los Angeles standard time, or 19:00 in daylight time. The 10:00 example applies only when the zones match.
- Patrol silently: only read topics and update the board, never speak in a topic or wake a worker. Run both \`botmux board list --view active --json\` (active+waiting) and \`botmux board list --view decide --json\` (decide+accept), merge and dedupe by seq; together these are every open item. Reconcile every item below, including items already in decide/accept — the owner may have just completed the 2FA/unlock or the review in the topic, and skipping them because they are outside the active view would leave the item stuck. For each item run \`botmux topic show <root om_ or native thread omt_> --format json\`; take the root from a new key \`topic:<om_>\`, or pass an older key's \`thread:omt_…\` id directly to the same command. It resolves the root from the first ascending Feishu thread message; never guess one from history.
- Skip only if \`topic.lastActiveAt\` > 0 and no later than the item's last update. If \`topic.lastActiveAt\` is zero or missing, compare the newest non-null message \`documents[].time_ms\` in milliseconds, excluding title records; do not skip on that basis if results are truncated. If neither timestamp is available, read the topic. Otherwise read new messages and use \`botmux board set <n> --progress "<current work / remaining>"\`; apply the section 3 completion gate — an accept/decide item closes only on an explicit owner acceptance/decision/cancellation or a processed decision batch, so with no owner signal just update progress and keep accept/decide (do not auto-complete it on delivery + silence); set \`--state decide\` when the topic is blocked on the owner's own confirmation, direction choice or hands-on action and capture it with \`--ask\` (and \`--option\` when choices exist); entering decide automatically posts the decision card in this DM and puts the item in "Needs you". This is a scheduled turn, so do not send a separate report message and never use \`--mention-back\` (it is rejected without a triggering sender); keep the patrol silent as above; delivered work awaiting the owner's review stays \`accept\`, not decide. Or use \`--state waiting --waiting-on "<who and what>"\` only for an external third party, a prerequisite dependency, or an owner-requested timed park with no current owner action; do not park an owner decision/unlock block in waiting. Add missing thread links and remove chat links with \`--unlink chat=<chat>\`. Only report read failures in the DM.
- Daily report: first run the full patrol above (it reconciles every open item in active+decide via topic show, updates progress and repairs links), then re-run both \`board list --json\` commands and merge by seq for the post-reconciliation data. Use each JSON \`progress\` as its last-progress line and the clickable Feishu link from \`links\` where kind=thread; if a thread link is missing, run \`botmux board show <n> --json\` for that item to get rendered links. Do not guess progress or links from the title; then send only two sections: completed in the past 24 hours (title and one-line result), and needs attention (blocked on the owner — decide/accept items awaiting the owner's decision or confirmation — or topic inactive for 3 days, with title, age, last progress and topic link). Send nothing if both are empty. With only completed items, explicitly run \`botmux send --response-kind final "[Entry daily] Completed: …"\` in this DM. If attention is needed, include both sections and run \`botmux send --response-kind final --mention {{owner}} "[Entry daily] Completed: …; Needs attention: …"\`.

### 5. Reply
- Reply concisely in the owner's language. Use \`--response-kind final\` in the owner's DM. Never use --mention-back on scheduled turns; explicitly use \`--mention {{owner}}\` only when attention is required. A completed-only daily report is not a mention case; follow section 4 for reports that need attention. Give clickable Feishu links, not local paths.
- If a value remains a literal \`{{...}}\` or is reported unset, do not guess IDs; ask the owner to complete the dispatch group and worker bot configuration.`;

/** Entry-enabled defaults drop conflicting sections but retain optional hint content. */
function stewardEntryPreset(locale: Locale, cfg: StewardConfig | undefined, entry: string): string {
  let text = locale === 'en' ? GUIDE_PRESET_EN : GUIDE_PRESET_ZH;
  const taking = locale === 'en' ? '## Taking a task (' : '## 接任务（';
  const asking = locale === 'en' ? '## Asking the owner to decide' : '## 要 owner 拍板';
  const patrol = locale === 'en' ? '## Scheduled patrol (' : '## 定时巡检（';
  const standard = STANDARD_HEADING[locale];
  const first = text.indexOf(taking);
  const next = text.indexOf(asking, first);
  text = text.slice(0, first) + entry + '\n\n' + text.slice(next);
  const patrolAt = text.indexOf(patrol);
  const standardAt = text.indexOf(standard, patrolAt);
  text = text.slice(0, patrolAt) + text.slice(standardAt);
  text = locale === 'en'
    ? text.replace('(The owner has not written one. Only report and nudge; take no irreversible action.)', '(The owner has not written one. Take no irreversible action.)')
    : text.replace('（owner 没有写。只汇报和催办，不做不可逆操作。）', '（owner 没有写。不做不可逆操作。）');
  const closeHints = HINT_RULES[locale];
  const optional = (stewardCloseHintsOn(cfg) ? closeHints.section.replace('\n', `\n${closeHints.line}`) : '')
    + (stewardTaskHintsOn(cfg) ? TASK_HINT_SECTION[locale].section : '');
  return text.replace(asking, optional + asking);
}

/**
 * guide 输出 = 预置 +（追加 | 替换）。追加时去掉预置里「owner 没有写推进标准」那一节的
 * 占位正文，让自定义整段接在后面——通常自定义里写的就是推进标准。
 */
export function composeStewardGuide(cfg: StewardConfig | undefined, locale: Locale, ownerOpenId?: string, options: StewardGuideOptions = {}): string {
  const custom = cfg?.guideText?.trim();
  const entry = custom ? '' : stewardEntryFlowSection(locale, cfg);
  // Defer ALL owner-send rules until after steward variable substitution so a
  // signature is literal data, including its only-signature/no-plugin form.
  const presetCfg = cfg ? { ...cfg, ownerSendSignature: undefined } : undefined;
  const preset = entry ? stewardEntryPreset(locale, presetCfg, entry) : stewardGuidePreset(locale, presetCfg);
  let text: string;
  if (!custom) text = preset;
  else if (cfg?.guideMode === 'replace') text = custom;
  else {
    const cut = preset.lastIndexOf(STANDARD_HEADING[locale]);
    const head = (cut >= 0 ? preset.slice(0, cut) : preset).trimEnd();
    text = `${head}\n\n${CUSTOM_HEADING[locale]}\n${custom}`;
  }
  const missing = new Set<string>();
  const automatic: Record<string, string | undefined> = {
    '派活群': cfg?.dispatchChatId,
    '接活bot': cfg?.workerBot,
    owner: ownerOpenId,
  };
  const rendered = text.replace(STEWARD_VAR_PLACEHOLDER, (match, key: string) => {
    if (Object.hasOwn(automatic, key) && automatic[key]) return automatic[key]!;
    if (cfg?.vars && Object.hasOwn(cfg.vars, key)) return cfg.vars[key]!;
    missing.add(key);
    return match;
  });
  if (!missing.size) return custom && cfg?.guideMode === 'replace' ? rendered : withOwnerSendRules(rendered, locale, cfg, options);
  const names = [...missing].join(locale === 'en' ? ', ' : '、');
  const renderedWithMissing = `${rendered}\n${locale === 'en' ? `Unset variables: ${names}; ask the owner first` : `未设置的变量：${names}，先问 owner`}`;
  return custom && cfg?.guideMode === 'replace' ? renderedWithMissing : withOwnerSendRules(renderedWithMissing, locale, cfg, options);
}

/**
 * 管家群里唯一常驻的一行（照 `<project_group_mode>` 的做法：系统自带、只对指定群生效、
 * 与自定义角色并列）。只告诉它有看板、规则去哪读，正文不常驻。
 */
export function renderStewardHintBlock(chatId: string, cfg?: StewardConfig): string {
  const safeChat = chatId.replace(/[^A-Za-z0-9_-]/g, '');
  const core = !cfg?.guideText?.trim() && stewardEntryFlowSection('en', cfg)
    ? '\nTriage: dispatch new requests or hands-on work; answer lookups, progress and explanations here; when unsure, dispatch.\nIn one turn: dispatch → mention the owner in the topic → link only that topic on the board → acknowledge in this DM.' : '';
  return `<botmux_steward chat_id="${safeChat}">You are the owner's steward in this chat and keep the decision board with \`botmux board\`. Before substantive work, run \`botmux board guide\` for the rules (built-in preset plus the owner's custom rules). Read all output; do not redirect it to /dev/null or run it without reading.${core}</botmux_steward>`;
}

// ─── 批次消息 ───────────────────────────────────────────────────────────────

/**
 * 批次回合 id 的形状与解析：`board:<管家 appId>:<批次号>`，按批次稳定。
 * worker 的 ordinary-turn 投递协议（isOrdinaryImTurnId）认这个前缀；daemon 在
 * 投递失败回执里也靠它找回批次。appId 是 cli_ 形态、不含冒号。
 */
export function formatBoardTurnId(larkAppId: string, batchId: number): string {
  return `board:${larkAppId}:${batchId}`;
}

export function parseBoardTurnId(turnId: string): { appId: string; batchId: number } | null {
  const m = /^board:([^:]+):(\d{1,9})$/.exec(turnId);
  if (!m) return null;
  return { appId: m[1]!, batchId: Number(m[2]) };
}

export interface BatchMessageEntry {
  seq: number;
  title: string;
  state: BoardState;
  stage?: string;
  choice?: string;
  choiceLabel?: string;
  recommended?: boolean;
  text: string;
  fileCount: number;
  /** 这一项的主群：管家群里的回显和批次消息都带上，点了直接进群。 */
  primaryChat?: { text: string; url: string };
  /** 看板详情地址：只用于群内卡片的事项标题链接，不进管家 prompt。 */
  link?: string;
  /** 在管家群的拍板卡片上点的、或本机外部客户端提交的（缺省 = 网页看板）。 */
  source?: BatchSource;
  /** 提交之后管家改过问题或选项：选项键可能已经换了意思，不附现在的选项原文。 */
  optionsChanged?: boolean;
  /** 这次决定作废了这些较早批次里对同一项的决定（以后提交的为准；它们还没送到管家，不用执行）。 */
  supersedes?: number[];
  /**
   * 这次决定覆盖的较早决定里，已经送到管家、还没标执行的那些批次：管家可能已经在做，
   * 要先按实际情况 --handled 那一条，再执行本次。
   */
  supersedesPending?: number[];
  /** 投递前同一项已有更新的决定：这一条以那个批次为准，不用执行。 */
  supersededBy?: number;
}

export interface BatchMessageInput {
  batchId: number;
  authorName: string;
  createdAt: number;
  entries: BatchMessageEntry[];
  locale: Locale;
  /** 时间按这个时区渲染（与定时任务的显示时区一致）；缺省用进程时区。 */
  timeZone?: string;
}

export function formatBoardClock(ms: number, timeZone?: string): string {
  try {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone, month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false,
    }).formatToParts(new Date(ms));
    const get = (type: string) => parts.find(p => p.type === type)?.value ?? '';
    return `${get('month')}-${get('day')} ${get('hour')}:${get('minute')}`;
  } catch {
    return new Date(ms).toISOString().slice(5, 16).replace('T', ' ');
  }
}

function formatBatchEntryTitle(e: BatchMessageEntry, locale: Locale): string {
  const stateLabel = BOARD_STATE_LABELS[locale === 'en' ? 'en' : 'zh'][e.state];
  return `#${e.seq} ${e.title}（${stateLabel}${e.stage ? `·${e.stage}` : ''}）`;
}

/**
 * 一批决定里逐项的那部分：编号、标题、状态、主群链接、选的选项（键 + 选项原文）、说明原文、附图数。
 * 管家会话里的批次消息和管家群里的回显共用这一份，两边对 owner 写了什么的呈现逐字一致。
 * 说明原文不改写、不截断、不缩进、不 trim：单行多行一样，「说明：」后另起一行原样接上
 *（首尾空白留在原文里，不会挤在冒号后面像格式问题）。
 */
export function formatBatchEntries(
  entries: readonly BatchMessageEntry[],
  locale: Locale,
  images: 'attached' | 'below',
): string {
  const zh = locale !== 'en';
  const blocks = entries.map(e => {
    const lines = [formatBatchEntryTitle(e, locale)];
    // 主群紧跟标题：说明原文可能多行，放在它后面会像说明的一部分。群名 / 标签压成一行，不能借换行伪造下一行。
    if (e.primaryChat) lines.push(`${zh ? '主群：' : 'Main chat: '}${e.primaryChat.text.replace(/\s+/g, ' ').trim()} ${e.primaryChat.url}`);
    if (e.choice) {
      const tag = e.recommended ? (zh ? '（管家推荐）' : ' (recommended)') : '';
      const changed = e.optionsChanged
        ? (zh ? '（提交后你改过问题或选项，这个键现在可能是别的意思，先按提交时的意思和 owner 核对）'
          : ' (you changed the question or options after it was submitted; this key may mean something else now, confirm with the owner)')
        : '';
      lines.push(zh
        ? `选：${e.choice}${e.choiceLabel ? ` ${e.choiceLabel}` : ''}${tag}${changed}`
        : `Choice: ${e.choice}${e.choiceLabel ? ` ${e.choiceLabel}` : ''}${tag}${changed}`);
    } else {
      lines.push(zh ? '选：未选' : 'Choice: none');
    }
    // 来源与覆盖关系紧跟「选」：放在多行说明后面会像说明的一部分。
    if (e.source === 'card') lines.push(zh ? '来源：管家群的拍板卡片' : 'Source: decision card in the steward chat');
    if (e.source === 'local') lines.push(zh ? '来源：本机客户端' : 'Source: a local client on this machine');
    const ids = (list: number[]) => list.map(id => `#${id}`).join(zh ? '、' : ', ');
    if (e.supersedes?.length) {
      lines.push(zh
        ? `覆盖：批次 ${ids(e.supersedes)} 里对这一项的决定作废，以本次为准`
        : `Supersedes: the decision on this item in batch ${ids(e.supersedes)} is void; follow this one`);
    }
    if (e.supersedesPending?.length) {
      lines.push(zh
        ? `覆盖：批次 ${ids(e.supersedesPending)} 里对这一项的决定已送到你这里、还没标执行，以本次为准。先按实际情况给那一条 --handled（做了写做了什么，没做写「已被覆盖，未执行」），再执行本次`
        : `Supersedes: batch ${ids(e.supersedesPending)} already reached you and is not marked handled; this one wins. First --handled that one as it actually went (what you did, or "superseded, not executed"), then execute this one`);
    }
    if (e.supersededBy !== undefined) {
      lines.push(zh
        ? `已被覆盖：这一项后来在批次 #${e.supersededBy} 改了决定，以那次为准，这条不用执行`
        : `Superseded: batch #${e.supersededBy} changed the decision on this item; follow that one and skip this`);
    }
    if (e.text.trim()) {
      lines.push(`${zh ? '说明：' : 'Note:'}\n${e.text}`);
    }
    if (e.fileCount > 0) {
      lines.push(images === 'attached'
        ? (zh ? `附图：${e.fileCount} 张（已随消息附上）` : `Images: ${e.fileCount} (attached)`)
        : (zh ? `附图：${e.fileCount} 张（见下方图片）` : `Images: ${e.fileCount} (see below)`));
    }
    return lines.join('\n');
  });
  return blocks.join('\n\n');
}

/**
 * 送进管家会话的那一条消息。自带「先读 guide」的指引：零注入的管家看不到常驻提示，
 * 靠这条消息本身也能照规则执行。
 */
export function formatBatchMessage(input: BatchMessageInput): string {
  const zh = input.locale !== 'en';
  const when = formatBoardClock(input.createdAt, input.timeZone);
  const head = zh
    ? `【决策看板 · 批次 #${input.batchId}】${input.authorName} ${when} 提交了 ${input.entries.length} 项决定。`
      + '按 `botmux board guide` 里「执行一批决定」一节逐项执行，每项做完运行 `botmux board history <编号> --handled "做了什么、结果"`。'
    : `[Decision board · batch #${input.batchId}] ${input.authorName} submitted ${input.entries.length} decision(s) at ${when}. `
      + 'Follow "Executing a batch" in `botmux board guide`; after each item run `botmux board history <n> --handled "what you did and the result"`.';
  return `${head}\n\n${formatBatchEntries(input.entries, input.locale, 'attached')}`;
}

/**
 * 管家群里的回显：横幅一行 + 逐项内容（与批次消息同一份），不带给管家看的执行指令。
 * 附图另外以图片消息发在后面，所以这里写「见下方图片」。
 */
export function formatBatchEcho(input: { header: string; entries: readonly BatchMessageEntry[]; locale: Locale }): string {
  return `${input.header}\n\n${formatBatchEntries(input.entries, input.locale, 'below')}`;
}

/**
 * 群内卡片版回显。逐项内容仍由 {@link formatBatchEntries} 生成，只在转义后把标题 / 主群改成
 * 可点击文案；因此选择、覆盖关系、说明原文与附图说明不会和纯文本降级分叉。
 */
export function formatBatchEchoCard(input: { header: string; entries: readonly BatchMessageEntry[]; locale: Locale }): string | undefined {
  const zh = input.locale !== 'en';
  const blocks = input.entries.map(e => {
    const raw = formatBatchEntries([e], input.locale, 'below');
    const plainTitle = `#${e.seq} ${e.title}`;
    const header = formatBatchEntryTitle(e, input.locale);
    if (!raw.startsWith(header) || !header.startsWith(plainTitle)) return escapeNoticeMarkdown(raw);
    let rest = raw.slice(header.length);
    // 标题、状态 / 阶段与后续内容分别转义；不用用户文本做 String.replace 的模式或替换串。
    let out = `${noticeItemLink(e.seq, e.title, e.link)}${escapeNoticeMarkdown(raw.slice(plainTitle.length, header.length))}`;
    if (e.primaryChat) {
      const label = zh ? '主群：' : 'Main chat: ';
      const text = e.primaryChat.text.replace(/\s+/g, ' ').trim();
      const rawPrimary = `\n${label}${text} ${e.primaryChat.url}`;
      // 主群恒在完整标题行之后；按这个位置切片，阶段 / 说明里伪造的同形文本不会被替换。
      if (rest.startsWith(rawPrimary)) {
        out += `\n${label}${noticeMarkdownLink(text, e.primaryChat.url)}`;
        rest = rest.slice(rawPrimary.length);
      }
    }
    return out + escapeNoticeMarkdown(rest);
  });
  return compactNoticeCard({
    title: zh ? '决策看板 · 批次' : 'Decision board · batch',
    lines: [`**${escapeNoticeMarkdown(input.header)}**\n\n${blocks.join('\n\n')}`],
  });
}

/**
 * 回显单条文本消息的上限（UTF-8 字节）。飞书文本消息请求体上限 150KB，正文还要经过
 * JSON 转义（换行、引号会变长），取 30KB 留足余量；一批正常长度的决定落在一条消息里。
 */
export const BATCH_ECHO_MAX_BYTES = 30 * 1024;

const utf8 = new TextEncoder();
const byteLength = (text: string): number => utf8.encode(text).length;

/**
 * 把回显切成每条不超过 maxBytes 的几段，拼回去与原文逐字相同（不丢字、不加字）。
 * 优先切在两项之间的空行后，其次换行后，都没有（单行就超长）才按字符硬切，且不切开代理对。
 * 切点离段首太近（不到半段）时不迁就边界，避免切出零碎的小段。
 */
export function splitEchoText(text: string, maxBytes: number = BATCH_ECHO_MAX_BYTES): string[] {
  if (maxBytes < 4) throw new RangeError('maxBytes must be at least 4');
  const chunks: string[] = [];
  let rest = text;
  while (byteLength(rest) > maxBytes) {
    // 二分出不超过上限的最长前缀（按 UTF-16 下标，再退开半个代理对）。
    let lo = 1;
    let hi = rest.length;
    while (lo < hi) {
      const mid = Math.ceil((lo + hi) / 2);
      if (byteLength(rest.slice(0, mid)) <= maxBytes) lo = mid; else hi = mid - 1;
    }
    let cut = lo;
    const code = rest.charCodeAt(cut - 1);
    if (code >= 0xd800 && code <= 0xdbff && cut > 1) cut -= 1;
    const prefix = rest.slice(0, cut);
    const blank = prefix.lastIndexOf('\n\n');
    const line = prefix.lastIndexOf('\n');
    if (blank >= 0 && blank + 2 >= cut / 2) cut = blank + 2;
    else if (line >= 0 && line + 1 >= cut / 2) cut = line + 1;
    chunks.push(rest.slice(0, cut));
    rest = rest.slice(cut);
  }
  if (rest) chunks.push(rest);
  return chunks;
}
