import { describe, expect, it } from 'vitest';
import {
  botPersonalSubstituteOwnerTarget,
  deploymentPersonalSubstituteOwnerTarget,
} from '../src/dashboard/personal-substitute-owner-defaults.js';

describe('personal substitute owner defaults', () => {
  it('uses the deployment union ID and display name without inventing app-scoped fields', () => {
    expect(deploymentPersonalSubstituteOwnerTarget({
      ownerUnionId: 'on_dashboard_owner', ownerName: ' Dashboard Owner ',
    })).toEqual({ unionId: 'on_dashboard_owner', name: 'Dashboard Owner' });
    expect(deploymentPersonalSubstituteOwnerTarget({ ownerUnionId: 'ou_not_union', ownerName: 'Wrong scope' })).toBeNull();
    expect(deploymentPersonalSubstituteOwnerTarget({})).toBeNull();
  });

  it('keeps the Bot’s declared open/union pair and only adopts a matching deployment name', () => {
    expect(botPersonalSubstituteOwnerTarget(
      { ownerOpenId: 'ou_bot_owner', ownerUnionId: 'on_bot_owner' },
      { resolvedAllowedUsers: ['ou_other_allowlisted', 'ou_bot_owner'] },
      { ownerUnionId: 'on_bot_owner', ownerName: 'Bot Owner' },
    )).toEqual({ openId: 'ou_bot_owner', unionId: 'on_bot_owner', name: 'Bot Owner' });

    expect(botPersonalSubstituteOwnerTarget(
      { ownerOpenId: 'ou_bot_owner', ownerUnionId: 'on_bot_owner' },
      undefined,
      { ownerUnionId: 'on_someone_else', ownerName: 'Someone Else' },
    )).toEqual({ openId: 'ou_bot_owner', unionId: 'on_bot_owner' });
  });

  it('falls back to the first live resolved owner without attaching unrelated identities', () => {
    expect(botPersonalSubstituteOwnerTarget(
      {},
      { resolvedAllowedUsers: ['invalid', 'ou_first', 'ou_second'] },
      { ownerUnionId: 'on_dashboard_owner', ownerName: 'Must Not Leak Onto Bot' },
    )).toEqual({ openId: 'ou_first' });
  });

  it('supports a declared union-only owner and rejects malformed or identity-less configs', () => {
    expect(botPersonalSubstituteOwnerTarget(
      { ownerUnionId: 'on_union_only' }, undefined,
      { ownerUnionId: 'on_union_only', ownerName: 'Union Owner' },
    )).toEqual({ unionId: 'on_union_only', name: 'Union Owner' });
    expect(botPersonalSubstituteOwnerTarget(
      { ownerOpenId: 'not-an-open-id', ownerUnionId: 'not-a-union-id' },
      { resolvedAllowedUsers: [] }, {},
    )).toBeNull();
  });
});
