// 匿名 Dashboard 外壳中的生产页面：所有数据均由浏览器测试拦截，不连接真实 daemon。
import React from 'react';
import { createRoot } from 'react-dom/client';
import '../helpers/dashboard-i18n-register.js';
import { AgentsPage } from '../../src/dashboard/web/agents-page.js';
import { BotDefaultsPage } from '../../src/dashboard/web/bot-defaults-page.js';
import { ConfirmModalRoot } from '../../src/dashboard/web/confirm-modal.js';
import { publishProviderRoster } from '../../src/dashboard/web/provider-roster.js';
import { ui } from '../../src/dashboard/web/ui.js';

ui.setLocale('zh');
publishProviderRoster('lark', 2);
publishProviderRoster('wecom', 0);

function NavIcon() {
  return <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" aria-hidden="true">
    <rect x="2.5" y="2.5" width="11" height="11" rx="3" />
  </svg>;
}

function DashboardFixture() {
  const agents = location.hash.startsWith('#/agents');
  return <>
    <div className="aurora" aria-hidden="true"><i className="a1" /><i className="a2" /><i className="a3" /></div>
    <div className="app-shell">
      <header className="topbar">
        <div className="topbar-left"><div className="topbar-brand-block">
          <a className="brand" href="#/bot-defaults">
            <span className="brand-mark" aria-hidden="true">B</span>
            <strong className="brand-wordmark">Botmux</strong>
            <span className="brand-product">Dashboard</span>
          </a>
        </div></div>
        <div className="topbar-center" />
        <div className="topbar-actions"><span className="topbar-owner-placeholder" aria-label="匿名用户">UI</span></div>
      </header>
      <div className="chrome-body">
        <aside className="sidebar">
          <div className="sidebar-workspace-bar"><span className="sidebar-workspace-label">全部功能</span></div>
          <nav className="sidebar-nav" aria-label="Dashboard">
            <div className="nav-group">
              <div className="nav-group-title">数字员工</div>
              <a href="#/bot-defaults" className={agents ? '' : 'active'}><NavIcon /><span className="sidebar-nav-label">Bot 配置</span></a>
              <a href="#/agents?agent=ag_demo" className={agents ? 'active' : ''}><NavIcon /><span className="sidebar-nav-label">Agent</span></a>
            </div>
          </nav>
        </aside>
        <div className="workspace">
          <main id="root">{agents ? <AgentsPage /> : <BotDefaultsPage />}</main>
        </div>
      </div>
    </div>
    <ConfirmModalRoot />
  </>;
}

createRoot(document.getElementById('app-root')!).render(<DashboardFixture />);
