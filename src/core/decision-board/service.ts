/**
 * 决策看板的 daemon 侧服务：管家 bot 的 daemon 是看板唯一的写入方。
 *
 *   - CLI（`botmux board …`，会话鉴权 IPC）→ {@link DecisionBoardService.cli}
 *   - Dashboard（host HMAC IPC）→ list / detail / 草稿 / 附图 / 提交 / 重投
 *   - 提交 = 一个事务里落库；落库后投递成管家群会话的一个回合。批次表就是发件箱：
 *     投递失败留在 failed，页面可重投，daemon 起来后自动补投。
 *
 * 存储懒打开：第一次真的用到看板时才建 `decision-board.sqlite`。
 */
import { randomUUID } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { Locale } from '../../i18n/types.js';
import { boardSummaryHash } from '../../dashboard/web/decision-board-model.js';
import type { Brand } from '../../im/lark/lark-hosts.js';
import { threadPositionCache, type ThreadPositionCache, type ThreadPositionLoader } from '../../im/lark/thread-position-cache.js';
import type { LarkAttachment } from '../../types.js';
import { parseDashboardImageUploads } from '../dashboard-images.js';
import {
  BoardError,
  DecisionBoardStore,
  decisionBoardDbPath,
  type CloseItemOptions,
  type ItemPatch,
  type StagedFileInput,
  type SubmitInput,
} from '../../services/decision-board-store.js';
import { discardStagedExplainer, readStagedExplainer, stageBoardExplainer } from '../../services/decision-board-staging.js';
import { BOARD_EXPLAINERS_PER_ATTACH, normalizeBoardFileName } from './files.js';
import {
  formatHintNotice,
  formatHintNoticeCard,
  formatHintPrompt,
  formatHintTurnId,
  parseCloseWhenSpec,
  parseDependsOnSpec,
  parseHintTurnId,
  parseNextCheckSpec,
  type HintNoticeEntry,
  type PrMergeState,
} from './hints.js';
import { formatChatLookupFailures, lookupProvesChatNotFound, type ChatLookupResult } from './chat-lookup.js';
import { ChatTaskReader, type ChatTaskReaderDeps } from './chat-task-reader.js';
import {
  OWNER_BOARD_DECIDABLE_STATES,
  OWNER_BOARD_EVENT_LIMIT,
  OWNER_BOARD_REQUEST_ID_RE,
  ownerBoardAskKey,
  ownerBoardView,
  type OwnerBoardDecideInput,
  type OwnerBoardDecideResult,
  type OwnerBoardItem,
  type OwnerBoardItemDetail,
  type OwnerBoardSteward,
} from './owner-api.js';
import {
  formatTaskNotice,
  formatTaskNoticeCard,
  formatTaskPrompt,
  chatTaskScopeKey,
  itemChatScopes,
  itemTaskHint,
  stewardUpdatedAt,
  taskHintForChat,
  type ChatTaskScope,
  type ChatTaskState,
  type TaskHint,
  type TaskNoticeEntry,
} from './chat-task.js';
import {
  DECISION_CARD_ACTION_CLOSE,
  DECISION_CARD_ACTION_NOTE,
  DECISION_CARD_ACTION_PICK,
  DecisionCards,
  TaskBoardCard,
  TASK_BOARD_ACTION_DONE,
  MAX_TASK_BOARD_GROUP_DONE_SEQS,
  cardNoteText,
  decisionAskKey,
} from './card.js';
import { draftAskKey } from './ask-key.js';
import { parseParentSpec } from './overview.js';
import { parseBoardThreadRef } from './origin-thread.js';
import {
  BOARD_STATE_LABELS,
  CHAT_REF_PATTERN,
  boardItemPath,
  cleanChatName,
  composeStewardGuide,
  effectivePrimaryChat,
  formatBatchEcho,
  formatBatchEchoCard,
  formatBatchMessage,
  splitEchoText,
  formatBoardTurnId,
  isBoardState,
  isBoardView,
  itemMissingChat,
  linkText,
  linkUrl,
  parseBoardTurnId,
  parseItemRef,
  parseLinkSpec,
  parseOptionSpec,
  parseUnlinkSpec,
  sidebarAppLink,
  stewardGuidePreset,
  stewardCloseHintsOn,
  stewardBoardSyncHookOn,
  stewardReady,
  stewardTaskHintsOn,
  stewardTaskBoardCardOn,
  type BoardBatch,
  type BoardFile,
  type BoardHint,
  type BoardItem,
  type BoardLink,
  type BoardOption,
  type BoardState,
  type BoardStep,
  type BoardStepUpdate,
  type BoardUnlink,
  type BoardView,
  type StewardConfig,
  normalizeBoardSteps,
  parseBoardStepSpec,
  parseBoardStepUpdateSpec,
  summarizeBoardSteps,
} from './model.js';
import { resolveBoardCardConfig } from './task-board-config.js';
import { boardDraftContentFingerprint } from './fingerprint.js';
import {
  TASK_BOARD_ACTION_INTERACT,
  TASK_BOARD_CHOICE_FIELD,
  TASK_BOARD_CLOSE_REASON_FIELD,
  TASK_BOARD_CLOSE_REASON_MAX_CHARS,
  TASK_BOARD_TEXT_FIELD,
  TASK_BOARD_TEXT_MAX_CHARS,
  taskBoardDraftFingerprint,
  taskBoardFormString,
} from './interactive-card.js';

export interface DecisionBoardServiceDeps {
  dataDir: string;
  larkAppId(): string;
  steward(): StewardConfig | undefined;
  locale(): Locale;
  brand(): Brand;
  /** Dashboard 对外 origin（不含尾斜杠）；拿不到时链接不渲染。 */
  dashboardOrigin(): string | undefined;
  ownerOpenId(): string | undefined;
  ownerName(): Promise<string | undefined>;
  /** 每次生成 guide 都重新发现；缺省按无用户桥处理，保持旧调用方输出不变。 */
  ownerSendMcpPluginIds?(): readonly string[];
  /** 平台 send_as_user 的只读缓存与按需刷新；CLI/HTTP guide 会等一次确定的能力判决。 */
  ownerSendPlatform?: {
    cached(): boolean;
    refresh(): Promise<boolean>;
  };
  timeZone(): string | undefined;
  /** 批次附图拷到这里再随回合送出（沙箱会话能读的 attachments/<app>/ 下）。 */
  batchAttachmentsDir(batchId: number): string;
  banner(input: { batchId: number; count: number; locale: Locale }): string;
  deliver(input: {
    turnId: string;
    prompt: string;
    /** 管家群里的回显：逐项内容的文本（已按单条上限拆好）与附图，按顺序发。 */
    announcement: { texts: string[]; images: LarkAttachment[]; /** 首条文本的紧凑卡片版；失败时回退 texts[0]。 */ card?: string };
    attachments: LarkAttachment[];
    ownerOpenId?: string;
    ownerName?: string;
    chatId: string;
    sessionTitle: string;
  }): Promise<{ sessionId: string }>;
  log(level: 'info' | 'warn', message: string): void;
  /**
   * 核实一个群：先用管家 bot 的凭据查，查不到再依次试本机其他 bot（见 chat-lookup.ts）。
   * 只在写 chat 关联时调用；凭据只留在 daemon 进程内。`deadline` 是这条命令共用的截止时间。
   */
  lookupChat(chatId: string, opts: { deadline: number }): Promise<ChatLookupResult>;
  threadPositions?: { cache?: ThreadPositionCache; load: ThreadPositionLoader };
  /**
   * 管家群里的拍板卡片（见 card.ts）。不接线时不发卡，其余行为不变。
   */
  cards?: {
    /** uuid：飞书发送去重键（补发同一张卡时不变，上次其实已发出时不会出第二张）。 */
    sendCard(chatId: string, cardJson: string, uuid: string): Promise<string>;
    updateCard(messageId: string, cardJson: string): Promise<void>;
    isCardGone(error: unknown): boolean;
  };
  /**
   * 后台巡检查 PR 合没合（`owner/repo#12`）。查不到（网络、频控、没权限、不是 GitHub 上的仓库）返回
   * undefined，巡检这轮不据此下结论。缓存与限流由实现负责（见 github-pr-state.ts）。
   */
  prState?(ref: string): Promise<PrMergeState | undefined>;
  /**
   * 读关联群里的会话（本机所有 bot），算群状态与子任务提醒。不接线时看板不带群状态、不提醒。
   */
  chatTasks?: ChatTaskReaderDeps;
}

/** 卡片按钮回调交给 {@link DecisionBoardService.cardClick} 的内容（身份取自飞书事件，不取 value）。 */
export interface BoardCardClick {
  operatorOpenId?: string;
  operatorUnionId?: string;
  value: Record<string, unknown>;
  formValue?: unknown;
  messageId?: string;
}

/** 卡片回调的结果：toast 和 / 或换上的卡片；deliver 在回调应答之后执行（投递可能要几秒）。 */
export interface BoardCardClickResult {
  toast?: { type: 'success' | 'info' | 'warning' | 'error'; content: string };
  card?: Record<string, unknown>;
  /** 本次回调换卡的持久 token；只交给 card-action 做延迟 PATCH 确认，不进入飞书 ACK。 */
  renderToken?: string;
  deliver?: () => Promise<void>;
}

const TASK_BOARD_NAVIGATION_KINDS = new Set(['view', 'page', 'sort', 'refresh', 'search_toggle', 'search', 'search_clear', 'detail', 'back', 'history_toggle', 'close_toggle']);

const CARD_TOASTS = {
  zh: {
    unavailable: '这张卡片已失效，去看板上处理',
    disabled: '这个管家没开「飞书卡片拍板」，去看板上处理',
    noPermission: '只有看板 owner 能在卡片上拍板',
    gone: '这一项已经不在看板上了',
    notDeciding: '这一项已经不在待拍板了，卡片已刷新',
    stale: '选项刚改过，卡片已刷新，请按最新选项再点',
    noteRequired: '先在说明框里写点什么',
    replaced: '这张卡片已过期，请使用最新卡片，或去看板上处理',
    duplicate: '这个决定已经交给管家了',
    accepted: (label: string) => `已选 ${label}，正在交给管家`,
    acceptedNote: '已提交说明，正在交给管家',
  },
  en: {
    unavailable: 'This card has expired; use the board instead',
    disabled: 'Decision cards are off for this steward; use the board instead',
    noPermission: 'Only the board owner can decide on this card',
    gone: 'This item is no longer on the board',
    notDeciding: 'This item no longer awaits a decision; card refreshed',
    stale: 'The options just changed; card refreshed, please pick again',
    noteRequired: 'Write something in the note box first',
    replaced: 'This card is outdated; use the latest card for this item, or the board',
    duplicate: 'This decision was already sent to the steward',
    accepted: (label: string) => `Picked ${label}; sending to the steward`,
    acceptedNote: 'Note submitted; sending to the steward',
  },
} as const;

/** CLI 发来的请求体：选项和关联都传原始 spec 字符串，由这里统一解析。 */
export interface BoardCliRequest {
  action?: unknown;
  ref?: unknown;
  view?: unknown;
  title?: unknown;
  fields?: unknown;
  options?: unknown;
  links?: unknown;
  unlinks?: unknown;
  clearAsk?: unknown;
  text?: unknown;
  handled?: unknown;
  files?: unknown;
  /** attach：先经上传接口写进暂存区的说明页 / 视频（id 列表）。 */
  staged?: unknown;
  note?: unknown;
  /** `--primary-chat oc_…` */
  primaryChat?: unknown;
  /** `--no-chat "<原因>"` */
  noChat?: unknown;
  /** `--allow-unverified-chat`：查不到的群也写，标「未核实」。 */
  allowUnverifiedChat?: unknown;
  /** `--close-when "pr:owner/repo#12 merged" | "item:66 done" | manual | auto` */
  closeWhen?: unknown;
  /** `--depends-on 66,70 | none` */
  dependsOn?: unknown;
  /** `--next-check +2d | 2026-11-10T09:30+08:00 | none` */
  nextCheck?: unknown;
  /** `--dismiss-hint`：收起当前提示。 */
  dismissHint?: unknown;
  /** `--parent 12 | none`：挂到另一项下面当子任务 / 取消。 */
  parent?: unknown;
  /** `--waiting-on "<在等谁>" | none` */
  waitingOn?: unknown;
  /** `--step` 原始 spec 数组。 */
  steps?: unknown;
  /** `--steps-json` 原始 JSON 文本。 */
  stepsJson?: unknown;
  /** `--step-status` 原始 spec 数组，仅 set。 */
  stepUpdates?: unknown;
  /** `--clear-steps`，仅 set。 */
  clearSteps?: unknown;
}

/** 建项缺群时的报错：写清楚群 / 话题与无群原因三种写法（管家照着改命令即可）。 */
export const ADD_CHAT_REQUIRED_MESSAGE = 'board add 要关联这件事所在的飞书群或话题：群级任务用 --link chat=oc_…，话题任务用 --link thread=oc_…/omt_…'
  + '（chat 可带标签 --link "chat=oc_…|评审群"，不带标签就用查到的群名）。'
  + '挂多个群时第一个 chat 是主群，或用 --primary-chat oc_… 指定。'
  + '确实没有群（只有 issue、还没开工、管家自己处理）：--no-chat "<原因>"，看板上显示「无群：<原因>」。';

/**
 * 一次请求里同时核实几个群。每个群的查群本身是「管家 1 + 其他 bot 每批 6」的并发，再按群数放大会
 * 对同一个 app 突发几十个请求、自己撞上飞书频控；限成 2，对任一 app 的瞬时并发不超过 2。常见的一项
 * 一到三个群，多等的时间可以忽略。
 */
const CHAT_VERIFY_CONCURRENCY = 2;

/**
 * 一条命令核实群的总时长，几个群共用这一份（不是每个群各 20 秒）：CLI 在等结果，挂再多群也不能等上几分钟。
 * 预算用完时还没轮到的群按超时处理（已核实的群保持原状，新群要 --allow-unverified-chat）。
 */
const CHAT_VERIFY_BUDGET_MS = 20_000;

const PATCH_TEXT_FIELDS = ['key', 'stage', 'kind', 'repo', 'summary', 'progress', 'question', 'recommend', 'recommendReason', 'note', 'title'] as const;

/**
 * 一轮巡检里最多问这么多个 PR（多数命中查询模块的缓存，不发请求）。超出时按轮转着查：每轮从上一轮停下的
 * 位置接着往后，几轮就覆盖全部；没轮到的 PR 用上次查到的状态。
 */
const HINT_PR_LOOKUPS_PER_ROUND = 40;

/**
 * 同一条提示的通知最多自动投这么多次（投递抛错时重试）。deliver() 可能已经在群里发出横幅才失败，
 * 无上限重试会每 5 分钟往管家群刷一条；超过就不再自动发，提示仍留在看板上。
 */
const HINT_NOTICE_MAX_ATTEMPTS = 3;

/**
 * 子任务提醒的防抖：收到第一个事件后等这么久再统一核对，期间的事件合成一条。一轮刚结束时常常紧跟着
 * 群里的新消息又开一轮，等一下也能让「又开始跑了」的群不提醒。
 */
export const TASK_ALERT_DEBOUNCE_MS = 2 * 60_000;

