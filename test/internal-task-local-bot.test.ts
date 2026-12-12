import { describe, expect, it, vi } from 'vitest';
import { findInternalTaskLocalBot, requireInternalTaskLocalBot } from '../src/services/internal-task-local-bot.js';

const inventory = vi.hoisted(() => vi.fn());
vi.mock('../src/bot-registry.js', () => ({ loadBotConfigsCached: inventory }));

describe('host inventory in one-daemon-per-bot deployments', () => {
  const sibling = { larkAppId: 'child', internalTaskExecution: { enabled: true, hostId: 'host' } };
  it('resolves an installed sibling independently of the process registry', () => {
    inventory.mockReturnValue([sibling]);
    expect(requireInternalTaskLocalBot('child', 'host')).toBe(sibling);
    expect(inventory).toHaveBeenCalledWith({ strictRead: true });
    expect(findInternalTaskLocalBot('other', 'host')).toBeUndefined();
    expect(() => requireInternalTaskLocalBot('other', 'host')).toThrow();
  });
  it('rejects stale, disabled, conflicting or ambiguous installations', () => {
    inventory.mockReturnValue([sibling]);
    expect(() => findInternalTaskLocalBot('child', 'wrong')).toThrow();
    inventory.mockReturnValue([{ ...sibling, internalTaskExecution: { enabled: false, hostId: 'host' } }]);
    expect(() => findInternalTaskLocalBot('child', 'host')).toThrow();
    inventory.mockReturnValue([sibling, sibling]);
    expect(() => findInternalTaskLocalBot('child', 'host')).toThrow();
    inventory.mockImplementation(() => { throw new Error('unreadable'); });
    expect(() => findInternalTaskLocalBot('child', 'host')).toThrow('unreadable');
  });
});
