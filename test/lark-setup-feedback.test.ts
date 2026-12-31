import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import React from 'react';
import TestRenderer, { act, type ReactTestInstance } from 'react-test-renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const confirmMock = vi.fn(async () => true);
vi.mock('../src/dashboard/web/confirm-modal.js', () => ({ confirm: (...a: any[]) => confirmMock(...a) }));

import { BotOnboardingManager } from '../src/dashboard/bot-onboarding.js';
import {
  BotOnboardingDialog,
  manualFailureDescription,
  statusText,
} from '../src/dashboard/web/bot-onboarding.js';
import { createDashboardTranslator } from '../src/dashboard/web/i18n.js';
import { t, ui } from '../src/dashboard/web/ui.js';
import { messages as cliEn } from '../src/i18n/en.js';
import { messages as cliZh } from '../src/i18n/zh.js';
import {
  MANUAL_LARK_SETUP_ERRORS,
  classifyLarkApiFailureBody,
  classifyLarkNetworkError,
  formatLarkSetupFailureFeedback,
  sanitizeHostedProxyErrorCode,
  sanitizeLarkSetupText,
} from '../src/setup/lark-setup-feedback.js';
import { findInvalidFleetCredentials } from '../src/setup/local-bot.js';
import {
  probeManualBotCapability,
  validateCredentials,
} from '../src/setup/verify-permissions.js';
import { spawnTsScript } from './helpers/ts-runner.js';
import {
  HOSTED_BOT_ID,
  HOSTED_GENERATION,
  HOSTED_HBT,
  HOSTED_INCARNATION,
} from './helpers/hosted-edge-mock.js';

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

const SYNTHETIC_SECRET = 'sec_synth_never_expose_48291';
const SYNTHETIC_TOKEN = 't-synthTokenNeverExpose123456';
const SYNTHETIC_JWT = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1c2VyIn0.signaturePart98765';
const SYNTHETIC_PROXY_URL = 'http://alice:proxy-pass-99@proxy.corp.invalid:8080';
const SYNTHETIC_SOCKS_URL = 'socks5://10.20.30.40:1080';

let tmpDir: string;
let botsJsonPath: string;
let renderer: TestRenderer.ReactTestRenderer | undefined;
const originalUiT = ui.t;

beforeEach(() => {
  tmpDir = mkdtempSync(join(tmpdir(), 'botmux-lark-setup-feedback-'));
  botsJsonPath = join(tmpDir, 'bots.json');
  ui.t = originalUiT;
});

afterEach(async () => {
  if (renderer) {
    await act(async () => renderer!.unmount());
    renderer = undefined;
  }
  ui.t = originalUiT;
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  rmSync(tmpDir, { recursive: true, force: true });
});

function textOf(node: ReactTestInstance | string): string {
  if (typeof node === 'string') return node;
  return node.children.map(child => textOf(child as ReactTestInstance | string)).join('');
}

async function flush(): Promise<void> {
  await act(async () => {
    for (let i = 0; i < 8; i += 1) await Promise.resolve();
  });
}

describe('sanitizeLarkSetupText & network classification', () => {
  it('redacts secrets, tokens, JWTs, proxy URLs, bare host:port, IP:port, and HTML while keeping ordinary prose', () => {
    const raw =
      `tenant access token: invalid for a-very-long-app-name `
      + `(${SYNTHETIC_SECRET}, Bearer ${SYNTHETIC_TOKEN}, ${SYNTHETIC_TOKEN}, `
      + `${SYNTHETIC_JWT}, hbt_liveCanary9988, hbt-dash-CANARY9988, ${SYNTHETIC_PROXY_URL}, `
      + `${SYNTHETIC_SOCKS_URL}, proxy.internal.invalid:3128, 10.9.8.7:8080, <b>denied</b>)`;
    const cleaned = sanitizeLarkSetupText(raw, [SYNTHETIC_SECRET]);
    expect(cleaned).toContain('a-very-long-app-name');
    expect(cleaned).toContain('[REDACTED]');
    expect(cleaned).not.toContain(SYNTHETIC_SECRET);
    expect(cleaned).not.toContain(SYNTHETIC_TOKEN);
    expect(cleaned).not.toContain(SYNTHETIC_JWT);
    expect(cleaned).not.toContain('hbt_liveCanary9988');
    expect(cleaned).not.toContain('hbt-dash-CANARY9988');
    expect(cleaned).not.toContain('proxy-pass-99');
    expect(cleaned).not.toContain('proxy.corp.invalid');
    expect(cleaned).not.toContain('proxy.internal.invalid');
    expect(cleaned).not.toContain('10.20.30.40');
    expect(cleaned).not.toContain('10.9.8.7');
    expect(cleaned).not.toContain('<b>');
  });

  it('does not corrupt unrelated words when a short toy secret is passed', () => {
    const cleaned = sanitizeLarkSetupText('Access denied due to security policy (sec)', ['sec']);
    expect(cleaned).toContain('security');
    expect(cleaned).toContain('([REDACTED])');
  });

  it('redacts unambiguous IPv6, IPv4, host:port, proxy KV, infra-labeled domains, and POSIX target hosts while preserving benign diagnostic words, filenames, and version numbers', () => {
    const raw =
      'bare 10.20.30.40 and 2001:db8::1 and [::1]:8080 '
      + 'and [fe80::1%eth0]:3128 and ::ffff:10.20.30.40 and 2001:0db8:85a3:0000:0000:8a2e:0370:7334 '
      + 'and corp-proxy:3128 and proxy.corp.invalid:8080; proxy_host=egress01; getaddrinfo ENOTFOUND gw.acme.company.';
    const cleaned = sanitizeLarkSetupText(raw);
    for (const leaked of [
      '10.20.30.40',
      '2001:db8::1',
      '::1',
      'fe80::1',
      '2001:0db8:85a3',
      'corp-proxy',
      'proxy.corp.invalid',
      'egress01',
      'gw.acme.company',
    ]) {
      expect(cleaned, `must redact ${leaked}`).not.toContain(leaked);
    }
    expect(cleaned).toContain('[REDACTED_HOST]');
    expect(cleaned).toContain('[REDACTED_ADDR]');

    const unknownTldProxy = sanitizeLarkSetupText('refused by proxy.corp.foobar');
    expect(unknownTldProxy).not.toContain('proxy.corp.foobar');
    expect(unknownTldProxy).toContain('[REDACTED_HOST]');

    const benignSamples = [
      'Access denied due to platform policy. Error at 12:34:56 (code:10019) for a-very-long-app-name missing im:message.group_msg',
      'operation timed out',
      'Contact admin via email',
      'Please contact admin via portal for assistance.',
      'Cannot resolve permissions in bots.json or config.yaml.',
      'Check README.md, package.json, index.ts, or app.config.',
      'Client version 1.2.3.4 or v2.1.0 failed during connect check.',
      'Gateway timeout while reading settings.app or manifest.dev.',
      'Contact admin.team or check bot.dev settings.',
      'Proxy failed: connect retry required; check via settings.',
    ];
    for (const benign of benignSamples) {
      expect(sanitizeLarkSetupText(benign), `must preserve: ${benign}`).toBe(benign);
    }

    const uppercasePosixHost = sanitizeLarkSetupText('getaddrinfo ENOTFOUND GW.ACME.COMPANY');
    expect(uppercasePosixHost).not.toContain('GW.ACME.COMPANY');
    expect(uppercasePosixHost).toContain('ENOTFOUND');
  });

  it('never echoes untrusted upstream msg or unlisted internal domains from API failure bodies', () => {
    for (const [code, expectedKind] of [
      [10003, 'invalid_credentials'],
      [11205, 'bot_feature_disabled'],
      [21001, 'platform_policy'],
      [10019, 'api_refused'],
    ] as const) {
      const classified = classifyLarkApiFailureBody(
        { code, msg: 'blocked by gw.acme.company, squid.dc1.myorg, and bastion.ops.myfirm' },
        { brand: 'feishu', httpStatus: 200 },
      );
      expect(classified.kind).toBe(expectedKind);
      expect(classified.detail).toBe(`code=${code}`);
      expect(JSON.stringify(classified)).not.toContain('gw.acme.company');
      expect(JSON.stringify(classified)).not.toContain('squid.dc1.myorg');
      expect(JSON.stringify(classified)).not.toContain('bastion.ops.myfirm');
    }
  });

  it('allowlists only known machine-readable hosted proxy error codes and rejects single-label hostnames', () => {
    expect(sanitizeHostedProxyErrorCode('upstream_unavailable')).toBe('upstream_unavailable');
    expect(sanitizeHostedProxyErrorCode('UPSTREAM_BAD_GATEWAY')).toBe('upstream_bad_gateway');
    expect(sanitizeHostedProxyErrorCode('proxy_rate_limited')).toBe('proxy_rate_limited');
    expect(sanitizeHostedProxyErrorCode('denied')).toBe('denied');
    for (const unsafe of [
      'proxy.corp.invalid',
      'corp-proxy',
      'corp_proxy',
      'squid01',
      '10.20.30.40',
      '[2001:db8::1]',
      '::1',
      'connect proxy.corp.invalid failed',
    ]) {
      expect(sanitizeHostedProxyErrorCode(unsafe), `must reject ${unsafe}`).toBeUndefined();
    }
  });

  it('classifies HTTP 408 as timeout (never gateway or api_refused) with or without structured error body', () => {
    expect(classifyLarkNetworkError(new SyntaxError('non-json'), { httpStatus: 408 })).toEqual({
      subtype: 'timeout',
      httpStatus: 408,
      detail: 'HTTP 408',
    });
    expect(classifyLarkNetworkError(new Error('Request timed out'), { httpStatus: 408, budgetMs: 10_000 })).toEqual({
      subtype: 'timeout',
      httpStatus: 408,
      detail: 'HTTP 408',
    });
    expect(classifyLarkApiFailureBody({ message: 'Request Timeout' }, { brand: 'feishu', httpStatus: 408 })).toMatchObject({
      kind: 'network',
      networkSubtype: 'timeout',
      httpStatus: 408,
      detail: 'HTTP 408',
    });
    const withCode408 = classifyLarkApiFailureBody(
      { code: 408, msg: 'Request Timeout via corp-proxy 10.20.30.40' },
      { brand: 'lark', httpStatus: 408, locale: 'en' },
    );
    expect(withCode408).toMatchObject({
      kind: 'network',
      networkSubtype: 'timeout',
      httpStatus: 408,
      detail: 'HTTP 408',
    });
    expect(withCode408.message).toContain('Timed out');
    expect(withCode408.message).toContain('HTTP 408');
    expect(withCode408.message).not.toContain('gateway');
    expect(withCode408.message).not.toContain('corp-proxy');
    expect(withCode408.message).not.toContain('10.20.30.40');

    for (const code of [10003, 11205, 21001]) {
      const businessCodeOn408 = classifyLarkApiFailureBody(
        { code, msg: 'upstream timeout' },
        { brand: 'feishu', httpStatus: 408 },
      );
      expect(businessCodeOn408).toMatchObject({
        kind: 'network',
        networkSubtype: 'timeout',
        httpStatus: 408,
      });
    }
  });

  it('classifies proxy, TLS, DNS, gateway, timeout, and connection failures without leaking proxy addresses', () => {
    const proxyErr = Object.assign(new TypeError('fetch failed'), {
      cause: Object.assign(new Error(`proxy connection failed via ${SYNTHETIC_PROXY_URL}`), {
        code: 'ECONNREFUSED',
      }),
    });
    const proxyClassified = classifyLarkNetworkError(proxyErr);
    expect(proxyClassified.subtype).toBe('proxy');
    expect(JSON.stringify(proxyClassified)).not.toContain('proxy.corp.invalid');
    expect(JSON.stringify(proxyClassified)).not.toContain('proxy-pass-99');

    expect(classifyLarkNetworkError(new Error('net::ERR_CERT_AUTHORITY_INVALID')).subtype).toBe('tls');
    expect(classifyLarkNetworkError(Object.assign(new Error('getaddrinfo ENOTFOUND open.feishu.cn'), { code: 'ENOTFOUND' }))).toMatchObject({
      subtype: 'dns',
      posixCode: 'ENOTFOUND',
    });
    expect(classifyLarkNetworkError(new Error('non-json'), { httpStatus: 407 })).toMatchObject({
      subtype: 'proxy',
      httpStatus: 407,
    });
    expect(classifyLarkNetworkError(new Error('non-json'), { httpStatus: 502 })).toMatchObject({
      subtype: 'gateway',
      httpStatus: 502,
    });
    expect(classifyLarkNetworkError(new Error('non-json'), { httpStatus: 408 })).toMatchObject({
      subtype: 'timeout',
      httpStatus: 408,
    });
    const body408 = classifyLarkApiFailureBody({ message: 'timeout' }, { httpStatus: 408 });
    expect(body408).toMatchObject({ kind: 'network', networkSubtype: 'timeout', httpStatus: 408 });
    expect(body408.message).toContain('HTTP 408');
    expect(classifyLarkNetworkError(new Error('aborted'), { isAbort: true, budgetMs: 10_000 })).toMatchObject({
      subtype: 'timeout',
    });
  });
});

