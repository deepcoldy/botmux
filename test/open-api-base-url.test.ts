import './helpers/require-fenced-data-dir.js';
import { describe, expect, it } from 'vitest';
import {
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
