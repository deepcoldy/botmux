/**
 * 文档评论监听（doc-watches）前端数据层。
 *
 * 后端 per-bot（订阅表按 larkAppId 分文件），所以列表「逐 bot 拉、前端拼」，与
 * roles / message-listeners 同款。单个 bot 的 daemon 离线不该让整页空白。
 */

import { readJson } from './dashboard-api.js';
import { t } from './ui.js';
// 类型直接复用后端定义：曾在本地复制了一份联合类型，后端新增 outcome 时
// tsc 不会报错、UI 却落进 default 显示成「尚无记录」（poll-circuit-open 即此漏网）。
import type { DocWatchOutcome } from '../../services/doc-subs-store.js';

export type DocWatchTranslator = (key: string, params?: Record<string, string | number>) => string;
export type DocWatchMode = 'mention-only' | 'owner-mention' | 'all';

export interface DocWatchFilterOptions {
  query?: string;
  botId?: string;
  onlyAttention?: boolean;
}

/** owner-mention 与 all 都靠应用身份轮询（飞书不推送未 @ 机器人的评论）。 */
export function isPollingMode(mode: string | undefined): boolean {
  return mode === 'all' || mode === 'owner-mention';
}

export interface DocWatchRow {
  fileToken: string;
  fileType: string;
  docTitle?: string;
  commentTriggerMode: DocWatchMode;
  managedBy: 'watch-comment' | 'subscribe-lark-doc';
  workingDir?: string;
  chatId?: string;
  scope?: 'thread' | 'chat';
  /** 落点锚。真实飞书会话是 `om_*`/`oc_*`；独立文档 watch 会话是 `doc:<token>:watch`。 */
  sessionAnchor?: string;
  sessionId?: string;
  ownerOpenId?: string;
  createdAt: number;
  // 运行态：**全部可能缺**（旧记录没有），UI 必须能显示「—」。
  lastActivityAt?: number;
  lastOutcome?: DocWatchOutcome;
  lastError?: string;
  lastDispatchAt?: number;
  dispatchCount?: number;
  pollBaselineReady?: boolean;
  pollCursorAt?: number;
  autoCreated?: boolean;
  autoCreatedBy?: string;
  autoCreatedAt?: number;
  larkAppId?: string;
}

export interface DocWatchBotResult {
  larkAppId: string;
  botName?: string;
  watches: DocWatchRow[];
  error?: string;
}

/** 判断一条文档监听当前是否处于需要管理员关注的异常/警告态。 */
export function isAttentionDocWatch(row: Pick<DocWatchRow, 'lastOutcome'>): boolean {
  const kind = outcomeMeta(row.lastOutcome).kind;
  return kind === 'error' || kind === 'warn';
}

export interface WatchModeOption {
  value: DocWatchMode;
  label: string;
  disabled?: boolean;
  hint?: string;
}

/**
 * 卡片上的触发模式选项按该行的真实链路能力禁用：
 * - all/owner-mention 靠 daemon poller，而 poller 只选明确 watch-comment 行；
 *   旧式 subscribe-lark-doc（含物理缺 managedBy 的最老记录，契约按 legacy 处理）
 *   切过去会静默漏评论（后端 PUT 同样拒绝）。
 * - owner-mention 不在前端按行内 ownerOpenId 禁用：旧行缺 owner 但本 app 已配
 *   owner 时 PUT 会回填并成功，禁用会堵死这条恢复路径；真正 ownerless 由后端
 *   400 owner_required 拒绝并本地化提示。
 */
export function buildWatchModeOptions(
  tr: DocWatchTranslator,
  row: Pick<DocWatchRow, 'managedBy'> & { ownerOpenId?: string },
): WatchModeOption[] {
  const legacy = row.managedBy !== 'watch-comment';
  return [
    { value: 'mention-only', label: tr('docWatches.modeMentionOnly') },
    {
      value: 'owner-mention',
      label: tr('docWatches.modeOwnerMention'),
      disabled: legacy,
      hint: legacy ? tr('docWatches.optionLegacyHint') : undefined,
    },
    {
      value: 'all',
      label: tr('docWatches.modeAll'),
      disabled: legacy,
      hint: legacy ? tr('docWatches.optionLegacyHint') : undefined,
    },
  ];
}

