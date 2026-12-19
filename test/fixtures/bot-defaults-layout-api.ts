export const botDefaultsLayoutBots = [
  {larkAppId: 'local_assistant', botName: '个人助理', cliId: 'codex', apiOnly: true, online: true, defaultWorkingDir: '/workspace/assistant', promptInjection: 'default', replyDelivery: 'send', replyDeliveryDefault: 'send', replyDeliverySupported: true, topicUnavailablePolicy: 'legacy'},
  {larkAppId: 'cli_project', botName: '项目助理', cliId: 'claude-code', online: true, defaultWorkingDir: '/workspace/project'},
];

/** Anonymous browser fixtures; never forward a request to a running dashboard. */
export function botDefaultsLayoutApi(path: string): unknown {
  if (path === '/api/bots') return {bots: botDefaultsLayoutBots};
  if (path === '/api/wecom/connections' || path === '/api/dingtalk/connections') return {connections: []};
  if (/\/api\/wecom\/connections\/[^/]+\/config$/.test(path)) {
    return {
      editable: true, revision: 'r1', displayName: 'WeCom', cli: 'codex', backend: 'pty', model: '',
      workingDirectory: '/workspace', requiresRestart: false, botConfig: {}, runtime: {},
      allowedUsers: ['owner'], blockedUsers: [], role: {content: '', injectMode: 'once'},
      native: {}, business: {}, sessionMode: {p2pMode: 'chat', regularGroupReplyMode: 'never', regularGroupMentionMode: 'never'},
    };
  }
  if (path === '/api/cli-options') return {options: [{id: 'codex', label: 'Codex', available: true, modelChoices: []}, {id: 'claude-code', label: 'Claude Code', available: true, modelChoices: []}]};
  if (path.endsWith('/role')) return {ok: true, role: '', injectMode: 'every'};
  if (path === '/api/role-profiles' || path.startsWith('/api/role-profiles?')) return {profiles: []};
  if (path.endsWith('/codex-profiles')) return {larkAppId: path.split('/')[3], status: 'empty', candidates: []};
  if (path.includes('/session-env') || path.includes('/environment')) {
    return {
      ok: true, scope: 'bot', rows: [], reserved: {keys: [], prefixes: []}, conflicts: [],
      redactedHostKeys: [], inherit: {mode: 'inherit'}, sessions: [], canReveal: false, overlayApplies: true,
    };
  }
  return {ok: true};
}
