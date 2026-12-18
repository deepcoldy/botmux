// 系统与维护组布局几何夹具：渲染生产的 SettingsBody，其中 autostart/update
// 两个 block 用真实的 AutostartCard / UpdateCard（带代表性状态），其余区块由
// SettingsBody 自己产出。e2e 测试注入生产 style.css + design-tokens.css，
// 在真实 Chromium 里测量几何，不做任何源码文本断言。
import React from 'react';
import { createRoot } from 'react-dom/client';
import {
  AutostartCard,
  parseSettings,
  SettingsBody,
  UpdateCard,
} from '../../src/dashboard/web/settings-page.js';

// 几何夹具不需要真实后端：把数据型区块喂成「空但形状完整」的快照，避免它们因
// 静态服务器回退 HTML 被 readJson 兜成 {} 而在渲染期解引用 undefined。
window.fetch = async (input: RequestInfo | URL) => {
  const url = String(typeof input === 'string' ? input : input.url);
  if (url.includes('/api/session-env')) {
    return Response.json({
      ok: true,
      scope: 'global',
      rows: [],
      reserved: { keys: [], prefixes: [] },
      redactedHostKeys: [],
      conflicts: [],
      sessions: [],
      tmuxServers: [],
      backendType: 'pty',
    });
  }
  if (url.endsWith('/api/tokens')) {
    return Response.json({ ok: true, tokens: [] });
  }
  return Response.json({ ok: true });
};

const settings = parseSettings({
  maintenance: { autoUpdate: { enabled: true, time: '04:00' } },
});

const autostartBlock = (
  <AutostartCard
    canWrite
    state={{ supported: true, enabled: false }}
    loading={false}
    error={false}
    busy={false}
    message={null}
    onChange={() => {}}
    onRetry={() => {}}
  />
);

const updateBlock = (
  <UpdateCard
    canWrite
    status={{
      current: '3.78.0',
      latest: '3.78.0',
      behind: false,
      cliBehind: false,
      cliUpdates: [],
      localDevInstall: false,
      localDevUpdatable: false,
      sourceReleaseAvailable: false,
      updateSupported: true,
      updateManager: 'npm',
      updateCommand: null,
      node: { ok: true, version: '22.20.0', required: '22' },
      installs: { entries: [], multiple: false },
    } as any}
    statusError={null}
    changelog={null}
    changelogOpen={false}
    changelogOk
    changelogRateLimited={false}
    releasesUrl=""
    busy={false}
    message={null}
    onCheck={() => {}}
    onToggleChangelog={() => {}}
    onUpdate={() => {}}
    onRestart={() => {}}
  />
);

createRoot(document.getElementById('app-root')!).render(
  <section className="page settings-page">
    <div className="page-heading">
      <div>
        <p className="eyebrow">Settings</p>
        <h1>Settings</h1>
      </div>
    </div>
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
  </section>,
);
