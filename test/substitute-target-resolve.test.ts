import { describe, it, expect, vi } from 'vitest';
import { resolveSubstituteTargets, type SubstituteResolveDeps } from '../src/services/substitute-mode-store.js';

vi.mock('@larksuiteoapi/node-sdk', () => ({ Client: class {} }));

const NAMES: Record<string, string> = { ou_alice: 'Alice', ou_bob: 'Bob', ou_direct: 'Direct' };

const deps: SubstituteResolveDeps = {
  async resolveRaw(_app, raw) {
    const map = new Map<string, string>();
    for (const r of raw) {
      if (r === 'alice@x.com') map.set(r, 'ou_alice');
      else if (r === 'on_bob') map.set(r, 'ou_bob');
      else if (r.startsWith('ou_')) map.set(r, r); // open_id maps to itself
      // ghost@x.com intentionally unresolvable
    }
    return { resolved: [...new Set(map.values())], map };
  },
  async getProfile(_app, openId) {
    if (NAMES[openId]) return { status: 'ok' as const, profile: { name: NAMES[openId] } };
    if (openId === 'ou_other_app') return { status: 'cross_app' as const };
    if (openId === 'ou_hidden') return { status: 'not_visible' as const };
    if (openId === 'ou_bogus') return { status: 'invalid_id' as const };
    return { status: 'not_visible' as const };
  },
};

