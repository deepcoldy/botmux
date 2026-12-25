import { describe, expect, it, vi } from 'vitest';
import {
  LARK_CAPABILITIES_PATH,
  probeLarkCapabilities,
} from '../src/platform/lark-capabilities-client.js';

const BINDING = {
  platformUrl: 'https://platform.example',
  machineToken: 'machine-secret-never-leak',
  machineId: 'machine-fixture',
};

const READY = {
  sendAsUserSupported: true,
  larkUserScopesStatus: 'known',
  userAuthorizedSendAsUser: true,
  platformCredentialsUrl: 'https://platform.example/credentials?scope=im%3Amessage.send_as_user',
};

function httpReturning(status: number, json: unknown) {
  const get = vi.fn(async () => ({ status, json }));
  return { get };
}

describe('lark capabilities client', () => {
  it('fails closed without a binding or machine token and performs no request', async () => {
    const http = httpReturning(200, READY);
    expect(await probeLarkCapabilities({}, { binding: null, http })).toMatchObject({
      bound: false, endpointDeployed: false, sendAsUserSupported: false, reason: 'unbound',
    });
    expect(await probeLarkCapabilities({}, { binding: { ...BINDING, machineToken: '' }, http })).toMatchObject({
      bound: true, sendAsUserSupported: false, reason: 'missing_machine_token',
    });
    expect(http.get).not.toHaveBeenCalled();
  });

  it('contains binding-store failures without leaking their error text', async () => {
    const options = Object.defineProperty({}, 'binding', {
      get: () => { throw new Error('unsafe binding machine-secret-never-leak'); },
    });
    const result = await probeLarkCapabilities({}, options);
    expect(result).toMatchObject({ reason: 'binding_unavailable', sendAsUserSupported: false });
    expect(JSON.stringify(result)).not.toContain(BINDING.machineToken);
  });

  it('uses machine auth, sends only a valid owner unionId, and parses forward-compatible fields', async () => {
    const http = httpReturning(200, {
      ...READY,
      readGroupAsUserSupported: true,
      readP2pAsUserSupported: true,
    });
    const result = await probeLarkCapabilities({ unionId: 'on_owner-123' }, {
      binding: BINDING, http, timeoutMs: 100,
    });
    expect(result).toEqual({
      bound: true,
      endpointDeployed: true,
      sendAsUserSupported: true,
      larkUserScopesStatus: 'known',
      userAuthorizedSendAsUser: true,
      readGroupAsUserSupported: true,
      readP2pAsUserSupported: true,
      platformCredentialsUrl: READY.platformCredentialsUrl,
      status: 200,
    });
    expect(http.get).toHaveBeenCalledOnce();
    const [url, options] = http.get.mock.calls[0];
    expect(url).toBe(`https://platform.example${LARK_CAPABILITIES_PATH}?unionId=on_owner-123`);
    expect(options).toMatchObject({
      headers: { authorization: 'Bearer machine-secret-never-leak' },
      timeoutMs: 100,
      freshConnection: true,
    });
    expect(options.signal).toBeInstanceOf(AbortSignal);
  });

  it('rejects a malformed person id instead of widening it into an unscoped probe', async () => {
    const http = httpReturning(200, READY);
    const result = await probeLarkCapabilities({ unionId: 'not a union id?admin=true' }, { binding: BINDING, http });
    expect(result).toMatchObject({ reason: 'invalid_union_id', sendAsUserSupported: false });
    expect(http.get).not.toHaveBeenCalled();
  });

  it('accepts an application-only unscoped response without inventing owner authorization', async () => {
    const http = httpReturning(200, {
      sendAsUserSupported: true,
      larkUserScopesStatus: 'known',
    });
    const result = await probeLarkCapabilities({}, { binding: BINDING, http });
    expect(result).toEqual({
      bound: true,
      endpointDeployed: true,
      sendAsUserSupported: true,
      larkUserScopesStatus: 'known',
      userAuthorizedSendAsUser: false,
      readGroupAsUserSupported: false,
      readP2pAsUserSupported: false,
      platformCredentialsUrl: 'https://platform.example/credentials?scope=im%3Amessage.send_as_user',
      status: 200,
    });
    expect(result.reason).toBeUndefined();
    expect(http.get.mock.calls[0][0]).toBe(`https://platform.example${LARK_CAPABILITIES_PATH}`);

    const insecure = await probeLarkCapabilities({}, {
      binding: { ...BINDING, platformUrl: 'http://platform.example' },
      http: httpReturning(200, { sendAsUserSupported: true, larkUserScopesStatus: 'known' }),
    });
    expect(insecure.sendAsUserSupported).toBe(true);
    expect(insecure.platformCredentialsUrl).toBeUndefined();
  });

  it('never accepts an affirmative owner bit from an unscoped response', async () => {
    const result = await probeLarkCapabilities({}, {
      binding: BINDING,
      http: httpReturning(200, { ...READY, userAuthorizedSendAsUser: true }),
    });
    expect(result.sendAsUserSupported).toBe(true);
    expect(result.userAuthorizedSendAsUser).toBe(false);
    expect(result.reason).toBeUndefined();
  });

  it('still requires a boolean owner verdict for a person-scoped probe', async () => {
    const result = await probeLarkCapabilities({ unionId: 'on_owner' }, {
      binding: BINDING,
      http: httpReturning(200, { sendAsUserSupported: true, larkUserScopesStatus: 'known' }),
    });
    expect(result).toMatchObject({
      sendAsUserSupported: false,
      userAuthorizedSendAsUser: false,
      reason: 'invalid_response',
    });
  });

  it('keeps platform support separate from the current owner authorization', async () => {
    const http = httpReturning(200, {
      ...READY,
      sendAsUserSupported: true,
      userAuthorizedSendAsUser: false,
      larkUserScopesError: 'scope_unavailable',
    });
    expect(await probeLarkCapabilities({}, { binding: BINDING, http })).toMatchObject({
      sendAsUserSupported: true,
      userAuthorizedSendAsUser: false,
      larkUserScopesError: 'scope_unavailable',
    });
  });

  it.each([
    { status: 404, json: {}, reason: 'not_deployed', deployed: false },
    { status: 401, json: { error: 'invalid_machine_token' }, reason: 'invalid_machine_token', deployed: true },
    { status: 403, json: { error: 'not_teammate' }, reason: 'not_teammate', deployed: true },
    { status: 403, json: { error: 'forbidden' }, reason: 'forbidden', deployed: true },
    { status: 503, json: { error: 'store_unavailable' }, reason: 'store_unavailable', deployed: true },
    { status: 503, json: { error: 'credential_vault_disabled' }, reason: 'credential_vault_disabled', deployed: true },
    { status: 400, json: { error: 'invalid' }, reason: 'invalid', deployed: true },
    { status: 500, json: { error: 'internal' }, reason: 'http_error', deployed: true },
  ])('fails closed for HTTP $status without echoing its body', async ({ status, json, reason, deployed }) => {
    const secretBody = { ...json, detail: 'machine-secret-never-leak' };
    const result = await probeLarkCapabilities({}, { binding: BINDING, http: httpReturning(status, secretBody) });
    expect(result).toMatchObject({
      endpointDeployed: deployed,
      sendAsUserSupported: false,
      userAuthorizedSendAsUser: false,
      readGroupAsUserSupported: false,
      readP2pAsUserSupported: false,
      reason,
      status,
    });
    expect(JSON.stringify(result)).not.toContain(BINDING.machineToken);
  });

  it('fails closed on network errors and real request deadlines without leaking transport text', async () => {
    const network = await probeLarkCapabilities({}, {
      binding: BINDING,
      http: { get: vi.fn(async () => { throw new Error(`failed with ${BINDING.machineToken}`); }) },
    });
    expect(network).toMatchObject({ reason: 'network', sendAsUserSupported: false });
    expect(JSON.stringify(network)).not.toContain(BINDING.machineToken);

    const timeout = await probeLarkCapabilities({}, {
      binding: BINDING,
      timeoutMs: 5,
      http: { get: vi.fn(() => new Promise(() => {})) },
    });
    expect(timeout).toMatchObject({ reason: 'timeout', sendAsUserSupported: false });
  });

  it.each([
    null,
    [[]],
    {},
    { ...READY, larkUserScopesStatus: undefined },
    { ...READY, sendAsUserSupported: 'yes' },
    { ...READY, userAuthorizedSendAsUser: 'yes' },
  ])('rejects malformed success payloads: %j', async json => {
    const result = await probeLarkCapabilities({}, { binding: BINDING, http: httpReturning(200, json) });
    expect(result).toMatchObject({
      endpointDeployed: true, sendAsUserSupported: false, reason: 'invalid_response',
    });
  });

  it('treats an unknown upstream scope status as unavailable, never optimistic', async () => {
    const result = await probeLarkCapabilities({}, {
      binding: BINDING,
      http: httpReturning(200, { ...READY, larkUserScopesStatus: 'unknown', larkUserScopesError: 'scope_unavailable' }),
    });
    expect(result).toMatchObject({
      sendAsUserSupported: false,
      userAuthorizedSendAsUser: false,
      larkUserScopesStatus: 'unknown',
      larkUserScopesError: 'scope_unavailable',
      reason: 'lark_user_scopes_unknown',
    });
  });

  it('maps secret-bearing unknown upstream fields to fixed local values', async () => {
    const result = await probeLarkCapabilities({}, {
      binding: BINDING,
      http: httpReturning(200, {
        ...READY,
        larkUserScopesStatus: `unknown:${BINDING.machineToken}`,
        larkUserScopesError: BINDING.machineToken,
      }),
    });
    expect(result).toMatchObject({
      larkUserScopesStatus: 'unknown', reason: 'lark_user_scopes_unknown', sendAsUserSupported: false,
    });
    expect(result.larkUserScopesError).toBeUndefined();
    expect(JSON.stringify(result)).not.toContain(BINDING.machineToken);
  });

  it('defaults optional capabilities to false and refuses a cross-origin authorization link', async () => {
    const result = await probeLarkCapabilities({}, {
      binding: BINDING,
      http: httpReturning(200, {
        ...READY,
        platformCredentialsUrl: `https://attacker.example/credentials?token=${BINDING.machineToken}`,
        readGroupAsUserSupported: 'true',
      }),
    });
    expect(result).toMatchObject({
      sendAsUserSupported: true,
      readGroupAsUserSupported: false,
      readP2pAsUserSupported: false,
    });
    expect(result.platformCredentialsUrl).toBeUndefined();
    expect(JSON.stringify(result)).not.toContain(BINDING.machineToken);
  });
});
