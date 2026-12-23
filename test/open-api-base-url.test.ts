import './helpers/require-fenced-data-dir.js';
import { describe, expect, it } from 'vitest';
import {
  assertClientAssertionCustomBaseSupported,
  isUnsupportedClientAssertionBaseCombo,
  normalizeOpenApiBaseUrl,
  resolveOpenApiBaseUrl,
} from '../src/im/lark/open-api-base-url.js';

describe('normalizeOpenApiBaseUrl', () => {
  it.each([
    ['https://open-api.example.com', 'https://open-api.example.com'],
    ['HTTPS://OPEN-API.EXAMPLE.COM:443/', 'https://open-api.example.com'],
    ['http://127.0.0.1:8080/', 'http://127.0.0.1:8080'],
    ['http://localhost:3000', 'http://localhost:3000'],
    ['http://[::1]:3000/', 'http://[::1]:3000'],
  ])('normalizes %s to an origin', (input, expected) => {
    expect(normalizeOpenApiBaseUrl(input)).toBe(expected);
  });

  it.each([
    'http://open-api.example.com',
    'ftp://open-api.example.com',
    'https://user:pass@open-api.example.com',
    'https://open-api.example.com/open-apis',
    'https://open-api.example.com/.',
    'https://open-api.example.com/?x=1',
    'https://open-api.example.com/#fragment',
    ' https://open-api.example.com',
    'https://open-api.example.com\n',
    'https://open-api.example.com//',
    '',
  ])('rejects non-origin or unsafe input: %s', input => {
    expect(() => normalizeOpenApiBaseUrl(input)).toThrow();
  });

  it('rejects non-string and non-loopback HTTP values', () => {
    expect(() => normalizeOpenApiBaseUrl(undefined)).toThrow();
    expect(() => normalizeOpenApiBaseUrl(42)).toThrow();
    expect(() => normalizeOpenApiBaseUrl('http://127.0.0.2:8080')).toThrow();
  });
});

describe('resolveOpenApiBaseUrl', () => {
  const layers = {
    bot: 'https://bot.example.com',
    env: 'https://env.example.com',
    user: 'https://user.example.com',
    platform: 'https://platform.example.com',
  };

  it('applies Bot > env > user config > platform > official precedence', () => {
    expect(resolveOpenApiBaseUrl('feishu', layers)).toBe(layers.bot);
    expect(resolveOpenApiBaseUrl('feishu', { ...layers, bot: undefined })).toBe(layers.env);
    expect(resolveOpenApiBaseUrl('feishu', { ...layers, bot: undefined, env: undefined })).toBe(layers.user);
    expect(resolveOpenApiBaseUrl('feishu', { bot: undefined, env: undefined, user: undefined, platform: layers.platform })).toBe(layers.platform);
    expect(resolveOpenApiBaseUrl('feishu')).toBe('https://open.feishu.cn');
  });

  it('keeps brands strictly isolated', () => {
    expect(resolveOpenApiBaseUrl('lark', { user: 'https://open-api.example.com' })).toBe('https://open-api.example.com');
    expect(resolveOpenApiBaseUrl('feishu')).toBe('https://open.feishu.cn');
    expect(resolveOpenApiBaseUrl('lark')).toBe('https://open.larksuite.com');
  });
});

describe('clientAssertion + custom OpenAPI base combo guard', () => {
  it('allows when no assertion credential is active', () => {
    expect(isUnsupportedClientAssertionBaseCombo(false, 'https://open-api.example.com')).toBe(false);
    expect(() => assertClientAssertionCustomBaseSupported({
      clientAssertionActive: false,
      openApiBaseUrl: 'https://open-api.example.com',
    })).not.toThrow();
  });

  it('allows an active assertion with no base or an official origin', () => {
    expect(isUnsupportedClientAssertionBaseCombo(true, undefined)).toBe(false);
    expect(isUnsupportedClientAssertionBaseCombo(true, '')).toBe(false);
    expect(isUnsupportedClientAssertionBaseCombo(true, 'https://open.feishu.cn')).toBe(false);
    expect(isUnsupportedClientAssertionBaseCombo(true, 'https://open.larksuite.com')).toBe(false);
    expect(() => assertClientAssertionCustomBaseSupported({
      clientAssertionActive: true,
      openApiBaseUrl: 'https://open.feishu.cn',
    })).not.toThrow();
  });

  it('rejects an active assertion pointed at a private gateway or loopback origin', () => {
    expect(isUnsupportedClientAssertionBaseCombo(true, 'https://open-api.example.com')).toBe(true);
    expect(isUnsupportedClientAssertionBaseCombo(true, 'http://127.0.0.1:37009')).toBe(true);
    expect(() => assertClientAssertionCustomBaseSupported({
      clientAssertionActive: true,
      openApiBaseUrl: 'https://open-api.example.com',
    })).toThrow(/clientAssertion.*自定义 OpenAPI 基址/);
  });

  it('leaves malformed base strings to the strict OpenAPI URL validation', () => {
    expect(isUnsupportedClientAssertionBaseCombo(true, 'not a url')).toBe(false);
  });
});
