/**
 * Unit tests for formatLarkError — condensing the Lark SDK's raw AxiosError into
 * a single triage line (status + code/msg/log_id) without leaking the bearer
 * token or dumping the stack/config blob.
 *
 * Run:  bun run test -- test/lark-error-format.test.ts
 */
import { describe, it, expect, vi } from 'vitest';

// bot-registry imports the Lark SDK at module load — stub it so the test needn't
// open real connections.
vi.mock('@larksuiteoapi/node-sdk', () => ({ Client: class {}, LoggerLevel: { error: 0 } }));

import { formatLarkError } from '../src/bot-registry.js';

describe('formatLarkError', () => {
  it('condenses an AxiosError with a Lark business error body to one line', () => {
    const err = {
      name: 'AxiosError',
      message: 'Request failed with status code 400',
      stack: 'AxiosError: ...long stack...',
      config: {
        method: 'patch',
        url: 'https://open.feishu.cn/open-apis/im/v1/messages/om_xxx',
        headers: { Authorization: 'Bearer t-secretToken' },
      },
      status: 400,
      response: {
        status: 400,
        data: { code: 99991400, msg: 'request trigger frequency limit', log_id: 'LOG123' },
      },
    };
    const line = formatLarkError(err);
    expect(line).toBe('PATCH im/v1/messages/om_xxx → 400 code=99991400 "request trigger frequency limit" log_id=LOG123');
  });

  it('never leaks the bearer token or stack', () => {
    const err = {
      name: 'AxiosError',
      config: { method: 'get', url: 'https://open.feishu.cn/open-apis/contact/v3/users/ou_x', headers: { Authorization: 'Bearer t-leakme' } },
      status: 400,
      stack: 'secret stack frames',
    };
    const line = formatLarkError(err) ?? '';
    expect(line).not.toContain('Bearer');
    expect(line).not.toContain('t-leakme');
    expect(line).not.toContain('secret stack');
    expect(line).toBe('GET contact/v3/users/ou_x → 400');
  });

  it('handles a status-only failure with no response body', () => {
    const err = {
      name: 'AxiosError',
      config: { method: 'get', url: 'https://open.feishu.cn/open-apis/contact/v3/users/ou_x' },
      status: 400,
    };
    expect(formatLarkError(err)).toBe('GET contact/v3/users/ou_x → 400');
  });

  it('preserves the transport code and message when no HTTP response exists', () => {
    const err = {
      name: 'AxiosError',
      code: 'ECONNREFUSED',
      message: 'connect ECONNREFUSED 127.0.0.1:1',
      config: {
        method: 'post',
        url: 'https://open.feishu.cn/open-apis/im/v1/messages',
        headers: { Authorization: 'Bearer t-secretToken' },
      },
    };
    expect(formatLarkError(err)).toBe(
      'POST im/v1/messages → ? ECONNREFUSED "connect ECONNREFUSED 127.0.0.1:1"',
    );

    expect(formatLarkError({
      name: 'AxiosError',
      message: 'timeout of 15000ms exceeded',
      config: { method: 'post', url: 'https://open.feishu.cn/open-apis/im/v1/messages' },
    })).toBe('POST im/v1/messages → ? "timeout of 15000ms exceeded"');
  });

  it('detects axios shape via config+response even without name', () => {
    const err = {
      config: { method: 'post', url: 'https://open.feishu.cn/open-apis/im/v1/messages' },
      response: { status: 403, data: { code: 230002, msg: 'bot not in chat' } },
    };
    expect(formatLarkError(err)).toBe('POST im/v1/messages → 403 code=230002 "bot not in chat"');
  });

  it('unwraps the nested array passed by the Lark SDK logger', () => {
    const sdkLoggerArg = [[{
      config: { method: 'post', url: 'https://open.feishu.cn/open-apis/im/v1/messages' },
      response: { status: 400, data: { code: 230022, msg: 'content contains sensitive information', log_id: 'LOG456' } },
    }]];
    expect(formatLarkError(sdkLoggerArg)).toBe(
      'POST im/v1/messages → 400 code=230022 "content contains sensitive information" log_id=LOG456',
    );
  });

  it('returns null for non-axios values so callers fall back', () => {
    expect(formatLarkError('plain string')).toBeNull();
    expect(formatLarkError({ hello: 'world' })).toBeNull();
    expect(formatLarkError(null)).toBeNull();
    expect(formatLarkError(42)).toBeNull();
  });

  it('preserves only whitelisted risk-control diagnostics from an empty 403 response', () => {
    const line = formatLarkError({
      name: 'AxiosError',
      config: {
        method: 'post',
        url: 'https://open.feishu.cn/open-apis/auth/v3/tenant_access_token/internal',
        data: { app_secret: 'private-app-secret' },
      },
      response: {
        status: 403,
        data: '',
        headers: {
          'X-Lsc-Code': '100000',
          'X-Lsc-Decision': '{"code":210001,"message":"Risk control blocked","private":"private-header"}',
          'X-Tt-Logid': '2027010115170000ABCDEF0123456789',
          Authorization: 'Bearer private-token',
          'Set-Cookie': 'private-cookie',
        },
      },
    });
    expect(line).toContain('x_lsc_code=100000');
    expect(line).toContain('lsc_decision_code=210001');
    expect(line).toContain('risk_control=blocked');
    expect(line).toContain('trace_id=20270101…6789');
    expect(line).not.toContain('private-');
    expect(line).not.toContain('2027010115170000ABCDEF0123456789');
  });

  it('does not infer risk control from HTTP 403 or an untrusted header value', () => {
    const line = formatLarkError({
      name: 'AxiosError',
      response: {
        status: 403,
        headers: {
          get: (name: string) => ({
            'x-lsc-code': '100000 private-secret',
            'x-lsc-decision': '{"code":999,"message":"Risk control blocked"}',
            'x-tt-logid': 'private-secret',
          }[name]),
        },
      },
    });
    expect(line).not.toContain('risk_control=blocked');
    expect(line).not.toContain('x_lsc_code=');
    expect(line).not.toContain('trace_id=');
    expect(line).not.toContain('private-secret');
  });

  it('supports an AxiosHeaders getter without treating a gateway code alone as risk control', () => {
    const headers = new Map([
      ['x-lsc-code', '100000'],
      ['x-lsc-decision', 'code=210001 / Risk control blocked'],
    ]);
    const error = { name: 'AxiosError', response: { status: 403, headers } };
    expect(formatLarkError(error)).toContain('risk_control=blocked');
    headers.delete('x-lsc-decision');
    expect(formatLarkError(error)).not.toContain('risk_control=blocked');
    headers.set('x-lsc-decision', '{"code":210001,"message":"unrelated rejection"}');
    expect(formatLarkError(error)).not.toContain('risk_control=blocked');
  });

  it.each([400, 500, undefined])('does not label status %s as a risk-control block', (status) => {
    const line = formatLarkError({
      name: 'AxiosError',
      response: {
        status,
        headers: { 'x-lsc-decision': '{"code":210001,"message":"Risk control blocked"}' },
      },
    });
    expect(line).toContain('lsc_decision_code=210001');
    expect(line).not.toContain('risk_control=blocked');
  });

  it('falls back gracefully when url is absent', () => {
    const err = { name: 'AxiosError', status: 500, response: { status: 500, data: { code: 1, msg: 'boom' } } };
    expect(formatLarkError(err)).toBe('→ 500 code=1 "boom"');
  });
});
