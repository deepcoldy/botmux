import { describe, expect, it, vi } from 'vitest';
import { SESSION_TURN_MARKER_ENV_KEYS } from '../src/utils/child-env.js';
import {
  findBotsInviteSessionContextLeak,
  localInviteJsonStatus,
  parseBotsInviteMode,
  resolveInviteBotRefs,
  runLocalInvite,
  type InviteTarget,
  type LocalInviteDeps,
  type ReadBackMember,
} from '../src/cli/bots-invite-local.js';

describe('parseBotsInviteMode', () => {
  it('keeps platform mode when --bot is absent', () => {
    expect(parseBotsInviteMode(['--chat', 'oc_1', '--team', 't', '--agent', 'cli_a'])).toEqual({ kind: 'platform' });
    expect(parseBotsInviteMode([])).toEqual({ kind: 'platform' });
  });

  it('parses local mode with dedup, optional --chat and --json-status', () => {
    expect(parseBotsInviteMode(['--bot', 'Nova', '--bot=Atlas', '--bot', 'Nova', '--json-status'])).toEqual({
      kind: 'local', chatId: undefined, botRefs: ['Nova', 'Atlas'], jsonStatus: true,
    });
    expect(parseBotsInviteMode(['--chat', 'oc_9', '--bot', 'cli_x'])).toEqual({
      kind: 'local', chatId: 'oc_9', botRefs: ['cli_x'], jsonStatus: false,
    });
  });

  it('rejects mixing --bot with --team or --agent', () => {
    expect(parseBotsInviteMode(['--bot', 'Nova', '--team', 't']).kind).toBe('error');
    expect(parseBotsInviteMode(['--bot', 'Nova', '--agent=cli_a']).kind).toBe('error');
  });

  it('rejects a --bot or --chat without value and conflicting --chat', () => {
    expect(parseBotsInviteMode(['--bot']).kind).toBe('error');
    expect(parseBotsInviteMode(['--bot', '--json-status']).kind).toBe('error');
    expect(parseBotsInviteMode(['--bot', 'A', '--chat']).kind).toBe('error');
    expect(parseBotsInviteMode(['--bot', 'A', '--chat', 'oc_1', '--chat', 'oc_2']).kind).toBe('error');
  });
});

describe('findBotsInviteSessionContextLeak', () => {
  it('flags the R2 residual shapes: pane marker, chat type/scope, root id, read isolation and owner markers', () => {
    const leak = findBotsInviteSessionContextLeak({
      BOTMUX: '1',
      BOTMUX_CHAT_TYPE: 'group',
      BOTMUX_SESSION_SCOPE: 'chat',
      BOTMUX_ROOT_MESSAGE_ID: 'om_root',
      BOTMUX_READ_ISOLATION: '1',
      BOTMUX_OWNER_OPEN_ID: 'ou_owner',
      __OWNER_OPEN_ID: 'ou_owner',
    });
    for (const key of [
      'BOTMUX', 'BOTMUX_CHAT_TYPE', 'BOTMUX_SESSION_SCOPE', 'BOTMUX_ROOT_MESSAGE_ID',
      'BOTMUX_READ_ISOLATION', 'BOTMUX_OWNER_OPEN_ID', '__OWNER_OPEN_ID',
    ]) {
      expect(leak).toContain(key);
    }
  });

  it('covers every canonical session-turn marker key (single-source reuse)', () => {
    for (const key of SESSION_TURN_MARKER_ENV_KEYS) {
      expect(findBotsInviteSessionContextLeak({ [key]: 'x' })).toContain(key);
    }
  });

  it('returns empty for a clean host terminal and ignores blank values', () => {
    expect(findBotsInviteSessionContextLeak({ PATH: '/usr/bin:/bin', HOME: '/home/ops' })).toEqual([]);
    expect(findBotsInviteSessionContextLeak({ BOTMUX_SESSION_ID: '   ', __OWNER_OPEN_ID: '' })).toEqual([]);
  });
});

