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
  if (path.endsWith('/oncall-self-improvement/traces')) return {ok: true, rows: [], bytes: 0, sizePartial: false, partial: false};
  if (path.endsWith('/memory')) return {
    ok: true, enabled: true, needsRepair: false, source: 'bot', root: '/workspace/project-memory',
    inheritedGlobalRoot: null, globalConfigUnreadable: false, maxIndexLines: 200, maxIndexBytes: 16384,
    traceSupported: true, traceEnabled: true, hasSavedTracePolicy: true, traceIncludePrivate: false,
    traceDir: '/workspace/project-traces',
    autoCompile: {enabled: true, scheduleMode: 'interval', intervalMinutes: 60, approvalMode: 'manual'},
    pendingProposal: null,
    stats: {
      pageCount: 0, inboxCount: 0, pendingTraceCount: 0, indexLines: 0, indexMaxLines: 200,
      lastCompiledAt: null, lastLintStatus: 'unknown', lastLintWarnings: 0, lastLintErrors: 0,
    },
    entries: [],
  };
  if (path.includes('/session-env') || path.includes('/environment')) {
    return {
      ok: true, scope: 'bot', rows: [], reserved: {keys: [], prefixes: []}, conflicts: [],
      redactedHostKeys: [], inherit: {mode: 'inherit'}, sessions: [], canReveal: false, overlayApplies: true,
    };
  }
  return {ok: true};
}
