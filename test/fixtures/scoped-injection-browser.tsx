// Browser acceptance uses the production pages and isolated example API data.
import React from 'react';
import { createRoot } from 'react-dom/client';
import '../helpers/dashboard-i18n-register.js';
import { BotDefaultsPage } from '../../src/dashboard/web/bot-defaults-page.js';
import { ConfirmModalRoot } from '../../src/dashboard/web/confirm-modal.js';
import { AgentsPage } from '../../src/dashboard/web/agents-page.js';
import { ui } from '../../src/dashboard/web/ui.js';
import { publishProviderRoster } from '../../src/dashboard/web/provider-roster.js';
ui.init();
ui.setLocale('zh');
ui.authed = new URLSearchParams(location.search).get('scenario') !== 'readonly';
publishProviderRoster('lark', 3);
publishProviderRoster('wecom', 0);
const root = createRoot(document.getElementById('root')!);
function render() { root.render(
  <main style={{ padding: 24, width: 'auto', marginRight: 0 }}>
    {location.hash.startsWith('#/agents') ? <AgentsPage /> : <BotDefaultsPage />}
    <ConfirmModalRoot />
  </main>,
); }
render();
window.addEventListener('hashchange', render);
