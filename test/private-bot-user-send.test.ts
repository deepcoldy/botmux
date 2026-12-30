/**
 * 用户私有 Bot 按需权限目录 + 本人 user_access_token 代发/表情回执原语。
 *
 * 与 lark-send-as-user-on-demand.test.ts 一样使用真实临时 HOME 落盘 token，
 * 不 mock node:fs / 模块注册表，因此同一份用例在 vitest 与 bun test 两条腿都能跑；
 * 网络与副作用（POST/DELETE、防自回环登记）通过依赖注入替换。
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  GROUP_MSG_GET_AS_USER_OAUTH_SCOPES,
  isKnownLarkUserScope,
  ON_DEMAND_USER_SCOPES,
  PRIVATE_BOT_GROUP_READ_AND_REACT_OAUTH_SCOPES,
  PRIVATE_BOT_P2P_READ_AND_REACT_OAUTH_SCOPES,
  PRIVATE_BOT_PLATFORM_READ_AND_REACT_OAUTH_SCOPES,
  PRIVATE_BOT_P2P_SUBSTITUTE_OAUTH_SCOPES,
  P2P_MSG_GET_AS_USER_OAUTH_SCOPES,
  SEND_AS_USER_OAUTH_SCOPES,
} from '../src/utils/lark-scope-catalog.js';
import { readDefaultScopeManifest } from '../src/setup/open-platform-automation.js';
import { unknownLarkUserScopes } from '../src/core/lark-user-scope-validation.js';
import { ownerPlatformMessageUuid } from '../src/core/owner-platform-send.js';
import { buildOwnerSignedPayload } from '../src/core/owner-send-payload.js';
import {
  addOwnerReactionViaPrivateBot,
  deleteOwnerReactionViaPrivateBot,
  sendOwnerTextViaPrivateBot,
  type OwnerBotUserDeps,
} from '../src/core/owner-bot-user-send.js';

const APP = 'cli_private_bot';
const ALICE = 'ou_alice_private_bot';
const BOB = 'ou_bob_private_bot';
const ORIGIN = 'https://open.feishu.cn';

const SEND_SCOPE = 'im:message.send_as_user';
const P2P_SCOPE = 'im:message.p2p_msg:get_as_user';
const GROUP_SCOPE = 'im:message.group_msg:get_as_user';
const REACTION_SCOPE = 'im:message.reactions:write_only';
const BROAD_MESSAGE_SCOPE = 'im:message';

const BOT = {
  larkAppId: APP,
  larkAppSecret: 'bot-secret',
  brand: 'feishu' as const,
};

let root: string;
let dataDir: string;
let tokenMod: typeof import('../src/utils/user-token.js');

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'botmux-private-bot-'));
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
  tokenMod = await import('../src/utils/user-token.js');
  tokenMod.__testOnly_setUserTokenHome(root);
});

afterEach(() => {
  tokenMod.__testOnly_setUserTokenHome(null);
  rmSync(dataDir, { recursive: true, force: true });
});

function tokenPath(openId: string): string {
  return join(dataDir, `user-token-${APP}-${openId}.json`);
}

function seedToken(openId: string, scope: string, extra: Record<string, unknown> = {}): void {
  const future = new Date(Date.now() + 3_600_000).toISOString();
  const refreshFuture = new Date(Date.now() + 30 * 86_400_000).toISOString();
  writeFileSync(tokenPath(openId), JSON.stringify({
    access_token: 'AT',
    refresh_token: 'RT',
    token_type: 'Bearer',
    expires_at: future,
    refresh_expires_at: refreshFuture,
    scope,
    appId: APP,
    brand: 'feishu',
    openId,
    ...extra,
  }), { mode: 0o600 });
}

function requestedScopes(extraScopes: string[], openId = ALICE): string[] {
  const { authUrl } = tokenMod.generateAuthUrl(APP, 'bot-secret', 'feishu', extraScopes, openId);
  return new URL(authUrl).searchParams.get('scope')!.split(' ').filter(Boolean);
}

function pendingRecord(extraScopes: string[], openId = ALICE): Record<string, unknown> {
  const { authUrl } = tokenMod.generateAuthUrl(APP, 'bot-secret', 'feishu', extraScopes, openId);
  const state = new URL(authUrl).searchParams.get('state')!;
  return JSON.parse(readFileSync(join(dataDir, 'oauth-pending', `${state}.json`), 'utf8'));
}

function jsonResponse(messageId = 'om_sent') {
  return vi.fn(async (_url: string, _body: unknown, _options?: unknown) => ({
    status: 200,
    json: { code: 0, msg: 'ok', data: { message_id: messageId } },
  }));
}

function baseDeps(overrides: Record<string, unknown> = {}): OwnerBotUserDeps {
  return {
    post: jsonResponse(),
    del: vi.fn(async (_url: string, _options?: unknown) => ({ status: 200, json: { code: 0 } })),
    noteOutbound: vi.fn(),
    ...overrides,
  } as OwnerBotUserDeps;
}

/** First call's arguments as `any[]` for transport-body assertions. */
function callArgs(fn: unknown, callIndex = 0): any[] {
  const calls = (fn as { mock?: { calls?: unknown[][] } } | undefined)?.mock?.calls;
  return (calls?.[callIndex] ?? []) as any[];
}