describe('validateCredentials & probeManualBotCapability diagnostics', () => {
  it('classifies platform policy (21001), bot disabled (11205/230006), invalid credentials, and unclassified API refusals', async () => {
    vi.stubGlobal('fetch', vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ code: 21001, msg: 'Access denied due to platform policy.' }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        code: 10019,
        msg: `refused for a-very-long-app-name (${SYNTHETIC_SECRET}, Bearer ${SYNTHETIC_TOKEN})`,
      }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ code: 10003, msg: 'invalid app_id' }), { status: 200 })));

    const policy = await validateCredentials('cli_policy1', SYNTHETIC_SECRET, 'feishu');
    expect(policy.ok).toBe(false);
    if (!policy.ok) {
      expect(policy.error).toBe('platform_policy');
      expect(policy.apiCode).toBe(21001);
      expect(policy.message).toContain('21001');
      expect(policy.message).toContain('策略');
    }

    const refused = await validateCredentials('cli_refused1', SYNTHETIC_SECRET, 'lark');
    expect(refused.ok).toBe(false);
    if (!refused.ok) {
      expect(refused.error).toBe('api_refused');
      expect(refused.apiCode).toBe(10019);
      expect(refused.detail).toBe('code=10019');
      expect(refused.detail).not.toContain(SYNTHETIC_SECRET);
      expect(refused.detail).not.toContain(SYNTHETIC_TOKEN);
      expect(refused.message).toContain('code=10019');
      expect(refused.message).not.toContain(SYNTHETIC_SECRET);
      expect(refused.message).not.toContain(SYNTHETIC_TOKEN);
    }

    const invalid = await validateCredentials('cli_bad1', SYNTHETIC_SECRET, 'feishu');
    expect(invalid.ok).toBe(false);
    if (!invalid.ok) {
      expect(invalid.error).toBe('invalid_credentials');
      expect(invalid.apiCode).toBe(10003);
    }
  });

  it('classifies non-JSON 407/502 and JSON 502 without code as network, and non-JSON 200 as unknown without leaking HTML', async () => {
    vi.stubGlobal('fetch', vi.fn()
      .mockResolvedValueOnce(new Response(`<html>Proxy ${SYNTHETIC_PROXY_URL}</html>`, { status: 407 }))
      .mockResolvedValueOnce(new Response('<html>502 Bad Gateway raw html</html>', { status: 502 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ message: 'Bad Gateway' }), { status: 502 }))
      .mockResolvedValueOnce(new Response('<html>Captive Portal Login</html>', { status: 200 })));

    const r407 = await validateCredentials('cli_net1', SYNTHETIC_SECRET, 'feishu');
    expect(r407).toMatchObject({ ok: false, error: 'network', networkSubtype: 'proxy', httpStatus: 407 });
    if (!r407.ok) expect(r407.message).not.toContain('proxy.corp.invalid');

    const r502Html = await validateCredentials('cli_net1', SYNTHETIC_SECRET, 'feishu');
    expect(r502Html).toMatchObject({ ok: false, error: 'network', networkSubtype: 'gateway', httpStatus: 502 });
    if (!r502Html.ok) expect(r502Html.message).not.toContain('raw html');

    const r502Json = await validateCredentials('cli_net1', SYNTHETIC_SECRET, 'feishu');
    expect(r502Json).toMatchObject({ ok: false, error: 'network', networkSubtype: 'gateway', httpStatus: 502 });

    const r200Html = await validateCredentials('cli_net1', SYNTHETIC_SECRET, 'feishu');
    expect(r200Html).toMatchObject({ ok: false, error: 'unknown', nonJsonResponse: true, httpStatus: 200 });
    if (!r200Html.ok) expect(r200Html.message).not.toContain('Captive Portal');
  });

  it('redacts proxy credentials when fetch throws a transport error', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(
      new Error(`connect ECONNREFUSED ${SYNTHETIC_PROXY_URL} (proxy tunnel failed)`),
    ));
    const r = await validateCredentials('cli_net2', SYNTHETIC_SECRET, 'lark');
    expect(r).toMatchObject({ ok: false, error: 'network', networkSubtype: 'proxy' });
    if (!r.ok) {
      expect(r.message).not.toContain('proxy.corp.invalid');
      expect(r.message).not.toContain('proxy-pass-99');
      expect(r.message).not.toContain(SYNTHETIC_SECRET);
      expect(r.detail).not.toContain('proxy.corp.invalid');
    }
  });

  it('probes /open-apis/bot/v3/info/ to detect disabled bot capability (11205/230006) and accepts healthy/draft bot apps', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ code: 0, bot: { open_id: 'ou_bot', activate_status: 2 } }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ code: 0, bot: { open_id: 'ou_draft', activate_status: 0 } }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ code: 11205, msg: `app do not have bot ${SYNTHETIC_TOKEN}` }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ code: 230006, msg: 'Bot ability is not activated.' }), { status: 400 }));

    expect(await probeManualBotCapability('cli_ok', SYNTHETIC_SECRET, 'feishu', {
      tenantAccessToken: SYNTHETIC_TOKEN, fetchFn: fetchMock,
    })).toEqual({ ok: true });
    expect(fetchMock.mock.calls[0]?.[0]).toBe('https://open.feishu.cn/open-apis/bot/v3/info/');
    expect(fetchMock.mock.calls[0]?.[1]).toMatchObject({
      method: 'GET',
      redirect: 'error',
      headers: { Authorization: `Bearer ${SYNTHETIC_TOKEN}` },
    });

    expect(await probeManualBotCapability('cli_draft', SYNTHETIC_SECRET, 'lark', {
      tenantAccessToken: SYNTHETIC_TOKEN, fetchFn: fetchMock,
    })).toEqual({ ok: true });
    expect(fetchMock.mock.calls[1]?.[0]).toBe('https://open.larksuite.com/open-apis/bot/v3/info/');

    const r11205 = await probeManualBotCapability('cli_nobot1', SYNTHETIC_SECRET, 'feishu', {
      tenantAccessToken: SYNTHETIC_TOKEN, fetchFn: fetchMock,
    });
    expect(r11205).toMatchObject({ ok: false, error: 'bot_feature_disabled', apiCode: 11205 });
    if (!r11205.ok) {
      expect(r11205.message).not.toContain(SYNTHETIC_TOKEN);
      expect(r11205.detail).not.toContain(SYNTHETIC_TOKEN);
    }

    const r230006 = await probeManualBotCapability('cli_nobot2', SYNTHETIC_SECRET, 'lark', {
      tenantAccessToken: SYNTHETIC_TOKEN, fetchFn: fetchMock,
    });
    expect(r230006).toMatchObject({ ok: false, error: 'bot_feature_disabled', apiCode: 230006 });
  });

  it('classifies hosted /bot/v3/info 11205 and HTTP 400 230006 responses as bot_feature_disabled', async () => {
    let mode: 'code11205' | 'http400_230006' | 'http401' = 'code11205';
    const server = createServer((req, res) => {
      if (req.url?.includes('/open-apis/bot/v3/info/')) {
        if (mode === 'code11205') {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ code: 11205, msg: 'app do not have bot' }));
          return;
        }
        if (mode === 'http401') {
          res.writeHead(401, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ code: 21001, msg: 'Access denied due to platform policy.' }));
          return;
        }
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ code: 230006, msg: 'Bot ability is not activated.' }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const port = (server.address() as { port: number }).port;
    const hostedOpts = {
      larkTransport: {
        mode: 'hosted' as const,
        platformUrl: `http://127.0.0.1:${port}`,
        hostedBotId: HOSTED_BOT_ID,
      },
      hostedTransport: {
        credentialProvider: async () => ({ hbt: HOSTED_HBT, hostedBotId: HOSTED_BOT_ID }),
        generationProvider: async () => ({ generation: HOSTED_GENERATION, incarnation: HOSTED_INCARNATION }),
        allowLoopbackHttp: true,
      },
    };
    try {
      mode = 'code11205';
      const r1 = await validateCredentials('cli_hosted1', SYNTHETIC_SECRET, 'feishu', hostedOpts);
      expect(r1).toMatchObject({ ok: false, error: 'bot_feature_disabled', apiCode: 11205 });
      if (!r1.ok) expect(r1.message).not.toContain(HOSTED_HBT);

      mode = 'http400_230006';
      const r2 = await validateCredentials('cli_hosted1', SYNTHETIC_SECRET, 'lark', hostedOpts);
      expect(r2).toMatchObject({ ok: false, error: 'bot_feature_disabled', apiCode: 230006 });

      mode = 'http401';
      const r3 = await validateCredentials('cli_hosted1', SYNTHETIC_SECRET, 'feishu', hostedOpts);
      expect(r3).toMatchObject({ ok: false, error: 'invalid_credentials', httpStatus: 401 });
      if (!r3.ok) expect(r3.message).not.toContain('21001');
    } finally {
      server.closeAllConnections();
      await new Promise<void>(done => server.close(() => done()));
    }
  });

  it('classifies HTTP 408 responses (non-JSON, JSON without code, JSON with code 408) as timeout on both token check and bot probe', async () => {
    vi.stubGlobal('fetch', vi.fn()
      .mockResolvedValueOnce(new Response('408 Request Timeout via corp-proxy', { status: 408 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ message: 'Request Timeout' }), { status: 408 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ code: 408, msg: 'Request Timeout from 10.20.30.40' }), { status: 408 })));

    for (const label of ['non-json', 'json-no-code', 'json-code-408']) {
      const r = await validateCredentials('cli_t408', SYNTHETIC_SECRET, 'feishu');
      expect(r, label).toMatchObject({
        ok: false,
        error: 'network',
        networkSubtype: 'timeout',
        httpStatus: 408,
        detail: 'HTTP 408',
      });
      if (!r.ok) {
        expect(r.budgetMs, label).toBeUndefined();
        expect(r.message, label).toContain('超时');
        expect(r.message, label).toContain('HTTP 408');
        expect(r.message, label).not.toContain('网关');
        expect(r.message, label).not.toContain('corp-proxy');
        expect(r.message, label).not.toContain('10.20.30.40');
      }
    }

    const probeFetch = vi.fn()
      .mockResolvedValueOnce(new Response('Request Timeout', { status: 408 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ code: 408, msg: 'Request Timeout' }), { status: 408 }));
    for (const label of ['probe-non-json', 'probe-json']) {
      const r = await probeManualBotCapability('cli_t408', SYNTHETIC_SECRET, 'lark', {
        tenantAccessToken: SYNTHETIC_TOKEN,
        fetchFn: probeFetch,
      });
      expect(r, label).toMatchObject({
        ok: false,
        error: 'network',
        networkSubtype: 'timeout',
        httpStatus: 408,
      });
    }
  });

  it('preserves hosted HTTP 401/403 invalid_credentials startup blocking with unknown codes or proxy headers, blocks single-label proxy echo, and classifies hosted HTTP 408 as timeout', async () => {
    let mode:
      | '401_unknown'
      | '403_unknown'
      | '403_proxy_hdr'
      | '503_singlelabel_proxy'
      | '503_raw_proxy'
      | '503_allowlisted_proxy'
      | '408_json_code'
      | '408_json_nocode'
      | '408_text' = '401_unknown';
    const server = createServer((req, res) => {
      if (!req.url?.includes('/open-apis/bot/v3/info/')) {
        res.writeHead(404);
        res.end();
        return;
      }
      if (mode === '401_unknown') {
        res.writeHead(401, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ code: 10019, msg: 'hosted token rejected via proxy.corp.invalid' }));
      } else if (mode === '403_unknown') {
        res.writeHead(403, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ code: 99999, msg: 'hosted access denied' }));
      } else if (mode === '403_proxy_hdr') {
        res.writeHead(403, {
          'content-type': 'application/json',
          'x-botmux-proxy-error': 'denied',
        });
        res.end(JSON.stringify({ code: 10019, msg: 'denied' }));
      } else if (mode === '503_singlelabel_proxy') {
        res.writeHead(503, {
          'content-type': 'application/json',
          'x-botmux-proxy-error': 'corp-proxy',
        });
        res.end(JSON.stringify({ code: 503, msg: 'unavailable' }));
      } else if (mode === '503_raw_proxy') {
        res.writeHead(503, {
          'content-type': 'application/json',
          'x-botmux-proxy-error': 'connect proxy.corp.invalid failed; 10.20.30.40 [2001:db8::1] corp-proxy',
        });
        res.end(JSON.stringify({ code: 503, msg: 'unavailable' }));
      } else if (mode === '503_allowlisted_proxy') {
        res.writeHead(503, {
          'content-type': 'application/json',
          'x-botmux-proxy-error': 'upstream_unavailable',
        });
        res.end(JSON.stringify({ code: 503, msg: 'unavailable' }));
      } else if (mode === '408_json_code') {
        res.writeHead(408, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ code: 408, msg: 'Request Timeout' }));
      } else if (mode === '408_json_nocode') {
        res.writeHead(408, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ message: 'Request Timeout' }));
      } else {
        res.writeHead(408, { 'content-type': 'text/plain' });
        res.end('Request Timeout');
      }
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const port = (server.address() as { port: number }).port;
    const hostedOpts = {
      larkTransport: {
        mode: 'hosted' as const,
        platformUrl: `http://127.0.0.1:${port}`,
        hostedBotId: HOSTED_BOT_ID,
      },
      hostedTransport: {
        credentialProvider: async () => ({ hbt: HOSTED_HBT, hostedBotId: HOSTED_BOT_ID }),
        generationProvider: async () => ({ generation: HOSTED_GENERATION, incarnation: HOSTED_INCARNATION }),
        allowLoopbackHttp: true,
      },
    };
    const hostedCredFile = join(tmpDir, 'hosted-cred.json');
    writeFileSync(
      hostedCredFile,
      JSON.stringify({
        hbt: HOSTED_HBT,
        hostedBotId: HOSTED_BOT_ID,
        generation: HOSTED_GENERATION,
        incarnation: HOSTED_INCARNATION,
      }),
      { mode: 0o600 },
    );
    chmodSync(hostedCredFile, 0o600);
    const hostedBotConfig = {
      larkAppId: 'cli_hosted_preflight',
      larkAppSecret: '',
      larkTransport: {
        mode: 'hosted' as const,
        platformUrl: 'https://platform.example.invalid',
        hostedBotId: HOSTED_BOT_ID,
        credentialRef: hostedCredFile,
      },
    };

    try {
      for (const m of ['401_unknown', '403_unknown', '403_proxy_hdr'] as const) {
        mode = m;
        const r = await validateCredentials('cli_hosted_preflight', SYNTHETIC_SECRET, 'feishu', hostedOpts);
        expect(r, m).toMatchObject({ ok: false, error: 'invalid_credentials' });
        if (!r.ok) {
          expect(r.message, m).not.toContain('proxy.corp.invalid');
          expect(r.message, m).not.toContain(HOSTED_HBT);
        }
        const invalid = await findInvalidFleetCredentials([hostedBotConfig], {
          validate: (appId, secret, brand) => validateCredentials(appId, secret, brand, hostedOpts),
          brandOf: () => 'feishu',
        });
        expect(invalid, `startup preflight must block on ${m}`).toHaveLength(1);
        expect(invalid[0]?.appId).toBe('cli_hosted_preflight');
        expect(invalid[0]?.reason).toContain('无效');
      }

      for (const m of ['503_singlelabel_proxy', '503_raw_proxy'] as const) {
        mode = m;
        const rawProxy = await validateCredentials('cli_hosted_preflight', SYNTHETIC_SECRET, 'feishu', hostedOpts);
        expect(rawProxy, m).toMatchObject({
          ok: false,
          error: 'network',
          networkSubtype: 'proxy',
          httpStatus: 503,
          detail: 'proxy_error',
          message: 'hosted proxy error: proxy_error',
        });
        const serialized = JSON.stringify(rawProxy);
        expect(serialized, m).not.toContain('corp-proxy');
        expect(serialized, m).not.toContain('proxy.corp.invalid');
        expect(serialized, m).not.toContain('10.20.30.40');
        expect(serialized, m).not.toContain('2001:db8::1');
      }

      mode = '503_allowlisted_proxy';
      const allowProxy = await validateCredentials('cli_hosted_preflight', SYNTHETIC_SECRET, 'feishu', hostedOpts);
      expect(allowProxy).toMatchObject({
        ok: false,
        error: 'network',
        networkSubtype: 'proxy',
        httpStatus: 503,
        detail: 'upstream_unavailable',
        message: 'hosted proxy error: upstream_unavailable',
      });
      const proxyStartupWarnings: string[] = [];
      const proxyInvalid = await findInvalidFleetCredentials([hostedBotConfig], {
        validate: (appId, secret, brand) => validateCredentials(appId, secret, brand, hostedOpts),
        brandOf: () => 'feishu',
        warn: line => proxyStartupWarnings.push(line),
      });
      expect(proxyInvalid).toEqual([]);
      expect(proxyStartupWarnings.length).toBeGreaterThan(0);

      for (const m of ['408_json_code', '408_json_nocode', '408_text'] as const) {
        mode = m;
        const r408 = await validateCredentials('cli_hosted_preflight', SYNTHETIC_SECRET, 'feishu', hostedOpts);
        expect(r408, m).toMatchObject({
          ok: false,
          error: 'network',
          networkSubtype: 'timeout',
          httpStatus: 408,
          detail: 'HTTP 408',
        });
      }
    } finally {
      server.closeAllConnections();
      await new Promise<void>(done => server.close(() => done()));
    }
  });

  it('keeps botmux start preflight startup policy unchanged: only invalid_credentials blocks startup', async () => {
    const warnings: string[] = [];
    const results = [
      { ok: false as const, error: 'bot_feature_disabled', message: 'bot disabled' },
      { ok: false as const, error: 'platform_policy', message: 'policy blocked' },
      { ok: false as const, error: 'network', message: 'network error' },
      { ok: false as const, error: 'api_refused', message: 'api refused' },
      { ok: false as const, error: 'invalid_credentials', message: 'bad secret' },
    ];
    let idx = 0;
    const invalid = await findInvalidFleetCredentials(
      results.map((_, i) => ({ larkAppId: `cli_fleet_${i}`, larkAppSecret: 'sec_valid' })),
      {
        validate: async () => results[idx++]!,
        brandOf: () => 'feishu',
        warn: line => warnings.push(line),
      },
    );
    expect(invalid).toEqual([{ appId: 'cli_fleet_4', reason: 'bad secret' }]);
    expect(warnings.length).toBeGreaterThanOrEqual(4);
  });
});

