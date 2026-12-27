/**
 * 会话归属卡（bots.json `sessionTag`，opt-in）。
 *
 * 新会话首次 spawn worker 时，跑 bot 配置的 optionsCommand 取「这个会话属于哪一项」
 * 的候选，在会话里发一张卡；用户每改一次（一级 / 二级 / 开关 / 清空），就把完整的
 * 当前选择交给 submitCommand。botmux 不理解选项含义——需求、Jira、项目都由外部命令
 * 决定。未配置时零行为变化。
 *
 * 命令执行沿用 hook 契约（hook-runner.runJsonStdinCommand）：无 shell、最小 env、
 * payload JSON 走 stdin、超时杀进程组。options 命令失败 / 超时 / 输出不合法时只
 * 告警、不发卡，绝不阻塞或打断会话启动。
 *
 * 持久化：卡片 id、选项快照、当前选择存在 Session.sessionTag 上——存在即「已发过」，
 * daemon 重启或重新 spawn 不再重发；回调直接用快照重绘，不再跑慢命令。
 */
import { randomBytes } from 'node:crypto';
import type { Session } from '../types.js';
import { sessionAnchorId, type DaemonSession } from '../core/types.js';
import { getBot } from '../bot-registry.js';
import { localeForBot, t, type Locale } from '../i18n/index.js';
import { buildSessionTagCard } from '../im/lark/card-builder.js';
import { MessageUpdateExpiredError, MessageWithdrawnError, updateMessage } from '../im/lark/client.js';
import { logger } from '../utils/logger.js';
import { runJsonStdinCommand, waitForProcessGroupGone } from './hook-runner.js';
import * as sessionStore from './session-store.js';
import {
  SESSION_TAG_CHILD_ACTION,
  SESSION_TAG_CLEAR_VALUE,
  SESSION_TAG_DEFAULT_TIMEOUT_MS,
  SESSION_TAG_PICK_ACTION,
  SESSION_TAG_TOGGLE_ACTION,
  sessionTagSyncStatus,
  type SessionTagChoice,
  type SessionTagConfig,
  type SessionTagOption,
  type SessionTagOptions,
  type SessionTagReadSnapshot,
  type SessionTagSelection,
  type SessionTagState,
  type SessionTagToggle,
} from './session-tag-config.js';

/**
 * 卡片体积上限。只有一级列表 + 当前一级项的 children 会进卡片，按上限算最坏约
 * 40KB，离 Lark ~80KB 卡片上限留足余量；快照也跟着会话行落盘，所以同样要封顶。
 */
export const SESSION_TAG_LIMITS = {
  options: 60,
  childrenPerOption: 40,
  totalChildren: 400,
  toggles: 6,
  textChars: 60,
  valueChars: 64,
  titleChars: 60,
  noteChars: 200,
} as const;

/**
 * optionsCommand 的 stdout 捕获上限（字符）。parser 声明的协议形状取满时
 * （60 个一级项 + 400 个子项，text/value 取满长度）合法 JSON 约 68K 字符；
 * 通用 hook 默认 64K 捕获会让同一合法文档因 pipe 分块边界被截断而不发卡。
 * 这里给覆盖声明上限的有界值（200K，单次新会话 spawn 一条 options 命令），
 * 既保证分块无关，又不无限缓冲 provider 输出。
 */
export const SESSION_TAG_OPTIONS_STDOUT_LIMIT = 200_000;

export const SESSION_TAG_ACTIONS: ReadonlySet<string> = new Set([
  SESSION_TAG_PICK_ACTION,
  SESSION_TAG_CHILD_ACTION,
  SESSION_TAG_TOGGLE_ACTION,
]);

// ─── provider 输出解析 ──────────────────────────────────────────────────────

function clipText(v: unknown, max: number, keepIndent = false): string | undefined {
  if (typeof v !== 'string') return undefined;
  // 全角空格（U+3000）开头的缩进是 provider 表达层级的方式（二级下拉里的子子项），
  // 下拉是 plain_text、会原样显示它；普通空白照旧折叠。
  const indent = keepIndent ? (/^\u3000+/.exec(v)?.[0] ?? '') : '';
  const s = v.replace(/\s+/g, ' ').trim();
  if (!s) return undefined;
  const out = indent + s;
  return out.length > max ? `${out.slice(0, max - 1)}…` : out;
}

/** value 是身份，截断会把两个不同的值变成同一个——超长直接丢弃该项。 */
function cleanValue(v: unknown): string | undefined {
  if (typeof v !== 'string' || !v.trim() || v.length > SESSION_TAG_LIMITS.valueChars) return undefined;
  if (v === SESSION_TAG_CLEAR_VALUE) return undefined;
  return v;
}

/**
 * Provider 输出不可信：toggle key 会被用作 `Record<string, boolean>` 的键，
 * `__proto__` / `prototype` / `constructor` 这类 prototype-special key 经成员
 * 赋值不会建立 own property，会破坏选择状态与卡片一致性，直接拒绝该开关。
 */
function isUnsafeRecordKey(key: string): boolean {
  return key === '__proto__' || key === 'prototype' || key === 'constructor';
}

function parseChoice(raw: unknown, keepIndent = false): SessionTagChoice | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const rec = raw as Record<string, unknown>;
  const value = cleanValue(rec.value);
  const text = clipText(rec.text, SESSION_TAG_LIMITS.textChars, keepIndent);
  return value && text ? { value, text } : undefined;
}

/**
 * 解析 optionsCommand 的 stdout。整段必须是一个 JSON 对象，且至少有一个合法的
 * 一级选项；否则返回 null（调用方不发卡）。非法条目逐个丢弃，超量截断。
 */
export function parseSessionTagOptions(stdout: string | undefined): SessionTagOptions | null {
  const text = stdout?.trim();
  if (!text || !text.startsWith('{')) return null;
  let parsed: unknown;
  try { parsed = JSON.parse(text); } catch { return null; }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const rec = parsed as Record<string, unknown>;
  if (!Array.isArray(rec.options)) return null;

  const options: SessionTagOption[] = [];
  const seen = new Set<string>();
  let childBudget: number = SESSION_TAG_LIMITS.totalChildren;
  for (const item of rec.options) {
    if (options.length >= SESSION_TAG_LIMITS.options) break;
    const choice = parseChoice(item);
    if (!choice || seen.has(choice.value)) continue;
    seen.add(choice.value);
    const option: SessionTagOption = { ...choice };
    const itemRec = item as Record<string, unknown>;
    if (itemRec.recommended === true) option.recommended = true;
    if (Array.isArray(itemRec.children)) {
      const children: SessionTagChoice[] = [];
      const seenChild = new Set<string>();
      for (const child of itemRec.children) {
        if (children.length >= SESSION_TAG_LIMITS.childrenPerOption || childBudget <= 0) break;
        const c = parseChoice(child, true);
        if (!c || seenChild.has(c.value)) continue;
        seenChild.add(c.value);
        children.push(c);
        childBudget--;
      }
      if (children.length > 0) option.children = children;
    }
    options.push(option);
  }
  if (options.length === 0) return null;

  const toggles: SessionTagToggle[] = [];
  const seenKeys = new Set<string>();
  if (Array.isArray(rec.toggles)) {
    for (const item of rec.toggles) {
      if (toggles.length >= SESSION_TAG_LIMITS.toggles) break;
      if (!item || typeof item !== 'object') continue;
      const tr = item as Record<string, unknown>;
      const key = cleanValue(tr.key);
      const label = clipText(tr.text, SESSION_TAG_LIMITS.textChars);
      if (!key || !label || seenKeys.has(key) || isUnsafeRecordKey(key)) continue;
      seenKeys.add(key);
      toggles.push({ key, text: label, ...(tr.default === true ? { default: true } : {}) });
    }
  }

  const out: SessionTagOptions = { options, toggles };
  const title = clipText(rec.title, SESSION_TAG_LIMITS.titleChars);
  const note = clipText(rec.note, SESSION_TAG_LIMITS.noteChars);
  const placeholder = clipText(rec.placeholder, SESSION_TAG_LIMITS.textChars);
  if (title) out.title = title;
  if (note) out.note = note;
  if (placeholder) out.placeholder = placeholder;
  return out;
}

// ─── payload ────────────────────────────────────────────────────────────────

export function buildSessionTagPayload(
  event: 'options' | 'submit',
  session: Pick<Session, 'sessionId' | 'larkAppId' | 'chatId' | 'rootMessageId' | 'scope' | 'ownerOpenId' | 'title'>,
  workingDir: string,
  extra: { selection?: SessionTagSelection; seq?: number } = {},
): Record<string, unknown> & { event: string } {
  return {
    event,
    session_id: session.sessionId,
    lark_app_id: session.larkAppId ?? '',
    chat_id: session.chatId,
    root_message_id: session.rootMessageId,
    scope: session.scope ?? 'thread',
    owner_open_id: session.ownerOpenId ?? '',
    working_dir: workingDir,
    title: session.title ?? '',
    ...(extra.selection ? { selection: extra.selection, seq: extra.seq ?? 0 } : {}),
  };
}

function cardFor(session: Session, state: SessionTagState, locale?: Locale): string {
  return buildSessionTagCard({
    sessionId: session.sessionId,
    nonce: state.nonce,
    options: state.options,
    selection: state.selection,
    sync: sessionTagSyncStatus(state),
  }, locale);
}

type RunCommand = typeof runJsonStdinCommand;

export interface SessionTagExpectedVersion {
  seq: number;
  nonce: string;
}

type AtomicPersistOptions =
  | {
      mode: 'delete';
      expected: SessionTagExpectedVersion;
      requireEmptyMessageId?: boolean;
    }
  | {
      mode: 'patch';
      nonce: string;
      merge: (current: SessionTagState) => SessionTagState;
    }
  | {
      mode: 'install-draft';
      previous?: { nonce: string; seq: number; messageId: string };
    }
  | {
      mode: 'advance';
      expected: SessionTagExpectedVersion;
    }
  | {
      mode: 'rotate';
    }
  | {
      mode: 'settle';
      jobSeq: number;
      outcome: 'ok' | 'failed';
    };

