import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { preflightRequesterAuth } from '../src/core/requester-auth-preflight.js';
import * as botRegistry from '../src/bot-registry.js';
import * as credentialRecovery from '../src/core/credential-recovery.js';
import { ModelCredentialHealthStore } from '../src/services/credential-health.js';
import type { DaemonSession } from '../src/core/types.js';
import type { TrustedCaller } from '../src/types.js';
import type { TriggerUserAuthUserStatus } from '../src/services/trigger-user-auth-status.js';

const NOW = Date.parse('2026-12-01T01:00:00Z');

beforeEach(() => {
  vi.spyOn(botRegistry, 'getBotBrand').mockReturnValue('feishu');
  vi.spyOn(ModelCredentialHealthStore.prototype, 'hadToolLogin').mockReturnValue(true);
});

function caller(over: Partial<TrustedCaller> = {}): TrustedCaller {
  return {
    senderType: 'user',
    source: 'ordinary',
    requestLarkAppId: 'app-1',
    requestUserOpenId: 'ou_user_1',
    ...over,
  } as TrustedCaller;
}

function localConfig(source: 'local' | 'platform' | 'auto' = 'local', capabilities = ['bytecloud', 'lark-user']) {
  return {
    triggerUserAuth: {
      enabled: true,
      tools: ['bytedcli', 'lark-cli'],
      capabilities,
      credentialSource: { bytecloud: source, 'lark-user': source },
    },
  } as unknown as ReturnType<typeof botRegistry.getBot>['config'];
}

function toolStatus(over: Partial<TriggerUserAuthUserStatus['tools']['bytedcli']> = {}): TriggerUserAuthUserStatus {
  return {
    coverage: 'local-stores',
    tools: {
      bytedcli: { state: 'needs-login', basis: 'provider-probe', ...over },
      'lark-cli': { state: 'needs-login', basis: 'file-present', ...over },
      'user-token': { state: 'unknown', basis: 'expiry-check' },
    },
  };
}

function session(openId = 'ou_user_1', turnId = 'om_turn_1') {
  const trusted = caller({ requestUserOpenId: openId });
  const initConfig = { turnId, trustedCaller: trusted };
  const ds = {
    larkAppId: 'app-1',
    chatId: 'oc_chat_1',
    workerGeneration: 3,
    initConfig,
    activeInteractiveTurn: { turnId, caller: trusted },
    currentTurnId: turnId,
    session: { status: 'active', rootMessageId: 'om_root' },
  } as unknown as DaemonSession;
  return { ds, initConfig };
}

afterEach(() => { vi.restoreAllMocks(); });

describe('preflightRequesterAuth admission shape', () => {
  it.each([
    ['missing turn id', { turnId: undefined as string | undefined }, {}],
    ['bot sender', {}, { caller: caller({ senderType: 'bot' as never }) }],
    ['schedule creator', {}, { caller: caller({ source: 'schedule_creator' }) }],
    ['cross-app caller', {}, { caller: caller({ requestLarkAppId: 'app-other' }) }],
    ['non-open-id actor', {}, { caller: caller({ requestUserOpenId: 'on_union_1' }) }],
  ])('skips %s without querying or notifying', async (_name, dsOver, seamsOver) => {
    const { ds } = session();
    if (dsOver.turnId === undefined) (ds.initConfig as { turnId?: string }).turnId = undefined;
    const query = vi.fn(async () => toolStatus());
    const notify = vi.fn(async () => 'msg');
    const claim = vi.fn(() => ({ at: NOW, count: 1 }));
    await preflightRequesterAuth(ds, {
      config: localConfig(), query, notify, claim, now: () => NOW, ...seamsOver,
    });
    expect(query).not.toHaveBeenCalled();
    expect(notify).not.toHaveBeenCalled();
    expect(claim).not.toHaveBeenCalled();
  });

  it('does not query when no governed capability is sourced from the local machine', async () => {
    const { ds } = session();
    const query = vi.fn(async () => toolStatus());
    await preflightRequesterAuth(ds, {
      config: localConfig('platform'), query, notify: vi.fn(), claim: vi.fn(() => ({ at: NOW, count: 1 })), now: () => NOW,
    });
    expect(query).not.toHaveBeenCalled();
  });

  it('is inert when trigger-user auth is disabled', async () => {
    const { ds } = session();
    const query = vi.fn(async () => toolStatus());
    const config = { triggerUserAuth: { enabled: false, tools: ['bytedcli'] } } as unknown as ReturnType<typeof botRegistry.getBot>['config'];
    await preflightRequesterAuth(ds, { config, query, notify: vi.fn(), claim: vi.fn(() => ({ at: NOW, count: 1 })), now: () => NOW });
    expect(query).not.toHaveBeenCalled();
  });
});

