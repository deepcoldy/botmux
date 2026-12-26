/**
 * Trigger-user CLI authentication — the policy object.
 *
 * These tests pin the two decisions that make the feature safe to ship:
 *
 *   1. **Default off, and off means absent.** A bot without the field takes no
 *      part in credential resolution at all.
 *   2. **No "borrow another person's login" setting exists.** The legacy
 *      `fallback` field is parsed and ignored; nothing asks for a machine login.
 *
 * Run:  npx vitest run --project unit test/trigger-user-auth.test.ts
 */
import { describe, it, expect } from 'vitest';
import {
  parseTriggerUserAuthConfig,
  triggerUserAuthApplies,
  TriggerUserAuthConfigError,
  TRIGGER_USER_AUTH_TOOLS,
  tokenStoreProtection, credentialSourceOf, delegatesOnMention, dispatchOnlyToolsForTurn } from '../src/services/trigger-user-auth.js';
import { createDashboardTranslator } from '../src/dashboard/web/i18n.js';
import { BYTEDCLI_AUDITED_RELEASE, BYTEDCLI_OPERATION_CATALOG_VERSION } from '../src/core/bytedcli-operation-catalog.js';
import { BYTEDCLI_OPERATION_POLICY_SCHEMA } from '../src/core/bytedcli-operation-policy-config.js';