type NoticeChannel = 'hint' | 'task';

/** Dashboard 上一项的子任务视图：各关联群的状态、是否有管家还没处理的新结果、提示。 */
export interface ItemTaskView {
  taskChats?: ChatTaskState[];
  taskFresh?: boolean;
  taskHint?: TaskHint;
}

export class DecisionBoardService {
  private storeRef?: DecisionBoardStore;
  private readonly delivering = new Map<number, Promise<BoardBatch>>();
  readonly cards?: DecisionCards;
  readonly taskBoardCard?: TaskBoardCard;
  /** 批次按编号顺序逐个投递：较早的一批先进管家会话，覆盖标记在投递那一刻读，先后才对得上。 */
  private deliveryChain: Promise<unknown> = Promise.resolve();
  private sweeping = false;
  /** 正在投的提示通知（与 sweeping 分开：投递卡住时巡检照常给看板标提示，只是这期间不再发新通知）。 */
  private noticeInFlight = false;
  /** 已送进 worker、还没确认的提示回合 → 这一轮通知的 key。送达失败回执到了按它撤销「已通知」。 */
  private readonly hintRounds = new Map<string, { channel: NoticeChannel; keys: Array<{ seq: number; key: string }>; chats: string[] }>();
  /** `<seq>:<key>` → 已经自动投过几次（只在内存里：重启后从头算，最多再多发几次）。 */
  private readonly hintAttempts = new Map<string, number>();
  /** 上次查到的 PR 状态：这一轮没轮到、或这轮查不到的 PR 用它。 */
  private readonly prKnown = new Map<string, PrMergeState>();
  private prCursor = 0;
  private readonly chatTaskReader?: ChatTaskReader;
  /** 等防抖结束后核对的群。 */
  private readonly taskPending = new Set<string>();
  private taskTimer?: ReturnType<typeof setTimeout>;
  private taskFlushing = false;

  constructor(private readonly deps: DecisionBoardServiceDeps) {
    if (deps.chatTasks) this.chatTaskReader = new ChatTaskReader(deps.chatTasks);
    const sink = deps.cards;
    if (sink) {
      this.cards = new DecisionCards({
        store: () => this.store(),
        appId: () => this.appId,
        locale: () => this.deps.locale(),
        steward: () => this.deps.steward(),
        links: seq => this.itemLinks(seq),
        hasOwner: () => !!this.deps.ownerOpenId(),
        sendCard: (chatId, card, uuid) => sink.sendCard(chatId, card, uuid),
        updateCard: (messageId, card) => sink.updateCard(messageId, card),
        isCardGone: error => sink.isCardGone(error),
        log: (level, message) => this.deps.log(level, message),
      });
      this.taskBoardCard = new TaskBoardCard({
        store: () => this.store(), appId: () => this.appId, locale: () => this.deps.locale(),
        steward: () => this.deps.steward(), links: seq => this.itemLinks(seq),
        timeZone: () => this.deps.timeZone(),
        summaryUrl: () => {
          const origin = this.deps.dashboardOrigin();
          return origin ? `${origin}/${boardSummaryHash({ appId: this.appId, view: 'all' })}` : undefined;
        },
        brand: () => this.deps.brand(), hasOwner: () => !!this.deps.ownerOpenId(),
        renderLinks: (links, primaryChat) => this.renderLinks(links, primaryChat),
        fileUrl: id => {
          const origin = this.deps.dashboardOrigin();
          return origin ? `${origin}/api/decision-board/${encodeURIComponent(this.appId)}/files/${encodeURIComponent(id)}` : undefined;
        },
        threadPosition: threadId => this.positions.get(this.appId, threadId),
        ...(deps.threadPositions ? { refreshThreadPositions: (ids: readonly string[]) => this.positions.refresh(this.appId, ids, deps.threadPositions!.load) } : {}),
        sendCard: (chatId, card, uuid) => sink.sendCard(chatId, card, uuid),
        updateCard: (messageId, card) => sink.updateCard(messageId, card),
        isCardGone: error => sink.isCardGone(error), log: (level, message) => this.deps.log(level, message),
      });
    }
  }

  /** 卡片同步不挡看板写入：失败只记日志（DecisionCards 内部已兜住）。 */
  private syncCard(seq: number, create = false): void {
    this.syncChangedCards([seq], create);
  }

