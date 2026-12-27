/**
 * Regression for #5537: a callback URL with malformed percent-encoding
 * (`code=%`, `state=%E0%A4%A`, ...) must yield a structured failure, never an
 * uncaught URIError. The Feishu authorization-card submit path and the Dashboard
 * broadcast path both consume these parsers.
 *
 * Assertions pin the stable status contract — callers decide success solely by
 * the leading success marker — and the structured `matched`/`ok` fields, not the
 * wording of the Chinese message.
 */
import './helpers/require-fenced-data-dir.js';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  callbackOrigin,
  generateAuthUrl,
  handleCallbackUrl,
  handleCallbackUrlDetailed,
  isCallbackUrl,
  parseOAuthCallbackParams,
  tryHandleCallbackUrl,
} from '../src/utils/user-token.js';

const VALID_STATE = 'a'.repeat(64);
const pendingFile = (state: string) =>
  join(homedir(), '.botmux', 'data', 'oauth-pending', `${state}.json`);

// Production callers (user-authorization-card submit, tryHandleCallbackUrl) treat
// the leading success marker as the only success signal; everything else is an
// error the user can act on. The failure marker is the matching status class.
function expectStructuredFailure(result: { message: string } | null): void {
  expect(result).not.toBeNull();
  expect(typeof result!.message).toBe('string');
  expect(result!.message.length).toBeGreaterThan(0);
  expect(result!.message.startsWith('✅')).toBe(false);
  expect(result!.message.startsWith('❌')).toBe(true);
}

describe('malformed percent-encoding in OAuth callback params (#5537)', () => {
  it.each([
    ['an isolated percent in code', `http://127.0.0.1:9768/callback?code=%&state=${VALID_STATE}`],
    ['a truncated escape in code', `http://127.0.0.1:9768/callback?code=%E0%A4&state=${VALID_STATE}`],
    ['an invalid UTF-8 escape in code', `http://127.0.0.1:9768/callback?code=%E0%A4%A&state=${VALID_STATE}`],
    ['a malformed escape in state', `http://127.0.0.1:9768/callback?code=ok&state=%E0%A4%A`],
    ['an isolated percent in state', `http://127.0.0.1:9768/callback?code=ok&state=%`],
  ])('handleCallbackUrlDetailed resolves to a structured failure for %s', async (_name, url) => {
    // A rejection (the old URIError escaping to the event layer) fails the test;
    // the resolved value must be a structured failure rather than null.
    const result = await handleCallbackUrlDetailed(url);
    expect(result).not.toBeNull();
    expectStructuredFailure(result);
  });

  it('handleCallbackUrl returns the failure text instead of throwing', async () => {
    const message = await handleCallbackUrl(
      `http://127.0.0.1:9768/callback?code=%&state=${VALID_STATE}`,
    );
    expect(message.startsWith('✅')).toBe(false);
    expect(message.startsWith('❌')).toBe(true);
  });

  it('returns null for a URL that is not a callback at all', async () => {
    await expect(handleCallbackUrlDetailed('https://example.com/not-a-callback')).resolves.toBeNull();
  });

  it('still reaches the pending-state branch for well-formed input with an unknown state', async () => {
    const result = await handleCallbackUrlDetailed(
      `http://127.0.0.1:9768/callback?code=abc&state=${VALID_STATE}`,
    );
    expectStructuredFailure(result);
  });

  it('does not consume a pending state when the callback encoding is invalid', async () => {
    const { state } = generateAuthUrl('cli_malformed_encoding_test', 'secret', 'feishu');
    const file = pendingFile(state);
    expect(existsSync(file)).toBe(true);

    const result = await handleCallbackUrlDetailed(
      `http://127.0.0.1/callback?code=%&state=${state}`,
    );
    expectStructuredFailure(result);

    // The decode guard sits before pending lookup/claim: the one-time state must
    // remain available for a corrected link, not be burned by a malformed one.
    expect(existsSync(file)).toBe(true);
  });

  it('tryHandleCallbackUrl reports a structured unmatched failure for malformed state instead of throwing', async () => {
    const result = await tryHandleCallbackUrl('http://127.0.0.1/callback?code=ok&state=%E0%A4%A');
    expect(result).not.toBeNull();
    expect(result!.ok).toBe(false);
    expect(result!.matched).toBe(false);
    expect(result!.message.startsWith('❌')).toBe(true);
  });

  it('tryHandleCallbackUrl matches a real pending state then delegates the malformed code to the guard', async () => {
    const { state } = generateAuthUrl('cli_malformed_encoding_test', 'secret', 'feishu');
    const result = await tryHandleCallbackUrl(
      `http://127.0.0.1/callback?code=%&state=${state}`,
      { expectedAppId: 'cli_malformed_encoding_test' },
    );
    expect(result).not.toBeNull();
    // Valid state decoded and matched the pending record (positive control);
    // the malformed code then produces a structured failure via detailed.
    expect(result!.matched).toBe(true);
    expect(result!.ok).toBe(false);
    expect(result!.message.startsWith('❌')).toBe(true);
  });

  it('keeps structured malformed-encoding failure when combined with #fragment and trailing whitespace', async () => {
    const { state } = generateAuthUrl('cli_malformed_fragment_test', 'secret', 'feishu');
    const file = pendingFile(state);
    const badCode = await tryHandleCallbackUrl(
      `  http://127.0.0.1/callback?code=%&state=${state}#_=_  \n`,
      { expectedAppId: 'cli_malformed_fragment_test' },
    );
    expect(badCode).not.toBeNull();
    expect(badCode!.matched).toBe(true);
    expect(badCode!.ok).toBe(false);
    expect(badCode!.message.startsWith('❌')).toBe(true);
    expect(existsSync(file)).toBe(true);

    const badState = await tryHandleCallbackUrl('http://127.0.0.1/callback?code=ok&state=%E0%A4%A#_=_  ');
    expect(badState).not.toBeNull();
    expect(badState!.matched).toBe(false);
    expect(badState!.ok).toBe(false);
    expect(badState!.message.startsWith('❌')).toBe(true);
  });
});

