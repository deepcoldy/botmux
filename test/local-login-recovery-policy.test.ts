import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { registerBot, __testOnly_resetBotRegistry } from '../src/bot-registry.js';
import { initSessionGroups, registerSessionGroup } from '../src/services/session-groups-store.js';
import { canOperate } from '../src/im/lark/event-dispatcher.js';
import { DOC_COMMENT_OAUTH_SCOPES } from '../src/utils/user-token.js';
import '../src/core/command-handler.js';
import {
  restoreUserAuthorizationCards,
  __testOnly_resetUserAuthorizationCards,
} from '../src/core/user-authorization-card.js';
import {
  userAuthorizationCardRecoveryHandler,
  writeUserAuthorizationCardRecovery,
  type UserAuthorizationCardRecoveryBinding,
} from '../src/core/user-authorization-card-recovery.js';

const APP = 'cli_local_login_recovery';
const USER = 'ou_login_user';
const OWNER = 'ou_login_owner';
let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'local-login-recovery-'));
  process.env.SESSION_DATA_DIR = dir;
  initSessionGroups(APP);
  __testOnly_resetBotRegistry();
});

afterEach(() => {
  __testOnly_resetUserAuthorizationCards();
  __testOnly_resetBotRegistry();
  delete process.env.SESSION_DATA_DIR;
  rmSync(dir, { recursive: true, force: true });
});

function setupBot(config: Record<string, unknown>, resolvedAllowedUsers: string[] = []) {
  const bot = registerBot({
    larkAppId: APP, larkAppSecret: 'secret', cliId: 'claude-code',
    ...config,
    triggerUserAuth: { enabled: true, tools: ['lark-cli'], credentialSource: 'local' } as any,
  });
  bot.resolvedAllowedUsers = resolvedAllowedUsers;
  bot.resolvedBlockedUsers = [];
  return bot;
}

function binding(payload: Record<string, unknown>, chatId = 'oc_login_source'): UserAuthorizationCardRecoveryBinding {
  const state = 'a'.repeat(64);
  return {
    version: 1, cardId: 'b'.repeat(64), state, status: 'active', appId: APP,
    botName: 'LoginBot', openId: USER, messageId: 'om_login', chatId, delivery: 'dm',
    authUrl: `https://accounts.example/authorize?state=${state}`, scopes: ['im:chat:read'],
    expiresAt: Date.now() + 300_000,
    recovery: { kind: 'local-login-v1', payload: { requested: ['im:chat:read'], governed: true, source: 'local', ...payload } },
    updatedAt: Date.now(),
  };
}

function recoveryOutcome(value: UserAuthorizationCardRecoveryBinding) {
  writeUserAuthorizationCardRecovery(value);
  const handler = userAuthorizationCardRecoveryHandler('local-login-v1')!;
  return {
    canOperate: canOperate(APP, value.chatId, USER),
    recoveryCurrent: handler.isCurrent!(value),
    restored: restoreUserAuthorizationCards(),
  };
}

describe('local /login durable recovery admission', () => {
  it('restores a user on an open bot when the credential policy is unchanged', () => {
    setupBot({});
    expect(recoveryOutcome(binding({}))).toEqual({ canOperate: true, recoveryCurrent: true, restored: 1 });
  });

  it.each([
    {
      label: 'p2pOpen',
      config: { allowedUsers: [OWNER], p2pOpen: true },
      payload: { chatType: 'p2p' },
    },
    {
      label: 'globalGrant',
      config: { allowedUsers: [OWNER], globalGrants: [USER] },
      payload: { chatType: 'group' },
    },
    {
      label: 'chatGrant',
      config: { allowedUsers: [OWNER], chatGrants: { oc_login_source: [USER] } },
      payload: { chatType: 'group' },
    },
  ])('restores a talk-only user admitted by $label', ({ config, payload }) => {
    setupBot(config, [OWNER]);
    expect(recoveryOutcome(binding(payload))).toEqual({ canOperate: false, recoveryCurrent: true, restored: 1 });
  });

  it.each(['allowedUser', 'p2pOpen', 'open'])('rejects a session-group card after %s source admission is revoked', originReason => {
    setupBot({ allowedUsers: [OWNER], p2pOpen: false }, [OWNER]);
    const chatId = `oc_login_${originReason}`;
    registerSessionGroup(chatId, {
      ownerOpenId: USER, lastSessionId: 'session_login', originReason, originChatId: 'oc_source_dm',
    });
    expect(recoveryOutcome(binding({ chatType: 'group' }, chatId))).toEqual({
      canOperate: false, recoveryCurrent: false, restored: 0,
    });
  });

  it.each([
    { label: 'globalGrant', config: { globalGrants: [USER] } },
    { label: 'chatGrant', config: { chatGrants: { oc_login_source: [USER] } } },
  ])('stops $label recovery when grant-only commands become restricted', ({ config }) => {
    setupBot({ allowedUsers: [OWNER], restrictGrantCommands: true, ...config }, [OWNER]);
    expect(recoveryOutcome(binding({ chatType: 'group' }))).toEqual({
      canOperate: false, recoveryCurrent: false, restored: 0,
    });
  });

  it('does not infer private-chat context for an old binding in a legacy session group', () => {
    setupBot({ allowedUsers: [OWNER], p2pOpen: true }, [OWNER]);
    const chatId = 'oc_legacy_login_session';
    registerSessionGroup(chatId, {
      ownerOpenId: USER, lastSessionId: 'session_legacy', originReason: 'p2pOpen',
    });
    expect(recoveryOutcome(binding({}, chatId))).toEqual({
      canOperate: false, recoveryCurrent: false, restored: 0,
    });
  });

  it('keeps the p2pOpen leg fail-closed for an old binding without chatType', () => {
    setupBot({ allowedUsers: [OWNER], p2pOpen: true }, [OWNER]);
    expect(recoveryOutcome(binding({}))).toEqual({ canOperate: false, recoveryCurrent: false, restored: 0 });
  });

  it('still rejects an open-bot card when its credential source changes', () => {
    const bot = setupBot({});
    const value = binding({});
    bot.config.triggerUserAuth = { enabled: true, tools: ['lark-cli'], credentialSource: 'platform' } as any;
    expect(recoveryOutcome(value)).toEqual({ canOperate: true, recoveryCurrent: false, restored: 0 });
  });

  it('restarts document OAuth with the original scopes and enforces the same policy fence', async () => {
    const bot = setupBot({});
    const value = binding({ requested: [...DOC_COMMENT_OAUTH_SCOPES] });
    const handler = userAuthorizationCardRecoveryHandler('local-login-v1')!;

    const restarted = await handler.restart(value);
    expect(restarted.state).not.toBe(value.state);
    expect(restarted.scopes).toEqual(expect.arrayContaining(DOC_COMMENT_OAUTH_SCOPES));

    bot.config.triggerUserAuth = { enabled: true, tools: ['lark-cli'], credentialSource: 'platform' } as any;
    await expect(handler.restart(value)).rejects.toThrow('authorization policy changed');
  });
});
