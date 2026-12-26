import type React from 'react';
import { useEffect, useMemo, useState } from 'react';
import {
  buildWorkbenchHash,
  groupWorkbenchSessions,
  workbenchExternalTerminalHref,
  workbenchPreviewHref,
  workbenchSessionTitle,
  workbenchTerminalHref,
  type WorkbenchSessionRow,
  type WorkbenchTerminalLocation,
} from './agent-workbench-model.js';
import {
  buildChatAppLink,
  buildWorkbenchLoginUrl,
  buildWorkbenchWebAppLink,
  type FeishuJsApi,
  type WorkbenchH5Context,
} from './agent-workbench-chat.js';
import { createWorkbenchApi, type WorkbenchApi } from './agent-workbench-api.js';
import {
  WorkbenchAppearanceMenu,
  useWorkbenchAppearanceRoot,
} from './agent-workbench-appearance-menu.js';
import { WorkbenchSessionList, useWorkbenchRows } from './agent-workbench-session-list.js';
import { WorkbenchLinkedSessionNotice, type WorkbenchLinkedSession } from './agent-workbench-linked-session.js';
// 终端面板用的同一份触屏契约（P1-17）：坞里的终端链接不能自己另发一条裸 Cookie 地址。
import { useTerminalViewLink, useTouchEnvironment } from './agent-workbench-touch.js';
// Web Terminal 能力矩阵的唯一来源：ZMX 只暴露纯文本 history 屏、无法重建 ANSI TUI，
// 不支持 xterm Web 终端（src/adapters/backend/capabilities.ts）。坞的取链通道必须
// 按后端能力门控，否则 ZMX 行会被当成可恢复终端而永久轮询失败（复审 6200666440 P2）。
import { backendSupportsWebTerminal } from '../../adapters/backend/capabilities.js';
import type { BackendType } from '../../adapters/backend/types.js';
import { useT } from './react-hooks.js';

export interface AgentWorkbenchDockViewProps {
  sessions: readonly WorkbenchSessionRow[];
  online: boolean;
  authenticated: boolean;
  /** 本机完整管理身份（`ui.authed`）。同完整工作台：只决定 ⋯ 菜单里那一项
   *  「常驻链接」画不画，缺省 false = fail closed。 */
  manageAuthed?: boolean;
  initialSessionId?: string | null;
  linkedSession?: WorkbenchLinkedSession | null;
  locale?: string;
  now?: number;
  api?: WorkbenchApi;
  h5Context?: WorkbenchH5Context | null;
  sdk?: FeishuJsApi | null;
  targetOrigin?: string;
  location?: WorkbenchTerminalLocation | null;
  onRouteChange?(hash: string): void;
}

function firstSessionId(sessions: readonly WorkbenchSessionRow[]): string | null {
  const groups = groupWorkbenchSessions(sessions);
  return groups['needs-you'][0]?.sessionId ?? groups.active[0]?.sessionId ?? groups.recent[0]?.sessionId ?? null;
}

