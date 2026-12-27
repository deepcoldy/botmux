import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  automateOpenPlatformSetup,
  BOT_BASELINE_APP_EVENTS,
  BOT_BASELINE_CALLBACKS,
  BOTMUX_REDIRECT_URL,
  createOpenPlatformApiClient,
  isAllowedFeishuAuthUrl,
  isAllowedOpenPlatformOrigin,
  LONG_CONNECTION_EVENT_MODE,
  parseSetCookie,
  prepareFeishuWebSession,
  readStoredCookiesFromSessionFile,
  withOpenPlatformAppLock,
  writeStoredCookiesToSessionFile,
  type StoredCookie,
} from '../src/setup/open-platform-automation.js';

const tempDirs: string[] = [];
const tempFiles: string[] = [];

afterEach(() => {
  while (tempFiles.length) {
    try {
      rmSync(tempFiles.pop()!, { force: true });
    } catch {
      // Ignore cleanup errors.
    }
  }
  while (tempDirs.length) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function sampleCookie(overrides: Partial<StoredCookie> = {}): StoredCookie {
  return {
    name: 'session',
    value: 'secret-session-token',
    domain: '.feishu.cn',
    path: '/',
    secure: true,
    httpOnly: true,
    hostOnly: false,
    expiresAt: Date.now() + 600_000,
    ...overrides,
  };
}

function abortablePendingFetch(init?: RequestInit): Promise<Response> {
  return new Promise<Response>((_resolve, reject) => {
    const signal = init?.signal;
    if (!signal) return;
    if (signal.aborted) {
      reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
      return;
    }
    signal.addEventListener(
      'abort',
      () => reject(signal.reason ?? new DOMException('Aborted', 'AbortError')),
      { once: true },
    );
  });
}

describe('Session cookie file atomic security', () => {
  it('creates new directories with 0o700 and session files with 0o600 without mutating existing parent permissions', () => {
    const sharedParent = makeTempDir('botmux-sec-shared-');
    if (process.platform !== 'win32') {
      chmodSync(sharedParent, 0o755);
    }

    const directFile = join(sharedParent, 'feishu-session.json');
    writeStoredCookiesToSessionFile(directFile, [sampleCookie()]);
    if (process.platform !== 'win32') {
      expect(statSync(sharedParent).mode & 0o777).toBe(0o755);
      expect(statSync(directFile).mode & 0o777).toBe(0o600);
    }

    const nestedDir = join(sharedParent, 'private-dir');
    const nestedFile = join(nestedDir, 'feishu-session.json');
    writeStoredCookiesToSessionFile(nestedFile, [sampleCookie()]);
    if (process.platform !== 'win32') {
      expect(statSync(nestedDir).mode & 0o777).toBe(0o700);
      expect(statSync(nestedFile).mode & 0o777).toBe(0o600);
    }
    expect(readStoredCookiesFromSessionFile(nestedFile)?.map(c => c.value)).toEqual(['secret-session-token']);
  });

  it('refuses to overwrite a symlink target and cleans up temporary files', () => {
    const dir = makeTempDir('botmux-sec-link-write-');
    const victimFile = join(dir, 'victim.txt');
    writeFileSync(victimFile, 'untouched-content', 'utf-8');
    const symlinkSession = join(dir, 'feishu-session.json');
    symlinkSync(victimFile, symlinkSession);

    expect(() => writeStoredCookiesToSessionFile(symlinkSession, [sampleCookie()])).toThrow(/symlink/i);
    expect(readFileSync(victimFile, 'utf-8')).toBe('untouched-content');
    const leftovers = readdirSync(dir).filter(name => name.endsWith('.tmp'));
    expect(leftovers).toEqual([]);
  });

  it('refuses to overwrite a directory target and leaves no temporary files behind', () => {
    const dir = makeTempDir('botmux-sec-dir-write-');
    const targetDir = join(dir, 'feishu-session.json');
    mkdirSync(targetDir);

    expect(() => writeStoredCookiesToSessionFile(targetDir, [sampleCookie()])).toThrow(/non-regular/i);
    const leftovers = readdirSync(dir).filter(name => name.endsWith('.tmp'));
    expect(leftovers).toEqual([]);
  });

  it('handles rapid back-to-back writes in the same millisecond with zero leftover temp files', () => {
    const dir = makeTempDir('botmux-sec-rapid-write-');
    const sessionFile = join(dir, 'feishu-session.json');
    for (let i = 0; i < 15; i += 1) {
      writeStoredCookiesToSessionFile(sessionFile, [sampleCookie({ value: `tok-${i}` })]);
    }
    expect(readStoredCookiesFromSessionFile(sessionFile)?.[0]?.value).toBe('tok-14');
    expect(readdirSync(dir).filter(name => name.endsWith('.tmp'))).toEqual([]);
  });

  it('refuses to read cookies through a symlink (O_NOFOLLOW)', () => {
    const dir = makeTempDir('botmux-sec-symlink-read-');
    const realFile = join(dir, 'real.json');
    writeStoredCookiesToSessionFile(realFile, [sampleCookie()]);
    const symlinkFile = join(dir, 'link.json');
    symlinkSync(realFile, symlinkFile);

    expect(readStoredCookiesFromSessionFile(realFile)).toHaveLength(1);
    expect(readStoredCookiesFromSessionFile(symlinkFile)).toBeNull();
  });

  it('refuses to read directories or FIFOs without hanging', () => {
    const dir = makeTempDir('botmux-sec-special-read-');
    expect(readStoredCookiesFromSessionFile(dir)).toBeNull();

    if (process.platform !== 'win32') {
      const fifoPath = join(dir, 'session.fifo');
      const mkfifo = spawnSync('mkfifo', [fifoPath]);
      if (mkfifo.status === 0) {
        const started = Date.now();
        expect(readStoredCookiesFromSessionFile(fifoPath)).toBeNull();
        expect(Date.now() - started).toBeLessThan(1_000);
      }
    }
  });
});

describe('Open platform origin allowlist, redirect hardening, and RFC 6265 cookie isolation', () => {
  it('validates official Open Platform origins strictly', () => {
    expect(isAllowedOpenPlatformOrigin('https://open.feishu.cn')).toBe(true);
    expect(isAllowedOpenPlatformOrigin('https://open.feishu.cn/app/cli_x/auth')).toBe(true);
    expect(isAllowedOpenPlatformOrigin('https://open.larkoffice.com')).toBe(true);
    expect(isAllowedOpenPlatformOrigin('https://open.larksuite.com/app')).toBe(true);
    expect(isAllowedOpenPlatformOrigin('https://open.feishu.cn:443/app')).toBe(true);
    expect(isAllowedOpenPlatformOrigin(new URL('https://open.larkoffice.com/app'))).toBe(true);

    expect(isAllowedOpenPlatformOrigin('http://open.feishu.cn')).toBe(false);
    expect(isAllowedOpenPlatformOrigin('https://open.feishu.cn:8443')).toBe(false);
    expect(isAllowedOpenPlatformOrigin('https://accounts.feishu.cn')).toBe(false);
    expect(isAllowedOpenPlatformOrigin('https://ask.feishu.cn')).toBe(false);
    expect(isAllowedOpenPlatformOrigin('https://open.feishu.cn.evil.com')).toBe(false);
    expect(isAllowedOpenPlatformOrigin('https://evil-open.feishu.cn')).toBe(false);
    expect(isAllowedOpenPlatformOrigin('https://user:pass@open.feishu.cn')).toBe(false);
    expect(isAllowedOpenPlatformOrigin('javascript:alert(1)')).toBe(false);
    expect(isAllowedOpenPlatformOrigin('')).toBe(false);
  });

  it('validates official Feishu/Lark auth URLs strictly', () => {
    expect(isAllowedFeishuAuthUrl('https://accounts.feishu.cn/cross-login')).toBe(true);
    expect(isAllowedFeishuAuthUrl('https://ask.feishu.cn/')).toBe(true);
    expect(isAllowedFeishuAuthUrl('https://open.feishu.cn/app')).toBe(true);
    expect(isAllowedFeishuAuthUrl('https://open.larkoffice.com/app/cli_x/auth')).toBe(true);
    expect(isAllowedFeishuAuthUrl('https://passport.larksuite.com/login')).toBe(true);
    expect(isAllowedFeishuAuthUrl('https://tenant.feishu.cn/sso')).toBe(true);
    expect(isAllowedFeishuAuthUrl('https://feishu.cn/')).toBe(true);

    expect(isAllowedFeishuAuthUrl('http://accounts.feishu.cn/cross-login')).toBe(false);
    expect(isAllowedFeishuAuthUrl('https://evilfeishu.cn/cross-login')).toBe(false);
    expect(isAllowedFeishuAuthUrl('https://accounts.feishu.cn.evil.com/cross-login')).toBe(false);
    expect(isAllowedFeishuAuthUrl('https://accounts.feishu.cn:8443/cross-login')).toBe(false);
    expect(isAllowedFeishuAuthUrl('https://user@accounts.feishu.cn/cross-login')).toBe(false);
    expect(isAllowedFeishuAuthUrl('https://127.0.0.1/')).toBe(false);
    expect(isAllowedFeishuAuthUrl('data:text/html,ok')).toBe(false);
    expect(isAllowedFeishuAuthUrl('not-a-url')).toBe(false);
  });

  it('rejects untrusted crossLoginUri during QR login without sending any request to it', async () => {
    const dir = makeTempDir('botmux-sec-cross-login-');
    const sessionFile = join(dir, 'feishu-session.json');
    const seenUrls: string[] = [];
    const fetchImpl = (async (url: string | URL | Request) => {
      const href = String(url);
      seenUrls.push(href);
      if (href.includes('/accounts/qrlogin/init')) {
        return Response.json(
          { code: 0, data: { step_info: { token: 'qr-tok' } } },
          { headers: { 'x-flow-key': 'fk-1' } },
        );
      }
      if (href.includes('/accounts/qrlogin/polling')) {
        return Response.json({
          code: 0,
          data: {
            next_step: 'enter_app',
            step_info: { status: 1, cross_login_uri: 'https://evil.example/steal-session' },
          },
        });
      }
      throw new Error(`unexpected fetch to ${href}`);
    }) as typeof fetch;

    const result = await prepareFeishuWebSession({
      sessionFilePath: sessionFile,
      disableBytedcliFallback: true,
      fetchImpl,
      pollIntervalMs: 0,
      maxWaitMs: 1_000,
      onQrCode: () => {},
    });

    expect(result).toMatchObject({ ok: false, reason: 'login_failed' });
    expect(seenUrls.some(u => u.includes('evil.example'))).toBe(false);
  });

  it('blocks HTTPS-to-HTTP downgrade and untrusted external redirects without leaking cookies', async () => {
    const seen: string[] = [];
    const downgradeFetch = (async (url: string | URL | Request) => {
      const href = String(url);
      seen.push(href);
      if (href === 'https://open.feishu.cn/app') {
        return new Response('', {
          status: 302,
          headers: { location: 'http://open.feishu.cn/app' },
        });
      }
      throw new Error(`must not follow downgraded redirect: ${href}`);
    }) as typeof fetch;

    const downgradeResult = await createOpenPlatformApiClient([sampleCookie()], { fetchImpl: downgradeFetch });
    expect(downgradeResult).toMatchObject({ ok: false, reason: 'network' });
    expect(seen).toEqual(['https://open.feishu.cn/app']);

    const seenExternal: string[] = [];
    const externalFetch = (async (url: string | URL | Request) => {
      const href = String(url);
      seenExternal.push(href);
      if (href === 'https://open.feishu.cn/app') {
        return new Response('', {
          status: 302,
          headers: { location: 'https://attacker.example/harvest' },
        });
      }
      throw new Error(`must not follow untrusted redirect: ${href}`);
    }) as typeof fetch;

    const externalResult = await createOpenPlatformApiClient([sampleCookie()], { fetchImpl: externalFetch });
    expect(externalResult).toMatchObject({ ok: false, reason: 'network' });
    expect(seenExternal).toEqual(['https://open.feishu.cn/app']);
  });

  it('refuses non-Open-Platform final origins even within official Feishu domains when CSRF is injected', async () => {
    const dir = makeTempDir('botmux-sec-non-open-origin-');
    const sessionFile = join(dir, 'feishu-session.json');
    writeStoredCookiesToSessionFile(sessionFile, [sampleCookie()]);
    const calls: string[] = [];

    const fetchImpl = (async (url: string | URL | Request) => {
      const href = String(url);
      calls.push(href);
      if (href === 'https://ask.feishu.cn/') return new Response('ask home', { status: 200 });
      if (href === 'https://open.feishu.cn/app' || href === 'https://open.feishu.cn/app/cli_x/auth') {
        return new Response('', {
          status: 302,
          headers: { location: 'https://ask.feishu.cn/spoofed-console' },
        });
      }
      if (href === 'https://ask.feishu.cn/spoofed-console') {
        return new Response('<script>window.csrfToken="spoofed_csrf"</script>', { status: 200 });
      }
      throw new Error(`must not call API on non-open-platform origin: ${href}`);
    }) as typeof fetch;

    const clientResult = await createOpenPlatformApiClient([sampleCookie()], { fetchImpl });
    expect(clientResult).toMatchObject({ ok: false, reason: 'network' });

    const autoResult = await automateOpenPlatformSetup({
      appId: 'cli_x',
      sessionFilePath: sessionFile,
      disableQrLogin: true,
      disableBytedcliFallback: true,
      fetchImpl,
    });
    expect(autoResult).toMatchObject({ ok: false, reason: 'network' });
    expect(calls.some(u => u.includes('/developers/v1/'))).toBe(false);
  });

  it('strips sensitive headers on cross-origin redirects and converts 301/302/303 POST to GET without body/content-type', async () => {
    for (const status of [301, 302, 303] as const) {
      const recorded: Array<{ url: string; method: string; headers: Headers; body: unknown }> = [];
      const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
        const href = String(url);
        recorded.push({
          url: href,
          method: (init?.method ?? 'GET').toUpperCase(),
          headers: new Headers(init?.headers),
          body: init?.body,
        });
        if (href === 'https://open.feishu.cn/app') {
          return new Response('<script>window.csrfToken="csrf-secret-123"</script>', { status: 200 });
        }
        if (href === 'https://open.feishu.cn/developers/v1/write') {
          return new Response('', {
            status,
            headers: { location: 'https://open.larkoffice.com/developers/v1/redirected' },
          });
        }
        if (href === 'https://open.larkoffice.com/developers/v1/redirected') {
          return Response.json({ code: 0, data: { ok: true } });
        }
        throw new Error(`unexpected url: ${href}`);
      }) as typeof fetch;

      const clientRes = await createOpenPlatformApiClient([sampleCookie()], { fetchImpl });
      expect(clientRes.ok).toBe(true);
      if (!clientRes.ok) continue;

      await clientRes.client.postJson('/developers/v1/write', { sensitive: 'payload' });

      const firstHop = recorded.find(r => r.url === 'https://open.feishu.cn/developers/v1/write');
      const secondHop = recorded.find(r => r.url === 'https://open.larkoffice.com/developers/v1/redirected');
      expect(firstHop?.method).toBe('POST');
      expect(firstHop?.headers.get('x-csrf-token')).toBe('csrf-secret-123');
      expect(firstHop?.headers.get('content-type')).toBe('application/json');
      expect(firstHop?.headers.get('cookie')).toContain('session=secret-session-token');

      expect(secondHop).toBeDefined();
      expect(secondHop!.method).toBe('GET');
      expect(secondHop!.body).toBeUndefined();
      expect(secondHop!.headers.get('content-type')).toBeNull();
      expect(secondHop!.headers.get('x-csrf-token')).toBeNull();
      expect(secondHop!.headers.get('x-flow-key')).toBeNull();
      expect(secondHop!.headers.get('authorization')).toBeNull();
      expect(secondHop!.headers.get('origin')).toBeNull();
      expect(secondHop!.headers.get('referer')).toBeNull();
      expect(secondHop!.headers.get('cookie')).toBeNull();
    }
  });

  it('strips x-flow-key and sensitive headers on cross-origin 307 redirect while preserving POST method', async () => {
    const recorded: Array<{ url: string; method: string; headers: Headers; body: unknown }> = [];
    const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
      const href = String(url);
      recorded.push({
        url: href,
        method: (init?.method ?? 'GET').toUpperCase(),
        headers: new Headers(init?.headers),
        body: init?.body,
      });
      if (href.includes('/accounts/qrlogin/init')) {
        return Response.json(
          { code: 0, data: { step_info: { token: 'qr-tok' } } },
          { headers: { 'x-flow-key': 'secret-flow-key' } },
        );
      }
      if (href.startsWith('https://accounts.feishu.cn/accounts/qrlogin/polling')) {
        return new Response('', {
          status: 307,
          headers: { location: 'https://accounts.larkoffice.com/accounts/qrlogin/polling' },
        });
      }
      if (href === 'https://accounts.larkoffice.com/accounts/qrlogin/polling') {
        return Response.json({ code: 0, data: { next_step: null, step_info: { status: 5 } } });
      }
      throw new Error(`unexpected url: ${href}`);
    }) as typeof fetch;

    const dir = makeTempDir('botmux-sec-307-');
    const result = await prepareFeishuWebSession({
      sessionFilePath: join(dir, 'feishu-session.json'),
      disableBytedcliFallback: true,
      fetchImpl,
      pollIntervalMs: 0,
      maxWaitMs: 1_000,
      onQrCode: () => {},
    });

    expect(result).toMatchObject({ ok: false, reason: 'qr_expired' });
    const crossHop = recorded.find(r => r.url === 'https://accounts.larkoffice.com/accounts/qrlogin/polling');
    expect(crossHop).toBeDefined();
    expect(crossHop!.method).toBe('POST');
    expect(crossHop!.headers.get('x-flow-key')).toBeNull();
    expect(crossHop!.headers.get('cookie')).toBeNull();
    expect(crossHop!.headers.get('origin')).toBeNull();
    expect(crossHop!.headers.get('referer')).toBeNull();
  });

  it('enforces RFC 6265 §5.3 domain matching and public-suffix rejection in parseSetCookie', () => {
    const parent = parseSetCookie(
      'https://accounts.feishu.cn/cross-login',
      'session=ok; Domain=.feishu.cn; Path=/; Secure; HttpOnly',
    );
    expect(parent).toMatchObject({
      name: 'session',
      value: 'ok',
      domain: 'feishu.cn',
      hostOnly: false,
      secure: true,
      httpOnly: true,
    });

    const exact = parseSetCookie(
      'https://accounts.feishu.cn/cross-login',
      'exact=1; Domain=accounts.feishu.cn; Path=/',
    );
    expect(exact).toMatchObject({ domain: 'accounts.feishu.cn', hostOnly: false });

    const hostOnly = parseSetCookie('https://accounts.feishu.cn/cross-login', 'ho=1; Path=/');
    expect(hostOnly).toMatchObject({ domain: 'accounts.feishu.cn', hostOnly: true });

    // Cross-domain cookie poisoning must be rejected.
    expect(parseSetCookie('https://accounts.feishu.cn/cross-login', 'p=1; Domain=.larkoffice.com')).toBeNull();
    expect(parseSetCookie('https://accounts.feishu.cn/cross-login', 'p=1; Domain=open.feishu.cn')).toBeNull();
    expect(parseSetCookie('https://accounts.feishu.cn/cross-login', 'p=1; Domain=evil.com')).toBeNull();
    expect(parseSetCookie('https://accounts.feishu.cn/cross-login', 'p=1; Domain=evilfeishu.cn')).toBeNull();

    // Single-label TLDs, public suffixes, and malformed domains must be rejected.
    expect(parseSetCookie('https://accounts.feishu.cn/cross-login', 'p=1; Domain=.cn')).toBeNull();
    expect(parseSetCookie('https://accounts.feishu.cn/cross-login', 'p=1; Domain=cn')).toBeNull();
    expect(parseSetCookie('https://open.larkoffice.com/app', 'p=1; Domain=.com')).toBeNull();
    expect(parseSetCookie('https://foo.com.cn/app', 'p=1; Domain=.com.cn')).toBeNull();
    expect(parseSetCookie('https://foo.co.uk/app', 'p=1; Domain=.co.uk')).toBeNull();
    expect(parseSetCookie('https://accounts.feishu.cn/cross-login', 'p=1; Domain=..feishu.cn')).toBeNull();
    expect(parseSetCookie('https://accounts.feishu.cn/cross-login', 'p=1; Domain=feishu.cn.')).toBeNull();
  });

  it('drops poisoned cross-domain Set-Cookie headers during QR login before persisting session', async () => {
    const dir = makeTempDir('botmux-sec-cookie-poison-');
    const sessionFile = join(dir, 'feishu-session.json');
    const fetchImpl = (async (url: string | URL | Request) => {
      const href = String(url);
      if (href.includes('/accounts/qrlogin/init')) {
        return Response.json(
          { code: 0, data: { step_info: { token: 'qr-tok' } } },
          { headers: { 'x-flow-key': 'fk-poison' } },
        );
      }
      if (href.includes('/accounts/qrlogin/polling')) {
        return Response.json({
          code: 0,
          data: {
            next_step: 'enter_app',
            step_info: { status: 1, cross_login_uri: 'https://accounts.feishu.cn/cross-login' },
          },
        });
      }
      if (href === 'https://accounts.feishu.cn/cross-login') {
        const headers = new Headers({ location: 'https://ask.feishu.cn/' });
        headers.append('set-cookie', 'session=good; Domain=.feishu.cn; Path=/; Secure; HttpOnly');
        headers.append('set-cookie', 'poison_lark=bad; Domain=.larkoffice.com; Path=/; Secure');
        headers.append('set-cookie', 'poison_tld=bad; Domain=.cn; Path=/; Secure');
        return new Response('', { status: 302, headers });
      }
      if (href === 'https://ask.feishu.cn/') return new Response('ask home', { status: 200 });
      throw new Error(`unexpected url: ${href}`);
    }) as typeof fetch;

    const res = await prepareFeishuWebSession({
      sessionFilePath: sessionFile,
      disableBytedcliFallback: true,
      fetchImpl,
      pollIntervalMs: 0,
      maxWaitMs: 1_000,
      onQrCode: () => {},
    });

    expect(res.ok).toBe(true);
    const saved = readStoredCookiesFromSessionFile(sessionFile) ?? [];
    expect(saved.map(c => c.name)).toEqual(['session']);
    expect(saved[0]?.domain).toBe('feishu.cn');
  });
});

