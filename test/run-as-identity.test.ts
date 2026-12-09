import { describe, expect, it, vi } from 'vitest';
import { resolveRunAs, resolveWebhookUserIdentity, type RunAsDeps } from '../src/core/run-as.js';

function dependencies() {
  return {
    resolveAllowedUsersWithMap: vi.fn(async () => ({ map: new Map([['person@example.com', 'ou_person']]) })),
    resolveUnionIdFromOpenId: vi.fn(async (): Promise<string | null> => 'on_person'),
    canOperate: vi.fn(() => false),
  } satisfies RunAsDeps;
}

describe('connector-authorized webhook identity mapping', () => {
  it('resolves the verified caller without requiring Bot operation rights', async () => {
    const deps = dependencies();
    expect(await resolveWebhookUserIdentity('cli_bot', 'person@example.com', deps))
      .toEqual({ ok: true, openId: 'ou_person', unionId: 'on_person' });
    expect(deps.resolveAllowedUsersWithMap).toHaveBeenCalledWith('cli_bot', ['person@example.com']);
    expect(deps.resolveUnionIdFromOpenId).toHaveBeenCalledWith('cli_bot', 'ou_person');
    expect(deps.canOperate).not.toHaveBeenCalled();
  });

  it('continues enforcing the operation allowlist for ordinary runAs', async () => {
    const deps = dependencies();
    expect(await resolveRunAs('cli_bot', 'oc_chat', 'person@example.com', deps))
      .toEqual({ ok: false, reason: 'not_allowed' });
    expect(deps.canOperate).toHaveBeenCalledWith('cli_bot', 'oc_chat', 'ou_person', 'on_person');
    deps.canOperate.mockReturnValue(true);
    expect(await resolveRunAs('cli_bot', 'oc_chat', 'person@example.com', deps))
      .toEqual({ ok: true, openId: 'ou_person', unionId: 'on_person' });
  });

  it.each([undefined, '', 'malformed person'])('refuses invalid identity %s before lookup', async value => {
    const deps = dependencies();
    expect(await resolveWebhookUserIdentity('cli_bot', value, deps)).toEqual({ ok: false, reason: 'invalid' });
    expect(deps.resolveAllowedUsersWithMap).not.toHaveBeenCalled();
    expect(deps.canOperate).not.toHaveBeenCalled();
  });

  it('does not substitute another identity when the app cannot resolve the caller', async () => {
    const deps = dependencies();
    deps.resolveUnionIdFromOpenId.mockResolvedValue(null);
    expect(await resolveWebhookUserIdentity('cli_bot', 'person@example.com', deps))
      .toEqual({ ok: false, reason: 'unresolved' });
    expect(deps.canOperate).not.toHaveBeenCalled();
  });
});