/** Production writes update only the tag projection on a fresh SQLite row.
 * Test overrides may use an in-memory equivalent; no production path performs
 * a whole-row update from a potentially stale Session object.
 * Returns false only when a conditional delete/patch/install was refused
 * because the durable row had already moved to a newer seq or different nonce. */
function persistSessionTagAtomically(session: Session, options?: AtomicPersistOptions): boolean {
  const next = session.sessionTag ? structuredClone(session.sessionTag) : undefined;
  let applied = true;
  const row = sessionStore.updateSessionTag(session.sessionId, current => {
    if (!options) {
      if (!next) return undefined;
      if (!current) return next;
      if (current.nonce === next.nonce && next.seq >= current.seq) {
        const submittedSeq = Math.max(next.submittedSeq ?? 0, current.submittedSeq ?? 0);
        const merged: SessionTagState = {
          ...next,
          messageId: next.messageId || current.messageId,
          ...(submittedSeq > 0 ? { submittedSeq } : {}),
        };
        if (merged.workingDir === undefined && current.workingDir) merged.workingDir = current.workingDir;
        return merged;
      }
      return next;
    }

    if (options.mode === 'delete') {
      if (!current) return undefined;
      const matchesVersion = current.seq === options.expected.seq && current.nonce === options.expected.nonce;
      const matchesEmptyMessageId = !options.requireEmptyMessageId || current.messageId === '';
      if (!matchesVersion || !matchesEmptyMessageId) {
        applied = false;
        return current;
      }
      return undefined;
    }

    if (options.mode === 'patch') {
      if (!current) {
        applied = false;
        return undefined;
      }
      if (current.nonce !== options.nonce) {
        applied = false;
        return current;
      }
      const merged = options.merge(current);
      if (merged === current) {
        applied = false;
        return current;
      }
      return merged;
    }

    if (options.mode === 'install-draft') {
      if (!next) return current;
      if (!current) return next;
      const matchesPrevious = !!options.previous
        && current.nonce === options.previous.nonce
        && current.seq === options.previous.seq
        && current.messageId === options.previous.messageId;
      if (!matchesPrevious || current.seq > 0 || current.messageId !== '') {
        applied = false;
        return current;
      }
      return next;
    }

    if (options.mode === 'advance') {
      if (!next) return current;
      if (!current) return next;
      if (current.seq !== options.expected.seq || current.nonce !== options.expected.nonce) {
        throw new Error('session tag concurrent modification refused');
      }
      const submittedSeq = Math.max(next.submittedSeq ?? 0, current.submittedSeq ?? 0);
      const merged: SessionTagState = {
        ...next,
        messageId: next.messageId || current.messageId,
        ...(submittedSeq > 0 ? { submittedSeq } : {}),
      };
      if (merged.workingDir === undefined && current.workingDir) merged.workingDir = current.workingDir;
      return merged;
    }

    if (options.mode === 'rotate') {
      if (!next) return current;
      if (!current) return next;
      const submittedSeq = Math.max(next.submittedSeq ?? 0, current.submittedSeq ?? 0);
      const merged: SessionTagState = {
        ...current,
        nonce: next.nonce,
        messageId: '',
        cardExpired: false,
        sentAt: next.sentAt,
        ...(submittedSeq > 0 ? { submittedSeq } : {}),
      };
      delete merged.cardSyncPending;
      return merged;
    }

    // mode === 'settle'
    if (!next) return current;
    if (!current) return next;
    if (current.seq < options.jobSeq) {
      applied = false;
      return current;
    }
    if (options.outcome === 'ok') {
      const merged: SessionTagState = {
        ...current,
        submittedSeq: Math.max(current.submittedSeq ?? 0, options.jobSeq),
      };
      if (merged.failedSeq !== undefined && merged.failedSeq <= options.jobSeq) delete merged.failedSeq;
      return merged;
    }
    if (current.seq !== options.jobSeq || (current.submittedSeq ?? 0) >= options.jobSeq) {
      applied = false;
      return current;
    }
    return { ...current, failedSeq: options.jobSeq };
  });
  if (row.sessionTag) session.sessionTag = structuredClone(row.sessionTag);
  else delete session.sessionTag;
  return applied;
}

function configFor(larkAppId: string): SessionTagConfig | undefined {
  try {
    const cfg = getBot(larkAppId).config.sessionTag;
    return cfg?.enabled === true ? cfg : undefined;
  } catch { return undefined; }
}

// ─── 提交通道 ───────────────────────────────────────────────────────────────

/** 一次改动最多跑几次 submitCommand（含首次），以及两次之间等多久。 */
export const SESSION_TAG_SUBMIT_ATTEMPTS = 3;
const SUBMIT_BACKOFF_MS = [2_000, 8_000] as const;

/** 提交通道对外部世界的依赖；测试替换它们，生产用默认值。 */
export interface SessionTagSubmitEnv {
  run: RunCommand;
  /** 提交结束时按 id 重新找会话：优先活会话对象，避免拿旧对象整行回写。 */
  resolve: (sessionId: string) => Session | undefined;
  persist: (session: Session) => void;
  /** 原地更新卡片（显示 同步中 / 已同步 / 同步失败）。 */
  patchCard: (larkAppId: string, messageId: string, cardJson: string) => Promise<unknown>;
  sleep: (ms: number) => Promise<void>;
  /** Test seam: wait for a quarantined process group to exit. Production uses
   *  the hook-runner group-gone poller. */
  waitGroupGone?: (pgid: number) => Promise<boolean>;
}

const defaultSubmitEnv: SessionTagSubmitEnv = {
  run: (...args) => runJsonStdinCommand(...args),
  resolve: sessionId => sessionStore.getSession(sessionId),
  persist: persistSessionTagAtomically,
  patchCard: (larkAppId, messageId, cardJson) => updateMessage(larkAppId, messageId, cardJson),
  sleep: ms => new Promise(resolve => setTimeout(resolve, ms)),
};

interface SubmitJob {
  /** click = 用户刚在卡上改的；backlog = 重启 / spawn 补交。等名额时 click 先走。 */
  priority: 'click' | 'backlog';
  sessionId: string;
  nonce: string;
  seq: number;
  command: string;
  payload: Record<string, unknown> & { event: string };
  timeoutMs: number;
  env: SessionTagSubmitEnv;
  /** Invoked once after this job's settlement (delivery conclusion is durable).
   *  Used by command-driven clears that must only report success after delivery. */
  onSettled?: (outcome: 'ok' | 'failed' | 'superseded') => void;
  /** Set while this job is queued for a global submit slot. */
  slotWaiter?: SubmitSlotWaiter;
  /** A superseded job handed its already-acquired slot to this one. */
  slotHeld?: boolean;
}

interface SubmitSlotWaiter {
  priority: SubmitJob['priority'];
  resolve: (granted: boolean) => void;
  granted: boolean;
}

interface SubmitLane {
  running: SubmitJob;
  pending?: SubmitJob;
  /** 退避等待中时由 enqueueSubmit 调用：有更新的改动就别再等了。 */
  wake?: () => void;
}

/**
 * 所有会话合起来同时最多跑几条 submitCommand。daemon 恢复时可能一口气补交几百个
 * 会话，不封顶就是几百个并发子进程（各自再起 lark-cli）。
 */
export const SESSION_TAG_SUBMIT_CONCURRENCY = 4;
let submitSlotsInUse = 0;
/** 等名额的队列：用户点击的排在重启补交前面，否则一次恢复几百个会话会让点击干等。 */
const submitSlotWaiters: Record<SubmitJob['priority'], SubmitSlotWaiter[]> = { click: [], backlog: [] };

/** 有空名额就同步占上（不让出事件循环）；否则返回一个可升级/可识别的 waiter。 */
function acquireSubmitSlot(priority: SubmitJob['priority']): {
  waiter?: SubmitSlotWaiter;
  promise?: Promise<boolean>;
} {
  if (submitSlotsInUse < SESSION_TAG_SUBMIT_CONCURRENCY) {
    submitSlotsInUse++;
    return {};
  }
  let resolve!: (granted: boolean) => void;
  const promise = new Promise<boolean>(r => { resolve = r; });
  const waiter: SubmitSlotWaiter = { priority, resolve, granted: false };
  submitSlotWaiters[priority].push(waiter);
  return { waiter, promise };
}

function releaseSubmitSlot(): void {
  const next = submitSlotWaiters.click.shift() ?? submitSlotWaiters.backlog.shift();
  if (next) {
    // 拿到名额的一方由 release 直接转交，计数不变。
    next.granted = true;
    next.resolve(true);
  } else {
    submitSlotsInUse--;
  }
}

/** 同会话的新点击到来时，把仍在 backlog 队列里的旧 waiter 提升到 click
 *  队列。它一旦拿到名额，旧 job 会把名额转交给 pending 的点击，而不是先让
 *  更早的无关 backlog waiter 运行。已 granted 的 waiter 无需移动：旧 job 醒来
 *  后会直接转交。 */
function promoteSubmitSlotWaiter(waiter: SubmitSlotWaiter | undefined): void {
  if (!waiter || waiter.granted || waiter.priority !== 'backlog') return;
  const queue = submitSlotWaiters.backlog;
  const index = queue.indexOf(waiter);
  if (index < 0) return;
  queue.splice(index, 1);
  waiter.priority = 'click';
  submitSlotWaiters.click.push(waiter);
}

/** Remove a waiter that will never be awaited again (lane crash) without
 *  consuming a slot. */
function cancelSubmitSlotWaiter(waiter: SubmitSlotWaiter | undefined): void {
  if (!waiter || waiter.granted) return;
  const queue = submitSlotWaiters[waiter.priority];
  const index = queue.indexOf(waiter);
  if (index >= 0) queue.splice(index, 1);
  waiter.resolve(false);
}

