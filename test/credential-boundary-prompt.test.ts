/**
 * The credential-boundary prompt block.
 *
 * This release ships trigger-user auth WITHOUT kernel-level isolation, so this
 * block is the only thing standing between an agent and another person's token
 * file. That makes two properties worth pinning:
 *
 *   1. It reaches BOTH prompt paths. Claude-family adapters build their own
 *      system prompt; codex/opencode get an inline one. A block present in only
 *      one is a silent hole in whichever CLI the operator happens to run.
 *   2. It holds the two rules and nothing else. Authorization is botmux's job:
 *      a refused command's own output says what happened and botmux sends any
 *      link to the person privately, so the prompt teaches no flow to follow,
 *      relay or route around.
 *
 * Run:  npx vitest run --project unit test/credential-boundary-prompt.test.ts
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  buildCredentialBoundaryBlock,
  buildBotmuxSystemPromptText,
  buildManagedLarkToolPromptBlocks,
} from '../src/adapters/cli/shared-hints.js';
import { buildNewTopicPrompt, buildFollowUpCliInput, turnSpeakersForPrompt } from '../src/core/session-manager.js';
import { createCliAdapterSync } from '../src/adapters/cli/registry.js';
import { parseTriggerUserAuthConfig } from '../src/services/trigger-user-auth.js';
import { larkToolPrompt } from '../src/core/lark-tool-binding.js';
import { t } from '../src/i18n/index.js';
import * as workerPool from '../src/core/worker-pool.js';
import { escapeXmlTagLikeTokens } from '../src/utils/xml.js';
import { writeRoleFile, deleteRoleFile } from '../src/core/role-resolver.js';

const policy = parseTriggerUserAuthConfig({ enabled: true })!;

/** The Feishu authorization lines a lark-cli session without the managed
 *  binding needs: it gets no <botmux_lark_tool> to say the same. */
const larkFlowLines = (locale: 'zh' | 'en') => ['on_auth_failure', 'on_auth_link', 'on_missing_scope']
  .map(key => `  ${escapeXmlTagLikeTokens(t(`ai.credentials.${key}`, undefined, locale))}`);

/** Stub only getBot: the credential block is gated on this bot's config, and
 *  everything else session-manager imports from the registry must stay real. */
const stubbedBots = new Map<string, unknown>();
const stubbedSessions = new Map<string, unknown>();
vi.mock('../src/bot-registry.js', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getBot: (id: string) => {
    if (stubbedBots.has(id)) return stubbedBots.get(id);
    throw new Error(`unknown bot ${id}`);
  },
}));
vi.mock('../src/services/session-store.js', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getSession: (id: string) => stubbedSessions.get(id),
}));

afterEach(() => stubbedSessions.clear());

describe('the speaker list of a multi-speaker turn follows the bot-level switch', () => {
  const ds: any = { reportedIdentityModel: { model: 'proven' }, managedTurnOrigin: { speakers: [{ openId: 'ou_a', turnId: 'm1' }] } };
  const speakersWith = (config: object) => {
    stubbedBots.set('cli_speakers', { config: { larkAppId: 'cli_speakers', triggerUserAuth: parseTriggerUserAuthConfig(config) } });
    vi.spyOn(workerPool, 'findActiveBySessionId').mockReturnValue(ds);
    vi.spyOn(workerPool, 'identityStorageModelForDaemonSession').mockReturnValue('proven');
    return turnSpeakersForPrompt('cli_speakers', 'sess', { openId: 'ou_b', type: 'user', name: 'B' } as any);
  };
  afterEach(() => { stubbedBots.clear(); vi.restoreAllMocks(); });
  it('lists the speakers when the switch is on and nothing when it is off', () => {
    expect(speakersWith({ enabled: true, capabilities: ['bytecloud'], allowSpeakerSwitch: true })?.map(s => s.openId)).toEqual(['ou_a', 'ou_b']);
    expect(speakersWith({ enabled: true, capabilities: ['bytecloud'] })).toBeUndefined();
  });
  it.each([true, 'others'] as const)('lists nobody in %s serial mode, where no new multi-person turn forms', (mode) => {
    const policy = { enabled: true, capabilities: ['bytecloud'], allowSpeakerSwitch: true };
    stubbedBots.set('cli_speakers', { config: { larkAppId: 'cli_speakers', triggerUserAuth: parseTriggerUserAuthConfig(policy), groupSerialInput: { oc_g: mode } } });
    vi.spyOn(workerPool, 'findActiveBySessionId').mockReturnValue({ ...ds, larkAppId: 'cli_speakers', chatId: 'oc_g', chatType: 'group' });
    vi.spyOn(workerPool, 'identityStorageModelForDaemonSession').mockReturnValue('proven');
    expect(turnSpeakersForPrompt('cli_speakers', 'sess', { openId: 'ou_b', type: 'user' } as any)).toBeUndefined();
  });
});

