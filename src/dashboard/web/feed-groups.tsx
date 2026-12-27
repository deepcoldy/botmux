import type React from 'react';
import { useEffect, useState } from 'react';
import { startVisibilityAwarePolling } from './visibility-poll.js';
import {
  dashboardAuthDenialText,
  loadFailureText,
  loadJson,
  readJsonBody,
  workbenchScopeDenialText,
  LoadFailureNotice,
  type LoadFailure,
} from './load-failure.js';

/**
 * 飞书标签（feed group）的读取 + 用户授权状态机，供「新建群聊」（groups 页）与
 * 「新建会话」（sessions 页）两个对话框共用：
 *
 *   GET  /api/feed-groups               → 标签列表 + 当前使用的 larkAppId
 *   GET  /api/feed-groups/auth-url      → 发起用户授权，拿到飞书授权链接
 *   POST /api/feed-groups/oauth-callback → 远程部署时手动粘贴回调地址完成授权
 *
 * 授权链接出现后每秒轮询一次 /api/feed-groups：本机部署时飞书回调由 daemon 自动
 * 接住，轮询一成功就关掉授权弹层；远程部署则保留弹层，让用户粘贴回调地址。
 *
 * 只有接口明确回 `user_login_required`（缺飞书标签的用户授权）时才给「立即授权」；
 * 网络失败、Dashboard 自身登录失效（401 HTML 页）等其它失败给如实的原因 + 重试，
 * 否则用户会被引去做一次与故障无关的飞书授权。
 */

export type FeedGroupOption = { groupId: string; name: string; type?: string };

type FeedGroupsLoaded = { groups: FeedGroupOption[]; appId: string };

/** 读取失败是否是「缺飞书标签用户授权」——只有这种失败，「立即授权」才是对的补救。 */
function feedGroupNeedsFeishuAuth(failure: LoadFailure | null): boolean {
  return failure?.kind === 'http' && failure.code === 'user_login_required';
}

function feedGroupFailureText(failure: LoadFailure): string {
  // 飞书授权缺失时沿用服务端的说明（它会指向「立即授权」按钮）。
  if (feedGroupNeedsFeishuAuth(failure) && failure.kind === 'http' && failure.message) return failure.message;
  return loadFailureText(failure);
}

async function fetchFeedGroups(): Promise<{ ok: true; loaded: FeedGroupsLoaded } | { ok: false; failure: LoadFailure }> {
  const result = await loadJson<{ groups?: unknown; larkAppId?: unknown }>('/api/feed-groups');
  if (!result.ok) return result;
  return {
    ok: true,
    loaded: {
      groups: Array.isArray(result.body.groups) ? result.body.groups : [],
      appId: typeof result.body.larkAppId === 'string' ? result.body.larkAppId : '',
    },
  };
}

export interface UseFeedGroupsOptions {
  /** 为 false 时不读取标签列表（对话框未打开 / 已出结果）。默认 true。 */
  enabled?: boolean;
  /** 变化时重新读取（对话框每次重新打开）。不传则只在挂载时读一次。 */
  reloadKey?: unknown;
  /** 授权发起 / 完成失败时回调；各页自己决定用 toast 还是对话框内错误行展示。 */
  onAuthError(kind: 'open' | 'complete', reason: string): void;
}