describe('resolveInviteBotRefs', () => {
  const rosters = {
    localConfigs: [
      { larkAppId: 'cli_local_a', cliId: 'claude-code' },
      { larkAppId: 'cli_local_b', cliId: 'codex' },
    ],
    localBotInfo: [
      { larkAppId: 'cli_local_a', botName: 'Atlas' },
      { larkAppId: 'cli_local_b', botName: 'Nova' },
    ],
    teamDirectory: [
      { larkAppId: 'cli_remote_e', botName: 'Orion', source: 'http://hub/host-b' },
      { larkAppId: 'cli_remote_dup', botName: 'Nova', source: 'http://hub/other' },
      // the same local app also listed by the federation roster
      { larkAppId: 'cli_local_a', botName: 'Atlas', source: 'http://hub/host-a' },
    ],
  };

  it('resolves local names, remote names and app ids', () => {
    const r = resolveInviteBotRefs(['atlas', 'Orion', 'cli_local_b'], rosters);
    expect(r.invalid).toEqual([]);
    expect(r.ambiguous).toEqual([]);
    expect(r.targets).toEqual([
      { larkAppId: 'cli_local_a', botName: 'Atlas', source: 'local' },
      { larkAppId: 'cli_remote_e', botName: 'Orion', source: 'http://hub/host-b' },
      { larkAppId: 'cli_local_b', botName: 'Nova', source: 'local' },
    ]);
  });

  it('reports a name shared by a local and a remote app as ambiguous', () => {
    const r = resolveInviteBotRefs(['Nova'], rosters);
    expect(r.targets).toEqual([]);
    expect(r.ambiguous).toHaveLength(1);
    expect(r.ambiguous[0].candidates.map(c => c.larkAppId).sort()).toEqual(['cli_local_b', 'cli_remote_dup']);
  });

  it('an explicit app id settles the ambiguity', () => {
    const r = resolveInviteBotRefs(['cli_remote_dup'], rosters);
    expect(r.targets).toEqual([{ larkAppId: 'cli_remote_dup', botName: 'Nova', source: 'http://hub/other' }]);
  });

  it('rejects unknown names and app ids that are in no roster', () => {
    const r = resolveInviteBotRefs(['Nobody', 'cli_stranger'], rosters);
    expect(r.targets).toEqual([]);
    expect(r.invalid).toEqual(['Nobody', 'cli_stranger']);
  });

  it('falls back to a local cliId and dedups repeated targets', () => {
    const r = resolveInviteBotRefs(['codex', 'Nova-not', 'cli_local_b'], {
      ...rosters,
      localBotInfo: [{ larkAppId: 'cli_local_a', botName: 'Atlas' }],
      teamDirectory: [],
    });
    expect(r.targets.map(t => t.larkAppId)).toEqual(['cli_local_b']);
    expect(r.invalid).toEqual(['Nova-not']);
  });

  it('does not resolve a cliId against remote bots', () => {
    const r = resolveInviteBotRefs(['claude-code'], {
      localConfigs: [],
      localBotInfo: [],
      teamDirectory: [{ larkAppId: 'cli_r', botName: 'R', source: 'hub' }],
    });
    expect(r.invalid).toEqual(['claude-code']);
  });
});

