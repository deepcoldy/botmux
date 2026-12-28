import { describe, expect, it } from 'vitest';
import {
  isLocalAddressUrl,
  prepareLocalAddressContent,
  redactLocalEndpointSpans,
  sanitizeLocalAddressNode,
  sanitizeLocalAddressText,
} from '../src/im/lark/local-address-policy.js';
import { spawnSyncTsEvalWithRepoImports } from './helpers/ts-runner.js';

const REJECTED = expect.objectContaining({ code: 'LOCAL_ADDRESS_OUTBOUND_REJECTED' });

describe('local-address-policy hardening', () => {
  describe('non-special URL canonicalization, bare octal IPv4, and localHosts hygiene', () => {
    it.each([
      'ssh://[0:0:0:0:0:0:0:1]:22/home/alice',
      'git+http://2130706433:3000/secret',
      'git+http://127.1:3000/secret',
      'ssh://%6c%6f%63%61%6c%68%6f%73%74:22/repo',
      'redis://0177.0.0.1:6379/0',
    ])('blocks and masks non-special local loopback URL: %s', url => {
      expect(() => sanitizeLocalAddressNode({ url })).toThrowError(REJECTED);
      const masked = sanitizeLocalAddressText(`connect ${url} now`, { internalFileLabel: '[F]' });
      expect(masked).toBe('connect [F] now');
      expect(isLocalAddressUrl(url)).toBe(true);
      expect(redactLocalEndpointSpans(`open ${url} now`, '[internal]')).toBe('open [internal] now');
    });

    it.each([
      'ssh://10.1:22/?viewToken=TOK123',
      'ssh://012.0.0.1:22/?viewToken=TOK123',
      'redis://172.037.0.1:6379/?viewToken=TOK123',
    ])('detects non-special private IPv4 shorthand/octal URLs: %s', url => {
      expect(isLocalAddressUrl(url)).toBe(true);
      const redacted = redactLocalEndpointSpans(`endpoint ${url} end`, '[internal]');
      expect(redacted).toBe('endpoint [internal] end');
      expect(redacted).not.toContain('TOK123');
    });

    it.each([
      '012.0.0.1:8080/s?viewToken=OCTALTOK',
      '172.037.0.1:8080/debug?viewToken=OCTALTOK',
    ])('redacts bare octal private IPv4 endpoints: %s', endpoint => {
      const redacted = redactLocalEndpointSpans(`see ${endpoint} now`, '[internal]');
      expect(redacted).toBe('see [internal] now');
      expect(redacted).not.toContain('OCTALTOK');
    });

    it('keeps public non-special URLs and public IPs untouched', () => {
      for (const url of ['ssh://git.example.com:22/org/repo', 'git+https://github.com/org/repo.git']) {
        expect(isLocalAddressUrl(url)).toBe(false);
        expect(sanitizeLocalAddressNode({ url })).toEqual({ url });
        expect(sanitizeLocalAddressText(url)).toBe(url);
        expect(redactLocalEndpointSpans(url, '[internal]')).toBe(url);
      }
      expect(redactLocalEndpointSpans('dns 8.8.8.8:53 ok', '[internal]')).toBe('dns 8.8.8.8:53 ok');
    });

    it('ignores empty strings in localHosts so mailto and tel links stay allowed', () => {
      const ctx = { localHosts: ['', '   '] };
      expect(sanitizeLocalAddressNode({ url: 'mailto:user@example.com' }, ctx)).toEqual({ url: 'mailto:user@example.com' });
      expect(sanitizeLocalAddressNode({ url: 'tel:+123456789' }, ctx)).toEqual({ url: 'tel:+123456789' });
      expect(sanitizeLocalAddressText('[email](mailto:user@example.com)', ctx)).toBe('[email](mailto:user@example.com)');
    });

    it('canonicalizes expanded or zone-tagged IPv6 entries passed in localHosts', () => {
      const ctx = { localHosts: ['2001:db8:0:0::42%en0'] };
      expect(() => sanitizeLocalAddressNode({ url: 'http://[2001:db8::42]:8080/x' }, ctx)).toThrowError(REJECTED);
      expect(sanitizeLocalAddressText('http://[2001:db8::42]:8080/x', { ...ctx, internalFileLabel: '[F]' })).toBe('[F]');
    });
  });

  describe('IPv4/IPv6 transition mappings, 0.0.0.0/8, and 255.255.255.255', () => {
    it.each([
      'http://[::ffff:0.0.0.0]:3000/secret',
      'http://0.0.0.1:3000/secret',
      'http://[::127.0.0.1]:3000/secret',
      'http://[::ffff:0:127.0.0.1]:3000/secret',
      'http://[64:ff9b::127.0.0.1]:3000/secret',
      'http://[2002:7f00:0001::1]:3000/secret',
    ])('blocks and masks local-host IPv4/IPv6 transition URLs: %s', url => {
      expect(() => sanitizeLocalAddressNode({ url })).toThrowError(REJECTED);
      expect(sanitizeLocalAddressText(`url ${url} ok`, { internalFileLabel: '[F]' })).toBe('url [F] ok');
      expect(isLocalAddressUrl(url)).toBe(true);
    });

    it('matches explicit localHosts through IPv6 transition prefixes without blocking unrelated private peers in prose', () => {
      const ctx = { localHosts: ['10.20.30.40'], internalFileLabel: '[F]' };
      expect(() => sanitizeLocalAddressNode({ url: 'http://[::ffff:0:10.20.30.40]:3000/' }, ctx)).toThrowError(REJECTED);
      expect(() => sanitizeLocalAddressNode({ url: 'http://[::10.20.30.40]:3000/' }, ctx)).toThrowError(REJECTED);
      expect(sanitizeLocalAddressText('http://10.20.30.41/api', ctx)).toBe('http://10.20.30.41/api');
    });

    it.each([
      'http://[64:ff9b::169.254.169.254]/latest/meta-data',
      'http://[64:ff9b:1::8.8.8.8]/internal',
      'http://[::192.168.1.1]:8800/s/1?viewToken=TOK',
      'http://[::ffff:0:10.0.0.1]:8800/s/1?viewToken=TOK',
      'http://[2002:a9fe:a9fe::1]/meta',
      'http://[fec0::1]:8800/admin',
      'http://[ff02::1]:8800/mcast',
      'http://255.255.255.255/bcast',
    ])('classifies private/special IPv6 transition & broadcast URLs as local: %s', url => {
      expect(isLocalAddressUrl(url)).toBe(true);
      expect(redactLocalEndpointSpans(`see ${url} end`, '[internal]')).toBe('see [internal] end');
    });

    it('keeps public IPv6 documentation and public-embedded transition URLs non-local', () => {
      for (const url of [
        'http://[2001:db8::1]/docs',
        'http://[64:ff9b::8.8.8.8]/dns',
        'http://[2002:0808:0808::1]/pub',
      ]) {
        expect(isLocalAddressUrl(url), url).toBe(false);
        expect(redactLocalEndpointSpans(url, '[internal]'), url).toBe(url);
      }
    });
  });

  describe('percent-encoding poisoning, whitespace smuggling, and wrapper URLs', () => {
    it.each([
      'https://example.com/?x=%ZZ&next=http%3A%2F%2F127.0.0.1%3A3000%2F',
      'https://example.com/r/%ZZ/http%3A%2F%2F127.0.0.1%3A3000%2F',
      'https://example.com/?x=%ZZ&next=file%3A%2F%2F%2Fetc%2Fpasswd',
      'https://example.com/?x=%ff%2f&next=http%3A%2F%2F127.0.0.1%3A3000%2F',
      'https://example.com/?url=vscode://file/etc/passwd',
      'https://example.com/?url=file:/etc/passwd',
      'https://example.com/?url=http%3A%2F%2Floc%09alhost%3A3000%2F',
      'https://example.com/?u=http://127.0.0.1:8080,x',
      'https://example.com/?next=http:/localhost:3000/secret',
      'https://example.com/?next=//127.0.0.1:3000/secret',
    ])('rejects and scrubs smuggled local target inside remote wrapper: %s', url => {
      expect(() => sanitizeLocalAddressNode({ url })).toThrowError(REJECTED);
      expect(sanitizeLocalAddressText(`open ${url} now`, { internalFileLabel: '[F]' })).toBe('open [F] now');
      expect(sanitizeLocalAddressText(`[open](${url})`, { unavailableLinkLabel: ' [blocked]' })).toBe('open [blocked]');
      expect(isLocalAddressUrl(url)).toBe(true);
    });

    it('prevents workspace path traversal disguised by malformed %ZZ suffix', () => {
      const out = sanitizeLocalAddressText(
        '路径 /srv/project/%2e%2e/%2e%2e/etc/passwd%ZZ',
        { workspaceRoots: ['/srv/project'], internalFileLabel: '[F]' },
      );
      expect(out).toBe('路径 [F]');
      expect(out).not.toContain('etc/passwd');
      expect(out).not.toContain('..');
    });

    it.each([
      'https://applink.feishu.cn/client/web_url/open?url=http%3A%2F%2F192.168.1.42%3A8800%2Fs%2F1%3FviewToken%3DSECRET#x',
      'https://applink.feishu.cn/client/web_url/open?extra=a/b&url=http%3A%2F%2F192.168.1.42%3A8800%2F',
      'https://redirect.example.com/go?x=%ZZ&to=http%3A%2F%2F10.0.0.5%3A8080%2F',
      'https://redirect.example.com/#http://192.168.1.42:8800/secret',
    ])('recursively inspects arbitrary wrappers and fragments in isLocalAddressUrl and redactLocalEndpointSpans: %s', url => {
      expect(isLocalAddressUrl(url)).toBe(true);
      const redacted = redactLocalEndpointSpans(`open ${url} end`, '[internal]');
      expect(redacted).toBe('open [internal] end');
      expect(redacted).not.toContain('SECRET');
    });

    it('keeps safe business URLs with non-URL query paths or remote wrappers untouched', () => {
      const safeUrls = [
        'https://example.com/api/file:download',
        'https://example.com/home/page?file=/tmp/x&v=%2FUsers%2Falice',
        'https://applink.feishu.cn/client/web_url/open?url=https%3A%2F%2Fgithub.com%2Forg%2Frepo#ok',
      ];
      for (const url of safeUrls) {
        expect(isLocalAddressUrl(url), url).toBe(false);
        expect(sanitizeLocalAddressNode({ url }), url).toEqual({ url });
        expect(sanitizeLocalAddressText(url), url).toBe(url);
        expect(redactLocalEndpointSpans(url, '[internal]'), url).toBe(url);
      }
    });
  });

  describe('fail-closed malformed network URLs, bracket-balanced trimming, and single-slash endpoints', () => {
    it.each([
      'http://[::1%25lo0]:8080/secret',
      'http://127.0.0.1:99999/secret',
    ])('fails closed on malformed or zone-tagged network URLs: %s', url => {
      expect(() => sanitizeLocalAddressNode({ url })).toThrowError(REJECTED);
      expect(sanitizeLocalAddressText(`[open](${url})`, { unavailableLinkLabel: ' [blocked]' })).toBe('open [blocked]');
      expect(isLocalAddressUrl(url)).toBe(true);
      expect(redactLocalEndpointSpans(`visit ${url} now`, '[internal]')).toBe('visit [internal] now');
    });

    it('scrubs zone-tagged IPv6 URLs as a whole span in prose', () => {
      expect(sanitizeLocalAddressText('open http://[::1%25lo0]:8080/secret now', { internalFileLabel: '[F]' }))
        .toBe('open [F] now');
    });

    it.each([
      ['http://alice:secret@[::1]', '[F]'],
      ['ws://[::1]', '[F]'],
      ['ws://[0:0:0:0:0:0:0:1]', '[F]'],
      ['//[::1]', '[F]'],
      ['(ws://[::1]).', '([F]).'],
    ])('preserves closing IPv6 bracket while trimming prose punctuation so whole URL is masked: %s', (input, expected) => {
      const out = sanitizeLocalAddressText(input, { internalFileLabel: '[F]' });
      expect(out).toBe(expected);
      expect(out).not.toContain('alice');
      expect(out).not.toContain('secret');
    });

    it('keeps remote bracketed IPv6 URLs inside prose parentheses intact', () => {
      expect(sanitizeLocalAddressText('(see ws://[2001:db8::1]).')).toBe('(see ws://[2001:db8::1]).');
    });

    it.each([
      'http:/192.168.1.50:8800/s/1?viewToken=SINGLE_TOK',
      'http:/[fd00::1]:8800/s/1?viewToken=SINGLE_TOK',
      'http:\\192.168.1.50:8800/s/1?viewToken=SINGLE_TOK',
      'file:/etc/passwd',
    ])('redacts single-slash/backslash special-scheme private URLs: %s', url => {
      const out = redactLocalEndpointSpans(`open ${url} now`, '[internal]');
      expect(out).toBe('open [internal] now');
      expect(out).not.toContain('SINGLE_TOK');
    });

    it('keeps public single-slash special-scheme URLs untouched in redactLocalEndpointSpans', () => {
      expect(redactLocalEndpointSpans('open http:/example.com/path now', '[internal]'))
        .toBe('open http:/example.com/path now');
    });

    it.each([
      '0177.0.0.1:3000/?viewToken=OCTAL_SECRET',
      '127.1:3000/?viewToken=SHORT_SECRET',
      '2130706433:3000/?viewToken=INTEGER_SECRET',
      '0x7f000001:3000/?viewToken=HEX_SECRET',
    ])('recognizes canonical IPv4 shorthand in bare endpoints: %s', endpoint => {
      expect(redactLocalEndpointSpans(`see ${endpoint} now`, '[internal]'))
        .toBe('see [internal] now');
      expect(sanitizeLocalAddressText(`see ${endpoint} now`, { internalFileLabel: '[F]' }))
        .toBe('see [F] now');
    });

    it.each([
      '017700000001:3000/?viewToken=LONG_OCTAL',
      '0177:3000/?viewToken=OCTAL_SHORT',
      '127:3000/?viewToken=INT_SHORT',
      '0:3000/?viewToken=ZERO',
      '2130706433.:3000/?viewToken=ROOT_DOT',
      '0x7f000001.:3000/?viewToken=HEX_DOT',
    ])('recognizes single-part octal/short/root-dotted IPv4: %s', endpoint => {
      expect(redactLocalEndpointSpans(`see ${endpoint} now`, '[internal]'))
        .toBe('see [internal] now');
      expect(sanitizeLocalAddressText(`see ${endpoint} now`, { internalFileLabel: '[F]' }))
        .toBe('see [F] now');
    });

    it('leaves version numbers, build integers and public IPs intact as bare endpoints', () => {
      for (const value of [
        'version 1.2.3 is out',
        'version 10.2.3 is out',
        'version 172.16.0 is out',
        'version 192.168.1 is out',
        'version 127.1 is out',
        'build 12345',
        'port 3000',
        'v2.1.0',
        '1.2.3.4 is public',
      ]) {
        expect(redactLocalEndpointSpans(value, '[internal]'), value).toBe(value);
        expect(sanitizeLocalAddressText(value, { internalFileLabel: '[F]' }), value).toBe(value);
      }
    });

    it('keeps unrelated RFC1918 peers readable in prose but redacts them in endpoint spans', () => {
      const peer = 'see 10.20.30.41/api now';
      expect(sanitizeLocalAddressText(peer, { internalFileLabel: '[F]' })).toBe(peer);
      expect(redactLocalEndpointSpans(peer, '[internal]')).toBe('see [internal] now');
    });
  });

  describe('CommonMark reference definition leak prevention', () => {
    it('removes multi-line reference definitions without leaving the local destination line behind', () => {
      const input = 'See [plan][ref]\n\n[ref]:\n./internal-plan.md\n\nKeep this line';
      const out = sanitizeLocalAddressText(input, { unavailableLinkLabel: ' [blocked]' });
      expect(out).toContain('See plan [blocked]');
      expect(out).toContain('Keep this line');
      expect(out).not.toContain('./internal-plan.md');
      expect(out).not.toContain('[ref]:');
    });

    it('removes CRLF multi-line definitions along with continuation title lines', () => {
      const input = 'See [plan][ref]\r\n\r\n[ref]:\r\n  ./internal-plan.md\r\n  "secret title"\r\n\r\nKeep me';
      const out = sanitizeLocalAddressText(input, { unavailableLinkLabel: ' [blocked]' });
      expect(out).toContain('See plan [blocked]');
      expect(out).toContain('Keep me');
      expect(out).not.toContain('./internal-plan.md');
      expect(out).not.toContain('secret title');
    });

    it('removes blockquoted reference definitions (single-line and multi-line)', () => {
      const single = '> See [plan][ref]\n>\n> [ref]: ./internal-plan.md\n> Keep quote';
      const outSingle = sanitizeLocalAddressText(single, { unavailableLinkLabel: ' [blocked]' });
      expect(outSingle).toContain('> See plan [blocked]');
      expect(outSingle).toContain('> Keep quote');
      expect(outSingle).not.toContain('./internal-plan.md');

      const multi = '> See [plan][ref]\n>\n> [ref]:\n> ./internal-plan.md\n> Keep quote';
      const outMulti = sanitizeLocalAddressText(multi, { unavailableLinkLabel: ' [blocked]' });
      expect(outMulti).toContain('> See plan [blocked]');
      expect(outMulti).toContain('> Keep quote');
      expect(outMulti).not.toContain('./internal-plan.md');
    });

    it('removes reference definitions whose labels contain escaped closing brackets', () => {
      const input = String.raw`See [plan][a\]b]` + '\n\n' + String.raw`[a\]b]: ./internal-plan.md` + '\n\nKeep me';
      const out = sanitizeLocalAddressText(input, { unavailableLinkLabel: ' [blocked]' });
      expect(out).toContain('See plan [blocked]');
      expect(out).toContain('Keep me');
      expect(out).not.toContain('./internal-plan.md');
    });

    it('does not delete literal reference-like lines inside fenced code blocks', () => {
      const input = '```md\n[ref]: ./example-in-code.md\n```\n\nSee [plan][ref]\n\n[ref]: ./real-secret.md\n';
      const out = sanitizeLocalAddressText(input, { unavailableLinkLabel: ' [blocked]' });
      expect(out).toContain('[ref]: ./example-in-code.md');
      expect(out).not.toContain('./real-secret.md');
    });

    it.each([
      '- [ref]: ./internal-plan.md',
      '1. [ref]: ./internal-plan.md',
      '> - [ref]: ./internal-plan.md',
      '  - [ref]: ./internal-plan.md',
    ])('removes reference definitions inside list items: %s', def => {
      const input = `See [plan][ref]\n\n${def}\n\nKeep this line`;
      const out = sanitizeLocalAddressText(input, { unavailableLinkLabel: ' [blocked]' });
      expect(out).not.toContain('./internal-plan.md');
      expect(out).toContain('Keep this line');
    });

    it('removes multi-line list-item definitions together with their title', () => {
      const input = 'See [plan][ref]\n\n- [ref]:\n  ./internal-plan.md\n  "secret title"\n\nKeep this line';
      const out = sanitizeLocalAddressText(input, { unavailableLinkLabel: ' [blocked]' });
      expect(out).not.toContain('./internal-plan.md');
      expect(out).not.toContain('secret title');
      expect(out).toContain('Keep this line');
    });

    it('keeps reference-like lines inside list-item fenced code blocks', () => {
      const input = 'See [plan][ref]\n\n- ```md\n[ref]: ./code-in-list.md\n```\n\n[ref]: ./real-secret.md\n';
      const out = sanitizeLocalAddressText(input, { unavailableLinkLabel: ' [blocked]' });
      expect(out).toContain('[ref]: ./code-in-list.md');
      expect(out).not.toContain('./real-secret.md');
    });

    it.each([
      '- - [ref]: ./nested-bullet.md',
      '1. 1. [ref]: ./nested-ordered.md',
      '- - - [ref]: ./triple.md',
      '> - - [ref]: ./quote-nested.md',
      '- > [ref]: ./list-then-quote.md',
    ])('removes reference definitions in nested containers: %s', def => {
      const input = `See [plan][ref]\n\n${def}\n\nKeep this line`;
      const out = sanitizeLocalAddressText(input, { unavailableLinkLabel: ' [blocked]' });
      expect(out).not.toMatch(/nested-bullet|nested-ordered|triple|quote-nested|list-then-quote/);
      expect(out).toContain('Keep this line');
    });

    it.each([
      '>  [ref]: ./quote-two-space.md',
      '>   [ref]: ./quote-three-space.md',
      '> - >  [ref]: ./nested-quote.md',
      '- >  [ref]: ./list-then-quote.md',
      '>  - [ref]: ./quote-list-indented.md',
    ])('accepts extra whitespace after container markers: %s', def => {
      const input = `See [plan][ref]\n\n${def}\n\nKeep this line`;
      const out = sanitizeLocalAddressText(input, { unavailableLinkLabel: ' [blocked]' });
      expect(out).not.toMatch(/quote-two-space|quote-three-space|nested-quote|list-then-quote|quote-list-indented/);
      expect(out).toContain('Keep this line');
    });

    it('removes a definition whose label spans more than eight lines', () => {
      const label = Array.from({ length: 9 }, (_, i) => String.fromCharCode(97 + i)).join('\n');
      const input = `See [plan][${label}]\n\n[${label}]: ./nine-line-label.md\n\nKeep`;
      const out = sanitizeLocalAddressText(input, { unavailableLinkLabel: ' [blocked]' });
      expect(out).not.toContain('./nine-line-label.md');
      expect(out).toContain('Keep');
    });

    it('removes a definition with a title spanning more than eight lines', () => {
      const title = Array.from({ length: 10 }, (_, i) => `title line ${i}`).join('\n');
      const input = `See [plan][ref]\n\n[ref]: ./long-title-dest.md\n"${title}"\n\nKeep`;
      const out = sanitizeLocalAddressText(input, { unavailableLinkLabel: ' [blocked]' });
      expect(out).not.toContain('./long-title-dest.md');
      expect(out).not.toContain('title line 9');
      expect(out).toContain('Keep');
    });

    it('fails closed on an over-long single-line title beyond the scan budget', () => {
      const title = `${'x'.repeat(20_001)} LONG_TITLE_SECRET`;
      const input = `See [plan][ref]\n\n[ref]: ./dest.md\n"${title}"\n\nKeep`;
      const out = sanitizeLocalAddressText(input, { unavailableLinkLabel: ' [blocked]' });
      expect(out).not.toContain('LONG_TITLE_SECRET');
      expect(out).not.toContain('./dest.md');
      expect(out).toContain('Keep');
    });

    it('fails closed on an over-long multi-line title beyond the scan budget', () => {
      const title = Array.from({ length: 2_500 }, () => 'y'.repeat(10)).join('\n');
      const input = `See [plan][ref]\n\n[ref]: ./dest.md\n"${title}"\n\nKeep`;
      const out = sanitizeLocalAddressText(input, { unavailableLinkLabel: ' [blocked]' });
      expect(out).not.toContain('./dest.md');
      expect(out).not.toContain('yyyyyyyyyy');
      expect(out).toContain('Keep');
    });

    it('does not treat an escaped quote as the overflow title closer', () => {
      const title = `${'x'.repeat(20_001)}\n\\"\n./escaped-quote-tail.md\n`;
      const input = `See [plan][ref]\n\n[ref]: ./dest.md "${title}"\n\nKeep`;
      const out = sanitizeLocalAddressText(input, { unavailableLinkLabel: ' [blocked]' });
      expect(out).not.toContain('./escaped-quote-tail.md');
      expect(out).not.toContain('./dest.md');
      expect(out).toContain('Keep');
    });

    it('does not treat an escaped paren as the overflow title closer', () => {
      const title = `${'y'.repeat(20_001)}\n\\)\n./escaped-paren-tail.md\n`;
      const input = `See [plan][ref]\n\n[ref]: ./dest2.md (${title})\n\nKeep`;
      const out = sanitizeLocalAddressText(input, { unavailableLinkLabel: ' [blocked]' });
      expect(out).not.toContain('./escaped-paren-tail.md');
      expect(out).not.toContain('./dest2.md');
      expect(out).toContain('Keep');
    });

    it('preserves prose trailing on a title line that is not a valid title', () => {
      const input = 'See [plan][ref]\n\n[ref]: ./dest.md\n"title" PUBLIC_PARAGRAPH_MUST_SURVIVE\n\nKeep';
      const out = sanitizeLocalAddressText(input, { unavailableLinkLabel: ' [blocked]' });
      expect(out).toContain('PUBLIC_PARAGRAPH_MUST_SURVIVE');
      expect(out).not.toContain('./dest.md');
      expect(out).toContain('Keep');
    });

    it('keeps a paragraph immediately following a valid title', () => {
      const input = 'See [plan][ref]\n\n[ref]: ./a.md\n"title"\nPUBLIC_AFTER_TITLE';
      const out = sanitizeLocalAddressText(input, { unavailableLinkLabel: ' [blocked]' });
      expect(out).toContain('PUBLIC_AFTER_TITLE');
      expect(out).not.toContain('"title"');
      expect(out).not.toContain('./a.md');
    });

    it('keeps the paragraph immediately following a definition', () => {
      const input = 'See [plan][ref]\n\n[ref]: ./a.md\nbar paragraph\n';
      const out = sanitizeLocalAddressText(input, { unavailableLinkLabel: ' [blocked]' });
      expect(out).not.toContain('./a.md');
      expect(out).toContain('bar paragraph');
    });
  });

  describe('nested URL extraction stays linear on long unbroken tokens', () => {
    it('leaves a long public URL path intact without quadratic backtracking', () => {
      const url = 'http://example.com/' + 'a'.repeat(100_000);
      const started = Date.now();
      const out = sanitizeLocalAddressText(url, { internalFileLabel: '[F]' });
      expect(out).toBe(url);
      expect(Date.now() - started).toBeLessThan(2000);
    }, 30_000);
  });

  describe('empty hostPaths safety and bare *.localhost prose redaction', () => {
    it('does not generate a degenerate empty regex when HOME=/ and workspaceRoots is empty', () => {
      const source = [
        "const { prepareLocalAddressContent, sanitizeLocalAddressText } = await import('./src/im/lark/local-address-policy.js');",
        "const empty = sanitizeLocalAddressText('', { workspaceRoots: [] });",
        "const api = sanitizeLocalAddressText('GET /api/items', { workspaceRoots: [] });",
        "const malformed = prepareLocalAddressContent('{\"content\":\"safe', 'interactive', { workspaceRoots: [] });",
        "process.stdout.write('@@R@@' + JSON.stringify({ empty, api, malformed }));",
      ].join('\n');
      const res = spawnSyncTsEvalWithRepoImports(source, {
        cwd: process.cwd(),
        encoding: 'utf8',
        timeout: 90_000,
        env: { ...process.env, HOME: '/' },
      });
      expect(res.status, `child stderr: ${res.stderr}`).toBe(0);
      const match = /@@R@@(\{.*\})/.exec(res.stdout ?? '');
      expect(match, `missing result marker; stdout=${res.stdout}`).not.toBeNull();
      expect(JSON.parse(match![1]!)).toEqual({
        empty: '',
        api: 'GET /api/items',
        malformed: '{"content":"safe',
      });
    });

    it('masks bare *.localhost subdomains in prose while preserving look-alike public hosts', () => {
      expect(sanitizeLocalAddressText('check api.localhost:3000/debug now', { internalFileLabel: '[F]' }))
        .toBe('check [F] now');
      expect(sanitizeLocalAddressText('check a.b.localhost:8080/health', { internalFileLabel: '[F]' }))
        .toBe('check [F]');
      expect(sanitizeLocalAddressText('see localhost.evil.com and api.localhost.evil.com', { internalFileLabel: '[F]' }))
        .toBe('see localhost.evil.com and api.localhost.evil.com');
      expect(sanitizeLocalAddressText('https://www.example.com/.localhost/team', { internalFileLabel: '[F]' }))
        .toBe('https://www.example.com/.localhost/team');
    });
  });
});