describe('parseTriggerUserAuthConfig', () => {
  it('preserves valid dormant operation rules in disabled and legacy capability modes', () => {
    const bytedcliOperationPolicy = { schema: 'botmux.bytedcli-operation-policy.v1', cliVersion: '0.199.0',
      catalogVersion: '2026-11-26.1', rules: { 'codebase.mr.list': 'actor' } };
    for (const settings of [{ enabled: false }, { enabled: true, bytecloudExecution: 'trigger-user' },
      { enabled: true, capabilities: ['lark-user'] }, { enabled: true, tools: ['bytedcli'] }]) {
      const config = parseTriggerUserAuthConfig({ ...settings, bytedcliOperationPolicy });
      expect(config).toHaveProperty('bytedcliOperationPolicy', {
        schema: BYTEDCLI_OPERATION_POLICY_SCHEMA, cliVersion: BYTEDCLI_AUDITED_RELEASE,
        catalogVersion: BYTEDCLI_OPERATION_CATALOG_VERSION, rules: bytedcliOperationPolicy.rules,
      });
      expect(parseTriggerUserAuthConfig(JSON.parse(JSON.stringify(config)))).toEqual(config);
      expect(parseTriggerUserAuthConfig({ ...config, bytedcliOperationPolicy: null }))
        .not.toHaveProperty('bytedcliOperationPolicy');
    }
  });

  it('rejects malformed operation policy while disabled instead of storing unsafe rules', () => {
    const bytedcliOperationPolicy = { schema: 'botmux.bytedcli-operation-policy.v1', cliVersion: '0.199.0',
      catalogVersion: '2026-11-26.1', rules: { 'codebase.mr.close': 'machine' } };
    expect(() => parseTriggerUserAuthConfig({ enabled: false, bytedcliOperationPolicy })).toThrow();
  });

  it('roundtrips the broker mode and preserves per-capability actor sources while disabled', () => {
    const raw = { enabled: false, capabilities: ['bytecloud'],
      credentialSource: { 'lark-user': 'local', bytecloud: 'platform' },
      bytecloudExecution: 'read-machine-write-actor', allowOwnerActor: true };
    const config = parseTriggerUserAuthConfig(raw);
    expect(config).toMatchObject(raw);
    expect(parseTriggerUserAuthConfig(JSON.parse(JSON.stringify(config)))).toEqual(config);
    expect(credentialSourceOf(config, 'bytecloud')).toBe('platform');
  });

  it('rejects an invalid execution enum even when the policy is dormant', () => {
    for (const bytecloudExecution of ['machine', '', null, true, {}]) {
      expect(() => parseTriggerUserAuthConfig({ enabled: false, bytecloudExecution })).toThrow(/bytecloudExecution/);
    }
  });

  it('preserves explicit legacy execution without adding a mode to absent legacy config', () => {
    expect(parseTriggerUserAuthConfig({ enabled: true, bytecloudExecution: 'trigger-user' }))
      .toHaveProperty('bytecloudExecution', 'trigger-user');
    expect(parseTriggerUserAuthConfig({ enabled: true })).not.toHaveProperty('bytecloudExecution');
  });
  it('treats an absent field as "not configured at all"', () => {
    expect(parseTriggerUserAuthConfig(undefined)).toBeNull();
    expect(parseTriggerUserAuthConfig(null)).toBeNull();
  });

  it('defaults to disabled when the object omits `enabled`', () => {
    expect(parseTriggerUserAuthConfig({})).toEqual({
      enabled: false,
      credentialSource: 'auto',
      tools: [...TRIGGER_USER_AUTH_TOOLS],
    });
  });

  // Enabling without naming tools means the operator asked for the boundary —
  // apply it everywhere rather than nowhere.
  it('enabling without `tools` covers every supported tool', () => {
    const config = parseTriggerUserAuthConfig({ enabled: true });
    expect(config?.tools).toEqual([...TRIGGER_USER_AUTH_TOOLS]);
  });

  it('keeps an explicit single-tool selection and de-duplicates', () => {
    expect(parseTriggerUserAuthConfig({ enabled: true, tools: ['lark-cli'] })?.tools)
      .toEqual(['lark-cli']);
    expect(parseTriggerUserAuthConfig({ enabled: true, tools: ['bytedcli', 'bytedcli'] })?.tools)
      .toEqual(['bytedcli']);
  });

  it('parses a legacy fallback without error and ignores it', () => {
    for (const fallback of ['bot-identity', 'none', 'device', 42]) {
      const config = parseTriggerUserAuthConfig({ enabled: true, tools: ['bytedcli'], fallback });
      expect(config).not.toHaveProperty('fallback');
      expect(config?.tools).toEqual(['bytedcli']);
    }
  });

  it('leaves `capabilities` unset for a tools-only config', () => {
    expect(parseTriggerUserAuthConfig({ enabled: true, tools: ['lark-cli', 'bytedcli'] }))
      .not.toHaveProperty('capabilities');
  });

  it('`capabilities` overrides `tools`, which then follows the capabilities', () => {
    expect(parseTriggerUserAuthConfig({ enabled: true, tools: ['lark-cli'], capabilities: ['meego', 'meego'] }))
      .toMatchObject({ capabilities: ['meego'], tools: ['bytedcli'] });
    expect(parseTriggerUserAuthConfig({ enabled: true, capabilities: ['lark-user', 'bytecloud'] }))
      .toMatchObject({ capabilities: ['lark-user', 'bytecloud'], tools: ['lark-cli', 'bytedcli'] });
    expect(parseTriggerUserAuthConfig({ enabled: true, capabilities: [] })).toMatchObject({ capabilities: [], tools: [] });
  });

  it('rejects unknown or mistyped capabilities by name', () => {
    expect(() => parseTriggerUserAuthConfig({ enabled: true, capabilities: ['lark-user', 'bits'] })).toThrow(/bits/);
    expect(() => parseTriggerUserAuthConfig({ enabled: true, capabilities: 'meego' })).toThrow(/capabilities/);
  });

  // A typo'd tool name must not leave the operator believing a boundary is
  // enforced when it is not.
  it('rejects an unknown tool by name instead of dropping it', () => {
    expect(() => parseTriggerUserAuthConfig({ enabled: true, tools: ['lark-cli', 'kubectl'] }))
      .toThrow(/kubectl/);
  });

  it('rejects wrong shapes for the field and its members', () => {
    expect(() => parseTriggerUserAuthConfig('yes')).toThrow(TriggerUserAuthConfigError);
    expect(() => parseTriggerUserAuthConfig([])).toThrow(TriggerUserAuthConfigError);
    expect(() => parseTriggerUserAuthConfig({ enabled: 'true' })).toThrow(/enabled/);
    expect(() => parseTriggerUserAuthConfig({ enabled: true, tools: 'lark-cli' })).toThrow(/tools/);
  });

  it('parses exact dispatch-only scopes and keeps them out of source CLI auth', () => {
    const config = parseTriggerUserAuthConfig({ enabled: true, tools: ['lark-cli'],
      dispatchOnly: { tools: ['bytedcli', 'bytedcli'], targetAppIds: ['cli_target'], chatIds: ['oc_group'] } });
    expect(config?.dispatchOnly).toEqual({ tools: ['bytedcli'], targetAppIds: ['cli_target'], chatIds: ['oc_group'] });
    expect(triggerUserAuthApplies(config, 'bytedcli')).toBe(false);
    expect(delegatesOnMention(config)).toBe(true);
  });

  it('rejects malformed dispatch-only scopes while the policy is enabled', () => {
    const valid = { tools: ['bytedcli'], targetAppIds: ['cli_target'], chatIds: ['oc_group'] };
    expect(() => parseTriggerUserAuthConfig({ enabled: true, dispatchOnly: { ...valid, chatIds: [] } })).toThrow(/chatIds/);
    expect(() => parseTriggerUserAuthConfig({ enabled: true, dispatchOnly: { ...valid, targetAppIds: ['*'] } })).toThrow(/targetAppIds/);
    expect(() => parseTriggerUserAuthConfig({ enabled: true, dispatchOnly: { ...valid, tools: ['git'] } })).toThrow(/tools/);
    expect(() => parseTriggerUserAuthConfig({ enabled: true, dispatchOnly: 'nope' })).toThrow(/object/);
  });

  it('retains valid dormant dispatch scopes without activating them', () => {
    const valid = { tools: ['bytedcli'], targetAppIds: ['cli_target'], chatIds: ['oc_group'] };
    // A natural manual kill switch: turning `enabled` off must not invalidate
    // the whole bots.json load, even if the dormant scope is malformed.
    const disabled = parseTriggerUserAuthConfig({ enabled: false, tools: [], dispatchOnly: valid });
    expect(disabled?.dispatchOnly).toEqual(valid);
    expect(disabled?.enabled).toBe(false);
    const malformed = parseTriggerUserAuthConfig({ enabled: false, dispatchOnly: { tools: ['nope'] } });
    expect(malformed).not.toHaveProperty('dispatchOnly');
    // And the disabled policy neither hands off on mention nor signs tools.
    expect(delegatesOnMention(disabled)).toBe(false);
    expect(dispatchOnlyToolsForTurn(disabled, {
      sourceChatId: 'oc_group', targetChatId: 'oc_group', targetAppIds: ['cli_target'],
      directHuman: true, inherited: false,
    })).toEqual([]);
  });
});

