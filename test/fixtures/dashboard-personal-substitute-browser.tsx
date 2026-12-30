// Real SettingsPage with deterministic, non-sensitive fixture data. Browser tests
// provide all API responses; no host configuration is read or written.
import React from 'react';
import '../helpers/dashboard-i18n-register.js';
import { createRoot } from 'react-dom/client';
import { SettingsPage } from '../../src/dashboard/web/settings-page.js';

declare const __PERSONAL_OWNER_TEST_DEFAULTS__: Record<
  'revoked' | 'conflict',
  Record<string, string> | null
>;

const fixtureParams = new URLSearchParams(window.location.search);
const emptyScenario = fixtureParams.get('scenario') === 'empty';
const legacyEmailScenario = fixtureParams.get('scenario') === 'legacy-email';
const platformScenarioName = fixtureParams.get('scenario') ?? '';
const platformScenario = [
  'platform-ready', 'platform-follow-off', 'platform-unauthorized', 'platform-unsupported', 'platform-unbound',
  'platform-missing-identity', 'platform-probe-failed', 'native-ready', 'native-unauthorized',
  'native-group-upgrade',
].includes(platformScenarioName);
const modernScenario = platformScenarioName === 'modern';
const platformMissingIdentity = platformScenarioName === 'platform-missing-identity';
const platformProbeFailed = platformScenarioName === 'platform-probe-failed';
const platformUnbound = platformScenarioName === 'platform-unbound';
const platformReady = ![
  'platform-unauthorized', 'platform-unsupported', 'platform-unbound', 'platform-missing-identity', 'platform-probe-failed',
].includes(platformScenarioName);
const followEnabled = fixtureParams.get('scenario') === 'platform-ready';
const controlledRefresh = fixtureParams.get('controlRefresh') === '1';
const emptyPrefixesScenario = fixtureParams.get('prefixes') === 'empty';
const nativeP2pScenario = ['native-ready', 'native-unauthorized', 'native-group-upgrade'].includes(fixtureParams.get('scenario') ?? '');
const nativeP2pReady = nativeP2pScenario
  ? fixtureParams.get('scenario') !== 'native-unauthorized'
  : platformScenario && platformReady;
const nativeGroupReady = nativeP2pScenario
  ? fixtureParams.get('scenario') === 'native-ready'
  : platformScenario && platformReady;
const guestPolicyParam = fixtureParams.get('policy');
const guestPolicy = guestPolicyParam === 'off' || guestPolicyParam === 'readonly' || guestPolicyParam === 'tiered'
  ? { mode: guestPolicyParam, source: 'configured' as const } : undefined;
const ownerScenarioParam = fixtureParams.get('ownerScenario');
const ownerScenario = ownerScenarioParam === 'revoked' || ownerScenarioParam === 'conflict'
  ? ownerScenarioParam
  : null;
const avatarUrl = 'data:image/svg+xml,%3Csvg xmlns=%22http://www.w3.org/2000/svg%22 viewBox=%220 0 48 48%22%3E%3Crect width=%2248%22 height=%2248%22 rx=%2224%22 fill=%22%235b6cff%22/%3E%3Ccircle cx=%2224%22 cy=%2219%22 r=%228%22 fill=%22white%22/%3E%3Cpath d=%22M9 43c2-10 8-14 15-14s13 4 15 14%22 fill=%22white%22/%3E%3C/svg%3E';
const defaultOwnerTarget = platformMissingIdentity
  ? null
  : ownerScenario
    ? __PERSONAL_OWNER_TEST_DEFAULTS__[ownerScenario]
    : { openId: 'ou_demo_owner', unionId: 'on_demo_owner', name: '示例机主', avatarUrl };