describe('buildCredentialBoundaryBlock', () => {
  it('lists the speakers of a multi-speaker turn with the BOTMUX_AS rule, and nothing for a single speaker', () => {
    const tools = { ...policy, tools: ['bytedcli' as const] };
    const several = buildCredentialBoundaryBlock(tools, 'en', false, [{ openId: 'ou_a', name: 'Alice' }, { openId: 'ou_b' }]);
    expect(several).toContain('Alice (ou_a), ou_b');
    expect(several).toContain('BOTMUX_AS=');
    expect(several).toContain('botmux auth wait');
    expect(buildCredentialBoundaryBlock(tools, 'en', false, [{ openId: 'ou_a' }])).not.toContain('BOTMUX_AS');
  });
  it.each(['zh', 'en'] as const)('holds only the two safety rules, whatever the tools, in %s', (locale) => {
    const block = buildCredentialBoundaryBlock({ ...policy, tools: ['lark-cli', 'bytedcli'], gitHost: 'code.example.com' }, locale);
    expect(block.split('\n')).toEqual([
      '<botmux_credentials>',
      `  ${t('ai.credentials.never_read_others', undefined, locale)}`,
      `  ${t('ai.credentials.never_forward', undefined, locale)}`,
      '</botmux_credentials>',
    ]);
    for (const tools of [['lark-cli'], ['bytedcli']] as const) {
      expect(buildCredentialBoundaryBlock({ ...policy, tools: [...tools] }, locale)).toBe(block);
    }
  });

  it.each(['zh', 'en'] as const)('teaches no authorization flow in %s', (locale) => {
    const block = buildCredentialBoundaryBlock({ ...policy, tools: ['lark-cli', 'bytedcli'], gitHost: 'code.example.com' }, locale);
    for (const phrase of ['/login', 'botmux send', 'botmux auth', 'missing_scope', 'stderr', 'code.example.com']) {
      expect(block, phrase).not.toContain(phrase);
    }
  });

  it('omits the block for disabled or empty policies', () => {
    expect(buildCredentialBoundaryBlock(undefined, 'en')).toBe('');
    expect(buildCredentialBoundaryBlock({ ...policy, enabled: false }, 'en')).toBe('');
    expect(buildCredentialBoundaryBlock({ ...policy, tools: [] }, 'en')).toBe('');
  });

  it('names the exact files an agent must not read', () => {
    const zh = buildCredentialBoundaryBlock(policy, 'zh');
    // A vague "don't touch credentials" is unactionable; the path is what makes
    // the rule checkable by the agent itself.
    expect(zh).toContain('user-token-');
    expect(zh).toContain('~/.botmux/data/');
  });

  it('names every per-person login store, the shared Meego one included', () => {
    for (const locale of ['zh', 'en'] as const) {
      const block = buildCredentialBoundaryBlock(policy, locale);
      expect(block).toContain('bytedcli-home/');
      expect(block).toContain('meego-home/');
    }
  });

  it('covers forwarding, not just reading', () => {
    // Reading is one leak path; pasting a token the agent legitimately holds
    // into a message or a commit is another, and far easier to do by accident.
    const en = buildCredentialBoundaryBlock(policy, 'en');
    expect(en.toLowerCase()).toContain('commit');
    expect(en.toLowerCase()).toContain('log');
  });

  it('is wrapped in one tagged block so it reads as policy, not prose', () => {
    const zh = buildCredentialBoundaryBlock(policy, 'zh');
    expect(zh.startsWith('<botmux_credentials>')).toBe(true);
    expect(zh.trimEnd().endsWith('</botmux_credentials>')).toBe(true);
  });

  it('renders in both locales', () => {
    for (const locale of ['zh', 'en'] as const) {
      expect(buildCredentialBoundaryBlock(policy, locale)).toContain('user-token-');
    }
  });
});