// ─── 目录与按需授权语义 ───────────────────────────────────────────────────────

describe('private bot scope catalog', () => {
  it('exports the explicit on-demand constants and the p2p substitute bundle', () => {
    expect(P2P_MSG_GET_AS_USER_OAUTH_SCOPES).toEqual([P2P_SCOPE]);
    expect(GROUP_MSG_GET_AS_USER_OAUTH_SCOPES).toEqual([GROUP_SCOPE]);
    expect(SEND_AS_USER_OAUTH_SCOPES).toEqual([SEND_SCOPE]);
    expect(PRIVATE_BOT_P2P_SUBSTITUTE_OAUTH_SCOPES).toEqual([
      'im:chat:read',
      P2P_SCOPE,
      SEND_SCOPE,
      REACTION_SCOPE,
    ]);
    expect(PRIVATE_BOT_P2P_READ_AND_REACT_OAUTH_SCOPES).toEqual([
      'im:chat:read', P2P_SCOPE, REACTION_SCOPE,
    ]);
    expect(PRIVATE_BOT_GROUP_READ_AND_REACT_OAUTH_SCOPES).toEqual([
      'im:chat:read', GROUP_SCOPE, REACTION_SCOPE,
    ]);
    expect(PRIVATE_BOT_PLATFORM_READ_AND_REACT_OAUTH_SCOPES).toEqual([
      'im:chat:read', P2P_SCOPE, GROUP_SCOPE, REACTION_SCOPE,
    ]);
    expect(PRIVATE_BOT_PLATFORM_READ_AND_REACT_OAUTH_SCOPES).not.toContain(SEND_SCOPE);
  });

  it('accepts both read scopes by name and through the shared IPC validator', async () => {
    expect(isKnownLarkUserScope(P2P_SCOPE)).toBe(true);
    expect(isKnownLarkUserScope(GROUP_SCOPE)).toBe(true);
    expect(isKnownLarkUserScope('im:message.p2p_msg:get_as_usr')).toBe(false);
    expect(isKnownLarkUserScope('im:message.group_msg:get_as_usr')).toBe(false);
    await expect(unknownLarkUserScopes([P2P_SCOPE, GROUP_SCOPE], {
      bot: { larkAppId: APP, extraScopesFile: undefined },
    })).resolves.toEqual([]);
  });

  it('registers both as on-demand and declares exactly the zero-approval native scopes in setup', () => {
    expect(ON_DEMAND_USER_SCOPES).toContain(P2P_SCOPE);
    expect(ON_DEMAND_USER_SCOPES).toContain(GROUP_SCOPE);
    const userBucket = readDefaultScopeManifest().scopes?.user ?? [];
    for (const scope of PRIVATE_BOT_PLATFORM_READ_AND_REACT_OAUTH_SCOPES) {
      expect(userBucket).toContain(scope);
    }
    expect(PRIVATE_BOT_PLATFORM_READ_AND_REACT_OAUTH_SCOPES).toHaveLength(4);
    expect(userBucket).not.toContain(SEND_SCOPE);
  });

  it('never requests the new scopes in a plain default /login', () => {
    expect(requestedScopes([])).toEqual(['im:message:readonly', 'offline_access']);
    expect(requestedScopes([])).not.toContain(P2P_SCOPE);
    expect(requestedScopes([])).not.toContain(GROUP_SCOPE);
    expect(requestedScopes([])).not.toContain(SEND_SCOPE);
  });

  it('requests and marks each scope only when explicitly named', () => {
    expect(requestedScopes([P2P_SCOPE])).toContain(P2P_SCOPE);
    expect(pendingRecord([P2P_SCOPE]).onDemandScopes).toEqual([P2P_SCOPE]);

    expect(requestedScopes([GROUP_SCOPE])).toContain(GROUP_SCOPE);
    expect(pendingRecord([GROUP_SCOPE]).onDemandScopes).toEqual([GROUP_SCOPE]);

    const bundle = requestedScopes([...PRIVATE_BOT_P2P_SUBSTITUTE_OAUTH_SCOPES]);
    for (const scope of PRIVATE_BOT_P2P_SUBSTITUTE_OAUTH_SCOPES) expect(bundle).toContain(scope);
    // Only the on-demand members are marked for continuation; manifest scopes
    // stay ordinary (carried by the normal existing-scope rule). Marker order
    // follows the catalog order, not the bundle order.
    const marked = pendingRecord([...PRIVATE_BOT_P2P_SUBSTITUTE_OAUTH_SCOPES]).onDemandScopes as string[];
    expect(marked).toHaveLength(2);
    expect(marked).toEqual(expect.arrayContaining([P2P_SCOPE, SEND_SCOPE]));
  });

  it('does not ride along on an unrelated incremental authorization when unmarked', () => {
    seedToken(ALICE, `im:message:readonly offline_access ${P2P_SCOPE} ${GROUP_SCOPE} ${SEND_SCOPE}`);
    const scopes = requestedScopes(['base:field:read']);
    expect(scopes).toContain('base:field:read');
    expect(scopes).not.toContain(P2P_SCOPE);
    expect(scopes).not.toContain(GROUP_SCOPE);
    expect(scopes).not.toContain(SEND_SCOPE);
  });

  it('continues explicitly granted on-demand scopes without downgrade', () => {
    seedToken(ALICE, `im:message:readonly offline_access ${P2P_SCOPE} ${GROUP_SCOPE} ${SEND_SCOPE}`, {
      onDemandScopes: [P2P_SCOPE, GROUP_SCOPE, SEND_SCOPE],
    });
    const scopes = requestedScopes(['base:field:read']);
    expect(scopes).toContain(P2P_SCOPE);
    expect(scopes).toContain(GROUP_SCOPE);
    expect(scopes).toContain(SEND_SCOPE);
    expect(scopes).toContain('base:field:read');
    expect(new Set(scopes).size).toBe(scopes.length);
  });

  it('keeps the whole substitute bundle for a marked owner without crossing users', () => {
    seedToken(ALICE, [
      'im:message:readonly', 'offline_access', 'im:chat:read', REACTION_SCOPE,
      P2P_SCOPE, SEND_SCOPE,
    ].join(' '), { onDemandScopes: [P2P_SCOPE, SEND_SCOPE] });
    seedToken(BOB, 'im:message:readonly offline_access docs:document.comment:read');

    const aliceScopes = requestedScopes(['base:field:read'], ALICE);
    expect(aliceScopes).toEqual(expect.arrayContaining([
      'im:chat:read', REACTION_SCOPE, P2P_SCOPE, SEND_SCOPE, 'base:field:read',
    ]));
    const bobScopes = requestedScopes(['base:field:read'], BOB);
    expect(bobScopes).not.toContain(P2P_SCOPE);
    expect(bobScopes).not.toContain(SEND_SCOPE);
  });
});

