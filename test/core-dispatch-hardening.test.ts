import { describe, expect, it } from 'vitest';
import { applyInlineMentions } from '../src/im/lark/inline-mentions.js';
import {
  acceptedDispatchBotAppIds,
  activeConversationBotOpenIds,
  appendDispatchReportProtocolWithDelivery,
  appendLegacyDispatchReportProtocol,
  buildDispatchCompletionBrief,
  buildDispatchKickoffDelivery,
  buildDispatchMessages,
  buildRepoPrimeText,
  buildReportContent,
  dispatchDeliveryFailure,
  findSubBotTopic,
  parseDispatchBotSpec,
  recordDispatchInputCommit,
  resolveProseBotMentions,
  resolveReportPlacement,
  resolveReportRecipientForSession,
  stripDispatchCompletionProtocol,
  MAX_DISPATCH_INPUT_RECEIPTS,
  type DispatchAcceptanceSession,
} from '../src/core/dispatch.js';

describe('dispatch protocol & kickoff delivery validation', () => {
  it('rejects untrusted delivery values in protocol builders and kickoff delivery', () => {
    const payloads = [
      'publish" && id #',
      'evil\n--flag',
      'relay --status completed',
      '',
      '   ',
      123,
    ];
    for (const badDelivery of payloads) {
      expect(() =>
        appendDispatchReportProtocolWithDelivery('brief', 'om_seed_1', badDelivery as any),
      ).toThrow('invalid dispatch result delivery');

      expect(() =>
        buildDispatchCompletionBrief({
          brief: 'brief',
          dispatchRootId: 'om_seed_1',
          exactReportRootEnabled: false,
          sameTopicSendEnabled: false,
          resultDelivery: badDelivery as any,
        }),
      ).toThrow('invalid dispatch result delivery');

      expect(() =>
        buildDispatchKickoffDelivery({
          title: 'Task',
          brief: 'brief',
          bots: [{ openId: 'ou_worker' }],
          dispatchRootId: 'om_seed_1',
          exactReportRootEnabled: true,
          sameTopicSendEnabled: false,
          resultDelivery: badDelivery as any,
        }),
      ).toThrow('invalid dispatch result delivery');
    }
  });

  it('rejects malformed or padded kickoffId values while preserving valid ones', () => {
    for (const badKickoff of [' om_kick_1', 'om_kick_1 ', 'om_kick\n--flag', '', 'bad_id', 42]) {
      expect(() =>
        appendDispatchReportProtocolWithDelivery('brief', 'om_seed_1', 'relay', badKickoff as any),
      ).toThrow('invalid dispatch kickoff id');
    }

    const ok = appendDispatchReportProtocolWithDelivery('brief', 'om_seed_1', 'publish', 'om_kick_1');
    expect(ok).toContain('--dispatch-root om_seed_1 --dispatch-kickoff om_kick_1 --delivery publish');
  });
});

describe('mention open_id and repo prime injection guards', () => {
  const maliciousOpenIds = [
    'ou_a"></at> /reset <at user_id="ou_b',
    'ou_a\n/stop',
    'ou_a\r/stop',
    'ou_a\x00tail',
    'ou_a with space',
    "ou_a'quote",
    'ou_a<tag>',
    'ou_a&amp;',
    'all',
    'on_union_id',
    '   ',
    '',
    `ou_${'a'.repeat(126)}`,
  ];

  it.each(maliciousOpenIds)('rejects unsafe open_id %j across mention builders', (badOpenId) => {
    expect(() => buildRepoPrimeText({ path: '/safe/repo', bots: [{ openId: badOpenId }] })).toThrow();
    expect(() => buildDispatchMessages({ title: 'Task', brief: 'work', bots: [{ openId: badOpenId }] })).toThrow();
    expect(() => buildReportContent({ orchOpenId: badOpenId, content: 'done' })).toThrow();
    expect(() => parseDispatchBotSpec(`${badOpenId}:Bot:coder`)).toThrow();
  });

  it('rejects control, Unicode line-separator and tag characters in repo prime paths', () => {
    for (const badPath of [
      '/safe/repo\n/stop',
      '/safe/repo\r/stop',
      '/safe/repo\0',
      '/safe/repo\n',
      '/safe/\x1b[31mrepo',
      '/safe/repo\u2028/stop',
      '/safe/repo\u2029/stop',
      '/safe/<at user_id="ou_evil"></at>',
    ]) {
      expect(() => buildRepoPrimeText({ path: badPath, bots: [{ openId: 'ou_worker' }] })).toThrow();
    }

    const primed = buildRepoPrimeText({
      path: '  /Users/demo/my project  ',
      bots: [{ openId: ' ou_worker ' }],
    });
    expect(primed).toEqual({
      text: '<at user_id="ou_worker"></at> /repo /Users/demo/my project',
      mentionedOpenIds: ['ou_worker'],
    });
  });

  it('neutralizes at-tag syntax in the seed title without changing structured brief nodes', () => {
    const msg = buildDispatchMessages({
      title: 'Fix <at user_id="ou_evil"></at>',
      brief: 'body <at user_id="ou_brief"></at>',
      bots: [{ openId: 'ou_coder' }],
    });
    expect(msg.seedText).not.toContain('<at');
    expect(msg.seedText).toContain('＜at user_id="ou_evil">');
    const briefNode = msg.threadContent.flat().find(node => node.tag === 'text' && node.text.includes('ou_brief'));
    expect(briefNode).toEqual({ tag: 'text', text: 'body <at user_id="ou_brief"></at>' });
  });

  it('normalizes trimmed valid open_ids in dispatch messages and report content', () => {
    const msg = buildDispatchMessages({
      title: 'Task',
      brief: 'body',
      bots: [{ openId: ' ou_coder ', role: 'coder' }],
    });
    expect(msg.mentionedOpenIds).toEqual(['ou_coder']);
    expect(msg.threadContent[0][0]).toEqual({ tag: 'at', user_id: 'ou_coder' });

    const report = buildReportContent({ orchOpenId: ' ou_orch ', content: 'finished' });
    expect(report[0][0]).toEqual({ tag: 'at', user_id: 'ou_orch' });
  });
});