/**
 * 每个会话一条提交通道：同一时刻只跑一条 submitCommand（超时的那条要等进程真的
 * 退出 / 被 SIGKILL 才算结束），跑的期间再改只留最新一条，结束后接着跑它。provider
 * 多半是「读一遍再写」，并发跑会让旧选择后写完、盖掉新选择。
 */
const submitLanes = new Map<string, SubmitLane>();

/**
 * Session-level quarantine: sessionId → pgid of a submit command's process
 * group that survived SIGKILL+cap. After the degraded lane is torn down, a
 * later click creates a fresh lane; its run waits here until the group is
 * observed gone, so the new provider write cannot race the still-writing old
 * group. This is best-effort isolation for manual re-clicks within a single
 * daemon lifetime: a daemon restart clears the map, so it is not a cross-restart
 * guarantee (payload seq dedupe is the backstop). The entry is removed once the
 * group exits.
 */
const groupQuarantine = new Map<string, number>();

/** Read the pending job through a call so TypeScript does not narrow it to
 *  `never` across an `await` that can enqueue a newer job. */
function pendingSubmitJob(lane: SubmitLane): SubmitJob | undefined {
  return lane.pending;
}
/** Idempotently notify a submit job's waiter at most once. */
function notifyJobSettled(job: SubmitJob | undefined, outcome: 'ok' | 'failed' | 'superseded'): void {
  const cb = job?.onSettled;
  if (!cb) return;
  job.onSettled = undefined;
  try {
    cb(outcome);
  } catch (err) {
    logger.warn(`[session-tag:${job.sessionId.slice(0, 8)}] submit onSettled callback threw: ${err instanceof Error ? err.message : String(err)}`);
  }
}

function enqueueSubmit(job: SubmitJob): void {
  const lane = submitLanes.get(job.sessionId);
  if (lane) {
    const sameAs = (other: SubmitJob | undefined) => !!other && other.nonce === job.nonce && other.seq === job.seq;
    if (sameAs(lane.running) || sameAs(lane.pending)) return;
    if (job.priority === 'click') {
      // A click must not sit behind the same session's old backlog job in the
      // global queue. Promote that waiter now; if it is already granted, the
      // old job transfers the slot when it wakes.
      promoteSubmitSlotWaiter(lane.running.slotWaiter);
    }
    const displaced = lane.pending;
    // If the pending job already owns a slot (transferred from a superseded
    // run), carry it to the newest pending job instead of leaking it.
    if (displaced?.slotHeld) {
      job.slotHeld = true;
      displaced.slotHeld = false;
    }
    if (displaced) logger.debug(`[session-tag:${job.sessionId.slice(0, 8)}] submit #${displaced.seq} superseded by #${job.seq}`);
    lane.pending = job;
    if (displaced) notifyJobSettled(displaced, 'superseded');
    lane.wake?.();
    return;
  }
  const fresh: SubmitLane = { running: job };
  submitLanes.set(job.sessionId, fresh);
  void drainSubmitLane(fresh);
}

/**
 * A submit's process group survived SIGKILL, so this lane must not start any
 * later provider run. Settle the newest selection as failed (never delivered),
 * draining clicks that land while persisting, then let the caller tear the lane
 * down. The session quarantine entry is intentionally left in place.
 */
async function failDrainQuarantinedLane(lane: SubmitLane, job: SubmitJob, sessionId: string): Promise<void> {
  // When the helper drains a queued newer job instead of the lane's running job
  // (e.g. a command-driven `/tag clear` whose group survived), the running job's
  // own onSettled would otherwise never fire and the command would wait out its
  // full timeout (P3 review 6174337617). Notify each unsettled job once.
  for (;;) {
    const queued = lane.pending;
    lane.pending = undefined;
    const targetJob = queued ?? job;
    // A slot handed over by a superseded run is never going to be used by this
    // lane; return it before settling so the global concurrency budget does not
    // leak (the pending job may have inherited it just before the degradation).
    if (targetJob.slotHeld) {
      targetJob.slotHeld = false;
      releaseSubmitSlot();
    }
    const latestSeq = targetJob.env.resolve(sessionId)?.sessionTag?.seq ?? targetJob.seq;
    await settleSubmit({ ...targetJob, seq: latestSeq }, 'failed');
    notifyJobSettled(targetJob, 'failed');
    if (queued) notifyJobSettled(job, 'failed');
    if (!lane.pending) return;
  }
}

async function drainSubmitLane(lane: SubmitLane): Promise<void> {
  const sessionId = lane.running.sessionId;
  const tag = `[session-tag:${sessionId.slice(0, 8)}]`;
  let holdingSlot = false;
  const settleOnce = (target: SubmitJob | undefined, outcome: 'ok' | 'failed' | 'superseded'): void => {
    notifyJobSettled(target, outcome);
  };
  try {
    for (;;) {
      const job = lane.running;
      // Session quarantine gate: a previous submit's group survived SIGKILL.
      // Wait for exit evidence before any new provider run for this session.
      const quarantinedPgid = groupQuarantine.get(sessionId);
      if (quarantinedPgid !== undefined) {
        const waitGone = job.env.waitGroupGone ?? waitForProcessGroupGone;
        const gone = await waitGone(quarantinedPgid);
        if (gone) {
          groupQuarantine.delete(sessionId);
        } else {
          // The group is still unkillable after the bounded wait: do not race
          // it. Fail-drain the newest selection (including clicks that landed
          // during the wait) and tear the lane down; the quarantine entry stays
          // so the next click retries the exit wait.
          logger.warn(`${tag} quarantined group ${quarantinedPgid} still alive; failing queued selection without starting`);
          await failDrainQuarantinedLane(lane, job, sessionId);
          break;
        }
      }
      let ok = false;
      let groupStillAlive = false;
      if (job.slotHeld) {
        job.slotHeld = false;
        holdingSlot = true;
      }
      for (let attempt = 1; attempt <= SESSION_TAG_SUBMIT_ATTEMPTS && !lane.pending; attempt++) {
        if (!holdingSlot) {
          const acquisition = acquireSubmitSlot(job.priority);
          job.slotWaiter = acquisition.waiter;
          if (acquisition.promise) {
            const granted = await acquisition.promise;
            job.slotWaiter = undefined;
            if (!granted) break; // cancelled: no slot was acquired
          }
          holdingSlot = true;
        }
        // 等名额期间已被更新的改动取代：把名额直接转交给 pending 的点击，
        // 不再先释放给更早的无关 backlog waiter。
        const pending = pendingSubmitJob(lane);
        if (pending) {
          pending.slotHeld = true;
          holdingSlot = false;
          break;
        }
        try {
          const result = await job.env.run(job.command, job.payload, {
            timeoutMs: job.timeoutMs,
            fireAndForget: true,
            settleAfterExit: true,
          });
          ok = result.ok;
          if (result.processGroupStillAlive) {
            // The timed-out command survived SIGKILL and may still be writing.
            // Retrying would race that write; mark the degraded guarantee and
            // stop the lane below so a queued newer job never starts against it.
            groupStillAlive = true;
            if (result.processGroupId !== undefined) groupQuarantine.set(sessionId, result.processGroupId);
            logger.warn(`${tag} submit #${job.seq} left its process group alive after SIGKILL; lane stops without advancing`);
            break;
          }
          if (!ok) logger.warn(`${tag} submit #${job.seq} attempt ${attempt} failed: ${result.error ?? `code=${result.code}`}`);
        } catch (err) {
          logger.warn(`${tag} submit #${job.seq} attempt ${attempt} crashed: ${err instanceof Error ? err.message : String(err)}`);
        } finally {
          // A click that arrived while the provider was running inherits this
          // slot, so it still runs before unrelated backlog waiters.
          const pending = pendingSubmitJob(lane);
          if (pending) pending.slotHeld = true;
          else releaseSubmitSlot();
          holdingSlot = false;
        }
        if (ok) break;
        if (attempt < SESSION_TAG_SUBMIT_ATTEMPTS && !lane.pending) {
          // 退避期间来了新改动就立刻收手，去跑新的那条。
          const woken = new Promise<void>(resolve => { lane.wake = resolve; });
          await Promise.race([job.env.sleep(SUBMIT_BACKOFF_MS[Math.min(attempt - 1, SUBMIT_BACKOFF_MS.length - 1)]), woken]);
          lane.wake = undefined;
        }
      }
      // The attempt loop can exit with a slot in hand (pending arrived between
      // iterations). Hand it to the pending job or release it.
      if (holdingSlot) {
        const pending = pendingSubmitJob(lane);
        if (pending) pending.slotHeld = true;
        else releaseSubmitSlot();
        holdingSlot = false;
      }
      if (groupStillAlive) {
        // The old group may still be writing, so this lane must not start any
        // queued job. Fail-drain the newest selection instead (never mark it
        // delivered) and stop this lane.
        await failDrainQuarantinedLane(lane, job, sessionId);
        break;
      }
      // 被更新的改动取代时不算失败：接着跑的那条会给出结论。
      const pendingBeforeSettle = pendingSubmitJob(lane);
      const outcome: 'ok' | 'failed' | 'superseded' = ok ? 'ok' : pendingBeforeSettle ? 'superseded' : 'failed';
      await settleSubmit(job, outcome);
      settleOnce(job, outcome);
      const pending = pendingSubmitJob(lane);
      if (!pending) break;
      lane.running = pending;
      lane.pending = undefined;
    }
  } catch (err) {
    logger.warn(`${tag} submit lane crashed: ${err instanceof Error ? err.message : String(err)}`);
    const crashedJob = pendingSubmitJob(lane) ?? lane.running;
    try {
      const latestSeq = crashedJob.env.resolve(sessionId)?.sessionTag?.seq ?? crashedJob.seq;
      await settleSubmit({ ...crashedJob, seq: latestSeq }, 'failed');
    } catch {
      // Best-effort durable failure marker; finally below still releases slots and notifies waiters.
    }
  } finally {
    const waiting = lane.running.slotWaiter;
    lane.running.slotWaiter = undefined;
    if (waiting?.granted) releaseSubmitSlot();
    else cancelSubmitSlotWaiter(waiting);
    if (holdingSlot) {
      holdingSlot = false;
      releaseSubmitSlot();
    }
    if (lane.pending?.slotHeld) {
      lane.pending.slotHeld = false;
      releaseSubmitSlot();
    }
    submitLanes.delete(sessionId);
    settleOnce(lane.running, 'failed');
    const remainingPending = pendingSubmitJob(lane);
    lane.pending = undefined;
    settleOnce(remainingPending, 'failed');
  }
}