describe('preflightRequesterAuth warnings', () => {
  it('warns the exact requester for each local needs-login tool and claims the cause', async () => {
    const { ds } = session('ou_warn_1');
    const query = vi.fn(async () => toolStatus());
    const claim = vi.fn(() => ({ at: NOW, count: 1 }));
    const notify = vi.fn(async () => 'msg-id');
    await preflightRequesterAuth(ds, { config: localConfig(), query, claim, notify, now: () => NOW });
    expect(query).toHaveBeenCalledWith({ appId: 'app-1', openId: 'ou_warn_1', brand: 'feishu' });
    expect(claim).toHaveBeenCalledTimes(2);
    expect(claim.mock.calls.map(call => call.slice(0, 3))).toEqual([
      ['app-1', 'ou_warn_1', 'bytedcli'],
      ['app-1', 'ou_warn_1', 'lark-cli'],
    ]);
    for (const call of claim.mock.calls) expect(call[3]).toBe('needs-login');
    expect(notify).toHaveBeenCalledTimes(2);
    expect(notify.mock.calls[0]![0]).toBe('app-1');
    expect(notify.mock.calls[0]![1]).toBe('ou_warn_1');
    expect(String(notify.mock.calls[0]![2])).toContain('bytedcli');
    expect(String(notify.mock.calls[1]![2])).toContain('lark-cli');
  });

  it('keeps the opening thread-reply turn current before beginNewTurn', async () => {
    const { ds } = session('ou_opening_1', 'om_opening');
    // First @ inside an existing thread: currentTurnId is unset until the turn
    // starts and the session root is the thread root, not the reply message.
    ds.currentTurnId = undefined;
    ds.currentReplyTarget = undefined;
    ds.openingDisplayTurnId = 'om_opening';
    ds.session.rootMessageId = 'om_root';
    const query = vi.fn(async () => toolStatus());
    const claim = vi.fn(() => ({ at: NOW, count: 1 }));
    const notify = vi.fn(async () => 'msg');
    await preflightRequesterAuth(ds, { config: localConfig(), query, claim, notify, now: () => NOW });
    expect(query).toHaveBeenCalledTimes(1);
    expect(notify).toHaveBeenCalledTimes(2);
  });

  it('does not notify when the notice claim is deduplicated', async () => {
    const { ds } = session('ou_claim_1');
    const notify = vi.fn(async () => 'msg');
    await preflightRequesterAuth(ds, {
      config: localConfig(), query: vi.fn(async () => toolStatus()),
      claim: vi.fn(() => undefined), notify, now: () => NOW,
    });
    expect(notify).not.toHaveBeenCalled();
  });

  it('throttles the status query per app and requester for 60 seconds', async () => {
    const { ds } = session('ou_throttle_1');
    let now = NOW;
    const query = vi.fn(async () => toolStatus());
    const claim = vi.fn(() => ({ at: NOW, count: 1 }));
    const notify = vi.fn(async () => 'msg');
    const seams = { config: localConfig(), query, claim, notify, now: () => now };
    await preflightRequesterAuth(ds, seams);
    now += 10_000;
    await preflightRequesterAuth(ds, seams);
    expect(query).toHaveBeenCalledTimes(1);
    expect(claim).toHaveBeenCalledTimes(2);
    now += 51_000;
    await preflightRequesterAuth(ds, seams);
    expect(query).toHaveBeenCalledTimes(2);
  });

  it('warns for an authorized tool expiring within 10 minutes but not a long-lived one', async () => {
    const { ds } = session('ou_expiry_1');
    const status = toolStatus({
      state: 'authorized',
      basis: 'provider-probe',
      expiresAt: new Date(NOW + 5 * 60_000).toISOString(),
    });
    status.tools['lark-cli'] = { state: 'authorized', basis: 'file-present' };
    const claim = vi.fn(() => ({ at: NOW, count: 1 }));
    const notify = vi.fn(async () => 'msg');
    await preflightRequesterAuth(ds, {
      config: localConfig(), query: vi.fn(async () => status), claim, notify, now: () => NOW,
    });
    expect(claim.mock.calls.map(call => call[2])).toEqual(['bytedcli']);
    expect(notify).toHaveBeenCalledTimes(1);
    expect(String(notify.mock.calls[0]![2])).toContain('bytedcli');
  });

  it('claims the same cause when only the expiry time moved, and resolves only a proven login', async () => {
    const claim = vi.fn(() => ({ at: NOW, count: 1 })); const resolve = vi.fn(); const notify = vi.fn(async () => 'msg');
    for (const [index, minutes] of [5, 7].entries()) {
      const { ds } = session(`ou_rollover_${index}`);
      const status = toolStatus({
        state: 'authorized', basis: 'expiry-check', expiresAt: new Date(NOW + minutes * 60_000).toISOString(),
      });
      status.tools['lark-cli'] = { state: 'unknown', basis: 'file-present' };
      await preflightRequesterAuth(ds, {
        config: localConfig(), query: vi.fn(async () => status), claim, resolve, notify, now: () => NOW,
      });
    }
    expect(claim.mock.calls.map(call => call.slice(2))).toEqual([['bytedcli', 'expiring'], ['bytedcli', 'expiring']]);
    expect(resolve.mock.calls.map(call => call[2])).toEqual(['bytedcli', 'bytedcli']);
  });

  it('keeps the per-tool source boundary when sources differ by capability', async () => {
    const { ds } = session('ou_source_2');
    const config = {
      triggerUserAuth: {
        enabled: true,
        tools: ['bytedcli', 'lark-cli'],
        capabilities: ['bytecloud', 'lark-user'],
        credentialSource: { bytecloud: 'local', 'lark-user': 'platform' },
      },
    } as unknown as ReturnType<typeof botRegistry.getBot>['config'];
    const claim = vi.fn(() => ({ at: NOW, count: 1 }));
    const notify = vi.fn(async () => 'msg');
    await preflightRequesterAuth(ds, {
      config, query: vi.fn(async () => toolStatus()), claim, notify, now: () => NOW,
    });
    expect(claim.mock.calls.map(call => call[2])).toEqual(['bytedcli']);
    expect(notify).toHaveBeenCalledTimes(1);
  });
});

