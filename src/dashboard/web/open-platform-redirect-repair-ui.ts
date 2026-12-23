import type { useT } from './react-hooks.js';
import { caughtErrorText } from './bot-defaults-save.js';

/** `POST /api/open-platform/repair-redirects` 的单个 bot 结果（服务端契约见
 *  `src/setup/open-platform-redirect-repair.ts` 的 `RedirectRepairItem`）。 */
export type RedirectRepairItem = {
  appId: string;
  /** `partial` = 写成功了但 wanted 没写全（典型：最小集兜底），**不算成功**。 */
  status: 'fixed' | 'unchanged' | 'partial' | 'not_owned' | 'failed';
  message?: string;
  redirectUrls?: string[];
  missingRedirectUrls?: string[];
};

export type RedirectRepairOutcome =
  | { kind: 'ok'; items: RedirectRepairItem[] }
  /** 缺登录态（HTTP 200 + errorCode=feishu_login_required）——扫码后重试即可。 */
  | { kind: 'login_required' }
  /** 已有一批在跑（409）/ console 报错（502）/ 网络失败 / 超时。 */
  | { kind: 'error'; message: string; code?: string };

/** 静默修复的等待上限。授权按钮点下去后用户在等，不能被一次挂住的 console 请求
 *  拖到没有反馈——超时就当「没修成」，照常打开授权页（见 startAuth 的注释）。 */
const REDIRECT_REPAIR_TIMEOUT_MS = 15_000;

/** 老浏览器 / 非浏览器宿主（react-test-renderer 跑在 node 里）没有
 *  `AbortSignal.timeout` 时退化成「不设超时」，而不是抛异常挡住调用方。 */
function redirectRepairSignal(): AbortSignal | undefined {
  return typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
    ? AbortSignal.timeout(REDIRECT_REPAIR_TIMEOUT_MS)
    : undefined;
}

/** 调一次批量修复。`appIds` 省略 = 全量（本机所有符合条件的自建飞书 Bot）。
 *  这里刻意不复用 `sendJson`：它没有超时，而这条链路要打开放平台 console。 */
export async function callRepairRedirects(appIds?: string[]): Promise<RedirectRepairOutcome> {
  try {
    const r = await fetch('/api/open-platform/repair-redirects', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(appIds ? { appIds } : {}),
      signal: redirectRepairSignal(),
    });
    const body = await r.json().catch(() => ({} as any));
    if (r.ok && body?.ok === true) {
      return { kind: 'ok', items: Array.isArray(body.results) ? body.results as RedirectRepairItem[] : [] };
    }
    if (body?.errorCode === 'feishu_login_required') return { kind: 'login_required' };
    return {
      kind: 'error',
      message: String(body?.message || body?.error || `HTTP ${r.status}`),
      code: typeof body?.errorCode === 'string' ? body.errorCode : undefined,
    };
  } catch (e: any) {
    return { kind: 'error', message: caughtErrorText(e) };
  }
}

/** 整批都落到 fixed/unchanged 才算「回调地址已就绪」，否则要给用户一条提示。
 *  `partial` 刻意不在成功集合里：想要的回调地址没写全，authorize 照样可能 20029。 */
export function repairFullySucceeded(outcome: RedirectRepairOutcome): boolean {
  return outcome.kind === 'ok'
    && outcome.items.length > 0
    && outcome.items.every(item => item.status === 'fixed' || item.status === 'unchanged');
}

/** per-bot 结果文案。成功态（fixed/unchanged）用本地化标签即可——服务端消息是中文的，
 *  en 下别直接抛出去；其余状态**必须**把服务端 message 带出来：partial 的「缺了哪几条」
 *  和 failed 的真实原因都只在那句话里，吞掉它用户就只看到一个没有下一步的状态词。 */
export function repairStatusText(tr: ReturnType<typeof useT>, item: RedirectRepairItem): string {
  if (item.status === 'fixed') return tr('botDefaults.sgTagRepairStatusFixed');
  if (item.status === 'unchanged') return tr('botDefaults.sgTagRepairStatusUnchanged');
  const label = item.status === 'partial'
    ? tr('botDefaults.sgTagRepairStatusPartial')
    : item.status === 'not_owned'
      ? tr('botDefaults.sgTagRepairStatusNotOwned')
      : tr('botDefaults.sgTagRepairStatusFailed');
  const detail = item.message
    || (item.missingRedirectUrls?.length ? item.missingRedirectUrls.join('、') : '');
  return detail ? tr('botDefaults.sgTagRepairStatusDetail', { status: label, detail }) : label;
}