describe('resolveSubstituteTargets', () => {
  it('resolves email → open_id and attaches the fresh display name', async () => {
    const { targets, resolution } = await resolveSubstituteTargets('app', [{ email: 'alice@x.com' }], deps);
    expect(targets).toEqual([{ openId: 'ou_alice', name: 'Alice', email: 'alice@x.com' }]);
    expect(resolution).toEqual([{ input: 'alice@x.com', ok: true, openId: 'ou_alice', name: 'Alice', avatarUrl: undefined }]);
  });

  it('resolves union_id and a directly-pasted open_id', async () => {
    const { targets } = await resolveSubstituteTargets('app', [{ unionId: 'on_bob' }, { openId: 'ou_direct' }], deps);
    expect(targets).toEqual([
      { openId: 'ou_bob', name: 'Bob' },
      { openId: 'ou_direct', name: 'Direct' },
    ]);
  });

  it('returns a same-person Union ID from the target Bot profile without changing stored per-Bot targets', async () => {
    const withUnion: SubstituteResolveDeps = {
      ...deps,
      getProfile: async () => ({
        status: 'ok' as const,
        profile: { name: 'Direct', unionId: 'on_direct' },
      }),
    };
    const { targets, resolution } = await resolveSubstituteTargets('app', [{ openId: 'ou_direct' }], withUnion);
    expect(resolution).toEqual([{
      input: 'ou_direct', ok: true, openId: 'ou_direct', unionId: 'on_direct', name: 'Direct', avatarUrl: undefined,
    }]);
    expect(targets).toEqual([{ openId: 'ou_direct', name: 'Direct' }]);
  });

  it('drops an unresolvable email from targets but reports it ok:false', async () => {
    const { targets, resolution } = await resolveSubstituteTargets('app', [
      { email: 'alice@x.com' },
      { email: 'ghost@x.com' },
    ], deps);
    expect(targets).toEqual([{ openId: 'ou_alice', name: 'Alice', email: 'alice@x.com' }]);
    expect(resolution.map(r => [r.input, r.ok, r.reason])).toEqual([
      ['alice@x.com', true, undefined],
      ['ghost@x.com', false, 'unresolvable'],
    ]);
  });

  it('dedupes the same person while keeping a chip per input line', async () => {
    const { targets, resolution } = await resolveSubstituteTargets('app', [
      { email: 'alice@x.com' },
      { openId: 'ou_alice' },
    ], deps);
    expect(targets).toEqual([{ openId: 'ou_alice', name: 'Alice', email: 'alice@x.com' }]);
    expect(resolution).toHaveLength(2);
    expect(resolution.every(r => r.ok)).toBe(true);
  });

  it('passes a tenant user_id through untouched', async () => {
    const { targets, resolution } = await resolveSubstituteTargets('app', [{ userId: 'u_x', name: 'Xavier' }], deps);
    expect(targets).toEqual([{ userId: 'u_x', name: 'Xavier' }]);
    expect(resolution).toEqual([{ input: 'u_x', ok: true, name: 'Xavier' }]);
  });

  it('degrades to all-unresolved when the resolver throws', async () => {
    const boom: SubstituteResolveDeps = { resolveRaw: async () => { throw new Error('no creds'); }, getProfile: deps.getProfile };
    const { targets, resolution } = await resolveSubstituteTargets('app', [{ email: 'alice@x.com' }], boom);
    expect(targets).toEqual([]);
    expect(resolution).toEqual([{ input: 'alice@x.com', ok: false, reason: 'resolve_failed' }]);
  });

  it('rejects a cross-app or unknown open_id so it cannot silently fail at runtime', async () => {
    const { targets, resolution } = await resolveSubstituteTargets('app', [{ openId: 'ou_other_app' }], deps);
    expect(targets).toEqual([]);
    expect(resolution).toEqual([{ input: 'ou_other_app', ok: false, reason: 'cross_app_open_id' }]);
  });

  it('keeps definitive causes distinct: contact-scope not_visible and invalid_id are not "cross-app"', async () => {
    const hidden = await resolveSubstituteTargets('app', [{ openId: 'ou_hidden' }], deps);
    expect(hidden.targets).toEqual([]);
    expect(hidden.resolution).toEqual([{ input: 'ou_hidden', ok: false, reason: 'not_visible' }]);

    const bogus = await resolveSubstituteTargets('app', [{ openId: 'ou_bogus' }], deps);
    expect(bogus.targets).toEqual([]);
    expect(bogus.resolution).toEqual([{ input: 'ou_bogus', ok: false, reason: 'unresolvable' }]);
  });

  it('reports a transient profile failure for a hand-typed open_id as resolve_failed, not cross-app', async () => {
    // A transient network / rate-limit error must not tell the user their
    // open_id "belongs to another app" — that misleads them into discarding a
    // perfectly valid target. Only a definitive not_visible is cross-app.
    const flaky: SubstituteResolveDeps = {
      resolveRaw: deps.resolveRaw,
      getProfile: async () => ({ status: 'error' as const }),
    };
    const { targets, resolution } = await resolveSubstituteTargets('app', [{ openId: 'ou_direct' }], flaky);
    expect(targets).toEqual([]);
    expect(resolution).toEqual([{ input: 'ou_direct', ok: false, reason: 'resolve_failed' }]);

    // Same for a thrown lookup (defensive: the injected impl shouldn't throw).
    const throwing: SubstituteResolveDeps = {
      resolveRaw: deps.resolveRaw,
      getProfile: async () => { throw new Error('timeout'); },
    };
    const thrown = await resolveSubstituteTargets('app', [{ openId: 'ou_direct' }], throwing);
    expect(thrown.resolution).toEqual([{ input: 'ou_direct', ok: false, reason: 'resolve_failed' }]);
  });

  it('reports resolve_failed for an email when the batch resolver signals a transient error', async () => {
    // The real resolveAllowedUsersWithMap swallows API errors internally and
    // never rejects — the errored flag is the only production-reachable signal.
    const flaky: SubstituteResolveDeps = {
      resolveRaw: async () => ({ resolved: [], map: new Map(), errored: true }),
      getProfile: deps.getProfile,
    };
    const { targets, resolution } = await resolveSubstituteTargets('app', [{ email: 'alice@x.com' }], flaky);
    expect(targets).toEqual([]);
    expect(resolution).toEqual([{ input: 'alice@x.com', ok: false, reason: 'resolve_failed' }]);
  });

  it('keeps an email-resolved target when only the profile lookup transiently fails', async () => {
    const flaky: SubstituteResolveDeps = {
      resolveRaw: deps.resolveRaw,
      getProfile: async () => ({ status: 'error' as const }),
    };
    const { targets, resolution } = await resolveSubstituteTargets('app', [{ email: 'alice@x.com', name: 'A.' }], flaky);
    expect(targets).toEqual([{ openId: 'ou_alice', name: 'A.', email: 'alice@x.com' }]);
    expect(resolution).toEqual([{ input: 'alice@x.com', ok: true, openId: 'ou_alice', name: 'A.', avatarUrl: undefined }]);
  });
});

