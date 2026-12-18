/**
 * 高敏用户权限 im:message.send_as_user 的按需授权目录与续权语义。
 *
 * 这条权限能冒充授权人发消息，因此必须同时满足：
 *   1. 不在 src/setup/lark-scopes.json 的默认 user 桶（setup / 默认 /login 不申请）；
 *   2. 但显式请求（/login --scope、auth-request、平台按需卡片）能通过名称校验；
 *   3. 只有本人显式申请并真正拿到（onDemandScopes 标记）后才在后续授权中延续；
 *   4. 旧 token 里随其它途径带来、没有显式标记的，不偷偷延续；
 *   5. 一个人的显式授权绝不跨到另一个人；
 *   6. 标记过的权限在回调换发更窄 token 时受降权守卫保护。
 *
 * 用真实临时 HOME + __testOnly_setUserTokenHome 落盘，不 mock node:fs，
 * 因此同一份文件在 vitest 与 bun test 两条腿上都能跑。
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  isKnownLarkUserScope,
  ON_DEMAND_USER_SCOPES,
  RESOURCE_DOWNLOAD_OAUTH_SCOPES,
  SEND_AS_USER_OAUTH_SCOPES,
} from '../src/utils/lark-scope-catalog.js';
import { readDefaultScopeManifest } from '../src/setup/open-platform-automation.js';
import { unknownLarkUserScopes } from '../src/core/lark-user-scope-validation.js';

const SCOPE = 'im:message.send_as_user';
const APP = 'cli_send_as_user';
const ALICE = 'ou_alice_send_as_user';
const BOB = 'ou_bob_send_as_user';

let root: string;
let dataDir: string;
let mod: typeof import('../src/utils/user-token.js');

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'botmux-send-as-user-'));
  vi.stubEnv('HOME', root);
  vi.stubEnv('USERPROFILE', root);
});

afterAll(() => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

beforeEach(async () => {
  dataDir = join(root, '.botmux', 'data');
  mkdirSync(dataDir, { recursive: true });
  mod = await import('../src/utils/user-token.js');
  mod.__testOnly_setUserTokenHome(root);
});

afterEach(() => {
  mod.__testOnly_setUserTokenHome(null);
  vi.unstubAllGlobals();
  rmSync(dataDir, { recursive: true, force: true });
});

function tokenPath(openId: string): string {
  return join(dataDir, `user-token-${APP}-${openId}.json`);
}

function seedToken(openId: string, extra: Record<string, unknown>): void {
  const future = new Date(Date.now() + 3_600_000).toISOString();
  const refreshFuture = new Date(Date.now() + 30 * 86_400_000).toISOString();
  writeFileSync(tokenPath(openId), JSON.stringify({
    access_token: 'AT',
    refresh_token: 'RT',
    token_type: 'Bearer',
    expires_at: future,
    refresh_expires_at: refreshFuture,
    scope: 'im:message:readonly offline_access',
    appId: APP,
    brand: 'feishu',
    openId,
    ...extra,
  }), { mode: 0o600 });
}

function requestedScopes(extraScopes: string[], openId = ALICE): string[] {
  const { authUrl } = mod.generateAuthUrl(APP, 'app-secret', 'feishu', extraScopes, openId);
  return new URL(authUrl).searchParams.get('scope')!.split(' ').filter(Boolean);
}

function pendingRecord(authUrl: string): Record<string, unknown> {
  const state = new URL(authUrl).searchParams.get('state')!;
  return JSON.parse(readFileSync(join(dataDir, 'oauth-pending', `${state}.json`), 'utf8'));
}

describe('im:message.send_as_user catalog registration', () => {
  it('is a named on-demand scope but stays out of the default setup user bucket', () => {
    const userBucket = readDefaultScopeManifest().scopes?.user ?? [];
    expect(userBucket).not.toContain(SCOPE);
    // 既有的按需项同样不在默认桶，锚定这条不变量不是针对新 scope 单独放松。
    expect(userBucket).not.toContain('im:resource');
    expect(ON_DEMAND_USER_SCOPES).toContain(SCOPE);
    expect(SEND_AS_USER_OAUTH_SCOPES).toEqual([SCOPE]);
  });

  it('passes the built-in name gate without allowUnknown, and still rejects typos', () => {
    expect(isKnownLarkUserScope(SCOPE)).toBe(true);
    expect(isKnownLarkUserScope('im:message.send_as_user_')).toBe(false);
    expect(isKnownLarkUserScope('im:message.sendasuser')).toBe(false);
    expect(isKnownLarkUserScope('im:message:send_as_user')).toBe(false);
  });

  it('is accepted by the shared /login + IPC scope validator', async () => {
    await expect(unknownLarkUserScopes([SCOPE], {
      bot: { larkAppId: APP, extraScopesFile: undefined },
    })).resolves.toEqual([]);
    await expect(unknownLarkUserScopes(['im:message.send_as_usr'], {
      bot: { larkAppId: APP, extraScopesFile: undefined },
    })).resolves.toEqual(['im:message.send_as_usr']);
  });

  it('does not leak into the resource-download scope bundle used by attachment prompts', () => {
    expect(RESOURCE_DOWNLOAD_OAUTH_SCOPES).toEqual(['im:resource']);
    expect(RESOURCE_DOWNLOAD_OAUTH_SCOPES).not.toContain(SCOPE);
  });
});

describe('authorizationScopes — default / explicit / continuation / isolation', () => {
  it('never requests send_as_user in a plain default /login', () => {
    expect(requestedScopes([])).toEqual(['im:message:readonly', 'offline_access']);
    expect(requestedScopes([])).not.toContain(SCOPE);
  });

  it('requests it only when explicitly named, and records it as an on-demand scope', () => {
    const { authUrl } = mod.generateAuthUrl(APP, 'app-secret', 'feishu', [SCOPE], ALICE);
    const scopes = new URL(authUrl).searchParams.get('scope')!.split(' ');
    expect(scopes).toContain(SCOPE);
    expect(pendingRecord(authUrl).onDemandScopes).toEqual([SCOPE]);
  });

  it('does not add it to a docs/bitable-only incremental authorization', () => {
    const scopes = requestedScopes(['docx:document:create', 'base:record:read']);
    expect(scopes).toContain('docx:document:create');
    expect(scopes).toContain('base:record:read');
    expect(scopes).not.toContain(SCOPE);
  });

  it('does not carry it forward when it only existed in an unmarked (legacy/default) token', () => {
    // 旧 token 里带着 send_as_user，但没有 onDemandScopes 标记：视为随旧默认集/其它途径
    // 带来，下一次授权不偷偷连带申请。
    seedToken(ALICE, {
      scope: `im:message:readonly offline_access ${SCOPE}`,
    });
    const scopes = requestedScopes(['base:field:read']);
    expect(scopes).toContain('base:field:read');
    expect(scopes).not.toContain(SCOPE);
  });

  it('continues an explicitly granted marker when adding unrelated scopes (no downgrade)', () => {
    seedToken(ALICE, {
      scope: `im:message:readonly offline_access ${SCOPE}`,
      onDemandScopes: [SCOPE],
    });
    const scopes = requestedScopes(['base:field:read']);
    expect(scopes).toContain(SCOPE);
    expect(scopes).toContain('base:field:read');
    expect(new Set(scopes).size).toBe(scopes.length);
  });

  it('keeps the marker through a no-extra-scope re-authorization', () => {
    seedToken(ALICE, {
      scope: `im:message:readonly offline_access ${SCOPE}`,
      onDemandScopes: [SCOPE],
    });
    expect(requestedScopes([])).toContain(SCOPE);
  });

  it('never crosses from Alice into Bob, even when Alice has the marker', () => {
    seedToken(ALICE, {
      scope: `im:message:readonly offline_access ${SCOPE}`,
      onDemandScopes: [SCOPE],
    });
    seedToken(BOB, {
      scope: 'im:message:readonly offline_access docs:document.comment:read',
    });
    // Bob 自己的增量授权：保留 Bob 已有 scope，但绝不含 Alice 的高敏 scope。
    const bobScopes = requestedScopes(['base:field:read'], BOB);
    expect(bobScopes).toContain('docs:document.comment:read');
    expect(bobScopes).toContain('base:field:read');
    expect(bobScopes).not.toContain(SCOPE);
    // Alice 自己的请求仍然延续。
    expect(requestedScopes([], ALICE)).toContain(SCOPE);
  });
});

describe('OAuth callback for send_as_user', () => {
  function stubTokenAndUserInfo(grantedScope: string) {
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (String(url).includes('/oauth/token')) {
        return {
          ok: true,
          json: async () => ({
            access_token: 'AT', refresh_token: 'RT', token_type: 'Bearer',
            expires_in: 7200, refresh_token_expires_in: 604800, scope: grantedScope,
          }),
        };
      }
      // user_info 与 best-effort 版本查询都落到这个成功兜底。
      return { ok: true, status: 200, json: async () => ({ code: 0, data: { open_id: ALICE } }) };
    }));
  }

  it('marks the scope only when Feishu actually grants it', async () => {
    const { authUrl } = mod.generateAuthUrl(APP, 'app-secret', 'feishu', [SCOPE], ALICE);
    const state = new URL(authUrl).searchParams.get('state')!;
    const requested = new URL(authUrl).searchParams.get('scope')!;
    stubTokenAndUserInfo(requested);

    const message = await mod.handleCallbackUrl(
      `http://127.0.0.1:9768/callback?code=abc&state=${state}`,
    );
    expect(message).toContain('✅');
    const saved = JSON.parse(readFileSync(tokenPath(ALICE), 'utf8'));
    expect(saved.onDemandScopes).toEqual([SCOPE]);
  });

  it('does not mark it when Feishu omits it from the granted scope', async () => {
    const { authUrl } = mod.generateAuthUrl(APP, 'app-secret', 'feishu', [SCOPE], ALICE);
    const state = new URL(authUrl).searchParams.get('state')!;
    stubTokenAndUserInfo('im:message:readonly offline_access');

    const message = await mod.handleCallbackUrl(
      `http://127.0.0.1:9768/callback?code=abc&state=${state}`,
    );
    expect(message).toContain('✅');
    const saved = JSON.parse(readFileSync(tokenPath(ALICE), 'utf8'));
    expect(saved).not.toHaveProperty('onDemandScopes');
  });

  it('refuses to overwrite a marked grant with a narrower token (anti-downgrade)', async () => {
    seedToken(ALICE, {
      access_token: 'OLD_AT',
      scope: `im:message:readonly offline_access ${SCOPE}`,
      onDemandScopes: [SCOPE],
    });
    const oldFile = readFileSync(tokenPath(ALICE), 'utf8');
    // 这次链接本身会带上已标记的 send_as_user；模拟飞书发回不含它的更窄 token。
    const { authUrl } = mod.generateAuthUrl(APP, 'app-secret', 'feishu', [], ALICE);
    const state = new URL(authUrl).searchParams.get('state')!;
    stubTokenAndUserInfo('im:message:readonly offline_access');

    const message = await mod.handleCallbackUrl(
      `http://127.0.0.1:9768/callback?code=abc&state=${state}`,
    );
    expect(message).toContain('避免覆盖后降权');
    expect(message).toContain(SCOPE);
    // 旧凭证原样保留，没有被窄 token 覆盖。
    expect(readFileSync(tokenPath(ALICE), 'utf8')).toBe(oldFile);
  });
});