describe('BotOnboardingManager.runManual end-to-end failure classification and redaction', () => {
  it('succeeds on normal Feishu manual setup after both tenant token and /bot/v3/info pass', async () => {
    const urls: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL) => {
      const url = String(input);
      urls.push(url);
      if (url.includes('/open-apis/auth/v3/tenant_access_token/internal')) {
        return new Response(JSON.stringify({ code: 0, tenant_access_token: SYNTHETIC_TOKEN, expire: 7200 }), { status: 200 });
      }
      if (url.includes('/open-apis/bot/v3/info/')) {
        return new Response(JSON.stringify({ code: 0, bot: { open_id: 'ou_bot_ok', activate_status: 2 } }), { status: 200 });
      }
      throw new Error(`unexpected fetch: ${url}`);
    }));

    const startBotLive = vi.fn(async () => ({ ok: true, message: 'botmux-0 已上线' }));
    const mgr = new BotOnboardingManager({
      botsJsonPath,
      scopeImportDir: tmpDir,
      detectUnusableOwners: async () => [],
      startBotLive,
    });
    const job = mgr.start({
      registrationMode: 'manual',
      brand: 'feishu',
      appId: 'cli_manualok1',
      appSecret: SYNTHETIC_SECRET,
      allowedUsers: ['owner@example.com'],
      cliId: 'claude-code',
      workingDir: tmpDir,
    });
    await job.done;

    const snap = mgr.get(job.id)!;
    expect(snap.status).toBe('completed');
    expect(urls).toEqual([
      'https://open.feishu.cn/open-apis/auth/v3/tenant_access_token/internal',
      'https://open.feishu.cn/open-apis/bot/v3/info/',
    ]);
    expect(JSON.stringify(snap)).not.toContain(SYNTHETIC_SECRET);
    expect(JSON.stringify(snap)).not.toContain(SYNTHETIC_TOKEN);
    expect(startBotLive).toHaveBeenCalledWith('cli_manualok1');
    expect(existsSync(botsJsonPath)).toBe(true);
  });

  it.each([
    ['11205 app without bot', 11205, 'app do not have bot'],
    ['230006 bot ability not activated', 230006, 'Bot ability is not activated.'],
  ] as const)('fails closed with bot_feature_disabled before saving bots.json on %s', async (_label, code, msg) => {
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL) => {
      const url = String(input);
      if (url.includes('/open-apis/auth/v3/tenant_access_token/internal')) {
        return new Response(JSON.stringify({ code: 0, tenant_access_token: SYNTHETIC_TOKEN, expire: 7200 }), { status: 200 });
      }
      if (url.includes('/open-apis/bot/v3/info/')) {
        return new Response(JSON.stringify({ code, msg }), { status: 200 });
      }
      throw new Error(`unexpected fetch: ${url}`);
    }));

    const detectUnusableOwners = vi.fn(async () => []);
    const startBotLive = vi.fn(async () => ({ ok: true }));
    const mgr = new BotOnboardingManager({
      botsJsonPath,
      detectUnusableOwners,
      startBotLive,
    });
    const job = mgr.start({
      registrationMode: 'manual',
      brand: 'feishu',
      appId: 'cli_nobotmanual1',
      appSecret: SYNTHETIC_SECRET,
      allowedUsers: ['owner@example.com'],
      cliId: 'claude-code',
      workingDir: tmpDir,
    });
    await job.done;

    const snap = mgr.get(job.id)!;
    expect(snap.status).toBe('failed');
    expect(snap.error).toBe(MANUAL_LARK_SETUP_ERRORS.botFeatureDisabled);
    expect(snap.apiCode).toBe(code);
    expect(snap.message).toContain(String(code));
    expect(JSON.stringify(snap)).not.toContain(SYNTHETIC_SECRET);
    expect(JSON.stringify(snap)).not.toContain(SYNTHETIC_TOKEN);
    expect(detectUnusableOwners).not.toHaveBeenCalled();
    expect(startBotLive).not.toHaveBeenCalled();
    expect(existsSync(botsJsonPath)).toBe(false);
  });

  it('keeps manual setup moving with a sanitized warning when bot-info probe is transiently unavailable', async () => {
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL) => {
      const url = String(input);
      if (url.includes('/open-apis/auth/v3/tenant_access_token/internal')) {
        return new Response(JSON.stringify({ code: 0, tenant_access_token: SYNTHETIC_TOKEN, expire: 7200 }), { status: 200 });
      }
      if (url.includes('/open-apis/bot/v3/info/')) {
        return new Response('<html><body>502 Bad Gateway</body></html>', { status: 502 });
      }
      throw new Error(`unexpected fetch: ${url}`);
    }));

    const startBotLive = vi.fn(async () => ({ ok: true, message: 'botmux-0 已上线' }));
    const mgr = new BotOnboardingManager({
      botsJsonPath,
      detectUnusableOwners: async () => [],
      startBotLive,
    });
    const job = mgr.start({
      registrationMode: 'manual',
      brand: 'feishu',
      appId: 'cli_softprobe1',
      appSecret: SYNTHETIC_SECRET,
      allowedUsers: ['owner@example.com'],
      cliId: 'claude-code',
      workingDir: tmpDir,
    });
    await job.done;

    const snap = mgr.get(job.id)!;
    expect(snap.status).toBe('completed');
    expect(snap.botCapabilityWarning).toMatchObject({
      error: MANUAL_LARK_SETUP_ERRORS.network,
      networkSubtype: 'gateway',
      httpStatus: 502,
    });
    expect(JSON.stringify(snap)).not.toContain('Bad Gateway');
    expect(existsSync(botsJsonPath)).toBe(true);
    expect(startBotLive).toHaveBeenCalledWith('cli_softprobe1');
  });

  it('distinguishes platform_policy, network_error, api_refused, and manual_connect_failed without leaking sensitive data', async () => {
    const scenarios: Array<{
      name: string;
      fetchImpl: () => Promise<Response>;
      expectedError: string;
      expectedSubtype?: string;
      expectedCode?: number;
    }> = [
      {
        name: 'platform policy 21001',
        fetchImpl: async () => new Response(JSON.stringify({ code: 21001, msg: 'Access denied due to platform policy.' }), { status: 200 }),
        expectedError: MANUAL_LARK_SETUP_ERRORS.platformPolicy,
        expectedCode: 21001,
      },
      {
        name: 'proxy connect error',
        fetchImpl: async () => { throw new Error(`proxy failed at ${SYNTHETIC_PROXY_URL}`); },
        expectedError: MANUAL_LARK_SETUP_ERRORS.network,
        expectedSubtype: 'proxy',
      },
      {
        name: 'http 502 non-json gateway',
        fetchImpl: async () => new Response('<html>502 Bad Gateway</html>', { status: 502 }),
        expectedError: MANUAL_LARK_SETUP_ERRORS.network,
        expectedSubtype: 'gateway',
      },
      {
        name: 'unclassified api refusal 10019 with leaked token/secret',
        fetchImpl: async () => new Response(JSON.stringify({
          code: 10019,
          msg: `app disabled (${SYNTHETIC_SECRET}, Bearer ${SYNTHETIC_TOKEN})`,
        }), { status: 200 }),
        expectedError: MANUAL_LARK_SETUP_ERRORS.apiRefused,
        expectedCode: 10019,
      },
      {
        name: 'non-json 200 fallback',
        fetchImpl: async () => new Response('<html>Portal Sign-In</html>', { status: 200 }),
        expectedError: MANUAL_LARK_SETUP_ERRORS.unknown,
      },
    ];

    for (let i = 0; i < scenarios.length; i += 1) {
      const scenario = scenarios[i]!;
      vi.stubGlobal('fetch', vi.fn(scenario.fetchImpl));
      const mgr = new BotOnboardingManager({
        botsJsonPath,
        detectUnusableOwners: async () => [],
      });
      const job = mgr.start({
        registrationMode: 'manual',
        brand: i % 2 === 0 ? 'feishu' : 'lark',
        appId: `cli_case${i}`,
        appSecret: SYNTHETIC_SECRET,
        allowedUsers: ['owner@example.com'],
        cliId: 'claude-code',
        workingDir: tmpDir,
      });
      await job.done;

      const snap = mgr.get(job.id)!;
      expect(snap.status, scenario.name).toBe('failed');
      expect(snap.error, scenario.name).toBe(scenario.expectedError);
      if (scenario.expectedSubtype) expect(snap.networkSubtype, scenario.name).toBe(scenario.expectedSubtype);
      if (scenario.expectedCode) expect(snap.apiCode, scenario.name).toBe(scenario.expectedCode);
      const serialized = JSON.stringify(snap);
      expect(serialized, scenario.name).not.toContain(SYNTHETIC_SECRET);
      expect(serialized, scenario.name).not.toContain(SYNTHETIC_TOKEN);
      expect(serialized, scenario.name).not.toContain('proxy.corp.invalid');
      expect(serialized, scenario.name).not.toContain('proxy-pass-99');
      expect(serialized, scenario.name).not.toContain('Portal Sign-In');
      expect(existsSync(botsJsonPath), scenario.name).toBe(false);
    }
  });

  it('never leaks raw proxy hostnames, portless IPs, single-label hosts, or IPv6 into Dashboard failure or warning snapshots and classifies HTTP 408 as timeout', async () => {
    const rawProxyMgr = new BotOnboardingManager({
      botsJsonPath,
      validateCredentials: async () => ({
        ok: false,
        error: 'network',
        networkSubtype: 'proxy',
        detail: 'connect proxy.corp.invalid failed via corp-proxy 10.20.30.40 [2001:db8::1]',
        message: 'hosted proxy error: connect proxy.corp.invalid failed via corp-proxy 10.20.30.40 [2001:db8::1]',
      }),
      detectUnusableOwners: async () => [],
    });
    const proxyJob = rawProxyMgr.start({
      registrationMode: 'manual',
      brand: 'feishu',
      appId: 'cli_rawproxy1',
      appSecret: SYNTHETIC_SECRET,
      allowedUsers: ['owner@example.com'],
      cliId: 'claude-code',
      workingDir: tmpDir,
    });
    await proxyJob.done;
    const proxySnap = rawProxyMgr.get(proxyJob.id)!;
    expect(proxySnap.status).toBe('failed');
    expect(proxySnap.error).toBe(MANUAL_LARK_SETUP_ERRORS.network);
    expect(proxySnap.networkSubtype).toBe('proxy');
    expect(proxySnap.errorDetail).toBe('proxy_error');
    const proxySerialized = JSON.stringify(proxySnap);
    for (const leaked of ['proxy.corp.invalid', 'corp-proxy', '10.20.30.40', '2001:db8::1', SYNTHETIC_SECRET]) {
      expect(proxySerialized).not.toContain(leaked);
    }

    // Thrown proxy error during optional bot-info probe records sanitized warning with networkSubtype
    const warnMgr = new BotOnboardingManager({
      botsJsonPath,
      validateCredentials: async () => ({
        ok: true,
        tenantAccessToken: SYNTHETIC_TOKEN,
        tokenExpiresIn: 7200,
      }),
      probeBotCapability: async () => {
        throw new Error('proxy connect failed via corp-proxy 10.20.30.40 [2001:db8::1]');
      },
      detectUnusableOwners: async () => [],
      startBotLive: vi.fn(async () => ({ ok: true })),
    });
    const warnJob = warnMgr.start({
      registrationMode: 'manual',
      brand: 'feishu',
      appId: 'cli_warnproxy1',
      appSecret: SYNTHETIC_SECRET,
      allowedUsers: ['owner@example.com'],
      cliId: 'claude-code',
      workingDir: tmpDir,
    });
    await warnJob.done;
    const warnSnap = warnMgr.get(warnJob.id)!;
    expect(warnSnap.status).toBe('completed');
    expect(warnSnap.botCapabilityWarning).toMatchObject({
      error: MANUAL_LARK_SETUP_ERRORS.network,
      networkSubtype: 'proxy',
      detail: 'proxy_error',
    });
    for (const leaked of ['corp-proxy', '10.20.30.40', '2001:db8::1', SYNTHETIC_SECRET, SYNTHETIC_TOKEN]) {
      expect(JSON.stringify(warnSnap)).not.toContain(leaked);
    }

    // Clean bots.json before testing HTTP 408 failure
    rmSync(botsJsonPath, { force: true });
    vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(
      new Response(JSON.stringify({ code: 408, msg: 'Request Timeout via corp-proxy 10.20.30.40' }), { status: 408 }),
    ));
    const timeoutMgr = new BotOnboardingManager({
      botsJsonPath,
      detectUnusableOwners: async () => [],
    });
    const timeoutJob = timeoutMgr.start({
      registrationMode: 'manual',
      brand: 'lark',
      appId: 'cli_dash408',
      appSecret: SYNTHETIC_SECRET,
      allowedUsers: ['owner@example.com'],
      cliId: 'claude-code',
      workingDir: tmpDir,
    });
    await timeoutJob.done;
    const timeoutSnap = timeoutMgr.get(timeoutJob.id)!;
    expect(timeoutSnap.status).toBe('failed');
    expect(timeoutSnap.error).toBe(MANUAL_LARK_SETUP_ERRORS.network);
    expect(timeoutSnap.networkSubtype).toBe('timeout');
    expect(timeoutSnap.httpStatus).toBe(408);
    expect(JSON.stringify(timeoutSnap)).not.toContain('corp-proxy');
    expect(JSON.stringify(timeoutSnap)).not.toContain('10.20.30.40');
    for (const locale of ['zh', 'en'] as const) {
      ui.t = createDashboardTranslator(locale);
      const desc = manualFailureDescription(timeoutSnap);
      expect(desc).toBe(t('botOnboarding.manualFailedDescNetworkTimeout', { service: t('botOnboarding.serviceLark') }));
    }
  });

  it('stops cleanly when cancelled mid-bot-capability-probe without triggering detectUnusableOwners or overwriting cancellation', async () => {
    for (const lateResult of [
      { ok: true as const },
      { ok: false as const, error: 'bot_feature_disabled' as const, apiCode: 11205, detail: 'code=11205', message: 'bot disabled' },
      { ok: false as const, error: 'network' as const, networkSubtype: 'gateway' as const, httpStatus: 502, detail: 'HTTP 502', message: 'gateway' },
    ]) {
      let resolveProbe: ((value: typeof lateResult) => void) | undefined;
      let signalAborted = false;
      const detectUnusableOwners = vi.fn(async () => []);
      const startBotLive = vi.fn(async () => ({ ok: true }));
      const mgr = new BotOnboardingManager({
        botsJsonPath,
        validateCredentials: async () => ({ ok: true, tenantAccessToken: SYNTHETIC_TOKEN, tokenExpiresIn: 7200 }),
        probeBotCapability: (_appId, _secret, _brand, opts) => new Promise(res => {
          opts.signal?.addEventListener('abort', () => { signalAborted = true; });
          resolveProbe = res;
        }),
        detectUnusableOwners,
        startBotLive,
      });
      const job = mgr.start({
        registrationMode: 'manual',
        brand: 'feishu',
        appId: 'cli_cancelprobe',
        appSecret: SYNTHETIC_SECRET,
        allowedUsers: ['owner@example.com'],
        cliId: 'claude-code',
        workingDir: tmpDir,
      });
      while (!resolveProbe) await new Promise(r => setTimeout(r, 5));
      mgr.cancel(job.id);
      resolveProbe!(lateResult);
      await job.done;

      expect(signalAborted).toBe(true);
      expect(detectUnusableOwners).not.toHaveBeenCalled();
      expect(startBotLive).not.toHaveBeenCalled();
      expect(mgr.get(job.id)).toMatchObject({ status: 'failed', error: 'cancelled' });
      expect(existsSync(botsJsonPath)).toBe(false);
    }
  });

  it('catches unexpected local exceptions from credential check without leaking secret or proxy URL', async () => {
    const mgr = new BotOnboardingManager({
      botsJsonPath,
      validateCredentials: async () => {
        throw new Error(`local keystore failed for ${SYNTHETIC_SECRET} via ${SYNTHETIC_PROXY_URL}`);
      },
      detectUnusableOwners: async () => [],
    });
    const job = mgr.start({
      registrationMode: 'manual',
      brand: 'feishu',
      appId: 'cli_throw1',
      appSecret: SYNTHETIC_SECRET,
      allowedUsers: ['owner@example.com'],
      cliId: 'claude-code',
      workingDir: tmpDir,
    });
    await job.done;

    const snap = mgr.get(job.id)!;
    expect(snap.status).toBe('failed');
    expect(snap.error).toBe(MANUAL_LARK_SETUP_ERRORS.unknown);
    expect(JSON.stringify(snap)).not.toContain(SYNTHETIC_SECRET);
    expect(JSON.stringify(snap)).not.toContain('proxy.corp.invalid');
  });

  it('does not echo raw owner-check exceptions or internal hosts into the final snapshot', async () => {
    const mgr = new BotOnboardingManager({
      botsJsonPath,
      validateCredentials: async () => ({
        ok: true as const,
        tenantAccessToken: SYNTHETIC_TOKEN,
        tokenExpiresIn: 7200,
      }),
      probeBotCapability: async () => ({ ok: true as const }),
      detectUnusableOwners: async () => {
        throw new Error('connect to bastion.ops.myfirm failed');
      },
    });
    const job = mgr.start({
      registrationMode: 'manual',
      brand: 'feishu',
      appId: 'cli_ownerthrow1',
      appSecret: SYNTHETIC_SECRET,
      allowedUsers: ['owner@example.com'],
      cliId: 'claude-code',
      workingDir: tmpDir,
    });
    await job.done;

    const snap = mgr.get(job.id)!;
    expect(snap.status).toBe('failed');
    expect(snap.error).toBe('unexpected_error');
    expect(JSON.stringify(snap)).not.toContain('bastion.ops.myfirm');
    expect(snap.message).toContain('未预期错误');
  });
});

