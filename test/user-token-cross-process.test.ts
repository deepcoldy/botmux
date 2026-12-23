import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

describe('user-token pending OAuth state', () => {
  let root: string;
  let tokenModule: typeof import('../src/utils/user-token.js');

  beforeEach(async () => {
    root = mkdtempSync(join(tmpdir(), 'botmux-user-cross-process-'));
    tokenModule = await import('../src/utils/user-token.js');
    tokenModule.__testOnly_setUserTokenHome(root);
  });

  afterEach(() => {
    tokenModule.__testOnly_setUserTokenHome(null);
    rmSync(root, { recursive: true, force: true });
    vi.unstubAllGlobals();
  });

  it('can finish a Dashboard-created flow without an in-memory pending state', async () => {
    const first = tokenModule;
    const { authUrl } = first.generateAuthUrl('cli_cross_process', 'secret', 'feishu', ['im:feed_group_v1:read']);
    const authorize = new URL(authUrl);
    const state = authorize.searchParams.get('state');
    expect(state).toMatch(/^[a-f0-9]{64}$/);

    // A fresh daemon has no in-memory pending entry and must use the shared file.
    first.__testOnly_forgetPendingUserTokenLogins();
    // Two upstream calls now: the code→token exchange, then a user_info read-back
    // that establishes WHOSE token this is. The second call is what lets storage
    // be keyed per person; without it a token has no provable owner.
    const stubbedFetch = vi.fn(async (input: any) => {
      const url = typeof input === 'string' ? input : String(input?.url ?? input);
      if (url.includes('/authen/v1/user_info')) {
        return new Response(JSON.stringify({
          code: 0,
          data: { open_id: 'ou_cross_process', name: '跨进程测试用户' },
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      return new Response(JSON.stringify({
        access_token: 'u-cross-process',
        refresh_token: 'r-cross-process',
        token_type: 'Bearer',
        expires_in: 7200,
        refresh_token_expires_in: 2_592_000,
        // 授予全部申请的 scope：缺项会额外触发一次只读的应用版本查询，不属于本用例要钉的两次调用。
        scope: authorize.searchParams.get('scope'),
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    });
    vi.stubGlobal('fetch', stubbedFetch);

    const fresh = await import('../src/utils/user-token.js');
    await expect(fresh.handleCallbackUrl(`http://127.0.0.1:9768/callback?code=test-code&state=${state}`))
      .resolves.toContain('授权成功');
    expect(stubbedFetch).toHaveBeenCalledTimes(2);
  });
});