export function useFeedGroups(options: UseFeedGroupsOptions) {
  const enabled = options.enabled ?? true;
  const [groups, setGroups] = useState<FeedGroupOption[]>([]);
  const [appId, setAppId] = useState('');
  const [selectedId, setSelectedId] = useState('');
  const [newName, setNewName] = useState('');
  const [loading, setLoading] = useState(enabled);
  const [failure, setFailure] = useState<LoadFailure | null>(null);
  const [retryCount, setRetryCount] = useState(0);
  const [authSubmitting, setAuthSubmitting] = useState(false);
  const [authUrl, setAuthUrl] = useState('');
  const [callbackUrl, setCallbackUrl] = useState('');

  const applyLoaded = (loaded: FeedGroupsLoaded) => {
    setGroups(loaded.groups);
    setAppId(loaded.appId);
    setFailure(null);
  };
  const closeAuth = () => {
    setAuthUrl('');
    setCallbackUrl('');
  };

  useEffect(() => {
    if (!enabled) return undefined;
    let alive = true;
    setLoading(true);
    void fetchFeedGroups()
      .then(result => {
        if (!alive) return;
        if (result.ok) applyLoaded(result.loaded);
        else setFailure(result.failure);
      })
      .finally(() => { if (alive) setLoading(false); });
    return () => { alive = false; };
  }, [enabled, options.reloadKey, retryCount]);

  useEffect(() => {
    if (!authUrl) return undefined;
    let alive = true;
    const stopPolling = startVisibilityAwarePolling(async () => {
      const result = await fetchFeedGroups();
      // 授权未完成时读取仍失败：弹层保留，远程部署走手动粘贴回调。
      if (!alive || !result.ok) return;
      applyLoaded(result.loaded);
      closeAuth();
    }, 1_000, { refreshOnVisible: true });
    return () => { alive = false; stopPolling(); };
  }, [authUrl]);

  async function openLogin(): Promise<void> {
    // 当前失败响应携带的 loginAppId 是服务端按本次失败选出的恢复目标，优先级
    // 最高；appId 是上一次成功加载留下的旧值（失败时不清空），只能在响应未带
    // loginAppId 时作兼容兜底。否则「先成功加载（appId=旧 bot）→ reload 进入
    // 混合失败（loginAppId=当前 bot）→ 点授权」会把 OAuth 发给旧 bot。
    const failureAppId = failure?.kind === 'http' ? failure.authAppId : undefined;
    const targetAppId = failureAppId || appId || '';
    const query = targetAppId ? `?larkAppId=${encodeURIComponent(targetAppId)}` : '';
    const response = await fetch(`/api/feed-groups/auth-url${query}`);
    const read = await readJsonBody(response);
    // body 流中断：未标记 scope 的 401 按网络失败处理；workbench scope 由响应头
    // 权威标识，仍给工作台权限指引（全局守卫对该 scope 是 ignore，这是唯一提示）。
    if ('streamFailure' in read) {
      options.onAuthError('open', workbenchScopeDenialText(response) ?? loadFailureText({ kind: 'network' }));
      return;
    }
    const body: any = read.body ?? {};
    if (!response.ok || !body.authUrl) {
      options.onAuthError('open', dashboardAuthDenialText(response, read.body) ?? body.error ?? `HTTP ${response.status}`);
      return;
    }
    setAuthUrl(String(body.authUrl));
    setCallbackUrl('');
  }

  async function completeLogin(pastedUrl: string): Promise<void> {
    setAuthSubmitting(true);
    try {
      const response = await fetch('/api/feed-groups/oauth-callback', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ callbackUrl: pastedUrl.trim() }),
      });
      const read = await readJsonBody(response);
      if ('streamFailure' in read) {
        throw new Error(workbenchScopeDenialText(response) ?? loadFailureText({ kind: 'network' }));
      }
      const body: any = read.body ?? {};
      if (!response.ok || !body.ok) {
        throw new Error(dashboardAuthDenialText(response, read.body) ?? body.message ?? body.error ?? `HTTP ${response.status}`);
      }
      const reloaded = await fetchFeedGroups();
      if (!reloaded.ok) throw new Error(feedGroupFailureText(reloaded.failure));
      applyLoaded(reloaded.loaded);
      closeAuth();
    } catch (err) {
      options.onAuthError('complete', err instanceof Error ? err.message : String(err));
    } finally {
      setAuthSubmitting(false);
    }
  }

  return {
    groups,
    /** 当前读取标签所用的 larkAppId；创建请求里的 feedGroupAppId 取它。 */
    appId,
    loading,
    /** 读取失败的展示文案；空串表示没有失败。 */
    error: failure ? feedGroupFailureText(failure) : '',
    failure,
    /** 只有缺飞书标签授权时为 true；此时才提供「立即授权」。 */
    needsFeishuAuth: feedGroupNeedsFeishuAuth(failure),
    /** 重新读取标签列表（非授权类失败的「重试」）。 */
    reload() {
      setRetryCount(count => count + 1);
    },
    selectedId,
    newName,
    select(nextId: string, nextNewName: string) {
      setSelectedId(nextId);
      setNewName(nextNewName);
    },
    authUrl,
    callbackUrl,
    authSubmitting,
    setCallbackUrl,
    cancelAuth: closeAuth,
    openLogin,
    completeLogin,
    /** 对话框重新打开时清掉选择 / 错误 / 授权弹层（不动已读到的标签列表）。 */
    reset() {
      setSelectedId('');
      setNewName('');
      setFailure(null);
      closeAuth();
    },
  };
}