function isTerminalCardUpdateError(err: unknown): boolean {
  if (err instanceof MessageUpdateExpiredError || err instanceof MessageWithdrawnError) return true;
  if (!err || typeof err !== 'object') return false;
  const rec = err as { code?: unknown; name?: unknown; response?: { data?: { code?: unknown } } };
  const code = rec.code ?? rec.response?.data?.code;
  return rec.name === 'MessageUpdateExpiredError' || rec.name === 'MessageWithdrawnError'
    || code === 230031 || code === '230031' || code === 230011 || code === '230011';
}

/** Bounded retry for transient card PATCH failures. Terminal card errors are
 * rethrown so the caller can mark the card expired instead of retrying it. */
const CARD_PATCH_ATTEMPTS = 3;
const CARD_PATCH_BACKOFF_MS = [500, 1_500] as const;

type CardPatchAttemptResult = 'patched' | 'failed' | 'superseded';

async function patchCardWithRetry(
  env: Pick<SessionTagSubmitEnv, 'patchCard' | 'sleep'>,
  larkAppId: string,
  messageId: string,
  cardJson: string,
  tag: string,
  isStale: () => boolean,
): Promise<CardPatchAttemptResult> {
  for (let attempt = 1; attempt <= CARD_PATCH_ATTEMPTS; attempt++) {
    if (isStale()) return 'superseded';
    try {
      await env.patchCard(larkAppId, messageId, cardJson);
      return 'patched';
    } catch (err) {
      if (isTerminalCardUpdateError(err)) throw err;
      if (isStale()) return 'superseded';
      const message = err instanceof Error ? err.message : String(err);
      if (attempt >= CARD_PATCH_ATTEMPTS) {
        logger.warn(`${tag} card refresh failed after ${CARD_PATCH_ATTEMPTS} attempts: ${message}`);
        return 'failed';
      }
      logger.warn(`${tag} card refresh attempt ${attempt} failed: ${message}; retrying`);
      await env.sleep(CARD_PATCH_BACKOFF_MS[Math.min(attempt - 1, CARD_PATCH_BACKOFF_MS.length - 1)]);
      if (isStale()) return 'superseded';
    }
  }
  return 'failed';
}

/** A late PATCH failure may only mark the exact card generation it targeted. */
function markCardExpired(
  sessionId: string,
  nonce: string,
  messageId: string,
  env: Pick<SessionTagSubmitEnv, 'resolve' | 'persist'>,
): void {
  let session: Session | undefined;
  let previous: SessionTagState | undefined;
  try {
    session = env.resolve(sessionId);
    const state = session?.sessionTag;
    if (!session || !state || state.nonce !== nonce || state.messageId !== messageId) return;
    previous = state;
    const next: SessionTagState = { ...state, cardExpired: true };
    delete next.cardSyncPending;
    session.sessionTag = next;
    if (env.persist === persistSessionTagAtomically) {
      persistSessionTagAtomically(session, {
        mode: 'patch',
        nonce,
        merge: current => {
          if (current.messageId !== messageId) return current;
          const patched: SessionTagState = { ...current, cardExpired: true };
          delete patched.cardSyncPending;
          return patched;
        },
      });
    } else {
      env.persist(session);
    }
  } catch (err) {
    if (session && previous !== undefined) session.sessionTag = previous;
    logger.warn(`[session-tag:${sessionId.slice(0, 8)}] failed to record expired card: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/** Remember that the provider accepted the change but the visible card still
 * needs a repaint. Only the exact generation/seq that failed is marked. */
function markCardSyncPending(
  sessionId: string,
  seq: number,
  nonce: string,
  messageId: string,
  env: Pick<SessionTagSubmitEnv, 'resolve' | 'persist'>,
): void {
  let session: Session | undefined;
  let previous: SessionTagState | undefined;
  try {
    session = env.resolve(sessionId);
    const state = session?.sessionTag;
    if (!session || !state || state.seq !== seq || state.nonce !== nonce || state.messageId !== messageId) return;
    previous = state;
    session.sessionTag = { ...state, cardSyncPending: true };
    if (env.persist === persistSessionTagAtomically) {
      persistSessionTagAtomically(session, {
        mode: 'patch',
        nonce,
        merge: current => (
          current.seq === seq && current.messageId === messageId
            ? { ...current, cardSyncPending: true }
            : current
        ),
      });
    } else {
      env.persist(session);
    }
  } catch (err) {
    if (session && previous !== undefined) session.sessionTag = previous;
    logger.warn(`[session-tag:${sessionId.slice(0, 8)}] failed to record pending card refresh: ${err instanceof Error ? err.message : String(err)}`);
  }
}

function clearCardSyncPending(
  sessionId: string,
  seq: number,
  nonce: string,
  messageId: string,
  env: Pick<SessionTagSubmitEnv, 'resolve' | 'persist'>,
): void {
  let session: Session | undefined;
  let previous: SessionTagState | undefined;
  try {
    session = env.resolve(sessionId);
    const state = session?.sessionTag;
    if (!session || !state || !state.cardSyncPending
      || state.seq !== seq || state.nonce !== nonce || state.messageId !== messageId) return;
    previous = state;
    const next: SessionTagState = { ...state };
    delete next.cardSyncPending;
    session.sessionTag = next;
    if (env.persist === persistSessionTagAtomically) {
      persistSessionTagAtomically(session, {
        mode: 'patch',
        nonce,
        merge: current => {
          if (!current.cardSyncPending || current.seq !== seq || current.messageId !== messageId) return current;
          const patched: SessionTagState = { ...current };
          delete patched.cardSyncPending;
          return patched;
        },
      });
    } else {
      env.persist(session);
    }
  } catch (err) {
    if (session && previous !== undefined) session.sessionTag = previous;
    logger.warn(`[session-tag:${sessionId.slice(0, 8)}] failed to clear pending card refresh: ${err instanceof Error ? err.message : String(err)}`);
  }
}

// ─── 后台卡片更新通道 ───────────────────────────────────────────────────────
// Every background card PATCH for a session goes through this one lane. The
// lane renders from the *latest* sessionTag at execution time, so an older
// refresh can never land after a newer click's card, and a new trigger during
// a patch simply queues another round. submitLanes stay independent: settle
// only enqueues a redraw and returns, so the two lanes cannot deadlock.

interface CardPatchLane {
  env: SessionTagSubmitEnv;
  /** A trigger arrived while a round was running; drain another round. */
  pending: boolean;
}

const cardPatchLanes = new Map<string, CardPatchLane>();

/** Card version that must stay stable for a PATCH result to count as final. */
function cardVersion(state: SessionTagState | undefined): string {
  if (!state) return '';
  return [
    state.seq,
    state.nonce,
    state.messageId,
    state.submittedSeq ?? '',
    state.failedSeq ?? '',
    state.cardExpired === true ? '1' : '0',
  ].join('\u0000');
}

function requestCardPatch(sessionId: string, env: SessionTagSubmitEnv): void {
  const lane = cardPatchLanes.get(sessionId);
  if (lane) {
    lane.pending = true;
    lane.env = env;
    return;
  }
  const fresh: CardPatchLane = { env, pending: true };
  cardPatchLanes.set(sessionId, fresh);
  void drainCardPatchLane(sessionId, fresh);
}

async function drainCardPatchLane(sessionId: string, lane: CardPatchLane): Promise<void> {
  const tag = `[session-tag:${sessionId.slice(0, 8)}]`;
  try {
    for (;;) {
      lane.pending = false;
      const env = lane.env;
      const session = env.resolve(sessionId);
      const state = session?.sessionTag;
      if (!session || !state || !state.messageId || state.cardExpired === true || !session.larkAppId) {
        if (lane.pending) continue;
        break;
      }
      const version = cardVersion(state);
      const { seq, nonce, messageId } = state;
      const isStale = () => cardVersion(lane.env.resolve(sessionId)?.sessionTag) !== version;
      let terminal = false;
      let patchResult: CardPatchAttemptResult = 'failed';
      try {
        patchResult = await patchCardWithRetry(
          env, session.larkAppId, messageId,
          cardFor(session, state, localeForBot(session.larkAppId)), tag, isStale,
        );
      } catch (err) {
        terminal = true;
        if (isTerminalCardUpdateError(err)) {
          markCardExpired(sessionId, nonce, messageId, env);
        } else {
          logger.warn(`${tag} card refresh failed: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
      if (patchResult === 'patched') {
        clearCardSyncPending(sessionId, seq, nonce, messageId, env);
      } else if (patchResult === 'failed' && !terminal) {
        markCardSyncPending(sessionId, seq, nonce, messageId, env);
      }
      // The rendered card is only final if the state did not move while the
      // PATCH was in flight. Otherwise loop and render the latest state.
      const changed = isStale();
      if (!lane.pending && !changed) break;
    }
  } catch (err) {
    logger.warn(`${tag} card patch lane crashed: ${err instanceof Error ? err.message : String(err)}`);
  } finally {
    cardPatchLanes.delete(sessionId);
  }
}

