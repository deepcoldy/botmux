/**
 * Unit tests for lark-hosts: the single source of truth for Feishu (China) vs
 * Lark (international) host derivation.
 *
 * Run:  pnpm vitest run test/lark-hosts.test.ts
 */
import { describe, it, expect } from 'vitest';
import {
  appCenterAppLink,
  chatAppLink,
  larkHosts,
  normalizeBrand,
  normalizeOpenApiOriginOverride,
  resolveOpenApiOrigin,
  threadAppLink,
} from '../src/im/lark/lark-hosts.js';

describe('lark-hosts', () => {
  describe('normalizeBrand', () => {
    it('passes the exact string "lark" through', () => {
      expect(normalizeBrand('lark')).toBe('lark');
    });
    it('defaults missing / unknown / non-string values to feishu (backward compat)', () => {
      expect(normalizeBrand('feishu')).toBe('feishu');
      expect(normalizeBrand(undefined)).toBe('feishu');
      expect(normalizeBrand(null)).toBe('feishu');
      expect(normalizeBrand('')).toBe('feishu');
      expect(normalizeBrand('Lark')).toBe('feishu'); // exact-match only, no case folding
      expect(normalizeBrand(42)).toBe('feishu');
    });
  });

  describe('larkHosts', () => {
    it('returns the feishu (China) host triad', () => {
      expect(larkHosts('feishu')).toEqual({
        openApi: 'https://open.feishu.cn',
        accounts: 'https://accounts.feishu.cn',
        applink: 'applink.feishu.cn',
      });
    });
    it('returns the lark (international) host triad', () => {
      expect(larkHosts('lark')).toEqual({
        openApi: 'https://open.larksuite.com',
        accounts: 'https://accounts.larksuite.com',
        applink: 'applink.larksuite.com',
      });
    });
    it('defaults to feishu when brand is omitted', () => {
      expect(larkHosts().openApi).toBe('https://open.feishu.cn');
    });
  });

  describe('normalizeOpenApiOriginOverride', () => {
    it('accepts a bare https origin and drops a trailing slash', () => {
      expect(normalizeOpenApiOriginOverride('https://openapi-gateway.example.com')).toBe('https://openapi-gateway.example.com');
      expect(normalizeOpenApiOriginOverride(' https://openapi-gateway.example.com/ ')).toBe('https://openapi-gateway.example.com');
      expect(normalizeOpenApiOriginOverride('https://openapi-gateway.example.com:8443')).toBe('https://openapi-gateway.example.com:8443');
    });
    it.each([
      ['plain http would send the app secret in clear text', 'http://openapi-gateway.example.com'],
      ['embedded credentials', 'https://user:pass@openapi-gateway.example.com'],
      ['a path (callers append /open-apis/... themselves)', 'https://openapi-gateway.example.com/open-apis'],
      ['a query string', 'https://openapi-gateway.example.com/?x=1'],
      ['a fragment', 'https://openapi-gateway.example.com/#x'],
      ['a bare host without scheme', 'openapi-gateway.example.com'],
      ['an empty string', '   '],
    ])('rejects %s', (_why, raw) => {
      expect(normalizeOpenApiOriginOverride(raw)).toBeUndefined();
    });
    it('rejects non-string values', () => {
      expect(normalizeOpenApiOriginOverride(undefined)).toBeUndefined();
      expect(normalizeOpenApiOriginOverride(null)).toBeUndefined();
      expect(normalizeOpenApiOriginOverride(42)).toBeUndefined();
      expect(normalizeOpenApiOriginOverride({ origin: 'https://openapi-gateway.example.com' })).toBeUndefined();
    });
  });

  describe('resolveOpenApiOrigin', () => {
    it('uses the public host per brand when no override is configured', () => {
      expect(resolveOpenApiOrigin('feishu')).toBe('https://open.feishu.cn');
      expect(resolveOpenApiOrigin('lark')).toBe('https://open.larksuite.com');
      expect(resolveOpenApiOrigin()).toBe('https://open.feishu.cn');
    });
    it('applies the override to feishu only', () => {
      expect(resolveOpenApiOrigin('feishu', 'https://openapi-gateway.example.com/')).toBe('https://openapi-gateway.example.com');
      expect(resolveOpenApiOrigin('lark', 'https://openapi-gateway.example.com')).toBe('https://open.larksuite.com');
    });
    it('falls back to the public host when the override is invalid', () => {
      expect(resolveOpenApiOrigin('feishu', 'http://openapi-gateway.example.com')).toBe('https://open.feishu.cn');
    });
  });

  describe('chatAppLink', () => {
    it('builds a feishu client AppLink', () => {
      expect(chatAppLink('oc_abc', 'feishu')).toBe(
        'https://applink.feishu.cn/client/chat/open?openChatId=oc_abc',
      );
    });
    it('builds a lark client AppLink', () => {
      expect(chatAppLink('oc_abc', 'lark')).toBe(
        'https://applink.larksuite.com/client/chat/open?openChatId=oc_abc',
      );
    });
    it('URL-encodes the chatId', () => {
      expect(chatAppLink('oc a/b', 'lark')).toContain('openChatId=oc%20a%2Fb');
    });
    it('defaults to the feishu applink host', () => {
      expect(chatAppLink('oc_x')).toContain('applink.feishu.cn');
    });
  });

  describe('threadAppLink', () => {
    it('uses the Lark applink host and native thread id', () => {
      const link = new URL(threadAppLink('oc_abc', 'omt_topic', 'lark'));
      expect(link.origin).toBe('https://applink.larksuite.com');
      expect(link.pathname).toBe('/client/thread/open');
      expect(link.searchParams.get('open_thread_id')).toBe('omt_topic');
      expect(link.searchParams.get('thread_position')).toBe('-1');
    });
  });

  describe('appCenterAppLink', () => {
    const target = 'http://10.0.0.7:7891/?t=tok-abc#/agent-workbench';

    it('builds a feishu appCenter web_url AppLink', () => {
      expect(appCenterAppLink(target, 'feishu')).toBe(
        'https://applink.feishu.cn/client/web_url/open?mode=appCenter'
        + '&url=http%3A%2F%2F10.0.0.7%3A7891%2F%3Ft%3Dtok-abc%23%2Fagent-workbench',
      );
    });

    it('builds a lark appCenter web_url AppLink', () => {
      expect(appCenterAppLink(target, 'lark')).toContain('https://applink.larksuite.com/client/web_url/open');
    });

    it('defaults to the feishu applink host', () => {
      expect(appCenterAppLink(target)).toContain('applink.feishu.cn');
    });

    it('escapes the whole target so `?t=` and `#/…` survive as ONE url param', () => {
      const link = appCenterAppLink(target, 'feishu');
      // A raw `#` would truncate the AppLink at the fragment and a raw `&`/`?`
      // would fork into extra AppLink params — the target must round-trip whole.
      expect(link).not.toContain('#');
      expect(new URL(link).searchParams.get('url')).toBe(target);
      expect(new URL(link).searchParams.get('mode')).toBe('appCenter');
    });
  });
});
