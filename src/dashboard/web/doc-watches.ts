/**
 * 文档评论监听（doc-watches）前端数据层。
 *
 * 后端 per-bot（订阅表按 larkAppId 分文件），所以列表「逐 bot 拉、前端拼」，与
 * roles / message-listeners 同款。单个 bot 的 daemon 离线不该让整页空白。
 */

import { readJson } from './dashboard-api.js';
// 类型直接复用后端定义：曾在本地复制了一份联合类型，后端新增 outcome 时
// tsc 不会报错、UI 却落进 default 显示成「尚无记录」（poll-circuit-open 即此漏网）。
import type { DocWatchOutcome } from '../../services/doc-subs-store.js';

export type DocWatchMode = 'mention-only' | 'owner-mention' | 'all';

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

/** 会话创建之前的失败也必须可见；这些记录仍属于文档监听，不伪造会话行。 */
export function failedDocWatches(results: readonly DocWatchBotResult[]): Array<DocWatchRow & { botName: string }> {
  return results.flatMap(result => result.error ? [] : result.watches
    .filter(row => row.lastOutcome === 'no-comment' || row.lastOutcome === 'trigger-missing'
      || outcomeMeta(row.lastOutcome).kind === 'error')
    .map(row => ({ ...row, larkAppId: result.larkAppId, botName: result.botName ?? result.larkAppId })))
    .sort((a, b) => (b.lastActivityAt ?? 0) - (a.lastActivityAt ?? 0));
}

export async function loadDocWatchResults(): Promise<DocWatchBotResult[]> {
  const response = await fetch('/api/bots');
  const body = await readJson(response);
  if (!response.ok) throw new Error(body?.error ?? `HTTP ${response.status}`);
  const bots: Array<{ larkAppId: string; botName?: string }> = body?.bots;
  if (body?.ok === false || !Array.isArray(bots)
    || bots.some(bot => typeof bot?.larkAppId !== 'string' || !bot.larkAppId.trim())) {
    throw new Error('机器人列表响应无效');
  }
  return Promise.all(bots.map(async bot => ({ ...bot, ...await loadDocWatches(bot.larkAppId) })));
}

export function docWatchUrl(row: DocWatchRow): string | null {
  const paths: Record<string, string> = {
    docx: 'docx', doc: 'docs', sheet: 'sheets', bitable: 'base', slides: 'slides', mindnote: 'mindnote',
  };
  const path = Object.hasOwn(paths, row.fileType) ? paths[row.fileType] : undefined;
  return path ? `https://feishu.cn/${path}/${encodeURIComponent(row.fileToken)}` : null;
}

export async function loadDocWatches(larkAppId: string): Promise<{ watches: DocWatchRow[]; error?: string }> {
  try {
    const r = await fetch(`/api/doc-watches/${encodeURIComponent(larkAppId)}`);
    const body = await readJson(r);
    if (!r.ok) {
      return { watches: [], error: body?.error ? `${body.error}` : `HTTP ${r.status}` };
    }
    const watches: DocWatchRow[] = body?.watches;
    if (body?.ok === false || !Array.isArray(watches)
      || watches.some(watch => typeof watch?.fileToken !== 'string' || !watch.fileToken.trim())) {
      return { watches: [], error: '文档监听列表响应无效' };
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
export function relTime(ms: number | undefined): string {
  if (!ms || !Number.isFinite(ms)) return '—';
  const sec = Math.max(0, Math.floor((Date.now() - ms) / 1000));
  if (sec < 60) return `${sec}s 前`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min}m 前`;
  const h = Math.floor(min / 60);
  if (h < 24) return `${h}h 前`;
  return `${Math.floor(h / 24)}d 前`;
}

/** 结局 → 展示语义。not-mentioned / self-authored 是**正常**丢弃，不能标红。 */
export function outcomeMeta(o: DocWatchOutcome | undefined): {
  kind: 'ok' | 'normal' | 'warn' | 'error';
  label: string;
  hint: string;
} {
  switch (o) {
    case 'dispatched':
      return { kind: 'ok', label: '已投递', hint: '过了全部闸口，已喂给会话' };
    case 'not-mentioned':
      return { kind: 'normal', label: '未 @ 本 bot', hint: 'mention-only 下的正常丢弃：这条评论没 @ 本 bot' };
    case 'self-authored':
      return { kind: 'normal', label: 'bot 自己的回复', hint: '自触发拦截，正常' };
    case 'empty-text':
      return { kind: 'warn', label: '纯 @ 无正文', hint: '有人 @ 了 bot 但一个字没打；文档里已留 ❌ 标记' };
    case 'no-comment':
      return { kind: 'error', label: '读不到评论正文', hint: '评论未投递给会话；请查看具体错误并检查文档权限、授权或网络' };
    case 'trigger-missing':
      return { kind: 'warn', label: '回复串未补全', hint: '飞书分页未补全，这条评论的正文读不到' };
    case 'audit-rejected':
      return { kind: 'error', label: '审计门拒绝', hint: '非 owner 触发且通知 owner 失败 —— 已拒绝回复' };
    case 'poll-failed':
      return { kind: 'error', label: '轮询失败', hint: '应用身份读该文档失败：功能配着但不会再触发，需要处理' };
    case 'poll-circuit-open':
      return {
        kind: 'error',
        label: '监听已熔断',
        hint: '连续返回永久错误（失权/删除）：已停止高频空轮询，转为 10 分钟慢探测；恢复授权或重新拉回后自动回岗',
      };
    default:
      return { kind: 'normal', label: '尚无记录', hint: '自升级以来还没有评论事件命中这篇文档' };
  }
}