/** 记下提交结论（submittedSeq / failedSeq 落盘）；结论属于最新一次改动时原地刷新卡片。 */
async function settleSubmit(job: SubmitJob, outcome: 'ok' | 'failed' | 'superseded'): Promise<void> {
  const tag = `[session-tag:${job.sessionId.slice(0, 8)}]`;
  if (outcome === 'ok') logger.debug(`${tag} submit #${job.seq} done`);
  if (outcome === 'superseded') return;
  const session = job.env.resolve(job.sessionId);
  const state = session?.sessionTag;
  if (!session || !state || state.seq < job.seq) return;
  // A newer selection already exists: an older success is still delivery proof,
  // but an older failure must not be stamped onto the current state.
  if (state.seq > job.seq && outcome !== 'ok') return;
  const previous = state;
  const next: SessionTagState = { ...state };
  if (outcome === 'ok') {
    next.submittedSeq = Math.max(state.submittedSeq ?? 0, job.seq);
    if (next.failedSeq !== undefined && next.failedSeq <= job.seq) delete next.failedSeq;
  } else {
    logger.warn(`${tag} submit #${job.seq} gave up after ${SESSION_TAG_SUBMIT_ATTEMPTS} attempts`);
    next.failedSeq = job.seq;
  }
  session.sessionTag = next;
  try {
    if (job.env.persist === persistSessionTagAtomically) {
      const applied = persistSessionTagAtomically(session, {
        mode: 'settle',
        jobSeq: job.seq,
        outcome,
      });
      if (!applied) return;
    } else {
      job.env.persist(session);
    }
  } catch (err) {
    session.sessionTag = previous;
    logger.warn(`${tag} persist after submit failed: ${err instanceof Error ? err.message : String(err)}`);
    return;
  }
  // next.messageId 是从最新活会话解析出的「当前代」卡片 id（resend 已轮换到新卡），
  // 不是 job 发起时的旧 id。同 seq 的成功与失败都必须结算到当前卡：resend 只换可见
  // 卡片，不改变 seq，因此这次失败正是当前选择唯一未送达的结论，不能因 nonce 变化丢弃。
  // 实际 PATCH 交给每 session 的卡片通道：它从最新状态重新渲染并串行写入。
  // Keep the settled object as a fallback so a session that just left the live
  // map can still converge the card it settled on.
  const settledState = session.sessionTag;
  if (!settledState || settledState.seq !== job.seq || !settledState.messageId || !session.larkAppId) return;
  requestCardPatch(job.sessionId, {
    ...job.env,
    resolve: id => job.env.resolve(id) ?? (session.sessionId === id ? session : undefined),
  });
}

function submitJobFor(
  session: Session, state: SessionTagState, cfg: SessionTagConfig, env: SessionTagSubmitEnv,
  priority: SubmitJob['priority'], workingDirOverride?: string,
): SubmitJob {
  return {
    priority,
    sessionId: session.sessionId,
    nonce: state.nonce,
    seq: state.seq,
    command: cfg.submitCommand,
    payload: buildSessionTagPayload('submit', session,
      state.workingDir || session.workingDir || workingDirOverride || '', {
        selection: state.selection,
        seq: state.seq,
      }),
    timeoutMs: cfg.timeoutMs ?? SESSION_TAG_DEFAULT_TIMEOUT_MS,
    env,
  };
}

/**
 * 有改动还没送达（seq > submittedSeq，含上次重试用尽的）就补交当前选择。daemon
 * 恢复会话、worker 重新 spawn 时调用；排队中 / 正在跑的同一 seq 不会重复提交。
 */
export function resubmitPendingSessionTag(
  session: Session,
  overrides: Partial<SessionTagSubmitEnv> & {
    getConfig?: (larkAppId: string) => SessionTagConfig | undefined;
    /** 提交结束时找活会话（activeSessions / ds.session 现取）；找不到再查库。别钉住传进来的
     *  这个对象：ds.session 可能已被换成新对象（principal-lane hydrate 等），钉住会整行回写旧行。 */
    findLive?: (sessionId: string) => Session | undefined;
    /** 与 options 共用的实时目录解析器（含 ~ 展开、bot 默认值及合法 $HOME 回退）。 */
    workingDir?: (session: Session) => string;
  } = {},
): boolean {
  const state = session.sessionTag;
  if (!state) return false;
  const { getConfig, findLive, workingDir, ...envOverrides } = overrides;
  const cfg = (getConfig ?? configFor)(session.larkAppId ?? '');
  if (!cfg) return false;
  const env: SessionTagSubmitEnv = {
    ...defaultSubmitEnv,
    resolve: id => findLive?.(id) ?? sessionStore.getSession(id)
      ?? (session.sessionId === id ? session : undefined),
    ...envOverrides,
  };
  if (state.seq <= (state.submittedSeq ?? 0)) {
    // The provider already accepted this seq; only the visible card is stale.
    // Repaint it through the serial card lane without replaying the submit.
    if (state.cardSyncPending) requestCardPatch(session.sessionId, env);
    return false;
  }
  // Snapshot (new cards) > pinned raw workingDir > daemon/bot default ladder
  // resolver (restore of pre-snapshot states) > empty.
  const resolvedWorkingDir = state.workingDir || session.workingDir || workingDir?.(session) || '';
  logger.info(`[session-tag:${session.sessionId.slice(0, 8)}] resubmitting #${state.seq} (last delivered #${state.submittedSeq ?? 0})`);
  enqueueSubmit(submitJobFor(session, state, cfg, env, 'backlog', resolvedWorkingDir));
  return true;
}

// ─── 触发：新会话首次 spawn ─────────────────────────────────────────────────

export type SessionTagSpawnTarget = Pick<DaemonSession, 'session' | 'scope' | 'chatId' | 'larkAppId'>;

export interface SessionTagSpawnDeps {
  getConfig: (larkAppId: string) => SessionTagConfig | undefined;
  persist: (session: Session) => void;
  run: RunCommand;
  locale: (larkAppId: string) => Locale;
  /** 补交（resubmitPendingSessionTag）用的提交环境覆盖；测试用。 */
  submitEnv?: Partial<SessionTagSubmitEnv>;
}

// 全部写成转调：模块加载时不碰被引用模块的导出（大量测试整模块 mock 掉它们）。
const defaultSpawnDeps: SessionTagSpawnDeps = {
  getConfig: larkAppId => configFor(larkAppId),
  persist: persistSessionTagAtomically,
  run: (...args) => runJsonStdinCommand(...args),
  locale: larkAppId => localeForBot(larkAppId),
};

/** 同一会话的 options 命令还在跑时，别的 spawn 不再发第二张卡。 */
const inFlight = new Set<string>();

function sessionGone(ds: SessionTagSpawnTarget, session: Session): boolean {
  // Object identity is not enough: principal-lane ingress hydrates the same
  // logical sessionId into a fresh object. Only a different sessionId or a
  // closed lifecycle means the logical session is gone.
  return ds.session.sessionId !== session.sessionId || ds.session.status === 'closed';
}

/**
 * worker-pool 在 forkWorker 接纳 init 后调用（每次 spawn 都调）。已发过卡的会话
 * 只补交没送达的改动；「新会话、配置了 sessionTag、有发起人、还没发过卡」才发卡。
 * 返回的 promise 不会 reject；调用方 fire-and-forget。
 */