const personalSubstitute = {
  revision: 'original',
  enabled: !emptyScenario,
  transport: platformScenario ? 'platform' : 'plugin',
  targetBotAppId: emptyScenario ? null : 'cli_demo_target',
  targets: platformMissingIdentity
    ? [{ openId: 'ou_demo_owner', name: '示例机主' }]
    : legacyEmailScenario ? [{ email: 'legacy@example.invalid', name: '旧配置示例' }] : [],
  enableGroup: true,
  enableDm: true,
  chatScope: 'all',
  chats: ['oc_demo_engineering'],
  excludedChats: ['oc_demo_external'],
  allowExternal: false,
  replyMode: 'quote',
  requireMention: true,
  triggerPrefixes: emptyPrefixesScenario ? [] : ['/ai', '!ai'],
  groupRequirePrefix: true,
  dmRequirePrefix: true,
  groupTriggerPrefixes: nativeP2pScenario ? ['/group-ai'] : undefined,
  dmTriggerPrefixes: nativeP2pScenario ? ['/dm-ai'] : undefined,
  // Platform mode follows enableDm even when this historical switch is false.
  nativeP2pEnabled: false,
  nativeP2pReactionReceipts: true,
  nativeP2pReactionEmoji: 'Get',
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
  readOnlyTools: true,
  defaultOwnerTarget: { unionId: 'on_demo_dashboard_owner', name: 'Dashboard 示例机主' },
  botOptions: [{
    larkAppId: 'cli_demo_target',
    botName: '示例 Bot',
    cliId: 'claude-code',
    online: true,
    legacyReplyAsOwner: platformScenario || modernScenario ? false : true,
    readOnlySupported: true,
    guestLaunchSupported: true,
    ...(guestPolicy ? { guestToolPolicy: guestPolicy } : {}),
    ownerGroupFollow: { enabled: followEnabled },
    ...(defaultOwnerTarget ? { defaultOwnerTarget } : {}),
  }, {
    larkAppId: 'cli_demo_other',
    botName: '另一 Bot',
    cliId: 'claude-code',
    online: true,
    legacyReplyAsOwner: platformScenario || modernScenario ? false : true,
    readOnlySupported: true,
    guestLaunchSupported: true,
    ...(guestPolicy ? { guestToolPolicy: guestPolicy } : {}),
    ownerGroupFollow: { enabled: followEnabled },
    defaultOwnerTarget: { openId: 'ou_demo_other_owner', name: '另一示例机主' },
  }],
  legacyOwnerBotAppIds: platformScenario || modernScenario ? [] : ['cli_demo_target', 'cli_demo_other'],
};