describe('Dashboard BotOnboardingDialog manual failure UI (zh & en)', () => {
  it('defines all manual setup feedback translations in both zh and en dashboard and CLI catalogs', () => {
    const zh = createDashboardTranslator('zh');
    const en = createDashboardTranslator('en');
    const keys = [
      'botOnboarding.serviceFeishu',
      'botOnboarding.serviceLark',
      'botOnboarding.manualFailedTitleCredentials',
      'botOnboarding.manualFailedTitleBotDisabled',
      'botOnboarding.manualFailedTitlePlatformPolicy',
      'botOnboarding.manualFailedTitleNetwork',
      'botOnboarding.manualFailedTitleApiRefused',
      'botOnboarding.manualFailedTitleOwner',
      'botOnboarding.manualFailedTitleGeneric',
      'botOnboarding.manualFailedDescCredentials',
      'botOnboarding.manualFailedDescBotDisabled',
      'botOnboarding.manualFailedDescPlatformPolicy',
      'botOnboarding.manualFailedDescApiRefused',
      'botOnboarding.manualFailedDescNetworkTimeout',
      'botOnboarding.manualFailedDescNetworkProxy',
      'botOnboarding.manualFailedDescNetworkTls',
      'botOnboarding.manualFailedDescNetworkDns',
      'botOnboarding.manualFailedDescNetworkGateway',
      'botOnboarding.manualFailedDescNetworkGeneric',
      'botOnboarding.manualFailedDescNonJson',
      'botOnboarding.manualFailedDescGeneric',
      'botOnboarding.manualOpenConsole',
    ];
    for (const key of keys) {
      expect(zh(key), `missing zh key ${key}`).not.toBe(key);
      expect(en(key), `missing en key ${key}`).not.toBe(key);
    }
    expect(cliZh['setup.credentials.connect_failed']).toBeTruthy();
    expect(cliEn['setup.credentials.connect_failed']).toBeTruthy();
  });

  it('never renders create-app title or compatibility-mode advice on manual setup failures, and localizes both zh & en', async () => {
    for (const locale of ['zh', 'en'] as const) {
      ui.t = createDashboardTranslator(locale);

      // Verifying state in manual mode must not say "App created"
      expect(statusText({ id: 'm0', status: 'verifying', registrationMode: 'manual' }))
        .toBe(t('botOnboarding.startingManual'));

      // Bot feature disabled: distinct title, actionable enable-bot text, no credential blame
      const botDisabledJob = {
        id: 'm1',
        status: 'failed' as const,
        registrationMode: 'manual' as const,
        brand: 'lark' as const,
        appId: 'cli_larknobot1',
        error: MANUAL_LARK_SETUP_ERRORS.botFeatureDisabled,
        apiCode: 11205,
        errorDetail: 'app do not have bot (code=11205)',
      };
      expect(statusText(botDisabledJob)).not.toBe(t('botOnboarding.createFailedTitle'));
      expect(statusText(botDisabledJob)).toBe(t('botOnboarding.manualFailedTitleBotDisabled'));
      expect(manualFailureDescription(botDisabledJob)).toContain('Lark');
      expect(manualFailureDescription(botDisabledJob)).not.toBe(t('botOnboarding.createFailedDescription'));

      // Fallback without message must not advise compatibility mode
      const unknownManualJob = {
        id: 'm2',
        status: 'failed' as const,
        registrationMode: 'manual' as const,
        brand: 'feishu' as const,
        error: MANUAL_LARK_SETUP_ERRORS.unknown,
      };
      expect(statusText(unknownManualJob)).toBe(t('botOnboarding.manualFailedTitleGeneric'));
      expect(manualFailureDescription(unknownManualJob)).toBe(
        t('botOnboarding.manualFailedDescGeneric', { service: t('botOnboarding.serviceFeishu') }),
      );
      expect(manualFailureDescription(unknownManualJob)).not.toBe(t('botOnboarding.createFailedDescription'));

      // API refusal displays only safe structured code, never untrusted raw text
      const refusedJob = {
        id: 'm3',
        status: 'failed' as const,
        registrationMode: 'manual' as const,
        brand: 'feishu' as const,
        error: MANUAL_LARK_SETUP_ERRORS.apiRefused,
        apiCode: 10019,
        errorDetail: 'blocked by gw.acme.company',
      };
      expect(manualFailureDescription(refusedJob)).toContain('code=10019');
      expect(manualFailureDescription(refusedJob)).not.toContain('gw.acme.company');

      // Completed warning with safe detail (even without apiCode) still shows code, while untrusted detail is suppressed
      const warningSafe = manualFailureDescription({
        id: 'm4',
        status: 'completed' as const,
        brand: 'feishu' as const,
        error: MANUAL_LARK_SETUP_ERRORS.apiRefused,
        errorDetail: 'code=10019',
      });
      expect(warningSafe).toContain('code=10019');
      const warningUntrusted = manualFailureDescription({
        id: 'm5',
        status: 'completed' as const,
        brand: 'feishu' as const,
        error: MANUAL_LARK_SETUP_ERRORS.apiRefused,
        errorDetail: 'blocked by gw.acme.company',
      });
      expect(warningUntrusted).not.toContain('gw.acme.company');
    }
  });

  it('renders safe structured api_refused warning on completed manual onboarding page without leaking untrusted text', async () => {
    for (const locale of ['zh', 'en'] as const) {
      ui.t = createDashboardTranslator(locale);
      vi.stubGlobal('window', {
        setTimeout: (fn: () => void, ms?: number) => setTimeout(fn, ms),
        clearTimeout: (id: ReturnType<typeof setTimeout>) => clearTimeout(id),
        setInterval: (fn: () => void, ms?: number) => setInterval(fn, ms),
        clearInterval: (id: ReturnType<typeof setInterval>) => clearInterval(id),
        dispatchEvent: vi.fn(),
        location: { hash: '' },
      });
      vi.stubGlobal('fetch', vi.fn(async (url: string) => {
        if (url === '/api/cli-options') {
          return new Response(JSON.stringify({
            options: [{ id: 'codex', label: 'Codex', modelChoices: [] }],
            ttadkModelSuggestions: [],
            webSession: { status: 'scan_required' },
          }), { status: 200 });
        }
        if (url.startsWith('/api/cli-options/')) {
          return new Response(JSON.stringify({ status: 'available', models: [] }), { status: 200 });
        }
        if (url === '/api/bot-onboarding/start') {
          return new Response(JSON.stringify({
            job: {
              id: 'job-manual-warn-refused',
              status: 'completed',
              registrationMode: 'manual',
              brand: 'feishu',
              appId: 'cli_uiwarn1',
              liveStarted: true,
              botCapabilityWarning: {
                error: MANUAL_LARK_SETUP_ERRORS.apiRefused,
                detail: 'code=10019',
              },
            },
          }), { status: 202 });
        }
        throw new Error(`unexpected url: ${url}`);
      }));

      await act(async () => {
        renderer = TestRenderer.create(React.createElement(BotOnboardingDialog, { open: true, onClose: () => undefined }));
      });
      await flush();

      const connMenu = renderer!.root.findByProps({ id: 'ob-connection' });
      await act(async () => connMenu.props.onChange('manual'));
      await flush();
      await act(async () => {
        renderer!.root.findByProps({ id: 'ob-app-id' }).props.onChange({ currentTarget: { value: 'cli_uiwarn1' } });
        renderer!.root.findByProps({ id: 'ob-app-secret' }).props.onChange({ currentTarget: { value: SYNTHETIC_SECRET } });
        renderer!.root.findByProps({ id: 'ob-manual-owner' }).props.onChange({ currentTarget: { value: 'owner@example.com' } });
      });
      await flush();
      await act(async () => {
        renderer!.root.findByProps({ id: 'onboarding-form' }).props.onSubmit({ preventDefault() {} });
      });
      await flush();

      const fullText = textOf(renderer!.root);
      expect(fullText, locale).toContain(t('botOnboarding.manualProbeWarning'));
      expect(fullText, locale).toContain('code=10019');
      expect(fullText, locale).not.toContain(t('botOnboarding.manualFailedDescGeneric', { service: t('botOnboarding.serviceFeishu') }));
      await act(async () => renderer!.unmount());
      renderer = undefined;
    }
  });

  it('renders bot-disabled console link and back-to-form action (no compatibility mode button) in BotOnboardingDialog', async () => {
    ui.t = createDashboardTranslator('zh');
    vi.stubGlobal('window', {
      setTimeout: (fn: () => void, ms?: number) => setTimeout(fn, ms),
      clearTimeout: (id: ReturnType<typeof setTimeout>) => clearTimeout(id),
      setInterval: (fn: () => void, ms?: number) => setInterval(fn, ms),
      clearInterval: (id: ReturnType<typeof setInterval>) => clearInterval(id),
      dispatchEvent: vi.fn(),
      location: { hash: '' },
    });
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url === '/api/cli-options') {
        return new Response(JSON.stringify({
          options: [{ id: 'codex', label: 'Codex', modelChoices: [] }],
          ttadkModelSuggestions: [],
          webSession: { status: 'scan_required' },
        }), { status: 200 });
      }
      if (url.startsWith('/api/cli-options/')) {
        return new Response(JSON.stringify({ status: 'available', models: [] }), { status: 200 });
      }
      if (url === '/api/bot-onboarding/start') {
        return new Response(JSON.stringify({
          job: {
            id: 'job-manual-nobot',
            status: 'failed',
            registrationMode: 'manual',
            brand: 'feishu',
            appId: 'cli_uinobot1',
            error: MANUAL_LARK_SETUP_ERRORS.botFeatureDisabled,
            apiCode: 230006,
            errorDetail: 'Bot ability is not activated. (code=230006)',
            message: formatLarkSetupFailureFeedback({
              kind: 'bot_feature_disabled',
              brand: 'feishu',
              apiCode: 230006,
            }, 'zh'),
          },
        }), { status: 202 });
      }
      throw new Error(`unexpected url: ${url}`);
    }));

    await act(async () => {
      renderer = TestRenderer.create(React.createElement(BotOnboardingDialog, { open: true, onClose: () => undefined }));
    });
    await flush();

    // Switch to manual connection mode and fill fields
    const connMenu = renderer!.root.findByProps({ id: 'ob-connection' });
    await act(async () => connMenu.props.onChange('manual'));
    await flush();
    await act(async () => {
      renderer!.root.findByProps({ id: 'ob-app-id' }).props.onChange({ currentTarget: { value: 'cli_uinobot1' } });
      renderer!.root.findByProps({ id: 'ob-app-secret' }).props.onChange({ currentTarget: { value: SYNTHETIC_SECRET } });
      renderer!.root.findByProps({ id: 'ob-manual-owner' }).props.onChange({ currentTarget: { value: 'owner@example.com' } });
    });
    await flush();
    await act(async () => {
      renderer!.root.findByProps({ id: 'onboarding-form' }).props.onSubmit({ preventDefault() {} });
    });
    await flush();

    const fullText = textOf(renderer!.root);
    expect(fullText).toContain(t('botOnboarding.manualFailedTitleBotDisabled'));
    expect(fullText).not.toContain(t('botOnboarding.createFailedTitle'));
    expect(fullText).not.toContain(t('botOnboarding.compatibilityMode'));
    expect(fullText).not.toContain(SYNTHETIC_SECRET);
    const consoleLinks = renderer!.root.findAll(
      node => node.type === 'a' && node.props.href === 'https://open.feishu.cn/app/cli_uinobot1',
    );
    expect(consoleLinks).toHaveLength(1);
    const backButtons = renderer!.root.findAll(
      node => node.type === 'button' && textOf(node).trim() === t('botOnboarding.backToForm'),
    );
    expect(backButtons).toHaveLength(1);
  });
});