// ─── 代发原语 ─────────────────────────────────────────────────────────────────

describe('sendOwnerTextViaPrivateBot', () => {
  beforeEach(() => {
    seedToken(ALICE, `im:message:readonly offline_access ${SEND_SCOPE}`);
  });

  it('sends a top-level Markdown post with a deterministic 50-byte uuid', async () => {
    const deps = baseDeps();
    const result = await sendOwnerTextViaPrivateBot({
      bot: BOT, openId: ALICE, target: { chatId: 'oc_chat' },
      text: 'hello **world**', clientRequestId: 'req-1',
    }, deps);

    expect(result).toEqual({ ok: true, messageId: 'om_sent' });
    const [url, body, options] = callArgs(deps.post);
    expect(url).toBe(`${ORIGIN}/open-apis/im/v1/messages?receive_id_type=chat_id`);
    expect(body).toEqual({
      receive_id: 'oc_chat',
      msg_type: 'post',
      content: JSON.stringify({ zh_cn: { content: [[{ tag: 'md', text: 'hello **world**' }]] } }),
      uuid: ownerPlatformMessageUuid('req-1'),
    });
    expect(Buffer.byteLength(body.uuid, 'utf8')).toBe(50);
    expect(body.uuid).toBe(ownerPlatformMessageUuid('req-1'));
    expect(body.uuid).not.toBe(ownerPlatformMessageUuid('req-2'));
    expect(options.headers.authorization).toBe('Bearer AT');
    expect(options.freshConnection).toBe(true);
  });

  it('uses the reply endpoint for quote replies and omits receive_id', async () => {
    const deps = baseDeps();
    const result = await sendOwnerTextViaPrivateBot({
      bot: BOT, openId: ALICE,
      target: { chatId: 'oc_chat', replyToMessageId: 'om_root/unsafe?' },
      text: 'quoted', clientRequestId: 'req-reply',
    }, deps);
    expect(result.ok).toBe(true);
    const [url, body] = callArgs(deps.post);
    expect(url).toBe(`${ORIGIN}/open-apis/im/v1/messages/${encodeURIComponent('om_root/unsafe?')}/reply`);
    expect(body).toEqual({
      msg_type: 'post',
      content: JSON.stringify({ zh_cn: { content: [[{ tag: 'md', text: 'quoted' }]] } }),
      reply_in_thread: false,
      uuid: ownerPlatformMessageUuid('req-reply'),
    });
    expect(body).not.toHaveProperty('receive_id');
  });

  it('sets reply_in_thread for thread replies', async () => {
    const deps = baseDeps();
    await sendOwnerTextViaPrivateBot({
      bot: BOT, openId: ALICE,
      target: { replyToMessageId: 'om_root', replyInThread: true },
      text: 'thread', clientRequestId: 'req-thread',
    }, deps);
    const [, body] = callArgs(deps.post);
    expect(body.reply_in_thread).toBe(true);
  });

  it('renders the signature as a separate quoted post paragraph and does not duplicate it', async () => {
    const deps = baseDeps();
    await sendOwnerTextViaPrivateBot({
      bot: BOT, openId: ALICE, target: { chatId: 'oc_chat' },
      text: 'first\nsecond', ownerSendSignature: '-- signed\n第二行',
      clientRequestId: 'req-sig',
    }, deps);
    const [, body] = callArgs(deps.post);
    expect(body.msg_type).toBe('post');
    expect(JSON.parse(body.content)).toEqual({
      zh_cn: {
        content: [
          [{ tag: 'md', text: 'first\nsecond' }],
          [{ tag: 'md', text: '> -- signed\n> 第二行' }],
        ],
      },
    });

    const again = baseDeps();
    await sendOwnerTextViaPrivateBot({
      bot: BOT, openId: ALICE, target: { chatId: 'oc_chat' },
      text: 'answer\n\n-- signed', ownerSendSignature: '-- signed',
      clientRequestId: 'req-sig-2',
    }, again);
    const content = JSON.parse(callArgs(again.post)[1].content);
    expect(content.zh_cn.content).toEqual([
      [{ tag: 'md', text: 'answer' }],
      [{ tag: 'md', text: '> -- signed' }],
    ]);
  });

  it('falls back to inert text above the post budget without dropping the signature', async () => {
    const deps = baseDeps();
    const result = await sendOwnerTextViaPrivateBot({
      bot: BOT, openId: ALICE, target: { chatId: 'oc_chat' },
      text: `${'x'.repeat(31 * 1024)}\n<at user_id="ou_fake">literal</at>`,
      ownerSendSignature: '-- signed', clientRequestId: 'req-large-post',
    }, deps);
    expect(result.ok).toBe(true);
    const [, body] = callArgs(deps.post);
    expect(body.msg_type).toBe('text');
    const text = JSON.parse(body.content).text as string;
    expect(text.endsWith('\n\n-- signed')).toBe(true);
    expect(text).toContain('&lt;at user_id="ou_fake"&gt;literal&lt;/at&gt;');
    expect(text).not.toContain('<at user_id="ou_fake">');
    expect(Buffer.byteLength(JSON.stringify(body), 'utf8')).toBeLessThan(150 * 1024);
  });

  it('uses the escaped outer JSON size rather than the smaller inner post content for fallback', async () => {
    const deps = baseDeps();
    const text = '"'.repeat(10_000);
    const rich = buildOwnerSignedPayload({ body: text, signature: '-- signed' });
    const richRequest = {
      receive_id: 'oc_chat', ...rich, uuid: ownerPlatformMessageUuid('req-escaped-outer-json'),
    };
    expect(Buffer.byteLength(rich.content, 'utf8')).toBeLessThan(30 * 1024);
    expect(Buffer.byteLength(JSON.stringify(richRequest), 'utf8')).toBeGreaterThan(30 * 1024);

    await sendOwnerTextViaPrivateBot({
      bot: BOT, openId: ALICE, target: { chatId: 'oc_chat' }, text,
      ownerSendSignature: '-- signed', clientRequestId: 'req-escaped-outer-json',
    }, deps);
    const [, body] = callArgs(deps.post);
    expect(body.msg_type).toBe('text');
    expect(JSON.parse(body.content).text).toBe(`${text}\n\n-- signed`);
    expect(Buffer.byteLength(JSON.stringify(body), 'utf8')).toBeLessThan(150 * 1024);
  });

  it('registers echo evidence before the provider POST when asked', async () => {
    const order: string[] = [];
    const deps = baseDeps({
      noteOutbound: vi.fn(() => { order.push('note'); return undefined; }),
      post: vi.fn(async () => { order.push('post'); return { status: 200, json: { code: 0 } }; }),
    });
    await sendOwnerTextViaPrivateBot({
      bot: BOT, openId: ALICE, target: { chatId: 'oc_chat' },
      text: 'echo', clientRequestId: 'req-echo',
      echo: { chatIds: ['oc_chat'], owner: { openId: ALICE } },
    }, deps);
    expect(order).toEqual(['note', 'post']);
    expect(callArgs(deps.noteOutbound).slice(0, 6)).toEqual([
      APP, 'req-echo', 'post', JSON.stringify({ zh_cn: { content: [[{ tag: 'md', text: 'echo' }]] } }), ['oc_chat'], { openId: ALICE },
    ]);
  });

  it('does not register echo evidence by default', async () => {
    const deps = baseDeps();
    await sendOwnerTextViaPrivateBot({
      bot: BOT, openId: ALICE, target: { chatId: 'oc_chat' },
      text: 'no echo', clientRequestId: 'req-no-echo',
    }, deps);
    expect(deps.noteOutbound).not.toHaveBeenCalled();
  });

  it('fails closed when a requested echo registration has no routable chat id', async () => {
    const deps = baseDeps();
    const result = await sendOwnerTextViaPrivateBot({
      bot: BOT, openId: ALICE,
      target: { replyToMessageId: 'om_root', replyInThread: true },
      text: 'reply-only', clientRequestId: 'req-reply-echo',
      echo: {},
    }, deps);
    expect(result).toMatchObject({
      ok: false, code: 'echo_evidence_unavailable', providerAttempted: false,
    });
    expect(deps.noteOutbound).not.toHaveBeenCalled();
    expect(deps.post).not.toHaveBeenCalled();
  });

  it('binds echo owner to the token holder and ignores a mismatched caller open id', async () => {
    const deps = baseDeps();
    await sendOwnerTextViaPrivateBot({
      bot: BOT, openId: ALICE, target: { chatId: 'oc_chat' },
      text: 'owner-bound', clientRequestId: 'req-owner-bound',
      echo: { chatIds: ['oc_chat'], owner: { openId: 'ou_other_app', unionId: 'on_owner' } },
    }, deps);
    expect(callArgs(deps.noteOutbound)[5]).toEqual({ openId: ALICE, unionId: 'on_owner' });

    const implicit = baseDeps();
    await sendOwnerTextViaPrivateBot({
      bot: BOT, openId: ALICE, target: { chatId: 'oc_chat' },
      text: 'implicit owner', clientRequestId: 'req-implicit-owner',
      echo: { chatIds: ['oc_chat'] },
    }, implicit);
    expect(callArgs(implicit.noteOutbound)[5]).toEqual({ openId: ALICE });
  });

  it('rejects an empty clientRequestId before credential work', async () => {
    const resolveToken = vi.fn();
    const deps = baseDeps({ resolveToken });
    const result = await sendOwnerTextViaPrivateBot({
      bot: BOT, openId: ALICE, target: { chatId: 'oc_chat' },
      text: 'x', clientRequestId: '   ',
    }, deps);
    expect(result).toMatchObject({ code: 'invalid_request', providerAttempted: false });
    expect(resolveToken).not.toHaveBeenCalled();
    expect(deps.post).not.toHaveBeenCalled();
  });

  it('fails closed when the refreshed snapshot narrows away send_as_user', async () => {
    const resolveToken = vi.fn(async () => ({
      accessToken: 'AT', scopes: ['im:message:readonly', 'offline_access'],
    }));
    const deps = baseDeps({ resolveToken });
    const result = await sendOwnerTextViaPrivateBot({
      bot: BOT, openId: ALICE, target: { chatId: 'oc_chat' },
      text: 'narrowed', clientRequestId: 'req-narrowed',
    }, deps);
    expect(result).toMatchObject({
      ok: false, code: 'missing_bot_user_scope', providerAttempted: false,
      missingScopes: [SEND_SCOPE], tokenState: 'missing',
    });
    expect(deps.post).not.toHaveBeenCalled();
  });

  it('returns a structured cancellation for an already-aborted signal without POST', async () => {
    const resolveToken = vi.fn();
    const deps = baseDeps({ resolveToken });
    const controller = new AbortController();
    controller.abort();
    const result = await sendOwnerTextViaPrivateBot({
      bot: BOT, openId: ALICE, target: { chatId: 'oc_chat' },
      text: 'aborted', clientRequestId: 'req-aborted', signal: controller.signal,
    }, deps);
    expect(result).toMatchObject({ code: 'request_cancelled', providerAttempted: false });
    expect(resolveToken).not.toHaveBeenCalled();
    expect(deps.post).not.toHaveBeenCalled();
  });

  it('maps a throwing token resolver to a structured unavailable outcome', async () => {
    const resolveToken = vi.fn(async () => {
      throw new Error('hosted oauth transport unavailable');
    });
    const deps = baseDeps({ resolveToken });
    const result = await sendOwnerTextViaPrivateBot({
      bot: BOT, openId: ALICE, target: { chatId: 'oc_chat' },
      text: 'resolver-error', clientRequestId: 'req-resolver-error',
    }, deps);
    expect(result).toMatchObject({
      ok: false, code: 'bot_user_token_unavailable', providerAttempted: false,
      tokenState: 'unavailable',
    });
    expect(deps.post).not.toHaveBeenCalled();
  });

  it('classifies an abort during the POST as cancelled with uncertain delivery', async () => {
    const controller = new AbortController();
    const post = vi.fn((_url: string, _body: unknown, options?: { signal?: AbortSignal }) =>
      new Promise<never>((_resolve, reject) => {
        options?.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
        queueMicrotask(() => controller.abort());
      }));
    const result = await sendOwnerTextViaPrivateBot({
      bot: BOT, openId: ALICE, target: { chatId: 'oc_chat' },
      text: 'in-flight', clientRequestId: 'req-abort-post', signal: controller.signal,
    }, baseDeps({ post }));
    expect(post).toHaveBeenCalledOnce();
    expect(result).toMatchObject({ code: 'request_cancelled', providerAttempted: true });
  });

  it('fail-closed with missing_bot_user_scope and never resolves a token or posts', async () => {
    seedToken(ALICE, 'im:message:readonly offline_access');
    const resolveToken = vi.fn(async () => ({ accessToken: 'AT', scopes: [] }));
    const deps = baseDeps({ resolveToken });
    const result = await sendOwnerTextViaPrivateBot({
      bot: BOT, openId: ALICE, target: { chatId: 'oc_chat' },
      text: 'nope', clientRequestId: 'req-missing-scope',
    }, deps);

    expect(result).toEqual({
      ok: false,
      code: 'missing_bot_user_scope',
      providerAttempted: false,
      missingScopes: [SEND_SCOPE],
      tokenState: 'missing',
    });
    expect(resolveToken).not.toHaveBeenCalled();
    expect(deps.post).not.toHaveBeenCalled();
  });

  it('reports needs_login when no per-person token exists', async () => {
    rmSync(tokenPath(ALICE), { force: true });
    const deps = baseDeps();
    const result = await sendOwnerTextViaPrivateBot({
      bot: BOT, openId: ALICE, target: { chatId: 'oc_chat' },
      text: 'nope', clientRequestId: 'req-no-token',
    }, deps);
    expect(result).toMatchObject({
      ok: false, code: 'missing_bot_user_scope', providerAttempted: false,
      missingScopes: [SEND_SCOPE], tokenState: 'needs_login',
    });
    expect(deps.post).not.toHaveBeenCalled();
  });

  it('rejects malformed targets and empty text before any credential work', async () => {
    const resolveToken = vi.fn();
    const deps = baseDeps({ resolveToken });
    await expect(sendOwnerTextViaPrivateBot({
      bot: BOT, openId: ALICE, target: {}, text: 'x', clientRequestId: 'a',
    }, deps)).resolves.toMatchObject({ code: 'chat_id_required', providerAttempted: false });
    await expect(sendOwnerTextViaPrivateBot({
      bot: BOT, openId: ALICE, target: { replyToMessageId: '' }, text: 'x', clientRequestId: 'b',
    }, deps)).resolves.toMatchObject({ code: 'reply_target_missing', providerAttempted: false });
    await expect(sendOwnerTextViaPrivateBot({
      bot: BOT, openId: ALICE, target: { chatId: 'oc_chat' }, text: '   ', clientRequestId: 'c',
    }, deps)).resolves.toMatchObject({ code: 'empty_text', providerAttempted: false });
    expect(resolveToken).not.toHaveBeenCalled();
    expect(deps.post).not.toHaveBeenCalled();
  });

  it('marks a network timeout as providerAttempted (uncertain delivery)', async () => {
    const deps = baseDeps({ post: vi.fn(() => new Promise(() => {})) });
    const result = await sendOwnerTextViaPrivateBot({
      bot: BOT, openId: ALICE, target: { chatId: 'oc_chat' },
      text: 'slow', clientRequestId: 'req-timeout', timeoutMs: 5,
    }, deps);
    expect(result).toEqual({ ok: false, code: 'lark_send_network', providerAttempted: true });
  });

  it.each([
    { status: 503, json: { code: 503, msg: 'token-must-not-leak' } },
    { status: 200, json: { code: 999, msg: 'token-must-not-leak' } },
    { status: 200, json: { code: 0, data: {} } },
  ])('keeps post-boundary failures provider-attempted without provider text: %j', async response => {
    const deps = baseDeps({ post: vi.fn(async () => response) });
    const result = await sendOwnerTextViaPrivateBot({
      bot: BOT, openId: ALICE, target: { chatId: 'oc_chat' },
      text: 'x', clientRequestId: 'req-fail',
    }, deps);
    expect(result).toMatchObject({ ok: false, providerAttempted: true });
    expect(JSON.stringify(result)).not.toContain('token-must-not-leak');
  });

  it('forwards brand base URL and client assertion to the token resolver', async () => {
    const resolveToken = vi.fn(async () => ({ accessToken: 'AT', scopes: [SEND_SCOPE] }));
    const deps = baseDeps({ resolveToken });
    await sendOwnerTextViaPrivateBot({
      bot: {
        ...BOT,
        openApiBaseUrl: 'https://open.example.test',
        clientAssertion: { command: 'assertion-command' },
      },
      openId: ALICE, target: { chatId: 'oc_chat' }, text: 'x', clientRequestId: 'req-args',
    }, deps);
    expect(resolveToken).toHaveBeenCalledWith(
      APP, 'bot-secret', 'feishu', ALICE, undefined,
      'https://open.example.test', { command: 'assertion-command' },
    );
    expect(callArgs(deps.post)[0])
      .toBe('https://open.example.test/open-apis/im/v1/messages?receive_id_type=chat_id');
  });
});

