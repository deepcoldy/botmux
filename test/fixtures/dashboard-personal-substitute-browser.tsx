// Real global-settings body with a deterministic, non-sensitive personal policy.
// Browser tests provide all API responses; no host configuration is read or written.
import React from 'react';
import { createRoot } from 'react-dom/client';
import { parseSettings, SettingsBody } from '../../src/dashboard/web/settings-page.js';

const settings = parseSettings({
  personalSubstitute: {
    enabled: true,
    targetBotAppId: 'cli_demo_target',
    targets: [{ openId: 'ou_demo_owner', name: 'Owner（示例）' }],
    enableGroup: true,
    enableDm: false,
    chatScope: 'allowlist',
    chats: ['oc_demo_engineering'],
    excludedChats: ['oc_demo_external'],
    allowExternal: false,
    replyMode: 'thread',
    requireMention: true,
    triggerPrefixes: ['/ai', '!ai'],
    groupRequirePrefix: true,
    dmRequirePrefix: false,
    keywords: ['请代答', '帮忙回复'],
    trustedSenderOpenIds: ['ou_demo_collaborator'],
    ignoredSenderOpenIds: ['ou_demo_muted'],
    ignoreMentionsBetweenTargets: true,
    dutyMode: {
      enabled: true,
      until: Date.parse('2026-12-21T18:00:00+08:00'),
      allowMentionWithoutPrefix: true,
      allowDmWithoutPrefix: false,
    },
    ownerPresencePauseMinutes: 30,
    explicitPrefixBypassesPresencePause: true,
    pauseCommand: '/ai-pause',
    resumeCommand: '/ai-resume',
    customPrompt: '仅回答已确认的事实；不确定时明确说明，不替本人作承诺。',
    ownerSendSignature: '— 本人授权代答（示例）',
    readOnlyTools: true,
    botOptions: [{
      larkAppId: 'cli_demo_target',
      botName: '示例 Bot',
      cliId: 'claude-code',
      online: true,
      legacyReplyAsOwner: true,
      readOnlySupported: true,
    }, {
      larkAppId: 'cli_demo_other',
      botName: '另一 Bot',
      cliId: 'claude-code',
      online: false,
      legacyReplyAsOwner: true,
      readOnlySupported: true,
    }],
    legacyOwnerBotAppIds: ['cli_demo_target', 'cli_demo_other'],
  },
});

window.fetch = async input => {
  const url = String(typeof input === 'string' ? input : input.url);
  if (url.startsWith('/api/im-user-bridge/status')) {
    return Response.json({
      ok: true,
      available: true,
      bridges: [{ ready: true, authenticated: true, capabilities: ['send', 'status'] }],
    });
  }
  if (url.includes('/api/session-env')) return Response.json({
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
  return Response.json({ ok: true, tokens: [] });
};

createRoot(document.getElementById('app-root')!).render(
  <section className="page settings-page">
    <div className="page-heading">
      <div><p className="eyebrow">Botmux Dashboard</p><h1>全局设置</h1></div>
    </div>
    <SettingsBody
      settings={settings}
      canWrite
      bound={false}
      savingKey={null}
      message={null}
      autostartBlock={<React.Fragment />}
      updateBlock={<React.Fragment />}
      feishuLoginQr={null}
      onCloseFeishuLoginQr={() => {}}
      onFeishuLoginQr={() => {}}
      onSave={async () => {}}
    />
  </section>,
);