/** 把后端稳定错误码翻译成界面文案；未知码原样返回。 */
export function watchModeErrorMessage(error: string | undefined, tr: DocWatchTranslator): string {
  if (error === 'owner_required') return tr('docWatches.errorOwnerRequired');
  if (error === 'legacy_polling_unsupported') return tr('docWatches.errorLegacyPolling');
  return error ?? '';
}

/** 按关键词、机器人和「仅看异常」开关筛选文档监听列表。 */
export function filterDocWatches(
  rows: readonly DocWatchRow[],
  filters: DocWatchFilterOptions,
  resolveBotName: (larkAppId: string) => string,
  tr: DocWatchTranslator = t,
): DocWatchRow[] {
  const query = (filters.query ?? '').trim().toLowerCase();
  const botId = filters.botId && filters.botId !== '__all__' ? filters.botId : '';
  const onlyAttention = filters.onlyAttention === true;
  return rows.filter(row => {
    if (botId && (row.larkAppId ?? '') !== botId) return false;
    if (onlyAttention && !isAttentionDocWatch(row)) return false;
    if (!query) return true;
    const botLabel = resolveBotName(row.larkAppId ?? '');
    const outcome = outcomeMeta(row.lastOutcome, tr);
    const haystack = [
      row.docTitle,
      row.fileToken,
      row.fileType,
      row.workingDir,
      row.larkAppId,
      botLabel,
      row.lastError,
      row.autoCreatedBy,
      outcome.label,
    ].filter(Boolean).join('\n').toLowerCase();
    return haystack.includes(query);
  });
}

/** 会话创建之前的失败也必须可见；这些记录仍属于文档监听，不伪造会话行。 */
export function failedDocWatches(results: readonly DocWatchBotResult[]): Array<DocWatchRow & { botName: string }> {
  return results.flatMap(result => result.error ? [] : result.watches
    .filter(row => row.lastOutcome === 'no-comment' || row.lastOutcome === 'trigger-missing'
      || outcomeMeta(row.lastOutcome).kind === 'error')
    .map(row => ({ ...row, larkAppId: result.larkAppId, botName: result.botName ?? result.larkAppId })))
    .sort((a, b) => (b.lastActivityAt ?? 0) - (a.lastActivityAt ?? 0));
}

export async function loadDocWatchResults(tr: DocWatchTranslator = t): Promise<DocWatchBotResult[]> {
  const response = await fetch('/api/bots');
  const body = await readJson(response);
  if (!response.ok) throw new Error(body?.error ?? `HTTP ${response.status}`);
  const bots: Array<{ larkAppId: string; botName?: string }> = body?.bots;
  if (body?.ok === false || !Array.isArray(bots)
    || bots.some(bot => typeof bot?.larkAppId !== 'string' || !bot.larkAppId.trim())) {
    throw new Error(tr('docWatches.invalidRoster'));
  }
  return Promise.all(bots.map(async bot => ({ ...bot, ...await loadDocWatches(bot.larkAppId, tr) })));
}

export function docWatchUrl(row: DocWatchRow): string | null {
  const paths: Record<string, string> = {
    docx: 'docx', doc: 'docs', sheet: 'sheets', bitable: 'base', slides: 'slides', mindnote: 'mindnote',
  };
  const path = Object.hasOwn(paths, row.fileType) ? paths[row.fileType] : undefined;
  return path ? `https://feishu.cn/${path}/${encodeURIComponent(row.fileToken)}` : null;
}

export async function loadDocWatches(larkAppId: string, tr: DocWatchTranslator = t): Promise<{ watches: DocWatchRow[]; error?: string }> {
  try {
    const r = await fetch(`/api/doc-watches/${encodeURIComponent(larkAppId)}`);
    const body = await readJson(r);
    if (!r.ok) {
      return { watches: [], error: body?.error ? `${body.error}` : `HTTP ${r.status}` };
    }
    const watches: DocWatchRow[] = body?.watches;
    if (body?.ok === false || !Array.isArray(watches)
      || watches.some(watch => typeof watch?.fileToken !== 'string' || !watch.fileToken.trim())) {
      return { watches: [], error: tr('docWatches.invalidWatchList') };
    }
    return { watches };
  } catch (err) {
    return { watches: [], error: err instanceof Error ? err.message : String(err) };
  }
}

