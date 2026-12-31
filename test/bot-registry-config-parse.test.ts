import { beforeEach, describe, expect, it } from 'vitest';
import {
  __testOnly_resetBotRegistry,
  getOwnerOpenId,
  getStrictOwnerOpenId,
  ownerUnionIdVerdict,
  parseBotConfigsFromText,
  registerBot,
} from '../src/bot-registry.js';

describe('Bot document delivery config parsing', () => {
  const parse = (extra: Record<string, unknown>) => parseBotConfigsFromText(JSON.stringify([
    { larkAppId: 'delivery', larkAppSecret: 'secret', cliId: 'codex', ...extra },
  ]))[0];
  it('parses docCommentDefaultChatId and drops blank values', () => {
    expect(parse({}).docCommentDefaultChatId).toBeUndefined();
    expect(parse({ docCommentDefaultChatId: '  ' }).docCommentDefaultChatId).toBeUndefined();
    expect(parse({ docCommentDefaultChatId: 123 }).docCommentDefaultChatId).toBeUndefined();
    expect(parse({ docCommentDefaultChatId: 'om_thread' }).docCommentDefaultChatId).toBeUndefined();
    expect(parse({ docCommentDefaultChatId: 'oc_bad id' }).docCommentDefaultChatId).toBeUndefined();
    expect(parse({ docCommentDefaultChatId: ' oc_group1 ' }).docCommentDefaultChatId).toBe('oc_group1');
  });
  it('preserves optional booleans without enabling an absent choice', () => {
    expect(parse({}).larkBotDocumentDelivery).toBeUndefined();
    expect(parse({ larkBotDocumentDelivery: false }).larkBotDocumentDelivery).toBe(false);
    expect(parse({ larkBotDocumentDelivery: true }).larkBotDocumentDelivery).toBe(true);
  });
  // The empty-array row must be nested: a bare `[]` row is spread into zero
  // arguments by bun's it.each (vitest passes the array as one value).
  it.each(['true', 1, null, {}, [[]]])('rejects non-boolean document delivery choice %j', value => {
    expect(() => parse({ larkBotDocumentDelivery: value })).toThrow(/larkBotDocumentDelivery/);
  });
});

describe('Session key proof config parsing', () => {
  const parse = (extra: Record<string, unknown>) => parseBotConfigsFromText(JSON.stringify([
    { larkAppId: 'session-key', larkAppSecret: 'secret', cliId: 'codex', ...extra },
  ]))[0];
  it('stays off unless explicitly enabled', () => {
    expect(parse({}).sessionKeyProof).toBeUndefined();
    expect(parse({ sessionKeyProof: false }).sessionKeyProof).toBe(false);
    expect(parse({ sessionKeyProof: true }).sessionKeyProof).toBe(true);
  });
  it.each(['true', 1, null, {}])('rejects a non-boolean session key proof choice %j', value => {
    expect(() => parse({ sessionKeyProof: value })).toThrow(/sessionKeyProof/);
  });
});

