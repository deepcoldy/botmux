import { describe, expect, it, vi } from 'vitest';
import { SESSION_TURN_MARKER_ENV_KEYS } from '../src/utils/child-env.js';
import {
  classifyInviteFailureOutcome,
  findBotsInviteSessionContextLeak,
  findNameAlreadyPresent,
  localInviteJsonStatus,
  parseBotsInviteMode,
  reconcileInviteCount,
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
    expect(r.ambiguousNames).toEqual(['Nova']);
  });

  it('lists only names backed by multiple distinct apps in ambiguousNames (duplicate rows collapse)', () => {
    const r = resolveInviteBotRefs(['atlas'], rosters);
    expect(r.targets.map(t => t.larkAppId)).toEqual(['cli_local_a']);
    // Atlas appears on the local config, local bot info AND the federation
    // roster for the same app — one distinct app → not ambiguous.
    expect(r.ambiguousNames).toEqual(['Nova']);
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
    expect(r.failed).toEqual([{ target: t('cli_c'), error: 'invalid_id', outcome: 'rejected' }]);
    expect(localInviteJsonStatus(r)).toEqual({
      ok: false,
      chatId: 'oc_1',
      mode: 'local',
      invalidBotIds: ['cli_c'],
      unknownOutcomeBotIds: [],
      invalidOwnerUnionIds: [],
      teamId: null,
      added: ['cli_a', 'cli_b', 'cli_d', 'cli_e', 'cli_f'],
      already: [],
    });
  });

  it('reauthorizes immediately before a batch and every individual retry', async () => {
    const events: string[] = [];
    const beforeWrite = vi.fn(async (_proxy: string, _chat: string, ids: string[]) => {
      events.push(`auth:${ids.join(',')}`);
    });
    const addBots = vi.fn(async (_proxy: string, _chat: string, ids: string[]) => {
      events.push(`write:${ids.join(',')}`);
      return ids.map(id => ({ id, ok: ids.length === 1 }));
    });
    const r = await runLocalInvite({
      proxyAppId: 'cli_p', chatId: 'oc_1', targets: [t('cli_a'), t('cli_b')],
    }, deps({ beforeWrite, addBots }));
    expect(events).toEqual([
      'auth:cli_a,cli_b', 'write:cli_a,cli_b',
      'auth:cli_a', 'write:cli_a', 'auth:cli_b', 'write:cli_b',
    ]);
    expect(r).toMatchObject({ ok: true });
  });
});

describe('reconcileInviteCount (count-based shortfall)', () => {
  it('returns null when either count is unavailable', () => {
    expect(reconcileInviteCount({ beforeCount: undefined, afterCount: 3, ackedNewCount: 1 })).toBeNull();
    expect(reconcileInviteCount({ beforeCount: 2, afterCount: undefined, ackedNewCount: 1 })).toBeNull();
  });

  it('returns null when the observed delta covers the ACK-accepted new targets', () => {
    expect(reconcileInviteCount({ beforeCount: 3, afterCount: 4, ackedNewCount: 1 })).toBeNull();
    // A larger delta (e.g. other bots joining concurrently) is not a shortfall.
    expect(reconcileInviteCount({ beforeCount: 3, afterCount: 6, ackedNewCount: 2 })).toBeNull();
  });

  it('reports the definite shortfall arithmetic', () => {
    expect(reconcileInviteCount({ beforeCount: 3, afterCount: 3, ackedNewCount: 2 })).toEqual({
      beforeCount: 3,
      afterCount: 3,
      expectedDelta: 2,
      actualDelta: 0,
      shortfall: 2,
    });
    expect(reconcileInviteCount({ beforeCount: 5, afterCount: 6, ackedNewCount: 3 }))
      .toMatchObject({ expectedDelta: 3, actualDelta: 1, shortfall: 2 });
  });
});

