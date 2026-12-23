/**
 * R2 #6 回归：缺权限私信里的「一键开通」控制台链接必须使用恒官方的
 * console 域（LarkHosts.console），即使该 Bot 配置了自定义 OpenAPI 网关。
 * 自定义 .openApi 是 API/WS 网关，不提供 /app/<id>/auth 控制台页面。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../src/utils/logger.js', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

vi.mock('../src/i18n/index.js', () => ({
  t: (key: string, params?: Record<string, string>) =>
    params?.url ? `${key} ${params.url}` : key,
  localeForBot: () => 'zh' as const,
}));

vi.mock('../src/im/lark/client.js', () => ({
  sendUserMessage: vi.fn(async () => 'om_nudge'),
}));

vi.mock('../src/utils/user-token.js', () => ({
  resolveOwnerUserToken: vi.fn(async () => null),
  resolveUserToken: vi.fn(async () => null),
  generateAuthUrl: vi.fn(() => ({ authUrl: 'https://auth.example/test', state: 's' })),
  FEED_GROUP_OAUTH_SCOPES: ['im:feed_group_v1'],
}));

vi.mock('../src/bot-registry.js', () => ({
  getBot: vi.fn(() => ({
    config: {
      larkAppId: 'cli_scope_link',
      larkAppSecret: 'secret',
      brand: 'feishu',
      openApiBaseUrl: 'https://open-api.example.com',
    },
  })),
  getBotClient: vi.fn(),
  effectiveBotDisplayName: (s: { config?: { displayName?: string } }) => s.config?.displayName ?? 'bot',
}));

import { sendUserMessage } from '../src/im/lark/client.js';
import { maybeNudgeScope } from '../src/services/feed-group-tagger.js';

describe('maybeNudgeScope console link host', () => {
  beforeEach(() => {
    vi.mocked(sendUserMessage).mockClear();
  });

  it('builds the missing-scope enable link on the official console host, not the custom OpenAPI gateway', async () => {
    await maybeNudgeScope('cli_scope_link', 'ou_owner', 'im:message');

    expect(sendUserMessage).toHaveBeenCalledOnce();
    const text = String(vi.mocked(sendUserMessage).mock.calls[0]?.[2] ?? '');
    expect(text).toContain('https://open.feishu.cn/app/cli_scope_link/auth?q=im%3Amessage');
    expect(text).toContain('op_from=openapi');
    expect(text).not.toContain('open-api.example.com');
  });
});
