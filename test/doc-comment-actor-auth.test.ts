import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  request: vi.fn(),
  getBot: vi.fn(),
  resolveUserToken: vi.fn(),
}));

vi.mock('../src/bot-registry.js', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getBot: mocks.getBot,
  getBotClient: () => ({ request: mocks.request }),
}));

vi.mock('../src/utils/user-token.js', () => ({
  resolveUserToken: mocks.resolveUserToken,
}));

vi.mock('../src/utils/logger.js', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import { canBotEditDoc, canUserEditDocAsActor } from '../src/im/lark/doc-comment.js';

const APP = 'app-actor-auth';
const FILE = { fileToken: 'doccnActorProbe00000000000000', fileType: 'docx' as const };

describe('doc-comment bot actor edit pre-check is three-state; user actor check is strict', () => {
  beforeEach(() => {
    mocks.request.mockReset();
    mocks.getBot.mockReset().mockReturnValue({
      config: { larkAppId: APP, brand: 'feishu', openApiBaseUrl: undefined },
    });
    mocks.resolveUserToken.mockReset().mockResolvedValue(null);
  });

  it('returns true only on an authoritative auth_result=true', async () => {
    mocks.request.mockResolvedValue({ code: 0, data: { auth_result: true } });
    await expect(canBotEditDoc(APP, FILE)).resolves.toBe(true);
  });

  it('returns false on an authoritative auth_result=false', async () => {
    mocks.request.mockResolvedValue({ code: 0, data: { auth_result: false } });
    await expect(canBotEditDoc(APP, FILE)).resolves.toBe(false);
  });

  it('returns null (inconclusive) on a scope/business error instead of hard-denying', async () => {
    // driveApiCall tenantOnly throws when code !== 0 (e.g. missing members/auth scope).
    mocks.request.mockResolvedValue({ code: 99991672, msg: 'access denied: required scope' });
    await expect(canBotEditDoc(APP, FILE)).resolves.toBeNull();
  });

  it('returns null on a network/transport throw instead of hard-denying', async () => {
    mocks.request.mockRejectedValue(new Error('network down'));
    await expect(canBotEditDoc(APP, FILE)).resolves.toBeNull();
  });

  it('strict user actor check fails closed (false) when no stored user token exists', async () => {
    mocks.resolveUserToken.mockResolvedValue(null);
    await expect(canUserEditDocAsActor(APP, FILE, 'ou_commenter')).resolves.toBe(false);
  });

  it('returns false for a missing author identity', async () => {
    await expect(canUserEditDocAsActor(APP, FILE, undefined)).resolves.toBe(false);
  });
});