export async function offerSessionTagOnSpawn(
  ds: SessionTagSpawnTarget,
  opts: {
    resume: boolean;
    workingDir: () => string;
    sessionReply: (rootId: string, content: string, msgType?: string, larkAppId?: string) => Promise<string>;
    /** Latest session-contract lifecycle check, evaluated after options load. */
    sessionGone?: () => boolean;
  },
  overrides: Partial<SessionTagSpawnDeps> = {},
): Promise<void> {
  const deps = { ...defaultSpawnDeps, ...overrides };
  let session = ds.session;
  const sessionId = session.sessionId;
  const tag = `[session-tag:${sessionId.slice(0, 8)}]`;
  // Only the caller that actually acquired the guard may release it: an early
  // return (existing card, resume, another spawn already in flight) must not
  // delete a guard owned by the spawn that is still loading options.
  let ownsInFlight = false;
  try {
    const cfg = deps.getConfig(ds.larkAppId);
    if (!cfg) return;
    // Resolve the effective working dir once per spawn; options payload and the
    // persisted tag snapshot (used by every submit/restore payload) share it.
    const resolvedWorkingDir = opts.workingDir();
    const existing = session.sessionTag;
    const staleDraft = !!existing && existing.messageId === '' && !inFlight.has(sessionId);
    if (existing && !staleDraft) {
      // Backfill the snapshot for states created before workingDir was stored so
      // restore/backlog submits use the same resolved source as options.
      if (!existing.workingDir && resolvedWorkingDir) {
        const previous = existing;
        session.sessionTag = { ...existing, workingDir: resolvedWorkingDir };
        try {
          if (deps.persist === persistSessionTagAtomically) {
            persistSessionTagAtomically(session, {
              mode: 'patch',
              nonce: existing.nonce,
              merge: current => (current.workingDir ? current : { ...current, workingDir: resolvedWorkingDir }),
            });
          } else {
            deps.persist(session);
          }
        } catch (err) {
          session.sessionTag = previous;
          logger.warn(`${tag} workingDir snapshot backfill persist failed: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
      resubmitPendingSessionTag(session, {
        getConfig: () => cfg,
        persist: deps.persist,
        // 提交结束时现取 ds.session：它可能已被换成新对象。
        findLive: id => (ds.session.sessionId === id ? ds.session : undefined),
        // 与 options 共用同一个实时目录解析器，而不是回落到原始 session.workingDir。
        workingDir: () => opts.workingDir(),
        ...deps.submitEnv,
      });
      return;
    }
    if (staleDraft && existing && existing.seq > 0) {
      // A replacement failed after the selection had already been used. Reuse
      // its options and counters instead of resetting the user's choice.
      try {
        await resendSessionTagCard(ds, {
          sessionReply: opts.sessionReply,
          sessionGone: opts.sessionGone,
        }, { persist: deps.persist, locale: deps.locale, submitEnv: deps.submitEnv });
      } finally {
        // Republishing the card does not deliver the pending selection. If the
        // latest live row still has seq > submittedSeq, the spawn contract
        // requires a backlog submit even when the publish failed.
        const latest = ds.session.sessionTag;
        if (latest && latest.seq > (latest.submittedSeq ?? 0)) {
          resubmitPendingSessionTag(ds.session, {
            getConfig: () => cfg,
            persist: deps.persist,
            findLive: id => (ds.session.sessionId === id ? ds.session : undefined),
            workingDir: () => opts.workingDir(),
            ...deps.submitEnv,
          });
        }
      }
      return;
    }
    if (staleDraft) {
      logger.info(`${tag} found a draft whose card may never have been sent; offering again`);
    } else if (opts.resume) {
      return;
    }
    // 没有发起人（bot 派发 / 别的 bot 的会话）就没人来选；同话题里 bot 接力时也不会
    // 再冒出一张没人认领的卡。
    if (!session.ownerOpenId) return;
    if (inFlight.has(sessionId)) return;
    inFlight.add(sessionId);
    ownsInFlight = true;

    // Capture the tag identity this retry is about to replace. A click on the
    // old visible card (or a concurrent spawn) may advance it while options is
    // loading; installing a fresh seq0 draft would then clobber seq1.
    const tagBeforeOptions = session.sessionTag
      ? {
        nonce: session.sessionTag.nonce,
        seq: session.sessionTag.seq,
        messageId: session.sessionTag.messageId,
      }
      : undefined;
    const payload = buildSessionTagPayload('options', session, resolvedWorkingDir);
    const result = await deps.run(cfg.optionsCommand, payload, {
      timeoutMs: cfg.timeoutMs ?? SESSION_TAG_DEFAULT_TIMEOUT_MS,
      captureStdout: true,
      stdoutLimit: SESSION_TAG_OPTIONS_STDOUT_LIMIT,
    });
    if (!result.ok) {
      logger.warn(`${tag} optionsCommand failed, no card: ${result.error ?? `code=${result.code}`}`);
      return;
    }
    const options = parseSessionTagOptions(result.stdout);
    if (!options) {
      logger.warn(`${tag} optionsCommand returned no usable options JSON, no card`);
      return;
    }
    // options 命令跑的期间会话可能已被换掉 / 关掉：在发卡之前判，免得留下孤儿卡。
    if (sessionGone(ds, session) || opts.sessionGone?.() === true) {
      logger.warn(`${tag} session replaced or closed while options were loading; no card`);
      return;
    }
    // Same logical session may have been re-read into a fresh object while the
    // options command ran (principal-lane hydrate). Write the draft to the
    // latest row, not the object captured at spawn time.
    session = ds.session;
    // The old card may have been clicked while options was loading: seq/message
    // id/nonce moved on. Installing a seq0 draft would roll the live row back
    // (the durable CAS rejects it, splitting memory from storage) and would
    // drop the in-flight submit's settlement. Keep the newer state instead.
    const latestTag = session.sessionTag;
    const tagUnchanged = tagBeforeOptions
      ? !!latestTag
        && latestTag.nonce === tagBeforeOptions.nonce
        && latestTag.seq === tagBeforeOptions.seq
        && latestTag.messageId === tagBeforeOptions.messageId
      : !latestTag;
    if (!tagUnchanged) {
      logger.info(`${tag} tag changed while options were loading; keeping the newer state`);
      return;
    }

    const toggles: Record<string, boolean> = {};
    for (const toggle of options.toggles) toggles[toggle.key] = toggle.default === true;
    const draft: SessionTagState = {
      nonce: randomBytes(8).toString('hex'),
      messageId: '',
      options,
      selection: { path: [], toggles },
      seq: 0,
      workingDir: resolvedWorkingDir,
      sentAt: new Date().toISOString(),
    };
    // 先落草稿（带 nonce、messageId 为空）再发卡：卡片一出现就可能被点，回调要能认出它。
    const previousTagBeforeDraft = session.sessionTag;
    session.sessionTag = draft;
    try {
      if (deps.persist === persistSessionTagAtomically) {
        const installed = persistSessionTagAtomically(session, {
          mode: 'install-draft',
          previous: tagBeforeOptions,
        });
        if (!installed) {
          logger.info(`${tag} durable tag changed before draft install; keeping the newer state`);
          return;
        }
      } else {
        deps.persist(session);
      }
    } catch (err) {
      // 草稿未落盘：回滚内存到写入前状态（首次发卡时为 undefined），不发孤儿卡。
      session.sessionTag = previousTagBeforeDraft;
      logger.warn(`${tag} draft persist failed before card send: ${err instanceof Error ? err.message : String(err)}`);
      return;
    }

    // 发卡期间 ds.session 可能被换成从库里重新读出的新对象（principal-lane hydrate 会
    // JSON.parse 一份新行）：写回时找「当前持有这份草稿」的那个对象，而不是开头拿到的。
    const holder = (): Session | undefined => {
      for (const candidate of [ds.session, session]) {
        if (candidate.sessionId === sessionId && candidate.sessionTag?.nonce === draft.nonce) return candidate;
      }
      return undefined;
    };

    let messageId: string;
    try {
      messageId = await opts.sessionReply(
        sessionAnchorId(ds),
        cardFor(session, draft, deps.locale(ds.larkAppId)),
        'interactive',
        ds.larkAppId,
      );
    } catch (err) {
      // 抛错不等于没发出去（例如发出后回包丢了）：草稿留着，卡若真在，点击照样认得；
      // 没人点的话下次 spawn 按残留草稿重发。
      logger.warn(`${tag} card publish threw; keeping the draft: ${err instanceof Error ? err.message : String(err)}`);
      return;
    }
    const target = holder();
    if (!messageId) {
      // 明确没发出去：撤掉还没人动过的草稿。
      logger.warn(`${tag} card publish returned no message id`);
      if (target?.sessionTag && target.sessionTag.seq === 0 && !target.sessionTag.messageId) {
        const previousDraft = target.sessionTag;
        delete target.sessionTag;
        try {
          if (deps.persist === persistSessionTagAtomically) {
            persistSessionTagAtomically(target, {
              mode: 'delete',
              expected: { seq: 0, nonce: draft.nonce },
              requireEmptyMessageId: true,
            });
          } else {
            deps.persist(target);
          }
        } catch (err) {
          target.sessionTag = previousDraft;
          logger.warn(`${tag} empty draft withdraw persist failed: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
      return;
    }
    if (!target?.sessionTag) {
      logger.warn(`${tag} card state changed while the card was being sent; message id not recorded`);
      return;
    }
    // 只补 messageId：发卡期间用户可能已经点过，选择要保留。
    const previousBeforeMessageId = target.sessionTag;
    const knownBefore = previousBeforeMessageId.messageId === messageId;
    const sent: SessionTagState = { ...previousBeforeMessageId, messageId };
    target.sessionTag = sent;
    try {
      if (deps.persist === persistSessionTagAtomically) {
        const applied = persistSessionTagAtomically(target, {
          mode: 'patch',
          nonce: draft.nonce,
          merge: current => ({
            ...current,
            messageId: current.messageId || messageId,
          }),
        });
        if (!applied) {
          logger.warn(`${tag} card state rotated or cleared before message id persist; skipping`);
          return;
        }
      } else {
        deps.persist(target);
      }
    } catch (err) {
      target.sessionTag = previousBeforeMessageId;
      logger.warn(`${tag} card messageId persist failed: ${err instanceof Error ? err.message : String(err)}`);
      return;
    }
    const persistedSent = target.sessionTag;
    logger.info(`${tag} card sent (${options.options.length} options)`);
    // 卡片 id 落盘前就被点过、而回调里又没带卡片 id：那次提交结束时没有 messageId 可刷新，
    // 这里补刷一次，免得卡片一直停在「同步中」。回调已记下这个 id 时提交通道自己会刷。
    // 与 submit 后的重绘共用同一串行通道：重试、pending 落盘和最新状态重绘都在那里。
    if (persistedSent && persistedSent.nonce === draft.nonce && persistedSent.seq > 0 && !knownBefore) {
      requestCardPatch(sessionId, {
        ...defaultSubmitEnv,
        resolve: id => {
          const candidates = [ds.session, target, session];
          return candidates.find(c => c.sessionId === id && c.sessionTag)
            ?? candidates.find(c => c.sessionId === id);
        },
        persist: deps.persist,
        ...deps.submitEnv,
      });
    }
  } catch (err) {
    logger.warn(`${tag} failed: ${err instanceof Error ? err.message : String(err)}`);
  } finally {
    if (ownsInFlight) inFlight.delete(sessionId);
  }
}

/** daemon 恢复完某个 bot 的会话后调用：把重启前没送达的改动补交出去。 */
export function resubmitPendingSessionTagsAfterRestore(
  activeSessions: ReadonlyMap<string, { session: Session; larkAppId: string }>,
  larkAppId: string,
  overrides: Parameters<typeof resubmitPendingSessionTag>[1] = {},
): void {
  const findLive = (id: string): Session | undefined => {
    for (const ds of activeSessions.values()) if (ds.session.sessionId === id) return ds.session;
    return undefined;
  };
  for (const ds of activeSessions.values()) {
    if (ds.larkAppId !== larkAppId || !ds.session.sessionTag) continue;
    try {
      resubmitPendingSessionTag(ds.session, { findLive, ...overrides });
    } catch (err) {
      logger.warn(`[session-tag] resubmit after restore failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
}

// ─── 查询、重发与清空（/tag 和只读 IPC） ────────────────────────────────────

export function sessionTagSnapshot(session: Session): SessionTagReadSnapshot | null {
  const state = session.sessionTag;
  if (!state) return null;
  return {
    selection: { path: [...state.selection.path], toggles: { ...state.selection.toggles } },
    seq: state.seq,
    submittedSeq: state.submittedSeq ?? 0,
    sync: sessionTagSyncStatus(state),
    cardExpired: state.cardExpired === true,
    sentAt: state.sentAt,
  };
}

export type SessionTagClearResult = 'cleared' | 'missing' | 'busy';

export function clearSessionTag(
  session: Session,
  persist: (session: Session) => void = persistSessionTagAtomically,
  expected?: SessionTagExpectedVersion,
): SessionTagClearResult {
  if (submitLanes.has(session.sessionId) || inFlight.has(session.sessionId)) return 'busy';
  const previousTag = session.sessionTag;
  if (!previousTag) return 'missing';
  if (expected && (previousTag.seq !== expected.seq || previousTag.nonce !== expected.nonce)) {
    return 'busy';
  }
  const guard = expected ?? { seq: previousTag.seq, nonce: previousTag.nonce };
  delete session.sessionTag;
  try {
    if (persist === persistSessionTagAtomically) {
      const erased = persistSessionTagAtomically(session, {
        mode: 'delete',
        expected: guard,
      });
      if (!erased) return 'busy';
    } else {
      persist(session);
    }
  } catch (err) {
    // 原子删除未落盘：恢复内存标签，使活会话与 durable row 一致，避免重启后旧标签复活；
    // 错误继续上抛，由命令层向用户提示失败。
    session.sessionTag = previousTag;
    throw err;
  }
  return 'cleared';
}

// ─── 重发卡片（/tag resend） ────────────────────────────────────────────────

/** Max time the `/tag clear` command waits for the durable empty-path submit to
 *  settle (3 attempts × command timeout + backoff + card patch). The lane keeps
 *  running past this cap; the command just reports the pending/failed state. */
const CLEAR_COMMAND_WAIT_MS = 240_000;

export type SessionTagClearViaSubmitResult = SessionTagClearResult | 'failed';

/**
 * `/tag clear` slash command path (P2 fix for the stack protocol): deliver an
 * empty selection (`path: []` means clear to the Provider) through the durable
 * submit lane — the same path the card's 清空 button uses — and only remove the
 * local tag projection after delivery succeeds. The bumped seq + empty selection
 * is persisted first, so a crash/restart still resubmits the clear via the
 * backlog path. On delivery failure the tombstone stays (card shows 同步失败)
 * and the command reports failure instead of falsely claiming cleared.
 * When no submit config exists there is no Provider command to notify; fall back
 * to the local-only delete.
 */
export async function clearSessionTagViaSubmit(
  session: Session,
  appId?: string,
  overrides: {
    getConfig?: (larkAppId: string) => SessionTagConfig | undefined;
    submitEnv?: Partial<SessionTagSubmitEnv>;
    /** Persistence seam for the clear-seq write (tests inject a failure). */
    persist?: (session: Session) => void;
    /** 与 options 共用的实时目录解析器；旧状态没有快照时使用。 */
    workingDir?: (session: Session) => string;
  } = {},
): Promise<SessionTagClearViaSubmitResult> {
  if (submitLanes.has(session.sessionId) || inFlight.has(session.sessionId)) return 'busy';
  const state = session.sessionTag;
  if (!state) return 'missing';
  const persist = overrides.persist ?? persistSessionTagAtomically;
  const cfg = (overrides.getConfig ?? configFor)(appId ?? session.larkAppId ?? '');
  if (!cfg) {
    try {
      return clearSessionTag(session, persist, { seq: state.seq, nonce: state.nonce });
    } catch (err) {
      logger.warn(`[session-tag:${session.sessionId.slice(0, 8)}] local clear persist failed: ${err instanceof Error ? err.message : String(err)}`);
      return 'failed';
    }
  }

  const updated: SessionTagState = {
    ...state,
    selection: { path: [], toggles: state.selection.toggles },
    seq: state.seq + 1,
    failedSeq: undefined,
  };
  session.sessionTag = updated;
  try {
    if (persist === persistSessionTagAtomically) {
      persistSessionTagAtomically(session, {
        mode: 'advance',
        expected: { seq: state.seq, nonce: state.nonce },
      });
    } else {
      persist(session);
    }
  } catch (err) {
    // Durable row did not accept the clear seq: roll the live object back so the
    // command layer can report failure and no untracked clear is submitted.
    session.sessionTag = state;
    logger.warn(`[session-tag:${session.sessionId.slice(0, 8)}] clear persist failed: ${err instanceof Error ? err.message : String(err)}`);
    return 'failed';
  }

  const persistedUpdated = session.sessionTag ?? updated;
  const env: SessionTagSubmitEnv = {
    ...defaultSubmitEnv,
    resolve: id => (id === session.sessionId ? session : sessionStore.getSession(id)),
    persist,
    ...overrides.submitEnv,
  };
  const clearWorkingDir = persistedUpdated.workingDir || session.workingDir || overrides.workingDir?.(session) || '';
  const job = submitJobFor(session, persistedUpdated, cfg, env, 'click', clearWorkingDir);
  const settled = new Promise<'ok' | 'failed' | 'superseded'>(resolve => {
    job.onSettled = resolve;
  });
  enqueueSubmit(job);

  let timer: ReturnType<typeof setTimeout> | undefined;
  let outcome: 'ok' | 'failed' | 'superseded' | 'timeout';
  try {
    outcome = await Promise.race([
      settled,
      new Promise<'timeout'>(resolve => {
        timer = setTimeout(() => resolve('timeout'), CLEAR_COMMAND_WAIT_MS);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }

  if (outcome === 'ok') {
    // Empty path delivered to the Provider. Only remove the local projection
    // when the latest live session still points to this exact clear seq/nonce
    // and no concurrent lane/in-flight offer has started.
    const latestSession = env.resolve(session.sessionId) ?? session;
    const latestState = latestSession.sessionTag;
    if (
      submitLanes.has(session.sessionId)
      || inFlight.has(session.sessionId)
      || !latestState
      || latestState.seq !== persistedUpdated.seq
      || latestState.nonce !== persistedUpdated.nonce
    ) {
      return 'busy';
    }
    try {
      const clearResult = clearSessionTag(latestSession, persist, {
        seq: persistedUpdated.seq,
        nonce: persistedUpdated.nonce,
      });
      if (clearResult !== 'cleared') return clearResult === 'busy' ? 'busy' : 'failed';
      if (
        latestSession !== session
        && session.sessionTag?.seq === persistedUpdated.seq
        && session.sessionTag?.nonce === persistedUpdated.nonce
      ) {
        delete session.sessionTag;
      }
      return 'cleared';
    } catch (err) {
      logger.warn(`[session-tag:${session.sessionId.slice(0, 8)}] post-clear local delete failed: ${err instanceof Error ? err.message : String(err)}`);
      return 'failed';
    }
  }
  // failed / superseded / timeout: keep the persisted empty tombstone; the lane's
  // settlement recorded failedSeq (or is still running for the timeout case).
  return 'failed';
}

export async function resendSessionTagCard(
  ds: SessionTagSpawnTarget,
  opts: {
    sessionReply: (rootId: string, content: string, msgType?: string, larkAppId?: string) => Promise<string>;
    sessionGone?: () => boolean;
  },
  overrides: Partial<SessionTagSpawnDeps> = {},
): Promise<{ ok: boolean; reason?: 'missing' | 'busy' | 'gone' | 'publish_failed' | 'no_message_id'; messageId?: string }> {
  const deps = { ...defaultSpawnDeps, ...overrides };
  const session = ds.session;
  const sessionId = session.sessionId;
  const existing = session.sessionTag;
  if (!existing) return { ok: false, reason: 'missing' };
  if (inFlight.has(sessionId)) return { ok: false, reason: 'busy' };
  inFlight.add(sessionId);
  try {
    if (sessionGone(ds, session) || opts.sessionGone?.() === true) return { ok: false, reason: 'gone' };
    // Keep the provider snapshot and delivery counters, but rotate both the card
    // identity and callback nonce so every control on the old card is stale.
    const previousTag = session.sessionTag;
    const draft: SessionTagState = {
      ...structuredClone(existing),
      nonce: randomBytes(8).toString('hex'),
      messageId: '',
      cardExpired: false,
      sentAt: new Date().toISOString(),
    };
    // The replacement card renders the current state, so any pending repaint
    // from the old message id is no longer needed.
    delete draft.cardSyncPending;
    session.sessionTag = draft;
    try {
      if (deps.persist === persistSessionTagAtomically) {
        persistSessionTagAtomically(session, { mode: 'rotate' });
      } else {
        deps.persist(session);
      }
    } catch (err) {
      // 轮换草稿未落盘：durable row 仍是旧代际，回滚内存，避免旧卡点击被拒且新卡未发。
      session.sessionTag = previousTag;
      logger.warn(`[session-tag:${sessionId.slice(0, 8)}] replacement draft persist failed: ${err instanceof Error ? err.message : String(err)}`);
      return { ok: false, reason: 'publish_failed' };
    }

    const persistedDraft = session.sessionTag ?? draft;
    let messageId: string;
    try {
      messageId = await opts.sessionReply(
        sessionAnchorId(ds),
        cardFor(session, persistedDraft, deps.locale(ds.larkAppId)),
        'interactive',
        ds.larkAppId,
      );
    } catch (err) {
      logger.warn(`[session-tag:${sessionId.slice(0, 8)}] replacement card publish failed: ${err instanceof Error ? err.message : String(err)}`);
      return { ok: false, reason: 'publish_failed' };
    }
    if (!messageId) return { ok: false, reason: 'no_message_id' };
    const target = [ds.session, session].find(candidate =>
      candidate.sessionId === sessionId && candidate.sessionTag?.nonce === draft.nonce);
    if (!target?.sessionTag) return { ok: false, reason: 'gone' };
    const previousBeforeMessageId = target.sessionTag;
    const knownBefore = previousBeforeMessageId.messageId === messageId;
    target.sessionTag = { ...previousBeforeMessageId, messageId, cardExpired: false };
    try {
      if (deps.persist === persistSessionTagAtomically) {
        const applied = persistSessionTagAtomically(target, {
          mode: 'patch',
          nonce: draft.nonce,
          merge: current => ({
            ...current,
            messageId: current.messageId || messageId,
            cardExpired: false,
          }),
        });
        if (!applied) return { ok: false, reason: 'gone' };
      } else {
        deps.persist(target);
      }
    } catch (err) {
      target.sessionTag = previousBeforeMessageId;
      logger.warn(`[session-tag:${sessionId.slice(0, 8)}] replacement messageId persist failed: ${err instanceof Error ? err.message : String(err)}`);
      return { ok: false, reason: 'publish_failed' };
    }
    // Same completion gap as the initial publish: a click may have completed
    // its submit while the new message id was still unknown. Use the same
    // serial card lane as every other background repaint.
    const persistedTarget = target.sessionTag;
    if (persistedTarget && persistedTarget.nonce === draft.nonce && persistedTarget.seq > 0 && !knownBefore) {
      requestCardPatch(sessionId, {
        ...defaultSubmitEnv,
        resolve: id => {
          const candidates = [ds.session, target, session];
          return candidates.find(c => c.sessionId === id && c.sessionTag)
            ?? candidates.find(c => c.sessionId === id);
        },
        persist: deps.persist,
        ...deps.submitEnv,
      });
    }
    return { ok: true, messageId };
  } catch (err) {
    logger.warn(`[session-tag:${sessionId.slice(0, 8)}] resend failed: ${err instanceof Error ? err.message : String(err)}`);
    return { ok: false, reason: 'publish_failed' };
  } finally {
    inFlight.delete(sessionId);
  }
}

// ─── 卡片回调 ───────────────────────────────────────────────────────────────

export interface SessionTagActionInput {
  value: Record<string, unknown> | undefined;
  option: unknown;
  operatorOpenId: string | undefined;
  /** Platform event operator union_id, forwarded to canOperate for the team/roster trust legs. */
  operatorUnionId?: string;
  larkAppId: string | undefined;
  cardMessageId: string | undefined;
}

export interface SessionTagActionDeps {
  /** daemon 的 activeSessions：优先用活会话上的 session 对象，避免旧对象整行回写。 */
  activeSessions: ReadonlyMap<string, { session: Session }>;
  canOperate: (larkAppId: string, chatId: string | undefined, openId: string | undefined, unionId?: string) => boolean;
  getStoredSession?: (sessionId: string) => Session | undefined;
  getConfig?: (larkAppId: string) => SessionTagConfig | undefined;
  persist?: (session: Session) => void;
  run?: RunCommand;
  /** 与 options 共用的实时目录解析器（含 ~ 展开、bot 默认值及合法 $HOME 回退）。 */
  workingDir?: (session: Session) => string;
  /** 提交通道的其余依赖（卡片刷新、退避等待）；测试用。 */
  submitEnv?: Partial<SessionTagSubmitEnv>;
}

function toast(type: 'info' | 'warning' | 'error', key: string, locale: Locale): any {
  return { toast: { type, content: t(key, undefined, locale) } };
}

function findSession(deps: SessionTagActionDeps, sessionId: string): Session | undefined {
  for (const ds of deps.activeSessions.values()) {
    if (ds.session.sessionId === sessionId) return ds.session;
  }
  return (deps.getStoredSession ?? sessionStore.getSession)(sessionId);
}

/**
 * 处理 `session_tag_*` 回调：校验 nonce / 卡片 id / 操作人，更新选择并落盘，
 * 交给提交通道跑 submitCommand，返回原地重绘的卡片。读改写之间没有 await，
 * 连点不会互相覆盖。
 */
export function handleSessionTagCardAction(input: SessionTagActionInput, deps: SessionTagActionDeps): any {
  const { value, operatorOpenId, operatorUnionId, larkAppId } = input;
  const locale = localeForBot(larkAppId);
  const action = typeof value?.action === 'string' ? value.action : '';
  const sessionId = typeof value?.session_id === 'string' ? value.session_id : '';
  const nonce = typeof value?.nonce === 'string' ? value.nonce : '';
  if (!larkAppId || !SESSION_TAG_ACTIONS.has(action) || !sessionId || !nonce) {
    return toast('warning', 'card.session_tag.toast_stale', locale);
  }

  const session = findSession(deps, sessionId);
  const originalState = session?.sessionTag;
  if (
    !session || !originalState
    || (session.larkAppId !== undefined && session.larkAppId !== larkAppId)
    || originalState.nonce !== nonce
    // messageId 为空 = 卡片刚发出、id 还没落盘：nonce 已足以认出这张卡。
    || (input.cardMessageId !== undefined && originalState.messageId !== '' && input.cardMessageId !== originalState.messageId)
  ) {
    logger.info(`[session-tag] stale ${action} for ${sessionId.slice(0, 8)} rejected`);
    return toast('warning', 'card.session_tag.toast_stale', locale);
  }

  const isOwner = !!operatorOpenId && operatorOpenId === session.ownerOpenId;
  if (!isOwner && !deps.canOperate(larkAppId, session.chatId, operatorOpenId, operatorUnionId)) {
    logger.info(`[session-tag] ${action} blocked for ${operatorOpenId ?? '?'} (chat=${session.chatId})`);
    return toast('error', 'card.session_tag.toast_no_perm', locale);
  }

  const current = originalState.selection;
  let next: SessionTagSelection | undefined;
  if (action === SESSION_TAG_TOGGLE_ACTION) {
    const key = typeof value?.key === 'string' ? value.key : '';
    const to = value?.to === 'on' ? true : value?.to === 'off' ? false : undefined;
    if (!originalState.options.toggles.some(tg => tg.key === key) || to === undefined) {
      return toast('warning', 'card.session_tag.toast_bad_option', locale);
    }
    if ((current.toggles[key] === true) !== to) next = { path: current.path, toggles: { ...current.toggles, [key]: to } };
  } else {
    const option = typeof input.option === 'string' ? input.option : '';
    if (action === SESSION_TAG_PICK_ACTION) {
      if (option === SESSION_TAG_CLEAR_VALUE) {
        // 从未选过时点「清空」也算一次明确表态，上报一次空选择。
        if (current.path.length > 0 || originalState.seq === 0) next = { path: [], toggles: current.toggles };
      } else if (!originalState.options.options.some(o => o.value === option)) {
        return toast('warning', 'card.session_tag.toast_bad_option', locale);
      } else if (current.path[0] !== option) {
        next = { path: [option], toggles: current.toggles };
      }
    } else {
      // 二级下拉带着渲染时的一级值：一级已改过的旧二级下拉不能把孩子挂到新父项下。
      const parentValue = typeof value?.parent === 'string' ? value.parent : '';
      const parent = originalState.options.options.find(o => o.value === current.path[0]);
      if (!parent || parent.value !== parentValue || !parent.children?.some(c => c.value === option)) {
        return toast('warning', 'card.session_tag.toast_bad_option', locale);
      }
      if (current.path[1] !== option) next = { path: [parent.value, option], toggles: current.toggles };
    }
  }

  // 全部校验合法后再构造含 cardMessageId 的状态，避免非法回调污染内存中的 messageId。
  const recordedMessageId = originalState.messageId === '' && !!input.cardMessageId;
  const state: SessionTagState = recordedMessageId
    ? { ...originalState, messageId: input.cardMessageId! }
    : originalState;

  const persist = deps.persist ?? persistSessionTagAtomically;
  if (!next && recordedMessageId) {
    session.sessionTag = state;
    try {
      if (persist === persistSessionTagAtomically) {
        persistSessionTagAtomically(session, {
          mode: 'patch',
          nonce: originalState.nonce,
          merge: cur => ({ ...cur, messageId: cur.messageId || input.cardMessageId! }),
        });
      } else {
        persist(session);
      }
    } catch (err) {
      session.sessionTag = originalState;
      logger.warn(`[session-tag] persist failed for ${sessionId.slice(0, 8)}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  if (next) {
    const updated: SessionTagState = { ...state, selection: next, seq: state.seq + 1 };
    // The callback response repaints the card for this new seq; an older
    // transient-refresh marker no longer applies.
    delete updated.cardSyncPending;
    const cfg = (deps.getConfig ?? configFor)(session.larkAppId ?? larkAppId);
    if (!cfg) {
      // 配置已撤：选择照记，但明说没送出去，而不是一直显示「同步中」。
      logger.warn(`[session-tag:${sessionId.slice(0, 8)}] sessionTag no longer configured; selection recorded but not submitted`);
      updated.failedSeq = updated.seq;
    }
    session.sessionTag = updated;
    try {
      if (persist === persistSessionTagAtomically) {
        persistSessionTagAtomically(session, {
          mode: 'advance',
          expected: { seq: originalState.seq, nonce: originalState.nonce },
        });
      } else {
        persist(session);
      }
    } catch (err) {
      logger.warn(`[session-tag] persist failed for ${sessionId.slice(0, 8)}: ${err instanceof Error ? err.message : String(err)}`);
      // The durable row is the source of truth for restart/backoff. If it did
      // not accept this seq, do not create an untracked external side effect.
      session.sessionTag = originalState;
      return { toast: { type: 'error', content: t('card.session_tag.toast_persist_failed', undefined, locale) } };
    }
    if (cfg) {
      const persistedUpdated = session.sessionTag ?? updated;
      const workingDir = (deps.workingDir ?? (s => s.workingDir ?? ''))(session);
      enqueueSubmit(submitJobFor(session, persistedUpdated, cfg, {
        ...defaultSubmitEnv,
        resolve: id => findSession(deps, id),
        persist,
        ...(deps.run ? { run: deps.run } : {}),
        ...deps.submitEnv,
      }, 'click', workingDir));
    }
  }

  if (!session.sessionTag) {
    return toast('warning', 'card.session_tag.toast_stale', locale);
  }
  return { card: { type: 'raw', data: JSON.parse(cardFor(session, session.sessionTag, locale)) } };
}
