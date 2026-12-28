import { describe, expect, it } from 'vitest';
import { substituteOwnerFailureNoticeKey, terminalSubstituteOwnerSendFailure } from '../src/core/substitute-owner-send-policy.js';

describe('substitute owner send retry policy', () => {
  it.each([
    'lark_send_network', 'lark_send_http_408', 'lark_send_http_429',
    'lark_send_http_500', 'lark_send_http_503', 'steward_send_timeout',
    'lark_send_transient_230049', 'lark_send_transient_230020', 'lark_send_transient_99991400',
  ])(
    'allows a real bounded retry for transient %s', code => {
      expect(terminalSubstituteOwnerSendFailure(code)).toBe(false);
    },
  );

  it.each([
    'delivery_uncertain', 'not_enabled', 'owner_not_authorized', 'transport_changed',
    'lark_send_rejected', 'lark_send_http_400', 'lark_send_http_401', 'lark_send_http_404',
  ])('stops the outer loop immediately for %s', code => {
    expect(terminalSubstituteOwnerSendFailure(code)).toBe(true);
  });

  it('does not weaken the plugin bridge uncertainty boundary', () => {
    expect(terminalSubstituteOwnerSendFailure('plugin_im_user_bridge_http_status:503')).toBe(false);
    expect(terminalSubstituteOwnerSendFailure('delivery_uncertain')).toBe(true);
  });

  it.each([
    { code: 'lark_send_network', key: 'worker.substitute_owner_send_failed_network' },
    { code: 'lark_send_http_408', key: 'worker.substitute_owner_send_failed_network' },
    { code: 'lark_send_http_503', key: 'worker.substitute_owner_send_failed_network' },
    { code: 'lark_send_transient_230049', key: 'worker.substitute_owner_send_failed_network' },
    { code: 'delivery_uncertain', key: 'worker.substitute_owner_send_failed_network' },
    { code: 'owner_not_authorized', key: 'worker.substitute_owner_send_failed_authorization' },
    { code: 'not_enabled', key: 'worker.substitute_owner_send_failed_authorization' },
    { code: 'lark_send_rejected', key: 'worker.substitute_owner_send_failed' },
  ])('selects the accurate failure category for $code', ({ code, key }) => {
    expect(substituteOwnerFailureNoticeKey(code)).toBe(key);
  });
});