describe('Feishu authorization flow without the managed lark-cli binding', () => {
  // lark-cli's own hints answer a missing scope with `lark-cli auth login
  // --scope`, which prints a device link to the agent. Only these lines (or
  // <botmux_lark_tool> in a bound session) send it to `botmux auth request`.
  it.each(['zh', 'en'] as const)('an unbound lark-cli session gets it inside the credential block (%s)', locale => {
    const text = buildManagedLarkToolPromptBlocks({ ...policy, tools: ['lark-cli', 'bytedcli'] }, undefined, locale);
    expect(text).not.toContain('<botmux_lark_tool>');
    const block = text.slice(text.indexOf('<botmux_credentials>'), text.indexOf('</botmux_credentials>'));
    for (const line of larkFlowLines(locale)) expect(block).toContain(line);
    expect(block).toContain('botmux auth request --scope');
  });

  it.each(['zh', 'en'] as const)('a bound session leaves it to <botmux_lark_tool> (%s)', locale => {
    const text = buildManagedLarkToolPromptBlocks({ ...policy, tools: ['lark-cli', 'bytedcli'] }, 'cli_bound', locale);
    expect(text).toContain('<botmux_lark_tool>');
    expect(text).toContain(buildCredentialBoundaryBlock(policy, locale));
    for (const line of larkFlowLines(locale)) expect(text).not.toContain(line);
  });

  it.each(['zh', 'en'] as const)('a session without lark-cli gets no Feishu flow (%s)', locale => {
    const text = buildManagedLarkToolPromptBlocks({ ...policy, tools: ['bytedcli'] }, undefined, locale);
    expect(text).toBe(buildCredentialBoundaryBlock(policy, locale));
  });
});