describe('prototype key isolation and duplicate botName fail-closed', () => {
  it('never resolves Object.prototype properties as open_ids in resolveProseBotMentions', () => {
    const botEntries = [
      { larkAppId: 'cli_self', botName: 'Self', cliId: 'pi' },
      { larkAppId: 'cli_proto1', botName: 'toString', cliId: 'codex' },
      { larkAppId: 'cli_proto2', botName: 'constructor', cliId: 'claude' },
      { larkAppId: 'cli_proto3', botName: 'valueOf', cliId: 'gemini' },
    ];
    const result = resolveProseBotMentions({
      text: '@toString @constructor @valueOf ping',
      botEntries,
      crossRef: {},
      selfAppId: 'cli_self',
      convoBotAppIds: new Set(),
    });
    expect(result.mentions).toEqual([]);
    expect([...result.unresolved].sort()).toEqual(['constructor', 'toString', 'valueOf']);
  });

  it('handles null or blank crossRef entries safely in resolveProseBotMentions and activeConversationBotOpenIds', () => {
    const botEntries = [
      { larkAppId: 'cli_self', botName: 'Self', cliId: 'pi' },
      { larkAppId: 'cli_peer', botName: 'Peer', cliId: 'codex' },
      { larkAppId: 'cli_proto', botName: 'toString', cliId: 'claude' },
    ];
    expect(resolveProseBotMentions({
      text: '@Peer check',
      botEntries,
      crossRef: null as any,
      selfAppId: 'cli_self',
      convoBotAppIds: new Set(),
    })).toEqual({ mentions: [], unresolved: ['Peer'] });

    expect(resolveProseBotMentions({
      text: '@Peer check',
      botEntries,
      crossRef: { Peer: '   ' },
      selfAppId: 'cli_self',
      convoBotAppIds: new Set(),
    })).toEqual({ mentions: [], unresolved: ['Peer'] });

    expect(resolveProseBotMentions({
      text: '@Peer check',
      botEntries,
      crossRef: { Peer: 'ou_x"></at><at user_id="ou_y' } as any,
      selfAppId: 'cli_self',
      convoBotAppIds: new Set(),
    })).toEqual({ mentions: [], unresolved: ['Peer'] });

    expect(activeConversationBotOpenIds({
      sessions: [
        { status: 'active', scope: 'thread', chatId: 'oc_1', rootMessageId: 'om_root', larkAppId: 'cli_peer' },
        { status: 'active', scope: 'thread', chatId: 'oc_1', rootMessageId: 'om_root', larkAppId: 'cli_proto' },
      ],
      targetChatId: 'oc_1',
      outboundRootMessageId: 'om_root',
      botEntries: [
        { larkAppId: 'cli_peer', botName: 'Peer' },
        { larkAppId: 'cli_proto', botName: 'toString' },
      ],
      crossRef: { Peer: '   ' },
    })).toEqual(new Set());

    expect(activeConversationBotOpenIds({
      sessions: [
        { status: 'active', scope: 'thread', chatId: 'oc_1', rootMessageId: 'om_root', larkAppId: 'cli_peer' },
      ],
      targetChatId: 'oc_1',
      outboundRootMessageId: 'om_root',
      botEntries: [{ larkAppId: 'cli_peer', botName: 'Peer' }],
      crossRef: { Peer: 'ou_x"></at><at user_id="ou_y' },
    })).toEqual(new Set());
  });

  it('fails closed and deduplicates unresolved when distinct apps share a botName', () => {
    const botEntries = [
      { larkAppId: 'cli_self', botName: 'Lead', cliId: 'pi' },
      { larkAppId: 'cli_same_1', botName: 'Same', cliId: 'codex' },
      { larkAppId: 'cli_same_2', botName: 'same', cliId: 'claude' },
    ];
    const result = resolveProseBotMentions({
      text: '@Same @codex please check',
      botEntries,
      crossRef: { Same: 'ou_same_1', same: 'ou_same_2' },
      selfAppId: 'cli_self',
      convoBotAppIds: new Set(['cli_same_1']),
    });
    // Ambiguity is local to `@Same`; the separate unique `codex` alias still
    // resolves to the one conversation bot.
    expect(result.mentions).toEqual([{ open_id: 'ou_same_1', name: 'Same' }]);
    expect(result.unresolved).toEqual(['Same', 'same']);

    const exactDup = resolveProseBotMentions({
      text: '@Same please check',
      botEntries: [
        { larkAppId: 'cli_self', botName: 'Lead', cliId: 'pi' },
        { larkAppId: 'cli_a', botName: 'Same', cliId: 'codex' },
        { larkAppId: 'cli_b', botName: 'Same', cliId: 'claude' },
      ],
      crossRef: { Same: 'ou_same_a' },
      selfAppId: 'cli_self',
      convoBotAppIds: new Set(),
    });
    expect(exactDup).toEqual({ mentions: [], unresolved: ['Same'] });
  });

  it.each([
    ['s', 'ſ', '@s'],
    ['σ', 'ς', '@σ'],
    ['μ', 'µ', '@μ'],
  ])('fails closed for Unicode case-fold equivalents %s/%s', (left, right, text) => {
    const result = resolveProseBotMentions({
      text: `${text} check`,
      botEntries: [
        { larkAppId: 'cli_self', botName: 'Lead', cliId: 'pi' },
        { larkAppId: 'cli_a', botName: left, cliId: 'codex' },
        { larkAppId: 'cli_b', botName: right, cliId: 'claude' },
      ],
      crossRef: { [left]: 'ou_a', [right]: 'ou_b' },
      selfAppId: 'cli_self',
      convoBotAppIds: new Set(),
    });
    expect(result.mentions).toEqual([]);
    expect(result.unresolved.length).toBeGreaterThan(0);

    const active = activeConversationBotOpenIds({
      sessions: [
        { status: 'active', scope: 'thread', chatId: 'oc_1', rootMessageId: 'om_root', larkAppId: 'cli_a' },
        { status: 'active', scope: 'thread', chatId: 'oc_1', rootMessageId: 'om_root', larkAppId: 'cli_b' },
      ],
      targetChatId: 'oc_1',
      outboundRootMessageId: 'om_root',
      botEntries: [
        { larkAppId: 'cli_a', botName: left },
        { larkAppId: 'cli_b', botName: right },
      ],
      crossRef: { [left]: 'ou_a', [right]: 'ou_b' },
    });
    expect(active).toEqual(new Set());
  });

  it('keeps a longer prefix name authoritative and never falls back to a shorter alias', () => {
    const entries = [
      { larkAppId: 'cli_short', botName: 'Claude', cliId: 'claude' },
      { larkAppId: 'cli_long', botName: 'Claude-Code', cliId: 'claude-code' },
    ];
    const crossRef = { Claude: 'ou_short', 'Claude-Code': 'ou_long' };

    const longResult = resolveProseBotMentions({
      text: '@Claude-Code hi',
      botEntries: entries,
      crossRef,
      selfAppId: 'cli_self',
      convoBotAppIds: new Set(),
    });
    expect(longResult.mentions).toEqual([{ open_id: 'ou_long', name: 'Claude-Code' }]);
    expect(longResult.unresolved).toEqual([]);
    expect(applyInlineMentions('@Claude-Code hi', longResult.mentions).text)
      .toBe('<at id=ou_long></at> hi');

    const shortResult = resolveProseBotMentions({
      text: '@Claude hi',
      botEntries: entries,
      crossRef,
      selfAppId: 'cli_self',
      convoBotAppIds: new Set(),
    });
    expect(shortResult.mentions).toEqual([{ open_id: 'ou_short', name: 'Claude' }]);
  });

  it('does not fall back to a shorter prefix when the longest name is ambiguous', () => {
    const result = resolveProseBotMentions({
      text: '@Claude-Code hi',
      botEntries: [
        { larkAppId: 'cli_short', botName: 'Claude', cliId: 'claude' },
        { larkAppId: 'cli_long_a', botName: 'Claude-Code', cliId: 'claude-code-a' },
        { larkAppId: 'cli_long_b', botName: 'Claude-Code', cliId: 'claude-code-b' },
      ],
      crossRef: {
        Claude: 'ou_short',
        'Claude-Code': 'ou_long',
      },
      selfAppId: 'cli_self',
      convoBotAppIds: new Set(),
    });
    expect(result.mentions).toEqual([]);
    expect(result.unresolved).toContain('Claude-Code');
    expect(result.unresolved).not.toContain('Claude');
  });

  it.each([
    '@Shared then @Alpha',
    '@Alpha then @Shared',
  ])('keeps ambiguity local to its position for %s', (text) => {
    const entries = [
      { larkAppId: 'cli_alpha', botName: 'Alpha', cliId: 'Shared' },
      { larkAppId: 'cli_shared', botName: 'Shared' },
    ];
    const result = resolveProseBotMentions({
      text,
      botEntries: entries,
      crossRef: { Alpha: 'ou_alpha', Shared: 'ou_shared' },
      selfAppId: 'cli_self',
      convoBotAppIds: new Set(['cli_alpha']),
    });
    expect(result.mentions).toEqual([{ open_id: 'ou_alpha', name: 'Alpha' }]);
    expect(result.unresolved).toEqual(['Shared']);
    const inline = applyInlineMentions(text, result.mentions).text;
    expect(inline).toContain('<at id=ou_alpha></at>');
    expect(inline).toContain('@Shared');
  });

  it.each(['@s', '@ſ'])('keeps self in Unicode ambiguity for %s without emitting self', (text) => {
    const result = resolveProseBotMentions({
      text,
      botEntries: [
        { larkAppId: 'cli_self', botName: 's', cliId: 'self' },
        { larkAppId: 'cli_peer', botName: 'ſ', cliId: 'peer' },
      ],
      crossRef: { 'ſ': 'ou_peer' },
      selfAppId: 'cli_self',
      convoBotAppIds: new Set(),
    });
    expect(result.mentions).toEqual([]);
    expect(result.unresolved).toEqual(['ſ']);
  });

  it('does not report unresolved when only self matches', () => {
    const result = resolveProseBotMentions({
      text: '@s',
      botEntries: [{ larkAppId: 'cli_self', botName: 's', cliId: 'self' }],
      crossRef: {},
      selfAppId: 'cli_self',
      convoBotAppIds: new Set(),
    });
    expect(result).toEqual({ mentions: [], unresolved: [] });
  });
});