describe('name-keyword resolution', () => {
  it('resolves one cached person with name and avatar without any network resolver', async () => {
    const resolveRaw = vi.fn(deps.resolveRaw);
    const getProfile = vi.fn(deps.getProfile);
    const searchByKeyword = vi.fn(async () => [{
      openId: 'ou_alice', name: ' Alice ', avatarUrl: ' https://example.com/alice.png ',
    }]);
    const { targets, resolution } = await resolveSubstituteTargets('app', [{ name: ' ali ' }], {
      resolveRaw, getProfile, searchByKeyword,
    });

    expect(searchByKeyword).toHaveBeenCalledWith('app', 'ali');
    expect(resolveRaw).not.toHaveBeenCalled();
    expect(getProfile).not.toHaveBeenCalled();
    expect(targets).toEqual([{
      openId: 'ou_alice', name: 'Alice', avatarUrl: 'https://example.com/alice.png',
    }]);
    expect(resolution).toEqual([{
      input: 'ali', ok: true, openId: 'ou_alice', name: 'Alice', avatarUrl: 'https://example.com/alice.png',
    }]);
  });

  it('reports an empty cache search as unresolvable', async () => {
    const { targets, resolution } = await resolveSubstituteTargets('app', [{ name: 'nobody' }], {
      ...deps, searchByKeyword: async () => [],
    });
    expect(targets).toEqual([]);
    expect(resolution).toEqual([{ input: 'nobody', ok: false, reason: 'unresolvable' }]);
  });

  it('rejects multiple matching people as ambiguous instead of choosing one', async () => {
    const { targets, resolution } = await resolveSubstituteTargets('app', [{ name: 'ali' }], {
      ...deps,
      searchByKeyword: async () => [
        { openId: 'ou_alice', name: 'Alice' },
        { openId: 'ou_alicia', name: 'Alicia' },
      ],
    });
    expect(targets).toEqual([]);
    expect(resolution).toEqual([{ input: 'ali', ok: false, reason: 'ambiguous' }]);
  });

  it('dedupes repeated candidate open_ids before deciding uniqueness', async () => {
    const { targets, resolution } = await resolveSubstituteTargets('app', [{ name: 'alice' }], {
      ...deps, searchByKeyword: async () => ['ou_alice', 'ou_alice'],
    });
    expect(targets).toEqual([{ openId: 'ou_alice' }]);
    expect(resolution).toEqual([{
      input: 'alice', ok: true, openId: 'ou_alice', name: undefined, avatarUrl: undefined,
    }]);
  });
});

describe('App ID configuration', () => {
  it('saves a third-party App ID without person resolution, a group, or an Open ID', async () => {
    const resolveRaw = vi.fn(deps.resolveRaw);
    const getProfile = vi.fn(deps.getProfile);
    const result = await resolveSubstituteTargets('cli_receiver', [{ appId: ' cli_external ', openId: 'ou_stale', botChatId: 'oc_old' }], { resolveRaw, getProfile });
    expect(result.targets).toEqual([{ appId: 'cli_external' }]);
    expect(result.resolution).toEqual([{ input: 'cli_external', ok: true, appId: 'cli_external', name: undefined }]);
    expect(resolveRaw).not.toHaveBeenCalled();
    expect(getProfile).not.toHaveBeenCalled();
  });
  it('saves an uppercase App ID in the lowercase form Feishu reports', async () => {
    const result = await resolveSubstituteTargets('cli_receiver', [{ appId: 'CLI_External' }, { appId: 'cli_external' }], deps);
    expect(result.targets).toEqual([{ appId: 'cli_external' }]);
    expect(result.resolution.map(entry => entry.appId)).toEqual(['cli_external', 'cli_external']);
    expect(result.invalidAppId).toBe(false);
  });
  it('rejects an invalid App ID instead of falling back to a carried person identifier', async () => {
    const result = await resolveSubstituteTargets('cli_receiver', [{ appId: 'bad', openId: 'ou_alice' }], deps);
    expect(result.targets).toEqual([]);
    expect(result.invalidAppId).toBe(true);
  });
});
