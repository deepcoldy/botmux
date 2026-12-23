import { describe, expect, it } from 'vitest';
import { parseTriggerUserAuthConfig, type TriggerUserAuthConfig } from '../src/services/trigger-user-auth.js';
import { larkBotDocumentDeliveryEnabled as enabled } from '../src/core/lark-document-delivery-policy.js';
const mixed = parseTriggerUserAuthConfig({ enabled: true, capabilities: ['bytecloud'], bytecloudExecution: 'read-machine-write-actor' })!;
const ineligiblePolicies: Array<TriggerUserAuthConfig | undefined> = [
  undefined,
  { ...mixed, enabled: false },
  { ...mixed, bytecloudExecution: 'trigger-user' },
  { ...mixed, capabilities: ['meego'] },
  { ...mixed, capabilities: ['bytecloud', 'lark-user'] },
  { ...mixed, capabilities: undefined, tools: ['bytedcli'] },
];

describe('Bot document delivery eligibility', () => {
  it('requires an explicit opt-in on an eligible mixed-mode Bot', () => {
    expect(enabled({ triggerUserAuth: mixed })).toBe(false);
    expect(enabled({ triggerUserAuth: mixed, larkBotDocumentDelivery: false })).toBe(false);
    expect(enabled({ triggerUserAuth: mixed, larkBotDocumentDelivery: 'true' as unknown as boolean })).toBe(false);
    expect(enabled({ triggerUserAuth: mixed, larkBotDocumentDelivery: true })).toBe(true);
  });

  it.each(ineligiblePolicies)('keeps the dormant opt-in ineffective for an ineligible policy %j', triggerUserAuth => {
    expect(enabled({ triggerUserAuth, larkBotDocumentDelivery: true })).toBe(false);
  });

  it('requires application binding while keeping explicit and inherited binding equivalent', () => {
    expect(enabled({ triggerUserAuth: mixed, larkBotDocumentDelivery: true, larkToolBinding: false })).toBe(false);
    expect(enabled({ triggerUserAuth: mixed, larkBotDocumentDelivery: true, larkToolBinding: true })).toBe(true);
  });
});