describe('collaboration config validation at parse time', () => {
  const entry = (sessionGroup: unknown) => ({
    larkAppId: 'cli_collab_parse', larkAppSecret: 'secret', cliId: 'claude-code', p2pMode: 'group', sessionGroup,
  });
  const validCollab = {
    enabled: true,
    agents: [{ appId: 'cli_creator', roleMode: 'no-chat-role' }],
    kickoff: [{ appId: 'cli_creator', trigger: 'immediate' }],
  };

  it('preserves valid enabled collaboration, drops absent/disabled values, and marks malformed enabled configs fail-closed', () => {
    expect(parseBotConfigsFromText(JSON.stringify([entry({ collaboration: validCollab })]))[0].sessionGroup?.collaboration?.enabled).toBe(true);
    for (const sg of [undefined, {}, { collaboration: { enabled: false } }, { collaboration: {} }, { collaboration: 'x' }]) {
      expect(parseBotConfigsFromText(JSON.stringify([entry(sg)]))[0].sessionGroup?.collaboration).toBeUndefined();
    }
    for (const bad of [{ enabled: true, agents: [], kickoff: [] }, { enabled: true, agents: 'nope', kickoff: 'nope' }]) {
      const [cfg] = parseBotConfigsFromText(JSON.stringify([entry({ collaboration: bad })]));
      expect(cfg.sessionGroup?.collaboration?.enabled).toBe(true);
      expect(cfg.sessionGroup?.collaborationDisabledReason).toBeTruthy();
      expect(JSON.stringify(cfg.sessionGroup)).not.toContain('collaborationDisabledReason');
    }

    const [preserved] = parseBotConfigsFromText(JSON.stringify([entry({ naming: { mode: 'truncate' }, collaboration: { enabled: false } })]));
    expect(preserved.sessionGroup?.naming?.mode).toBe('truncate');
    expect(preserved.sessionGroup?.collaboration).toBeUndefined();
    expect(preserved.sessionGroup?.collaborationDisabledReason).toBeUndefined();
  });

  it('clears stale collaborationDisabledReason when disabled, removed, or repaired', () => {
    const [disabled] = parseBotConfigsFromText(JSON.stringify([entry({ collaboration: { enabled: false }, collaborationDisabledReason: 'old' })]));
    expect(disabled.sessionGroup?.collaboration).toBeUndefined();
    expect(disabled.sessionGroup?.collaborationDisabledReason).toBeUndefined();

    const [removed] = parseBotConfigsFromText(JSON.stringify([entry({ collaborationDisabledReason: 'old' })]));
    expect(removed.sessionGroup?.collaboration).toBeUndefined();
    expect(removed.sessionGroup?.collaborationDisabledReason).toBeUndefined();

    const [fixed] = parseBotConfigsFromText(JSON.stringify([entry({ collaboration: validCollab, collaborationDisabledReason: 'old' })]));
    expect(fixed.sessionGroup?.collaboration?.enabled).toBe(true);
    expect(fixed.sessionGroup?.collaboration?.agents).toHaveLength(1);
    expect(fixed.sessionGroup?.collaborationDisabledReason).toBeUndefined();
  });
});

describe('Codex and TraeX per-Bot reasoning effort and backend variants', () => {
  it('preserves supported Codex/TraeX efforts and drops invalid or non-Codex entries', () => {
    const efforts = ['low', 'medium', 'high', 'xhigh'] as const;
    const configs = parseBotConfigsFromText(JSON.stringify([
      ...efforts.map((reasoningEffort, index) => ({ larkAppId: `cli_effort_${index}`, larkAppSecret: 'secret', cliId: 'codex', reasoningEffort })),
      { larkAppId: 'codex-max', larkAppSecret: 'secret', cliId: 'codex', model: 'gpt-5.6-luna', reasoningEffort: 'max' },
      { larkAppId: 'codex-ultra', larkAppSecret: 'secret', cliId: 'codex', model: 'gpt-5.6-sol', reasoningEffort: 'ultra' },
      { larkAppId: 'codex-invalid-pair', larkAppSecret: 'secret', cliId: 'codex', model: 'gpt-6-luna', reasoningEffort: 'ultra' },
      { larkAppId: 'cli_effort_invalid', larkAppSecret: 'secret', cliId: 'codex', reasoningEffort: 'extreme' },
      { larkAppId: 'cli_non_codex', larkAppSecret: 'secret', cliId: 'opencode', reasoningEffort: 'high' },
      { larkAppId: 'traex-medium', larkAppSecret: 'secret', cliId: 'traex', model: 'GPT-5.5', reasoningEffort: 'medium' },
      { larkAppId: 'traex-xhigh', larkAppSecret: 'secret', cliId: 'traex', model: 'GPT-5.5', reasoningEffort: 'xhigh' },
      { larkAppId: 'traex-lag', larkAppSecret: 'secret', cliId: 'traex', model: 'DeepSeek-V4-Pro', reasoningEffort: 'xhigh' },
      { larkAppId: 'traex-bad', larkAppSecret: 'secret', cliId: 'traex', reasoningEffort: 'extreme' },
    ]));
    const byId = (id: string) => configs.find(c => c.larkAppId === id);
    expect(configs.slice(0, efforts.length).map(c => c.reasoningEffort)).toEqual(efforts);
    expect(byId('codex-max')?.reasoningEffort).toBe('max');
    expect(byId('codex-ultra')?.reasoningEffort).toBe('ultra');
    expect(byId('codex-invalid-pair')?.reasoningEffort).toBeUndefined();
    expect(byId('cli_effort_invalid')?.reasoningEffort).toBeUndefined();
    expect(byId('cli_non_codex')?.reasoningEffort).toBeUndefined();
    expect(byId('traex-medium')?.reasoningEffort).toBe('medium');
    expect(byId('traex-xhigh')?.reasoningEffort).toBe('xhigh');
    expect(byId('traex-lag')?.reasoningEffort).toBe('xhigh');
    expect(byId('traex-bad')?.reasoningEffort).toBeUndefined();

    const variants = parseBotConfigsFromText(JSON.stringify([
      { larkAppId: 'traex-max', larkAppSecret: 'secret', cliId: 'traex', modelBackendVariant: 'max' },
      { larkAppId: 'traex-standard', larkAppSecret: 'secret', cliId: 'traex', modelBackendVariant: 'standard' },
      { larkAppId: 'traex-invalid', larkAppSecret: 'secret', cliId: 'traex', modelBackendVariant: 'turbo' },
      { larkAppId: 'codex-max', larkAppSecret: 'secret', cliId: 'codex', modelBackendVariant: 'max' },
    ]));
    expect(variants.find(c => c.larkAppId === 'traex-max')?.modelBackendVariant).toBe('max');
    expect(variants.find(c => c.larkAppId === 'traex-standard')?.modelBackendVariant).toBe('standard');
    expect(variants.find(c => c.larkAppId === 'traex-invalid')?.modelBackendVariant).toBeUndefined();
    expect(variants.find(c => c.larkAppId === 'codex-max')?.modelBackendVariant).toBeUndefined();
  });
});