describe('AbortSignal propagation and QR login timeout cleanup', () => {
  it('propagates AbortSignal into validateFeishuWebSession and aborts without falling through to QR login', async () => {
    const dir = makeTempDir('botmux-sec-abort-validate-');
    const sessionFile = join(dir, 'feishu-session.json');
    writeStoredCookiesToSessionFile(sessionFile, [sampleCookie()]);
    const controller = new AbortController();
    const seenUrls: string[] = [];

    const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
      const href = String(url);
      seenUrls.push(href);
      if (href === 'https://ask.feishu.cn/') {
        setTimeout(() => controller.abort(new DOMException('Cancelled', 'AbortError')), 20);
        return abortablePendingFetch(init);
      }
      throw new Error(`must not fall through to ${href}`);
    }) as typeof fetch;

    const started = Date.now();
    const result = await prepareFeishuWebSession({
      sessionFilePath: sessionFile,
      disableBytedcliFallback: true,
      fetchImpl,
      signal: controller.signal,
      onQrCode: () => {
        throw new Error('QR login must not start after abort');
      },
    });

    expect(result).toMatchObject({ ok: false, reason: 'aborted' });
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(seenUrls).toEqual(['https://ask.feishu.cn/']);
  });

  it('propagates AbortSignal into fetchTextWithUrl for createOpenPlatformApiClient and automateOpenPlatformSetup', async () => {
    const clientController = new AbortController();
    const clientFetch = (async (url: string | URL | Request, init?: RequestInit) => {
      if (String(url) === 'https://open.feishu.cn/app') {
        setTimeout(() => clientController.abort(new DOMException('Cancelled', 'AbortError')), 20);
        return abortablePendingFetch(init);
      }
      throw new Error(`unexpected url: ${String(url)}`);
    }) as typeof fetch;

    const clientStarted = Date.now();
    const clientRes = await createOpenPlatformApiClient([sampleCookie()], {
      fetchImpl: clientFetch,
      signal: clientController.signal,
    });
    expect(clientRes.ok).toBe(false);
    expect(Date.now() - clientStarted).toBeLessThan(1_000);

    const dir = makeTempDir('botmux-sec-abort-auto-');
    const sessionFile = join(dir, 'feishu-session.json');
    writeStoredCookiesToSessionFile(sessionFile, [sampleCookie()]);
    const autoController = new AbortController();
    const autoFetch = (async (url: string | URL | Request, init?: RequestInit) => {
      const href = String(url);
      if (href === 'https://ask.feishu.cn/') return new Response('ask home', { status: 200 });
      if (href === 'https://open.feishu.cn/app/cli_abort_page/auth') {
        setTimeout(() => autoController.abort(new DOMException('Cancelled', 'AbortError')), 20);
        return abortablePendingFetch(init);
      }
      throw new Error(`unexpected url: ${href}`);
    }) as typeof fetch;

    const autoStarted = Date.now();
    const autoRes = await automateOpenPlatformSetup({
      appId: 'cli_abort_page',
      sessionFilePath: sessionFile,
      disableQrLogin: true,
      disableBytedcliFallback: true,
      fetchImpl: autoFetch,
      signal: autoController.signal,
    });
    expect(autoRes).toMatchObject({ ok: false, reason: 'aborted' });
    expect(Date.now() - autoStarted).toBeLessThan(1_000);
  });

  it('propagates AbortSignal into settleCommittedVersionReview and exits review settle sleep immediately', async () => {
    const dir = makeTempDir('botmux-sec-abort-review-');
    const sessionFile = join(dir, 'feishu-session.json');
    writeStoredCookiesToSessionFile(sessionFile, [sampleCookie()]);
    const controller = new AbortController();
    let versionListCalls = 0;

    const fetchImpl = (async (url: string | URL | Request) => {
      const href = String(url);
      if (href === 'https://ask.feishu.cn/') return new Response('ask home', { status: 200 });
      if (href === 'https://open.feishu.cn/app/cli_review_abort/auth') {
        return new Response('<script>window.csrfToken="csrf_rev"</script>', { status: 200 });
      }
      if (href.endsWith('/developers/v1/safe_setting/cli_review_abort')) {
        return Response.json({
          code: 0,
          data: { allowRefreshToken: false, redirectURL: [BOTMUX_REDIRECT_URL], ipWhiteList: [], safeServerDomain: [] },
        });
      }
      if (href.endsWith('/developers/v1/scope/all/cli_review_abort')) {
        return Response.json({ code: 0, data: { appScopeList: [{ id: '1', name: 'im:message' }] } });
      }
      if (href.endsWith('/developers/v1/privilege/all/cli_review_abort')) {
        return Response.json({ code: 0, data: { privileges: [], scopeBiz: [] } });
      }
      if (href.endsWith('/developers/v1/event/cli_review_abort')) {
        return Response.json({
          code: 0,
          data: { eventMode: LONG_CONNECTION_EVENT_MODE, appEvents: [...BOT_BASELINE_APP_EVENTS], userEvents: [] },
        });
      }
      if (href.endsWith('/developers/v1/callback/cli_review_abort')) {
        return Response.json({
          code: 0,
          data: { callbackMode: LONG_CONNECTION_EVENT_MODE, callbacks: [...BOT_BASELINE_CALLBACKS] },
        });
      }
      if (href.endsWith('/developers/v1/visible/online/cli_review_abort')) {
        return Response.json({
          code: 0,
          data: {
            whiteList: { isAll: 0, members: [], departments: [], groups: [] },
            blackList: { isAll: 0, members: [], departments: [], groups: [] },
          },
        });
      }
      if (href.endsWith('/developers/v1/app_version/list/cli_review_abort')) {
        versionListCalls += 1;
        if (versionListCalls === 1) {
          return Response.json({ code: 0, data: { versions: [] } });
        }
        // First readback after commit reports in-review; abort shortly after entering settle sleep.
        setTimeout(() => controller.abort(new DOMException('Cancelled', 'AbortError')), 25);
        return Response.json({
          code: 0,
          data: { versions: [{ versionId: 'v-rev-1', appVersion: '0.0.1', versionStatus: 1 }] },
        });
      }
      if (href.endsWith('/developers/v1/app_version/create/cli_review_abort')) {
        return Response.json({ code: 0, data: { versionId: 'v-rev-1' } });
      }
      if (href.endsWith('/developers/v1/approval_nodes/get/cli_review_abort')) {
        return Response.json({ code: 0, data: { applyInstanceInfo: { applyNodes: [] } } });
      }
      return Response.json({ code: 0, data: {} });
    }) as typeof fetch;

    const started = Date.now();
    const result = await automateOpenPlatformSetup({
      appId: 'cli_review_abort',
      sessionFilePath: sessionFile,
      disableQrLogin: true,
      disableBytedcliFallback: true,
      scopeManifest: { scopes: { tenant: ['im:message'], user: [] } },
      reviewSettleDelaysMs: [10_000],
      fetchImpl,
      signal: controller.signal,
    });

    expect(Date.now() - started).toBeLessThan(1_000);
    expect(result).toMatchObject({ ok: true, versionId: 'v-rev-1', versionPendingReview: true });
    // Must not have performed a third version-list poll after abort.
    expect(versionListCalls).toBe(2);
  });

  it('cancels queued waiters in withOpenPlatformAppLock immediately without breaking mutual exclusion for later callers', async () => {
    const appId = `cli_queue_abort_${randomUUID().slice(0, 8)}`;
    let releaseFirst!: () => void;
    let firstEntered!: () => void;
    const firstIsRunning = new Promise<void>(resolve => { firstEntered = resolve; });
    const firstDone = new Promise<void>(resolve => { releaseFirst = resolve; });
    const events: string[] = [];

    const first = withOpenPlatformAppLock(appId, async () => {
      events.push('first:start');
      firstEntered();
      await firstDone;
      events.push('first:end');
    });

    await firstIsRunning;

    const waiterBController = new AbortController();
    const waiterBFn = vi.fn(async () => {
      events.push('second:ran');
    });
    const waiterB = withOpenPlatformAppLock(appId, waiterBFn, { signal: waiterBController.signal });

    const waiterC = withOpenPlatformAppLock(appId, async () => {
      events.push('third:start');
    });

    const started = Date.now();
    setTimeout(() => waiterBController.abort(new DOMException('Cancelled', 'AbortError')), 20);
    await expect(waiterB).rejects.toThrow(/取消|abort/i);
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(waiterBFn).not.toHaveBeenCalled();

    // First holder is still active, so third waiter must NOT have started yet.
    expect(events).toEqual(['first:start']);

    releaseFirst();
    await Promise.all([first, waiterC]);
    expect(events).toEqual(['first:start', 'first:end', 'third:start']);
  });

  it('forwards AbortSignal to withFileLock inside withOpenPlatformAppLock instead of waiting 120s', async () => {
    const appId = `cli_filelock_abort_${randomUUID().slice(0, 8)}`;
    const lockDir = join(homedir(), '.botmux', 'data', 'locks');
    mkdirSync(lockDir, { recursive: true });
    const lockPath = join(lockDir, `open-platform-${appId}.lock`);
    writeFileSync(lockPath, String(process.pid), 'utf-8');
    tempFiles.push(lockPath);

    const controller = new AbortController();
    const fn = vi.fn(async () => 'should-not-run');
    setTimeout(() => controller.abort(new DOMException('Cancelled', 'AbortError')), 30);

    const started = Date.now();
    await expect(withOpenPlatformAppLock(appId, fn, { signal: controller.signal })).rejects.toThrow();
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(fn).not.toHaveBeenCalled();
  });

  it('aborts hung initFeishuQrLogin, pollFeishuQrLogin, and crossLoginUri requests once maxWaitMs elapses', async () => {
    for (const hangStage of ['init', 'polling', 'cross_login'] as const) {
      const dir = makeTempDir(`botmux-sec-qr-timeout-${hangStage}-`);
      const sessionFile = join(dir, 'feishu-session.json');
      let observedSignal: AbortSignal | undefined;

      const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
        const href = String(url);
        if (href.includes('/accounts/qrlogin/init')) {
          if (hangStage === 'init') {
            observedSignal = init?.signal ?? undefined;
            return abortablePendingFetch(init);
          }
          return Response.json(
            { code: 0, data: { step_info: { token: 'qr-tok' } } },
            { headers: { 'x-flow-key': 'fk-timeout' } },
          );
        }
        if (href.includes('/accounts/qrlogin/polling')) {
          if (hangStage === 'polling') {
            observedSignal = init?.signal ?? undefined;
            return abortablePendingFetch(init);
          }
          return Response.json({
            code: 0,
            data: {
              next_step: 'enter_app',
              step_info: { status: 1, cross_login_uri: 'https://accounts.feishu.cn/cross-login' },
            },
          });
        }
        if (href === 'https://accounts.feishu.cn/cross-login') {
          observedSignal = init?.signal ?? undefined;
          return abortablePendingFetch(init);
        }
        throw new Error(`unexpected url: ${href}`);
      }) as typeof fetch;

      const started = Date.now();
      const result = await prepareFeishuWebSession({
        sessionFilePath: sessionFile,
        disableBytedcliFallback: true,
        fetchImpl,
        pollIntervalMs: 0,
        maxWaitMs: 60,
        onQrCode: () => {},
      });

      expect(result).toMatchObject({ ok: false, reason: 'timeout' });
      expect(observedSignal?.aborted).toBe(true);
      expect(Date.now() - started).toBeLessThan(1_500);
    }
  });

  it('distinguishes external AbortSignal cancellation from internal maxWaitMs timeout during QR login', async () => {
    const dir = makeTempDir('botmux-sec-qr-ext-abort-');
    const sessionFile = join(dir, 'feishu-session.json');
    const controller = new AbortController();

    const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
      const href = String(url);
      if (href.includes('/accounts/qrlogin/init')) {
        return Response.json(
          { code: 0, data: { step_info: { token: 'qr-tok' } } },
          { headers: { 'x-flow-key': 'fk-ext' } },
        );
      }
      if (href.includes('/accounts/qrlogin/polling')) {
        setTimeout(() => controller.abort(new DOMException('User cancelled', 'AbortError')), 25);
        return abortablePendingFetch(init);
      }
      throw new Error(`unexpected url: ${href}`);
    }) as typeof fetch;

    const started = Date.now();
    const result = await prepareFeishuWebSession({
      sessionFilePath: sessionFile,
      disableBytedcliFallback: true,
      fetchImpl,
      pollIntervalMs: 0,
      maxWaitMs: 10_000,
      signal: controller.signal,
      onQrCode: () => {},
    });

    expect(result).toMatchObject({ ok: false, reason: 'aborted' });
    expect(Date.now() - started).toBeLessThan(1_000);
  });
});
