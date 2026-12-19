import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { defaultBudgetPolicy } from '../src/config.js';
import {
  assertLoopbackBindHost,
  atomicWriteFile,
  isAllowedLoopbackHostHeader,
  isAllowedLoopbackOrigin,
  readTokenFileStrict,
  resolveSafePath,
  safeJsonParse,
  scrubText,
  timingSafeTokenEqual,
  toSlug,
  validateGitSha,
} from '../src/security.js';
import { createCognitionServer } from '../src/server.js';
import { validateLlmBaseUrl } from '../src/compiler-drivers.js';
import { parseSafeFrontmatter } from '../src/wiki-ops.js';
import type { PluginConfig } from '../src/types.js';

function rawHttp(opts: {
  port: number;
  method: string;
  path: string;
  headers?: Record<string, string>;
  body?: string;
}): Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: string }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        hostname: '127.0.0.1',
        port: opts.port,
        method: opts.method,
        path: opts.path,
        headers: opts.headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8'),
          });
        });
      },
    );
    req.on('error', reject);
    if (opts.body !== undefined) req.write(opts.body);
    req.end();
  });
}

describe('security primitives and HTTP auth boundaries', () => {
  let tmp: string;

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), 'cog-sec-'));
  });

  afterEach(() => {
    rmSync(tmp, { recursive: true, force: true });
  });

  it('rejects non-127.0.0.1 bind hosts', () => {
    expect(assertLoopbackBindHost('127.0.0.1')).toBe('127.0.0.1');
    for (const bad of ['0.0.0.0', '::', '::1', 'localhost', '192.168.1.10', '']) {
      expect(() => assertLoopbackBindHost(bad)).toThrow();
    }
  });

  it('enforces O_NOFOLLOW, regular file, and 0600 permissions on token files', () => {
    const good = join(tmp, 'good.token');
    writeFileSync(good, 'super-secret-token-value\n', { mode: 0o600 });
    expect(readTokenFileStrict(good)).toBe('super-secret-token-value');

    const link = join(tmp, 'link.token');
    symlinkSync(good, link);
    expect(() => readTokenFileStrict(link)).toThrow(/symbolic link|symlink/i);

    const open = join(tmp, 'open.token');
    writeFileSync(open, 'leaked-token\n', { mode: 0o644 });
    chmodSync(open, 0o644);
    expect(() => readTokenFileStrict(open)).toThrow(/group or others|0600/i);

    const groupRead = join(tmp, 'group.token');
    writeFileSync(groupRead, 'leaked-token\n', { mode: 0o640 });
    chmodSync(groupRead, 0o640);
    expect(() => readTokenFileStrict(groupRead)).toThrow(/group or others|0600/i);

    const dir = join(tmp, 'dir.token');
    mkdirSync(dir);
    expect(() => readTokenFileStrict(dir)).toThrow(/regular file/i);

    const missing = join(tmp, 'missing.token');
    expect(() => readTokenFileStrict(missing)).toThrow(/does not exist|missing/i);
  });

  it('compares tokens safely regardless of length', () => {
    expect(timingSafeTokenEqual('abc123', 'abc123')).toBe(true);
    expect(timingSafeTokenEqual('abc123', 'abc124')).toBe(false);
    expect(timingSafeTokenEqual('short', 'much-longer-secret-token')).toBe(false);
    expect(timingSafeTokenEqual('', '')).toBe(false);
    expect(timingSafeTokenEqual(undefined, 'abc')).toBe(false);
  });

  it('rejects prototype pollution keys and deeply nested JSON', () => {
    expect(() => safeJsonParse('{"__proto__":{"polluted":true}}')).toThrow(/Forbidden property/);
    expect(() => safeJsonParse('{"constructor":{"prototype":{"a":1}}}')).toThrow(/Forbidden property/);
    expect(() => safeJsonParse('{"nested":{"prototype":{"b":2}}}')).toThrow(/Forbidden property/);
    expect(({} as { polluted?: boolean }).polluted).toBeUndefined();

    const deep = '['.repeat(80) + '1' + ']'.repeat(80);
    expect(() => safeJsonParse(deep)).toThrow(/depth/i);
  });

  it('blocks YAML anchors/aliases and oversized frontmatter', () => {
    const bomb = '---\na: &a ["lol","lol"]\nb: *a\n---\nbody';
    expect(parseSafeFrontmatter(bomb).ok).toBe(false);

    const huge = `---\ntitle: "${'x'.repeat(20_000)}"\n---\nbody`;
    expect(parseSafeFrontmatter(huge).ok).toBe(false);
  });

  it('blocks path traversal, NUL bytes, dotfiles, and symlink escapes', () => {
    const root = join(tmp, 'root');
    const outside = join(tmp, 'outside.txt');
    mkdirSync(join(root, 'sub'), { recursive: true });
    writeFileSync(join(root, 'sub', 'ok.md'), 'hello');
    writeFileSync(join(root, '.env'), 'SECRET=1');
    writeFileSync(outside, 'secret');
    symlinkSync(outside, join(root, 'sub', 'escape.md'));

    expect(resolveSafePath(root, 'sub/ok.md', { mustExist: true }).relPath).toBe('sub/ok.md');
    expect(() => resolveSafePath(root, '../outside.txt')).toThrow();
    expect(() => resolveSafePath(root, 'sub/../../outside.txt')).toThrow();
    expect(() => resolveSafePath(root, 'sub/ok.md\0.png')).toThrow();
    expect(() => resolveSafePath(root, '.env')).toThrow();
    expect(() => resolveSafePath(root, 'sub/escape.md', { mustExist: true })).toThrow();
    expect(() => resolveSafePath(root, 'sub\\ok.md')).toThrow();
  });

  it('validates strict git SHA and LLM base URL allowlist', () => {
    expect(validateGitSha('0123456')).toBe('0123456');
    expect(validateGitSha('deadbeef'.repeat(5))).toBe('deadbeef'.repeat(5));
    for (const bad of ['--exec=id', 'HEAD', 'abc123', 'ABCDEF12', '0123456^{commit}', '012345g']) {
      expect(() => validateGitSha(bad)).toThrow();
    }

    expect(() => validateLlmBaseUrl('https://api.example.com/v1')).not.toThrow();
    expect(() => validateLlmBaseUrl('http://127.0.0.1:8080/v1')).not.toThrow();
    expect(() => validateLlmBaseUrl('http://localhost:8080/v1')).not.toThrow();
    expect(() => validateLlmBaseUrl('http://example.com/v1')).toThrow();
    expect(() => validateLlmBaseUrl('http://169.254.169.254/latest')).toThrow();
    expect(() => validateLlmBaseUrl('https://user:pass@api.example.com/v1')).toThrow();
    expect(() => validateLlmBaseUrl('file:///etc/passwd')).toThrow();
  });

  it('validates Host and Origin headers strictly', () => {
    expect(isAllowedLoopbackHostHeader('127.0.0.1:18792', 18792)).toBe(true);
    expect(isAllowedLoopbackHostHeader('localhost:18792', 18792)).toBe(true);
    expect(isAllowedLoopbackHostHeader('127.0.0.1', 18792)).toBe(false);
    expect(isAllowedLoopbackHostHeader('localhost', 18792)).toBe(false);
    expect(isAllowedLoopbackHostHeader('127.0.0.1', 80)).toBe(true);
    expect(isAllowedLoopbackHostHeader('localhost', 443)).toBe(false);
    expect(isAllowedLoopbackHostHeader('127.0.0.1', 443)).toBe(false);
    expect(isAllowedLoopbackHostHeader('localhost:443', 443)).toBe(true);
    expect(isAllowedLoopbackHostHeader('127.0.0.1:443', 443)).toBe(true);
    expect(isAllowedLoopbackHostHeader('evil.com:18792', 18792)).toBe(false);
    expect(isAllowedLoopbackHostHeader('127.0.0.1:9999', 18792)).toBe(false);
    expect(isAllowedLoopbackHostHeader('127.0.0.1@evil.com', 18792)).toBe(false);

    expect(isAllowedLoopbackOrigin(undefined, 18792)).toBe(true);
    expect(isAllowedLoopbackOrigin('http://127.0.0.1:18792', 18792)).toBe(true);
    expect(isAllowedLoopbackOrigin('http://localhost:18792', 18792)).toBe(true);
    expect(isAllowedLoopbackOrigin('http://127.0.0.1:18792', 18792, '127.0.0.1:18792')).toBe(true);
    expect(isAllowedLoopbackOrigin('http://localhost:18792', 18792, 'localhost:18792')).toBe(true);
    expect(isAllowedLoopbackOrigin('http://localhost:18792', 18792, '127.0.0.1:18792')).toBe(false);
    expect(isAllowedLoopbackOrigin('http://127.0.0.1:18792', 18792, 'localhost:18792')).toBe(false);
    expect(isAllowedLoopbackOrigin('http://127.0.0.1', 18792, '127.0.0.1:18792')).toBe(false);
    expect(isAllowedLoopbackOrigin('http://127.0.0.1', 80, '127.0.0.1')).toBe(true);
    expect(isAllowedLoopbackOrigin('null', 18792)).toBe(false);
    expect(isAllowedLoopbackOrigin('http://evil.com:18792', 18792)).toBe(false);
    expect(isAllowedLoopbackOrigin('http://127.0.0.1:18793', 18792)).toBe(false);
  });

  it('scrubs secrets, passwords, URL creds, host paths, and raw IM IDs deterministically', () => {
    const sample = [
      'key=sk-proj-1234567890abcdef123456',
      'auth: Bearer abcdefghijklmnopqrstuvwxyz1234',
      'db=postgres://admin:supersecret@db.internal:5432/app',
      'password="my-very-secret-password"',
      'user=ou_1234567890abcdef chat=oc_1234567890abcdef app=cli_1234567890abcdef',
      'path=/Users/alice/workspace/secret/file.ts',
    ].join(' ');
    const out1 = scrubText(sample, { salt: 'salt-a', redactImIds: true, stripHostPaths: true });
    const out2 = scrubText(sample, { salt: 'salt-a', redactImIds: true, stripHostPaths: true });
    const out3 = scrubText(sample, { salt: 'salt-b', redactImIds: true, stripHostPaths: true });
    expect(out1).toBe(out2);
    expect(out1).not.toBe(out3);
    expect(out1).not.toContain('sk-proj-');
    expect(out1).not.toContain('abcdefghijklmnopqrstuvwxyz');
    expect(out1).not.toContain('supersecret');
    expect(out1).not.toContain('my-very-secret-password');
    expect(out1).not.toContain('ou_1234567890abcdef');
    expect(out1).not.toContain('oc_1234567890abcdef');
    expect(out1).not.toContain('cli_1234567890abcdef');
    expect(out1).not.toContain('/Users/alice');
    expect(out1).toMatch(/u_[0-9a-f]{12}/);
    expect(out1).toMatch(/c_[0-9a-f]{12}/);
    expect(out1).toMatch(/app_[0-9a-f]{12}/);
  });

  it('disambiguates mixed non-ASCII slugs while preserving pure ASCII, pure non-ASCII, idempotency, and maxLen', () => {
    // Pure ASCII stays unchanged.
    expect(toSlug('Payment API')).toBe('payment-api');
    expect(toSlug('api-1234abcd')).toBe('api-1234abcd');
    expect(toSlug('API')).toBe('api');

    // Pure non-ASCII fallback stays unchanged.
    expect(toSlug('纯中文标题')).toMatch(/^topic-[0-9a-f]{12}$/);
    expect(toSlug('纯中文偏好', 40, 'pref-')).toMatch(/^pref-[0-9a-f]{12}$/);
    expect(toSlug('纯中文条目', 40, 'item-')).toMatch(/^item-[0-9a-f]{12}$/);

    // Non-ASCII punctuation/whitespace without non-ASCII letters or digits does not add a hash suffix.
    expect(toSlug('Payment—API')).toBe('payment-api');
    expect(toSlug('“API”')).toBe('api');
    expect(toSlug('API\u3000v2')).toBe('api-v2');

    // Mixed non-ASCII + ASCII titles are disambiguated with deterministic 8-hex hash.
    const paySlug = toSlug('支付系统 API');
    const orderSlug = toSlug('订单系统 API');
    const plainApiSlug = toSlug('API');
    const jpSlug = toSlug('日本語 API');
    const cafeSlug = toSlug('café API');
    const cafeNfdSlug = toSlug('cafe\u0301 API');

    expect(paySlug).toMatch(/^api-[0-9a-f]{8}$/);
    expect(orderSlug).toMatch(/^api-[0-9a-f]{8}$/);
    expect(jpSlug).toMatch(/^api-[0-9a-f]{8}$/);
    expect(cafeSlug).toMatch(/^caf-api-[0-9a-f]{8}$/);
    expect(cafeNfdSlug).toBe(cafeSlug);
    expect(toSlug('é')).toBe(toSlug('e\u0301'));
    expect(toSlug('é')).toMatch(/^topic-[0-9a-f]{12}$/);
    expect(plainApiSlug).toBe('api');
    expect(new Set([paySlug, orderSlug, plainApiSlug, jpSlug]).size).toBe(4);
    expect(cafeSlug).not.toBe(toSlug('caf API'));

    // Case and whitespace normalization converges to the same slug.
    expect(toSlug('支付系统   api')).toBe(paySlug);
    expect(toSlug('  支付系统\u3000API  ')).toBe(paySlug);

    // Idempotency: re-slugging an already slugged value returns the exact same string.
    expect(toSlug(paySlug)).toBe(paySlug);
    expect(toSlug(orderSlug)).toBe(orderSlug);
    expect(toSlug(toSlug('纯中文标题'))).toBe(toSlug('纯中文标题'));

    // maxLen boundary handling: never exceeds maxLen, no leading/trailing hyphens, still distinct.
    for (const maxLen of [16, 13, 10, 9, 8, 6]) {
      const a = toSlug('支付系统 api-gateway-service', maxLen);
      const b = toSlug('订单系统 api-gateway-service', maxLen);
      expect(a.length).toBeLessThanOrEqual(maxLen);
      expect(b.length).toBeLessThanOrEqual(maxLen);
      expect(a).not.toMatch(/^-|-$/);
      expect(b).not.toMatch(/^-|-$/);
      expect(a).not.toContain('--');
      expect(b).not.toContain('--');
      expect(a).not.toBe(b);
      expect(toSlug(a, maxLen)).toBe(a);
      expect(toSlug(b, maxLen)).toBe(b);
    }
  });

  it('writes files atomically and refuses symlink target', () => {
    const target = join(tmp, 'state.json');
    atomicWriteFile(target, '{"ok":true}\n', 0o600);
    const link = join(tmp, 'link.json');
    symlinkSync(target, link);
    expect(() => atomicWriteFile(link, '{"bad":true}\n', 0o600)).toThrow();
  });

  it('enforces HTTP Host/Origin, X-Console-Token, fail-closed missing tokens, and body caps', async () => {
    const consoleFile = join(tmp, 'console.token');
    writeFileSync(consoleFile, 'console-tok-xyz\n', { mode: 0o600 });

    const cfg: PluginConfig = {
      host: '127.0.0.1',
      port: 0,
      stateDir: join(tmp, 'state'),
      botmuxBin: 'botmux',
      botmuxArgs: [],
      wikis: [],
      traceDirs: [],
      traceHubDir: join(tmp, 'hub'),
      evalDir: join(tmp, 'eval'),
      businessRepos: [],
      compiler: { driver: 'mock' },
      budget: defaultBudgetPolicy(),
      tokens: {
        consoleTokenFile: consoleFile,
        observationsToken: 'obs-tok-xyz',
        cardActionToken: 'card-tok-xyz',
        // telemetryToken intentionally omitted to test fail-closed.
      },
    };
    const handle = await createCognitionServer({ config: cfg, env: {} });
    const { port } = await handle.start();
    try {
      // Non-loopback Host rejected.
      const badHost = await rawHttp({
        port,
        method: 'GET',
        path: '/health',
        headers: { Host: 'evil.example:18792' },
      });
      expect(badHost.status).toBe(403);

      // Missing telemetry token fails closed with 401.
      const noTel = await rawHttp({
        port,
        method: 'GET',
        path: '/telemetry',
        headers: { Authorization: 'Bearer anything' },
      });
      expect(noTel.status).toBe(401);

      // Bad Origin rejected on mutating API.
      const badOrigin = await rawHttp({
        port,
        method: 'POST',
        path: '/api/auth/verify',
        headers: {
          Origin: 'http://evil.example',
          'X-Console-Token': 'console-tok-xyz',
          'Content-Type': 'application/json',
        },
        body: '{}',
      });
      expect(badOrigin.status).toBe(403);

      // Null Origin rejected.
      const nullOrigin = await rawHttp({
        port,
        method: 'POST',
        path: '/api/auth/verify',
        headers: {
          Origin: 'null',
          'X-Console-Token': 'console-tok-xyz',
        },
      });
      expect(nullOrigin.status).toBe(403);

      // Cross-site Sec-Fetch-Site rejected.
      const crossSite = await rawHttp({
        port,
        method: 'POST',
        path: '/api/auth/verify',
        headers: {
          'Sec-Fetch-Site': 'cross-site',
          'X-Console-Token': 'console-tok-xyz',
        },
      });
      expect(crossSite.status).toBe(403);

      // Missing X-Console-Token rejected.
      const noTok = await rawHttp({
        port,
        method: 'POST',
        path: '/api/auth/verify',
        headers: { Origin: `http://127.0.0.1:${port}` },
      });
      expect(noTok.status).toBe(401);

      // Valid X-Console-Token accepted.
      const ok = await rawHttp({
        port,
        method: 'POST',
        path: '/api/auth/verify',
        headers: {
          Origin: `http://127.0.0.1:${port}`,
          'X-Console-Token': 'console-tok-xyz',
        },
      });
      expect(ok.status).toBe(200);
      expect(ok.headers['cache-control']).toBe('no-store');
      expect(ok.headers['x-content-type-options']).toBe('nosniff');
      expect(ok.headers['x-frame-options']).toBe('DENY');

      // Prototype pollution rejected via HTTP.
      const polluted = await rawHttp({
        port,
        method: 'POST',
        path: '/api/settings/trust-level',
        headers: {
          'X-Console-Token': 'console-tok-xyz',
          'Content-Type': 'application/json',
        },
        body: '{"__proto__":{"admin":true},"trustLevel":"L1"}',
      });
      expect(polluted.status).toBe(400);

      // /observations > 64 KiB rejected with 413.
      const bigObs = JSON.stringify({
        schemaVersion: 1,
        events: [{ eventId: 'e1', source: 'im.message', textPreview: 'a'.repeat(70_000) }],
      });
      const tooBig = await rawHttp({
        port,
        method: 'POST',
        path: '/observations',
        headers: {
          Authorization: 'Bearer obs-tok-xyz',
          'Content-Type': 'application/json',
        },
        body: bigObs,
      });
      expect(tooBig.status).toBe(413);

      // If token file permissions are loosened at runtime, requests fail closed.
      chmodSync(consoleFile, 0o644);
      const loosened = await rawHttp({
        port,
        method: 'POST',
        path: '/api/auth/verify',
        headers: { 'X-Console-Token': 'console-tok-xyz' },
      });
      expect(loosened.status).toBe(401);

      // Chunked /card-actions within 256 KiB cap passes the body-size check (aligned with host protocol).
      const withinCapStatus = await new Promise<number>((resolveStatus, rejectStatus) => {
        const req = httpRequest({
          hostname: '127.0.0.1',
          port,
          method: 'POST',
          path: '/card-actions',
          headers: {
            Authorization: 'Bearer card-tok-xyz',
            'Content-Type': 'application/json',
            'Transfer-Encoding': 'chunked',
          },
        }, (res) => {
          res.resume();
          resolveStatus(res.statusCode ?? 0);
        });
        req.on('error', rejectStatus);
        req.write('{"x":"');
        req.write('a'.repeat(100_000));
        req.end('"}');
      });
      expect(withinCapStatus).not.toBe(413);

      // Chunked /card-actions > 256 KiB without Content-Length is rejected with 413.
      const chunkedStatus = await new Promise<number>((resolveStatus, rejectStatus) => {
        const req = httpRequest({
          hostname: '127.0.0.1',
          port,
          method: 'POST',
          path: '/card-actions',
          headers: {
            Authorization: 'Bearer card-tok-xyz',
            'Content-Type': 'application/json',
            'Transfer-Encoding': 'chunked',
          },
        }, (res) => {
          res.resume();
          resolveStatus(res.statusCode ?? 0);
        });
        req.on('error', (err: NodeJS.ErrnoException) => {
          // Allow EPIPE/ECONNRESET only when the server immediately closed after sending 413.
          if (err.code === 'EPIPE' || err.code === 'ECONNRESET') resolveStatus(413);
          else rejectStatus(err);
        });
        req.write('{"x":"');
        req.write('a'.repeat(270_000));
        req.end('"}');
      });
      expect(chunkedStatus).toBe(413);
    } finally {
      await handle.stop();
    }
  });
});