describe('OAuth callback #fragment and trailing whitespace parsing', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('parseOAuthCallbackParams strips #fragment and surrounding whitespace without hiding query values', () => {
    const withFragment = parseOAuthCallbackParams(
      `  http://127.0.0.1:9768/callback?code=code%231&state=${VALID_STATE}#_=_  \r\n`,
    );
    expect(withFragment).toMatchObject({
      code: 'code#1',
      state: VALID_STATE,
      codeMalformed: false,
      stateMalformed: false,
    });

    const reversed = parseOAuthCallbackParams(
      `http://127.0.0.1:9768/callback?state=${VALID_STATE}&code=clean_code#_=_`,
    );
    expect(reversed).toMatchObject({
      code: 'clean_code',
      state: VALID_STATE,
      codeMalformed: false,
      stateMalformed: false,
    });

    // Parameters placed inside the fragment must not leak into query parsing.
    const stateInFragment = parseOAuthCallbackParams(
      `http://127.0.0.1:9768/callback?code=clean_code#&state=${VALID_STATE}`,
    );
    expect(stateInFragment).toMatchObject({
      code: 'clean_code',
      rawState: null,
      codeMalformed: false,
      stateMalformed: false,
    });
  });

  it.each([
    ['#fragment after state', (state: string) => `http://127.0.0.1:9768/callback?code=pure_code&state=${state}#_=_`],
    ['#fragment after code', (state: string) => `http://127.0.0.1:9768/callback?state=${state}&code=pure_code#_=_`],
    ['surrounding whitespace + #fragment', (state: string) => `  http://127.0.0.1:9768/callback?code=pure_code&state=${state}#_=_  \n`],
  ])('matches origin and exchanges unpolluted code/state for %s', async (_label, buildUrl) => {
    const { state } = generateAuthUrl('cli_fragment_callback_test', 'secret', 'feishu', [], 'ou_fragment_user');
    const url = buildUrl(state);
    expect(isCallbackUrl(url)).toBe(true);
    expect(callbackOrigin(url)).toBe('own');

    let exchangedCode: string | undefined;
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const target = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (target.includes('/oauth/token')) {
        exchangedCode = JSON.parse(String(init?.body ?? '{}')).code;
        return Response.json({
          access_token: 'frag_at',
          refresh_token: 'frag_rt',
          token_type: 'Bearer',
          expires_in: 7200,
          refresh_token_expires_in: 604800,
          scope: 'im:message:readonly offline_access',
        });
      }
      return Response.json({ code: 0, data: { open_id: 'ou_fragment_user', name: 'Fragment User' } });
    }));

    const result = await tryHandleCallbackUrl(url, { expectedAppId: 'cli_fragment_callback_test' });
    expect(result).not.toBeNull();
    expect(result!.matched).toBe(true);
    expect(result!.ok).toBe(true);
    expect(result!.message.startsWith('✅')).toBe(true);
    expect(exchangedCode).toBe('pure_code');
  });

  it('ignores state hidden inside #fragment across callbackOrigin, tryHandleCallbackUrl, and handleCallbackUrlDetailed', async () => {
    const { state } = generateAuthUrl('cli_fragment_hidden_state', 'secret', 'feishu');
    const url = `http://127.0.0.1:9768/callback?code=abc#&state=${state}`;
    expect(callbackOrigin(url)).toBe('unknown');
    await expect(tryHandleCallbackUrl(url, { expectedAppId: 'cli_fragment_hidden_state' })).resolves.toBeNull();
    await expect(handleCallbackUrlDetailed(url, { expectedAppId: 'cli_fragment_hidden_state' })).resolves.toBeNull();
    expect(existsSync(pendingFile(state))).toBe(true);
  });
});