describe('findNameAlreadyPresent (unique-name positive pre-skip)', () => {
  const remote = (id: string, name: string): InviteTarget => ({ larkAppId: id, botName: name, source: 'federation:x' });

  it('skips a target when a unique-name unbound member row exists (pure remote bot)', () => {
    const members: ReadBackMember[] = [{ displayName: 'RemoteNova' }];
    expect(findNameAlreadyPresent([remote('cli_remote', 'RemoteNova')], members))
      .toEqual(new Set(['cli_remote']));
  });

  it('accepts a row bound to the same appId but rejects a row bound to a different app', () => {
    expect(findNameAlreadyPresent([remote('cli_wanted', 'Nova')], [{ larkAppId: 'cli_wanted', displayName: 'Nova' }]))
      .toEqual(new Set(['cli_wanted']));
    expect(findNameAlreadyPresent([remote('cli_wanted', 'Nova')], [{ larkAppId: 'cli_other', displayName: 'Nova' }]))
      .toEqual(new Set());
  });

  it('never name-skips when several targets share the same name (ambiguous group)', () => {
    const a = remote('cli_a', 'Nova');
    const b = remote('cli_b', 'Nova');
    expect(findNameAlreadyPresent([a, b], [{ displayName: 'Nova' }, { displayName: 'Nova' }])).toEqual(new Set());
  });

  it('does not name-skip a single invoked target when the name is shared by other roster apps', () => {
    // Explicit appId ref cli_x/Nova; the unbound Nova row in chat may belong to
    // the OTHER roster app cli_y/Nova. Roster-global ambiguity must veto the skip.
    const x = remote('cli_x', 'Nova');
    const members: ReadBackMember[] = [{ displayName: 'Nova' }];
    expect(findNameAlreadyPresent([x], members, new Set(['Nova']))).toEqual(new Set());
    // Without the roster ambiguity veto the same row would skip (positive control).
    expect(findNameAlreadyPresent([x], members)).toEqual(new Set(['cli_x']));
  });

  it('does not name-skip when the live snapshot has multiple same-name rows (distinct openIds)', () => {
    // R11 P2-2: one target cli_remote/Nova but two live Nova rows seen under
    // different observer open_ids (two distinct bots share the display name;
    // the builder keeps both unbound). Name presence cannot identify the target.
    const remoteNova = remote('cli_remote', 'Nova');
    const twoRows: ReadBackMember[] = [
      { larkAppId: undefined, displayName: 'Nova' },
      { larkAppId: undefined, displayName: 'Nova' },
    ];
    expect(findNameAlreadyPresent([remoteNova], twoRows)).toEqual(new Set());
    // Positive control: a single unique row still skips.
    expect(findNameAlreadyPresent([remoteNova], [{ displayName: 'Nova' }]))
      .toEqual(new Set(['cli_remote']));
    // A duplicate name where one row is bound to the target app is still not a
    // NAME-only skip here; the authoritative appId pre-read handles that row.
    const mixed: ReadBackMember[] = [
      { larkAppId: 'cli_remote', displayName: 'Nova' },
      { larkAppId: undefined, displayName: 'Nova' },
    ];
    expect(findNameAlreadyPresent([remoteNova], mixed)).toEqual(new Set());
  });

  it('ignores unrelated names and trims surrounding whitespace', () => {
    expect(findNameAlreadyPresent(
      [remote('cli_a', 'Nova')],
      [{ displayName: 'SomeOther' }, { displayName: '  Nova  ' }],
    )).toEqual(new Set(['cli_a']));
  });
});