describe('buildBotmuxSystemPromptText — claude-family path', () => {
  it.each(['claude-code', 'genius', 'grok'] as const)('%s carries the credential block into its system prompt', (cli) => {
    const args = createCliAdapterSync(cli).buildArgs({
      sessionId: 'sess-cred', resume: false, locale: 'en',
      triggerUserAuth: { ...policy, tools: ['bytedcli'], gitHost: 'code.example.com' },
    });
    const text = args.find(arg => arg.includes('<botmux_credentials>'))!;
    expect(text).toContain(buildCredentialBoundaryBlock(policy, 'en'));
  });

  it('adds the block when trigger-user auth is on', () => {
    const text = buildBotmuxSystemPromptText({ locale: 'zh', triggerUserAuth: { ...policy, tools: ['lark-cli'] } });
    expect(text).toContain('<botmux_credentials>');
    expect(text).toContain('user-token-');
    expect(text).not.toContain('/login bytedcli');
    for (const line of larkFlowLines('zh')) expect(text).toContain(line);
  });

  // A bot that never enabled the feature must not pay for prompt text about a
  // boundary it does not have.
  it('adds nothing when the feature is off', () => {
    const off = buildBotmuxSystemPromptText({ locale: 'zh' });
    expect(off).not.toContain('<botmux_credentials>');
    expect(off).not.toContain('user-token-');
  });

  it('keeps the block for a no-transport session', () => {
    // No Feishu channel does not mean no credentials: the CLI still runs as a
    // person and the token store still holds everyone else's files.
    const text = buildBotmuxSystemPromptText({
      locale: 'zh', triggerUserAuth: policy, noTransport: true,
    });
    expect(text).toContain('<botmux_credentials>');
  });

  it('emits the block exactly once', () => {
    const text = buildBotmuxSystemPromptText({
      locale: 'zh', botName: 'b', botOpenId: 'ou_x', triggerUserAuth: policy,
    });
    expect(text.match(/<botmux_credentials>/g)).toHaveLength(1);
  });

  it.each(['claude-code', 'genius', 'grok', 'pi', 'oh-my-pi'] as const)(
    '%s describes a managed lark-cli as bot-default without changing bytedcli identity',
    (cli) => {
      const env: Record<string, string> = {};
      const args = createCliAdapterSync(cli).buildArgs({
        sessionId: 'sess-bound', resume: false, locale: 'zh', larkAppId: 'cli_current',
        triggerUserAuth: { ...policy, tools: ['lark-cli', 'bytedcli'] },
        larkToolAppId: 'cli_current',
        env,
      });
      const text = cli === 'pi' || cli === 'oh-my-pi'
        ? env.BOTMUX_APPEND_SYSTEM_PROMPT
        : args.find(arg => arg.includes('<botmux_lark_tool>'));
      expect(text).toContain('lark-cli 固定使用当前机器人的应用 cli_current');
      expect(text).toContain('默认以 bot 身份调用');
      expect(text).toContain('--as user');
      expect(text).toContain('<botmux_credentials>');
    },
  );

  it('keeps managed lark-cli guidance when trigger-user auth is off', () => {
    const text = buildBotmuxSystemPromptText({
      locale: 'zh', larkToolAppId: 'cli_current',
    });
    expect(text).toContain('<botmux_lark_tool>');
    expect(text).toContain('默认以 bot 身份调用');
    expect(text).not.toContain('<botmux_credentials>');
  });

  it.each(['zh', 'en'] as const)('describes headless bot-only access in system and inline prompts (%s)', locale => {
    const appId = 'cli_headless';
    stubbedBots.set(appId, { config: { larkAppId: appId, backendType: 'pty' } });
    const headlessId = 'hl_11111111-1111-4111-8111-111111111111';
    stubbedSessions.set('headless-session', { headless: { id: headlessId, source: 'cli' } });
    try {
      const system = buildBotmuxSystemPromptText({ locale, larkToolAppId: appId, noTransport: true });
      const inline = buildNewTopicPrompt(
        'read the linked doc', 'headless-session', 'codex', undefined, undefined, undefined,
        undefined, undefined, undefined, locale, undefined,
        { larkAppId: appId, chatId: `headless_${headlessId}`, larkToolResume: false },
      );
      const firstRun = buildFollowUpCliInput('read the linked doc', 'headless-session', {
        larkAppId: appId, chatId: `headless_${headlessId}`, cliId: 'codex', locale,
      }).content;
      const expectedPolicy = larkToolPrompt(appId, locale, true);
      const interactivePolicy = larkToolPrompt(appId, locale, false);
      expect(expectedPolicy).not.toBe(interactivePolicy);
      for (const prompt of [system, inline, firstRun]) {
        expect(prompt).toContain(`<botmux_lark_tool>\n  ${expectedPolicy}\n</botmux_lark_tool>`);
        expect(prompt).not.toContain(interactivePolicy);
      }
    } finally { stubbedBots.delete(appId); }
  });

  it.each(['codex-app', 'dsh', 'mir'] as const)(
    '%s does not duplicate the managed lark app on argv',
    (cli) => {
      const args = createCliAdapterSync(cli).buildArgs({
        sessionId: 'sess-bound', resume: false, locale: 'zh', larkToolAppId: 'cli_current',
      });
      expect(args).not.toContain('--lark-tool-app-id');
    },
  );

  it('includes managed local guidance for Codex but excludes cloud Mira', () => {
    const appId = 'cli_mira_control';
    stubbedBots.set(appId, {
      config: {
        larkAppId: appId,
        larkToolBinding: true,
        triggerUserAuth: { enabled: true, tools: ['lark-cli'] },
      },
    });
    try {
      const opening = (cliId: 'codex' | 'mira') => buildNewTopicPrompt(
        'read the linked doc', `sess-${cliId}`, cliId, undefined, undefined, undefined,
        undefined, undefined, { name: 'Bot', openId: 'ou_bot' }, 'zh', undefined,
        { larkAppId: appId, chatId: 'oc_chat', larkToolResume: false },
      );
      expect(opening('codex')).toContain('<botmux_lark_tool>');
      expect(opening('mira')).not.toContain('<botmux_lark_tool>');
    } finally {
      stubbedBots.delete(appId);
    }
  });
});

