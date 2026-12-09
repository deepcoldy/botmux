/**
 * permission-auto-approve.test.ts
 *
 * End-to-end & unit coverage for per-bot Claude Code terminal PermissionRequest
 * auto-approval (only in bypassPermissions mode):
 *   1. bots.json validation + atomic persistence via mutateBotsJsonAtomic
 *   2. Real-time disk config read in `runHook`: bypassPermissions direct allow,
 *      strict non-bypass boundary, fail-closed on missing/corrupt/unreadable config,
 *      adopt route support, cross-bot isolation
 *   3. 3-option permission card (`allow` / `allow_always` / `deny`), admin vs
 *      non-admin guard in talk-open group, open-mode fail-closed, rollback on race,
 *      settled card in-place 「关闭自动允许」 button surviving daemon restart + idempotency
 *   4. Standalone card routing in unified reply-card mode (`replyCardAskTarget`)
 *   5. Dashboard Bot Defaults payload + offline recovery round-trip
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runHook } from '../src/cli.js';
import claudeCodeAdapter, { isBypassPermissionsMode } from '../src/core/ask-hook/claude-code.js';
import {
  isHookPermissionAsk,
  isHookPermissionAskWithAutoApprove,
  PERMISSION_ALLOW_ALWAYS_KEY,
  PERMISSION_ALLOW_KEY,
  PERMISSION_DENY_KEY,
  permissionAnswerAllows,
  permissionAnswerAllowsAlways,
} from '../src/core/ask-hook/types.js';
import {
  _resetForTest,
  answerNativeGatewayAsk,
  getAskSnapshot,
  registerAsk,
  setCanTalkChecker,
  setCardDispatcher,
  toggleAsk,
  tryResolveAsk,
} from '../src/core/ask-broker.js';
import type { AskResult, PendingAsk } from '../src/core/ask-types.js';
import {
  ASK_CHOICE_SUBMIT_ACTION,
  ASK_SELECT_ACTION,
  ASK_SUBMIT_ACTION,
  buildAskCard,
  createLarkAskCardDispatcher,
  handleAskCardAction,
  isAskCardAction,
  PERMISSION_AUTO_APPROVE_DISABLE_ACTION,
} from '../src/im/lark/ask-card.js';
import {
  readBotAutoApprovePermissionRequests,
} from '../src/setup/bots-store.js';
import { setBotAutoApprovePermissionRequests } from '../src/services/permission-auto-approve-store.js';
import { applyConfigField, findConfigField } from '../src/services/bot-config-store.js';
import { rmwBotEntry } from '../src/services/config-store.js';
import { validateBotConfigEntries } from '../src/setup/bots-config-validation.js';
import { loadBotConfigs, parseBotConfigsFromText, registerBot } from '../src/bot-registry.js';
import { botDefaultsPayload, sparseOverridesFromRawBotConfig } from '../src/dashboard/bot-payload.js';
import { replyCardAskTarget } from '../src/core/turn-reply-ask.js';
import type { DaemonSession } from '../src/core/types.js';

function permissionPayload(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    hook_event_name: 'PermissionRequest',
    permission_mode: 'bypassPermissions',
    tool_name: 'Bash',
    tool_input: {
      command: 'rm -rf "$tmp_dir"',
      description: 'Remove temporary build artifacts',
    },
    permission_suggestions: [],
    ...overrides,
  };
}

function decisionOf(stdout: string): { behavior: string; message?: string } {
  const parsed = JSON.parse(stdout);
  expect(parsed.hookSpecificOutput.hookEventName).toBe('PermissionRequest');
  return parsed.hookSpecificOutput.decision;
}

function collectNodes(node: unknown, out: Array<Record<string, any>> = []): Array<Record<string, any>> {
  if (!node || typeof node !== 'object') return out;
  if (Array.isArray(node)) {
    for (const item of node) collectNodes(item, out);
    return out;
  }
  const obj = node as Record<string, any>;
  if (typeof obj.tag === 'string') out.push(obj);
  for (const child of Object.values(obj)) collectNodes(child, out);
  return out;
}

describe('autoApprovePermissionRequests — schema validation & atomic bots.json store', () => {
  let dir: string;
  let botsPath: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'botmux-perm-auto-store-'));
    botsPath = join(dir, 'bots.json');
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('defaults to off when omitted and rejects non-boolean values in both validator and loader', () => {
    const base = { larkAppId: 'cli_a', larkAppSecret: 'sec_a', cliId: 'claude-code' };
    expect(validateBotConfigEntries([base])).toEqual({ ok: true, count: 1 });
    expect(parseBotConfigsFromText(JSON.stringify([base]))[0]!.autoApprovePermissionRequests).toBeUndefined();

    expect(validateBotConfigEntries([{ ...base, autoApprovePermissionRequests: true }])).toEqual({ ok: true, count: 1 });
    expect(parseBotConfigsFromText(JSON.stringify([{ ...base, autoApprovePermissionRequests: true }]))[0]!.autoApprovePermissionRequests).toBe(true);

    expect(validateBotConfigEntries([{ ...base, autoApprovePermissionRequests: false }])).toEqual({ ok: true, count: 1 });
    expect(parseBotConfigsFromText(JSON.stringify([{ ...base, autoApprovePermissionRequests: false }]))[0]!.autoApprovePermissionRequests).toBeUndefined();

    for (const bad of ['true', 1, {}, []]) {
      const invalid = [{ ...base, autoApprovePermissionRequests: bad }];
      expect(validateBotConfigEntries(invalid).ok).toBe(false);
      expect(() => parseBotConfigsFromText(JSON.stringify(invalid))).toThrow(/autoApprovePermissionRequests/);
    }
  });

  it('atomically enables/disables one bot via the async runtime store without losing any other fields or sibling bots', async () => {
    const initial = [
      {
        larkAppId: 'cli_bot_a',
        larkAppSecret: 'secret_a',
        cliId: 'claude-code',
        allowedUsers: ['ou_admin_a'],
        workingDir: '/srv/repo-a',
        model: 'claude-opus-4-6',
        p2pOpen: true,
      },
      {
        larkAppId: 'cli_bot_b',
        larkAppSecret: 'secret_b',
        cliId: 'claude-code',
        allowedUsers: ['ou_admin_b'],
        workingDir: '/srv/repo-b',
      },
    ];
    writeFileSync(botsPath, JSON.stringify(initial, null, 2) + '\n', { mode: 0o600 });

    expect(readBotAutoApprovePermissionRequests(botsPath, 'cli_bot_a')).toBe(false);
    expect(readBotAutoApprovePermissionRequests(botsPath, 'cli_bot_b')).toBe(false);

    const enabled = await setBotAutoApprovePermissionRequests('cli_bot_a', true, { path: botsPath, syncMemory: false });
    expect(enabled).toMatchObject({ ok: true, enabled: true, changed: true });
    expect(readBotAutoApprovePermissionRequests(botsPath, 'cli_bot_a')).toBe(true);
    expect(readBotAutoApprovePermissionRequests(botsPath, 'cli_bot_b')).toBe(false);

    const afterEnable = JSON.parse(readFileSync(botsPath, 'utf8'));
    expect(afterEnable[0]).toEqual({ ...initial[0], autoApprovePermissionRequests: true });
    expect(afterEnable[1]).toEqual(initial[1]);

    // Idempotent enable
    expect(await setBotAutoApprovePermissionRequests('cli_bot_a', true, { path: botsPath, syncMemory: false })).toMatchObject({
      ok: true, enabled: true, changed: false,
    });

    // Disable removes key sparsely while preserving every other field
    const disabled = await setBotAutoApprovePermissionRequests('cli_bot_a', false, { path: botsPath, syncMemory: false });
    expect(disabled).toMatchObject({ ok: true, enabled: false, changed: true });
    expect(readBotAutoApprovePermissionRequests(botsPath, 'cli_bot_a')).toBe(false);
    const afterDisable = JSON.parse(readFileSync(botsPath, 'utf8'));
    expect(Object.hasOwn(afterDisable[0], 'autoApprovePermissionRequests')).toBe(false);
    expect(afterDisable[0]).toEqual(initial[0]);
    expect(afterDisable[1]).toEqual(initial[1]);

    // Idempotent disable
    expect(await setBotAutoApprovePermissionRequests('cli_bot_a', false, { path: botsPath, syncMemory: false })).toMatchObject({
      ok: true, enabled: false, changed: false,
    });
  });

  it('fails closed on missing file, malformed JSON, non-array JSON, or unknown bot without overwriting', async () => {
    expect(readBotAutoApprovePermissionRequests(join(dir, 'missing.json'), 'cli_a')).toBe(false);
    expect((await setBotAutoApprovePermissionRequests('cli_a', true, { path: join(dir, 'missing.json'), syncMemory: false })).ok).toBe(false);

    writeFileSync(botsPath, '{corrupted json');
    expect(readBotAutoApprovePermissionRequests(botsPath, 'cli_a')).toBe(false);
    expect((await setBotAutoApprovePermissionRequests('cli_a', true, { path: botsPath, syncMemory: false })).ok).toBe(false);
    expect(readFileSync(botsPath, 'utf8')).toBe('{corrupted json');

    writeFileSync(botsPath, JSON.stringify({ not: 'an array' }));
    expect(readBotAutoApprovePermissionRequests(botsPath, 'cli_a')).toBe(false);
    expect((await setBotAutoApprovePermissionRequests('cli_a', true, { path: botsPath, syncMemory: false })).ok).toBe(false);

    writeFileSync(botsPath, JSON.stringify([{ larkAppId: 'cli_other', larkAppSecret: 's' }]));
    expect(readBotAutoApprovePermissionRequests(botsPath, 'cli_a')).toBe(false);
    expect(await setBotAutoApprovePermissionRequests('cli_a', true, { path: botsPath, syncMemory: false })).toEqual({
      ok: false, reason: 'bot_not_in_config',
    });
  });
});

describe('ask-hook/types — 3-option permission predicates', () => {
  it('recognizes both legacy 2-option and new 3-option hook permission asks', () => {
    const legacy = {
      originKind: 'hook',
      questions: [{
        prompt: 'allow?',
        multiSelect: false,
        allowCustom: false,
        options: [
          { key: PERMISSION_ALLOW_KEY, label: '允许执行' },
          { key: PERMISSION_DENY_KEY, label: '拒绝' },
        ],
      }],
    };
    const expanded = {
      originKind: 'hook',
      questions: claudeCodeAdapter.parsePermissionRequest!(permissionPayload())!.questions,
    };
    const explicit = { ...expanded, originKind: 'explicit' };

    expect(isHookPermissionAsk(legacy)).toBe(true);
    expect(isHookPermissionAsk({ ...legacy, permissionRequest: false })).toBe(false);
    expect(isHookPermissionAskWithAutoApprove(legacy)).toBe(false);

    expect(isHookPermissionAsk(expanded)).toBe(true);
    expect(isHookPermissionAskWithAutoApprove(expanded)).toBe(true);
    expect(expanded.questions[0]!.options.map(o => o.key)).toEqual([
      PERMISSION_ALLOW_KEY,
      PERMISSION_ALLOW_ALWAYS_KEY,
      PERMISSION_DENY_KEY,
    ]);

    expect(isHookPermissionAsk(explicit)).toBe(false);
  });

  it('treats allow and allow_always (without comment) as allow, and any comment or deny as deny', () => {
    const mk = (keys: string[], comment: string | null = null): Extract<AskResult, { kind: 'answered' }> => ({
      kind: 'answered', answers: [keys], by: 'ou_admin', comment, timedOut: false,
    });
    expect(permissionAnswerAllows(mk([PERMISSION_ALLOW_KEY]))).toBe(true);
    expect(permissionAnswerAllowsAlways(mk([PERMISSION_ALLOW_KEY]))).toBe(false);

    expect(permissionAnswerAllows(mk([PERMISSION_ALLOW_ALWAYS_KEY]))).toBe(true);
    expect(permissionAnswerAllowsAlways(mk([PERMISSION_ALLOW_ALWAYS_KEY]))).toBe(true);

    expect(permissionAnswerAllows(mk([PERMISSION_ALLOW_ALWAYS_KEY], '换个路径'))).toBe(false);
    expect(permissionAnswerAllowsAlways(mk([PERMISSION_ALLOW_ALWAYS_KEY], '换个路径'))).toBe(false);

    expect(permissionAnswerAllows(mk([PERMISSION_DENY_KEY]))).toBe(false);
    expect(permissionAnswerAllowsAlways(mk([PERMISSION_DENY_KEY]))).toBe(false);
  });

  it('emits allow_always option ONLY in bypassPermissions mode; non-bypass modes stay 2-option', () => {
    const bypass = claudeCodeAdapter.parsePermissionRequest!(permissionPayload({ permission_mode: 'bypassPermissions' }))!;
    expect(bypass.questions[0]!.options.map(o => o.key)).toEqual([
      PERMISSION_ALLOW_KEY,
      PERMISSION_ALLOW_ALWAYS_KEY,
      PERMISSION_DENY_KEY,
    ]);

    for (const mode of ['default', 'acceptEdits', 'plan', 'auto', 'dontAsk', undefined] as const) {
      const payload = mode === undefined
        ? (() => { const p = permissionPayload(); delete p.permission_mode; return p; })()
        : permissionPayload({ permission_mode: mode });
      const parsed = claudeCodeAdapter.parsePermissionRequest!(payload)!;
      expect(parsed.questions[0]!.options.map(o => o.key)).toEqual([
        PERMISSION_ALLOW_KEY,
        PERMISSION_DENY_KEY,
      ]);
      expect(isHookPermissionAsk({ originKind: 'hook', questions: parsed.questions })).toBe(true);
      expect(isHookPermissionAskWithAutoApprove({ originKind: 'hook', questions: parsed.questions })).toBe(false);
    }
  });

  it('strictly detects only permission_mode === "bypassPermissions"', () => {
    expect(isBypassPermissionsMode({ permission_mode: 'bypassPermissions' })).toBe(true);
    for (const mode of ['default', 'acceptEdits', 'plan', 'auto', 'dontAsk', '', undefined, null, true]) {
      expect(isBypassPermissionsMode({ permission_mode: mode })).toBe(false);
    }
    expect(isBypassPermissionsMode(null)).toBe(false);
  });
});

describe('runHook — real-time bots.json auto-approval', () => {
  let dir: string;
  let botsPath: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'botmux-perm-hook-live-'));
    botsPath = join(dir, 'bots.json');
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  const envWithBots = (larkAppId = 'cli_bot_a'): Record<string, string | undefined> => ({
    BOTMUX_SESSION_ID: 'sess_1',
    BOTMUX_CHAT_ID: 'oc_chat_1',
    BOTMUX_LARK_APP_ID: larkAppId,
    BOTMUX_ROOT_MESSAGE_ID: 'om_root_1',
    BOTS_CONFIG: botsPath,
  });

  const answeredDeny: AskResult = {
    kind: 'answered', answers: [['deny']], by: 'ou_admin', comment: null, timedOut: false,
  };

  it('bypassPermissions + autoApprovePermissionRequests=true → returns allow directly without posting card, immediately reflecting disk toggles', async () => {
    writeFileSync(botsPath, JSON.stringify([
      { larkAppId: 'cli_bot_a', larkAppSecret: 's', autoApprovePermissionRequests: true },
      { larkAppId: 'cli_bot_b', larkAppSecret: 's' },
    ]), { mode: 0o600 });

    const posted: Record<string, unknown>[] = [];
    const postAsk = async (body: Record<string, unknown>): Promise<AskResult> => {
      posted.push(body);
      return answeredDeny;
    };

    // Bot A enabled → immediate allow, zero cards posted
    const direct = await runHook(permissionPayload(), envWithBots('cli_bot_a'), postAsk, 'claude-code', async () => null, undefined, () => undefined);
    expect(decisionOf(direct.stdout)).toEqual({ behavior: 'allow' });
    expect(posted).toHaveLength(0);

    // Bot B disabled → still posts card (strict per-bot isolation)
    const other = await runHook(permissionPayload(), envWithBots('cli_bot_b'), postAsk, 'claude-code', async () => null, undefined, () => undefined);
    expect(decisionOf(other.stdout).behavior).toBe('deny');
    expect(posted).toHaveLength(1);

    // Flip Bot A off on disk → next hook immediately posts card (no daemon restart)
    await setBotAutoApprovePermissionRequests('cli_bot_a', false, { path: botsPath, syncMemory: false });
    const afterOff = await runHook(permissionPayload(), envWithBots('cli_bot_a'), postAsk, 'claude-code', async () => null, undefined, () => undefined);
    expect(decisionOf(afterOff.stdout).behavior).toBe('deny');
    expect(posted).toHaveLength(2);
  });

  it.each(['default', 'acceptEdits', 'plan', 'auto', 'dontAsk', undefined] as const)(
    'strict boundary: permission_mode=%s NEVER auto-approves even when autoApprovePermissionRequests=true',
    async (mode) => {
      writeFileSync(botsPath, JSON.stringify([
        { larkAppId: 'cli_bot_a', larkAppSecret: 's', autoApprovePermissionRequests: true },
      ]), { mode: 0o600 });

      const posted: Record<string, unknown>[] = [];
      const postAsk = async (body: Record<string, unknown>): Promise<AskResult> => {
        posted.push(body);
        return { kind: 'answered', answers: [['allow']], by: 'ou_admin', comment: null, timedOut: false };
      };

      const payload = mode === undefined
        ? (() => { const p = permissionPayload(); delete p.permission_mode; return p; })()
        : permissionPayload({ permission_mode: mode });
      const res = await runHook(payload, envWithBots('cli_bot_a'), postAsk, 'claude-code', async () => null, undefined, () => undefined);
      expect(posted).toHaveLength(1);
      expect(decisionOf(res.stdout)).toEqual({ behavior: 'allow' });
    },
  );

  it('fail-closed fallback to confirmation card when bots.json is missing, corrupt, non-boolean, or reader throws', async () => {
    const posted: Record<string, unknown>[] = [];
    const postAsk = async (body: Record<string, unknown>): Promise<AskResult> => {
      posted.push(body);
      return answeredDeny;
    };

    // Missing file
    await runHook(permissionPayload(), envWithBots('cli_bot_a'), postAsk, 'claude-code', async () => null, undefined, () => undefined);
    expect(posted).toHaveLength(1);

    // Corrupted JSON
    writeFileSync(botsPath, '{broken');
    await runHook(permissionPayload(), envWithBots('cli_bot_a'), postAsk, 'claude-code', async () => null, undefined, () => undefined);
    expect(posted).toHaveLength(2);

    // Wrong type ("true" string instead of boolean true)
    writeFileSync(botsPath, JSON.stringify([{ larkAppId: 'cli_bot_a', larkAppSecret: 's', autoApprovePermissionRequests: 'true' }]));
    await runHook(permissionPayload(), envWithBots('cli_bot_a'), postAsk, 'claude-code', async () => null, undefined, () => undefined);
    expect(posted).toHaveLength(3);

    // Injected reader throws
    await runHook(
      permissionPayload(),
      envWithBots('cli_bot_a'),
      postAsk,
      'claude-code',
      async () => null,
      undefined,
      () => undefined,
      undefined,
      () => { throw new Error('EPERM'); },
    );
    expect(posted).toHaveLength(4);
  });

  it('auto-approves adopt sessions using resolved adopt routeLarkAppId, and still passthroughs non-botmux sessions', async () => {
    writeFileSync(botsPath, JSON.stringify([
      { larkAppId: 'cli_adopt_bot', larkAppSecret: 's', autoApprovePermissionRequests: true },
    ]), { mode: 0o600 });

    const posted: Record<string, unknown>[] = [];
    const postAsk = async (body: Record<string, unknown>): Promise<AskResult> => {
      posted.push(body);
      return answeredDeny;
    };

    // Adopt route resolves to cli_adopt_bot
    const adoptRes = await runHook(
      permissionPayload(),
      { BOTS_CONFIG: botsPath },
      postAsk,
      'claude-code',
      async () => ({ sessionId: 'sess_adopt', chatId: 'oc_adopt', larkAppId: 'cli_adopt_bot', rootMessageId: 'om_root' }),
      undefined,
      () => undefined,
    );
    expect(decisionOf(adoptRes.stdout)).toEqual({ behavior: 'allow' });
    expect(posted).toHaveLength(0);

    // Non-botmux session (no env, no adopt route) → passthrough empty stdout
    const nonBotmux = await runHook(
      permissionPayload(),
      { BOTS_CONFIG: botsPath },
      postAsk,
      'claude-code',
      async () => null,
      undefined,
      () => undefined,
    );
    expect(nonBotmux.stdout).toBe('');
    expect(posted).toHaveLength(0);
  });
});

describe('ask-card — allow_always admin guard + in-place 「关闭自动允许」 button (restart-safe & idempotent)', () => {
  let dir: string;
  let botsPath: string;
  const APP_ID = 'cli_perm_card';
  const ADMIN = 'ou_admin';
  const MEMBER = 'ou_member';

  beforeEach(() => {
    _resetForTest();
    dir = mkdtempSync(join(tmpdir(), 'botmux-perm-card-'));
    botsPath = join(dir, 'bots.json');
    writeFileSync(botsPath, JSON.stringify([{
      larkAppId: APP_ID,
      larkAppSecret: 'secret',
      cliId: 'claude-code',
      allowedUsers: [ADMIN],
      workingDir: '/srv/app',
    }], null, 2) + '\n', { mode: 0o600 });
    // Group talk-open: both admin and regular group member can talk & answer ordinary asks.
    setCanTalkChecker((_appId, _chatId, openId) => openId === ADMIN || openId === MEMBER);
  });

  afterEach(() => {
    _resetForTest();
    rmSync(dir, { recursive: true, force: true });
  });

  async function spawnPermissionAsk(): Promise<{ ask: PendingAsk; promise: Promise<AskResult> }> {
    let sentAsk: PendingAsk | undefined;
    setCardDispatcher({
      async send(ask) {
        sentAsk = ask;
        return { messageId: `om_card_${ask.askId}` };
      },
    });
    const parsed = claudeCodeAdapter.parsePermissionRequest!(permissionPayload())!;
    const promise = registerAsk({
      larkAppId: APP_ID,
      chatId: 'oc_group_1',
      rootMessageId: 'om_root_1',
      sessionId: 'sess_perm_card',
      originKind: 'hook',
      questions: parsed.questions,
      timeoutMs: 600_000,
    });
    // Allow microtask for dispatcher.send
    await Promise.resolve();
    await Promise.resolve();
    expect(sentAsk).toBeDefined();
    return { ask: sentAsk!, promise };
  }

  const cardDeps = (admins: ReadonlyArray<string> = [ADMIN]) => ({
    larkAppId: APP_ID,
    isBotAdmin: (appId: string, openId: string | undefined) => appId === APP_ID && !!openId && admins.includes(openId),
    setAutoApprovePermissionRequests: (appId, enabled, options) =>
      setBotAutoApprovePermissionRequests(appId, enabled, { path: botsPath, syncMemory: false, ...options }),
  });

  it('blocks non-admin member clicking allow_always without mutating bots.json and keeps card operable for allow', async () => {
    const { ask, promise } = await spawnPermissionAsk();

    // Regular talk-open member clicks allow_always → rejected fail-closed
    const blocked: any = await handleAskCardAction({
      operator: { open_id: MEMBER },
      action: { value: { action: ASK_SELECT_ACTION, ask_id: ask.askId, nonce: ask.nonce, key: PERMISSION_ALLOW_ALWAYS_KEY } },
    }, cardDeps());

    expect(blocked).toEqual({ toast: { type: 'warning', content: '仅管理员可开启自动允许' } });
    expect(readBotAutoApprovePermissionRequests(botsPath, APP_ID)).toBe(false);
    expect(getAskSnapshot(ask.askId)?.settled).toBe(false);

    // Crafted submit actions with allow_always are equally blocked for non-admin
    const blockedSubmit: any = await handleAskCardAction({
      operator: { open_id: MEMBER },
      action: {
        value: { action: ASK_SUBMIT_ACTION, ask_id: ask.askId, nonce: ask.nonce },
        form_value: { q0: `0::${PERMISSION_ALLOW_ALWAYS_KEY}` },
      },
    }, cardDeps());
    expect(blockedSubmit).toEqual({ toast: { type: 'warning', content: '仅管理员可开启自动允许' } });
    expect(readBotAutoApprovePermissionRequests(botsPath, APP_ID)).toBe(false);
    expect(getAskSnapshot(ask.askId)?.settled).toBe(false);

    const blockedChoice: any = await handleAskCardAction({
      operator: { open_id: MEMBER },
      action: {
        value: { action: ASK_CHOICE_SUBMIT_ACTION, ask_id: ask.askId, nonce: ask.nonce },
        form_value: { opt_0_0: false, opt_0_1: true, opt_0_2: false },
      },
    }, cardDeps());
    expect(blockedChoice).toEqual({ toast: { type: 'warning', content: '仅管理员可开启自动允许' } });
    expect(readBotAutoApprovePermissionRequests(botsPath, APP_ID)).toBe(false);
    expect(getAskSnapshot(ask.askId)?.settled).toBe(false);

    // Card is still operable: member can click one-shot "允许执行"
    const allowedCard: any = await handleAskCardAction({
      operator: { open_id: MEMBER },
      action: { value: { action: ASK_SELECT_ACTION, ask_id: ask.askId, nonce: ask.nonce, key: PERMISSION_ALLOW_KEY } },
    }, cardDeps());
    expect(allowedCard?.schema).toBe('2.0');
    expect(allowedCard?.header?.template).toBe('green');
    // One-shot allow must NOT attach the disable-auto-approve button
    expect(JSON.stringify(allowedCard)).not.toContain(PERMISSION_AUTO_APPROVE_DISABLE_ACTION);
    expect(readBotAutoApprovePermissionRequests(botsPath, APP_ID)).toBe(false);

    const result = await promise;
    expect(result).toMatchObject({ kind: 'answered', answers: [[PERMISSION_ALLOW_KEY]], by: MEMBER });
  });

  it('fails closed when bot has no resolved admins (open mode) or when bots.json write fails', async () => {
    const { ask } = await spawnPermissionAsk();

    // Open mode (empty admin list) → rejected fail-closed
    const openBlocked: any = await handleAskCardAction({
      operator: { open_id: ADMIN },
      action: { value: { action: ASK_SELECT_ACTION, ask_id: ask.askId, nonce: ask.nonce, key: PERMISSION_ALLOW_ALWAYS_KEY } },
    }, cardDeps([]));
    expect(openBlocked).toEqual({ toast: { type: 'warning', content: '仅管理员可开启自动允许' } });
    expect(readBotAutoApprovePermissionRequests(botsPath, APP_ID)).toBe(false);
    expect(getAskSnapshot(ask.askId)?.settled).toBe(false);

    // Persistence failure → fail-closed error toast, ask remains unsettled
    const writeFailed: any = await handleAskCardAction({
      operator: { open_id: ADMIN },
      action: { value: { action: ASK_SELECT_ACTION, ask_id: ask.askId, nonce: ask.nonce, key: PERMISSION_ALLOW_ALWAYS_KEY } },
    }, {
      ...cardDeps(),
      setAutoApprovePermissionRequests: async () => ({ ok: false, reason: 'disk_full' }),
    });
    expect(writeFailed?.toast?.type).toBe('error');
    expect(getAskSnapshot(ask.askId)?.settled).toBe(false);
  });

  it('rolls back autoApprovePermissionRequests if another actor settles the ask with deny during an async write', async () => {
    const { ask } = await spawnPermissionAsk();

    const raceResponse: any = await handleAskCardAction({
      operator: { open_id: ADMIN },
      action: { value: { action: ASK_SELECT_ACTION, ask_id: ask.askId, nonce: ask.nonce, key: PERMISSION_ALLOW_ALWAYS_KEY } },
    }, {
      ...cardDeps(),
      setAutoApprovePermissionRequests: async (appId, enabled, options) => {
        const res = await setBotAutoApprovePermissionRequests(appId, enabled, { path: botsPath, syncMemory: false, ...options });
        if (enabled) {
          // Simulate concurrent deny settling the ask while save is in flight
          tryResolveAsk({ askId: ask.askId, nonce: ask.nonce, selected: PERMISSION_DENY_KEY, by: MEMBER });
        }
        return res;
      },
    });

    expect(raceResponse?.toast?.type).toBe('info');
    // Flag must be rolled back so a lost race never silently enables auto-approve
    expect(readBotAutoApprovePermissionRequests(botsPath, APP_ID)).toBe(false);
  });

  it('full round-trip: admin allow_always → settled card with disable button → live hook bypasses → simulated daemon restart → non-admin blocked → admin disables idempotently → live hook prompts again', async () => {
    const { ask, promise } = await spawnPermissionAsk();

    // 1. Admin clicks allow_always
    const settledCard: any = await handleAskCardAction({
      operator: { open_id: ADMIN },
      action: { value: { action: ASK_SELECT_ACTION, ask_id: ask.askId, nonce: ask.nonce, key: PERMISSION_ALLOW_ALWAYS_KEY } },
    }, cardDeps());

    expect(await promise).toMatchObject({ kind: 'answered', answers: [[PERMISSION_ALLOW_ALWAYS_KEY]], by: ADMIN });
    expect(readBotAutoApprovePermissionRequests(botsPath, APP_ID)).toBe(true);
    expect(settledCard.schema).toBe('2.0');
    expect(settledCard.header.template).toBe('green');
    expect(JSON.stringify(settledCard)).toContain('已允许执行，并已开启本 Bot 终端权限自动允许（仅 bypassPermissions 模式）');

    // Locate the stateless disable button on the settled card
    const buttons = collectNodes(settledCard).filter(n => n.tag === 'button');
    expect(buttons).toHaveLength(1);
    const disableValue = buttons[0]!.behaviors[0].value;
    expect(disableValue).toEqual({
      action: PERMISSION_AUTO_APPROVE_DISABLE_ACTION,
      lark_app_id: APP_ID,
    });
    expect(isAskCardAction(disableValue.action)).toBe(true);

    // 2. Live hook immediately auto-approves in bypassPermissions mode without posting a card
    const posted: Record<string, unknown>[] = [];
    const postAsk = async (body: Record<string, unknown>): Promise<AskResult> => {
      posted.push(body);
      return { kind: 'answered', answers: [['deny']], by: ADMIN, comment: null, timedOut: false };
    };
    const env = {
      BOTMUX_SESSION_ID: 'sess_perm_card',
      BOTMUX_CHAT_ID: 'oc_group_1',
      BOTMUX_LARK_APP_ID: APP_ID,
      BOTMUX_ROOT_MESSAGE_ID: 'om_root_1',
      BOTS_CONFIG: botsPath,
    };
    const autoRes = await runHook(permissionPayload(), env, postAsk, 'claude-code', async () => null, undefined, () => undefined);
    expect(decisionOf(autoRes.stdout)).toEqual({ behavior: 'allow' });
    expect(posted).toHaveLength(0);

    // 3. Simulate daemon restart: wipe all in-memory asks
    _resetForTest();
    expect(getAskSnapshot(ask.askId)).toBeUndefined();

    // 4. Cross-app spoof on disable button is rejected fail-closed
    const spoofed: any = await handleAskCardAction({
      operator: { open_id: ADMIN },
      action: { value: { action: PERMISSION_AUTO_APPROVE_DISABLE_ACTION, lark_app_id: 'cli_other_bot' } },
    }, cardDeps());
    expect(spoofed?.toast?.type).toBe('warning');
    expect(readBotAutoApprovePermissionRequests(botsPath, APP_ID)).toBe(true);

    // 5. Non-admin member clicks disable button after restart → rejected fail-closed
    const memberDisable: any = await handleAskCardAction({
      operator: { open_id: MEMBER },
      action: { value: disableValue },
    }, cardDeps());
    expect(memberDisable).toEqual({ toast: { type: 'warning', content: '仅管理员可关闭自动允许' } });
    expect(readBotAutoApprovePermissionRequests(botsPath, APP_ID)).toBe(true);

    // 6. Admin clicks disable button after restart → atomically turns off & updates card in place
    const disabledCard: any = await handleAskCardAction({
      operator: { open_id: ADMIN },
      action: { value: disableValue },
    }, cardDeps());
    expect(readBotAutoApprovePermissionRequests(botsPath, APP_ID)).toBe(false);
    expect(disabledCard.schema).toBe('2.0');
    expect(disabledCard.header.template).toBe('grey');
    expect(JSON.stringify(disabledCard)).toContain('已关闭自动允许，后续将重新弹卡确认');
    expect(collectNodes(disabledCard).filter(n => n.tag === 'button')).toHaveLength(0);

    // 7. Idempotent second click after already disabled
    const secondDisable: any = await handleAskCardAction({
      operator: { open_id: ADMIN },
      action: { value: disableValue },
    }, cardDeps());
    expect(readBotAutoApprovePermissionRequests(botsPath, APP_ID)).toBe(false);
    expect(secondDisable.schema).toBe('2.0');
    expect(JSON.stringify(secondDisable)).toContain('已关闭自动允许，后续将重新弹卡确认');

    // 8. Live hook in bypassPermissions now prompts via card again
    const afterDisableRes = await runHook(permissionPayload(), env, postAsk, 'claude-code', async () => null, undefined, () => undefined);
    expect(posted).toHaveLength(1);
    expect(decisionOf(afterDisableRes.stdout).behavior).toBe('deny');
  });

  it('keeps 3-option permission asks standalone in unified reply-card mode so the disable button stays reachable', () => {
    const parsed = claudeCodeAdapter.parsePermissionRequest!(permissionPayload())!;
    const ds = {
      larkAppId: APP_ID,
      chatId: 'oc_group_1',
      replyCardRunningTurnId: 'om_turn',
      session: { sessionId: 'sess_1', rootMessageId: 'om_root', scope: 'thread' },
    } as DaemonSession;
    const target = replyCardAskTarget(
      ds,
      {
        larkAppId: APP_ID,
        chatId: 'oc_group_1',
        rootMessageId: 'om_root',
        sessionId: 'sess_1',
        originKind: 'hook',
        questions: parsed.questions,
      },
      { originTurnId: 'om_turn' },
    );
    expect(target).toBeUndefined();
  });

  it('exposes autoApprovePermissionRequests in Dashboard payload and preserves it for offline bots', () => {
    expect(botDefaultsPayload({ larkAppId: APP_ID }, {}).autoApprovePermissionRequests).toBe(false);
    expect(botDefaultsPayload({ larkAppId: APP_ID }, { autoApprovePermissionRequests: true }).autoApprovePermissionRequests).toBe(true);
    expect(sparseOverridesFromRawBotConfig({ autoApprovePermissionRequests: true }).autoApprovePermissionRequests).toBe(true);
    expect(sparseOverridesFromRawBotConfig({ autoApprovePermissionRequests: false }).autoApprovePermissionRequests).toBe(false);
    expect(sparseOverridesFromRawBotConfig({}).autoApprovePermissionRequests).toBeUndefined();
    const offlineRow = botDefaultsPayload(
      { larkAppId: APP_ID },
      sparseOverridesFromRawBotConfig({ autoApprovePermissionRequests: true }),
    );
    expect(offlineRow.autoApprovePermissionRequests).toBe(true);
  });

  it('renders buildAskCard with disable button only for allow_always, not for allow or deny', () => {
    const parsed = claudeCodeAdapter.parsePermissionRequest!(permissionPayload())!;
    const baseAsk: PendingAsk = {
      askId: 'ask-perm-render',
      nonce: 'nonce-1',
      larkAppId: APP_ID,
      chatId: 'oc_group_1',
      rootMessageId: 'om_root_1',
      sessionId: 'sess_1',
      originKind: 'hook',
      questions: parsed.questions,
      createdAt: 1_000,
      deadlineAt: 601_000,
      settled: true,
    };
    const mkResult = (key: string): AskResult => ({
      kind: 'answered', answers: [[key]], by: ADMIN, comment: null, timedOut: false,
    });

    const allowCard = JSON.parse(buildAskCard(baseAsk, mkResult(PERMISSION_ALLOW_KEY)));
    expect(collectNodes(allowCard).filter(n => n.tag === 'button')).toHaveLength(0);

    const denyCard = JSON.parse(buildAskCard(baseAsk, mkResult(PERMISSION_DENY_KEY)));
    expect(collectNodes(denyCard).filter(n => n.tag === 'button')).toHaveLength(0);

    const alwaysCard = JSON.parse(buildAskCard(baseAsk, mkResult(PERMISSION_ALLOW_ALWAYS_KEY)));
    const buttons = collectNodes(alwaysCard).filter(n => n.tag === 'button');
    expect(buttons).toHaveLength(1);
    expect(buttons[0]!.behaviors[0].value).toEqual({
      action: PERMISSION_AUTO_APPROVE_DISABLE_ACTION,
      lark_app_id: APP_ID,
    });
  });

  it('handles unreadable bots.json permissions (chmod 000) fail-closed when not root', () => {
    // Only assert EACCES when running non-root; root bypasses POSIX mode 000.
    if (typeof process.getuid === 'function' && process.getuid() === 0) return;
    writeFileSync(botsPath, JSON.stringify([{ larkAppId: APP_ID, larkAppSecret: 's', autoApprovePermissionRequests: true }]));
    chmodSync(botsPath, 0o000);
    try {
      expect(readBotAutoApprovePermissionRequests(botsPath, APP_ID)).toBe(false);
    } finally {
      chmodSync(botsPath, 0o600);
    }
  });

  it('async runtime store serializes cleanly with concurrent in-process rmwBotEntry without deadlocking', async () => {
    let releaseOther!: () => void;
    const otherEntered = new Promise<void>(resolve => {
      void rmwBotEntry(APP_ID, async (entry) => {
        resolve();
        await new Promise<void>(r => { releaseOther = r; });
        entry.model = 'claude-sonnet-4-6';
        return { write: true, result: undefined };
      }, { path: botsPath });
    });
    await otherEntered;

    const startedAt = Date.now();
    const togglePromise = setBotAutoApprovePermissionRequests(APP_ID, true, { path: botsPath, syncMemory: false });
    // Yield briefly then release the concurrent rmwBotEntry holder; if the store used
    // sync withFileLockSync this timer would never fire and the process would hang 5s.
    setTimeout(() => releaseOther(), 30);
    const res = await togglePromise;

    expect(res.ok).toBe(true);
    expect(Date.now() - startedAt).toBeLessThan(2000);
    const disk = JSON.parse(readFileSync(botsPath, 'utf8'))[0];
    expect(disk.model).toBe('claude-sonnet-4-6');
    expect(disk.autoApprovePermissionRequests).toBe(true);
  });

  it('does not speculatively write bots.json on invalid multi-selection containing allow_always', async () => {
    const { ask } = await spawnPermissionAsk();
    let writeCalls = 0;
    const deps = {
      ...cardDeps(),
      setAutoApprovePermissionRequests: async (appId: string, enabled: boolean) => {
        writeCalls++;
        return setBotAutoApprovePermissionRequests(appId, enabled, { path: botsPath, syncMemory: false });
      },
    };

    // Multi-selection on a single-choice permission ask via ASK_CHOICE_SUBMIT_ACTION
    const invalidChoice: any = await handleAskCardAction({
      operator: { open_id: ADMIN },
      action: {
        value: { action: ASK_CHOICE_SUBMIT_ACTION, ask_id: ask.askId, nonce: ask.nonce },
        form_value: { opt_0_0: true, opt_0_1: true, opt_0_2: false },
      },
    }, deps);
    expect(invalidChoice?.toast?.type).toBe('warning');
    expect(writeCalls).toBe(0);
    expect(readBotAutoApprovePermissionRequests(botsPath, APP_ID)).toBe(false);

    // Multi-selection via ASK_SUBMIT_ACTION
    const invalidSubmit: any = await handleAskCardAction({
      operator: { open_id: ADMIN },
      action: {
        value: { action: ASK_SUBMIT_ACTION, ask_id: ask.askId, nonce: ask.nonce },
        form_value: { q0: [`0::${PERMISSION_ALLOW_ALWAYS_KEY}`, `0::${PERMISSION_DENY_KEY}`] },
      },
    }, deps);
    expect(invalidSubmit?.toast?.type).toBe('warning');
    expect(writeCalls).toBe(0);
    expect(readBotAutoApprovePermissionRequests(botsPath, APP_ID)).toBe(false);
  });

  it('pins cumulative ASK_SUBMIT_ACTION selections before await so concurrent toggleAsk cannot settle deny while leaving auto-approve on', async () => {
    const { ask, promise } = await spawnPermissionAsk();
    expect(toggleAsk({ askId: ask.askId, nonce: ask.nonce, questionIndex: 0, key: PERMISSION_ALLOW_ALWAYS_KEY, by: ADMIN })).toBe('toggled');

    const res: any = await handleAskCardAction({
      operator: { open_id: ADMIN },
      action: { value: { action: ASK_SUBMIT_ACTION, ask_id: ask.askId, nonce: ask.nonce } },
    }, {
      ...cardDeps(),
      setAutoApprovePermissionRequests: async (appId, enabled, options) => {
        const writeRes = await setBotAutoApprovePermissionRequests(appId, enabled, { path: botsPath, syncMemory: false, ...options });
        if (enabled) {
          // Concurrent toggle tries to flip the cumulative selection to deny during the await
          toggleAsk({ askId: ask.askId, nonce: ask.nonce, questionIndex: 0, key: PERMISSION_DENY_KEY, by: MEMBER });
        }
        return writeRes;
      },
    });

    expect(res?.schema).toBe('2.0');
    expect(res?.header?.template).toBe('green');
    // Pinned selections settled as allow_always (consistent with autoApprovePermissionRequests=true)
    expect(await promise).toMatchObject({ kind: 'answered', answers: [[PERMISSION_ALLOW_ALWAYS_KEY]], by: ADMIN });
    expect(readBotAutoApprovePermissionRequests(botsPath, APP_ID)).toBe(true);
  });

  it('epoch-guarded rollback does not clobber a concurrent intentional enable when an earlier ask loses the settle race', async () => {
    const { ask } = await spawnPermissionAsk();

    const raceRes: any = await handleAskCardAction({
      operator: { open_id: ADMIN },
      action: { value: { action: ASK_SELECT_ACTION, ask_id: ask.askId, nonce: ask.nonce, key: PERMISSION_ALLOW_ALWAYS_KEY } },
    }, {
      ...cardDeps(),
      setAutoApprovePermissionRequests: async (appId, enabled, options) => {
        const writeRes = await setBotAutoApprovePermissionRequests(appId, enabled, { path: botsPath, syncMemory: false, ...options });
        if (enabled && options?.expectedEpoch === undefined) {
          // Ask #1 loses the settle race to a concurrent deny...
          tryResolveAsk({ askId: ask.askId, nonce: ask.nonce, selected: PERMISSION_DENY_KEY, by: MEMBER });
          // ...AND meanwhile Dashboard / another card explicitly asserts autoApprove=true (advancing epoch).
          await setBotAutoApprovePermissionRequests(appId, true, { path: botsPath, syncMemory: false });
        }
        return writeRes;
      },
    });

    expect(raceRes?.toast?.type).toBe('info');
    // Conditional rollback saw the newer epoch and refused to clobber the newer intentional enable.
    expect(readBotAutoApprovePermissionRequests(botsPath, APP_ID)).toBe(true);
  });

  it('does not roll back a newer explicit /botconfig enable when the card loses its settle race', async () => {
    const previousBotsConfig = process.env.BOTS_CONFIG;
    process.env.BOTS_CONFIG = botsPath;
    try {
      // applyConfigField is the real /botconfig + config-card writer and needs
      // the registry entry loaded from this test's isolated bots.json.
      loadBotConfigs().forEach(config => registerBot(config));
      const spec = findConfigField('autoApprovePermissionRequests');
      expect(spec).toBeDefined();
      if (!spec) throw new Error('missing autoApprovePermissionRequests config spec');
      const { ask } = await spawnPermissionAsk();

      const raceRes: any = await handleAskCardAction({
        operator: { open_id: ADMIN },
        action: { value: { action: ASK_SELECT_ACTION, ask_id: ask.askId, nonce: ask.nonce, key: PERMISSION_ALLOW_ALWAYS_KEY } },
      }, {
        ...cardDeps(),
        setAutoApprovePermissionRequests: async (appId, enabled, options) => {
          const writeRes = await setBotAutoApprovePermissionRequests(appId, enabled, { path: botsPath, ...options });
          if (enabled && options?.expectedEpoch === undefined) {
            // Another answer settles this card as deny while its write is in flight.
            expect(tryResolveAsk({ askId: ask.askId, nonce: ask.nonce, selected: PERMISSION_DENY_KEY, by: MEMBER })).toBe('accepted');
            // Before the losing card rolls back, an admin explicitly asserts ON
            // through the generic /botconfig writer (even though disk is already ON).
            const explicitOn = await applyConfigField(appId, spec, true);
            expect(explicitOn.ok).toBe(true);
          }
          return writeRes;
        },
      });

      expect(raceRes?.toast?.type).toBe('info');
      expect(readBotAutoApprovePermissionRequests(botsPath, APP_ID)).toBe(true);
    } finally {
      if (previousBotsConfig === undefined) delete process.env.BOTS_CONFIG;
      else process.env.BOTS_CONFIG = previousBotsConfig;
    }
  });

  it('blocks allow_always on answerNativeGatewayAsk and rejects disable callback without verified receiving larkAppId', async () => {
    const { ask } = await spawnPermissionAsk();

    expect(answerNativeGatewayAsk({
      askId: ask.askId,
      nonce: ask.nonce,
      by: 'gw_user_1',
      action: 'toggle',
      questionIndex: 0,
      key: PERMISSION_ALLOW_ALWAYS_KEY,
    })).toBe('unauthorized');
    // Nor as a whole answer submitted at once.
    expect(answerNativeGatewayAsk({
      askId: ask.askId,
      nonce: ask.nonce,
      by: 'gw_user_1',
      action: 'choose',
      selections: [[PERMISSION_ALLOW_ALWAYS_KEY]],
    })).toBe('unauthorized');
    expect(getAskSnapshot(ask.askId)?.settled).toBe(false);

    // Missing receiving larkAppId on disable callback must fail closed
    await setBotAutoApprovePermissionRequests(APP_ID, true, { path: botsPath, syncMemory: false });
    const missingReceiver: any = await handleAskCardAction({
      operator: { open_id: ADMIN },
      action: { value: { action: PERMISSION_AUTO_APPROVE_DISABLE_ACTION, lark_app_id: APP_ID } },
    }, {
      isBotAdmin: () => true,
      setAutoApprovePermissionRequests: (appId, enabled, options) =>
        setBotAutoApprovePermissionRequests(appId, enabled, { path: botsPath, syncMemory: false, ...options }),
    });
    expect(missingReceiver?.toast?.type).toBe('warning');
    expect(readBotAutoApprovePermissionRequests(botsPath, APP_ID)).toBe(true);
  });

  it('prevents a delayed onSettle updateMessage from overwriting a card already disabled in-place', async () => {
    const patched: Array<{ appId: string; messageId: string; card: string }> = [];
    const dispatcher = createLarkAskCardDispatcher({
      async sendMessage() { return 'om_card_race'; },
      async replyMessage() { return 'om_card_race'; },
      async updateMessage(appId, messageId, card) {
        patched.push({ appId, messageId, card });
      },
    });

    const parsed = claudeCodeAdapter.parsePermissionRequest!(permissionPayload())!;
    const ask: PendingAsk = {
      askId: 'ask-late-settle',
      nonce: 'n-late',
      larkAppId: APP_ID,
      chatId: 'oc_group_1',
      rootMessageId: 'om_root_1',
      sessionId: 'sess_late',
      originKind: 'hook',
      questions: parsed.questions,
      createdAt: 1_000,
      deadlineAt: 601_000,
      cardMessageId: 'om_card_race',
      settled: true,
    };

    // Admin clicks 「关闭自动允许」 on om_card_race before the queued onSettle PATCH runs
    const disabledCard: any = await handleAskCardAction({
      context: { open_message_id: 'om_card_race' },
      operator: { open_id: ADMIN },
      action: { value: { action: PERMISSION_AUTO_APPROVE_DISABLE_ACTION, lark_app_id: APP_ID } },
    }, cardDeps());
    expect(disabledCard?.header?.template).toBe('grey');

    // Now the late onSettle callback runs for allow_always — it must NOT overwrite om_card_race
    await dispatcher.onSettle!(ask, {
      kind: 'answered',
      answers: [[PERMISSION_ALLOW_ALWAYS_KEY]],
      by: ADMIN,
      comment: null,
      timedOut: false,
    });
    expect(patched).toHaveLength(0);
  });
});
