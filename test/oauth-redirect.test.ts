import './helpers/require-fenced-data-dir.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import {
  configuredOAuthCallbackOrigins,
  resolveOAuthRedirectBase,
} from '../src/utils/oauth-redirect.js';
import { isCallbackUrl } from '../src/utils/user-token.js';
import {
  globalConfigPath,
  mergeGlobalConfig,
  readGlobalConfig,
} from '../src/global-config.js';
import * as binding from '../src/platform/binding.js';

const PLATFORM = 'https://m-machine.platform.example';
const previousPublicUrl = process.env.BOTMUX_PUBLIC_URL;

afterEach(() => {
  mergeGlobalConfig({ oauthRedirectBase: undefined, oauthRedirectBaseSource: null, remoteAccess: null });
  if (previousPublicUrl === undefined) delete process.env.BOTMUX_PUBLIC_URL;
  else process.env.BOTMUX_PUBLIC_URL = previousPublicUrl;
  vi.restoreAllMocks();
});

describe('OAuth redirect base tri-state resolution', () => {
  it('derives a platform base only for an unset value with remote access enabled', () => {
    expect(resolveOAuthRedirectBase({
      global: {}, remoteAccess: true, platformBase: PLATFORM,
    })).toMatchObject({ effective: PLATFORM, source: 'platform_auto' });
    expect(resolveOAuthRedirectBase({
      global: {}, remoteAccess: false, platformBase: PLATFORM,
    })).toMatchObject({ effective: null, source: 'loopback' });
    expect(resolveOAuthRedirectBase({
      global: {}, remoteAccess: true, platformBase: null,
    })).toMatchObject({ effective: null, source: 'loopback' });
  });

  it('honors explicit loopback and manual origins over platform derivation', () => {
    for (const configured of [null, '']) {
      expect(resolveOAuthRedirectBase({
        global: { oauthRedirectBase: configured }, remoteAccess: true, platformBase: PLATFORM,
      })).toMatchObject({ effective: null, source: 'loopback' });
    }
    expect(resolveOAuthRedirectBase({
      global: { oauthRedirectBase: 'https://oauth.example.com/' }, remoteAccess: false, platformBase: PLATFORM,
    })).toMatchObject({ effective: 'https://oauth.example.com', source: 'manual' });
  });

  it('keeps bind-written values automatic so primary-platform changes follow the binding', () => {
    const next = 'https://m-next.platform.example';
    expect(resolveOAuthRedirectBase({
      global: { oauthRedirectBase: PLATFORM, oauthRedirectBaseSource: 'platform_auto' },
      remoteAccess: true, platformBase: next,
    })).toMatchObject({ effective: next, source: 'platform_auto' });
    expect(resolveOAuthRedirectBase({
      global: { oauthRedirectBase: PLATFORM, oauthRedirectBaseSource: 'platform_auto' },
      remoteAccess: false, platformBase: PLATFORM,
    })).toMatchObject({ effective: null, source: 'loopback' });
  });

  it('persists null as explicit loopback instead of deleting the key', () => {
    mergeGlobalConfig({ oauthRedirectBase: null });
    const raw = JSON.parse(readFileSync(globalConfigPath(), 'utf8')) as Record<string, unknown>;
    expect(Object.hasOwn(raw, 'oauthRedirectBase')).toBe(true);
    expect(raw.oauthRedirectBase).toBeNull();
    expect(readGlobalConfig().oauthRedirectBase).toBeNull();
    mergeGlobalConfig({ oauthRedirectBase: undefined });
    const removed = JSON.parse(readFileSync(globalConfigPath(), 'utf8')) as Record<string, unknown>;
    expect(Object.hasOwn(removed, 'oauthRedirectBase')).toBe(false);
  });

  it('normalizes a legacy explicit empty string to null', () => {
    mergeGlobalConfig({ oauthRedirectBase: '' });
    expect(readGlobalConfig().oauthRedirectBase).toBeNull();
  });

  it('recognizes only configured external origins, never arbitrary callback hosts', () => {
    const origins = configuredOAuthCallbackOrigins({
      global: { oauthRedirectBase: 'https://oauth.example.com' },
      remoteAccess: true,
      platformBase: PLATFORM,
      publicUrl: 'https://public.example.com',
    });
    expect(origins).toEqual(new Set([
      'https://oauth.example.com', PLATFORM, 'https://public.example.com',
    ]));
  });
});

describe('isCallbackUrl trusted-origin boundary', () => {
  it('keeps legacy loopback recognition', () => {
    expect(isCallbackUrl('http://127.0.0.1:9768/callback?code=abc&state=xyz')).toBe(true);
    expect(isCallbackUrl('http://localhost:9768/callback?code=abc')).toBe(true);
    expect(isCallbackUrl('http://[::1]:9768/callback?code=abc&state=xyz')).toBe(true);
  });

  it('accepts a configured platform callback with code and state, but not lookalikes', () => {
    vi.spyOn(binding, 'platformMachineBaseUrl').mockReturnValue(PLATFORM);
    mergeGlobalConfig({ remoteAccess: true });
    expect(isCallbackUrl(`${PLATFORM}/oauth/callback?code=abc&state=xyz`)).toBe(true);
    expect(isCallbackUrl(`${PLATFORM}/oauth/callback?code=abc`)).toBe(false);
    expect(isCallbackUrl(`${PLATFORM}/callback?code=abc&state=xyz`)).toBe(false);
    expect(isCallbackUrl(`https://m-machine.platform.example.evil.test/oauth/callback?code=abc&state=xyz`)).toBe(false);
    expect(isCallbackUrl(`https://evil.test/oauth/callback?code=abc&state=xyz`)).toBe(false);
  });

  it('accepts a manually configured origin and BOTMUX_PUBLIC_URL without widening paths', () => {
    mergeGlobalConfig({ oauthRedirectBase: 'https://oauth.example.com' });
    expect(isCallbackUrl('https://oauth.example.com/oauth/callback?code=a&state=s')).toBe(true);
    process.env.BOTMUX_PUBLIC_URL = 'https://public.example.com';
    expect(isCallbackUrl('https://public.example.com/oauth/callback?code=a&state=s')).toBe(true);
    expect(isCallbackUrl('https://public.example.com/other?code=a&state=s')).toBe(false);
  });
});