/**
 * The INLINE prompt path — the half this file's header always claimed but never
 * covered.
 *
 * The claude-family assertions above go through buildBotmuxSystemPromptText.
 * codex/opencode/… never call it: they get the block inline, from
 * buildNewTopicPrompt. Until this suite existed, deleting the inline push left
 * every test green — and the inline CLIs then ran with no credential constraint
 * at all, which in a release with no kernel-level isolation is the whole
 * protection gone.
 *
 * Also pinned here: the block must survive HOOK mode. #998 splits opening blocks
 * into a hook envelope and PTY text by key; `credentials` is deliberately NOT in
 * ENVELOPE_KEYS, so it stays in the PTY text both ways. An agent that cannot
 * read the envelope must still see the boundary.
 */
describe('buildNewTopicPrompt — inline prompt path', () => {
  const inlineCli = 'codex';
  const APP = 'cli_credboundary';

  function withTriggerUserAuth(enabled: boolean, run: () => void, tools = ['lark-cli'], larkToolBinding = true): void {
    stubbedBots.set(APP, {
      config: {
        larkAppId: APP,
        larkToolBinding,
        ...(enabled
          ? { triggerUserAuth: { enabled: true, tools } }
          : {}),
      },
    });
    try { run(); } finally { stubbedBots.delete(APP); }
  }

  const opening = (larkAppId?: string) => buildNewTopicPrompt(
    'read the linked doc', 'sess-cred', inlineCli, undefined, undefined, undefined,
    undefined, undefined, { name: 'Bot', openId: 'ou_bot' }, 'zh', undefined,
    larkAppId ? { larkAppId } : {},
  );
  const boundOpening = () => buildNewTopicPrompt(
    'read the linked doc', 'sess-bound', inlineCli, undefined, undefined, undefined,
    undefined, undefined, { name: 'Bot', openId: 'ou_bot' }, 'zh', undefined,
    { larkAppId: APP, chatId: 'oc_chat', larkToolResume: false },
  );

  it('includes the credential boundary when the policy is on', () => {
    withTriggerUserAuth(true, () => {
      const text = opening(APP);
      expect(text).toContain('<botmux_credentials>');
      expect(text).not.toContain('/login bytedcli');
    });
  });

  it.each(['codex', 'opencode'] as const)('keeps the %s credential boundary after the stable role and before user content', (cliId) => {
    writeRoleFile(APP, 'oc_auth_prefix', 'CUSTOM_ROLE_WITH_AUTH');
    try {
      withTriggerUserAuth(true, () => {
        const text = buildNewTopicPrompt('do the task', 'auth-prefix-session', cliId,
          undefined, undefined, undefined, undefined, undefined, undefined, 'en', undefined,
          { larkAppId: APP, chatId: 'oc_auth_prefix' });
        expect(text).toContain('CUSTOM_ROLE_WITH_AUTH');
        expect(text).toContain(buildCredentialBoundaryBlock({ ...policy, tools: ['bytedcli'] }, 'en'));
        expect(text.indexOf('<role ')).toBeLessThan(text.indexOf('<botmux_credentials>'));
        expect(text.indexOf('</botmux_credentials>')).toBeLessThan(text.indexOf('<session_id>'));
        expect(text.indexOf('<session_id>')).toBeLessThan(text.indexOf('<user_message>'));
      }, ['bytedcli']);
    } finally { deleteRoleFile(APP, 'oc_auth_prefix'); }
  });

  it('omits it when the policy is off', () => {
    withTriggerUserAuth(false, () => {
      expect(opening(APP)).not.toContain('<botmux_credentials>');
    });
  });

  it('omits it when no bot is named (uncertain answer must not claim a boundary)', () => {
    withTriggerUserAuth(true, () => {
      expect(opening(undefined)).not.toContain('<botmux_credentials>');
    });
  });

  it('uses managed bot-default identity and preserves only other trigger-user tools', () => {
    withTriggerUserAuth(true, () => {
      const text = boundOpening();
      expect(text).toContain('<botmux_lark_tool>');
      expect(text).toContain('lark-cli 固定使用当前机器人的应用 cli_credboundary');
      expect(text).toContain('默认以 bot 身份调用');
      expect(text).toContain('--as user');
      expect(text).toContain('<botmux_credentials>');
      for (const line of larkFlowLines('zh')) expect(text).not.toContain(line);
    }, ['lark-cli', 'bytedcli']);
  });

  it('keeps common credential safety rules for managed lark-only policy', () => {
    withTriggerUserAuth(true, () => {
      const text = boundOpening();
      expect(text).toContain('不得读取、列举、复制或输出');
      expect(text).toContain('不得把任何 token、JWT、access key');
    });
  });

  it('still explains managed lark-cli when trigger-user auth is off', () => {
    withTriggerUserAuth(false, () => {
      const text = boundOpening();
      expect(text).toContain('<botmux_lark_tool>');
      expect(text).toContain('默认以 bot 身份调用');
      expect(text).not.toContain('<botmux_credentials>');
    });
  });

  it.each([
    ['an adopted session', { adoptedFrom: { cwd: '/tmp' } }],
    ['an external app-server session', { existingAppServerEndpoint: 'http://127.0.0.1:3000' }],
    ['a remote backend session', { backendType: 'riff' }],
  ])('does not claim managed lark identity for %s without a binding', (_name, session) => {
    withTriggerUserAuth(true, () => {
      stubbedSessions.set('sess-bound', session);
      const text = boundOpening();
      expect(text).not.toContain('<botmux_lark_tool>');
      expect(text).toContain('<botmux_credentials>');
    });
  });

  it('keeps managed identity on a fresh retry even when lastCliInput was pre-persisted', () => {
    withTriggerUserAuth(true, () => {
      stubbedSessions.set('sess-bound', { lastCliInput: 'pre-persisted before failed first spawn' });
      const text = boundOpening();
      expect(text).toContain('<botmux_lark_tool>');
    });
  });

  it('omits managed lark identity when larkToolBinding is off even if triggerUserAuth is on', () => {
    withTriggerUserAuth(true, () => {
      const text = boundOpening();
      expect(text).not.toContain('<botmux_lark_tool>');
      expect(text).toContain('<botmux_credentials>');
      for (const line of larkFlowLines('zh')) expect(text).toContain(line);
    }, ['lark-cli'], false);
  });

  it('does not claim managed lark identity inside workflow workers', () => {
    withTriggerUserAuth(true, () => {
      process.env.BOTMUX_WORKFLOW = '1';
      try {
        const text = boundOpening();
        expect(text).not.toContain('<botmux_lark_tool>');
        expect(text).toContain('<botmux_credentials>');
        for (const line of larkFlowLines('zh')) expect(text).toContain(line);
      } finally {
        delete process.env.BOTMUX_WORKFLOW;
      }
    });
  });
});