describe('acceptedDispatchBotAppIds fail-closed hardening', () => {
  const sentAt = Date.parse('2026-07-14T09:00:00.000Z');
  const makeSession = (overrides: Partial<DispatchAcceptanceSession> = {}): DispatchAcceptanceSession => ({
    larkAppId: 'cli_worker',
    chatId: 'oc_target',
    rootMessageId: 'om_seed',
    status: 'active',
    pid: 12345,
    workerGeneration: 7,
    dispatchInputReceipts: {
      om_turn: {
        rootMessageId: 'om_seed',
        committedAt: '2026-07-14T09:00:01.000Z',
        workerGeneration: 7,
      },
    },
    ...overrides,
  });

  it('fails closed on non-finite notBeforeMs or invalid clockSkewMs', () => {
    const base = {
      sessions: [makeSession()],
      targetAppIds: ['cli_worker'],
      chatId: 'oc_target',
      threadRootId: 'om_seed',
      turnId: 'om_turn',
      isWorkerAlive: () => true,
    };
    expect(acceptedDispatchBotAppIds({ ...base, notBeforeMs: Number.NaN })).toEqual([]);
    expect(acceptedDispatchBotAppIds({ ...base, notBeforeMs: Number.POSITIVE_INFINITY })).toEqual([]);
    expect(acceptedDispatchBotAppIds({ ...base, notBeforeMs: Number.NEGATIVE_INFINITY })).toEqual([]);
    expect(acceptedDispatchBotAppIds({ ...base, notBeforeMs: -1 })).toEqual([]);
    expect(acceptedDispatchBotAppIds({ ...base, notBeforeMs: sentAt, clockSkewMs: Number.NaN })).toEqual([]);
    expect(acceptedDispatchBotAppIds({ ...base, notBeforeMs: sentAt, clockSkewMs: Number.POSITIVE_INFINITY })).toEqual([]);
    expect(acceptedDispatchBotAppIds({ ...base, notBeforeMs: sentAt, clockSkewMs: -1 })).toEqual([]);
  });

  it('requires active session status whitelist rather than rejecting only closed', () => {
    for (const status of ['failed', 'stopping', 'crashed', 'archived', '', undefined]) {
      expect(acceptedDispatchBotAppIds({
        sessions: [makeSession({ status })],
        targetAppIds: ['cli_worker'],
        chatId: 'oc_target',
        threadRootId: 'om_seed',
        turnId: 'om_turn',
        notBeforeMs: sentAt,
        isWorkerAlive: () => true,
      })).toEqual([]);
    }
  });

  it('rejects empty identifiers, prototype-reserved turnIds, and inherited receipts', () => {
    const base = {
      sessions: [makeSession()],
      targetAppIds: ['cli_worker'],
      chatId: 'oc_target',
      threadRootId: 'om_seed',
      turnId: 'om_turn',
      notBeforeMs: sentAt,
      isWorkerAlive: () => true,
    };
    expect(acceptedDispatchBotAppIds({ ...base, chatId: '   ' })).toEqual([]);
    expect(acceptedDispatchBotAppIds({ ...base, threadRootId: '' })).toEqual([]);
    expect(acceptedDispatchBotAppIds({ ...base, turnId: '  ' })).toEqual([]);
    for (const reserved of ['__proto__', 'constructor', 'prototype']) {
      expect(acceptedDispatchBotAppIds({ ...base, turnId: reserved })).toEqual([]);
    }

    const protoReceipts = Object.create({
      om_turn: {
        rootMessageId: 'om_seed',
        committedAt: '2026-07-14T09:00:01.000Z',
        workerGeneration: 7,
      },
    });
    expect(acceptedDispatchBotAppIds({
      ...base,
      sessions: [makeSession({ dispatchInputReceipts: protoReceipts })],
    })).toEqual([]);
  });

  it('isolates isWorkerAlive errors so other healthy target bots still get accepted', () => {
    const result = acceptedDispatchBotAppIds({
      sessions: [
        makeSession({ larkAppId: 'cli_flaky', pid: 1001 }),
        makeSession({ larkAppId: 'cli_healthy', pid: 1002 }),
      ],
      targetAppIds: ['cli_flaky', 'cli_healthy'],
      chatId: 'oc_target',
      threadRootId: 'om_seed',
      turnId: 'om_turn',
      notBeforeMs: sentAt,
      isWorkerAlive: (pid) => {
        if (pid === 1001) throw new Error('EPERM');
        return pid === 1002;
      },
    });
    expect(result).toEqual(['cli_healthy']);
  });
});