describe('preflightRequesterAuth staleness fence', () => {
  it('discards the result when the worker generation changed during the query', async () => {
    const { ds } = session('ou_fence_gen');
    const query = vi.fn(async () => {
      ds.workerGeneration = 4;
      return toolStatus();
    });
    const claim = vi.fn(() => ({ at: NOW, count: 1 }));
    const notify = vi.fn(async () => 'msg');
    await preflightRequesterAuth(ds, { config: localConfig(), query, claim, notify, now: () => NOW });
    expect(claim).not.toHaveBeenCalled();
    expect(notify).not.toHaveBeenCalled();
  });

  it('discards the result when the active turn identity moved on', async () => {
    const { ds } = session('ou_fence_turn');
    const query = vi.fn(async () => {
      ds.currentTurnId = 'om_turn_other';
      return toolStatus();
    });
    const claim = vi.fn(() => ({ at: NOW, count: 1 }));
    const notify = vi.fn(async () => 'msg');
    await preflightRequesterAuth(ds, { config: localConfig(), query, claim, notify, now: () => NOW });
    expect(claim).not.toHaveBeenCalled();
    expect(notify).not.toHaveBeenCalled();
  });

  it('discards the result when the active caller changed', async () => {
    const { ds } = session('ou_fence_caller');
    const query = vi.fn(async () => {
      ds.activeInteractiveTurn = { turnId: 'om_turn_1', caller: caller({ requestUserOpenId: 'ou_other' }) };
      return toolStatus();
    });
    const claim = vi.fn(() => ({ at: NOW, count: 1 }));
    const notify = vi.fn(async () => 'msg');
    await preflightRequesterAuth(ds, { config: localConfig(), query, claim, notify, now: () => NOW });
    expect(claim).not.toHaveBeenCalled();
    expect(notify).not.toHaveBeenCalled();
  });
});

