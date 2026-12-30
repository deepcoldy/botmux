import { vi } from 'vitest';

export const mocks = {
  dataDir: '',
  botConfig: { larkAppId: 'cli_app_next', cliId: 'claude-code', replyCardNextStep: true } as Record<string, unknown>,
  canOperate: vi.fn(() => true),
  evaluateTalk: vi.fn(() => ({ allowed: true, reason: 'allowedUser' })),
  grantBlocked: vi.fn(() => false),
  enforceQuota: vi.fn(async () => true),
  sendWorkerInput: vi.fn(() => true),
  sendMessage: vi.fn(async () => 'om_chat_notice'),
};
