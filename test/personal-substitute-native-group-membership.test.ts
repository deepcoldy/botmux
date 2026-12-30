import { describe, expect, it, vi } from 'vitest';
import { PersonalSubstituteNativeGroupMembership } from '../src/core/personal-substitute-native-group-membership.js';

const APP = 'cli_native_group';
const silent = { warn: vi.fn() };

function roster(items: string[], hasMore = false, pageToken?: string) {
  return {
    code: 0,
    data: {
      items: items.map(chat_id => ({ chat_id, chat_mode: 'group' })),
      has_more: hasMore,
      ...(pageToken ? { page_token: pageToken } : {}),
    },
  };
}

describe('native group Bot membership fence', () => {
  it('requires a complete roster before allowing any native group reads', async () => {
    const get = vi.fn(async () => roster(['oc_bot']));
    const membership = new PersonalSubstituteNativeGroupMembership({ larkAppId: APP, get, log: silent });
    const snapshot = await membership.snapshot(new AbortController().signal);
    expect([...snapshot]).toEqual(['oc_bot']);
    expect(get).toHaveBeenCalledTimes(1);
    expect(get.mock.calls[0]![1].get('page_size')).toBe('100');
  });

  it('fails closed on a repeated continuation instead of treating a prefix as complete', async () => {
    const get = vi.fn(async (_path: string, params: URLSearchParams) =>
      roster(['oc_bot'], true, params.get('page_token') ? 'same' : 'same'));
    const membership = new PersonalSubstituteNativeGroupMembership({ larkAppId: APP, get, log: silent });
    await expect(membership.snapshot(new AbortController().signal)).rejects.toThrow('invalid_continuation');
    expect(get).toHaveBeenCalledTimes(2);
  });

  it('holds WS joins across roster lag and requires confirmed removal before re-admission', async () => {
    let now = 1_000;
    let items: string[] = [];
    const get = vi.fn(async () => roster(items));
    const membership = new PersonalSubstituteNativeGroupMembership({
      larkAppId: APP, get, now: () => now, refreshIntervalMs: 1_000, log: silent,
    });
    expect([...await membership.snapshot(new AbortController().signal)]).toEqual([]);

    membership.noteBotAdded('oc_joined');
    // The roster has not caught up, but the WS event alone must suppress polling.
    expect([...await membership.snapshot(new AbortController().signal)]).toEqual(['oc_joined']);

    membership.noteBotRemoved('oc_joined');
    // A local delete event cannot grant native reads while a refresh is absent.
    items = ['oc_joined'];
    now += 1_001;
    expect([...await membership.snapshot(new AbortController().signal)]).toEqual(['oc_joined']);

    items = [];
    now += 1_001;
    expect([...await membership.snapshot(new AbortController().signal)]).toEqual([]);
    expect(get).toHaveBeenCalledTimes(3);
  });

  it('does not overwrite a join that races an in-flight roster response', async () => {
    let release!: () => void;
    const response = new Promise<void>(resolve => { release = resolve; });
    let calls = 0;
    const get = vi.fn(async () => {
      calls += 1;
      if (calls === 1) await response;
      return roster([]);
    });
    const membership = new PersonalSubstituteNativeGroupMembership({ larkAppId: APP, get, log: silent });
    const pending = membership.snapshot(new AbortController().signal);
    membership.noteBotAdded('oc_racing');
    release();
    // No prior complete cache exists, so the racing stale response cannot become
    // authoritative; the next refresh still has to complete.
    await expect(pending).rejects.toThrow('changed_during_refresh');
    expect([...await membership.snapshot(new AbortController().signal)]).toEqual(['oc_racing']);
  });

  it('never expires a join exclusion while the roster still omits the Bot', async () => {
    let now = 1_000;
    const get = vi.fn(async () => roster([]));
    const membership = new PersonalSubstituteNativeGroupMembership({
      larkAppId: APP, get, now: () => now, refreshIntervalMs: 1_000, log: silent,
    });
    await membership.snapshot(new AbortController().signal);
    membership.noteBotAdded('oc_join_lag');
    now += 60_001;
    expect([...await membership.snapshot(new AbortController().signal)]).toEqual(['oc_join_lag']);
  });

  it('rejects a removal-raced roster instead of returning the shrunken cache', async () => {
    let now = 1_000;
    let release!: () => void;
    const blocked = new Promise<void>(resolve => { release = resolve; });
    let calls = 0;
    const get = vi.fn(async () => {
      calls += 1;
      if (calls === 2) await blocked;
      return roster(calls >= 3 ? [] : ['oc_race']);
    });
    const membership = new PersonalSubstituteNativeGroupMembership({
      larkAppId: APP, get, now: () => now, refreshIntervalMs: 1_000, log: silent,
    });
    expect([...await membership.snapshot(new AbortController().signal)]).toEqual(['oc_race']);
    now += 1_001;
    const racing = membership.snapshot(new AbortController().signal);
    membership.noteBotRemoved('oc_race');
    release();
    await expect(racing).rejects.toThrow('changed_during_refresh');
    expect([...await membership.snapshot(new AbortController().signal)]).toEqual([]);
  });
});
