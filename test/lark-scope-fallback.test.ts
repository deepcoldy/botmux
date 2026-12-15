import { beforeEach, afterEach, describe, expect, it } from 'vitest';
import { t } from '../src/i18n/index.js';
import { bumpCliAuthEpoch } from '../src/services/cli-auth-epoch.js';
import { __setPlatformCredentialDepsForTest } from '../src/core/platform-credential-source.js';
import {
  activePlatformScopeFallback,
  activePlatformScopeFallbacks,
  forgetPlatformScopeFallback,
  rememberPlatformScopeFallback,
  scopesCover,
  __resetPlatformScopeFallbackForTest,
} from '../src/core/lark-scope-fallback.js';

const selector = {
  platformUrl: 'https://platform.example.test/',
  appId: 'cli_bot',
  openId: 'ou_alice',
  unionId: 'on_alice',
};

beforeEach(() => __resetPlatformScopeFallbackForTest());
afterEach(() => __setPlatformCredentialDepsForTest(null));

describe('platform scope fallback memory', () => {
  it('isolates the refusal by platform, bot and person', () => {
    rememberPlatformScopeFallback(selector, ['docx:document:readonly'], ['docx:document:readonly'], 1_000);
    expect(activePlatformScopeFallback(selector, 1_001)).toMatchObject({
      requestedScopes: ['docx:document:readonly'],
      notEnabledScopes: ['docx:document:readonly'],
    });
    expect(activePlatformScopeFallback({ ...selector, platformUrl: 'https://other.example.test' }, 1_001)).toBeUndefined();
    expect(activePlatformScopeFallback({ ...selector, appId: 'cli_other' }, 1_001)).toBeUndefined();
    expect(activePlatformScopeFallback({ ...selector, openId: 'ou_bob' }, 1_001)).toBeUndefined();
  });

  it('retains concurrent scope sets and clears only the covered operation', () => {
    rememberPlatformScopeFallback(selector, ['docx:document:readonly'], ['docx:document:readonly'], 1_000);
    rememberPlatformScopeFallback(selector, ['im:message:readonly'], ['im:message:readonly'], 1_100);
    const active = activePlatformScopeFallbacks(selector, 1_200);
    expect(active.map(entry => entry.requestedScopes)).toEqual([
      ['docx:document:readonly'], ['im:message:readonly'],
    ]);
    forgetPlatformScopeFallback(selector, active[0]!);
    expect(activePlatformScopeFallbacks(selector, 1_201).map(entry => entry.requestedScopes)).toEqual([
      ['im:message:readonly'],
    ]);
  });

  it('invalidates memory when either person epoch advances', () => {
    const scoped = { ...selector, openId: 'ou_epoch', unionId: 'on_epoch' };
    rememberPlatformScopeFallback(scoped, ['docx:document:readonly'], ['docx:document:readonly'], 1_000);
    bumpCliAuthEpoch('ou_epoch');
    expect(activePlatformScopeFallbacks(scoped, 1_001)).toEqual([]);

    rememberPlatformScopeFallback(scoped, ['docx:document:readonly'], ['docx:document:readonly'], 1_002);
    bumpCliAuthEpoch('on_epoch');
    expect(activePlatformScopeFallbacks(scoped, 1_003)).toEqual([]);
  });

  it('invalidates memory when the machine binding changes', () => {
    let binding = { platformUrl: selector.platformUrl!, machineToken: 'mt', machineId: 'm-1' };
    __setPlatformCredentialDepsForTest({ readBinding: () => binding });
    rememberPlatformScopeFallback(selector, ['docx:document:readonly'], ['docx:document:readonly'], 1_000);
    binding = { ...binding, machineId: 'm-2' };
    expect(activePlatformScopeFallbacks(selector, 1_001)).toEqual([]);
  });

  it('expires so a later request probes the platform again', () => {
    rememberPlatformScopeFallback(selector, ['docx:document:readonly'], ['docx:document:readonly'], 1_000);
    const active = activePlatformScopeFallback(selector, 1_001)!;
    expect(activePlatformScopeFallback(selector, active.expiresAt - 1)).toBeDefined();
    expect(activePlatformScopeFallback(selector, active.expiresAt)).toBeUndefined();
  });

  it('can be cleared as soon as the platform proves complete coverage', () => {
    rememberPlatformScopeFallback(selector, ['docx:document:readonly'], ['docx:document:readonly'], 1_000);
    forgetPlatformScopeFallback(selector);
    expect(activePlatformScopeFallback(selector, 1_001)).toBeUndefined();
  });

  it('does not remember a refusal without original scopes or a person', () => {
    rememberPlatformScopeFallback(selector, [], ['docx:document:readonly'], 1_000);
    rememberPlatformScopeFallback({ platformUrl: selector.platformUrl, appId: selector.appId }, ['docx:document:readonly'], ['docx:document:readonly'], 1_000);
    expect(activePlatformScopeFallback(selector, 1_001)).toBeUndefined();
  });
});

describe('scopesCover', () => {
  it('requires real scope metadata and applies only proven broad-scope aliases', () => {
    expect(scopesCover(['im:message:readonly'], ['im:message:readonly'])).toBe(true);
    expect(scopesCover(['im:chat:read'], ['im:chat'])).toBe(true);
    expect(scopesCover(['im:chat'], ['im:chat:read'])).toBe(false);
    expect(scopesCover(['im:message:readonly'], [])).toBe(false);
    expect(scopesCover(['im:message:readonly'], undefined)).toBe(false);
    expect(scopesCover(['im:message:readonly', 'docx:document:readonly'], ['im:message:readonly'])).toBe(false);
  });
});

describe('scope fallback i18n', () => {
  it.each([
    'provider_auth.platform_scope_not_enabled',
    'provider_auth.platform_scope_required',
    'auth_link.scope_fallback_notice',
    'auth_link.scope_fallback_reused',
    'auth_link.scope_fallback_unavailable',
  ])('%s renders in both locales with the rejected scope', key => {
    for (const locale of ['zh', 'en'] as const) {
      const rendered = t(key, { scopes: 'docx:document:readonly', detail: 'not configured', tool: 'bytedcli' }, locale);
      expect(rendered).not.toBe(key);
      expect(rendered).toContain('docx:document:readonly');
      expect(rendered).not.toContain('{scopes}');
      expect(rendered).not.toContain('{detail}');
      expect(rendered).not.toContain('{tool}');
    }
  });
  it('platform tool failure renders its tool and detail in both locales', () => {
    for (const locale of ['zh', 'en'] as const) {
      const rendered = t('provider_auth.platform_tool_unavailable', { tool: 'bytedcli', detail: 'unavailable' }, locale);
      expect(rendered).toContain('bytedcli');
      expect(rendered).toContain('unavailable');
      expect(rendered).not.toContain('{tool}');
      expect(rendered).not.toContain('{detail}');
    }
  });
});
