// Scroll-regression fixture: full SettingsBody inside the production app shell
// (topbar + chrome-body + workspace + main), so the main scroll container and
// sticky .settings-nav geometry match the real dashboard. Synthetic data only.
import React from 'react';
import { createRoot } from 'react-dom/client';
import {
  AutostartCard,
  parseSettings,
  SettingsBody,
  UpdateCard,
} from '../../src/dashboard/web/settings-page.js';

window.fetch = async (input: RequestInfo | URL) => {
  const url = String(typeof input === 'string' ? input : input.url);
  if (url.includes('/api/session-env')) {
    return Response.json({
      ok: true, scope: 'global', rows: [], reserved: { keys: [], prefixes: [] },
      redactedHostKeys: [], conflicts: [], sessions: [], tmuxServers: [], backendType: 'pty',
    });
  }
  if (url.endsWith('/api/tokens')) return Response.json({ ok: true, tokens: [] });
  return Response.json({ ok: true });
};

const settings = parseSettings({ maintenance: { autoUpdate: { enabled: true, time: '04:00' } } });

const autostartBlock = (
  <AutostartCard canWrite state={{ supported: true, enabled: false }} loading={false} error={false} busy={false} message={null} onChange={() => {}} onRetry={() => {}} />
);
const updateBlock = (
  <UpdateCard canWrite status={{
    current: '3.83.0', latest: '3.83.0', behind: false, cliBehind: false, cliUpdates: [],
    localDevInstall: false, localDevUpdatable: false, sourceReleaseAvailable: false,
    updateSupported: true, updateManager: 'npm', updateCommand: null,
    node: { ok: true, version: '22.20.0', required: '22' },
    installs: { entries: [], multiple: false },
  } as any} statusError={null} changelog={null} changelogOpen={false} changelogOk
    changelogRateLimited={false} releasesUrl="" busy={false} message={null}
    onCheck={() => {}} onToggleChangelog={() => {}} onUpdate={() => {}} onRestart={() => {}} />
);

createRoot(document.getElementById('app-root')!).render(
  <div className="app-shell">
    <header className="topbar">
      <div className="topbar-left"><strong className="brand-wordmark">Botmux</strong></div>
    </header>
    <div className="chrome-body">
      <aside className="sidebar" style={{paddingTop: 18}}>
        <div style={{display: 'grid', gap: 10, fontSize: 13}}>
          <p style={{margin: '0 0 6px', fontWeight: 700, color: 'var(--fg)'}}>数字员工</p>
          {['会话总览', 'Bot 配置', '角色管理', 'Skill 管理', '定时任务', '系统设置'].map((label, i) => (
            <span key={label} style={{
              padding: '7px 10px', borderRadius: 8,
              background: i === 5 ? 'color-mix(in srgb, var(--accent) 10%, transparent)' : 'transparent',
              color: i === 5 ? 'var(--accent-strong)' : 'var(--muted)', fontWeight: i === 5 ? 600 : 400,
            }}>{label}</span>
          ))}
        </div>
      </aside>
      <div className="workspace">
        <main id="root">
          <SettingsBody
            settings={settings}
            canWrite
            bound={false}
            savingKey={null}
            message={null}
            autostartBlock={autostartBlock}
            updateBlock={updateBlock}
            feishuLoginQr={null}
            onCloseFeishuLoginQr={() => {}}
            onFeishuLoginQr={() => {}}
            onSave={async () => {}}
          />
        </main>
      </div>
    </div>
  </div>,
);