describe('strict owner resolution and ownerUnionIdVerdict', () => {
  const APP = 'fixture-app';
  const OWNER = 'ou_fixture_owner';
  const OTHER = 'ou_fixture_other';
  const OWNER_UNION = 'on_fixture_owner';
  const OTHER_UNION = 'on_fixture_other';

  function bot(entry: Record<string, unknown>, resolution: Record<string, string>) {
    const state = registerBot(parseBotConfigsFromText(JSON.stringify([{
      larkAppId: APP, larkAppSecret: 'fixture', cliId: 'codex', ...entry,
    }]))[0]!);
    state.rawAllowedUserResolution = new Map(Object.entries(resolution));
    state.resolvedAllowedUsers = [...new Set(Object.values(resolution))];
    return state;
  }

  beforeEach(() => __testOnly_resetBotRegistry());

  it.each([
    ['a union_id', OWNER_UNION],
    ['an email', 'owner@example.com'],
    ['an open_id', OWNER],
  ])('defaults to the sole allowlist member listed by %s', (_kind, entry) => {
    bot({ allowedUsers: [entry] }, { [entry]: OWNER });
    expect(getStrictOwnerOpenId(APP)).toBe(OWNER);
  });

  it('handles literal open_id, multi-entry single person, ambiguous allowlists, unresolved entries, and explicit owner overrides', () => {
    registerBot(parseBotConfigsFromText(JSON.stringify([{ larkAppId: APP, larkAppSecret: 'fixture', cliId: 'codex', allowedUsers: [OWNER] }]))[0]!);
    expect(getStrictOwnerOpenId(APP)).toBe(OWNER);

    bot({ allowedUsers: [OWNER_UNION, 'owner@example.com'] }, { [OWNER_UNION]: OWNER, 'owner@example.com': OWNER });
    expect(getStrictOwnerOpenId(APP)).toBe(OWNER);

    bot({ allowedUsers: [OWNER_UNION, OTHER_UNION] }, { [OWNER_UNION]: OWNER, [OTHER_UNION]: OTHER });
    expect(getStrictOwnerOpenId(APP)).toBeUndefined();
    expect(getOwnerOpenId(APP)).toBe(OWNER);

    bot({ allowedUsers: [OWNER_UNION, 'other@example.com'] }, { [OWNER_UNION]: OWNER });
    expect(getStrictOwnerOpenId(APP)).toBeUndefined();

    const extra = bot({ allowedUsers: [OWNER_UNION] }, { [OWNER_UNION]: OWNER });
    extra.resolvedAllowedUsers = [OWNER, OTHER];
    expect(getStrictOwnerOpenId(APP)).toBeUndefined();

    bot({ allowedUsers: [] }, {});
    expect(getStrictOwnerOpenId(APP)).toBeUndefined();

    bot({ allowedUsers: [OTHER_UNION, OWNER_UNION], ownerOpenId: OWNER }, { [OTHER_UNION]: OTHER, [OWNER_UNION]: OWNER });
    expect(getStrictOwnerOpenId(APP)).toBe(OWNER);

    bot({ allowedUsers: [OTHER_UNION], ownerOpenId: OWNER }, { [OTHER_UNION]: OTHER });
    expect(getStrictOwnerOpenId(APP)).toBeUndefined();
    expect(getOwnerOpenId(APP)).toBe(OTHER);

    bot({ allowedUsers: [OTHER_UNION, OWNER_UNION], ownerUnionId: OWNER_UNION }, { [OTHER_UNION]: OTHER, [OWNER_UNION]: OWNER });
    expect(getStrictOwnerOpenId(APP)).toBe(OWNER);
    expect(getOwnerOpenId(APP)).toBe(OWNER);

    bot({ allowedUsers: ['owner@example.com'], ownerUnionId: OWNER_UNION }, { 'owner@example.com': OWNER });
    expect(getStrictOwnerOpenId(APP)).toBeUndefined();

    bot({ allowedUsers: [OWNER_UNION, OTHER_UNION], ownerOpenId: OWNER, ownerUnionId: OTHER_UNION }, { [OWNER_UNION]: OWNER, [OTHER_UNION]: OTHER });
    expect(getStrictOwnerOpenId(APP)).toBeUndefined();

    bot({ allowedUsers: [OWNER_UNION, OTHER_UNION], ownerOpenId: OWNER, ownerUnionId: OWNER_UNION }, { [OWNER_UNION]: OWNER, [OTHER_UNION]: OTHER });
    expect(getStrictOwnerOpenId(APP)).toBe(OWNER);

    for (const ownerUnionId of ['ou_not_a_union', 'owner@example.com', 'on_', 42]) {
      const state = bot({ allowedUsers: [OWNER_UNION], ownerUnionId }, { [OWNER_UNION]: OWNER });
      expect(state.config.ownerUnionId).toBeUndefined();
      expect(getStrictOwnerOpenId(APP)).toBe(OWNER);
    }
  });

  it('ownerUnionIdVerdict distinguishes match, mismatch, explicit ownerUnionId lock, and lookup', () => {
    bot({ allowedUsers: [OWNER_UNION, OTHER_UNION], ownerOpenId: OWNER }, { [OWNER_UNION]: OWNER, [OTHER_UNION]: OTHER });
    expect(ownerUnionIdVerdict(APP, OWNER, OWNER_UNION)).toBe('match');
    expect(ownerUnionIdVerdict(APP, OWNER, OTHER_UNION)).toBe('mismatch');

    bot({ allowedUsers: [OWNER_UNION], ownerUnionId: OWNER_UNION }, { [OWNER_UNION]: OWNER });
    expect(ownerUnionIdVerdict(APP, OWNER, 'on_fixture_unlisted')).toBe('mismatch');

    bot({ allowedUsers: ['owner@example.com'] }, { 'owner@example.com': OWNER });
    expect(ownerUnionIdVerdict(APP, OWNER, OWNER_UNION)).toBe('lookup');
  });
});