describe('triggerUserAuthApplies', () => {
  it('is false when unconfigured or disabled', () => {
    expect(triggerUserAuthApplies(null, 'lark-cli')).toBe(false);
    expect(triggerUserAuthApplies(undefined, 'lark-cli')).toBe(false);
    expect(triggerUserAuthApplies(parseTriggerUserAuthConfig({ enabled: false }), 'lark-cli')).toBe(false);
  });

  it('is scoped to the selected tools', () => {
    const config = parseTriggerUserAuthConfig({ enabled: true, tools: ['lark-cli'] });
    expect(triggerUserAuthApplies(config, 'lark-cli')).toBe(true);
    expect(triggerUserAuthApplies(config, 'bytedcli')).toBe(false);
  });

  it('is inert when enabled with an empty tool list', () => {
    const config = parseTriggerUserAuthConfig({ enabled: true, tools: [] });
    expect(config?.enabled).toBe(true);
    for (const tool of TRIGGER_USER_AUTH_TOOLS) {
      expect(triggerUserAuthApplies(config, tool)).toBe(false);
    }
  });
});

// An honest report, not a reassurance. Botmux keeps each token 0600, but the
// agent runs as the SAME OS user, so unless the OS stops it the agent can read
// every person's token file directly. Only the allowlist sandbox stops it:
// scratch isolates writes and keeps the disk (other people's tokens and login
// state included) readable.
describe('tokenStoreProtection', () => {
  it('counts only the allowlist sandbox as protecting the token store', () => {
    expect(tokenStoreProtection('oncall')).toEqual({ enforced: true });
    expect(tokenStoreProtection('scratch').enforced).toBe(false);
    expect(tokenStoreProtection('off').enforced).toBe(false);
  });

  it('tells a scratch bot something different from a bot with no sandbox', () => {
    expect(tokenStoreProtection('scratch').advisory).toBeTruthy();
    expect(tokenStoreProtection('off').advisory).toBeTruthy();
    expect(tokenStoreProtection('scratch').advisory).not.toBe(tokenStoreProtection('off').advisory);
  });

  it('points at the Dashboard entry and mode the operator actually sees', () => {
    // Both sides come from real data: the advisory must name the labels the
    // Dashboard renders, or an operator cannot find the switch it describes.
    const tr = createDashboardTranslator('zh');
    for (const mode of ['off', 'scratch'] as const) {
      const advisory = tokenStoreProtection(mode).advisory!;
      for (const label of [tr('nav.botDefaults'), tr('botDefaults.tabSecurity'), tr('botDefaults.sectionSandbox'), tr('botDefaults.sandboxModeOncall')]) {
        expect(advisory, `${mode}: ${label}`).toContain(label);
      }
    }
  });
});