export type FeedGroupsState = ReturnType<typeof useFeedGroups>;

/**
 * 读取失败时的提示行。缺飞书标签授权时给「立即授权」按钮；其它失败（网络、Dashboard
 * 登录失效、接口报错）给原因 + 「重试」。`className` 是各页自己的样式钩子。
 */
export function FeedGroupAuthPrompt(props: { feed: FeedGroupsState; className: string }): React.JSX.Element | null {
  const { feed } = props;
  if (!feed.failure) return null;
  if (!feed.needsFeishuAuth) {
    return <LoadFailureNotice failure={feed.failure} className={props.className} onRetry={feed.reload} />;
  }
  return (
    <div className={props.className}>
      <small>{feed.error}</small>{' '}
      <button type="button" disabled={feed.authSubmitting} onClick={() => void feed.openLogin()}>
        {feed.authSubmitting ? '正在完成授权…' : '立即授权'}
      </button>
      <small> 授权后会弹窗提示你粘贴回调地址。</small>
    </div>
  );
}

/** 授权弹层：跳转飞书授权 + 远程部署时粘贴回调地址。`titleId` 供 aria-labelledby，两个对话框各用各的避免 id 冲突。 */
export function FeedGroupAuthOverlay(props: { feed: FeedGroupsState; titleId: string }): React.JSX.Element | null {
  const { feed, titleId } = props;
  if (!feed.authUrl) return null;
  return (
    <div className="feed-group-auth-overlay">
      <section className="feed-group-auth-card" role="dialog" aria-modal="true" aria-labelledby={titleId}>
        <h3 id={titleId}>授权飞书标签</h3>
        <p>点击下面的按钮，在飞书页面确认授权。如果 BotMux 与浏览器在同一台电脑，确认后会自动完成授权。如果 BotMux 运行在远程虚拟机上，浏览器会因无法访问本机地址 <code>127.0.0.1:9768</code> 而显示“无法访问”；此时请复制地址栏中的完整链接并粘贴到下方。</p>
        <button type="button" className="primary feed-group-auth-open" onClick={() => window.open(feed.authUrl, '_blank', 'noopener')}>跳转飞书授权</button>
        <label>
          <span>请把点击授权后的完整链接粘贴在这里</span>
          <input type="url" value={feed.callbackUrl} placeholder="http://127.0.0.1:9768/callback?code=…&state=…" onChange={event => feed.setCallbackUrl(event.currentTarget.value)} />
        </label>
        <div className="actions">
          <button type="button" onClick={feed.cancelAuth}>取消</button>
          <button type="button" className="primary" disabled={!feed.callbackUrl.trim() || feed.authSubmitting} onClick={() => void feed.completeLogin(feed.callbackUrl)}>
            {feed.authSubmitting ? '正在完成授权…' : '完成授权'}
          </button>
        </div>
      </section>
    </div>
  );
}