  private syncChangedCards(seqs: readonly number[], create = false): void {
    for (const seq of seqs) {
      this.markThreadPositionsDirty(seq);
      if (!this.cards) continue;
      try {
        void Promise.resolve(this.cards.sync(seq, { create })).catch(error => {
          this.deps.log('warn', `[decision-board] card sync for #${seq} failed: ${error instanceof Error ? error.message : String(error)}`);
        });
      } catch (error) {
        this.deps.log('warn', `[decision-board] card sync for #${seq} failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    // 一个事务只需要重算一次整张任务看板。
    if (this.taskBoardCard) {
      try {
        void Promise.resolve(this.taskBoardCard.refresh()).catch(error => {
          this.deps.log('warn', `[decision-board] task board card refresh failed: ${error instanceof Error ? error.message : String(error)}`);
        });
      } catch (error) {
        this.deps.log('warn', `[decision-board] task board card refresh failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }

  private get positions(): ThreadPositionCache { return this.deps.threadPositions?.cache ?? threadPositionCache; }

  private markThreadPositionsDirty(seq: number): void {
    if (!this.deps.threadPositions || !stewardTaskBoardCardOn(this.deps.steward())
      || resolveBoardCardConfig(this.deps.steward()?.boardCard).threadJumpMode !== 'latest') return;
    try {
      for (const link of this.store().links(this.appId, seq)) {
        if (link.kind === 'thread') this.positions.markDirty(this.appId, link.ref.split('/')[1]);
      }
    } catch (error) {
      this.deps.log('warn', `[decision-board] topic cache observation failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /** 等卡片同步跑完（测试用）。 */
  async cardsIdle(): Promise<void> {
    await this.cards?.idle();
    await this.taskBoardCard?.idle();
  }

  /** daemon 起来后对一遍卡片：补发上次没发出去的、刷新内容过期的（含批次在重启前后变了状态）。 */
  async reconcileCards(): Promise<void> {
    if (this.cards && this.isSteward()) await this.cards.reconcile();
    if (this.taskBoardCard && (this.isSteward() || this.storeRef || existsSync(decisionBoardDbPath(this.deps.dataDir)))) {
      await this.taskBoardCard.reconcile();
    }
  }

  private get appId(): string { return this.deps.larkAppId(); }

  store(): DecisionBoardStore {
    if (!this.storeRef) {
      try {
        this.storeRef = DecisionBoardStore.open(this.deps.dataDir);
      } catch (error) {
        throw new BoardError('storage_unavailable', `看板存储打不开：${error instanceof Error ? error.message : String(error)}`);
      }
    }
    return this.storeRef;
  }

  close(): void {
    if (this.taskTimer) clearTimeout(this.taskTimer);
    this.taskTimer = undefined;
    this.taskPending.clear();
    this.cards?.stop();
    this.taskBoardCard?.stop();
    this.storeRef?.close();
    this.storeRef = undefined;
  }

  isSteward(): boolean {
    return this.deps.steward()?.enabled === true;
  }

  requireSteward(): void {
    if (!this.isSteward()) throw new BoardError('not_steward', '本 Bot 未开启管家（Dashboard → Bot 配置 → 管家）');
  }

  itemLinks(seq: number): { url?: string; appLink?: string } {
    const origin = this.deps.dashboardOrigin();
    if (!origin) return {};
    const url = `${origin}${boardItemPath(this.appId, seq)}`;
    return { url, appLink: sidebarAppLink(url, this.deps.brand()) };
  }

  /** 关联 → 带展示文字和链接；chat 关联里的主群标 `primary: true`（主群按 effectivePrimaryChat 推导）。 */
  renderLinks(links: BoardLink[], primaryChat?: string): Array<BoardLink & { url?: string; text: string; primary?: true }> {
    const ctx = {
      brand: this.deps.brand(), dashboardBase: this.deps.dashboardOrigin(),
      threadJumpMode: resolveBoardCardConfig(this.deps.steward()?.boardCard).threadJumpMode,
      threadPosition: (threadId: string) => this.positions.get(this.appId, threadId),
    };
    const locale = this.deps.locale();
    const primary = effectivePrimaryChat(links, primaryChat);
    return links.map(l => {
      const url = linkUrl(l, ctx);
      return { ...l, text: linkText(l, locale), ...(url ? { url } : {}), ...(l === primary ? { primary: true as const } : {}) };
    });
  }

  /**
   * 原始的无群原因只在没有群时有意义：已经有群时不把库里残留的值带出去（CLI 和 Dashboard 同一口径）。
   */
  private withoutStaleReason<T extends Pick<BoardItem, 'noChatReason'>>(item: T, links: readonly BoardLink[]): T {
    if (!item.noChatReason || !links.some(l => l.kind === 'chat' || l.kind === 'thread')) return item;
    const { noChatReason: _stale, ...rest } = item;
    return rest as T;
  }

  /** 一项的群状态：实际主群（展示文字 + 链接）、群的个数、无群原因、是否缺群。list / show / 批次共用。 */
  chatState(item: Pick<BoardItem, 'primaryChat' | 'noChatReason'>, links: BoardLink[]) {
    const primary = effectivePrimaryChat(links, item.primaryChat);
    const rendered = primary ? this.renderLinks([primary], primary.ref)[0] : undefined;
    return {
      // 叫 mainChat 而不是 primaryChat：事项本身的 primaryChat 是存下来的指定（可能为空或已失效），
      // 这里是按规则推导出的实际主群，两者并存时不互相覆盖。
      ...(rendered ? { mainChat: { ref: rendered.ref, text: rendered.text, ...(rendered.url ? { url: rendered.url } : {}),
        ...(rendered.chatCheck ? { chatCheck: rendered.chatCheck } : {}) } } : {}),
      chatCount: links.filter(l => l.kind === 'chat').length,
      ...(item.noChatReason && !primary ? { noChatReason: item.noChatReason } : {}),
      missingChat: itemMissingChat(item, links),
    };
  }

  private renderGuide(platformSupported: boolean): { effective: string; preset: string } {
    const locale = this.deps.locale();
    const steward = this.deps.steward();
    const options = {
      ownerSendMcpPluginIds: this.deps.ownerSendMcpPluginIds?.() ?? [],
      ownerSendPlatformSupported: platformSupported,
    };
    return {
      effective: composeStewardGuide(steward, locale, this.deps.ownerOpenId(), options),
      preset: stewardGuidePreset(locale, steward, options),
    };
  }

  guide(): { effective: string; preset: string } {
    return this.renderGuide(this.deps.ownerSendPlatform?.cached() === true);
  }

  /** The CLI and HTTP guide prefer a fresh platform capability verdict, even when a user bridge is enabled. Existing
   * synchronous settings previews keep using the cached value. */
  async freshGuide(): Promise<{ effective: string; preset: string }> {
    let supported = this.deps.ownerSendPlatform?.cached() === true;
    // Native send-as-owner and user-bridge lanes can coexist. Refresh even with
    // a bridge so the guide can prefer the native lane and keep the bridge as fallback.
    if (this.deps.ownerSendPlatform) {
      try { supported = await this.deps.ownerSendPlatform.refresh(); }
      catch { supported = false; }
    }
    return this.renderGuide(supported);
  }

  // ─── CLI ─────────────────────────────────────────────────────────────────

  private parsePatch(req: BoardCliRequest): ItemPatch {
    const patch: ItemPatch = {};
    const fields = (req.fields && typeof req.fields === 'object' && !Array.isArray(req.fields) ? req.fields : {}) as Record<string, unknown>;
    for (const name of PATCH_TEXT_FIELDS) {
      const v = fields[name];
      if (v === undefined) continue;
      if (typeof v !== 'string') throw new BoardError('invalid_field', `${name} 必须是字符串`);
      (patch as Record<string, unknown>)[name] = v;
    }
    if (fields.state !== undefined) {
      if (!isBoardState(fields.state)) throw new BoardError('invalid_state', `状态只能是 decide / accept / active / waiting / done / closed`);
      patch.state = fields.state;
    }
    if (req.options !== undefined) {
      if (!Array.isArray(req.options)) throw new BoardError('invalid_options');
      const options: BoardOption[] = [];
      for (const spec of req.options) {
        if (typeof spec !== 'string') throw new BoardError('invalid_options');
        const parsed = parseOptionSpec(spec);
        if ('error' in parsed) throw new BoardError('invalid_option', parsed.error);
        options.push(parsed);
      }
      if (options.length) patch.options = options;
    }
    if (req.links !== undefined) {
      if (!Array.isArray(req.links)) throw new BoardError('invalid_links');
      const links: BoardLink[] = [];
      for (const spec of req.links) {
        if (typeof spec !== 'string') throw new BoardError('invalid_links');
        const parsed = parseLinkSpec(spec);
        if ('error' in parsed) throw new BoardError('invalid_link', parsed.error);
        links.push(parsed);
      }
      if (links.length) patch.links = links;
    }
    if (req.unlinks !== undefined) {
      if (!Array.isArray(req.unlinks)) throw new BoardError('invalid_links');
      const unlinks: BoardUnlink[] = [];
      for (const spec of req.unlinks) {
        if (typeof spec !== 'string') throw new BoardError('invalid_links');
        const parsed = parseUnlinkSpec(spec);
        if ('error' in parsed) throw new BoardError('invalid_link', parsed.error);
        unlinks.push(parsed);
      }
      if (unlinks.length) patch.unlinks = unlinks;
    }
    if (req.primaryChat !== undefined) {
      if (typeof req.primaryChat !== 'string' || !CHAT_REF_PATTERN.test(req.primaryChat.trim())) {
        throw new BoardError('invalid_primary_chat', '--primary-chat 要写 oc_ 开头的群 ID');
      }
      patch.primaryChat = req.primaryChat.trim();
    }
    if (req.noChat !== undefined) {
      if (typeof req.noChat !== 'string' || !req.noChat.trim()) throw new BoardError('no_chat_reason_required', '--no-chat 要写明为什么没有群');
      patch.noChatReason = req.noChat.trim();
      // 不联网就能判的冲突在查群之前拒，免得先等一轮查群、再报一个误导人的「查不到群」。
      if (patch.links?.some(l => l.kind === 'chat' || l.kind === 'thread')) {
        throw new BoardError('no_chat_conflict', '同时给了群/话题（--link chat= 或 --link thread=）和无群原因（--no-chat），只能二选一');
      }
    }
    if (req.closeWhen !== undefined) {
      if (typeof req.closeWhen !== 'string') throw new BoardError('invalid_close_when', '--close-when 必须是字符串');
      const parsed = parseCloseWhenSpec(req.closeWhen);
      if (typeof parsed === 'object' && 'error' in parsed) throw new BoardError('invalid_close_when', parsed.error);
      patch.closeWhen = parsed === 'auto' ? null : parsed;
    }
    if (req.dependsOn !== undefined) {
      if (typeof req.dependsOn !== 'string') throw new BoardError('invalid_depends_on', '--depends-on 必须是字符串');
      const parsed = parseDependsOnSpec(req.dependsOn);
      if (!Array.isArray(parsed)) throw new BoardError('invalid_depends_on', parsed.error);
      patch.dependsOn = parsed;
    }
    if (req.nextCheck !== undefined) {
      if (typeof req.nextCheck !== 'string') throw new BoardError('invalid_next_check', '--next-check 必须是字符串');
      const parsed = parseNextCheckSpec(req.nextCheck, Date.now());
      if (parsed !== null && typeof parsed === 'object') throw new BoardError('invalid_next_check', parsed.error);
      patch.nextCheckAt = parsed;
    }
    if (req.dismissHint === true) patch.dismissHint = true;
    if (req.parent !== undefined) {
      if (typeof req.parent !== 'string') throw new BoardError('invalid_parent', '--parent 必须是字符串');
      const parsed = parseParentSpec(req.parent);
      if (parsed !== null && typeof parsed === 'object') throw new BoardError('invalid_parent', parsed.error);
      patch.parentSeq = parsed;
    }
    if (req.waitingOn !== undefined) {
      if (typeof req.waitingOn !== 'string') throw new BoardError('invalid_waiting_on', '--waiting-on 必须是字符串');
      const value = req.waitingOn.trim();
      patch.waitingOn = !value || value.toLowerCase() === 'none' ? null : value;
    }
    if (req.steps !== undefined && req.stepsJson !== undefined) {
      throw new BoardError('invalid_steps', '--step 与 --steps-json 只能二选一');
    }
    if (req.steps !== undefined) {
      if (!Array.isArray(req.steps)) throw new BoardError('invalid_steps', '--step 必须是字符串数组');
      const steps: BoardStep[] = [];
      for (const spec of req.steps) {
        if (typeof spec !== 'string') throw new BoardError('invalid_steps', '--step 必须是字符串');
        const parsed = parseBoardStepSpec(spec);
        if (!parsed.ok) throw new BoardError('invalid_steps', parsed.error);
        steps.push(parsed.value);
      }
      const normalized = normalizeBoardSteps(steps);
      if (!normalized.ok) throw new BoardError('invalid_steps', normalized.error);
      patch.steps = normalized.value;
    }
    if (req.stepsJson !== undefined) {
      if (typeof req.stepsJson !== 'string') throw new BoardError('invalid_steps', '--steps-json 必须是 JSON 数组文本');
      let raw: unknown;
      try { raw = JSON.parse(req.stepsJson); } catch { throw new BoardError('invalid_steps', '--steps-json 不是合法 JSON'); }
      if (!Array.isArray(raw)) throw new BoardError('invalid_steps', '--steps-json 必须是 JSON 数组');
      const normalized = normalizeBoardSteps(raw);
      if (!normalized.ok) throw new BoardError('invalid_steps', normalized.error);
      patch.steps = normalized.value;
    }
    if (req.stepUpdates !== undefined) {
      if (!Array.isArray(req.stepUpdates)) throw new BoardError('invalid_step_update', '--step-status 必须是字符串数组');
      const updates: BoardStepUpdate[] = [];
      for (const spec of req.stepUpdates) {
        if (typeof spec !== 'string') throw new BoardError('invalid_step_update', '--step-status 必须是字符串');
        const parsed = parseBoardStepUpdateSpec(spec);
        if (!parsed.ok) throw new BoardError('invalid_step_update', parsed.error);
        updates.push(parsed.value);
      }
      patch.stepUpdates = updates;
    }
    if (req.clearSteps === true) patch.steps = null;
    if (req.clearAsk === true) {
      patch.question = null;
      patch.options = [];
      patch.recommend = null;
      patch.recommendReason = null;
    }
    if (patch.recommend && patch.options && !patch.options.some(o => o.key === patch.recommend!.toUpperCase())) {
      throw new BoardError('unknown_recommend', `推荐项 ${patch.recommend} 不在选项里`);
    }
    if (patch.recommend) patch.recommend = patch.recommend.toUpperCase();
    return patch;
  }

  /**
   * 主群必须是这一项写完之后的群之一。查群前按「已有的群 − 本次删的 + 本次加的」先判一次，
   * 指错了不必先等查群；最终仍以 store 在事务里按写完的关联核对为准。
   */
  private precheckPrimaryChat(patch: ItemPatch, existing: readonly BoardLink[]): void {
    if (patch.primaryChat === undefined) return;
    const refs = new Set(existing.filter(l => l.kind === 'chat').map(l => l.ref));
    for (const u of patch.unlinks ?? []) {
      if (u.kind !== 'chat') continue;
      refs.delete(u.raw);
      if (u.ref) refs.delete(u.ref);
    }
    for (const l of patch.links ?? []) if (l.kind === 'chat') refs.add(l.ref);
    if (!refs.has(patch.primaryChat)) {
      throw new BoardError('primary_chat_not_linked', `主群 ${patch.primaryChat} 不在这一项的群关联里，先 --link chat=${patch.primaryChat}`);
    }
  }

  /**
   * 写 chat / thread 关联前逐个核实（thread 查其 chat 部分，不伪造 chatCheck）：chat 查到了记 verified 和群名；
   * 查不到时整次写入拒绝，除非显式 --allow-unverified-chat（chat 记 unverified，thread 保持原关联形状）。同一个群在一次请求里只查一次，几个群
   * 之间限并发（{@link CHAT_VERIFY_CONCURRENCY}），共用一份总时长（{@link CHAT_VERIFY_BUDGET_MS}）。
   *
   * 已核实过的群，只有拿到「群确实不存在」的证据（{@link lookupProvesChatNotFound}）才按查不到处理
   *（带 --allow-unverified-chat 降成 unverified，不带就拒绝）。其余情况——bot 不在群（232011 / 230002）、
   * 频控等暂态码、超时、网络错误，单独或混合——都只是「这次没核实成」，保持原状、照常放行这次写入：
   * 不降级就不需要「允许未核实」的授权，同一条命令里的其他字段更新也不会被连带丢掉。
   * 没核实过的新群行为不变：查不到就要 --allow-unverified-chat。
   */
  private async verifyChatLinks(patch: ItemPatch, allowUnverified: boolean, existing: readonly BoardLink[]): Promise<void> {
    const chats = patch.links?.filter(l => l.kind === 'chat' || l.kind === 'thread') ?? [];
    if (!chats.length) return;
    const chatIdOf = (link: BoardLink): string => link.kind === 'thread' ? link.ref.split('/')[0]! : link.ref;
    const refs = [...new Set(chats.map(chatIdOf))];
    const results = new Map<string, ChatLookupResult>();
    const queue = [...refs];
    const deadline = Date.now() + CHAT_VERIFY_BUDGET_MS;
    await Promise.all(Array.from({ length: Math.min(CHAT_VERIFY_CONCURRENCY, refs.length) }, async () => {
      for (let ref = queue.shift(); ref !== undefined; ref = queue.shift()) {
        let result: ChatLookupResult;
        try {
          result = await this.deps.lookupChat(ref, { deadline });
        } catch (error) {
          result = { ok: false, chatId: ref, timedOut: false,
            failures: [{ appId: this.appId, reason: error instanceof Error ? error.message.split('\n')[0]!.slice(0, 200) : String(error) }] };
        }
        results.set(ref, result);
      }
    }));
    const failed = new Set<Extract<ChatLookupResult, { ok: false }>>();
    patch.links = patch.links!.map(link => {
      if (link.kind !== 'chat' && link.kind !== 'thread') return link;
      const result = results.get(chatIdOf(link))!;
      if (result.ok) {
        if (link.kind === 'thread') return link;
        const name = result.name ? cleanChatName(result.name) : '';
        return { ...link, ...(name ? { chatName: name } : {}), chatCheck: 'verified' as const };
      }
      const wasVerified = link.kind === 'chat'
        && existing.some(l => l.kind === 'chat' && l.ref === link.ref && l.chatCheck === 'verified');
      if (wasVerified && !lookupProvesChatNotFound(result)) return link;
      if (allowUnverified) return link.kind === 'chat' ? { ...link, chatCheck: 'unverified' as const } : link;
      failed.add(result);
      return link;
    });
    if (failed.size) throw new BoardError('chat_unverified', formatChatLookupFailures([...failed], this.appId));
  }

  private resolveRef(raw: unknown): number {
    const ref = parseItemRef(raw);
    if (!ref) throw new BoardError('invalid_ref', '要给出事项编号（如 12 或 #12）或 key');
    const seq = this.store().resolveSeq(this.appId, ref);
    if (seq === undefined) throw new BoardError('item_not_found', `没有找到 ${String(raw)}`);
    return seq;
  }

  /**
   * 提示只在开着「自动发现可以关的项」时给出：关掉后巡检不再刷新，库里留下的提示会过时，不往外带。
   */
  private withVisibleHint<T extends Pick<BoardItem, 'hint'>>(item: T): T {
    if (!item.hint || stewardCloseHintsOn(this.deps.steward())) return item;
    const { hint: _hidden, ...rest } = item;
    return rest as T;
  }

  private itemOut(seq: number) {
    const item = this.withVisibleHint(this.store().getItem(this.appId, seq)!);
    const rest = this.withoutStaleReason(item, this.store().links(this.appId, seq));
    return { ...rest, stateLabel: BOARD_STATE_LABELS[this.deps.locale()][item.state], ...this.itemLinks(seq),
      ...this.chatState(item, this.store().links(this.appId, seq)) };
  }

  async cli(req: BoardCliRequest, ctx: { sessionId: string }): Promise<Record<string, unknown>> {
    const action = typeof req.action === 'string' ? req.action : '';
    if (action === 'guide') {
      this.requireSteward();
      return { guide: (await this.freshGuide()).effective };
    }
    this.requireSteward();
    if (action === 'hook-sync-target' && !stewardBoardSyncHookOn(this.deps.steward())) return { synced: false };
    const store = this.store();
    const app = this.appId;
    switch (action) {
      case 'hook-sync-target': {
        if (!Array.isArray(req.links) || !req.links.length || req.links.length > 64) throw new BoardError('invalid_link', '缺少重派话题关联');
        const links = req.links.map(raw => typeof raw === 'string' ? parseLinkSpec(raw) : { error: 'invalid_link' });
        if (links.some(link => 'error' in link || (link.kind !== 'session' && link.kind !== 'thread'))) throw new BoardError('invalid_link', '重派只接受精确会话或话题关联');
        const item = store.activateReassignedTarget(app, links as BoardLink[], ctx.sessionId, undefined, this.deps.locale());
        if (item) this.syncCard(item.seq);
        return { synced: !!item };
      }
      case 'list': {
        const view: BoardView = isBoardView(req.view) ? req.view : 'all';
        const items = store.listItems(app, view).map(i => ({
          seq: i.seq, title: i.title, state: i.state, stateLabel: BOARD_STATE_LABELS[this.deps.locale()][i.state],
          ...(i.stage ? { stage: i.stage } : {}), ...(i.progress ? { progress: i.progress } : {}),
          ...(i.key ? { key: i.key } : {}), ...(i.repo ? { repo: i.repo } : {}),
          pendingDecisions: i.pendingDecisions, updatedAt: i.updatedAt, lastActivityAt: i.lastActivityAt, ownActivityAt: i.ownActivityAt,
          ...(i.nextCheckAt !== undefined ? { nextCheckAt: i.nextCheckAt } : {}),
          ...(i.waitingOn ? { waitingOn: i.waitingOn } : {}),
          ...(i.steps?.length ? { steps: i.steps } : {}),
          ...(i.parent ? { parentSeq: i.parent.seq } : {}), ...(i.childStats ? { childStats: i.childStats } : {}),
          ...(i.children?.length ? { children: i.children } : {}),
          ...this.itemLinks(i.seq),
          // CLI/入口日报需要可点击的真实飞书话题链接；itemLinks 只给 Dashboard URL，
          // 这里与 show 同一套 renderLinks，把 thread/chat 渲染成 applink。
          ...(i.links?.length ? { links: this.renderLinks(i.links, i.primaryChat) } : {}),
          ...this.chatState(i, i.links),
          ...(this.withVisibleHint(i).hint ? { hint: i.hint } : {}),
        }));
        return { view, counts: store.counts(app), missingChat: items.filter(i => i.missingChat).length, items };
      }
      case 'show': {
        const seq = this.resolveRef(req.ref);
        const detail = store.detail(app, seq)!;
        return {
          item: this.itemOut(seq),
          ...(detail.parent ? { parent: detail.parent } : {}),
          ...(detail.children.length ? { children: detail.children, childStats: detail.childStats } : {}),
          ...(detail.item.steps?.length ? { stepSummary: summarizeBoardSteps(detail.item.steps) } : {}),
          lastActivityAt: detail.lastActivityAt,
          links: this.renderLinks(detail.links, detail.item.primaryChat),
          // owner 没提交的草稿（收进历史留底的）不给管家看：草稿点提交才发给管家。
          events: detail.events.filter(e => e.kind !== 'draft').slice(0, 30).map(e => ({ at: e.at, actor: e.actor, kind: e.kind, text: e.text,
            ...(e.batchId ? { batchId: e.batchId } : {}), ...(e.fileIds.length ? { files: e.fileIds.length } : {}) })),
          pendingDecisions: detail.pendingDecisions,
        };
      }
      case 'add': {
        const patch = this.parsePatch(req);
        if (patch.unlinks) throw new BoardError('invalid_link', 'add 不删关联，改用 set <编号> --unlink');
        const title = typeof req.title === 'string' ? req.title : patch.title;
        if (!title?.trim()) throw new BoardError('title_required', '缺少标题');
        // 只在真正新建时强制带群：带已有 key 的 add 等于 set，存量事项不强制。
        const existingSeq = patch.key ? store.resolveSeq(app, { key: patch.key }) : undefined;
        if (existingSeq === undefined && !patch.links?.some(l => l.kind === 'chat' || l.kind === 'thread') && patch.noChatReason === undefined) {
          throw new BoardError('chat_required', ADD_CHAT_REQUIRED_MESSAGE);
        }
        const existing = existingSeq !== undefined ? store.links(app, existingSeq) : [];
        this.precheckPrimaryChat(patch, existing);
        await this.verifyChatLinks(patch, req.allowUnverifiedChat === true, existing);
        // 查群可能要等十几秒：期间管家被关掉了就不再写。
        this.requireSteward();
        const before = existingSeq !== undefined ? store.getItem(app, existingSeq) : undefined;
        const { item, created } = store.addItem(app, { ...patch, title }, ctx.sessionId, undefined, this.deps.locale());
        this.syncCard(item.seq, askChanged(before, item));
        return { created, item: this.itemOut(item.seq) };
      }
      case 'set': {
        const seq = this.resolveRef(req.ref);
        const patch = this.parsePatch(req);
        const existing = store.links(app, seq);
        this.precheckPrimaryChat(patch, existing);
        await this.verifyChatLinks(patch, req.allowUnverifiedChat === true, existing);
        this.requireSteward();
        if (patch.recommend && !patch.options) {
          const item = store.getItem(app, seq)!;
          if (!item.options.some(o => o.key === patch.recommend)) throw new BoardError('unknown_recommend', `推荐项 ${patch.recommend} 不在选项里`);
        }
        const before = store.getItem(app, seq);
        const after = store.updateItem(app, seq, patch, ctx.sessionId, undefined, this.deps.locale());
        this.syncCard(seq, askChanged(before, after));
        return { item: this.itemOut(seq) };
      }
      case 'history':
      case 'history-receipt': {
        const seq = this.resolveRef(req.ref);
        if (typeof req.text !== 'string') throw new BoardError('text_required', '历史内容不能为空');
        const res = store.appendHistory(app, seq, req.text, {
          handled: req.handled === true,
          receipt: action === 'history-receipt',
          actorRef: ctx.sessionId,
        });
        if (res.handled) this.syncCard(seq);
        else {
          this.markThreadPositionsDirty(seq);
          if (this.taskBoardCard) void this.taskBoardCard.refresh();
        }
        return { seq, eventId: res.eventId, handledDecisions: res.handled, ...this.itemLinks(seq) };
      }
      case 'attach': {
        if (req.staged !== undefined) return this.attachWithExplainers(req, ctx);
        const seq = this.resolveRef(req.ref);
        const parsed = parseDashboardImageUploads(req.files);
        if (!parsed.ok) throw new BoardError('invalid_files', `截图不合规：${parsed.error}`);
        if (!parsed.images.length) throw new BoardError('files_required', '至少附一张图');
        const saved = store.attachFiles(app, seq, parsed.images.map(img => ({
          bytes: Buffer.from(img.dataBase64, 'base64'), mime: img.mimeType, name: img.name,
        })), typeof req.note === 'string' ? req.note : undefined, ctx.sessionId);
        return { seq, files: saved.map(f => ({ id: f.id, name: f.name, bytes: f.bytes })), ...this.itemLinks(seq) };
      }
      case 'pending': {
        const decisions = store.pendingDecisions(app).map(d => {
          const item = store.getItem(app, d.seq);
          const option = item?.options.find(o => o.key === d.choice);
          return { batchId: d.batchId, seq: d.seq, title: item?.title ?? '', ...(d.choice ? { choice: d.choice } : {}),
            ...(option ? { choiceLabel: option.label } : {}), text: d.text, images: d.fileIds.length,
            itemChangedSinceDecision: !!item && item.rev !== d.itemRev };
        });
        return { decisions };
      }
      default:
        throw new BoardError('unknown_action', `不认识的子命令：${action || '(空)'}`);
    }
  }

  /**
   * `botmux board attach` 带了说明页 / 视频：它们已经由 stageExplainer 写进暂存区，这里和同一条命令里的
   * 截图一起挂到事项上，只记一条历史。暂存必须是同一事项、同一会话上传的；读到的暂存不管
   * attach 成败都丢掉。
   */
  private attachWithExplainers(req: BoardCliRequest, ctx: { sessionId: string }) {
    const seq = this.resolveRef(req.ref);
    const ids = Array.isArray(req.staged) ? [...new Set(req.staged)] : null;
    if (!ids || ids.length === 0) throw new BoardError('files_required', '至少附一个文件');
    if (ids.length > BOARD_EXPLAINERS_PER_ATTACH) {
      throw new BoardError('too_many_files', `一次最多附 ${BOARD_EXPLAINERS_PER_ATTACH} 个说明页 / 视频`);
    }
    const staged: Array<StagedFileInput & { id: string }> = [];
    let saved: BoardFile[];
    try {
      for (const id of ids) staged.push(readStagedExplainer(this.deps.dataDir, this.appId, id, { seq, sessionId: ctx.sessionId }));
      const parsed = parseDashboardImageUploads(req.files);
      if (!parsed.ok) throw new BoardError('invalid_files', `截图不合规：${parsed.error}`);
      saved = this.store().attachExplainers(this.appId, seq, {
        staged,
        images: parsed.images.map(img => ({ bytes: Buffer.from(img.dataBase64, 'base64'), mime: img.mimeType, name: img.name })),
      }, typeof req.note === 'string' ? req.note : undefined, ctx.sessionId);
    } finally {
      for (const s of staged) discardStagedExplainer(this.deps.dataDir, this.appId, s.id);
    }
    this.syncCard(seq);
    return { seq, files: saved.map(f => ({ id: f.id, name: f.name, bytes: f.bytes, mime: f.mime })), ...this.itemLinks(seq) };
  }

  /**
   * 上传一个说明页 / 视频到暂存区（正文是文件原始字节，流式写盘）。返回的 id 由同一会话的 attach 引用。
   * 先确认管家开着、事项存在，再读正文。
   */
  async stageExplainer(input: { ref: unknown; name: string; mime: string; body: AsyncIterable<Uint8Array | string> }, ctx: { sessionId: string }) {
    this.requireSteward();
    const seq = this.resolveRef(input.ref);
    const name = normalizeBoardFileName(input.name, input.mime, 'explainer');
    const { staged, warnings } = await stageBoardExplainer(this.deps.dataDir, this.appId, {
      seq, sessionId: ctx.sessionId, name, mime: input.mime, body: input.body,
    });
    return { id: staged.id, seq, name: staged.name, mime: staged.mime, bytes: staged.bytes, warnings };
  }

  // ─── Dashboard ───────────────────────────────────────────────────────────

  meta() {
    const steward = this.deps.steward();
    return {
      steward: { enabled: steward?.enabled === true, ready: stewardReady(steward), ...(steward?.chatId ? { chatId: steward.chatId } : {}) },
      // 没开过看板（库从未打开）时计数给零，不为一次侧栏探测建 decision-board.sqlite；
      // 真正打开看板（list/detail/写草稿/提交）才懒建库。
      counts: this.storeRef ? this.store().counts(this.appId) : { decide: 0, active: 0, all: 0 },
    };
  }

  /**
   * 列表、详情、提交之前：不再算待提交的草稿先收进历史（旧构建留下的、已结束事项上的老草稿）。
   * 列表和详情是读接口：收的时候写失败（库被别的管家 daemon 锁着等）只记日志、照常读——listDrafts 按状态挡掉了
   * 已结束事项上的，下次打开再收；提交之前必须收成功（strict），否则不提交。
   */
  private reconcileDrafts(opts: { strict?: boolean } = {}): void {
    try {
      this.store().reconcileDrafts(this.appId, { locale: this.deps.locale() });
    } catch (error) {
      if (opts.strict) throw error;
      this.deps.log('warn', `[decision-board] reconcile drafts failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  list(view: BoardView, author: string, query?: string) {
    const store = this.store();
    this.reconcileDrafts();
    return {
      ...this.meta(),
      items: store.listItems(this.appId, view, { author, query }).map(i => ({
        ...this.withVisibleHint(this.withoutStaleReason(i, i.links)), links: this.renderLinks(i.links, i.primaryChat), ...this.itemLinks(i.seq),
        missingChat: itemMissingChat(i, i.links),
      })),
      drafts: store.listDrafts(this.appId, author).map(d => ({ seq: d.seq, updatedAt: d.updatedAt })),
      batches: store.listBatches(this.appId, 10),
    };
  }

  detail(seq: number, author: string) {
    const store = this.store();
    this.reconcileDrafts();
    const detail = store.detail(this.appId, seq, author);
    if (!detail) throw new BoardError('item_not_found', `没有 #${seq}`);
    return {
      ...detail,
      // 页面存草稿时带回来：这一轮拍板之后变了（草稿已收进历史），迟到的保存会被拒（draft_outdated）。
      draftAskKey: draftAskKey(detail.item),
      item: this.withVisibleHint(this.withoutStaleReason(detail.item, detail.links)),
      links: this.renderLinks(detail.links, detail.item.primaryChat),
      missingChat: itemMissingChat(detail.item, detail.links),
      ...this.itemLinks(seq),
      steward: this.meta().steward,
      drafts: store.listDrafts(this.appId, author).map(d => ({ seq: d.seq, updatedAt: d.updatedAt })),
    };
  }

  /** 各项关联群/话题的状态（排除管家群）。读不到会话 inventory 时各作用域都是「读不到」。 */
  private async chatStatesFor(lists: ReadonlyArray<readonly ChatTaskScope[]>, fresh = false): Promise<Map<string, ChatTaskState>> {
    if (!this.chatTaskReader) return new Map();
    return this.chatTaskReader.read(lists.flat(), { fresh });
  }

  private taskView(item: Pick<BoardItem, 'primaryChat' | 'state' | 'updatedAt' | 'stewardEventAt' | 'createdAt'>, links: readonly BoardLink[],
    states: Map<string, ChatTaskState>): ItemTaskView {
    if (!this.chatTaskReader) return {};
    const chats = itemChatScopes(item, links, this.deps.steward()?.chatId).map(scope =>
      states.get(chatTaskScopeKey(scope)) ?? { ...scope, kind: 'unreadable' as const });
    if (chats.length === 0) return {};
    const hint = itemTaskHint(item, chats);
    return {
      taskChats: chats,
      taskFresh: !!hint,
      ...(hint && stewardTaskHintsOn(this.deps.steward()) ? { taskHint: hint } : {}),
    };
  }

  /** Dashboard 列表：{@link list} + 各项关联群的状态；「进行中」视图里群里有新结果的排在前面。 */
  async listView(view: BoardView, author: string, query?: string) {
    const base = this.list(view, author, query);
    const stewardChat = this.deps.steward()?.chatId;
    const states = await this.chatStatesFor(base.items.map(i => itemChatScopes(i, i.links, stewardChat)));
    const items = base.items.map(i => ({ ...i, ...this.taskView(i, i.links, states) }));
    if (view === 'active') {
      const order = new Map(items.map((i, n) => [i.seq, n]));
      items.sort((a, b) => Number(!!b.taskFresh) - Number(!!a.taskFresh) || order.get(a.seq)! - order.get(b.seq)!);
    }
    return { ...base, items };
  }

  /** Dashboard 详情：{@link detail} + 每个关联群的状态。 */
  async detailView(seq: number, author: string) {
    const base = this.detail(seq, author);
    const stewardChat = this.deps.steward()?.chatId;
    const states = await this.chatStatesFor([itemChatScopes(base.item, base.links, stewardChat)]);
    return { ...base, ...this.taskView(base.item, base.links, states) };
  }

  /**
   * 任一 daemon 记下本轮结果或举手时按群转到这里。只记下群、排一次防抖核对，不信任事件内容。
   */
  noteTaskEvent(chatId: string): void {
    const steward = this.deps.steward();
    if (!this.chatTaskReader || !stewardTaskHintsOn(steward) || chatId === steward.chatId) return;
    if (!this.storeRef && !existsSync(decisionBoardDbPath(this.deps.dataDir))) return;
    this.taskPending.add(chatId);
    this.scheduleTaskFlush();
  }

  private scheduleTaskFlush(): void {
    if (this.taskTimer || this.taskPending.size === 0) return;
    this.taskTimer = setTimeout(() => {
      this.taskTimer = undefined;
      void this.flushTaskAlerts().catch(err => this.deps.log('warn', `[decision-board] task alert failed: ${err instanceof Error ? err.message : String(err)}`));
    }, TASK_ALERT_DEBOUNCE_MS);
    this.taskTimer.unref?.();
  }

  /**
   * 防抖到点：重新读这些群的状态，对关联了它们、没结束的事项算提醒：只有已交付 / 等人处理 / 中断，
   * 且晚于管家最后一次更新这一项、这个结果还没提醒过。全部合成一条发给管家会话。
   * 返回这轮提醒了几条。
   */
  async flushTaskAlerts(): Promise<number> {
    if (this.taskFlushing) {
      this.scheduleTaskFlush();
      return 0;
    }
    const chats = [...this.taskPending];
    this.taskPending.clear();
    const steward = this.deps.steward();
    if (!chats.length || !this.chatTaskReader || !stewardTaskHintsOn(steward)) return 0;
    this.taskFlushing = true;
    let entries: TaskNoticeEntry[] = [];
    try {
      const watched = chats.filter(c => c !== steward.chatId);
      const initialCandidates = this.store().itemsForChats(this.appId, watched);
      if (!initialCandidates.length) return 0;
      const states = await this.chatStatesFor([initialCandidates.flatMap(({ item, links }) =>
        itemChatScopes(item, links, steward.chatId).filter(scope => watched.includes(scope.chatId)))], true);
      const locale = this.deps.locale();
      // 读取可能花了一阵：必须按此刻的最新事项/关联/去重记录判断，不能用 await 前的
      // 快照提醒已关闭、已改绑或已被其他写入处理过的事项。新出现的 thread scope 没读
      // 过状态时排下一轮，绝不拿旧 scope 的结果顶替。
      const candidates = this.store().itemsForChats(this.appId, watched);
      const missing = new Set<string>();
      for (const { item, links } of candidates) {
        for (const scope of itemChatScopes(item, links, steward.chatId)) {
          if (watched.includes(scope.chatId) && !states.has(chatTaskScopeKey(scope))) missing.add(scope.chatId);
        }
      }
      if (missing.size) this.retryTaskChats([...missing]);
      const entryKeys = new Set<string>();
      for (const { item, links, taskNotified } of candidates) {
        const since = stewardUpdatedAt(item);
        const itemLinks = this.itemLinks(item.seq);
        const link = itemLinks.appLink ?? itemLinks.url;
        const scopes = itemChatScopes(item, links, steward.chatId)
          .sort((a, b) => Number(!!b.threadId) - Number(!!a.threadId));
        for (const scope of scopes) {
          const state = watched.includes(scope.chatId) ? states.get(chatTaskScopeKey(scope)) : undefined;
          const hint = state ? taskHintForChat(state, since) : undefined;
          if (!hint || taskNotified.includes(hint.key)) continue;
          // chat-only 与 thread 可能同时命中同一 session/turn；同一事项的同一结果只
          // 提醒一次，优先保留更具体的 thread 链接。持久去重 key 保持原协议不变。
          const entryKey = `${item.seq}:${hint.key}`;
          if (entryKeys.has(entryKey)) continue;
          entryKeys.add(entryKey);
          const chatLink = links.find(l => (scope.threadId
            ? l.kind === 'thread' && l.ref === `${scope.chatId}/${scope.threadId}`
            : l.kind === 'chat' && l.ref === scope.chatId));
          entries.push({
            seq: item.seq, title: item.title, hint,
            ...(chatLink ? { chatText: linkText(chatLink, locale) } : {}),
            ...(link ? { link } : {}),
          });
        }
      }
    } finally {
      this.taskFlushing = false;
    }
    entries = entries.filter(e => (this.hintAttempts.get(`${e.seq}:${e.hint.key}`) ?? 0) < HINT_NOTICE_MAX_ATTEMPTS);
    if (!entries.length) return 0;
    const sent = await this.deliverHintNotice(entries.map(e => ({ seq: e.seq, key: e.hint.key, chat: e.hint.chatId })), Date.now(), this.deps.locale(), {
      channel: 'task',
      prompt: formatTaskPrompt(entries, this.deps.locale()),
      notice: formatTaskNotice(entries, this.deps.locale()),
      card: formatTaskNoticeCard(entries, this.deps.locale()),
    });
    if (!sent) this.retryTaskChats(entries.map(e => e.hint.chatId));
    else this.deps.log('info', `[decision-board] task alert: notified ${sent}`);
    return sent;
  }

  /** 没送出去的提醒稍后再核对一次（投递次数上限与巡检提示共用）。 */
  private retryTaskChats(chats: readonly string[]): void {
    for (const c of chats) this.taskPending.add(c);
    this.scheduleTaskFlush();
  }

  /** Owner-only UI action; never calls submit, submitCard, deliverBatch or deliver. */
  closeInChat(seq: number, baseRev: number, actorRef: string, options: CloseItemOptions = {}) {
    this.requireSteward();
    const result = this.store().closeInChat(this.appId, seq, baseRev, actorRef, undefined, this.deps.locale(), options);
    // closedSeqs 只表示本次新写入；幂等重试也要给上次没刷成功的子孙卡片一次定向对账机会。
    let cardSeqs: number[];
    if (result.closedSeqs.length) {
      cardSeqs = result.closedSeqs;
    } else if (result.duplicate && options.closeChildren) {
      try {
        const subtree = this.store().subtreeSeqs(this.appId, seq);
        cardSeqs = subtree.length ? subtree : [seq];
      } catch (error) {
        this.deps.log('warn', `[decision-board] closeInChat subtree lookup for #${seq} failed: ${error instanceof Error ? error.message : String(error)}`);
        cardSeqs = [seq];
      }
    } else {
      cardSeqs = [seq];
    }
    this.syncChangedCards(cardSeqs);
    return result;
  }

  markSeen(seq: number): void {
    this.store().markSeen(this.appId, seq);
  }

  putDraft(seq: number, author: string, body: { choice?: unknown; text?: unknown; fileIds?: unknown; baseRev?: unknown; askKey?: unknown; archive?: unknown }) {
    const fileIds = Array.isArray(body.fileIds) ? body.fileIds.filter((x): x is string => typeof x === 'string') : [];
    const baseRev = typeof body.baseRev === 'number' && Number.isSafeInteger(body.baseRev) ? body.baseRev : 0;
    const draft = this.store().putDraft(this.appId, seq, author, {
      choice: typeof body.choice === 'string' ? body.choice : undefined,
      text: typeof body.text === 'string' ? body.text : '',
      fileIds,
      baseRev,
      ...(typeof body.askKey === 'string' ? { askKey: body.askKey } : {}),
      ...(body.archive === true ? { archive: true } : {}),
    }, undefined, this.deps.locale());
    return { draft: draft ?? null };
  }

  upload(image: unknown) {
    const parsed = parseDashboardImageUploads([image]);
    if (!parsed.ok) throw new BoardError('invalid_image', parsed.error);
    const img = parsed.images[0];
    const file = this.store().addFile(this.appId, {
      bytes: Buffer.from(img.dataBase64, 'base64'), mime: img.mimeType, name: img.name, by: 'owner',
    });
    return { file };
  }

  readFile(id: string) {
    return this.store().readFile(this.appId, id);
  }

  /** 只取元数据和磁盘路径：视频按 Range 分段读，不整个读进内存。 */
  fileInfo(id: string) {
    return this.store().getFile(this.appId, id);
  }

  private prepareSubmission(input: SubmitInput) {
    // 确认框打开之后这一项被改掉的：草稿先收进历史，下面按「草稿已经不在了」拒，不把写给旧问题的决定发出去。
    this.reconcileDrafts({ strict: true });
    const res = this.store().submit(this.appId, input);
    if (!res.duplicate) for (const d of res.decisions) this.syncCard(d.seq);
    return res;
  }

  private async settlePreparedSubmission(res: ReturnType<DecisionBoardStore['submit']>): Promise<BoardBatch> {
    if (res.duplicate && (res.batch.delivery === 'delivered' || res.batch.delivery === 'dispatched')) {
      // 同 nonce 重试：delivered 直接返回；本进程在途的 dispatched 也不重投。
      if (res.batch.delivery === 'dispatched' && !this.delivering.has(res.batch.id)) {
        return this.settleInterruptedBatch(this.store(), res.batch);
      }
      return res.batch;
    }
    return this.deliverBatch(res.batch.id);
  }

  async submit(input: SubmitInput) {
    const res = this.prepareSubmission(input);
    const batch = await this.settlePreparedSubmission(res);
    return { batch, decisions: res.decisions, duplicate: res.duplicate };
  }

  /**
   * 上一轮进程死在投递途中的批次（dispatched：横幅可能已发、worker 是否已收到无法确认）。
   * 结果未知，绝不能假设成功补登 delivered——那会变成「横幅说了收到、管家永远没拿到、
   * 看板还显示已送达」的静默丢消息。统一退回 failed（delivery_interrupted），由 owner
   * 在页面上看到并重投：同 turnId，worker 存活时内存去重挡住二次执行，worker 已换则
   * 由批次号与 pending/--handled 台账兜底重复。
   */
  private settleInterruptedBatch(store: DecisionBoardStore, batch: BoardBatch): BoardBatch {
    const turnId = batch.turnId ?? formatBoardTurnId(this.appId, batch.id);
    store.markBatchFailed(this.appId, batch.id, 'delivery_interrupted');
    this.deps.log('warn', `[decision-board] batch #${batch.id} (turn ${turnId}) was interrupted mid-delivery; marked failed for manual re-delivery`);
    this.syncBatchCards(batch.id);
    return store.getBatch(this.appId, batch.id)!;
  }

  async redeliver(batchId: number) {
    const batch = this.store().getBatch(this.appId, batchId);
    if (!batch) throw new BoardError('batch_not_found', `没有批次 #${batchId}`);
    if (batch.delivery === 'delivered') return { batch };
    if (batch.delivery === 'dispatched') {
      // 本进程正在投递这一批：dispatched 是 in-flight 标记，返回当前批次即可，绝不能判死。
      if (this.delivering.has(batchId)) return { batch };
      return { batch: this.settleInterruptedBatch(this.store(), batch) };
    }
    return { batch: await this.deliverBatch(batchId) };
  }

  /** daemon 起来后补投还没送达的批次。 */
  async redeliverUndelivered(): Promise<void> {
    if (!stewardReady(this.deps.steward())) return;
    let pending: BoardBatch[];
    try {
      pending = this.store().undeliveredBatches(this.appId);
    } catch (error) {
      this.deps.log('warn', `[decision-board] skip redelivery: ${error instanceof Error ? error.message : String(error)}`);
      return;
    }
    for (const batch of pending) {
      // 本进程正在投递的批次（含 dispatched in-flight）交给它自己的 deliver() 收敛，不动。
      if (this.delivering.has(batch.id)) continue;
      const result = batch.delivery === 'dispatched'
        ? this.settleInterruptedBatch(this.store(), batch)
        : await this.deliverBatch(batch.id);
      this.deps.log(result.delivery === 'delivered' ? 'info' : 'warn',
        `[decision-board] redelivery of batch #${batch.id}: ${result.delivery}${result.error ? ` (${result.error})` : ''}`);
    }
  }

  /**
   * worker 的投递追踪异步判定本批次回合没进 CLI（收据超时 / 被 worker 拒绝）。daemon 通过
   * 回调转到这里：不往管家群发失败卡片（owner 在看板前，不是群里），把批次退回 failed，
   * 页面的「重新投递」用同一个稳定 turnId 再投。已 delivered 的不动。
   */
  noteDeliveryFailure(turnId: string, reason: string, messageKey?: string): void {
    const hintRound = parseHintTurnId(turnId);
    if (hintRound) {
      if (hintRound.appId !== this.appId) return;
      const round = this.hintRounds.get(turnId);
      this.hintRounds.delete(turnId);
      const entries = round?.keys;
      if (!round || !entries?.length) return;
      // 只有 worker 明确说没收下（入队前拒绝）才重发；收据超时之类是「结果未知」，CLI 可能已经拿到了，
      // 重发会在群里和会话里各多一份，就保持「已通知」（提示还留在看板上）。
      if (messageKey !== 'worker.input_rejected_before_admission') {
        this.deps.log('warn', `[decision-board] hint notice ${turnId} delivery unconfirmed (${reason}); not resending`);
        return;
      }
      this.deps.log('warn', `[decision-board] hint notice ${turnId} rejected by worker (${reason}); will retry`);
      if (round.channel === 'task') {
        this.store().unmarkTaskNotified(this.appId, this.retryable(entries));
        this.retryTaskChats(round.chats);
      } else {
        this.store().unmarkHintsNotified(this.appId, this.retryable(entries));
      }
      return;
    }
    const parsed = parseBoardTurnId(turnId);
    if (!parsed || parsed.appId !== this.appId) return;
    const batch = this.store().getBatch(this.appId, parsed.batchId);
    if (!batch || batch.delivery === 'delivered') return;
    this.deps.log('warn', `[decision-board] batch #${parsed.batchId} worker delivery failed (${reason})`);
    this.store().markBatchFailed(this.appId, parsed.batchId, reason.slice(0, 400));
    this.syncBatchCards(parsed.batchId);
  }

  /** 没送达的一批再投一次：上一轮进程死在投递途中的先收敛成 failed（与 redeliver 同口径），再按同一个回合 id 投。 */
  private async retryStuckBatch(batchId: number): Promise<void> {
    const batch = this.store().getBatch(this.appId, batchId);
    if (!batch || batch.delivery === 'delivered' || this.delivering.has(batchId)) return;
    if (batch.delivery === 'dispatched') this.settleInterruptedBatch(this.store(), batch);
    await this.deliverBatch(batchId);
  }

  /** Interactive-board ACK retries must not diagnose another replica's live dispatch as interrupted. */
  private taskBoardDispatchInFlightElsewhere(batchId: number): boolean {
    const batch = this.store().getBatch(this.appId, batchId);
    return batch?.delivery === 'dispatched' && !this.delivering.has(batchId);
  }

  /** 批次投递状态变了：这一批里每一项的卡片跟着刷新（已选 X → 已交给管家 / 投递失败）。 */
  private syncBatchCards(batchId: number): void {
    if (!this.cards) return;
    try {
      for (const d of this.store().batchDecisions(this.appId, batchId)) this.syncCard(d.seq);
    } catch (error) {
      this.deps.log('warn', `[decision-board] card refresh for batch #${batchId} skipped: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  // ─── 本机外部客户端（botmux owner-board，host HMAC）──────────────────────────

  private ownerSteward(): OwnerBoardSteward {
    const steward = this.deps.steward();
    return { enabled: steward?.enabled === true, ready: stewardReady(steward), ...(steward?.chatId ? { chatId: steward.chatId } : {}) };
  }

  private ownerItem(item: BoardItem, links: BoardLink[], pendingDecisions: number): OwnerBoardItem {
    const store = this.store();
    const rendered = this.renderLinks(links, item.primaryChat);
    const primary = effectivePrimaryChat(links, item.primaryChat);
    const latest = store.latestDecision(this.appId, item.seq);
    const latestBatch = latest ? store.getBatch(this.appId, latest.batchId) : undefined;
    return {
      seq: item.seq,
      ...(item.key ? { key: item.key } : {}),
      title: item.title,
      state: item.state,
      stateLabel: BOARD_STATE_LABELS[this.deps.locale()][item.state],
      ...(item.stage ? { stage: item.stage } : {}),
      ...(item.kind ? { kind: item.kind } : {}),
      ...(item.repo ? { repo: item.repo } : {}),
      ...(item.summary ? { summary: item.summary } : {}),
      ...(item.question ? { question: item.question } : {}),
      options: item.options.map(o => ({ key: o.key, label: o.label, ...(o.effect ? { effect: o.effect } : {}) })),
      ...(item.recommend ? { recommend: item.recommend } : {}),
      ...(item.recommendReason ? { recommendReason: item.recommendReason } : {}),
      askKey: ownerBoardAskKey(item),
      rev: item.rev,
      ...(item.parentSeq !== undefined ? { parentSeq: item.parentSeq } : {}),
      ...(item.waitingOn ? { waitingOn: item.waitingOn } : {}),
      ...(item.steps?.length ? { steps: item.steps } : {}),
      ...(primary ? { primaryChatId: primary.ref } : {}),
      links: rendered.map(l => ({ kind: l.kind, ref: l.ref, text: l.text, ...(l.url ? { url: l.url } : {}), ...(l.primary ? { primary: true as const } : {}) })),
      createdAt: item.createdAt,
      updatedAt: item.updatedAt,
      stateAt: item.stateAt,
      ...this.itemLinks(item.seq),
      pendingDecisions,
      ...(latest && latestBatch && latestBatch.createdAt >= item.stateAt ? {
        lastDecision: {
          batchId: latest.batchId,
          ...(latest.choice ? { choice: latest.choice } : {}),
          text: latest.text,
          submittedAt: latestBatch.createdAt,
          delivery: latestBatch.delivery,
          handled: latest.handledAt !== undefined,
        },
      } : {}),
    };
  }

  /** 列出事项（按状态筛）；只认开着管家的 bot，没开时不建库。 */
  ownerList(states: readonly BoardState[], query?: string) {
    this.requireSteward();
    const store = this.store();
    const wanted = new Set(states);
    const items = store.listItems(this.appId, ownerBoardView(states), query ? { query } : {})
      .filter(i => wanted.has(i.state))
      .map(i => this.ownerItem(i, i.links, i.pendingDecisions));
    return { larkAppId: this.appId, steward: this.ownerSteward(), counts: store.counts(this.appId), states: [...states], items };
  }

  ownerDetail(seq: number): { larkAppId: string; steward: OwnerBoardSteward; item: OwnerBoardItemDetail } {
    this.requireSteward();
    const store = this.store();
    const detail = store.detail(this.appId, seq);
    if (!detail) throw new BoardError('item_not_found', `没有 #${seq}`);
    const item = this.withoutStaleReason(detail.item, detail.links);
    return {
      larkAppId: this.appId,
      steward: this.ownerSteward(),
      item: {
        ...this.ownerItem(item, detail.links, detail.pendingDecisions.length),
        ...(item.progress ? { progress: item.progress } : {}),
        ...(item.noChatReason ? { noChatReason: item.noChatReason } : {}),
        // owner 没提交的草稿不往外给：这个接口在管家会话里也调得通（只拦 decide），草稿点提交才发给管家。
        events: detail.events.filter(e => e.kind !== 'draft').slice(0, OWNER_BOARD_EVENT_LIMIT).map(e => ({
          at: e.at, actor: e.actor, kind: e.kind, text: e.text, ...(e.batchId !== undefined ? { batchId: e.batchId } : {}),
        })),
      },
    };
  }

  /**
   * 提交一项决定：一项一批、不经草稿，之后与网页提交、卡片点击同一条 deliverBatch 投递。
   * requestId 是幂等键：同一个 requestId 重试返回同一个批次，那一批没送达时顺带重投（同一个回合 id）。
   */
  async ownerDecide(input: OwnerBoardDecideInput): Promise<OwnerBoardDecideResult> {
    if (!stewardReady(this.deps.steward())) throw new BoardError('not_steward', '本 Bot 未开启管家或没选管家群（Dashboard → Bot 配置 → 管家）');
    if (typeof input.requestId !== 'string' || !OWNER_BOARD_REQUEST_ID_RE.test(input.requestId)) {
      throw new BoardError('invalid_request_id', 'requestId 要 8～64 个字母、数字、_ 或 -');
    }
    if (typeof input.askKey !== 'string' || !input.askKey) throw new BoardError('ask_key_required', '要带上列表里这一项的 askKey');
    if (input.choice !== undefined && typeof input.choice !== 'string') throw new BoardError('invalid_choice', 'choice 要是选项键');
    if (input.text !== undefined && typeof input.text !== 'string') throw new BoardError('invalid_text', 'text 要是字符串');
    const askKey = input.askKey;
    const choice = input.choice?.trim() || undefined;
    const text = (input.text ?? '').replace(/\r\n/g, '\n');
    const store = this.store();
    const res = store.submitLocal(this.appId, {
      seq: input.seq,
      ...(choice ? { choice } : {}),
      text,
      submitter: 'local',
      nonce: `local:${input.requestId}`,
      verify: current => {
        if (!OWNER_BOARD_DECIDABLE_STATES.includes(current.state)) throw new BoardError('item_not_awaiting', `#${current.seq} 已经不在待拍板 / 待验收了`);
        if (ownerBoardAskKey(current) !== askKey) throw new BoardError('ask_changed', `#${current.seq} 的问题、选项或状态刚改过，刷新后再提交`);
      },
    });
    const decision = res.decision;
    if (res.duplicate && (decision.seq !== input.seq || (decision.choice ?? undefined) !== choice || decision.text !== text)) {
      throw new BoardError('request_id_reused', '这个 requestId 已经用来提交过别的决定了');
    }
    if (!res.duplicate) this.syncCard(input.seq);
    // 已执行或已被后来的决定作废的不再投（投过去只会是一条「不用执行」）。
    const settled = decision.handledAt !== undefined || decision.supersededBy !== undefined;
    let batch = res.batch;
    if (!settled && batch.delivery !== 'delivered') {
      if (batch.delivery === 'dispatched' && this.delivering.has(batch.id)) {
        // 本进程正在投这一批：不判死、不重投，等它自己收敛。
      } else {
        // 上一轮进程死在投递途中的 dispatched 先按现有规则收敛成 failed，再用同一个回合 id 投。
        if (batch.delivery === 'dispatched') this.settleInterruptedBatch(store, batch);
        batch = await this.deliverBatch(batch.id);
      }
    }
    const after = store.batchDecisions(this.appId, batch.id).find(d => d.seq === input.seq) ?? decision;
    return {
      duplicate: res.duplicate,
      decision: {
        seq: after.seq,
        ...(after.choice ? { choice: after.choice } : {}),
        text: after.text,
        handled: after.handledAt !== undefined,
        ...(after.supersededBy !== undefined ? { supersededBy: after.supersededBy } : {}),
      },
      batch: { id: batch.id, delivery: batch.delivery, ...(batch.error ? { error: batch.error } : {}) },
      supersedes: res.supersedes,
    };
  }

  // ─── 飞书拍板卡片 ─────────────────────────────────────────────────────────

  /**
   * owner 在管家群的拍板卡片上点了选项（或只交说明）。只认管家 bot 的 owner；写进看板后
   * 和网页提交一样建批次、走 deliverBatch 投递（投递放在 deliver 里，回调应答之后再跑）。
   */
  cardClick(click: BoardCardClick): BoardCardClickResult {
    const T = CARD_TOASTS[this.deps.locale() === 'en' ? 'en' : 'zh'];
    const cards = this.cards;
    const v = click.value;
    if (v.card === 'task_board') return this.taskBoardClick(click);
    if (!cards || v.app !== this.appId) return { toast: { type: 'warning', content: T.unavailable } };
    const owner = this.deps.ownerOpenId();
    if (!owner || !click.operatorOpenId || click.operatorOpenId !== owner) {
      this.deps.log('info', `[decision-board] card click by non-owner ${click.operatorOpenId ?? '?'} rejected`);
      return { toast: { type: 'error', content: T.noPermission } };
    }
    const seq = typeof v.seq === 'string' && /^\d{1,9}$/.test(v.seq) ? Number(v.seq) : NaN;
    const store = this.store();
    const item = Number.isSafeInteger(seq) ? store.getItem(this.appId, seq) : undefined;
    if (!item) return { toast: { type: 'warning', content: T.gone } };
    const refreshed = (content: string, type: 'info' | 'warning' = 'warning'): BoardCardClickResult => {
      let r: ReturnType<DecisionCards['render']>;
      try {
        r = cards.render(seq);
      } catch (error) {
        this.deps.log('warn', `[decision-board] card callback render for #${seq} failed: ${error instanceof Error ? error.message : String(error)}`);
        return { toast: { type, content } };
      }
      let renderToken: string | undefined;
      if (r && click.messageId) {
        try {
          renderToken = cards.noteRendered(seq, click.messageId, r.hash);
        } catch (error) {
          this.deps.log('warn', `[decision-board] card callback noteRendered for #${seq} failed: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
      return { toast: { type, content }, ...(r ? { card: r.card } : {}), ...(renderToken ? { renderToken } : {}) };
    };
    const retire = (reason: 'moved' | 'superseded' | 'replaced'): BoardCardClickResult => {
      let r: ReturnType<DecisionCards['render']>;
      try {
        r = cards.render(seq, reason);
      } catch (error) {
        this.deps.log('warn', `[decision-board] card callback retire render for #${seq} failed: ${error instanceof Error ? error.message : String(error)}`);
        return { toast: { type: 'warning', content: T.replaced } };
      }
      // 回调会把被点击的消息换成退休卡；若它仍是登记活卡，必须落新 hash，切回原群后才能按差异恢复按钮。
      let renderToken: string | undefined;
      if (r && click.messageId) {
        try {
          renderToken = cards.noteRendered(seq, click.messageId, r.hash);
        } catch (error) {
          this.deps.log('warn', `[decision-board] card callback retire noteRendered for #${seq} failed: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
      return { toast: { type: 'warning', content: T.replaced }, ...(r ? { card: r.card } : {}), ...(renderToken ? { renderToken } : {}) };
    };
    // 关了开关：不写入，把这张卡收成只有链接的版本。
    if (!cards.enabled()) return refreshed(T.disabled);
    // 点的是被顶替的旧卡（跨轮重发、卡片失效后另发过、或管家会话换过）：不写入，也不把它换回能点的卡片，
    // 免得一项有两张能点的卡；同时允许新一轮 / 新会话刚发出、尚未落库 putCard 的新卡正常提交。
    const buttonRound = typeof v.round === 'string' && v.round ? v.round : undefined;
    const buttonChat = typeof v.chat === 'string' && v.chat ? v.chat : undefined;
    const cardState = cards.cardStatus(seq, click.messageId, {
      ...(buttonRound ? { round: buttonRound } : {}),
      ...(buttonChat ? { chatId: buttonChat } : {}),
    });
    if (cardState === 'stale') return refreshed(T.stale);
    if (cardState !== 'current') return retire(cardState);
    // Close is separate from the form. Ignore all key/note fields and never return a delivery callback.
    if (v.action === DECISION_CARD_ACTION_CLOSE) {
      if (item.state !== 'decide') return refreshed(T.notDeciding);
      const buttonRev = typeof v.rev === 'string' && /^\d{1,9}$/.test(v.rev) ? Number(v.rev)
        : typeof v.rev === 'number' && Number.isSafeInteger(v.rev) && v.rev > 0 ? v.rev : NaN;
      if (v.ask !== decisionAskKey(item) || buttonRev !== item.rev) return refreshed(T.stale);
      const actor = click.operatorUnionId && /^[A-Za-z0-9_-]{1,128}$/.test(click.operatorUnionId)
        ? `u:${click.operatorUnionId}` : 'owner';
      let closed: ReturnType<DecisionBoardService['closeInChat']>;
      try {
        closed = this.closeInChat(seq, item.rev, actor);
      } catch (error) {
        if (error instanceof BoardError) {
          if (error.code === 'not_steward') return refreshed(T.disabled);
          if (error.code === 'item_not_found') return { toast: { type: 'warning', content: T.gone } };
          if (error.code === 'item_changed') {
            const latest = store.getItem(this.appId, seq);
            if (!latest) return { toast: { type: 'warning', content: T.gone } };
            const liveCardState = cards.cardStatus(seq, click.messageId, {
              ...(buttonRound ? { round: buttonRound } : {}),
              ...(buttonChat ? { chatId: buttonChat } : {}),
            });
            if (liveCardState === 'stale') return refreshed(T.stale);
            if (liveCardState !== 'current') return retire(liveCardState);
            if (latest.state !== 'decide') return refreshed(T.notDeciding);
            return refreshed(T.stale);
          }
        }
        throw error;
      }
      if (closed.duplicate && closed.item.state !== 'closed') return refreshed(T.notDeciding);
      return refreshed(this.deps.locale() === 'en' ? 'Closed; no further decision needed' : '已关闭，无需再拍板', 'info');
    }
    const choice = v.action === DECISION_CARD_ACTION_PICK && typeof v.key === 'string' && v.key ? v.key : undefined;
    if (v.action !== DECISION_CARD_ACTION_PICK && v.action !== DECISION_CARD_ACTION_NOTE) return { toast: { type: 'warning', content: T.unavailable } };
    if (v.action === DECISION_CARD_ACTION_PICK && !choice) return { toast: { type: 'warning', content: T.unavailable } };
    const text = cardNoteText(click.formValue);
    if (!choice && !text) return { toast: { type: 'warning', content: T.noteRequired } };
    if (item.state !== 'decide') return refreshed(T.notDeciding);
    if (v.ask !== decisionAskKey(item) || (choice && !item.options.some(o => o.key === choice))) return refreshed(T.stale);
    // 连点、或飞书没收到应答后的重试：最近一条还没被处理 / 覆盖的决定就是同一个选择和说明时不再建批次。
    // 那一批投递失败时顺带重投一次（同一个回合 id，管家那边不会重复执行）。
    // 只有在同一份选项下（指纹相同）才算重复：选项改过之后同一个选项键可能换了意思，那是新决定。
    const latest = store.latestDecision(this.appId, seq);
    const latestBatch = latest ? store.getBatch(this.appId, latest.batchId) : undefined;
    if (latest && latestBatch && !latest.handledAt && latest.supersededBy === undefined
      && store.isDecisionInCurrentRound(this.appId, item, latestBatch) && (latest.askKey ?? v.ask) === v.ask
      && (latest.choice ?? undefined) === choice && latest.text.trim() === text) {
      const res = refreshed(T.duplicate, 'info');
      // 那一批没送达（失败，或上一轮进程死在投递途中）：顺带重投一次，同一个回合 id。
      const stuck = latestBatch.delivery === 'failed'
        || (latestBatch.delivery === 'dispatched' && !this.delivering.has(latestBatch.id));
      return stuck ? { ...res, deliver: () => this.retryStuckBatch(latestBatch.id) } : res;
    }
    let submitted: ReturnType<DecisionBoardStore['submitCard']>;
    try {
      submitted = store.submitCard(this.appId, {
        seq, ...(choice ? { choice } : {}), text,
        submitter: click.operatorUnionId && /^[A-Za-z0-9_-]{1,128}$/.test(click.operatorUnionId) ? `u:${click.operatorUnionId}` : 'owner',
        nonce: `card:${seq}:${randomUUID()}`,
        // 校验与写入在同一把写锁里：两次检查之间管家刚好改了选项、换了轮次或关掉事项，也不会按旧卡片写进去。
        verify: current => {
          if (current.state !== 'decide') throw new BoardError('item_not_deciding');
          if (buttonRound) {
            if (store.stateRound(this.appId, seq, current) !== buttonRound) throw new BoardError('card_superseded');
          } else {
            const liveState = cards.cardStatus(seq, click.messageId, { ...(buttonChat ? { chatId: buttonChat } : {}) });
            if (liveState !== 'current') throw new BoardError(liveState === 'stale' ? 'card_stale' : `card_${liveState}`);
          }
          if (decisionAskKey(current) !== v.ask) throw new BoardError('card_stale');
        },
      });
    } catch (error) {
      if (error instanceof BoardError && error.code === 'item_not_deciding') return refreshed(T.notDeciding);
      if (error instanceof BoardError && (error.code === 'card_superseded' || error.code === 'card_moved' || error.code === 'card_replaced')) {
        const retired = error.code === 'card_moved' ? 'moved' : error.code === 'card_replaced' ? 'replaced' : 'superseded';
        return retire(retired);
      }
      if (error instanceof BoardError && (error.code === 'card_stale' || error.code === 'unknown_choice')) return refreshed(T.stale);
      throw error;
    }
    const batchId = submitted.batch.id;
    // 被覆盖的较早批次所在的卡片（同一项，就是这张）随下面的同步一起刷新。
    const res = refreshed(choice ? T.accepted(`${choice} ${item.options.find(o => o.key === choice)?.label ?? ''}`.trim()) : T.acceptedNote, 'info');
    return {
      ...res,
      toast: { type: 'success', content: res.toast!.content },
      deliver: async () => { await this.deliverBatch(batchId); },
    };
  }

  private taskBoardClick(click: BoardCardClick): BoardCardClickResult {
    const board = this.taskBoardCard;
    const v = click.value;
    const T = CARD_TOASTS[this.deps.locale()];
    if (!board || v.app !== this.appId) return { toast: { type: 'warning', content: T.unavailable } };
    const owner = this.deps.ownerOpenId();
    if (!owner || click.operatorOpenId !== owner) {
      return { toast: { type: 'error', content: this.deps.locale() === 'en' ? 'Only the owner can operate' : '只有 owner 可以操作' } };
    }
    // A replaced seq=0 card is read-only, including its legacy Done callbacks. Never write or change a view here.
    if (click.messageId && !board.isCurrentCard(click.messageId)) {
      try {
        return {
          card: board.render('collapsed', click.messageId).card,
          toast: { type: 'warning', content: this.deps.locale() === 'en' ? 'Board updated; use the latest card below' : '看板已更新，请使用下方最新卡片' },
        };
      } finally {
        void board.refresh();
      }
    }
    const actor = click.operatorUnionId && /^[A-Za-z0-9_-]{1,128}$/.test(click.operatorUnionId) ? `u:${click.operatorUnionId}` : 'owner';
    try {
      if (!stewardTaskBoardCardOn(this.deps.steward())) {
        return { card: board.render('disabled', click.messageId).card,
          toast: { type: 'warning', content: this.deps.locale() === 'en' ? 'Task board card is disabled' : '任务看板卡片已停用' } };
      }
      if (v.action === TASK_BOARD_ACTION_INTERACT && v.ui === undefined) return { toast: { type: 'warning', content: T.unavailable } };
      const uiStatus = board.adoptCallbackState(click.messageId ?? '', v, v.kind === 'refresh');
      if (uiStatus === 'invalid') return { toast: { type: 'warning', content: T.unavailable } };
      if (uiStatus === 'conflict') {
        return { toast: { type: 'warning', content: this.deps.locale() === 'en'
          ? 'This view changed on another replica; use Refresh on the card you see, then retry'
          : '视图已在另一副本变化；请在当前卡片点「刷新」后重试' } };
      }
      if (uiStatus === 'stale' && v.action === TASK_BOARD_ACTION_INTERACT && TASK_BOARD_NAVIGATION_KINDS.has(String(v.kind))) {
        return this.taskBoardResponse(click, { type: 'info', content: this.deps.locale() === 'en'
          ? 'This card already shows a newer view' : '卡片已处于更新的视图' });
      }
      if (v.action === TASK_BOARD_ACTION_DONE && (v.kind === 'task_done' || v.kind === 'task_done_group')) {
        return this.taskBoardDone(click, actor);
      }
      if (v.action !== TASK_BOARD_ACTION_INTERACT) return { toast: { type: 'warning', content: T.unavailable } };
      return this.taskBoardInteractive(click, actor);
    } catch (error) {
      this.deps.log('warn', `[decision-board] task board action failed: ${error instanceof Error ? error.message : String(error)}`);
      return this.taskBoardResponse(click, { type: 'error', content: this.taskBoardErrorText(error) });
    }
  }

  private taskBoardResponse(click: BoardCardClick, toast?: BoardCardClickResult['toast'], fallbackToast = toast): BoardCardClickResult {
    const board = this.taskBoardCard!;
    try {
      const rendered = board.render(undefined, click.messageId);
      const renderToken = click.messageId ? board.noteRendered(click.messageId, rendered.hash) : undefined;
      return { card: rendered.card, ...(toast ? { toast } : {}), ...(renderToken ? { renderToken } : {}) };
    } catch (error) {
      this.deps.log('warn', `[decision-board] task board callback render failed: ${error instanceof Error ? error.message : String(error)}`);
      return { toast: fallbackToast ?? { type: 'warning', content: CARD_TOASTS[this.deps.locale()].unavailable } };
    }
  }

  private taskBoardErrorText(error: unknown): string {
    const en = this.deps.locale() === 'en';
    if (!(error instanceof BoardError)) return en ? 'Action failed; refresh and try again' : '操作失败，请刷新后重试';
    if (!en) return error.message;
    const messages: Record<string, string> = {
      item_not_found: 'This item no longer exists; returned to the latest board',
      batch_not_found: 'This batch no longer exists',
      card_stale: 'The item changed; review the latest card and try again',
      item_changed: 'The item changed; review the latest card and try again',
      draft_outdated: 'The question or state changed; your text was archived instead of overwriting the new round',
      draft_changed: 'The draft changed elsewhere; refresh before submitting',
      draft_missing: 'The draft is no longer there; refresh before submitting',
      request_id_reused: 'This submission key was already used for different content',
      nothing_to_submit: 'Choose an option or write an instruction first',
      unknown_choice: 'The selected option is no longer available',
      item_ended: 'This item has already ended',
      not_steward: 'The steward is not enabled',
    };
    return messages[error.code] ?? 'The action was rejected; refresh and review the latest state';
  }

  private taskBoardCloseItem(value: Record<string, unknown>): BoardItem {
    const seq = typeof value.seq === 'number' && Number.isSafeInteger(value.seq) && value.seq > 0 ? value.seq : NaN;
    if (!Number.isSafeInteger(seq)) throw new BoardError('item_not_found', '事项编号无效');
    const item = this.store().getItem(this.appId, seq);
    if (!item) throw new BoardError('item_not_found', `没有 #${seq}`);
    if (value.rev !== item.rev) throw new BoardError('item_changed', `#${seq} 已更新，请按最新卡片操作`);
    return item;
  }

  private taskBoardNonce(value: unknown): string {
    if (typeof value !== 'string' || !/^[A-Za-z0-9-]{8,64}$/.test(value)) throw new BoardError('invalid_nonce', '提交标识无效');
    return value;
  }

  private taskBoardChoiceValue(value: Record<string, unknown>, formValue: unknown): string | undefined {
    const fromForm = taskBoardFormString(formValue, TASK_BOARD_CHOICE_FIELD, 8).trim();
    const raw = fromForm || (typeof value.choice === 'string' ? value.choice.trim() : '');
    if (!raw) return undefined;
    if (!/^[A-Za-z0-9]{1,8}$/.test(raw)) throw new BoardError('unknown_choice', '这个选项已经不存在');
    return raw;
  }

  private taskBoardInteractive(click: BoardCardClick, actor: string): BoardCardClickResult {
    const board = this.taskBoardCard!;
    const v = click.value;
    const en = this.deps.locale() === 'en';
    if (TASK_BOARD_NAVIGATION_KINDS.has(String(v.kind))) {
      if (v.kind === 'detail') {
        const seq = typeof v.seq === 'number' && Number.isSafeInteger(v.seq) && v.seq > 0 ? v.seq : NaN;
        const item = Number.isSafeInteger(seq) ? this.store().getItem(this.appId, seq) : undefined;
        if (!item) throw new BoardError('item_not_found', '这一项已经不在看板上了');
        if (!board.applyNavigation(click.messageId ?? '', v, click.formValue)) throw new BoardError('invalid_action', '无效的卡片操作');
        this.markSeen(seq);
      } else if (!board.applyNavigation(click.messageId ?? '', v, click.formValue)) {
        throw new BoardError('invalid_action', '无效的卡片操作');
      }
      return this.taskBoardResponse(click, v.kind === 'refresh' ? { type: 'info', content: en ? 'Board refreshed' : '看板已刷新' } : undefined);
    }

    if (v.kind === 'submit_item') {
      const seq = typeof v.seq === 'number' && Number.isSafeInteger(v.seq) && v.seq > 0 ? v.seq : NaN;
      if (!Number.isSafeInteger(seq)) throw new BoardError('item_not_found', '事项编号无效');
      const text = taskBoardFormString(click.formValue, TASK_BOARD_TEXT_FIELD, TASK_BOARD_TEXT_MAX_CHARS);
      const choice = this.taskBoardChoiceValue(v, click.formValue);
      if (!choice && !text.trim()) throw new BoardError('nothing_to_submit', '要选一个选项或写一句说明');
      const nonce = this.taskBoardNonce(v.nonce);
      const submitted = this.store().submitCard(this.appId, {
        seq, ...(choice ? { choice } : {}), text, submitter: actor, nonce: `task-board:${nonce}`,
        verify: current => {
          // submitSingle looks up an existing nonce before entering this callback. Exact transport
          // duplicates therefore stay idempotent even after the live item has moved on or ended.
          if (current.state === 'done' || current.state === 'closed') throw new BoardError('item_ended', `#${seq} 已结束`);
          if (current.rev !== v.rev) throw new BoardError('item_changed', `#${seq} 已更新，请按最新卡片操作`);
          if (decisionAskKey(current) !== v.ask) throw new BoardError('card_stale', '待拍板内容已变化');
          if (choice && !current.options.some(option => option.key === choice)) {
            throw new BoardError('unknown_choice', '这个选项已经不存在');
          }
          if (choice && current.state !== 'decide' && current.state !== 'accept') {
            throw new BoardError('choice_not_deciding', '这一项现在不能选选项，请只提交文字说明');
          }
        },
      });
      // Always retire a consumed action identity, including a duplicate with mismatched content:
      // the error card must offer a fresh nonce instead of poisoning the next intentional instruction.
      board.noteItemSubmitted(click.messageId ?? '', nonce);
      if (submitted.duplicate && (submitted.decision.seq !== seq
        || (submitted.decision.choice ?? undefined) !== choice || submitted.decision.text !== text)) {
        throw new BoardError('request_id_reused', '这个提交标识已经用于别的内容');
      }
      if (!submitted.duplicate) this.syncCard(seq);
      const toast = { type: 'success' as const, content: en ? `Batch #${submitted.batch.id} created; delivering` : `批次 #${submitted.batch.id} 已建立，正在投递` };
      return {
        ...this.taskBoardResponse(click, toast),
        deliver: async () => {
          if (this.taskBoardDispatchInFlightElsewhere(submitted.batch.id)) return;
          await this.retryStuckBatch(submitted.batch.id);
        },
      };
    }

    if (v.kind === 'submit_drafts') {
      const nonce = this.taskBoardNonce(v.nonce);
      const nonceKey = `task-board:${nonce}`;
      const existing = this.store().batchByNonce(this.appId, nonceKey);
      let res: ReturnType<DecisionBoardStore['submit']>;
      if (existing) {
        // A transport retry arrives after the first attempt consumed the drafts. Return that batch, not nothing_to_submit.
        res = { batch: existing, decisions: this.store().batchDecisions(this.appId, existing.id), duplicate: true };
      } else {
        this.reconcileDrafts({ strict: true });
        const drafts = this.store().listDrafts(this.appId, 'owner');
        if (!drafts.length) throw new BoardError('nothing_to_submit', '没有要提交的草稿');
        if (v.drafts !== taskBoardDraftFingerprint(drafts)) throw new BoardError('draft_changed', '草稿已变化，请按最新卡片确认');
        res = this.prepareSubmission({
          author: 'owner', submitter: actor, nonce: nonceKey,
          items: drafts.map(draft => ({ seq: draft.seq, draftUpdatedAt: draft.updatedAt,
            contentHash: boardDraftContentFingerprint(draft) })),
        });
      }
      board.noteBatchSubmitted(click.messageId ?? '', nonce);
      const toast = { type: 'success' as const, content: en ? `Batch #${res.batch.id} created; delivering` : `批次 #${res.batch.id} 已建立，正在投递` };
      return {
        ...this.taskBoardResponse(click, toast),
        deliver: async () => {
          // The dispatch may be live on another replica. Never turn it into failed from this
          // process merely for an acknowledgement retry; startup/manual reconciliation owns that decision.
          if (this.taskBoardDispatchInFlightElsewhere(res.batch.id)) return;
          await this.settlePreparedSubmission(res);
        },
      };
    }

    if (v.kind === 'redeliver') {
      const batchId = typeof v.batchId === 'number' && Number.isSafeInteger(v.batchId) && v.batchId > 0 ? v.batchId : NaN;
      if (!Number.isSafeInteger(batchId)) throw new BoardError('batch_not_found', '批次编号无效');
      if (!this.store().getBatch(this.appId, batchId)) throw new BoardError('batch_not_found', `没有批次 #${batchId}`);
      return {
        ...this.taskBoardResponse(click, { type: 'info', content: en ? `Redelivering batch #${batchId}` : `正在重新投递批次 #${batchId}` }),
        deliver: async () => { await this.redeliver(batchId); },
      };
    }

    if (v.kind === 'close') {
      const item = this.taskBoardCloseItem(v);
      const reason = taskBoardFormString(click.formValue, TASK_BOARD_CLOSE_REASON_FIELD, TASK_BOARD_CLOSE_REASON_MAX_CHARS).trim();
      const closeChildren = v.closeChildren === true;
      if (closeChildren && (typeof v.closeTree !== 'string' || !/^[a-f0-9]{64}$/.test(v.closeTree))) {
        throw new BoardError('invalid_close_tree', '级联关闭缺少确认时的子任务范围');
      }
      this.closeInChat(item.seq, item.rev, actor, {
        ...(reason ? { reason } : {}), closeChildren,
        ...(closeChildren ? { expectedTree: v.closeTree as string } : {}),
      });
      board.noteClosed(click.messageId ?? '');
      return this.taskBoardResponse(click, { type: 'success', content: en ? 'Item closed' : '事项已关闭' });
    }
    throw new BoardError('invalid_action', '无效的卡片操作');
  }

  private taskBoardDone(click: BoardCardClick, actor: string): BoardCardClickResult {
    const v = click.value;
    let changedSeqs: number[];
    if (v.kind === 'task_done') {
      const seq = typeof v.seq === 'number' ? v.seq : typeof v.seq === 'string' && /^\d{1,9}$/.test(v.seq) ? Number(v.seq) : NaN;
      if (!Number.isSafeInteger(seq) || seq <= 0) return { toast: { type: 'warning', content: CARD_TOASTS[this.deps.locale()].unavailable } };
      const cascade = v.cascade === true || v.cascade === 'true';
      if (cascade) {
        changedSeqs = this.store().finishTasksFromCard(this.appId, [seq], actor, undefined, this.deps.locale(), {
          cascadeChildren: true, groupAction: false,
        });
      } else {
        changedSeqs = this.store().finishTaskFromCard(this.appId, seq, actor, undefined, this.deps.locale()) ? [seq] : [];
      }
    } else {
      const rawSeqs = Array.isArray(v.seqs)
        ? v.seqs
        : typeof v.seqs === 'string' && v.seqs.trim() ? v.seqs.split(',') : undefined;
      if (!rawSeqs || rawSeqs.length === 0 || rawSeqs.length > MAX_TASK_BOARD_GROUP_DONE_SEQS) {
        return { toast: { type: 'warning', content: CARD_TOASTS[this.deps.locale()].unavailable } };
      }
      const parsedSeqs: number[] = [];
      for (const entry of rawSeqs) {
        const n = typeof entry === 'number' ? entry
          : typeof entry === 'string' && /^\d{1,9}$/.test(entry.trim()) ? Number(entry.trim()) : NaN;
        if (!Number.isSafeInteger(n) || n <= 0) return { toast: { type: 'warning', content: CARD_TOASTS[this.deps.locale()].unavailable } };
        parsedSeqs.push(n);
      }
      const originThread = typeof v.origin === 'string' ? parseBoardThreadRef(v.origin)?.ref : undefined;
      if (!originThread) return { toast: { type: 'warning', content: CARD_TOASTS[this.deps.locale()].unavailable } };
      changedSeqs = this.store().finishTasksFromCard(this.appId, parsedSeqs, actor, undefined, this.deps.locale(), {
        cascadeChildren: true, groupAction: true, originThread, stewardChatId: this.deps.steward()?.chatId,
      });
    }
    const changed = changedSeqs.length > 0;
    const success = { type: 'success' as const, content: this.deps.locale() === 'en' ? 'Marked done' : '已标记完成' };
    const result = this.taskBoardResponse(click, changed ? undefined : { type: 'warning', content: CARD_TOASTS[this.deps.locale()].unavailable }, changed ? success : undefined);
    if (changed) this.syncChangedCards(changedSeqs);
    return result;
  }

  // ─── 自动发现可以关的项 ─────────────────────────────────────────────────

  /**
   * 后台巡检一轮（daemon 定时调用，不调模型）：查 PR 状态 → 在一个写事务里给每一项求提示（只标提示、
   * 记历史，不改状态）→ 有还没通知过的提示就合成一条通知送进管家会话（一轮最多一条）。
   *
   * 只在「自动发现可以关的项」开着、管家群选好、看板库已经存在时跑；同一时间只跑一轮。
   * 通知送不出去（管家会话在开场、投递抛错）时不记「已通知」，下一轮重试；送进 worker 之后
   * 异步失败的回执由 {@link noteDeliveryFailure} 撤销「已通知」。
   */
  async sweepHints(now = Date.now()): Promise<{ marked: number; cleared: number; notified: number } | undefined> {
    const steward = this.deps.steward();
    if (!stewardCloseHintsOn(steward)) return undefined;
    // 没用过看板的 bot 不为巡检建库。
    if (!this.storeRef && !existsSync(decisionBoardDbPath(this.deps.dataDir))) return undefined;
    if (this.sweeping) return undefined;
    this.sweeping = true;
    let pending: Array<{ seq: number; title: string; hint: BoardHint }> = [];
    let summary: { marked: number; cleared: number };
    let at: number;
    try {
      const store = this.store();
      const app = this.appId;
      const refs = store.hintPrRefs(app);
      const batch = refs.length > HINT_PR_LOOKUPS_PER_ROUND
        ? Array.from({ length: HINT_PR_LOOKUPS_PER_ROUND }, (_, i) => refs[(this.prCursor + i) % refs.length]!)
        : refs;
      if (refs.length > HINT_PR_LOOKUPS_PER_ROUND) {
        this.prCursor = (this.prCursor + HINT_PR_LOOKUPS_PER_ROUND) % refs.length;
        this.deps.log('info', `[decision-board] hint sweep: ${refs.length} PRs, checking ${HINT_PR_LOOKUPS_PER_ROUND} this round (rotating)`);
      }
      for (const ref of batch) {
        let state: PrMergeState | undefined;
        try {
          state = await this.deps.prState?.(ref);
        } catch (error) {
          this.deps.log('warn', `[decision-board] hint sweep: PR ${ref} lookup failed (${error instanceof Error ? error.message : String(error)})`);
        }
        if (state) this.prKnown.set(ref, state);
      }
      // 查 PR 期间开关可能被关掉：关了就不再写。
      if (!stewardCloseHintsOn(this.deps.steward())) return undefined;
      // 查 PR 可能花了一阵：提示时间和历史按查完的时间记，不早于期间管家的改动。
      at = Math.max(now, Date.now());
      const locale = this.deps.locale();
      const result = store.sweepHints(app, { now: at, locale, prState: ref => this.prKnown.get(ref) }, at);
      pending = result.pending;
      summary = { marked: result.marked, cleared: result.cleared };
    } finally {
      this.sweeping = false;
    }
    let notified = 0;
    if (pending.length) {
      const locale = this.deps.locale();
      const entries: HintNoticeEntry[] = pending.map(p => {
        const links = this.itemLinks(p.seq);
        const link = links.appLink ?? links.url;
        return { seq: p.seq, title: p.title, hint: p.hint, ...(link ? { link } : {}) };
      });
      notified = await this.deliverHintNotice(pending.map(p => ({ seq: p.seq, key: p.hint.key })), at, locale, {
        channel: 'hint',
        prompt: formatHintPrompt(entries, locale),
        notice: formatHintNotice(entries, locale),
        card: formatHintNoticeCard(entries, locale),
      });
    }
    if (summary.marked || summary.cleared || notified) {
      this.deps.log('info', `[decision-board] hint sweep: marked ${summary.marked}, cleared ${summary.cleared}, notified ${notified}`);
    }
    return { ...summary, notified };
  }

  /** 还没到自动投递上限的那些 key（超过上限的保持「已通知」，不再自动发）。 */
  private retryable(entries: ReadonlyArray<{ seq: number; key: string }>): Array<{ seq: number; key: string }> {
    return entries.filter(e => (this.hintAttempts.get(`${e.seq}:${e.key}`) ?? 0) < HINT_NOTICE_MAX_ATTEMPTS);
  }

  /**
   * 把一轮提示（巡检的关闭 / 推进提示，或子任务提醒）合成一条送进管家会话。两类各记各的「已通知」。
   */
  private async deliverHintNotice(
    keys: Array<{ seq: number; key: string; chat?: string }>,
    round: number,
    locale: Locale,
    content: { channel: NoticeChannel; prompt: string; notice: string; card?: string },
  ): Promise<number> {
    const steward = this.deps.steward();
    if (!stewardReady(steward)) return 0;
    // 上一条通知还在投（deliver 卡住）：这轮不再叠一条，留到下一轮。
    if (this.noticeInFlight) return 0;
    this.noticeInFlight = true;
    const store = this.store();
    const mark = (entries: Array<{ seq: number; key: string }>) => content.channel === 'task'
      ? store.markTaskNotified(this.appId, entries) : store.markHintsNotified(this.appId, entries);
    const unmark = (entries: Array<{ seq: number; key: string }>) => content.channel === 'task'
      ? store.unmarkTaskNotified(this.appId, entries) : store.unmarkHintsNotified(this.appId, entries);
    try {
      const plain = keys.map(k => ({ seq: k.seq, key: k.key }));
      for (const k of plain) this.hintAttempts.set(`${k.seq}:${k.key}`, (this.hintAttempts.get(`${k.seq}:${k.key}`) ?? 0) + 1);
      while (this.hintAttempts.size > 512) this.hintAttempts.delete(this.hintAttempts.keys().next().value!);
      const turnId = formatHintTurnId(this.appId, round);
      // 先记「已通知」再投：deliver() 里进程死掉时宁可漏一次（看板上的提示还在），也不重复刷屏；
      // deliver() 明确失败就撤销（没到次数上限的），下一轮重试。
      mark(plain);
      this.hintRounds.set(turnId, { channel: content.channel, keys: plain, chats: [...new Set(keys.flatMap(k => (k.chat ? [k.chat] : [])))] });
      while (this.hintRounds.size > 16) this.hintRounds.delete(this.hintRounds.keys().next().value!);
      try {
        await this.deps.deliver({
          turnId,
          prompt: content.prompt,
          // 子任务提醒是给管家会话消费的核对输入，看板本身已经记录了同一份结果。
          // 再往主人私聊顶部投一条横幅/卡片只会把真正的交办和结论顶下去，所以这一类
          // 只投提示、不投可见回显；巡检的关闭/推进提示仍照原样可见。
          announcement: content.channel === 'task'
            ? { texts: [], images: [] }
            : { texts: splitEchoText(content.notice), images: [], ...(content.card ? { card: content.card } : {}) },
          attachments: [],
          chatId: steward.chatId,
          sessionTitle: locale === 'en' ? 'Steward' : '管家',
        });
      } catch (error) {
        this.hintRounds.delete(turnId);
        const retry = this.retryable(plain);
        unmark(retry);
        this.deps.log('warn', `[decision-board] hint notice ${turnId} delivery failed: ${error instanceof Error ? error.message : String(error)}`
          + (retry.length < plain.length ? `; ${plain.length - retry.length} hint(s) reached ${HINT_NOTICE_MAX_ATTEMPTS} attempts, not retrying` : ''));
        return 0;
      }
      return plain.length;
    } finally {
      this.noticeInFlight = false;
    }
  }

  /** 同一批次同时只投一次；投完返回最新的批次状态（失败不抛，记在批次上）。 */
  deliverBatch(batchId: number): Promise<BoardBatch> {
    const inflight = this.delivering.get(batchId);
    if (inflight) return inflight;
    const run = this.deliveryChain.catch(() => undefined).then(() => this.deliverBatchOnce(batchId)).finally(() => {
      this.delivering.delete(batchId);
      this.syncBatchCards(batchId);
    });
    this.delivering.set(batchId, run);
    this.deliveryChain = run;
    return run;
  }

  private async deliverBatchOnce(batchId: number): Promise<BoardBatch> {
    const store = this.store();
    const app = this.appId;
    const batch = store.getBatch(app, batchId);
    if (!batch) throw new BoardError('batch_not_found', `没有批次 #${batchId}`);
    if (batch.delivery === 'delivered') return batch;
    if (batch.delivery === 'dispatched') return this.settleInterruptedBatch(store, batch);
    const steward = this.deps.steward();
    if (!steward?.enabled) {
      store.markBatchFailed(app, batchId, 'steward_disabled');
      return store.getBatch(app, batchId)!;
    }
    if (!steward.chatId) {
      store.markBatchFailed(app, batchId, 'steward_chat_missing');
      return store.getBatch(app, batchId)!;
    }
    // 提交人名字要查通讯录（可能要等）：放在落 dispatched、读覆盖标记之前，读完到交给 deliver 之间不再等别的。
    const ownerName = batch.authorName || await this.deps.ownerName().catch(() => undefined);
    // 查通讯录期间批次状态或管家配置可能已变更：落 attempt / dispatched 之前复检最新状态，避免向已停用管家或旧群误投递。
    const liveBatch = store.getBatch(app, batchId);
    if (!liveBatch) throw new BoardError('batch_not_found', `没有批次 #${batchId}`);
    if (liveBatch.delivery === 'delivered') return liveBatch;
    if (liveBatch.delivery === 'dispatched') return this.settleInterruptedBatch(store, liveBatch);
    const liveSteward = this.deps.steward();
    if (!liveSteward?.enabled) {
      store.markBatchFailed(app, batchId, 'steward_disabled');
      return store.getBatch(app, batchId)!;
    }
    if (!liveSteward.chatId) {
      store.markBatchFailed(app, batchId, 'steward_chat_missing');
      return store.getBatch(app, batchId)!;
    }
    const ownerOpenId = this.deps.ownerOpenId();
    const effectiveOwnerName = liveBatch.authorName || ownerName;
    store.markBatchAttempt(app, batchId);
    // 稳定回合 id + dispatched 在【调用 deliver 之前】落盘：deliver() 内部要发横幅、走
    // 会话锁、把输入交给 worker，其中任何一步后进程死亡，重启都只能看到「结果未知」的
    // dispatched，由 settleInterruptedBatch 退回 failed 让人重投（绝不假设成功静默丢消息）。
    const turnId = formatBoardTurnId(app, batchId);
    store.markBatchDispatched(app, batchId, turnId);
    const locale = this.deps.locale();
    const decisions = store.batchDecisions(app, batchId);
    const attachments: LarkAttachment[] = [];
    const dir = this.deps.batchAttachmentsDir(batchId);
    const entries = decisions.map(d => {
      const item = store.getItem(app, d.seq);
      const links = this.itemLinks(d.seq);
      const itemLink = links.appLink ?? links.url;
      // 排队期间管家改了问题或选项：同一个选项键可能换了意思，不附现在的原文、不标推荐。
      const optionsChanged = !!item && !!d.choice && !!d.askKey && d.askKey !== decisionAskKey(item);
      const option = optionsChanged ? undefined : item?.options.find(o => o.key === d.choice);
      const chat = item ? this.chatState(item, store.links(app, d.seq)).mainChat : undefined;
      for (const fid of d.fileIds) {
        const found = store.getFile(app, fid);
        if (!found) continue;
        try {
          mkdirSync(dir, { recursive: true, mode: 0o700 });
          const name = `${String(d.seq).padStart(3, '0')}-${attachments.length + 1}-${found.file.name}`;
          const target = join(dir, name);
          copyFileSync(found.path, target);
          attachments.push({ type: 'image', path: target, name, mimeType: found.file.mime });
        } catch (error) {
          this.deps.log('warn', `[decision-board] batch #${batchId}: copy image ${fid} failed (${error instanceof Error ? error.message : String(error)})`);
        }
      }
      return {
        seq: d.seq,
        title: item?.title ?? `#${d.seq}`,
        state: item?.state ?? 'active',
        ...(item?.stage ? { stage: item.stage } : {}),
        ...(d.choice ? { choice: d.choice } : {}),
        ...(option ? { choiceLabel: option.label } : {}),
        recommended: !optionsChanged && !!d.choice && item?.recommend === d.choice,
        ...(optionsChanged ? { optionsChanged: true } : {}),
        ...(liveBatch.source ? { source: liveBatch.source } : {}),
        ...(() => {
          const detail = store.supersededDetail(app, batchId, d.seq);
          const settled = detail.filter(x => x.settled).map(x => x.batchId);
          const open = detail.filter(x => !x.settled).map(x => x.batchId);
          return { ...(settled.length ? { supersedes: settled } : {}), ...(open.length ? { supersedesPending: open } : {}) };
        })(),
        ...(d.supersededBy !== undefined ? { supersededBy: d.supersededBy } : {}),
        text: d.text,
        fileCount: d.fileIds.length,
        ...(itemLink ? { link: itemLink } : {}),
        ...(chat?.url ? { primaryChat: { text: chat.text, url: chat.url } } : {}),
      };
    });
    const prompt = formatBatchMessage({
      batchId,
      authorName: effectiveOwnerName || 'owner',
      createdAt: liveBatch.createdAt,
      entries,
      locale,
      timeZone: this.deps.timeZone(),
    });
    let sessionId: string | undefined;
    try {
      const echo = {
        header: this.deps.banner({ batchId, count: decisions.length, locale }),
        entries,
        locale,
      };
      const echoTexts = splitEchoText(formatBatchEcho(echo));
      // 长说明不截断：卡片放不下时完整沿用既有纯文本拆条。
      const echoCard = echoTexts.length === 1 ? formatBatchEchoCard(echo) : undefined;
      const res = await this.deps.deliver({
        turnId,
        prompt,
        announcement: {
          // 群里看到的就是 owner 提交的内容：与批次消息同一份逐项文本，不带给管家的执行指令。
          texts: echoTexts,
          images: attachments,
          ...(echoCard ? { card: echoCard } : {}),
        },
        attachments,
        ...(ownerOpenId ? { ownerOpenId } : {}),
        ...(effectiveOwnerName ? { ownerName: effectiveOwnerName } : {}),
        chatId: liveSteward.chatId,
        sessionTitle: locale === 'en' ? 'Steward' : '管家',
      });
      sessionId = res.sessionId;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.deps.log('warn', `[decision-board] batch #${batchId} delivery failed: ${message}`);
      store.markBatchFailed(app, batchId, message);
      return store.getBatch(app, batchId)!;
    }
    // deliver() 成功返回才落终态。失败回执可能在 resolve 前先到（worker 权威判定），那时
    // 批次已是 failed，markBatchDelivered 返回 false 不覆盖；失败原因对 owner 可见、可重投。
    if (!store.markBatchDelivered(app, batchId, { sessionId, turnId })) {
      this.deps.log('warn', `[decision-board] batch #${batchId} deliver() resolved but a worker failure receipt marked it failed first; keeping failed`);
    }
    return store.getBatch(app, batchId)!;
  }
}

/**
 * 这次写入要不要（在还没有卡片时）发新卡：刚进入待拍板（含新建即待拍板），或待拍板的问题 / 选项 /
 * 推荐变了。只改进展、阶段这类字段不发新卡（已有卡片照样原地刷新）。
 */
function askChanged(before: BoardItem | undefined, after: BoardItem): boolean {
  if (after.state !== 'decide') return false;
  if (!before || before.state !== 'decide') return true;
  return decisionAskKey(before) !== decisionAskKey(after);
}

/** 统一把服务层错误映射成 IPC 响应。 */
export function boardErrorStatus(error: unknown): { status: number; error: string; message: string } {
  if (error instanceof BoardError) {
    const status = error.code === 'not_steward' ? 409
      : error.code === 'file_too_large' ? 413
      : error.code === 'staging_full' ? 507
      : error.code === 'item_not_found' || error.code === 'batch_not_found' ? 404
        : error.code === 'storage_unavailable' ? 503
          : error.code === 'draft_changed' || error.code === 'draft_missing' || error.code === 'draft_outdated' || error.code === 'key_conflict'
            || error.code === 'choice_not_deciding'
            || error.code === 'item_ended' || error.code === 'item_changed' || error.code === 'item_not_deciding'
            || error.code === 'item_not_awaiting' || error.code === 'ask_changed'
            || error.code === 'request_id_reused' ? 409
            : 400;
    return { status, error: error.code, message: error.message };
  }
  return { status: 500, error: 'internal', message: error instanceof Error ? error.message : String(error) };
}
