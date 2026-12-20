import { describe, expect, it, vi } from 'vitest';
import { findInternalTaskLocalBot, localSignalPeer, requireInternalTaskLocalBot } from '../src/services/internal-task-local-bot.js';
import { loadBotConfigsCached, type BotConfig } from '../src/bot-registry.js';

vi.mock('../src/bot-registry.js', () => ({ loadBotConfigsCached: vi.fn() }));

const inventory = vi.mocked(loadBotConfigsCached);

describe('host inventory in one-daemon-per-bot deployments', () => {
  const sibling = { larkAppId: 'child', internalTaskExecution: { enabled: true, hostId: 'host' } };
  it('requires mutual card routing in the running and current host configuration', () => {
    const config = (id:string, other:string) => ({
      larkAppId:id, larkAppSecret:'test-'+id,
      internalTaskIngress:{enabled:true, presentation:'card', fixedChatId:'oc_fixed', peers:[{appId:other,receiverOpenId:'ou_peer'}]},
      internalTaskExecution:{enabled:true,hostId:'host',agents:[{appId:other,enabled:true,hostId:'host'}]},
    });
    const parent = config('parent','child'), child = config('child','parent');
    const running = structuredClone(parent) as unknown as BotConfig;
    const resolve = () => localSignalPeer(running,'child');
    inventory.mockReturnValue([parent, child]);
    expect(resolve()?.appId).toBe('child');
    parent.larkAppSecret = 'rotated-parent';
    expect(resolve()).toBeUndefined();
    parent.larkAppSecret = 'test-parent';
    parent.internalTaskExecution.agents[0].enabled = false;
    expect(resolve()).toBeUndefined();
    parent.internalTaskExecution.agents[0].enabled = true;
    child.internalTaskIngress.presentation = 'text';
    expect(resolve()).toBeUndefined();
    child.internalTaskIngress.presentation = 'card';
    child.internalTaskIngress.fixedChatId = 'oc_other';
    expect(resolve()).toBeUndefined();
    child.internalTaskIngress.fixedChatId = 'oc_fixed';
    child.internalTaskExecution.agents[0].hostId = 'remote';
    expect(resolve()).toBeUndefined();
    inventory.mockReturnValue([parent]);
    expect(resolve()).toBeUndefined();
  });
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
