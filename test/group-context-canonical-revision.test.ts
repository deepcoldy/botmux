/**
 * Canonical shared-message identity across live events and history reads.
 *
 * Proven production defect: a live event resolved `@_user_1` to `@Alex …`
 * while the later history read of the SAME platform version dropped the
 * placeholder, so the store minted a second revision (seq 890 → 891) and the
 * next turn re-supplied the message as new. Only a representation difference
 * explained by structured mention evidence (same mention identities, same
 * platform version) collapses; any other change in body, whitespace, target,
 * attachments or version is a real revision.
 *
 * Run: bun x vitest run --project unit test/group-context-canonical-revision.test.ts
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  upsertGroupContextMessage, getGroupContextMessage, listGroupContextMessages, markGroupContextMessageDeleted,
  _resetGroupContextStoreForTest, type GroupContextMessageInput,
} from '../src/services/group-context-store.js';
import {
  groupContextRepresentationsMatch, groupContextMentionIdentities, sameGroupContextMentions, sameGroupContextPlatformVersion,
} from '../src/services/group-context-content.js';

const APP = 'cli_app';
const CHAT = 'oc_room';
// Wall-clock-relative base: these rows go through the retention prune path
// (default 30 days) on every write. A fixed absolute epoch silently crosses
// that cutoff one month later and every retained-row assertion starts failing
// with "undefined.revision" (the 2026-10-05 fixture died on 2026-11-04). The
// cases only care about relative offsets (+1s … +9s), never the epoch itself.
const CREATE = Date.now();
const ALEX = { key: '@_user_1', name: 'Alex', openId: 'ou_alex' };
let dataDir: string;

beforeEach(async () => {
  dataDir = mkdtempSync(join(tmpdir(), 'botmux-group-ctx-canonical-'));
  vi.stubEnv('SESSION_DATA_DIR', dataDir);
  _resetGroupContextStoreForTest();
});
afterEach(() => {
  _resetGroupContextStoreForTest();
  vi.unstubAllEnvs();
  rmSync(dataDir, { recursive: true, force: true });
});

function row(over: Partial<GroupContextMessageInput> = {}): GroupContextMessageInput {
  return {
    messageId: 'om_scope', chatId: CHAT, senderId: 'ou_user', senderType: 'user', msgType: 'text',
    text: '@Alex 感觉这个上下文自动补充的范围有点问题', mentions: [ALEX], rawText: '@_user_1 感觉这个上下文自动补充的范围有点问题',
    createTime: CREATE, updateTime: CREATE, resourceRefs: [], sourceAppId: APP,
    ...over,
  };
}

describe('structured mention equivalence', () => {
  const alice = { key: '@_user_1', name: 'Alice', openId: 'ou_alice' };
  const bobby = { key: '@_user_2', name: 'Bobby', openId: 'ou_bobby' };

  it('binds placeholders to identities in body order', () => {
    expect(groupContextMentionIdentities([alice, bobby], '@_user_1 pay @_user_2')).toEqual(['open:ou_alice', 'open:ou_bobby']);
    expect(groupContextMentionIdentities([{ ...alice, key: '@_user_2' }, { ...bobby, key: '@_user_1' }], '@_user_1 pay @_user_2')).toEqual(['open:ou_bobby', 'open:ou_alice']);
    // A repeated placeholder is a repeated binding; an unused entry is still asserted.
    expect(groupContextMentionIdentities([alice, bobby], '@_user_1 and @_user_1')).toEqual(['open:ou_alice', 'open:ou_alice', 'open:ou_bobby']);
    // Without a raw body only the identity set is known.
    expect(groupContextMentionIdentities([bobby, alice])).toEqual(['open:ou_alice', 'open:ou_bobby']);
    expect(sameGroupContextMentions([alice, bobby], [{ ...alice, key: '@_user_2' }, { ...bobby, key: '@_user_1' }], '@_user_1 pay @_user_2', '@_user_1 pay @_user_2')).toBe(false);
    expect(sameGroupContextMentions([alice], [{ key: '@_user_2', name: 'Alice', openId: 'ou_alice' }])).toBe(true);
  });

  it('matches on the raw body and compatible identities, never on name stripping', () => {
    const raw = '@_user_1 感觉有点问题';
    expect(groupContextRepresentationsMatch({ text: '@Alex 感觉有点问题', rawText: raw, mentions: [ALEX] }, { text: '感觉有点问题', rawText: raw })).toBe(true);
    expect(groupContextRepresentationsMatch({ text: '感觉有点问题', rawText: raw }, { text: '@Alex 感觉有点问题', rawText: raw, mentions: [ALEX] })).toBe(true);
    // Same identity, different display name: same body.
    expect(groupContextRepresentationsMatch({ text: '@Alice approve', rawText: '@_user_1 approve', mentions: [alice] }, { text: '@Alice Example approve', rawText: '@_user_1 approve', mentions: [{ ...alice, name: 'Alice Example' }] })).toBe(true);
    // Different or swapped targets never merge.
    expect(groupContextRepresentationsMatch({ text: '@Alice approve', rawText: '@_user_1 approve', mentions: [alice] }, { text: '@Bobby approve', rawText: '@_user_1 approve', mentions: [{ ...bobby, key: '@_user_1' }] })).toBe(false);
    expect(groupContextRepresentationsMatch({ text: '@Alice pay @Bobby', rawText: '@_user_1 pay @_user_2', mentions: [alice, bobby] }, { text: '@Bobby pay @Alice', rawText: '@_user_1 pay @_user_2', mentions: [{ ...bobby, key: '@_user_1' }, { ...alice, key: '@_user_2' }] })).toBe(false);
    // Literal prose is part of the body; an identical display text with a different raw body is a change.
    expect(groupContextRepresentationsMatch({ text: '@Alex approve', rawText: '@_user_1 approve', mentions: [ALEX] }, { text: '@Alex approve', rawText: '@Alex approve' })).toBe(false);
    // Legacy rows without a raw body match only byte-identical display text.
    expect(groupContextRepresentationsMatch({ text: '@Alex 感觉有点问题', mentions: [ALEX] }, { text: '感觉有点问题', rawText: raw })).toBe(false);
    expect(groupContextRepresentationsMatch({ text: '@Alex 感觉有点问题', mentions: [ALEX] }, { text: '@Alex 感觉有点问题', rawText: raw, mentions: [ALEX] })).toBe(true);
    expect(groupContextRepresentationsMatch({ text: 'install @scope/old' }, { text: 'install @scope/new' })).toBe(false);
    expect(groupContextRepresentationsMatch({ text: 'mail a@one.test' }, { text: 'mail a@two.test' })).toBe(false);
  });

  it('accepts a platform version only when proven equal or proven unedited', () => {
    expect(sameGroupContextPlatformVersion(CREATE, CREATE, CREATE)).toBe(true);
    expect(sameGroupContextPlatformVersion(CREATE, undefined, CREATE)).toBe(true);
    expect(sameGroupContextPlatformVersion(CREATE, CREATE, undefined)).toBe(true);
    expect(sameGroupContextPlatformVersion(CREATE, undefined, CREATE + 1)).toBe(false);
    expect(sameGroupContextPlatformVersion(CREATE, undefined, undefined)).toBe(false);
    expect(sameGroupContextPlatformVersion(CREATE, CREATE, CREATE + 5_000)).toBe(false);
  });
});

describe('store: live event vs history read of the same platform version', () => {
  it('does not mint a revision and keeps the mention-bearing body', () => {
    const live = upsertGroupContextMessage(APP, row());
    const history = upsertGroupContextMessage(APP, row({ text: '感觉这个上下文自动补充的范围有点问题', mentions: undefined, senderName: 'Participant' }));
    expect(history).toEqual({ seq: live.seq, revision: 0, inserted: false });
    const stored = getGroupContextMessage(APP, CHAT, 'om_scope')!;
    expect(stored.text).toBe('@Alex 感觉这个上下文自动补充的范围有点问题');
    expect(stored.mentions).toEqual([ALEX]);
    expect(stored.senderName).toBe('Participant');
    expect(listGroupContextMessages(APP, CHAT, { afterSeq: 0, throughSeq: 10, limit: 10 }).messages).toHaveLength(1);
  });

  it('upgrades a history-first body to the live representation in place', () => {
    const history = upsertGroupContextMessage(APP, row({ text: '感觉这个上下文自动补充的范围有点问题', mentions: undefined }));
    const live = upsertGroupContextMessage(APP, row());
    expect(live).toEqual({ seq: history.seq, revision: 0, inserted: false });
    const stored = getGroupContextMessage(APP, CHAT, 'om_scope')!;
    expect(stored.text).toBe('@Alex 感觉这个上下文自动补充的范围有点问题');
    expect(stored.mentions).toEqual([ALEX]);
    // The same live event again is an ordinary duplicate.
    expect(upsertGroupContextMessage(APP, row()).inserted).toBe(false);
  });

  it('records every real change as a revision', () => {
    const first = upsertGroupContextMessage(APP, row());
    // Genuine edit (new platform version, changed body).
    expect(upsertGroupContextMessage(APP, row({ text: '@Alex 感觉这个上下文自动补充的范围有点问题！', rawText: '@_user_1 感觉这个上下文自动补充的范围有点问题！', updateTime: CREATE + 5_000 })).inserted).toBe(true);
    // Attachment change.
    expect(upsertGroupContextMessage(APP, row({ updateTime: CREATE + 5_000, resourceRefs: [{ type: 'image', key: 'img_1' }] })).inserted).toBe(true);
    // A different message with the stripped body is its own record.
    expect(upsertGroupContextMessage(APP, row({ messageId: 'om_other', text: '感觉这个上下文自动补充的范围有点问题', mentions: undefined })).inserted).toBe(true);
    expect(getGroupContextMessage(APP, CHAT, 'om_scope')!.seq).toBeGreaterThan(first.seq);
    expect(markGroupContextMessageDeleted(APP, CHAT, 'om_scope', { deletedAt: CREATE + 9_000, sourceAppId: APP }).inserted).toBe(true);
    expect(getGroupContextMessage(APP, CHAT, 'om_scope')!.deleted).toBe(true);
  });

  it('never collapses plain-text differences, changed targets or unknown versions', () => {
    const cases: Array<[string, Partial<GroupContextMessageInput>, Partial<GroupContextMessageInput>]> = [
      ['literal', { text: 'install @scope/old', rawText: 'install @scope/old', mentions: undefined }, { text: 'install @scope/new', rawText: 'install @scope/new', mentions: undefined }],
      ['target', { text: '@Alice approve', rawText: '@_user_1 approve', mentions: [{ key: '@_user_1', name: 'Alice', openId: 'ou_alice' }] }, { text: '@Bobby approve', rawText: '@_user_1 approve', mentions: [{ key: '@_user_1', name: 'Bobby', openId: 'ou_bobby' }] }],
      ['swap', { text: '@Alice pay @Bobby', rawText: '@_user_1 pay @_user_2', mentions: [{ key: '@_user_1', name: 'Alice', openId: 'ou_alice' }, { key: '@_user_2', name: 'Bobby', openId: 'ou_bobby' }] }, { text: '@Bobby pay @Alice', rawText: '@_user_1 pay @_user_2', mentions: [{ key: '@_user_1', name: 'Bobby', openId: 'ou_bobby' }, { key: '@_user_2', name: 'Alice', openId: 'ou_alice' }] }],
      ['target_without_evidence', { text: '@Alice approve', rawText: '@Alice approve', mentions: undefined }, { text: '@Bobby approve', rawText: '@Bobby approve', mentions: undefined }],
      ['code', { text: '```py\n@cached\ndef f(): pass\n```', rawText: undefined, mentions: undefined }, { text: '```py\n@logged\ndef f(): pass\n```', rawText: undefined, mentions: undefined }],
      ['indent', { text: 'if a:\n    if b:\n        go()', rawText: undefined, mentions: undefined }, { text: 'if a:\n    if b:\n    go()', rawText: undefined, mentions: undefined }],
      ['missing_version', { text: '@Alice approve', rawText: '@_user_1 approve', mentions: [{ key: '@_user_1', name: 'Alice', openId: 'ou_alice' }], updateTime: undefined }, { text: 'approve', rawText: '@_user_1 approve', mentions: undefined, updateTime: undefined }],
      ['true_new_version', { text: '@Alice approve', rawText: '@_user_1 approve', mentions: [{ key: '@_user_1', name: 'Alice', openId: 'ou_alice' }] }, { text: 'approve', rawText: '@_user_1 approve', mentions: undefined, updateTime: CREATE + 1 }],
    ];
    for (const [id, left, right] of cases) {
      upsertGroupContextMessage(APP, row({ messageId: `om_${id}`, rawText: undefined, ...left }));
      expect(upsertGroupContextMessage(APP, row({ messageId: `om_${id}`, rawText: undefined, ...right })).inserted, id).toBe(true);
    }
  });
});
