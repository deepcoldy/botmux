/**
 * Regression for #5537: a callback URL with malformed percent-encoding
 * (`code=%`, `state=%E0%A4%A`, ...) must yield a structured user-facing
 * failure, never an uncaught URIError. The Feishu authorization-card submit
 * path and the Dashboard broadcast path both consume these parsers.
 */
import './helpers/require-fenced-data-dir.js';
import { describe, expect, it } from 'vitest';
import {
  generateAuthUrl,
  handleCallbackUrl,
  handleCallbackUrlDetailed,
  tryHandleCallbackUrl,
} from '../src/utils/user-token.js';

const VALID_STATE = 'a'.repeat(64);

describe('malformed percent-encoding in OAuth callback params (#5537)', () => {
  it.each([
    ['an isolated percent in code', `http://127.0.0.1:9768/callback?code=%&state=${VALID_STATE}`],
    ['a truncated escape in code', `http://127.0.0.1:9768/callback?code=%E0%A4&state=${VALID_STATE}`],
    ['an invalid UTF-8 escape in code', `http://127.0.0.1:9768/callback?code=%E0%A4%A&state=${VALID_STATE}`],
    ['a malformed escape in state', `http://127.0.0.1:9768/callback?code=ok&state=%E0%A4%A`],
    ['an isolated percent in state', `http://127.0.0.1:9768/callback?code=ok&state=%`],
  ])('handleCallbackUrlDetailed returns a structured failure for %s', async (_name, url) => {
    const result = await handleCallbackUrlDetailed(url);
    expect(result).not.toBeNull();
    expect(result?.message.startsWith('✅')).toBe(false);
    expect(result?.message).toContain('授权失败');
    expect(result?.message).toContain('格式无效');
  });

  it('handleCallbackUrl returns the same failure text instead of throwing', async () => {
    const message = await handleCallbackUrl(
      `http://127.0.0.1:9768/callback?code=%&state=${VALID_STATE}`,
    );
    expect(message).toContain('格式无效');
    expect(message.startsWith('✅')).toBe(false);
  });

  // Positive control: the decode guard must not mask the normal pending-state
  // path — a well-formed URL with an unknown state still reaches that check.
  it('well-formed URL with unknown state still reports state mismatch', async () => {
    const result = await handleCallbackUrlDetailed(
      `http://127.0.0.1:9768/callback?code=abc&state=${VALID_STATE}`,
    );
    expect(result?.message).toContain('state 不匹配');
  });

  it('tryHandleCallbackUrl returns a structured failure for malformed state instead of throwing', async () => {
    const result = await tryHandleCallbackUrl('http://127.0.0.1/callback?code=ok&state=%E0%A4%A');
    expect(result).not.toBeNull();
    expect(result?.ok).toBe(false);
    expect(result?.matched).toBe(false);
    expect(result?.message).toContain('格式无效');
  });

  it('tryHandleCallbackUrl routes malformed code with a real pending state to the decode guard', async () => {
    const { state } = generateAuthUrl('cli_malformed_encoding_test', 'secret', 'feishu');
    const result = await tryHandleCallbackUrl(
      `http://127.0.0.1/callback?code=%&state=${state}`,
      { expectedAppId: 'cli_malformed_encoding_test' },
    );
    expect(result?.matched).toBe(true);
    expect(result?.ok).toBe(false);
    expect(result?.message).toContain('格式无效');
  });
});
