import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as registry from '../src/bot-registry.js';
import * as client from '../src/im/lark/client.js';
import * as binding from '../src/platform/binding.js';
import * as relay from '../src/platform/auth-link-relay-client.js';
import * as identity from '../src/core/platform-credential-source.js';
import { outOfRangeEscalation } from '../src/core/auth-link-escalation.js';

let appId: string;
let sequence = 0;

beforeEach(() => {
  appId = `cli_escalation_${++sequence}`;
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-12-04T00:00:00Z'));
  vi.spyOn(registry, 'getBot').mockReturnValue({ config: { larkAppId: appId, name: 'Test bot' } } as any);
  vi.spyOn(registry, 'getDashboardAdminOpenIds').mockReturnValue(['ou_admin1', 'ou_admin2', 'ou_requester']);
  vi.spyOn(binding, 'readPlatformBinding').mockReturnValue(null);
  vi.spyOn(client, 'sendUserMessage').mockResolvedValue('om_notice');
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('outOfRangeEscalation', () => {
  it('shares concurrent admin notices and sends again after one hour', async () => {
    let finish!: (id: string) => void;
    vi.mocked(client.sendUserMessage).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const first = outOfRangeEscalation(appId, 'ou_requester').notifyAdmins();
    const second = outOfRangeEscalation(appId, 'ou_requester').notifyAdmins();
    expect(client.sendUserMessage).toHaveBeenCalledTimes(1);
    finish('om_notice');
    expect(await Promise.all([first, second])).toEqual([true, true]);
    expect(client.sendUserMessage).toHaveBeenCalledTimes(2);
    expect(vi.mocked(client.sendUserMessage).mock.calls.map(call => call[1])).toEqual(['ou_admin1', 'ou_admin2']);
    expect(vi.mocked(client.sendUserMessage).mock.calls[0][2]).not.toMatch(/https?:/);
    vi.advanceTimersByTime(59 * 60_000);
    expect(await outOfRangeEscalation(appId, 'ou_requester').notifyAdmins()).toBe(true);
    expect(client.sendUserMessage).toHaveBeenCalledTimes(2);
    vi.advanceTimersByTime(60_000);
    expect(await outOfRangeEscalation(appId, 'ou_requester').notifyAdmins()).toBe(true);
    expect(client.sendUserMessage).toHaveBeenCalledTimes(4);
  });

  it('retries after all admin sends failed', async () => {
    vi.mocked(client.sendUserMessage).mockRejectedValue(new Error('unavailable'));
    expect(await outOfRangeEscalation(appId, 'ou_requester').notifyAdmins()).toBe(false);
    vi.mocked(client.sendUserMessage).mockResolvedValue('om_notice');
    expect(await outOfRangeEscalation(appId, 'ou_requester').notifyAdmins()).toBe(true);
    expect(client.sendUserMessage).toHaveBeenCalledTimes(4);
  });

  it('stops sending to further admins when the request expires during a send', async () => {
    let current = true;
    let finish!: (id: string) => void;
    vi.mocked(client.sendUserMessage).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const sending = outOfRangeEscalation(appId, 'ou_requester', () => current).notifyAdmins();
    current = false;
    finish('om_notice');
    expect(await sending).toBe(true);
    expect(client.sendUserMessage).toHaveBeenCalledTimes(1);
  });

  it('uses the person union_id and stops a relay invalidated during lookup', async () => {
    vi.mocked(binding.readPlatformBinding).mockReturnValue({ platformUrl: 'https://platform.example.test', machineToken: 'mt-test', machineId: 'm-test' } as any);
    let current = true;
    const lookup = vi.spyOn(identity, 'platformUnionIdFor').mockResolvedValue('on_requester');
    const send = vi.spyOn(relay, 'relayAuthLinkViaPlatform').mockImplementation(async (_, opts) => opts?.isCurrent?.() === false ? 'unavailable' : 'sent');
    const escalation = outOfRangeEscalation(appId, 'ou_requester', () => current);
    expect(await escalation.relayViaPlatform!('authorization text')).toBe('sent');
    expect(send).toHaveBeenCalledExactlyOnceWith({ unionId: 'on_requester', appId, text: 'authorization text' }, { isCurrent: expect.any(Function) });
    lookup.mockImplementationOnce(async () => { current = false; return 'on_requester'; });
    expect(await escalation.relayViaPlatform!('expired text')).toBe('unavailable');
    expect(send).toHaveBeenCalledTimes(2);
  });

  it('checks the request again when an admin send leaves the egress queue', async () => {
    let current = true;
    vi.mocked(client.sendUserMessage).mockImplementationOnce(async (...args) => {
      current = false;
      await args[6]?.beforeWrite?.();
      return 'om_notice';
    });
    expect(await outOfRangeEscalation(appId, 'ou_requester', () => current).notifyAdmins()).toBe(false);
    expect(client.sendUserMessage).toHaveBeenCalledTimes(1);
  });
});
