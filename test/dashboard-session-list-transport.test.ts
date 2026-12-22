import { describe, expect, it } from 'vitest';
import {
  acceptsPackedSessionPage,
  packSessionRows,
  projectSessionRowsForList,
  SESSIONS_PACKED_ACCEPT,
  unpackSessionPageResponse,
} from '../src/dashboard/session-list-transport.js';
import { projectSessionsForAudience, type SessionBoardAudience } from '../src/dashboard/public-redact.js';

const giantFields = {
  replyTargets: [{ id: 'reply-target' }],
  turnReplyContexts: [{ text: 'routing-context' }],
  codexAppDispatchLedger: [{ content: 'dispatch-content' }],
  previewUserText: 'short-user-preview',
  previewUserFullText: 'full-user-preview',
  previewBotText: 'short-bot-preview',
  previewBotFullText: 'full-bot-preview',
};

describe('session list transport', () => {
  it('drops heavy fields and full transcripts but keeps compact card snippets', () => {
    const source = [{ sessionId: 's1', title: 'kept', ...giantFields }];
    for (const view of ['board', 'closed']) {
      const projected = projectSessionRowsForList(source, view);
      // Compact one-line snippets stay so cards render their summary at first
      // paint; only full transcripts and heavy structures are omitted.
      expect(projected[0]).toEqual({
        sessionId: 's1', title: 'kept',
        previewUserText: 'short-user-preview', previewBotText: 'short-bot-preview',
        previewUserAvailable: true, previewBotAvailable: true,
      });
      expect(JSON.stringify(projected)).not.toContain('full-user-preview');
      expect(JSON.stringify(projected)).not.toContain('full-bot-preview');
      expect(JSON.stringify(projected)).not.toContain('routing-context');
    }
    expect(projectSessionRowsForList(source, 'single')).toBe(source);
    expect(projectSessionRowsForList(source, null)).toBe(source);
    expect(source[0]).toMatchObject(giantFields);
  });

  it('does not invent availability markers for empty previews', () => {
    const projected = projectSessionRowsForList([{ sessionId: 's1' }], 'board');
    expect(projected[0]).toEqual({ sessionId: 's1' });
  });

  it('caps uncapped provider short previews (WeCom) at the list boundary while single keeps full text', () => {
    // WeCom's mapper historically put the raw transcript in BOTH short and full.
    // Reproduce the provider->projection->packed shape from the review probe.
    const longUser = '用'.repeat(4_000);
    const longBot = 'B'.repeat(4_000);
    const wecomRow = {
      sessionId: 'w1', provider: 'wecom', status: 'idle',
      previewUserText: longUser, previewUserFullText: longUser,
      previewBotText: longBot, previewBotFullText: longBot,
    };
    const projected = projectSessionRowsForList([wecomRow], 'board')[0] as Record<string, unknown>;
    expect([...String(projected.previewUserText)].length).toBe(120);
    expect([...String(projected.previewBotText)].length).toBe(220);
    expect(String(projected.previewUserText).endsWith('…')).toBe(true);
    expect(projected).not.toHaveProperty('previewUserFullText');
    expect(projected).not.toHaveProperty('previewBotFullText');
    expect(projected.previewUserAvailable).toBe(true);

    // view=single / detail must retain the uncapped full text.
    const single = projectSessionRowsForList([wecomRow], 'single')[0];
    expect(single.previewUserText).toBe(longUser);
    expect(single.previewUserFullText).toBe(longUser);

    // A fleet of long WeCom rows stays bounded after packing.
    const fleet = Array.from({ length: 100 }, (_, i) => ({
      ...wecomRow, sessionId: `w${i}`,
      previewUserText: `${longUser}${i}`, previewBotText: `${longBot}${i}`,
    }));
    const packed = packSessionRows(projectSessionRowsForList(fleet, 'board') as Array<Record<string, unknown>>);
    const packedBytes = Buffer.byteLength(JSON.stringify(packed));
    const rawBytes = Buffer.byteLength(JSON.stringify(fleet));
    expect(packedBytes).toBeLessThan(rawBytes * 0.08);
  });

  it('round-trips nested values, nulls, negative numbers, absent fields and marker-shaped objects', () => {
    const rows = [{
      sessionId: 's1', title: '重复', nullable: null, negative: -42, zero: 0, enabled: false,
      workspace: { rootPath: '重复', branch: 'main', state: 'resolved' },
      markers: { n: -1, a: ['x', null], o: { null: 0 }, null: 0 },
      list: ['重复', -7, null, { value: 'nested' }], sparse: Array(1),
      optional: undefined,
    }, {
      sessionId: 's2', title: '重复', nullable: 'now-present', enabled: true,
    }];
    const packed = packSessionRows(rows);
    const wire = JSON.parse(JSON.stringify({ sessions: packed.sessions,
      sessionFields: packed.sessionFields, sessionStrings: packed.sessionStrings, closedTotal: 2 }));
    const decoded = unpackSessionPageResponse<typeof wire & { sessions: Array<Record<string, unknown>> }>(wire);
    expect(decoded.sessions).toEqual(JSON.parse(JSON.stringify(rows)));
    expect('optional' in decoded.sessions[0]!).toBe(false);
    expect(decoded.sessions[0]!.nullable).toBeNull();
    expect(decoded.sessions[1]!.title).toBe(decoded.sessions[0]!.title);
    expect(decoded.sessionFields).toBeUndefined();
    expect(decoded.sessionStrings).toBeUndefined();
  });

  it('passes through plain responses and rejects malformed packed references', () => {
    const plain = { sessions: [{ sessionId: 's1' }] };
    expect(unpackSessionPageResponse(plain)).toBe(plain);
    const packed = packSessionRows([{ sessionId: 's1' }]);
    expect(() => unpackSessionPageResponse({
      sessions: [[-999]], sessionFields: ['sessionId'], sessionStrings: [],
    })).toThrow('invalid_packed_session_page');
    expect(() => unpackSessionPageResponse({
      sessions: [[]], sessionFields: packed.sessionFields, sessionStrings: packed.sessionStrings,
    })).toThrow('invalid_packed_session_page');
  });

  it('negotiates the packed representation explicitly', () => {
    expect(acceptsPackedSessionPage(SESSIONS_PACKED_ACCEPT)).toBe(true);
    expect(acceptsPackedSessionPage(`application/json, ${SESSIONS_PACKED_ACCEPT.toUpperCase()}`)).toBe(true);
    expect(acceptsPackedSessionPage('application/json')).toBe(false);
    expect(acceptsPackedSessionPage(undefined)).toBe(false);
  });

  it.each(['management', 'workbench', 'anonymous'] satisfies SessionBoardAudience[])(
    'preserves the %s redaction boundary in both plain and packed lists', audience => {
      const rows = [{ sessionId: 's1', title: 'public title', workspace: { rootPath: '/private/workspace' },
        riffAccessUrl: 'https://private-credential.invalid', previewCliTitle: 'private preview',
        lastCallerOpenId: 'ou_private', ...giantFields }];
      const plain = projectSessionRowsForList(projectSessionsForAudience(rows, audience), 'board');
      const packed = packSessionRows(plain);
      const decoded = unpackSessionPageResponse<{ sessions: Array<Record<string, unknown>> }>(packed);
      expect(decoded.sessions).toEqual(plain);
      const wire = JSON.stringify(packed);
      if (audience !== 'management') expect(wire).not.toContain('private-credential');
      if (audience === 'anonymous') {
        expect(wire).not.toContain('/private/workspace');
        expect(wire).not.toContain('private preview');
        expect(wire).not.toContain('ou_private');
      }
    },
  );

  it('keeps a simulated large board under one fifth of its original JSON bytes after decoding', () => {
    const rows = Array.from({ length: 1_500 }, (_, index) => ({
      sessionId: `session-${index}`,
      rootMessageId: `root-${index}`,
      chatId: `chat-${index % 120}`,
      title: `Session ${index}`,
      status: index % 7 === 0 ? 'idle' : 'dormant',
      workingDir: `/workspace/repository-${index % 80}`,
      workspace: {
        sourceId: `source-${index % 3}`, kind: 'git', rootPath: `/workspace/repository-${index % 80}`,
        displayName: `repository-${index % 80}`, branch: 'main', state: 'resolved',
      },
      botAvatarUrl: `https://example.invalid/avatar-${index % 4}.png`,
      feishuChatLink: `https://example.invalid/chat-${index % 120}`,
      previewUserAt: 1_700_000_000_000 + index,
      previewUserText: `user ${index} ${'short preview '.repeat(8)}`,
      previewUserFullText: `user ${index} ${'full preview '.repeat(260)}`,
      previewBotText: `bot ${index} ${'answer '.repeat(15)}`,
      previewBotFullText: `bot ${index} ${'full answer '.repeat(220)}`,
      replyTargets: Array.from({ length: 8 }, (__, target) => ({ id: `target-${index}-${target}`, text: 'routing '.repeat(30) })),
      turnReplyContexts: [{ content: `context-${index}-${'x'.repeat(500)}` }],
      lastTurn: { turnId: `turn-${index}`, outcome: 'delivered', at: 1_700_000_000_000 + index, summary: 'done' },
    }));
    const before = Buffer.byteLength(JSON.stringify({ sessions: rows }));
    const projected = projectSessionRowsForList(rows, 'board');
    const packed = packSessionRows(projected);
    const after = Buffer.byteLength(JSON.stringify({
      sessions: packed.sessions, sessionFields: packed.sessionFields, sessionStrings: packed.sessionStrings,
    }));
    expect(after / before).toBeLessThan(0.2);
    const decoded = unpackSessionPageResponse<{ sessions: Array<Record<string, unknown>> }>({
      sessions: packed.sessions, sessionFields: packed.sessionFields, sessionStrings: packed.sessionStrings,
    });
    expect(decoded.sessions).toEqual(projected);
    expect(decoded.sessions[0]).not.toHaveProperty('replyTargets');
    expect(decoded.sessions[0]).not.toHaveProperty('previewUserFullText');
    expect(decoded.sessions[0]).toMatchObject({ sessionId: 'session-0', workingDir: '/workspace/repository-0' });
  });
});