describe('recordDispatchInputCommit burst retention, monotonicity & key safety', () => {
  const burstIso = '2026-07-14T09:00:01.000Z';

  it('retains the receipt beyond capacity under burst load for dispatchInputReceipts', () => {
    const existingReceipts: NonNullable<DispatchAcceptanceSession['dispatchInputReceipts']> = {};
    for (let i = 1; i <= MAX_DISPATCH_INPUT_RECEIPTS; i++) {
      existingReceipts[`om_burst_${i}`] = {
        rootMessageId: 'om_seed',
        committedAt: burstIso,
        workerGeneration: 7,
      };
    }
    const session: DispatchAcceptanceSession = {
      larkAppId: 'cli_worker',
      chatId: 'oc_target',
      rootMessageId: 'om_seed',
      status: 'active',
      pid: 9001,
      workerGeneration: 7,
      dispatchInputReceipts: existingReceipts,
    };

    expect(recordDispatchInputCommit(session, 'om_burst_new', 7, burstIso)).toBe(true);
    expect(Object.keys(session.dispatchInputReceipts ?? {})).toHaveLength(MAX_DISPATCH_INPUT_RECEIPTS);
    expect(session.dispatchInputReceipts?.om_burst_new).toEqual({
      rootMessageId: 'om_seed',
      committedAt: burstIso,
      workerGeneration: 7,
    });
    expect(acceptedDispatchBotAppIds({
      sessions: [session],
      targetAppIds: ['cli_worker'],
      chatId: 'oc_target',
      threadRootId: 'om_seed',
      turnId: 'om_burst_new',
      notBeforeMs: Date.parse(burstIso),
      isWorkerAlive: (pid) => pid === 9001,
    })).toEqual(['cli_worker']);
  });

  it('retains the receipt beyond capacity under burst load for superAgentInputReceipts', () => {
    const existingReceipts: NonNullable<DispatchAcceptanceSession['superAgentInputReceipts']> = {};
    for (let i = 1; i <= MAX_DISPATCH_INPUT_RECEIPTS; i++) {
      existingReceipts[`sa-burst-${i}`] = {
        committedAt: burstIso,
        workerGeneration: 3,
      };
    }
    const session: DispatchAcceptanceSession = {
      sessionId: 'sess-sa-1',
      scope: 'chat',
      workerGeneration: 3,
      superAgentInputReceipts: existingReceipts,
    };

    expect(recordDispatchInputCommit(session, 'sa-burst-new', 3, burstIso)).toBe(true);
    expect(Object.keys(session.superAgentInputReceipts ?? {})).toHaveLength(MAX_DISPATCH_INPUT_RECEIPTS);
    expect(session.superAgentInputReceipts?.['sa-burst-new']).toEqual({
      committedAt: burstIso,
      workerGeneration: 3,
    });
  });

  it('orders valid timestamps ahead of corrupted timestamps without NaN comparator drift', () => {
    const corrupted: NonNullable<DispatchAcceptanceSession['dispatchInputReceipts']> = {};
    for (let i = 1; i <= MAX_DISPATCH_INPUT_RECEIPTS; i++) {
      corrupted[`om_corrupt_${i}`] = {
        rootMessageId: 'om_seed',
        committedAt: i % 2 === 0 ? 'invalid-date' : '',
        workerGeneration: 2,
      };
    }
    const session: DispatchAcceptanceSession = {
      rootMessageId: 'om_seed',
      workerGeneration: 2,
      dispatchInputReceipts: corrupted,
    };
    expect(recordDispatchInputCommit(session, 'om_valid_new', 2, burstIso)).toBe(true);
    expect(session.dispatchInputReceipts?.om_valid_new?.committedAt).toBe(burstIso);

    const saCorrupted: NonNullable<DispatchAcceptanceSession['superAgentInputReceipts']> = {};
    for (let i = 1; i <= MAX_DISPATCH_INPUT_RECEIPTS; i++) {
      saCorrupted[`sa-bad-${i}`] = {
        committedAt: 'not-a-timestamp',
        workerGeneration: 2,
      };
    }
    const saSession: DispatchAcceptanceSession = {
      sessionId: 'sess-sa-2',
      scope: 'chat',
      workerGeneration: 2,
      superAgentInputReceipts: saCorrupted,
    };
    expect(recordDispatchInputCommit(saSession, 'sa-good-new', 2, burstIso)).toBe(true);
    expect(saSession.superAgentInputReceipts?.['sa-good-new']?.committedAt).toBe(burstIso);
  });

  it('orders receipts by dispatchAttempt before wall clock and never clears an attempt', () => {
    const session: DispatchAcceptanceSession = {
      rootMessageId: 'om_seed',
      workerGeneration: 5,
    };
    const at = (second: number) => `2026-07-14T09:00:${String(second).padStart(2, '0')}.000Z`;

    expect(recordDispatchInputCommit(session, 'om_mono', 5, at(10), 2)).toBe(true);
    // A late ACK can have a newer receive timestamp but a lower attempt.
    expect(recordDispatchInputCommit(session, 'om_mono', 5, at(11), 1)).toBe(false);
    expect(session.dispatchInputReceipts?.om_mono).toMatchObject({ committedAt: at(10), dispatchAttempt: 2 });
    // An attemptless duplicate must not erase the proven attempt.
    expect(recordDispatchInputCommit(session, 'om_mono', 5, at(11))).toBe(false);
    expect(session.dispatchInputReceipts?.om_mono).toMatchObject({ committedAt: at(10), dispatchAttempt: 2 });
    // A higher attempt is authoritative even when the clock moved backwards.
    expect(recordDispatchInputCommit(session, 'om_mono', 5, at(5), 3)).toBe(true);
    expect(session.dispatchInputReceipts?.om_mono).toMatchObject({ committedAt: at(10), dispatchAttempt: 3 });
    expect(recordDispatchInputCommit(session, 'om_mono', 5, at(11), 2)).toBe(false);
    expect(recordDispatchInputCommit(session, 'om_mono', 5, at(11))).toBe(false);
    expect(session.dispatchInputReceipts?.om_mono).toMatchObject({ committedAt: at(10), dispatchAttempt: 3 });
    // Equal attempt still follows timestamp monotonicity.
    expect(recordDispatchInputCommit(session, 'om_mono', 5, at(4), 3)).toBe(false);
    expect(recordDispatchInputCommit(session, 'om_mono', 5, at(12), 3)).toBe(true);
    expect(session.dispatchInputReceipts?.om_mono).toMatchObject({ committedAt: at(12), dispatchAttempt: 3 });

    // An attemptless receipt can be upgraded by a later explicit attempt.
    expect(recordDispatchInputCommit(session, 'om_upgrade', 5, at(10))).toBe(true);
    expect(recordDispatchInputCommit(session, 'om_upgrade', 5, at(5), 2)).toBe(true);
    expect(session.dispatchInputReceipts?.om_upgrade).toMatchObject({ committedAt: at(10), dispatchAttempt: 2 });

    // Invalid dispatchAttempt values are rejected.
    for (const badAttempt of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(recordDispatchInputCommit(session, 'om_other', 5, at(11), badAttempt)).toBe(false);
    }

    const saSession: DispatchAcceptanceSession = {
      sessionId: 'sess-sa-3',
      scope: 'chat',
      workerGeneration: 5,
    };
    expect(recordDispatchInputCommit(saSession, 'sa-mono', 5, at(10), 2)).toBe(true);
    expect(recordDispatchInputCommit(saSession, 'sa-mono', 5, at(11), 1)).toBe(false);
    expect(recordDispatchInputCommit(saSession, 'sa-mono', 5, at(11))).toBe(false);
    expect(recordDispatchInputCommit(saSession, 'sa-mono', 5, at(5), 3)).toBe(true);
    expect(recordDispatchInputCommit(saSession, 'sa-mono', 5, at(11), 2)).toBe(false);
    expect(saSession.superAgentInputReceipts?.['sa-mono']).toMatchObject({ committedAt: at(10), dispatchAttempt: 3 });
  });

  it('keeps acceptance valid after a higher attempt upgrades an older wall clock', () => {
    const at = (second: number) => `2026-07-14T09:00:${String(second).padStart(2, '0')}.000Z`;
    const session: DispatchAcceptanceSession = {
      larkAppId: 'cli_worker',
      chatId: 'oc_target',
      rootMessageId: 'om_seed',
      status: 'active',
      pid: 1234,
      workerGeneration: 5,
    };
    const accept = (turnId: string) => acceptedDispatchBotAppIds({
      sessions: [session],
      targetAppIds: ['cli_worker'],
      chatId: 'oc_target',
      threadRootId: 'om_seed',
      turnId,
      notBeforeMs: Date.parse(at(10)),
      isWorkerAlive: () => true,
    });

    expect(recordDispatchInputCommit(session, 'om_attempt', 5, at(10), 1)).toBe(true);
    expect(accept('om_attempt')).toEqual(['cli_worker']);
    expect(recordDispatchInputCommit(session, 'om_attempt', 5, at(5), 2)).toBe(true);
    expect(accept('om_attempt')).toEqual(['cli_worker']);

    expect(recordDispatchInputCommit(session, 'om_upgrade', 5, at(10))).toBe(true);
    expect(accept('om_upgrade')).toEqual(['cli_worker']);
    expect(recordDispatchInputCommit(session, 'om_upgrade', 5, at(5), 1)).toBe(true);
    expect(accept('om_upgrade')).toEqual(['cli_worker']);
  });

  it('rejects prototype-reserved turnIds, inherited replyTargets, and blank rootMessageId', () => {
    const session: DispatchAcceptanceSession = {
      rootMessageId: 'om_seed',
      workerGeneration: 1,
    };
    for (const reserved of ['__proto__', 'constructor', 'prototype']) {
      expect(recordDispatchInputCommit(session, reserved, 1, burstIso)).toBe(false);
    }
    expect(session.dispatchInputReceipts).toBeUndefined();

    const inheritedReplyTargets = Object.create({
      om_inherited: { rootMessageId: 'om_seed', updatedAt: burstIso },
    });
    const chatSession: DispatchAcceptanceSession = {
      scope: 'chat',
      workerGeneration: 1,
      replyTargets: inheritedReplyTargets,
    };
    expect(recordDispatchInputCommit(chatSession, 'om_inherited', 1, burstIso)).toBe(false);

    const blankRootSession: DispatchAcceptanceSession = {
      scope: 'thread',
      rootMessageId: 'om_fallback_stale',
      workerGeneration: 1,
      replyTargets: {
        om_blank_root: { rootMessageId: '   ', updatedAt: burstIso },
      },
    };
    expect(recordDispatchInputCommit(blankRootSession, 'om_blank_root', 1, burstIso)).toBe(false);
  });
});