// ─── 表情回执 ─────────────────────────────────────────────────────────────────

describe('owner reactions via private bot user token', () => {
  beforeEach(() => {
    seedToken(ALICE, `im:message:readonly offline_access ${REACTION_SCOPE}`);
  });

  it('adds a reaction and returns its reaction_id', async () => {
    const post = vi.fn(async () => ({
      status: 200, json: { code: 0, data: { reaction_id: 'r_123' } },
    }));
    const deps = baseDeps({ post });
    const result = await addOwnerReactionViaPrivateBot({
      bot: BOT, openId: ALICE, messageId: 'om_root', emojiType: 'THUMBSUP',
    }, deps);
    expect(result).toEqual({ ok: true, reactionId: 'r_123' });
    const [url, body, options] = callArgs(post);
    expect(url).toBe(`${ORIGIN}/open-apis/im/v1/messages/om_root/reactions`);
    expect(body).toEqual({ reaction_type: { emoji_type: 'THUMBSUP' } });
    expect(options.headers.authorization).toBe('Bearer AT');
  });

  it('deletes a reaction by id', async () => {
    const del = vi.fn(async () => ({ status: 200, json: { code: 0 } }));
    const deps = baseDeps({ del });
    const result = await deleteOwnerReactionViaPrivateBot({
      bot: BOT, openId: ALICE, messageId: 'om_root', reactionId: 'r_123',
    }, deps);
    expect(result).toEqual({ ok: true });
    const [url, options] = callArgs(del);
    expect(url).toBe(`${ORIGIN}/open-apis/im/v1/messages/om_root/reactions/r_123`);
    expect(options.headers.authorization).toBe('Bearer AT');
  });

  it('accepts the broad im:message grant as an alternative', async () => {
    seedToken(ALICE, `im:message:readonly offline_access ${BROAD_MESSAGE_SCOPE}`);
    const post = vi.fn(async () => ({
      status: 200, json: { code: 0, data: { reaction_id: 'r_broad' } },
    }));
    const result = await addOwnerReactionViaPrivateBot({
      bot: BOT, openId: ALICE, messageId: 'om_root', emojiType: 'DONE',
    }, baseDeps({ post }));
    expect(result).toEqual({ ok: true, reactionId: 'r_broad' });
  });

  it('fails closed when neither reaction scope is granted', async () => {
    seedToken(ALICE, 'im:message:readonly offline_access');
    const resolveToken = vi.fn();
    const deps = baseDeps({ resolveToken });
    const add = await addOwnerReactionViaPrivateBot({
      bot: BOT, openId: ALICE, messageId: 'om_root', emojiType: 'DONE',
    }, deps);
    expect(add).toMatchObject({
      ok: false, code: 'missing_bot_user_scope', providerAttempted: false,
    });
    expect(add.ok === false && add.missingScopes).toEqual(
      expect.arrayContaining([REACTION_SCOPE, BROAD_MESSAGE_SCOPE]),
    );
    expect(resolveToken).not.toHaveBeenCalled();
    expect(deps.post).not.toHaveBeenCalled();

    const del = await deleteOwnerReactionViaPrivateBot({
      bot: BOT, openId: ALICE, messageId: 'om_root', reactionId: 'r_1',
    }, deps);
    expect(del).toMatchObject({ ok: false, code: 'missing_bot_user_scope' });
    expect(deps.del).not.toHaveBeenCalled();
  });

  it('validates message and emoji identifiers before credential work', async () => {
    const resolveToken = vi.fn();
    const deps = baseDeps({ resolveToken });
    await expect(addOwnerReactionViaPrivateBot({
      bot: BOT, openId: ALICE, messageId: '', emojiType: 'DONE',
    }, deps)).resolves.toMatchObject({ code: 'invalid_request', providerAttempted: false });
    await expect(addOwnerReactionViaPrivateBot({
      bot: BOT, openId: ALICE, messageId: 'om_root', emojiType: 'bad emoji!',
    }, deps)).resolves.toMatchObject({ code: 'invalid_request', providerAttempted: false });
    await expect(deleteOwnerReactionViaPrivateBot({
      bot: BOT, openId: ALICE, messageId: 'om_root', reactionId: '',
    }, deps)).resolves.toMatchObject({ code: 'invalid_request', providerAttempted: false });
    expect(resolveToken).not.toHaveBeenCalled();
  });

  it('marks a reaction network failure as provider-attempted', async () => {
    const post = vi.fn(() => new Promise(() => {}));
    const result = await addOwnerReactionViaPrivateBot({
      bot: BOT, openId: ALICE, messageId: 'om_root', emojiType: 'DONE', timeoutMs: 5,
    }, baseDeps({ post }));
    expect(result).toEqual({
      ok: false, code: 'lark_reaction_network', providerAttempted: true,
    });
  });

  it('classifies an abort during the reaction POST as cancelled with uncertain delivery', async () => {
    const controller = new AbortController();
    const post = vi.fn((_url: string, _body: unknown, options?: { signal?: AbortSignal }) =>
      new Promise<never>((_resolve, reject) => {
        options?.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
        queueMicrotask(() => controller.abort());
      }));
    const result = await addOwnerReactionViaPrivateBot({
      bot: BOT, openId: ALICE, messageId: 'om_root', emojiType: 'DONE', signal: controller.signal,
    }, baseDeps({ post }));
    expect(post).toHaveBeenCalledOnce();
    expect(result).toMatchObject({ code: 'request_cancelled', providerAttempted: true });
  });
});