describe('preflightRequesterAuth and people who never logged in', () => {
  type Step = 'authorized' | 'needs-login' | 'logout';
  it.each<[string, Step[], number]>([
    ['never logged in: no notice', ['needs-login', 'needs-login'], 0],
    ['a working login: no notice', ['needs-login', 'authorized', 'authorized'], 0],
    ['a login that stopped working: one notice', ['authorized', 'needs-login', 'needs-login'], 1],
    ['a login withdrawn with /logout: no notice', ['authorized', 'logout', 'needs-login'], 0],
    ['a new login after a withdrawal stops working: one notice', ['authorized', 'logout', 'authorized', 'needs-login'], 1],
  ])('%s', async (name, steps, notices) => {
    const root = mkdtempSync(join(tmpdir(), 'login-notice-'));
    try {
      let now = NOW;
      const store = new ModelCredentialHealthStore(root, () => now);
      vi.mocked(ModelCredentialHealthStore.prototype.hadToolLogin).mockRestore();
      vi.spyOn(credentialRecovery, 'modelCredentialHealthStore').mockReturnValue(store);
      const notify = vi.fn(async () => 'msg');
      for (const step of steps) {
        now += 2 * 60_000;
        if (step === 'logout') store.forgetToolLogins('app-1', `ou_${name}`);
        else await preflightRequesterAuth(session(`ou_${name}`).ds, {
          config: localConfig('local', ['bytecloud']), query: async () => toolStatus({ state: step }), notify, now: () => now,
        });
      }
      expect(notify).toHaveBeenCalledTimes(notices);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
});

describe('preflightRequesterAuth when the notice cannot be sent', () => {
  const MINUTE = 60_000;
  const roots: string[] = [];
  afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

  /** The real notice store on disk, reopened for every turn as another process would. */
  function world(openId: string, send: (minute: number, tool: string) => Promise<string>) {
    const root = mkdtempSync(join(tmpdir(), 'tool-notice-')); roots.push(root);
    let now = NOW;
    let status = toolStatus();
    const sends: Array<{ minute: number; tool: string; uuid: string }> = [];
    const store = () => new ModelCredentialHealthStore(root, () => now);
    return {
      sends, store,
      minutes: (tool: string) => sends.filter(sent => sent.tool === tool).map(sent => sent.minute),
      report: (next: TriggerUserAuthUserStatus) => { status = next; },
      at: async (minute: number) => {
        now = NOW + minute * MINUTE;
        await preflightRequesterAuth(session(openId).ds, {
          config: localConfig(), query: async () => status, now: () => now,
          claim: (...args) => store().claimToolNotice(...args),
          resolve: (...args) => store().resolveToolLogin(...args),
          failed: (...args) => store().toolNoticeFailed(...args),
          notify: async (_app, _user, text, _type, uuid) => {
            const tool = text.includes('bytedcli') ? 'bytedcli' : 'lark-cli';
            sends.push({ minute, tool, uuid: uuid! });
            return send(minute, tool);
          },
        });
      },
    };
  }
  const lost = async (): Promise<string> => { throw new Error('timeout'); };

  it('sends again within minutes instead of 4 hours, then keeps the regular cadence', async () => {
    const w = world('ou_retry_1', async minute => { if (minute === 0) return lost(); return 'msg'; });
    for (let minute = 0; minute <= 300; minute += 2) await w.at(minute);
    expect(w.minutes('bytedcli')).toEqual([0, 6, 240]);
  });

  it('one tool failing neither rejects the preflight nor skips or retries the other', async () => {
    const w = world('ou_retry_2', async (_minute, tool) => tool === 'bytedcli' ? lost() : 'msg');
    for (const minute of [0, 2, 5]) await w.at(minute);
    expect(w.minutes('bytedcli')).toEqual([0, 5]);
    expect(w.minutes('lark-cli')).toEqual([0]);
  });

  it('sparse hourly activity with persistent failure does not loop hourly; cadence escalates', async () => {
    // Review R1 P2-1 end-to-end: activity every 61 minutes, every send fails.
    const w = world('ou_retry_8', lost);
    for (const minute of [0, 61, 122, 183, 244, 305, 366]) await w.at(minute);
    expect(w.minutes('bytedcli')).toEqual([0, 244]);
    // The uuid stays anchored to the first generation until the 4h generation.
    const bytedUuids = w.sends.filter(sent => sent.tool === 'bytedcli').map(sent => sent.uuid);
    expect(new Set(bytedUuids).size).toBe(2);
  });

  it('a retry-marker write failure still lets the next tool send', async () => {
    const { ds } = session('ou_marker_throw');
    const notify = vi.fn(async () => { throw new Error('send down'); });
    const failed = vi.fn(() => { throw new Error('disk full'); });
    await expect(preflightRequesterAuth(ds, {
      config: localConfig(), query: vi.fn(async () => toolStatus()),
      claim: vi.fn(() => ({ at: NOW, count: 1 })), notify, failed, now: () => NOW,
    })).resolves.toBeUndefined();
    expect(notify).toHaveBeenCalledTimes(2);
    expect(failed).toHaveBeenCalledTimes(2);
  });

  it('backs off while sending keeps failing, and reuses one uuid so a lost response cannot repeat the message', async () => {
    const w = world('ou_retry_3', lost);
    for (let minute = 0; minute <= 250; minute += 1) await w.at(minute);
    expect(w.minutes('bytedcli')).toEqual([0, 5, 10, 20, 40, 240, 245, 250]);
    const uuids = w.sends.filter(sent => sent.tool === 'bytedcli').map(sent => sent.uuid);
    expect(new Set(uuids.slice(0, 5)).size).toBe(1);
    expect(new Set(uuids.slice(5)).size).toBe(1);
    expect(uuids[5]).not.toBe(uuids[0]);
    expect(new Set(w.sends.map(sent => sent.uuid)).size).toBe(4);
  });

  it('only one process takes a due retry, and a late failure cannot reopen a newer claim', () => {
    world('ou_retry_4', lost);
    const args = ['app-1', 'ou_retry_4', 'bytedcli', 'needs-login'] as const;
    let now = NOW;
    const open = () => new ModelCredentialHealthStore(roots.at(-1)!, () => now);
    const first = open().claimToolNotice(...args)!;
    open().toolNoticeFailed(...args, first);
    now += 5 * MINUTE;
    expect(open().claimToolNotice(...args)).toEqual(first);
    expect(open().claimToolNotice(...args)).toBeUndefined();
    now = NOW + 240 * MINUTE;
    expect(open().claimToolNotice(...args)).toMatchObject({ count: 2 });
    open().toolNoticeFailed(...args, first);
    now += 60 * MINUTE;
    expect(open().claimToolNotice(...args)).toBeUndefined();
  });

  it('a failure from before a login cannot reopen the first notice of the next logout', () => {
    world('ou_retry_7', lost);
    const args = ['app-1', 'ou_retry_7', 'bytedcli', 'needs-login'] as const;
    let now = NOW;
    const store = new ModelCredentialHealthStore(roots.at(-1)!, () => now);
    const old = store.claimToolNotice(...args)!;
    store.resolveToolLogin('app-1', 'ou_retry_7', 'bytedcli');
    now += 60 * MINUTE;
    expect(store.claimToolNotice(...args)).toEqual({ at: now, count: 1 });
    store.toolNoticeFailed(...args, old);
    now += 10 * MINUTE;
    expect(store.claimToolNotice(...args)).toBeUndefined();
  });

  it('a login drops the pending retry, whether the send failed before or after it', async () => {
    const authorized = toolStatus({ state: 'authorized' });
    const before = world('ou_retry_5', lost);
    await before.at(0);
    before.report(authorized); await before.at(2);
    before.report(toolStatus()); await before.at(10);
    expect(before.minutes('bytedcli')).toEqual([0]);
    await before.at(60);
    expect(before.minutes('bytedcli')).toEqual([0, 60]);

    const after = world('ou_retry_6', async () => {
      after.store().resolveToolLogin('app-1', 'ou_retry_6', 'bytedcli');
      return lost();
    });
    await after.at(0); await after.at(10);
    expect(after.minutes('bytedcli')).toEqual([0]);
  });
});
