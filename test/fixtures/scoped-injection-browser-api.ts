import type { BotDefaultsRow } from '../../src/dashboard/web/bot-defaults.js';
import type { AgentProfilesDoc } from '../../src/dashboard/agent-profiles-model.js';

export function scopedInjectionFixture(scenario = 'ready'): { bots: BotDefaultsRow[]; agents: AgentProfilesDoc } {
  const mode = scenario === 'default' ? 'default' : 'none';
  const bots = [
    { larkAppId: 'bot-alpha', botName: '开发助手', promptInjection: mode },
    { larkAppId: 'bot-beta', botName: '代码助手', promptInjection: scenario === 'unsynced' ? 'default' : mode },
    { larkAppId: 'bot-gamma', botName: '测试助手', promptInjection: mode },
  ].map(bot => ({ ...bot, cliId: 'codex', backendType: 'tmux', defaultBackendType: 'tmux', online: true,
    sandboxMode: 'off', defaultModel: 'gpt-6.1', replyDelivery: 'transcript', replyDeliverySupported: true,
    replyDeliveryDefault: 'transcript', defaultWorkingDir: '/workspace/project', defaultWorkingDirAutoWorktree: false,
    status: 'running', configured: true } as BotDefaultsRow));
  const agents: AgentProfilesDoc = { version: 1, agents: [{ id: 'agent-review', name: '研发 Agent', description: '',
    promptInjection: { mode }, createdAt: 1, updatedAt: 1 }], links: scenario === 'empty' ? {} : {
    'bot-beta': 'agent-review', 'bot-gamma': 'agent-review',
  } };
  return { bots, agents };
}