export function AgentWorkbenchDockView(props: AgentWorkbenchDockViewProps): React.JSX.Element {
  const tr = useT();
  const api = useMemo(() => props.api ?? createWorkbenchApi(), [props.api]);
  // 坞和完整工作台是同一份外观：挂载期间落到文档根，离开时还回全站机制。
  useWorkbenchAppearanceRoot();
  const rows = useWorkbenchRows(props.sessions);
  const [selectedId, setSelectedId] = useState(props.initialSessionId ?? firstSessionId(props.sessions));
  // The first SSE inventory may arrive after the dock's initial render.
  useEffect(() => {
    if (selectedId === null && !props.initialSessionId) {
      const first = firstSessionId(props.sessions);
      if (first) setSelectedId(first);
    }
  }, [selectedId, props.initialSessionId, props.sessions]);
  const [h5, setH5] = useState<WorkbenchH5Context | null>(props.h5Context ?? null);
  const selected = rows.find(session => session.sessionId === selectedId) ?? null;
  const targetOrigin = props.targetOrigin ?? (typeof window === 'undefined' ? 'https://dashboard.invalid' : window.location.origin);
  const location = props.location ?? (typeof window === 'undefined' ? null : window.location);

  useEffect(() => {
    if (props.h5Context !== undefined) return undefined;
    const controller = new AbortController();
    void api.getH5Context(controller.signal).then(setH5);
    return () => controller.abort();
  }, [api, props.h5Context]);

  const select = (sessionId: string) => {
    setSelectedId(sessionId);
    const hash = buildWorkbenchHash('dock', sessionId);
    if (props.onRouteChange) props.onRouteChange(hash);
    else if (typeof window !== 'undefined') window.history.replaceState(window.history.state, '', hash);
  };

  const appCenterLink = selected && h5?.enabled
    ? buildWorkbenchWebAppLink({
        appId: h5.appId,
        brand: h5.brand,
        surface: 'main',
        targetOrigin,
        sessionId: selected.sessionId,
      })
    : null;
  // P1-17：坞里的「终端链接」和完整工作台的终端面板走同一条鉴权分岔。
  // 以前这里永远发裸的同源 /s/<id>，而 iOS WebView 发 WebSocket 升级时不带 Cookie，
  // 于是手机上点开只有一片 403 空白——和当初手机端整页空白是同一个根因。触屏（以及
  // 任何没有 Dashboard Cookie 的场合）改成先换一条短时 viewToken 只读链接再放进
  // href；桌面登录态照旧用同源地址，它捎带接管授权，绕道反而丢功能。
  const touch = useTouchEnvironment();
  const cookieTerminalLink = selected ? workbenchTerminalHref(selected, location) : null;
  // 外部 Riff 终端本来就是别的 origin，能力凭证对它无效，保持原样直接跳。
  const externalTerminalLink = selected ? workbenchExternalTerminalHref(selected) : null;
  // 取链通道只由鉴权方式决定（触屏 / 未登录走 viewToken），不能以 cookieTerminalLink
  // 非空为前提：会话被空闲挂起时 suspendWorker 会清空 session.webPort 并下发
  // status=dormant + webPort:null，workbenchTerminalHref 据此返回 null，但同源
  // /s/<id> 代理入口与 view-link 路由仍在——路由会明确回 503 terminal_suspended，
  // hook 据此显示挂起态并每 8 秒重试、唤醒后换新链。若沿用 webPort 门控，坞里的
  // 「会话已挂起」对真实挂起行永远不可达（复审 6200604604 P2）。
  // Riff 外部终端走自己的地址；已关闭会话没有可恢复的终端，维持原来的「无终端」；
  // 未选会话时不发取链请求。
  // 后端能力按能力矩阵判断（当前仅 zmx 不支持 Web Terminal）：行上 backendType 来自
  // 服务端同一 BackendType 投影，缺省按 pty/tmux 系支持处理（与 session-card-model、
  // worker-pool 的判定一致）。这里刻意不看 webPort——支持终端的会话被空闲挂起时
  // webPort 会被 suspendWorker 清空（上一轮 P2），那正是要显示挂起态并轮询重连的行。
  const backendSupportsTerminal = selected?.backendType === undefined
    || backendSupportsWebTerminal(selected.backendType as BackendType);
  const wantsViewToken = !!selected
    && backendSupportsTerminal
    && !externalTerminalLink
    && (touch || !props.authenticated)
    && selected.status !== 'closed';
  const viewLink = useTerminalViewLink({
    api,
    sessionId: selected?.sessionId ?? '',
    enabled: wantsViewToken,
  });
  // 触屏没有裸回退：链接没到手就摆等待/重试，绝不退回同源地址——那条路在 iOS 上必然
  // 是 403 空白，摆出来只会让人以为终端坏了。
  const terminalLink = wantsViewToken ? viewLink.link?.url ?? null : cookieTerminalLink;
  const previewLink = selected ? workbenchPreviewHref(selected) : null;

  return (
    <main className="agent-workbench-dock" data-surface="sidebar" style={{ minWidth: 350 }}>
      <header className="wb-dock-header">
        <div><span aria-hidden="true">◖</span><strong>{tr('workbench.dock.title')}</strong></div>
        <span className={props.online ? 'is-online' : 'is-offline'}>{props.online ? tr('workbench.dock.online') : tr('workbench.dock.offline')}</span>
        {/* 精简形态头部放不下单列图标，外观仍走 ⋯ 菜单——和完整工作台同一个状态源。 */}
        <WorkbenchAppearanceMenu standingLink={props.manageAuthed === true} api={api} />
      </header>
      <WorkbenchSessionList
        sessions={rows}
        selectedSessionId={selectedId}
        linkedSessionId={props.linkedSession?.id}
        locale={props.locale}
        now={props.now}
        online={props.online}
        onSelect={select}
      />
      <section className="wb-dock-actions" aria-live="polite">
        {selected ? (
          <>
            <div className="wb-dock-selected">
              <strong title={workbenchSessionTitle(selected)}>{workbenchSessionTitle(selected)}</strong>
              <span>{selected.botName || selected.larkAppId || 'Bot'} · {selected.status}</span>
            </div>
            {!props.authenticated ? (
              <a className="wb-primary-action" href={buildWorkbenchLoginUrl(h5?.entryPath ?? '/auth/feishu', 'dock', selected.sessionId)}>
                {tr('workbench.dock.loginToContinue')}
              </a>
            ) : appCenterLink ? (
              <a className="wb-primary-action" href={appCenterLink}>{tr('workbench.dock.openFullWorkbench')}</a>
            ) : (
              <a className="wb-primary-action" href={buildWorkbenchHash('main', selected.sessionId)} target="_top">
                {tr('workbench.dock.openFullWorkbench')}
              </a>
            )}
            <div className="wb-dock-action-grid">
              {/* Same contract as the Dashboard's own chat control: a real link
                  the client can claim. Scripting this open (window.open, or
                  location.assign as a "fallback") navigates the Dock away
                  instead of letting Feishu place the chat beside it. */}
              {selected.chatId
                ? (
                  <a
                    href={selected.feishuChatLink || buildChatAppLink(selected.chatId, h5?.brand)}
                    target="_blank"
                    rel="noopener"
                  >{tr('workbench.dock.openChat')}</a>
                )
                : <span aria-disabled="true">{tr('workbench.dock.noChat')}</span>}
              {terminalLink
                ? <a href={terminalLink} target="_blank" rel="noopener noreferrer">{tr('workbench.dock.terminalLink')}</a>
                : wantsViewToken
                  ? (viewLink.phase === 'failed'
                    ? <button type="button" onClick={viewLink.retry}>{tr('workbench.dock.terminalRetry')}</button>
                    : <span aria-disabled="true">{viewLink.phase === 'suspended' ? tr('workbench.terminal.suspended') : tr('workbench.dock.terminalPreparing')}</span>)
                  : <span aria-disabled="true">{tr('workbench.dock.noTerminal')}</span>}
              {previewLink ? <a href={previewLink} target="_blank" rel="noopener noreferrer">{tr('workbench.dock.webLink')}</a> : <span aria-disabled="true">{tr('workbench.dock.noWebPreview')}</span>}
            </div>
          </>
        ) : props.linkedSession && props.linkedSession.id === selectedId
          ? <WorkbenchLinkedSessionNotice link={props.linkedSession} /> : <p>{tr('workbench.dock.selectSession')}</p>}
      </section>
      <footer>{tr('workbench.dock.footer')}</footer>
    </main>
  );
}