describe('CLI scripted manual setup end-to-end against loopback fake Feishu OpenAPI', () => {
  it('classifies 11205 bot-disabled, 21001 platform policy, and 502 gateway errors without writing bots.json or leaking secret', async () => {
    let scenario: 'ok' | 'bot_disabled' | 'policy' | 'gateway502' | 'refused_unlisted_domain' | 'probe_gateway' = 'bot_disabled';
    const server = createServer((req, res) => {
      if (req.method === 'POST' && req.url === '/open-apis/auth/v3/tenant_access_token/internal') {
        if (scenario === 'policy') {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ code: 21001, msg: `Access denied due to platform policy (${SYNTHETIC_SECRET})` }));
          return;
        }
        if (scenario === 'refused_unlisted_domain') {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ code: 10019, msg: 'blocked by gw.acme.company and squid.dc1.myorg' }));
          return;
        }
        if (scenario === 'gateway502') {
          res.writeHead(502, { 'content-type': 'text/html' });
          res.end('<html><body>502 Bad Gateway</body></html>');
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ code: 0, tenant_access_token: SYNTHETIC_TOKEN, expire: 7200 }));
        return;
      }
      if (req.method === 'GET' && req.url === '/open-apis/bot/v3/info/') {
        if (scenario === 'bot_disabled') {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ code: 11205, msg: 'app do not have bot' }));
          return;
        }
        if (scenario === 'probe_gateway') {
          res.writeHead(502, { 'content-type': 'text/html' });
          res.end('<html><body>502 Bad Gateway</body></html>');
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ code: 0, bot: { open_id: 'ou_cli_bot', activate_status: 2 } }));
        return;
      }
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ code: 404 }));
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const port = (server.address() as { port: number }).port;
    const baseUrl = `http://127.0.0.1:${port}`;

    const runCliAdd = async (appId: string) => {
      const home = mkdtempSync(join(tmpDir, 'cli-home-'));
      const botsPath = join(home, '.botmux', 'bots.json');
      const child = spawnTsScript(resolve('src/cli.ts'), [
        'setup', 'add',
        '--app-id', appId,
        '--app-secret', SYNTHETIC_SECRET,
        '--allowed-users', 'owner@example.com',
        '--cli', 'mira',
        '--working-dir', home,
        '--json',
      ], {
        env: {
          ...process.env,
          HOME: home,
          USERPROFILE: home,
          BOTS_CONFIG: botsPath,
          SESSION_DATA_DIR: join(home, '.botmux', 'data'),
          BOTMUX_FEISHU_OPEN_API_BASE_URL: baseUrl,
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let stdout = '';
      let stderr = '';
      child.stdout!.on('data', chunk => { stdout += chunk; });
      child.stderr!.on('data', chunk => { stderr += chunk; });
      const timer = setTimeout(() => child.kill('SIGKILL'), 15_000);
      const [status] = await once(child, 'close');
      clearTimeout(timer);
      return { status, stdout, stderr, botsPath };
    };

    try {
      scenario = 'bot_disabled';
      const rBotDisabled = await runCliAdd('cli_clinobot1');
      expect(rBotDisabled.status).toBe(1);
      const outBotDisabled = JSON.parse(rBotDisabled.stdout);
      expect(outBotDisabled).toMatchObject({ ok: false, errorCode: 'bot_feature_disabled', apiCode: 11205 });
      expect(rBotDisabled.stdout).not.toContain(SYNTHETIC_SECRET);
      expect(rBotDisabled.stdout).not.toContain(SYNTHETIC_TOKEN);
      expect(existsSync(rBotDisabled.botsPath)).toBe(false);

      scenario = 'policy';
      const rPolicy = await runCliAdd('cli_clipolicy1');
      expect(rPolicy.status).toBe(1);
      const outPolicy = JSON.parse(rPolicy.stdout);
      expect(outPolicy).toMatchObject({ ok: false, errorCode: 'platform_policy', apiCode: 21001 });
      expect(rPolicy.stdout).not.toContain(SYNTHETIC_SECRET);
      expect(existsSync(rPolicy.botsPath)).toBe(false);

      scenario = 'refused_unlisted_domain';
      const rUnlisted = await runCliAdd('cli_cliref1');
      expect(rUnlisted.status).toBe(1);
      const outUnlisted = JSON.parse(rUnlisted.stdout);
      expect(outUnlisted).toMatchObject({ ok: false, errorCode: 'api_refused', apiCode: 10019 });
      expect(rUnlisted.stdout).toContain('code=10019');
      expect(rUnlisted.stdout).not.toContain('gw.acme.company');
      expect(rUnlisted.stdout).not.toContain('squid.dc1.myorg');
      expect(existsSync(rUnlisted.botsPath)).toBe(false);

      scenario = 'gateway502';
      const rGateway = await runCliAdd('cli_cligw1');
      expect(rGateway.status).toBe(1);
      const outGateway = JSON.parse(rGateway.stdout);
      expect(outGateway).toMatchObject({ ok: false, errorCode: 'network' });
      expect(rGateway.stdout).not.toContain('502 Bad Gateway');
      expect(existsSync(rGateway.botsPath)).toBe(false);

      scenario = 'probe_gateway';
      const rProbeGateway = await runCliAdd('cli_probegw1');
      expect(rProbeGateway.status, rProbeGateway.stderr || rProbeGateway.stdout).toBe(0);
      const outProbeGateway = JSON.parse(rProbeGateway.stdout);
      expect(outProbeGateway.ok).toBe(true);
      expect(outProbeGateway.warnings?.[0]).toContain('HTTP 502');
      expect(rProbeGateway.stdout).not.toContain('Bad Gateway');
      const savedProbeGateway = JSON.parse(readFileSync(rProbeGateway.botsPath, 'utf8'));
      expect(savedProbeGateway).toHaveLength(1);
      expect(savedProbeGateway[0].larkAppId).toBe('cli_probegw1');

      scenario = 'ok';
      const rOk = await runCliAdd('cli_cliok1');
      expect(rOk.status, rOk.stderr || rOk.stdout).toBe(0);
      const outOk = JSON.parse(rOk.stdout);
      expect(outOk.ok).toBe(true);
      const saved = JSON.parse(readFileSync(rOk.botsPath, 'utf8'));
      expect(saved).toHaveLength(1);
      expect(saved[0].larkAppId).toBe('cli_cliok1');
    } finally {
      server.closeAllConnections();
      await new Promise<void>(done => server.close(() => done()));
    }
  });
});
