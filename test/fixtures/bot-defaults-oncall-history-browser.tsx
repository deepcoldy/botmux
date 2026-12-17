// Real BotDefaultsPage + the REAL shell hashchange handler inside Chromium.
// API calls are intercepted by the browser test; no local bot config is read.
import React from 'react';
import { createRoot } from 'react-dom/client';
import { BotDefaultsPage } from '../../src/dashboard/web/bot-defaults-page.js';
import { createHashChangeHandler } from '../../src/dashboard/web/leave-guard.js';
import { findDashboardRoute } from '../../src/dashboard/web/dashboard-routes.js';
import { botDefaultsQuerySyncsInPlace } from '../../src/dashboard/web/bot-defaults-route.js';
import { publishProviderRoster } from '../../src/dashboard/web/provider-roster.js';

const wecom = new URLSearchParams(location.hash.split('?')[1]).get('provider') === 'wecom';
publishProviderRoster('lark', wecom ? 0 : 2);
publishProviderRoster('wecom', wecom ? 1 : 0);
publishProviderRoster('dingtalk', 0);

// Mirror the wiring in src/dashboard/web/app.tsx: bot-defaults query-only
// changes are synced in place instead of remounting the page.
let shellRouteCalls = 0;
(window as unknown as { __shellRouteCalls?: () => number }).__shellRouteCalls = () => shellRouteCalls;
window.addEventListener('hashchange', createHashChangeHandler({
  applyLocale: () => false,
  route: () => { shellRouteCalls += 1; },
  canSyncSameRoute: (_from, to) => findDashboardRoute(to)?.syncQueryInPlace === true && botDefaultsQuerySyncsInPlace(to),
  syncSameRoute: () => { /* shell chrome stays; page syncs itself */ },
}));

createRoot(document.getElementById('app-root')!).render(
  <div style={{ display: 'flex', flexDirection: 'column', height: '100%' }}>
    <header style={{ height: 56, flex: '0 0 56px', display: 'flex', alignItems: 'center', paddingInline: 24, borderBottom: '1px solid var(--border-soft)', fontWeight: 600 }}>Botmux Dashboard</header>
    <div style={{ display: 'flex', flex: 1, minHeight: 0 }}>
      <main style={{ padding: 24, width: 'auto', marginRight: 0, boxSizing: 'border-box' }}><BotDefaultsPage /></main>
    </div>
  </div>,
);
