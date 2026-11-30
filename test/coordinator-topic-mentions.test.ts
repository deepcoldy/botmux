import { describe, expect, it, vi } from 'vitest';
import { droppedTopicMentionsNotice, resolveCoordinatorTopicMentions } from '../src/services/coordinator-topic-mentions.js';

const local = 'ou_local_bot';
const remote = 'ou_remote_bot';
const human = 'ou_human';

const base = (extra: Partial<Parameters<typeof resolveCoordinatorTopicMentions>[0]> = {}) => ({
  silent: true,
  knownBotOpenIds: [local],
  mentions: [{ open_id: local, name: 'local' }, { open_id: remote, name: 'remote' }, { open_id: human, name: 'person' }],
  text: `<at id=${remote}></at> 先暂停 <at id=${human}>person</at>`,
  listChatBotOpenIds: async () => [local, remote],
  ...extra,
});

describe('secretary topic mentions', () => {
  it('keeps a bot from another machine that is a bot member of the chat', async () => {
    const result = await resolveCoordinatorTopicMentions(base());
    expect(result.mentions.map(mention => mention.open_id)).toEqual([local, remote]);
    expect(result.text).toContain(`<at id=${remote}></at>`);
  });

  it('still drops a human and reports it instead of dropping silently', async () => {
    const result = await resolveCoordinatorTopicMentions(base());
    expect(result.dropped).toEqual([human]);
    expect(result.text).not.toContain(human);
    const notice = droppedTopicMentionsNotice(result.dropped, base().mentions);
    expect(notice).toContain('person');
    expect(droppedTopicMentionsNotice([], base().mentions)).toBeUndefined();
  });

  it('keeps only the explicitly allowed secretary owner, not other humans', async () => {
    const otherHuman = 'ou_other_human';
    const card = { elements: [{ tag: 'at', user_id: human, user_name: 'owner' }, { tag: 'at', user_id: otherHuman, user_name: 'other' }] };
    const result = await resolveCoordinatorTopicMentions(base({
      allowedHumanOpenIds: new Set([human]),
      mentions: [...base().mentions, { open_id: otherHuman, name: 'other' }],
      text: `<at id=${human}>owner</at> 请确认；<at id=${otherHuman}>other</at> 不需要提醒`,
      card,
    }));
    expect(result.mentions.map(mention => mention.open_id)).toEqual([local, remote, human]);
    expect(result.dropped).toEqual([otherHuman]);
    expect(result.text).toContain(`<at id=${human}>owner</at>`);
    expect(result.text).not.toContain(otherHuman);
    const elements = (result.card as typeof card).elements;
    expect(elements[0]).toEqual({ tag: 'at', user_id: human, user_name: 'owner' });
    expect(elements[1].tag).not.toBe('at');
  });

  it('falls back to the local rule and reports the drop when the roster is unavailable', async () => {
    const result = await resolveCoordinatorTopicMentions(base({ listChatBotOpenIds: async () => { throw new Error('offline'); } }));
    expect(result.mentions.map(mention => mention.open_id)).toEqual([local]);
    expect(result.dropped.sort()).toEqual([human, remote].sort());
  });

  it('does not look up the roster when nothing would be dropped, nor filter outside secretary topics', async () => {
    const roster = vi.fn(async () => [local]);
    const onlyLocal = await resolveCoordinatorTopicMentions(base({ mentions: [{ open_id: local, name: 'local' }], text: 'x', listChatBotOpenIds: roster }));
    expect(onlyLocal.dropped).toEqual([]);
    const open = await resolveCoordinatorTopicMentions(base({ silent: false, listChatBotOpenIds: roster }));
    expect(open.mentions).toHaveLength(3);
    expect(roster).not.toHaveBeenCalled();
  });

  it('keeps a remote bot mentioned inside a custom card', async () => {
    const card = { body: { elements: [{ tag: 'at', user_id: remote }, { tag: 'at', user_id: human, user_name: 'person' }] } };
    const result = await resolveCoordinatorTopicMentions(base({ card }));
    const elements = (result.card as typeof card).body.elements as Array<Record<string, unknown>>;
    expect(elements[0]).toEqual({ tag: 'at', user_id: remote });
    expect(elements[1].tag).not.toBe('at');
  });

  it('reports a human mentioned only in the text or only in a card', async () => {
    const textOnly = await resolveCoordinatorTopicMentions(base({ mentions: [], text: `hi <at id=${human}>person</at>` }));
    expect(textOnly.dropped).toEqual([human]);
    const cardOnly = await resolveCoordinatorTopicMentions(base({ mentions: [], text: 'x',
      card: { elements: [{ tag: 'at', user_id: human, user_name: 'person' }] } }));
    expect(cardOnly.dropped).toEqual([human]);
  });

  it('reports a mention it cannot identify instead of removing it silently', async () => {
    const result = await resolveCoordinatorTopicMentions(base({ mentions: [], text: 'hi <at email=a@b.com>Alice</at>',
      card: { elements: [{ tag: 'at', user_name: 'Bob' }] } }));
    expect(result.text).not.toContain('<at');
    expect(result.dropped).toEqual(expect.arrayContaining(['Alice', 'Bob']));
    expect(droppedTopicMentionsNotice(result.dropped, [])).toContain('Alice');
  });
});