describe('live-card command buttons and Claude effort apply-now', () => {
  const entry = (extra: Record<string, unknown>) => ({
    larkAppId: 'cli_card_parse', larkAppSecret: 'secret', cliId: 'claude-code', backendType: 'tmux', ...extra,
  });

  it('keeps well-formed command buttons and the apply-now opt-in', () => {
    const [cfg] = parseBotConfigsFromText(JSON.stringify([entry({
      streamingCardCommandButtons: [{ label: ' 🧠 Advisor ', command: ' /advisor fable ' }],
      claudeEffortApplyNow: true,
    })]));
    expect(cfg!.streamingCardCommandButtons).toEqual([{ label: '🧠 Advisor', command: '/advisor fable' }]);
    expect(cfg!.claudeEffortApplyNow).toBe(true);
  });

  it('leaves both features off when the keys are absent or malformed', () => {
    const [plain] = parseBotConfigsFromText(JSON.stringify([entry({})]));
    expect(plain!.streamingCardCommandButtons).toBeUndefined();
    expect(plain!.claudeEffortApplyNow).toBeUndefined();
    const [bad] = parseBotConfigsFromText(JSON.stringify([entry({
      streamingCardCommandButtons: [{ label: 'x', command: 'rm -rf /' }, 'nope'],
      claudeEffortApplyNow: 'yes',
    })]));
    expect(bad!.streamingCardCommandButtons).toBeUndefined();
    expect(bad!.claudeEffortApplyNow).toBeUndefined();
  });

  it('the Advisor picker is on only for true; a malformed model falls back to none', () => {
    const [on] = parseBotConfigsFromText(JSON.stringify([entry({ claudeAdvisorButton: true, claudeAdvisorButtonModel: ' fable ' })]));
    expect(on!.claudeAdvisorButton).toBe(true);
    expect(on!.claudeAdvisorButtonModel).toBe('fable');
    const [plain] = parseBotConfigsFromText(JSON.stringify([entry({})]));
    expect(plain!.claudeAdvisorButton).toBeUndefined();
    expect(plain!.claudeAdvisorButtonModel).toBeUndefined();
    const [bad] = parseBotConfigsFromText(JSON.stringify([entry({ claudeAdvisorButton: 'yes', claudeAdvisorButtonModel: 'fable; /clear' })]));
    expect(bad!.claudeAdvisorButton).toBeUndefined();
    expect(bad!.claudeAdvisorButtonModel).toBeUndefined();
  });
});