export async function setDocWatchMode(
  larkAppId: string,
  fileToken: string,
  commentTriggerMode: DocWatchMode,
): Promise<{ ok: boolean; error?: string }> {
  try {
    const r = await fetch(`/api/doc-watches/${encodeURIComponent(larkAppId)}/${encodeURIComponent(fileToken)}`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ commentTriggerMode }),
    });
    const body = await readJson(r);
    if (!r.ok || body?.ok === false) return { ok: false, error: body?.error ?? `HTTP ${r.status}` };
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

export async function deleteDocWatch(
  larkAppId: string,
  fileToken: string,
): Promise<{ ok: boolean; error?: string }> {
  try {
    const r = await fetch(`/api/doc-watches/${encodeURIComponent(larkAppId)}/${encodeURIComponent(fileToken)}`, { method: 'DELETE' });
    const body = await readJson(r);
    if (!r.ok || body?.ok === false) return { ok: false, error: body?.error ?? `HTTP ${r.status}` };
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

export async function createDocWatch(
  larkAppId: string,
  input: { docRef: string; commentTriggerMode?: DocWatchMode; workingDir?: string },
): Promise<{ ok: boolean; error?: string; message?: string; keptBinding?: boolean }> {
  try {
    const r = await fetch(`/api/doc-watches/${encodeURIComponent(larkAppId)}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(input),
    });
    const body = await readJson(r);
    if (!r.ok || body?.ok === false) {
      return { ok: false, error: body?.error ?? `HTTP ${r.status}`, message: body?.message };
    }
    // 这条文档本就绑在某个飞书话题上：本次只改了模式/目录，没把落点搬到独立文档会话。
    return { ok: true, keptBinding: body?.keptBinding === true };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

/** 相对时间。`undefined`（旧记录没这个字段）显示「—」而不是 1970。 */
export function relTime(ms: number | undefined, tr: DocWatchTranslator = t, now = Date.now()): string {
  if (!ms || !Number.isFinite(ms)) return '—';
  const sec = Math.max(0, Math.floor((now - ms) / 1000));
  if (sec < 60) return tr('docWatches.relSeconds', { count: sec });
  const min = Math.floor(sec / 60);
  if (min < 60) return tr('docWatches.relMinutes', { count: min });
  const h = Math.floor(min / 60);
  if (h < 24) return tr('docWatches.relHours', { count: h });
  return tr('docWatches.relDays', { count: Math.floor(h / 24) });
}

/** 结局 → 展示语义。not-mentioned / self-authored 是**正常**丢弃，不能标红。 */
export function outcomeMeta(o: DocWatchOutcome | undefined, tr: DocWatchTranslator = t): {
  kind: 'ok' | 'normal' | 'warn' | 'error';
  label: string;
  hint: string;
} {
  switch (o) {
    case 'dispatched':
      return { kind: 'ok', label: tr('docWatches.outcome.dispatched.label'), hint: tr('docWatches.outcome.dispatched.hint') };
    case 'not-mentioned':
      return { kind: 'normal', label: tr('docWatches.outcome.notMentioned.label'), hint: tr('docWatches.outcome.notMentioned.hint') };
    case 'self-authored':
      return { kind: 'normal', label: tr('docWatches.outcome.selfAuthored.label'), hint: tr('docWatches.outcome.selfAuthored.hint') };
    case 'empty-text':
      return { kind: 'warn', label: tr('docWatches.outcome.emptyText.label'), hint: tr('docWatches.outcome.emptyText.hint') };
    case 'no-comment':
      return { kind: 'error', label: tr('docWatches.outcome.noComment.label'), hint: tr('docWatches.outcome.noComment.hint') };
    case 'trigger-missing':
      return { kind: 'warn', label: tr('docWatches.outcome.triggerMissing.label'), hint: tr('docWatches.outcome.triggerMissing.hint') };
    case 'audit-rejected':
      return { kind: 'error', label: tr('docWatches.outcome.auditRejected.label'), hint: tr('docWatches.outcome.auditRejected.hint') };
    case 'poll-failed':
      return { kind: 'error', label: tr('docWatches.outcome.pollFailed.label'), hint: tr('docWatches.outcome.pollFailed.hint') };
    case 'poll-circuit-open':
      return {
        kind: 'error',
        label: tr('docWatches.outcome.pollCircuitOpen.label'),
        hint: tr('docWatches.outcome.pollCircuitOpen.hint'),
      };
    default:
      return { kind: 'normal', label: tr('docWatches.outcome.none.label'), hint: tr('docWatches.outcome.none.hint') };
  }
}