describe('runLocalInvite', () => {
  const t = (id: string, name = id): InviteTarget => ({ larkAppId: id, botName: name, source: 'local' });
  const deps = (over: Partial<LocalInviteDeps> = {}): LocalInviteDeps => ({
    chatMode: vi.fn(async () => 'group' as const),
    isHallChat: vi.fn(() => false),
    botAppIdsInChat: vi.fn(async () => new Set<string>()),
    addBots: vi.fn(async (_p: string, _c: string, ids: string[]) => ids.map(id => ({ id, ok: true }))),
    ...over,
  });

  it('refuses hall, p2p and unknown chats before any write', async () => {
    for (const [over, refused] of [
      [{ isHallChat: () => true }, 'hall'],
      [{ chatMode: async () => 'p2p' as const }, 'p2p'],
      [{ chatMode: async () => 'unknown' as const }, 'chat_unknown'],
    ] as const) {
      const d = deps(over as Partial<LocalInviteDeps>);
      const r = await runLocalInvite({ proxyAppId: 'cli_p', chatId: 'oc_1', targets: [t('cli_a')] }, d);
      expect(r).toEqual({ ok: false, refused, chatId: 'oc_1' });
      expect(d.addBots).not.toHaveBeenCalled();
    }
  });

  it('skips the proxy and bots already in the chat', async () => {
    const d = deps({ botAppIdsInChat: async () => new Set(['cli_in']) });
    const r = await runLocalInvite({
      proxyAppId: 'cli_p', chatId: 'oc_1', targets: [t('cli_p'), t('cli_in'), t('cli_new')],
    }, d);
    expect(r).toMatchObject({ ok: true, added: [t('cli_new')], already: [t('cli_p'), t('cli_in')], failed: [] });
    expect(d.addBots).toHaveBeenCalledTimes(1);
    expect(d.addBots).toHaveBeenCalledWith('cli_p', 'oc_1', ['cli_new']);
  });

  it('still invites when the member list cannot be read', async () => {
    const warn = vi.fn();
    const d = deps({ botAppIdsInChat: async () => { throw new Error('boom'); }, warn });
    const r = await runLocalInvite({ proxyAppId: 'cli_p', chatId: 'oc_1', targets: [t('cli_a')] }, d);
    expect(r).toMatchObject({ ok: true, added: [t('cli_a')] });
    expect(warn).toHaveBeenCalled();
  });

  it('batches by 5 and retries one by one when a whole batch fails', async () => {
    const ids = ['a', 'b', 'c', 'd', 'e', 'f'].map(x => `cli_${x}`);
    const addBots = vi.fn(async (_p: string, _c: string, batch: string[]) => {
      if (batch.length > 1 && batch.includes('cli_c')) return batch.map(id => ({ id, ok: false, error: 'bad batch' }));
      return batch.map(id => (id === 'cli_c' ? { id, ok: false, error: 'invalid_id' } : { id, ok: true }));
    });
    const r = await runLocalInvite({ proxyAppId: 'cli_p', chatId: 'oc_1', targets: ids.map(id => t(id)) }, deps({ addBots }));
    expect(addBots.mock.calls.map(c => c[2])).toEqual([
      ['cli_a', 'cli_b', 'cli_c', 'cli_d', 'cli_e'],
      ['cli_a'], ['cli_b'], ['cli_c'], ['cli_d'], ['cli_e'],
      ['cli_f'],
    ]);
    if (!('added' in r)) throw new Error('unexpected refusal');
    expect(r.ok).toBe(false);
    expect(r.added.map(x => x.larkAppId)).toEqual(['cli_a', 'cli_b', 'cli_d', 'cli_e', 'cli_f']);
    expect(r.failed).toEqual([{ target: t('cli_c'), error: 'invalid_id' }]);
    expect(localInviteJsonStatus(r)).toEqual({
      ok: false,
      chatId: 'oc_1',
      invalidBotIds: ['cli_c'],
      invalidOwnerUnionIds: [],
      teamId: null,
      mode: 'local',
      added: ['cli_a', 'cli_b', 'cli_d', 'cli_e', 'cli_f'],
      already: [],
    });
  });
});

