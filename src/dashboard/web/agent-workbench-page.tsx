import { DutySessionsPage } from './duty-sessions-page.js';
import type React from 'react';
import { useEffect, useState } from 'react';
import { mountReactPage, type PageDisposer } from './react-mount.js';
import { useDashboardLocale, useDashboardStore, useT } from './react-hooks.js';
import { ui } from './ui.js';
import { parseWorkbenchHash, type WorkbenchSessionRow } from './agent-workbench-model.js';
import { AgentWorkbenchView } from './agent-workbench-view.js';
import { useWorkbenchLinkedSession } from './agent-workbench-linked-session.js';

function AgentWorkbenchRoutePage(): React.JSX.Element {
  const tr = useT();
  const dashboardLocale = useDashboardLocale();
  const snapshot = useDashboardStore();
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 30_000);
    return () => window.clearInterval(timer);
  }, []);
  const route = parseWorkbenchHash(window.location.hash);
  const initialSessionId = route?.surface === 'main' ? route.sessionId : null;
  const linkedSession = useWorkbenchLinkedSession(initialSessionId, snapshot);
  const sessions = [...snapshot.sessions.values()] as WorkbenchSessionRow[];
  const canGuide = ui.authed || ui.workbenchCapabilities.canRequestGuidance;
  if (new URLSearchParams(location.search).get('duty') === '1') {
    return canGuide ? <DutySessionsPage sessions={sessions} /> : <p>{tr('dutySessions.authRequired')}</p>;
  }
  return (<>
    {canGuide && <a className="wg-entry" href="?duty=1#/agent-workbench">{tr('dutySessions.title')}</a>}
    <AgentWorkbenchView
      sessions={sessions}
      online={snapshot.online}
      authenticated={ui.workbenchAuthed}
      // P1-4：写操作入口（定位/接管/交互）各看服务端投影的对应布尔，不再由
      // workbenchAuthed 一个布尔包办；跳转是行数据提供的只读 AppLink。
      capabilities={ui.workbenchCapabilities}
      // 「常驻链接」是管理面能力，只认本机完整管理身份（loadAuthState 从
      // /api/settings 的 authed 写入；H5/平台身份在那里就被置 false）。
      manageAuthed={ui.authed}
      initialSessionId={initialSessionId}
      linkedSession={linkedSession}
      locale={dashboardLocale === 'en' ? 'en' : 'zh-CN'}
      now={now}
    />
  </>);
}

export function renderAgentWorkbenchPage(root: HTMLElement): PageDisposer {
  return mountReactPage(root, <AgentWorkbenchRoutePage />);
}
