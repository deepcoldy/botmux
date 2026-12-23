import { describe, expect, it, vi } from 'vitest';

vi.mock('../src/services/session-store.js', () => ({
  getSession: (id: string) => (id === 'sess-owned'
    ? { sessionId: id, ownerOpenId: 'ou_owner', lastCallerOpenId: 'ou_last' }
    : id === 'sess-owner-only' ? { sessionId: id, ownerOpenId: 'ou_owner' }
    : undefined),
}));

import { renderSuperAgentContextBlock, setSuperAgentContextBlockProvider } from '../src/core/session-manager.js';

describe('renderSuperAgentContextBlock sender fallback', () => {
  it('falls back to the persisted last caller/owner for ordinary turns', () => {
    const seen: Array<{ senderOpenId?: string }> = [];
    setSuperAgentContextBlockProvider(input => { seen.push(input); return 'BLOCK'; });
    renderSuperAgentContextBlock('app', 'oc_group', 'sess-owned', undefined);
    renderSuperAgentContextBlock('app', 'oc_group', 'sess-owner-only', undefined);
    setSuperAgentContextBlockProvider(null);
    expect(seen[0]?.senderOpenId).toBe('ou_last');
    expect(seen[1]?.senderOpenId).toBe('ou_owner');
  });

  it('does not inherit the persisted owner for an explicitly anonymous Dashboard turn', () => {
    const seen: Array<{ senderOpenId?: string }> = [];
    setSuperAgentContextBlockProvider(input => { seen.push(input); return 'BLOCK'; });
    renderSuperAgentContextBlock('app', 'oc_group', 'sess-owner-only', undefined,
      { allowPersistedSenderFallback: false });
    // A named sender is always honored even when fallback is disabled.
    renderSuperAgentContextBlock('app', 'oc_group', 'sess-owner-only', 'ou_manager',
      { allowPersistedSenderFallback: false });
    setSuperAgentContextBlockProvider(null);
    expect(seen[0]?.senderOpenId).toBeUndefined();
    expect(seen[1]?.senderOpenId).toBe('ou_manager');
  });
});