// gitHost / gitTokenExchangeUrl are deployment-specific, so they are configured
// rather than compiled in — which means the parser is the only thing standing
// between a typo and a broken (or unsafe) git setup.
describe('git attribution settings', () => {
  it('requires explicit opt-in for per-turn commit identity', () => {
    expect(parseTriggerUserAuthConfig({ enabled: true })?.gitCommitIdentity).toBeUndefined();
    expect(parseTriggerUserAuthConfig({ enabled: true, gitCommitIdentity: true })?.gitCommitIdentity).toBe(true);
    expect(() => parseTriggerUserAuthConfig({ enabled: true, gitCommitIdentity: 'false' })).toThrow(/gitCommitIdentity/);
  });

  it('accepts a bare hostname and an https endpoint', () => {
    const c = parseTriggerUserAuthConfig({
      enabled: true,
      gitHost: 'code.example.com',
      gitTokenExchangeUrl: 'https://gw.example.com/jwt_to_code_base',
    });
    expect(c?.gitHost).toBe('code.example.com');
    expect(c?.gitTokenExchangeUrl).toBe('https://gw.example.com/jwt_to_code_base');
  });

  it('leaves git alone when unset', () => {
    const c = parseTriggerUserAuthConfig({ enabled: true });
    expect(c?.gitHost).toBeUndefined();
    expect(c?.gitTokenExchangeUrl).toBeUndefined();
  });

  // The host is interpolated into git config keys AND into a shell script, so a
  // value carrying a scheme, path or metacharacter would corrupt both.
  it('rejects a host that is not a bare hostname', () => {
    for (const bad of ['https://code.example.com', 'code.example.com/path', 'a b', 'x;rm -rf /']) {
      expect(() => parseTriggerUserAuthConfig({ enabled: true, gitHost: bad }))
        .toThrow(/gitHost/);
    }
  });

  // This endpoint receives a live ByteCloud JWT; plaintext http would put a
  // credential on the wire.
  it('refuses a non-https exchange endpoint', () => {
    expect(() => parseTriggerUserAuthConfig({
      enabled: true, gitTokenExchangeUrl: 'http://gw.example.com/x',
    })).toThrow(/https/);
    expect(() => parseTriggerUserAuthConfig({
      enabled: true, gitTokenExchangeUrl: 'not-a-url',
    })).toThrow(/absolute URL/);
  });
});