describe('defensive routing, protocol strip, recipient & failure-log sanitization', () => {
  it('ignores malformed registry entries and non-array bots in findSubBotTopic', () => {
    const registry = {
      om_bad: null,
      om_str: { orchChatId: 'oc_main', bots: 'ou_coder_2' },
      om_good: { orchChatId: 'oc_main', bots: ['ou_reviewer'] },
    } as any;
    const activeSeeds = new Set(['om_bad', 'om_str', 'om_good']);

    expect(findSubBotTopic({ mentionOpenId: 'ou_coder', chatId: 'oc_main', registry, activeSeeds })).toBeNull();
    expect(findSubBotTopic({ mentionOpenId: '   ', chatId: 'oc_main', registry, activeSeeds })).toBeNull();
    expect(findSubBotTopic({ mentionOpenId: 'ou_reviewer', chatId: 'oc_main', registry, activeSeeds })).toBe('om_good');
    expect(findSubBotTopic({ mentionOpenId: 'ou_reviewer', chatId: 'oc_main', registry: null as any, activeSeeds })).toBeNull();
  });

  it('fails closed without throwing when stripDispatchCompletionProtocol receives an invalid dispatchRoot', () => {
    expect(stripDispatchCompletionProtocol('plain task body', 'invalid')).toBe('plain task body');
    expect(stripDispatchCompletionProtocol('plain task body', '')).toBe('plain task body');

    const legacy = appendLegacyDispatchReportProtocol('legacy task body');
    expect(stripDispatchCompletionProtocol(legacy, 'invalid')).toBe('legacy task body');
  });

  it('ignores whitespace-only into in resolveReportPlacement and requires non-empty candidate sessionId', () => {
    expect(resolveReportPlacement({
      into: '   ',
      topLevel: true,
      chatScope: true,
      chatId: 'oc_task',
      rootMessageId: 'oc_task',
      currentTurnId: 'om_turn',
    })).toEqual({
      target: { mode: 'plain', chatId: 'oc_task' },
      source: 'explicit-top-level',
    });

    expect(resolveReportPlacement({
      into: ' om_explicit ',
      chatScope: true,
      chatId: 'oc_task',
      rootMessageId: 'oc_task',
    })).toEqual({
      target: { mode: 'thread', rootMessageId: 'om_explicit' },
      source: 'explicit-into',
    });

    const current = {
      sessionId: 'thread-1',
      larkAppId: 'cli_worker',
      chatId: 'oc_task',
      rootMessageId: 'om_thread',
      scope: 'thread' as const,
      status: 'active',
      creatorOpenId: 'ou_user',
      createdAt: '2026-08-07T07:45:00Z',
    };
    const missingIdCandidate = {
      sessionId: '   ',
      larkAppId: 'cli_worker',
      chatId: 'oc_task',
      rootMessageId: 'om_dispatch',
      scope: 'chat' as const,
      status: 'active',
      creatorOpenId: 'ou_peer',
      createdAt: '2026-08-07T07:30:00Z',
    };
    expect(() => resolveReportRecipientForSession({
      session: current,
      sessions: [missingIdCandidate, current],
      knownPeerBotOpenIds: new Set(['ou_peer']),
      recipientRoot: 'om_dispatch',
    })).toThrow('--recipient-root');
  });

  it('sanitizes control characters, ANSI escapes, whitespace and length in dispatchDeliveryFailure', () => {
    expect(dispatchDeliveryFailure({ error: '   ', detail: '  \r\n  ' }, 502))
      .toBe('dispatch delivery failed: 502');

    const sanitized = dispatchDeliveryFailure(
      { error: 'bad\r\nFAKE LOG\x1b[31m!\x1b[0m\x00', detail: 'line1\n\x1b[2Jline2\x07\x7f' },
      500,
    );
    expect(sanitized).toBe('dispatch delivery failed: bad FAKE LOG! (line1 line2)');
    expect(sanitized).not.toMatch(/[\r\n\x00-\x1f\x7f\x80-\x9f]/);

    const c1 = dispatchDeliveryFailure({ error: 'bad\u0085FAKE\u009fLOG', detail: 'x\u0085y' }, 500);
    expect(c1).not.toMatch(/[\x80-\x9f]/);
    expect(c1).toContain('badFAKELOG');
    expect(c1).toContain('(xy)');

    const longCode = 'e'.repeat(200);
    const longDetail = 'd'.repeat(400);
    const truncated = dispatchDeliveryFailure({ error: longCode, detail: longDetail }, 500);
    expect(truncated).toBe(`dispatch delivery failed: ${'e'.repeat(120)} (${'d'.repeat(300)})`);
  });
});