describe('runLocalInvite post-add read-back', () => {
  const t = (id: string, name?: string): InviteTarget => ({ larkAppId: id, botName: name ?? id, source: 'local' });
  const immediateDelay = vi.fn(async () => {});
  const deps = (over: Partial<LocalInviteDeps> = {}): LocalInviteDeps => ({
    chatMode: vi.fn(async () => 'group' as const),
    isHallChat: vi.fn(() => false),
    botAppIdsInChat: vi.fn(async () => new Set<string>()),
    addBots: vi.fn(async (_p: string, _c: string, ids: string[]) => ids.map(id => ({ id, ok: true }))),
    ...over,
  });
  const snap = (rows: ReadBackMember[], reliable = true) => ({ rows, reliable });
  const empty = () => snap([]);
  // The snapshot reader is called once BEFORE writes and once/twice AFTER.
  const scriptedReader = (script: Array<{ rows: ReadBackMember[]; reliable: boolean }>) => {
    let calls = 0;
    return vi.fn(async () => script[Math.min(calls++, script.length - 1)]);
  };

  it('downgrades ACK-ok but absent-after-readback targets to failures (pre+two post reads)', async () => {
    const readBackPresent = scriptedReader([empty(), empty(), empty()]);
    const warn = vi.fn();
    const r = await runLocalInvite(
      { proxyAppId: 'cli_p', chatId: 'oc_1', targets: [t('cli_missing', 'Missing')] },
      deps({ readBackPresent, readBackDelay: immediateDelay, warn }),
    );
    expect(readBackPresent).toHaveBeenCalledTimes(3);
    expect(immediateDelay).toHaveBeenCalledTimes(1);
    if (!('added' in r)) throw new Error('unexpected refusal');
    expect(r.ok).toBe(false);
    expect(r.added).toEqual([]);
    expect(r.failed).toHaveLength(1);
    expect(r.failed[0].target.larkAppId).toBe('cli_missing');
    expect(r.failed[0].error).toContain('回读');
    expect(localInviteJsonStatus(r).invalidBotIds).toEqual(['cli_missing']);
  });

  it('keeps ACK-ok targets as added when the post-read confirms the appId', async () => {
    const readBackPresent = scriptedReader([
      empty(),
      snap([{ larkAppId: 'cli_a', displayName: 'A' }]),
    ]);
    const r = await runLocalInvite(
      { proxyAppId: 'cli_p', chatId: 'oc_1', targets: [t('cli_a', 'A')] },
      deps({ readBackPresent, readBackDelay: immediateDelay }),
    );
    expect(readBackPresent).toHaveBeenCalledTimes(2);
    if (!('added' in r)) throw new Error('unexpected refusal');
    expect(r.ok).toBe(true);
    expect(r.added.map(x => x.larkAppId)).toEqual(['cli_a']);
    expect(r.failed).toEqual([]);
  });

  it('retries once for visibility lag and keeps the target when the second post read sees it', async () => {
    const delay = vi.fn(async () => {});
    const readBackPresent = scriptedReader([
      empty(),
      empty(),
      snap([{ larkAppId: undefined, displayName: 'A', openId: 'ou_a' }]),
    ]);
    const r = await runLocalInvite(
      { proxyAppId: 'cli_p', chatId: 'oc_1', targets: [t('cli_a', 'A')] },
      deps({ readBackPresent, readBackDelay: delay }),
    );
    expect(readBackPresent).toHaveBeenCalledTimes(3);
    expect(delay).toHaveBeenCalledTimes(1);
    if (!('added' in r)) throw new Error('unexpected refusal');
    expect(r.ok).toBe(true);
    expect(r.added.map(x => x.larkAppId)).toEqual(['cli_a']);
  });

  it('warns and retains ACK results when the snapshot reader throws', async () => {
    const readBackPresent = vi.fn(async () => { throw new Error('membership API 500'); });
    const warn = vi.fn();
    const r = await runLocalInvite(
      { proxyAppId: 'cli_p', chatId: 'oc_1', targets: [t('cli_a')] },
      deps({ readBackPresent, readBackDelay: immediateDelay, warn }),
    );
    expect(warn).toHaveBeenCalled();
    if (!('added' in r)) throw new Error('unexpected refusal');
    expect(r.ok).toBe(true);
    expect(r.added.map(x => x.larkAppId)).toEqual(['cli_a']);
  });

  it('does not downgrade ACK-ok targets when member discovery is degraded (reliable:false)', async () => {
    const readBackPresent = scriptedReader([
      snap([], false),
      snap([], false),
    ]);
    const warn = vi.fn();
    const remote: InviteTarget = { larkAppId: 'cli_remote_nova', botName: 'RemoteNova', source: 'federation:x' };
    const r = await runLocalInvite(
      { proxyAppId: 'cli_p', chatId: 'oc_1', targets: [remote] },
      deps({ readBackPresent, readBackDelay: immediateDelay, warn }),
    );
    expect(readBackPresent).toHaveBeenCalledTimes(2);
    if (!('added' in r)) throw new Error('unexpected refusal');
    expect(r.ok).toBe(true);
    expect(r.added.map(x => x.larkAppId)).toEqual(['cli_remote_nova']);
    expect(r.failed).toEqual([]);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('降级'));
  });

  it('confirms a pure remote target by a NEW name-only row (R5 P1)', async () => {
    const readBackPresent = scriptedReader([
      empty(),
      snap([{ larkAppId: undefined, displayName: 'RemoteNova', openId: 'ou_remote_new' }]),
    ]);
    const warn = vi.fn();
    const remote: InviteTarget = { larkAppId: 'cli_remote_nova', botName: 'RemoteNova', source: 'federation:x' };
    const r = await runLocalInvite(
      { proxyAppId: 'cli_p', chatId: 'oc_1', targets: [remote] },
      deps({ readBackPresent, readBackDelay: vi.fn(async () => {}), warn }),
    );
    if (!('added' in r)) throw new Error('unexpected refusal');
    expect(r.ok).toBe(true);
    expect(r.added.map(x => x.larkAppId)).toEqual(['cli_remote_nova']);
    expect(r.failed).toEqual([]);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('RemoteNova'));
  });

  it('reports absence when the post read-back shows only unrelated name-only members', async () => {
    const readBackPresent = scriptedReader([
      empty(),
      snap([{ larkAppId: undefined, displayName: 'SomeOtherBot', openId: 'ou_other' }]),
    ]);
    const r = await runLocalInvite(
      { proxyAppId: 'cli_p', chatId: 'oc_1', targets: [t('cli_missing', 'Missing')] },
      deps({ readBackPresent, readBackDelay: vi.fn(async () => {}) }),
    );
    if (!('added' in r)) throw new Error('unexpected refusal');
    expect(r.ok).toBe(false);
    expect(r.added).toEqual([]);
    expect(r.failed.map(f => f.target.larkAppId)).toEqual(['cli_missing']);
  });

  it('does not accept a same-name row already bound to a DIFFERENT app as evidence (R6 P2)', async () => {
    const readBackPresent = scriptedReader([
      empty(),
      snap([{ larkAppId: 'cli_other', displayName: 'Nova', openId: 'ou_other_app' }]),
    ]);
    const wanted: InviteTarget = { larkAppId: 'cli_wanted', botName: 'Nova', source: 'federation:x' };
    const warn = vi.fn();
    const r = await runLocalInvite(
      { proxyAppId: 'cli_p', chatId: 'oc_1', targets: [wanted] },
      deps({ readBackPresent, readBackDelay: vi.fn(async () => {}), warn }),
    );
    if (!('added' in r)) throw new Error('unexpected refusal');
    expect(r.ok).toBe(false);
    expect(r.added.map(x => x.larkAppId)).toEqual([]);
    expect(r.failed.map(f => f.target.larkAppId)).toEqual(['cli_wanted']);
    expect(warn).not.toHaveBeenCalledWith(expect.stringContaining('Nova'));
  });

  it('does not attribute a shared-name row to the first target by order (R8 ownership counterexample)', async () => {
    // Two same-named explicit-appId targets; the single NEW name-only row has an
    // observer openId that (out of band) belongs to cli_b. Without an
    // appId↔openId binding the pure layer must not guess ownership: neither
    // target may be reported `added`.
    const readBackPresent = scriptedReader([
      empty(),
      snap([{ larkAppId: undefined, displayName: 'Nova', openId: 'ou_known_as_cli_b' }]),
    ]);
    const a: InviteTarget = { larkAppId: 'cli_a', botName: 'Nova', source: 'federation:x' };
    const b: InviteTarget = { larkAppId: 'cli_b', botName: 'Nova', source: 'federation:y' };
    const r = await runLocalInvite(
      { proxyAppId: 'cli_p', chatId: 'oc_1', targets: [a, b] },
      deps({ readBackPresent, readBackDelay: vi.fn(async () => {}) }),
    );
    if (!('added' in r)) throw new Error('unexpected refusal');
    expect(r.ok).toBe(false);
    expect(r.added.map(x => x.larkAppId).sort()).toEqual([]);
    expect(r.failed.map(f => f.target.larkAppId).sort()).toEqual(['cli_a', 'cli_b']);
  });

  it('confirms two same-named targets only via authoritative appId-bound rows', async () => {
    // Name-only rows for a shared name cannot be attributed (both unconfirmed);
    // rows bound to each target appId confirm both authoritatively.
    const nameOnly = scriptedReader([
      empty(),
      snap([
        { larkAppId: undefined, displayName: 'Nova', openId: 'ou_nova_1' },
        { larkAppId: undefined, displayName: 'Nova', openId: 'ou_nova_2' },
      ]),
    ]);
    const a: InviteTarget = { larkAppId: 'cli_a', botName: 'Nova', source: 'federation:x' };
    const b: InviteTarget = { larkAppId: 'cli_b', botName: 'Nova', source: 'federation:y' };
    const rNameOnly = await runLocalInvite(
      { proxyAppId: 'cli_p', chatId: 'oc_1', targets: [a, b] },
      deps({ readBackPresent: nameOnly, readBackDelay: vi.fn(async () => {}) }),
    );
    if (!('added' in rNameOnly)) throw new Error('unexpected refusal');
    expect(rNameOnly.added).toEqual([]);
    expect(rNameOnly.failed.map(f => f.target.larkAppId).sort()).toEqual(['cli_a', 'cli_b']);

    const appBound = scriptedReader([
      empty(),
      snap([
        { larkAppId: 'cli_a', displayName: 'Nova', openId: 'ou_a' },
        { larkAppId: 'cli_b', displayName: 'Nova', openId: 'ou_b' },
      ]),
    ]);
    const rApp = await runLocalInvite(
      { proxyAppId: 'cli_p', chatId: 'oc_1', targets: [a, b] },
      deps({ readBackPresent: appBound, readBackDelay: vi.fn(async () => {}) }),
    );
    if (!('added' in rApp)) throw new Error('unexpected refusal');
    expect(rApp.ok).toBe(true);
    expect(rApp.added.map(x => x.larkAppId).sort()).toEqual(['cli_a', 'cli_b']);
    expect(rApp.failed).toEqual([]);
  });

  it('does not confirm a target from a PRE-EXISTING same-name row absent from the new-row diff (R7 P2)', async () => {
    // The Nova row was already in the chat before the invite (same observer
    // openId in pre and post); cli_wanted actually never joined.
    const oldNova = { larkAppId: undefined, displayName: 'Nova', openId: 'ou_old_nova' };
    const readBackPresent = scriptedReader([
      snap([oldNova]),
      snap([oldNova]),
    ]);
    const wanted: InviteTarget = { larkAppId: 'cli_wanted', botName: 'Nova', source: 'federation:x' };
    const r = await runLocalInvite(
      { proxyAppId: 'cli_p', chatId: 'oc_1', targets: [wanted] },
      deps({ readBackPresent, readBackDelay: vi.fn(async () => {}) }),
    );
    if (!('added' in r)) throw new Error('unexpected refusal');
    expect(r.ok).toBe(false);
    expect(r.added.map(x => x.larkAppId)).toEqual([]);
    expect(r.failed.map(f => f.target.larkAppId)).toEqual(['cli_wanted']);
  });
});

describe('resolveInviteBotRefs excludedAppIds (R5 P2)', () => {
  const rosters = {
    localConfigs: [{ larkAppId: 'cli_proxy', cliId: 'codex' }],
    localBotInfo: [],
    teamDirectory: [{ larkAppId: 'cli_x', botName: 'CoreOnly', source: 'federation:stale' }],
  };

  it('excludes an apiOnly app advertised by a remote roster by both appId and name', () => {
    const r = resolveInviteBotRefs(['cli_x', 'CoreOnly'], { ...rosters, excludedAppIds: new Set(['cli_x']) });
    expect(r.targets).toEqual([]);
    expect(r.ambiguous).toEqual([]);
    expect(r.invalid).toEqual(['cli_x', 'CoreOnly']);
  });

  it('resolves the same remote entry when no exclusion is supplied', () => {
    const r = resolveInviteBotRefs(['CoreOnly'], rosters);
    expect(r.targets.map(t => t.larkAppId)).toEqual(['cli_x']);
  });
});
