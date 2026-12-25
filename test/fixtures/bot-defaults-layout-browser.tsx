// Real configuration page inside a viewport-sized dashboard shell. API calls are
// intercepted by the browser test; no local bot configuration is read or changed.
import React from 'react';
import {createRoot} from 'react-dom/client';
import {BotDefaultsPage} from '../../src/dashboard/web/bot-defaults-page.js';
import {publishProviderRoster} from '../../src/dashboard/web/provider-roster.js';

import {registerDashboardDictionary} from '../../src/dashboard/web/i18n.js';
import {zh} from '../../src/dashboard/web/i18n-zh.js';

registerDashboardDictionary('zh', zh);
const wecom = new URLSearchParams(location.hash.split('?')[1]).get('provider') === 'wecom';
publishProviderRoster('lark', wecom ? 0 : 2);
publishProviderRoster('wecom', wecom ? 1 : 0);

createRoot(document.getElementById('app-root')!).render(
  <div style={{display: 'flex', flexDirection: 'column', height: '100%'}}>
    <header style={{height: 56, flex: '0 0 56px', display: 'flex', alignItems: 'center', paddingInline: 24, borderBottom: '1px solid var(--border-soft)', fontWeight: 600}}>Botmux Dashboard</header>
    <div style={{display: 'flex', flex: 1, minHeight: 0}}>
      <aside className="fixture-sidebar" style={{width: 208, flexShrink: 0, padding: 20, borderRight: '1px solid var(--border-soft)', background: 'var(--surface)'}}>
        <p>数字员工</p><nav style={{display: 'grid', gap: 20}}><span>角色管理</span><span>Skill 管理</span><strong style={{color: 'var(--accent-strong)'}}>Bot 配置</strong><span>Agent</span></nav>
      </aside>
      <main style={{padding: 24, width: 'auto', marginRight: 0, boxSizing: 'border-box'}}><BotDefaultsPage /></main>
    </div>
  </div>,
);
