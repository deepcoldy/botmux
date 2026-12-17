import { vi } from 'vitest';
import type { TriggerUserAuthCredentialSourceConfig } from '../../src/services/trigger-user-auth.js';

export const mocks = {
  config: {
    larkAppId: 'cli_follow_auth', larkAppSecret: 'secret', brand: 'feishu',
    triggerUserAuth: {
      enabled: true,
      tools: ['lark-cli'],
      credentialSource: 'platform' as TriggerUserAuthCredentialSourceConfig,
    },
    ownerGroupFollow: { enabled: true },
  },
  owner: 'ou_owner',
  notify: vi.fn(async (_app: string, _owner: string, _content: string) => {}),
  grant: vi.fn(),
  request: vi.fn(),
  localToken: vi.fn(),
  botList: vi.fn(),
  localAuth: vi.fn(() => ({ authUrl: 'https://local-bot.example.test/authorize', state: 'local-state' })),
};
