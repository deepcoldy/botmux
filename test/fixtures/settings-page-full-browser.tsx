// 完整生产设置页夹具：挂载真实 SettingsPage（含 .page.settings-page >
// .page-heading 与真实 #/settings?section= 深链 effect），外套生产 app-shell
// （topbar + chrome-body + workspace > main）。用于回归「夹具漏掉 page-heading
// 导致导航限高几何失真」与「深链高亮被多列几何抢走」两类问题。合成数据。
import React from 'react';
import { createRoot } from 'react-dom/client';
import { SettingsPage } from '../../src/dashboard/web/settings-page.js';

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

window.fetch = async (input: RequestInfo | URL): Promise<Response> => {
  const url = String(typeof input === 'string' ? input : input.url);
  if (url.includes('/api/settings')) {
    return json({ ok: true, authed: true, bound: false, platforms: [], settings: {} });
  }
  if (url.includes('/api/autostart')) {
    return json({ ok: true, state: { supported: true, enabled: false } });
  }
  if (url.includes('/api/update/status')) {
    return json({
      ok: true, current: '3.83.0', latest: '3.83.0', behind: false, cliBehind: false,
      updateAvailable: false, updateSupported: true, updateManager: 'npm',
      node: { ok: true, version: '22.20.0', required: '22' },
      installs: { entries: [], multiple: false }, cliUpdates: [],
    });
  }
  if (url.includes('/api/tokens')) return json({ ok: true, tokens: [] });
  if (url.includes('/api/session-env')) {
    return json({
      ok: true, scope: 'global', rows: [], reserved: { keys: [], prefixes: [] },
      redactedHostKeys: [], conflicts: [], sessions: [], tmuxServers: [], backendType: 'pty',
    });
  }
  return json({ ok: true });
};

createRoot(document.getElementById('app-root')!).render(
  <div className="app-shell">
    <header className="topbar">
      <div className="topbar-left"><strong className="brand-wordmark">Botmux</strong></div>
    </header>
    <div className="chrome-body">
      <aside className="sidebar" style={{ paddingTop: 18 }}>
        <div style={{ display: 'grid', gap: 10, fontSize: 13 }}>
          <p style={{ margin: '0 0 6px', fontWeight: 700, color: 'var(--fg)' }}>数字员工</p>
          {['会话总览', 'Bot 配置', '角色管理', 'Skill 管理', '定时任务', '系统设置'].map(label => (
            <span key={label} style={{ padding: '7px 10px', borderRadius: 8, color: 'var(--muted)' }}>{label}</span>
          ))}
        </div>
      </aside>
      <div className="workspace">
        <main id="root">
          <SettingsPage />
        </main>
      </div>
    </div>
  </div>,
);
