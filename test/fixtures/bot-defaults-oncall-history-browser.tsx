// Real BotDefaultsPage + the REAL shell hashchange handler inside Chromium.
// API calls are intercepted by the browser test; no local bot config is read.
import React from 'react';
import { createRoot } from 'react-dom/client';
import { BotDefaultsPage } from '../../src/dashboard/web/bot-defaults-page.js';
import { createHashChangeHandler } from '../../src/dashboard/web/leave-guard.js';
import { findDashboardRoute } from '../../src/dashboard/web/dashboard-routes.js';
import { botDefaultsQueryTransitionSyncable } from '../../src/dashboard/web/bot-defaults-route.js';
import { publishProviderRoster } from '../../src/dashboard/web/provider-roster.js';

const wecom = new URLSearchParams(location.hash.split('?')[1]).get('provider') === 'wecom';
publishProviderRoster('lark', wecom ? 0 : 2);
publishProviderRoster('wecom', wecom ? 1 : 0);
publishProviderRoster('dingtalk', 0);

// Mirror the wiring in src/dashboard/web/app.tsx: bot-defaults query-only
// changes are synced in place instead of remounting the page; a full route()
// really unmounts/remounts BotDefaultsPage like the production shell does.
let shellRouteCalls = 0;
let mountKey = 0;
const appRoot = createRoot(document.getElementById('app-root')!);
function renderApp() {
  appRoot.render(
    <div style={{ display: 'flex', flexDirection: 'column', height: '100%' }}>
      <header style={{ height: 56, flex: '0 0 56px', display: 'flex', alignItems: 'center', paddingInline: 24, borderBottom: '1px solid var(--border-soft)', fontWeight: 600 }}>Botmux Dashboard</header>
      <div style={{ display: 'flex', flex: 1, minHeight: 0 }}>
        <main style={{ padding: 24, width: 'auto', marginRight: 0, boxSizing: 'border-box' }}><BotDefaultsPage key={mountKey} /></main>
      </div>
    </div>,
  );
}
(window as unknown as { __shellRouteCalls?: () => number }).__shellRouteCalls = () => shellRouteCalls;
window.addEventListener('hashchange', createHashChangeHandler({
  // Mirror applyShellLocaleFromHash: a hash carrying ?locale= is a desktop locale
  // rewrite handled by the shell branch (no route), so routedHash follows the
  // same-path update rule inside the real handler.
  applyLocale: () => new URLSearchParams(location.hash.split('?')[1] ?? '').has('locale'),
  route: () => { shellRouteCalls += 1; mountKey += 1; renderApp(); },
  canSyncSameRoute: (from, to, mounted) => findDashboardRoute(to)?.syncQueryInPlace === true && botDefaultsQueryTransitionSyncable(from, to, mounted),
  syncSameRoute: () => { /* shell chrome stays; page syncs itself */ },
}));

renderApp();