(window as any).__personalSubstituteSettings = personalSubstitute;
(window as any).__personalSubstituteSaves = [];
(window as any).__personalSubstituteResolutions = [];
(window as any).__personalSubstituteOwnerRefreshes = 0;
const pendingOwnerRefreshes: Array<{
  resolve(response: Response): void;
  targetBotAppId: string;
  completed?: boolean;
}> = [];
(window as any).__pendingOwnerRefreshes = pendingOwnerRefreshes;
(window as any).__completeOwnerRefresh = (index: number, owner: Record<string, string>) => {
  const pending = pendingOwnerRefreshes[index];
  if (!pending || pending.completed) throw new Error(`owner refresh ${index} is not pending`);
  pending.completed = true;
  const botOptions = personalSubstitute.botOptions.map(bot => bot.larkAppId === pending.targetBotAppId
    ? { ...bot, defaultOwnerTarget: owner }
    : bot);
  pending.resolve(Response.json({
    ok: true,
    authed: true,
    settings: { personalSubstitute: { ...personalSubstitute, botOptions } },
  }));
};
const localFetch = window.fetch.bind(window);
window.fetch = async (input, init) => {
  const url = String(typeof input === 'string' ? input : input.url);
  if (url.startsWith('/api/settings/personal-substitute/private-bot-p2p-status')) {
    const requiredScopes = [
      'im:chat:read',
      'im:message.p2p_msg:get_as_user',
      'im:message.reactions:write_only',
    ];
    const grantedScopes = nativeP2pReady ? requiredScopes : requiredScopes.slice(0, 2);
    const groupRequiredScopes = [
      'im:chat:read',
      'im:message.group_msg:get_as_user',
      'im:message.reactions:write_only',
    ];
    const groupGrantedScopes = groupRequiredScopes.filter(scope => nativeGroupReady || grantedScopes.includes(scope));
    return Response.json({
      ok: true,
      state: nativeP2pReady ? 'ready' : 'missing',
      ready: nativeP2pReady,
      requiredScopes,
      grantedScopes,
      missingScopes: requiredScopes.filter(scope => !grantedScopes.includes(scope)),
      group: {
        state: nativeGroupReady ? 'ready' : 'missing',
        ready: nativeGroupReady,
        requiredScopes: groupRequiredScopes,
        grantedScopes: groupGrantedScopes,
        missingScopes: groupRequiredScopes.filter(scope => !groupGrantedScopes.includes(scope)),
      },
    });
  }
  if (url === '/api/settings/personal-substitute/private-bot-p2p-authorize' && init?.method === 'POST') {
    return Response.json({
      ok: true,
      authUrl: 'https://platform.example/authorize?state=fixture',
      expiresAt: 1_800_000_000_000,
      requestedScopes: [
        'im:chat:read', 'im:message.p2p_msg:get_as_user', 'im:message.group_msg:get_as_user',
        'im:message.reactions:write_only',
      ],
    });
  }
  if (url === '/api/settings' && fixtureParams.has('loopback')) return localFetch(input, init);
  if (url.startsWith('/api/settings/personal-substitute/platform-status')) {
    const unsupported = fixtureParams.get('scenario') === 'platform-unsupported';
    return Response.json({
      ok: true,
      targetBotAppId: 'cli_demo_target',
      ownerGroupFollow: { enabled: followEnabled },
      ownerIdentityComplete: !platformMissingIdentity,
      platform: {
        bound: !platformUnbound,
        endpointDeployed: true,
        sendAsUserSupported: platformProbeFailed || platformUnbound ? false : !unsupported,
        larkUserScopesStatus: 'known',
        userAuthorizedSendAsUser: platformReady,
        ...(platformProbeFailed ? { reason: 'invalid_response' } : platformUnbound ? { reason: 'unbound' } : {}),
        ...(unsupported || !platformReady ? { larkUserScopesError: 'scope_unavailable' } : {}),
        readGroupAsUserSupported: false,
        readP2pAsUserSupported: false,
        platformCredentialsUrl: 'https://platform.example/credentials?scope=im%3Amessage.send_as_user',
      },
    });
  }
  if (url.startsWith('/api/im-user-bridge/status')) {
    return Response.json({
      ok: true,
      available: true,
      bridges: [{
        pluginId: 'fixture_bridge', displayName: '示例桥接插件', ready: true, authenticated: true,
        capabilities: ['send', 'inbound', 'status'], user: { name: '示例机主' },
      }],
    });
  }
  if (url.endsWith('/substitute-targets/resolve') && init?.method === 'POST') {
    const body = JSON.parse(String(init.body));
    (window as any).__personalSubstituteResolutions.push({ url, body });
    const target = body.target ?? {};
    const value = target.email ?? target.unionId ?? target.openId ?? target.name;
    if (fixtureParams.get('identity') === 'denied') {
      return Response.json({ ok: true, resolution: {
        input: value, ok: false, reason: 'resolve_failed', code: 99991672,
        missingScopes: ['contact:user.id:readonly'],
      } });
    }
    const profiles: Record<string, { openId: string; name: string; email?: string }> = {
      ou_demo_collaborator: { openId: 'ou_demo_collaborator', name: '示例协作者', email: 'collaborator@example.invalid' },
      ou_demo_muted: { openId: 'ou_demo_muted', name: '示例忽略联系人', email: 'muted@example.invalid' },
      'added@example.invalid': { openId: 'ou_demo_added', name: '新添加协作者', email: 'added@example.invalid' },
      '+86 130-1111-2222': { openId: 'ou_demo_mobile', name: '示例手机联系人' },
      示例新联系人: { openId: 'ou_demo_named', name: '示例新联系人' },
    };
    const profile = profiles[String(value)];
    if (profile) {
      return Response.json({ ok: true, resolution: {
        input: value, ok: true, ...profile, avatarUrl,
      } });
    }
    if (value === 'on_additional_person') {
      return Response.json({
        ok: true,
        resolution: { input: value, ok: true, openId: 'ou_demo_additional', name: '追加示例身份' },
      });
    }
    if (value === 'second@example.invalid') {
      return Response.json({
        ok: true,
        resolution: {
          input: value, ok: true, openId: 'ou_demo_email_owner', name: '示例邮箱身份', avatarUrl,
        },
      });
    }
    if (value === '重名联系人') {
      return Response.json({ ok: true, resolution: { input: value, ok: false, reason: 'ambiguous' } });
    }
    return Response.json({ ok: true, resolution: { input: value, ok: false, reason: 'not_visible' } });
  }
  if (url === '/api/settings' && init?.method === 'PUT') {
    const payload = JSON.parse(String(init.body));
    (window as any).__personalSubstituteSaves.push(payload);
    if (payload.personalSubstitute) Object.assign(personalSubstitute, payload.personalSubstitute);
    return Response.json({ ok: true, settings: { personalSubstitute } });
  }
  if (url === '/api/settings') {
    if (init?.cache === 'no-store') {
      (window as any).__personalSubstituteOwnerRefreshes += 1;
      if (controlledRefresh) {
        const targetBotAppId = (document.querySelector('[data-testid="personal-substitute-target"]') as HTMLSelectElement | null)?.value ?? '';
        return new Promise<Response>(resolve => pendingOwnerRefreshes.push({ resolve, targetBotAppId }));
      }
    }
    return Response.json({
      ok: true,
      authed: true,
      bound: false,
      settings: { personalSubstitute },
    });
  }  if (url.includes('/api/session-env')) return Response.json({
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

createRoot(document.getElementById('app-root')!).render(<SettingsPage />);