describe('classifyInviteFailureOutcome (shared definitive/unknown classification)', () => {
  it('classifies the observed transport shapes as unknown (R12 P2-C)', () => {
    for (const msg of [
      'Request failed with status code 500',
      'Request failed with status code 502',
      'connect ETIMEDOUT 10.0.0.1:443',
      'connect ECONNREFUSED 127.0.0.1:443',
      'ENETUNREACH',
      'EPIPE',
      'ERR_STREAM_PREMATURE_CLOSE',
      'AbortError: The operation was aborted',
      'The operation was aborted due to timeout',
      'fetch failed',
      'socket hang up',
      'timeout after server commit',
      'gateway timeout (code: 504)',
    ]) {
      expect(classifyInviteFailureOutcome(msg), msg).toBe('unknown');
    }
  });

  it('classifies definitive API rejections as rejected', () => {
    for (const msg of [
      'invalid_id',
      'bot not in app visibility (code: 230003)',
      'permission denied (code: 99991672)',
      'Request failed with status code 400',
      '',
      undefined,
    ]) {
      expect(classifyInviteFailureOutcome(msg), String(msg)).toBe('rejected');
    }
  });

  it('prefers a structured outcome stamped by the transport layer over text guessing', async () => {
    // The error text alone looks like a 5xx transport failure (would classify
    // unknown), but the production wrapper stamped a definitive rejection; the
    // structured field must win for both the ledger and the JSON protocol.
    const addBots = vi.fn(async (_p: string, _c: string, ids: string[]) => ids.map(id => ({
      id, ok: false, error: 'Request failed with status code 500', outcome: 'rejected' as const,
    })));
    const r = await runLocalInvite(
      { proxyAppId: 'cli_p', chatId: 'oc_1', targets: [{ larkAppId: 'cli_x', botName: 'cli_x', source: 'local' }] },
      {
        chatMode: vi.fn(async () => 'group' as const),
        isHallChat: vi.fn(() => false),
        botAppIdsInChat: vi.fn(async () => new Set<string>()),
        addBots,
      },
    );
    if (!('added' in r)) throw new Error('unexpected refusal');
    expect(r.failed[0].outcome).toBe('rejected');
    expect(localInviteJsonStatus(r).invalidBotIds).toEqual(['cli_x']);
    expect(localInviteJsonStatus(r).unknownOutcomeBotIds).toEqual([]);
  });
});

