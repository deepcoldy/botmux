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
import { describe, expect, it } from 'vitest';
import {
  generateAuthUrl,
  handleCallbackUrl,
  handleCallbackUrlDetailed,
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
});