describe('internalTaskIngress bot config parsing', () => {
  const parse = (internalTaskIngress: unknown) => parseBotConfigsFromText(JSON.stringify([
    { larkAppId: 'cli_internal_parse', larkAppSecret: 'secret', cliId: 'codex', internalTaskIngress },
  ]))[0];

  it('preserves a valid enabled ingress block so the daemon validation seam can activate it', () => {
    const block = {
      enabled: true,
      fixedChatId: 'oc_internal_collab',
      peers: [{ appId: 'cli_peer_a', receiverOpenId: 'ou_peer_a' }, { appId: 'cli_peer_b', unionId: 'un_peer_b' }],
    };
    expect(parse(block)?.internalTaskIngress).toEqual(block);
  });

  it('leaves the field undefined when absent', () => {
    expect(parse(undefined)?.internalTaskIngress).toBeUndefined();
  });

  it('passes a malformed enabled block through for the daemon fail-closed warning instead of silently dropping it', () => {
    const bad = { enabled: true, fixedChatId: 'not-a-chat', peers: [] };
    expect(parse(bad)?.internalTaskIngress).toEqual(bad);
  });
});

describe('reactionEventTrigger bot config parsing', () => {
  const parse = (reactionEventTrigger: unknown) => parseBotConfigsFromText(JSON.stringify([
    { larkAppId: 'cli_reaction_parse', larkAppSecret: 'secret', cliId: 'codex', reactionEventTrigger },
  ]))[0];

  it('stays disabled when absent, false, or explicitly disabled', () => {
    expect(parse(undefined)?.reactionEventTrigger).toBeUndefined();
    expect(parse(false)?.reactionEventTrigger).toBeUndefined();
    expect(parse({ enabled: false })?.reactionEventTrigger).toBeUndefined();
    expect(parse({ enabled: false, emojis: ['OK'] })?.reactionEventTrigger).toBeUndefined();
    expect(parse('OK')?.reactionEventTrigger).toBeUndefined();
  });

  it('accepts boolean shorthand true and object config with deduped emojis', () => {
    expect(parse(true)?.reactionEventTrigger).toEqual({ enabled: true });
    expect(parse({ enabled: true })?.reactionEventTrigger).toEqual({ enabled: true });
    expect(parse({ enabled: true, emojis: [] })?.reactionEventTrigger).toEqual({ enabled: true });
    expect(parse({ enabled: true, emojis: [' OK ', '', 123, 'THUMBSUP', 'OK'] })?.reactionEventTrigger).toEqual({
      enabled: true,
      emojis: ['OK', 'THUMBSUP'],
    });
  });
});