describe('credentialSource', () => {
  it('defaults to auto when absent', () => {
    const cfg = parseTriggerUserAuthConfig({ enabled: true });
    expect(cfg?.credentialSource).toBe('auto');
    expect(credentialSourceOf(cfg)).toBe('auto');
    expect(credentialSourceOf(null)).toBe('auto');
    expect(credentialSourceOf({})).toBe('auto');
  });

  it.each(['auto', 'platform', 'local'] as const)('accepts %s', (source) => {
    const cfg = parseTriggerUserAuthConfig({ enabled: true, credentialSource: source });
    expect(cfg?.credentialSource).toBe(source);
    expect(credentialSourceOf(cfg, 'lark-user')).toBe(source);
    expect(credentialSourceOf(cfg, 'bytecloud')).toBe(source);
  });

  it.each(['device', 'machine', 'owner', 1, true])('rejects %s', (bad) => {
    expect(() => parseTriggerUserAuthConfig({ enabled: true, credentialSource: bad }))
      .toThrow(/credentialSource must be one of auto \| platform \| local/);
  });

  it('resolves capability override, configured default, and implicit auto', () => {
    const mixed = parseTriggerUserAuthConfig({ enabled: true, credentialSource: { 'lark-user': 'local', bytecloud: 'platform' } });
    expect(credentialSourceOf(mixed, 'lark-user')).toBe('local');
    expect(credentialSourceOf(mixed, 'bytecloud')).toBe('platform');
    expect(credentialSourceOf(mixed)).toBe('auto');
    const defaulted = parseTriggerUserAuthConfig({ enabled: true, credentialSource: { default: 'platform', 'lark-user': 'auto' } });
    expect(credentialSourceOf(defaulted, 'lark-user')).toBe('auto');
    expect(credentialSourceOf(defaulted, 'bytecloud')).toBe('platform');
    expect(credentialSourceOf(defaulted)).toBe('platform');
    expect(credentialSourceOf(parseTriggerUserAuthConfig({ enabled: true, credentialSource: null }), 'bytecloud')).toBe('auto');
  });

  it.each([[{}], [[]], [{ meego: 'platform' }], [{ 'lark-cli': 'local' }], [{ bytecloud: 'owner' }], [{ default: null }]])(
    'rejects an invalid per-capability source %j',
    bad => expect(() => parseTriggerUserAuthConfig({ enabled: true, credentialSource: bad })).toThrow(/credentialSource/),
  );
});

describe('delegateOnMention', () => {
  it('is on by default and stored only when turned off', () => {
    expect(parseTriggerUserAuthConfig({ enabled: true })).not.toHaveProperty('delegateOnMention');
    expect(parseTriggerUserAuthConfig({ enabled: true, delegateOnMention: true })).not.toHaveProperty('delegateOnMention');
    expect(parseTriggerUserAuthConfig({ enabled: true, delegateOnMention: false })?.delegateOnMention).toBe(false);
    expect(delegatesOnMention(parseTriggerUserAuthConfig({ enabled: true }))).toBe(true);
    expect(delegatesOnMention(parseTriggerUserAuthConfig({ enabled: true, delegateOnMention: false }))).toBe(false);
  });

  it('needs the policy itself: there is no verified sender to hand over otherwise', () => {
    expect(delegatesOnMention(null)).toBe(false);
    expect(delegatesOnMention(parseTriggerUserAuthConfig({ enabled: false }))).toBe(false);
    expect(delegatesOnMention(parseTriggerUserAuthConfig({ enabled: true, tools: [] }))).toBe(false);
  });

  it.each(['yes', 1, {}])('rejects %j', bad => {
    expect(() => parseTriggerUserAuthConfig({ enabled: true, delegateOnMention: bad }))
      .toThrow(/delegateOnMention must be a boolean/);
  });
});

describe('allowTalkPrincipal', () => {
  it('is off by default and stored only when turned on', () => {
    expect(parseTriggerUserAuthConfig({ enabled: true })).not.toHaveProperty('allowTalkPrincipal');
    expect(parseTriggerUserAuthConfig({ enabled: true, allowTalkPrincipal: false })).not.toHaveProperty('allowTalkPrincipal');
    expect(parseTriggerUserAuthConfig({ enabled: true, allowTalkPrincipal: true })?.allowTalkPrincipal).toBe(true);
  });

  it.each(['yes', 1, null])('rejects %j', bad => {
    expect(() => parseTriggerUserAuthConfig({ enabled: true, allowTalkPrincipal: bad }))
      .toThrow(/allowTalkPrincipal must be a boolean/);
  });
});