describe('runLocalInvite R10 count verification + conservative pre-skip', () => {
  const t = (id: string, name?: string): InviteTarget => ({ larkAppId: id, botName: name ?? id, source: 'local' });
  const deps = (over: Partial<LocalInviteDeps> = {}): LocalInviteDeps => ({
    chatMode: vi.fn(async () => 'group' as const),
    isHallChat: vi.fn(() => false),
    botAppIdsInChat: vi.fn(async () => new Set<string>()),
    addBots: vi.fn(async (_p: string, _c: string, ids: string[]) => ids.map(id => ({ id, ok: true }))),
    ...over,
  });
  // Count reader scripted per call: [before, first-after, delayed-after...].
  const scriptedCounts = (script: number[]) => {
    let calls = 0;
    return vi.fn(async () => script[Math.min(calls++, script.length - 1)]);
  };

  it('flags ACK-ok targets as not-ok when the bot count shows a definite shortfall', async () => {
    const delay = vi.fn(async () => {});
    const warn = vi.fn();
    const counts = scriptedCounts([3, 3, 3]);
    const r = await runLocalInvite(
      { proxyAppId: 'cli_p', chatId: 'oc_1', targets: [t('cli_missing', 'Missing')] },
      deps({ readBackBotCount: counts, readBackDelay: delay, warn }),
    );
    expect(counts).toHaveBeenCalledTimes(3); // before + after + one delayed re-read
    expect(delay).toHaveBeenCalledTimes(1);
    if (!('added' in r)) throw new Error('unexpected refusal');
    expect(r.ok).toBe(false);
    // The ACK ledger still records what the API accepted; the count readback is
    // the independent verdict and drives ok/exit status.
    expect(r.added.map(x => x.larkAppId)).toEqual(['cli_missing']);
    expect(r.failed).toEqual([]);
    expect(r.readback).toEqual({
      beforeCount: 3, afterCount: 3, expectedDelta: 1, actualDelta: 0, shortfall: 1, certainty: 'definite',
    });
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('计数回读'));
    expect(localInviteJsonStatus(r).ok).toBe(false);
    expect(localInviteJsonStatus(r).countReadback).toMatchObject({ certainty: 'definite', shortfall: 1 });
  });

  it('returns ok without readback when the count delta corroborates the ACKs', async () => {
    const delay = vi.fn(async () => {});
    const counts = scriptedCounts([3, 4]);
    const r = await runLocalInvite(
      { proxyAppId: 'cli_p', chatId: 'oc_1', targets: [t('cli_a', 'A')] },
      deps({ readBackBotCount: counts, readBackDelay: delay }),
    );
    expect(counts).toHaveBeenCalledTimes(2);
    expect(delay).not.toHaveBeenCalled();
    if (!('added' in r)) throw new Error('unexpected refusal');
    expect(r.ok).toBe(true);
    expect(r.readback).toBeUndefined();
    expect(r.added.map(x => x.larkAppId)).toEqual(['cli_a']);
  });

  it('rides out visibility lag with one delayed re-read and then corroborates', async () => {
    const delay = vi.fn(async () => {});
    const counts = scriptedCounts([3, 3, 4]);
    const r = await runLocalInvite(
      { proxyAppId: 'cli_p', chatId: 'oc_1', targets: [t('cli_a', 'A')] },
      deps({ readBackBotCount: counts, readBackDelay: delay }),
    );
    expect(counts).toHaveBeenCalledTimes(3);
    expect(delay).toHaveBeenCalledTimes(1);
    if (!('added' in r)) throw new Error('unexpected refusal');
    expect(r.ok).toBe(true);
    expect(r.readback).toBeUndefined();
  });

  it('stays ACK-based and silent when count reads are unavailable', async () => {
    const warn = vi.fn();
    const counts = vi.fn(async () => undefined);
    const r = await runLocalInvite(
      { proxyAppId: 'cli_p', chatId: 'oc_1', targets: [t('cli_a')] },
      deps({ readBackBotCount: counts, warn }),
    );
    if (!('added' in r)) throw new Error('unexpected refusal');
    expect(r.ok).toBe(true);
    expect(r.readback).toBeUndefined();
    expect(warn).not.toHaveBeenCalledWith(expect.stringContaining('计数回读'));

    const throwing = vi.fn(async () => { throw new Error('chat get 500'); });
    const r2 = await runLocalInvite(
      { proxyAppId: 'cli_p', chatId: 'oc_1', targets: [t('cli_b')] },
      deps({ readBackBotCount: throwing }),
    );
    if (!('added' in r2)) throw new Error('unexpected refusal');
    expect(r2.ok).toBe(true);
    expect(r2.readback).toBeUndefined();
  });

  it('retains the first definite shortfall when the delayed re-read throws (R11 P2-1)', async () => {
    const delay = vi.fn(async () => {});
    const warn = vi.fn();
    const counts = vi.fn()
      .mockResolvedValueOnce(3)   // beforeCount
      .mockResolvedValueOnce(3)   // first afterCount → shortfall 1
      .mockRejectedValueOnce(new Error('delayed read 500')); // delayed re-read fails
    const r = await runLocalInvite(
      { proxyAppId: 'cli_p', chatId: 'oc_1', targets: [t('cli_a', 'A')] },
      deps({ readBackBotCount: counts, readBackDelay: delay, warn }),
    );
    expect(counts).toHaveBeenCalledTimes(3);
    expect(delay).toHaveBeenCalledTimes(1);
    if (!('added' in r)) throw new Error('unexpected refusal');
    expect(r.ok).toBe(false);
    expect(r.readback).toEqual({
      beforeCount: 3, afterCount: 3, expectedDelta: 1, actualDelta: 0, shortfall: 1, certainty: 'definite',
    });
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('延迟重读失败'));
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('计数回读'));
    expect(localInviteJsonStatus(r).ok).toBe(false);
    expect(localInviteJsonStatus(r).unknownOutcomeBotIds).toEqual([]);
  });

  it('retains the first shortfall when the delayed re-read returns no count (R11 P2-1 non-throwing dep)', async () => {
    // Production getChatBotCount swallows errors and resolves undefined.
    const delay = vi.fn(async () => {});
    const counts = vi.fn()
      .mockResolvedValueOnce(3)
      .mockResolvedValueOnce(3)
      .mockResolvedValueOnce(undefined);
    const r = await runLocalInvite(
      { proxyAppId: 'cli_p', chatId: 'oc_1', targets: [t('cli_a', 'A')] },
      deps({ readBackBotCount: counts, readBackDelay: delay }),
    );
    if (!('added' in r)) throw new Error('unexpected refusal');
    expect(r.ok).toBe(false);
    expect(r.readback?.shortfall).toBe(1);
  });

  it('does not skip a single target facing two same-name live rows; writes and count-verifies (R11 P2-2)', async () => {
    const remoteNova: InviteTarget = { larkAppId: 'cli_remote', botName: 'Nova', source: 'federation:x' };
    const readExistingMembers = vi.fn(async () => ({
      // Two distinct observer open_ids behind the same display name (builder
      // keeps both unbound after the live-name uniqueness guard).
      rows: [{ displayName: 'Nova' }, { displayName: 'Nova' }],
      reliable: true,
    }));
    const addBots = vi.fn(async (_p: string, _c: string, ids: string[]) => ids.map(id => ({ id, ok: true })));
    const counts = scriptedCounts([3, 4]);
    const r = await runLocalInvite(
      { proxyAppId: 'cli_p', chatId: 'oc_1', targets: [remoteNova] },
      deps({ readExistingMembers, addBots, readBackBotCount: counts, readBackDelay: vi.fn(async () => {}) }),
    );
    if (!('added' in r)) throw new Error('unexpected refusal');
    expect(r.already).toEqual([]);
    expect(r.added.map(x => x.larkAppId)).toEqual(['cli_remote']);
    expect(addBots).toHaveBeenCalledTimes(1);
    expect(addBots).toHaveBeenCalledWith('cli_p', 'oc_1', ['cli_remote']);
    expect(r.ok).toBe(true);
    expect(r.readback).toBeUndefined();
  });

  it('idempotently skips a pure remote bot already present under a unique unbound name (R9 finding #3)', async () => {
    const remote: InviteTarget = { larkAppId: 'cli_remote_nova', botName: 'RemoteNova', source: 'federation:x' };
    const readExistingMembers = vi.fn(async () => ({
      rows: [{ larkAppId: undefined, displayName: 'RemoteNova' }],
      reliable: true,
    }));
    const addBots = vi.fn(async () => [{ id: 'cli_remote_nova', ok: true }]);
    const counts = vi.fn(async () => 9);
    const r = await runLocalInvite(
      { proxyAppId: 'cli_p', chatId: 'oc_1', targets: [remote] },
      deps({ readExistingMembers, addBots, readBackBotCount: counts }),
    );
    if (!('added' in r)) throw new Error('unexpected refusal');
    expect(r.ok).toBe(true);
    expect(r.already.map(x => x.larkAppId)).toEqual(['cli_remote_nova']);
    expect(r.added).toEqual([]);
    expect(r.failed).toEqual([]);
    expect(addBots).not.toHaveBeenCalled();
    // Nothing to add → no baseline/post count reads either.
    expect(counts).not.toHaveBeenCalled();
    expect(readExistingMembers).toHaveBeenCalledTimes(1);
  });

  it('does not name-skip an explicit-appId target whose name is roster-ambiguous', async () => {
    // One invoked target cli_x/Nova (explicit appId), but the merged roster has
    // another app under the same name and the live Nova row is unbound. The
    // ambiguity veto must force the write path (appId/count verification), not
    // a false "already".
    const x: InviteTarget = { larkAppId: 'cli_x', botName: 'Nova', source: 'federation:hub-a' };
    const readExistingMembers = vi.fn(async () => ({
      rows: [{ larkAppId: undefined, displayName: 'Nova' }],
      reliable: true,
    }));
    const addBots = vi.fn(async (_p: string, _c: string, ids: string[]) => ids.map(id => ({ id, ok: true })));
    const counts = scriptedCounts([3, 4]);
    const r = await runLocalInvite(
      { proxyAppId: 'cli_p', chatId: 'oc_1', targets: [x], ambiguousNames: new Set(['Nova']) },
      deps({ readExistingMembers, addBots, readBackBotCount: counts, readBackDelay: vi.fn(async () => {}) }),
    );
    if (!('added' in r)) throw new Error('unexpected refusal');
    expect(r.already).toEqual([]);
    expect(r.added.map(t => t.larkAppId)).toEqual(['cli_x']);
    expect(addBots).toHaveBeenCalledWith('cli_p', 'oc_1', ['cli_x']);
    expect(r.ok).toBe(true);
  });

  it('does not name-skip from an unreliable member snapshot (malformed/legacy list)', async () => {
    const remote: InviteTarget = { larkAppId: 'cli_remote_nova', botName: 'RemoteNova', source: 'federation:x' };
    const readExistingMembers = vi.fn(async () => ({
      rows: [{ larkAppId: undefined, displayName: 'RemoteNova' }],
      reliable: false,
    }));
    const addBots = vi.fn(async (_p: string, _c: string, ids: string[]) => ids.map(id => ({ id, ok: true })));
    const counts = scriptedCounts([4, 5]);
    const r = await runLocalInvite(
      { proxyAppId: 'cli_p', chatId: 'oc_1', targets: [remote] },
      deps({ readExistingMembers, addBots, readBackBotCount: counts, readBackDelay: vi.fn(async () => {}) }),
    );
    if (!('added' in r)) throw new Error('unexpected refusal');
    expect(r.ok).toBe(true);
    expect(r.already).toEqual([]);
    expect(r.added.map(x => x.larkAppId)).toEqual(['cli_remote_nova']);
    expect(addBots).toHaveBeenCalledWith('cli_p', 'oc_1', ['cli_remote_nova']);
  });

  it('does not treat a cliId fallback label as the Lark display name (R9 finding #4)', async () => {
    // bots-info missing: the resolver falls back to the local cliId and puts it
    // in InviteTarget.botName; the live row's actual display name differs. The
    // count-based verdict must still confirm the successful join.
    const localByCliId: InviteTarget = { larkAppId: 'cli_local', botName: 'claude-code', source: 'local' };
    const readExistingMembers = vi.fn(async () => ({
      rows: [{ larkAppId: '', displayName: 'Actual Lark Name' }],
      reliable: true,
    }));
    const counts = scriptedCounts([2, 3]);
    const r = await runLocalInvite(
      { proxyAppId: 'cli_p', chatId: 'oc_1', targets: [localByCliId] },
      deps({ readExistingMembers, readBackBotCount: counts, readBackDelay: vi.fn(async () => {}) }),
    );
    if (!('added' in r)) throw new Error('unexpected refusal');
    expect(r.ok).toBe(true);
    expect(r.added.map(x => x.larkAppId)).toEqual(['cli_local']);
    expect(r.failed).toEqual([]);
  });

  it('keeps the raw ACK ledger for the timeout-vs-ACK swap without name attribution (R9 finding #1)', async () => {
    // A=cli_a/Nova: the add call times out but the server committed A's join;
    // B=cli_b/Nova: ACK ok but B never joined. Count delta (1) matches the
    // single ACK-ok target, so the count layer cannot and does not attribute
    // identity by name; the timeout target stays in `failed` and the whole
    // result is not-ok (operator must verify outcome).
    const a: InviteTarget = { larkAppId: 'cli_a', botName: 'Nova', source: 'local' };
    const b: InviteTarget = { larkAppId: 'cli_b', botName: 'Nova', source: 'local' };
    const addBots = vi.fn(async (_p: string, _c: string, ids: string[]) => {
      expect(ids.sort()).toEqual(['cli_a', 'cli_b']);
      return [
        { id: 'cli_a', ok: false, error: 'timeout after server commit' },
        { id: 'cli_b', ok: true },
      ];
    });
    const counts = scriptedCounts([3, 4]);
    const warn = vi.fn();
    const r = await runLocalInvite(
      { proxyAppId: 'cli_p', chatId: 'oc_1', targets: [a, b] },
      deps({ addBots, readBackBotCount: counts, readBackDelay: vi.fn(async () => {}), warn }),
    );
    if (!('added' in r)) throw new Error('unexpected refusal');
    expect(r.ok).toBe(false);
    expect(r.added.map(x => x.larkAppId)).toEqual(['cli_b']);
    expect(r.failed).toEqual([{ target: a, error: 'timeout after server commit', outcome: 'unknown' }]);
    // The lost-ACK target is protocol-separated from definitive invalid ids.
    const json = localInviteJsonStatus(r);
    expect(json.invalidBotIds).toEqual([]);
    expect(json.unknownOutcomeBotIds).toEqual(['cli_a']);
    // Counts 3→4 cover the single ACK-ok target at aggregate level.
    expect(r.countCorroborated).toBe(true);
    // No per-target name attribution layer exists anymore: no count shortfall
    // is fabricated from the ambiguous shared name.
    expect(r.readback).toBeUndefined();
    expect(warn).not.toHaveBeenCalledWith(expect.stringContaining('计数回读'));
  });

  it('separates definitive rejections from unknown transport outcomes in the JSON protocol (R12 P2-C)', async () => {
    // Two targets in one batch both fail the whole batch → individual retry;
    // cli_rej gets a definitive invalid id, cli_unk gets ETIMEDOUT.
    const addBots = vi.fn(async (_p: string, _c: string, ids: string[]) => {
      if (ids.length === 1) {
        return [ids[0] === 'cli_rej'
          ? { id: 'cli_rej', ok: false, error: 'invalid_id', outcome: 'rejected' as const }
          : { id: 'cli_unk', ok: false, error: 'connect ETIMEDOUT 10.0.0.1:443', outcome: 'unknown' as const }];
      }
      return [
        { id: 'cli_rej', ok: false, error: 'bad batch' },
        { id: 'cli_unk', ok: false, error: 'bad batch' },
      ];
    });
    const r = await runLocalInvite(
      { proxyAppId: 'cli_p', chatId: 'oc_1', targets: [t('cli_rej'), t('cli_unk')] },
      deps({ addBots }),
    );
    if (!('added' in r)) throw new Error('unexpected refusal');
    expect(r.ok).toBe(false);
    const json = localInviteJsonStatus(r);
    expect(json.invalidBotIds).toEqual(['cli_rej']);
    expect(json.unknownOutcomeBotIds).toEqual(['cli_unk']);
    expect(r.failed.map(f => [f.target.larkAppId, f.outcome])).toEqual([
      ['cli_rej', 'rejected'],
      ['cli_unk', 'unknown'],
    ]);
  });

  it('marks a flat-count shortfall under a degraded snapshot as uncertain, not definite (R12 P2-B)', async () => {
    // The target is actually already in the chat (idempotent no-op ACK), but the
    // pre-write member snapshot is unreliable so the name skip is disabled. The
    // flat count (3→3 across all reads) must be reported `uncertain` with the
    // degraded wording and a non-ok result — never a definite missing-bot claim.
    const warn = vi.fn();
    const readExistingMembers = vi.fn(async () => ({
      rows: [{ displayName: 'RemoteNova' }],
      reliable: false,
    }));
    const counts = scriptedCounts([3, 3, 3]);
    const r = await runLocalInvite(
      { proxyAppId: 'cli_p', chatId: 'oc_1', targets: [{ larkAppId: 'cli_remote', botName: 'RemoteNova', source: 'federation:x' }] },
      deps({ readExistingMembers, readBackBotCount: counts, readBackDelay: vi.fn(async () => {}), warn }),
    );
    if (!('added' in r)) throw new Error('unexpected refusal');
    expect(r.ok).toBe(false);
    expect(r.failed).toEqual([]);
    expect(r.readback).toMatchObject({ shortfall: 1, certainty: 'uncertain' });
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('快照不可靠'));
    expect(localInviteJsonStatus(r).countReadback).toMatchObject({ certainty: 'uncertain', shortfall: 1 });
  });

  it('marks a flat-count shortfall uncertain when a RELIABLE snapshot has duplicate same-name rows (R13 P2-B nuance)', async () => {
    // The snapshot API succeeded (reliable:true) but two distinct observer
    // open_ids share the name Nova; the R11 uniqueness gate vetoes the name
    // skip, so the target is written. If it was already present behind one of
    // the rows, the add is a no-op ACK and the count stays flat. The shortfall
    // must be `uncertain` (identity not uniquely attributable), not definite.
    const warn = vi.fn();
    const readExistingMembers = vi.fn(async () => ({
      rows: [{ displayName: 'Nova' }, { displayName: 'Nova' }],
      reliable: true,
    }));
    const counts = scriptedCounts([3, 3, 3]);
    const r = await runLocalInvite(
      { proxyAppId: 'cli_p', chatId: 'oc_1', targets: [{ larkAppId: 'cli_remote', botName: 'Nova', source: 'federation:x' }] },
      deps({ readExistingMembers, readBackBotCount: counts, readBackDelay: vi.fn(async () => {}), warn }),
    );
    if (!('added' in r)) throw new Error('unexpected refusal');
    expect(r.ok).toBe(false);
    expect(r.readback).toMatchObject({ shortfall: 1, certainty: 'uncertain' });
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('同名多行'));
    expect(localInviteJsonStatus(r).countReadback).toMatchObject({ certainty: 'uncertain' });
  });

  it('keeps certainty definite when a reliable snapshot has a unique absent name and a flat count', async () => {
    // Control: reliable snapshot, one unrelated row with a different name,
    // target name has zero matching rows → the flat count is a definite deficit.
    const readExistingMembers = vi.fn(async () => ({
      rows: [{ displayName: 'SomeOtherBot' }],
      reliable: true,
    }));
    const counts = scriptedCounts([3, 3, 3]);
    const r = await runLocalInvite(
      { proxyAppId: 'cli_p', chatId: 'oc_1', targets: [t('cli_missing', 'Missing')] },
      deps({ readExistingMembers, readBackBotCount: counts, readBackDelay: vi.fn(async () => {}) }),
    );
    if (!('added' in r)) throw new Error('unexpected refusal');
    expect(r.readback).toMatchObject({ shortfall: 1, certainty: 'definite' });
  });

  it('treats count corroboration as aggregate-only evidence (R12 P2-A masking boundary)', async () => {
    // A=cli_a ACK-ok but actually absent; an unrelated bot C joins in the same
    // window so bot_count moves 3→4 and the delta covers the single ACK. The
    // pure layer cannot attribute the delta: it reports corroborated at the
    // total level and keeps A in the ACK ledger; it must not fabricate a
    // per-target confirmed membership. The CLI renders this as accepted, not
    // "已拉进群" (covered by the shared outcome/wording wiring).
    const counts = scriptedCounts([3, 4]);
    const r = await runLocalInvite(
      { proxyAppId: 'cli_p', chatId: 'oc_1', targets: [t('cli_a', 'A')] },
      deps({ readBackBotCount: counts, readBackDelay: vi.fn(async () => {}) }),
    );
    if (!('added' in r)) throw new Error('unexpected refusal');
    expect(r.ok).toBe(true);
    expect(r.added.map(x => x.larkAppId)).toEqual(['cli_a']);
    expect(r.readback).toBeUndefined();
    expect(r.countCorroborated).toBe(true);
    expect(localInviteJsonStatus(r)).toMatchObject({ ok: true, added: ['cli_a'], countCorroborated: true });
  });

  it('does not mark countCorroborated when zero targets were ACK-accepted (R14 observation A)', async () => {
    // The only target is definitively rejected; the count reads are available
    // and flat, but there is no accepted join to corroborate. The CLI must not
    // print the "increment covers accepted count" note.
    const addBots = vi.fn(async (_p: string, _c: string, ids: string[]) => ids.map(id => ({
      id, ok: false, error: 'invalid_id', outcome: 'rejected' as const,
    })));
    const counts = scriptedCounts([3, 3]);
    const r = await runLocalInvite(
      { proxyAppId: 'cli_p', chatId: 'oc_1', targets: [t('cli_bad')] },
      deps({ addBots, readBackBotCount: counts, readBackDelay: vi.fn(async () => {}) }),
    );
    if (!('added' in r)) throw new Error('unexpected refusal');
    expect(r.ok).toBe(false);
    expect(r.failed[0].outcome).toBe('rejected');
    expect(r.countCorroborated).toBeUndefined();
    expect(localInviteJsonStatus(r).countCorroborated).toBeUndefined();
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
