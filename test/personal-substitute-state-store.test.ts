import { mkdtempSync, rmSync, writeFileSync, mkdirSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  isPersonalSubstituteChatPaused,
  notePersonalSubstituteOwnerSpoke,
  notePersonalSubstituteOwnerSpokeAliases,
  personalSubstituteOwnerSpokeAt,
  setPersonalSubstituteChatPaused,
  notePersonalSubstituteOwnerMessage,
  notePersonalSubstituteOwnerMessageAliases,
  isPersonalSubstituteOwnerMessage,
  notePersonalSubstituteOwnerOutbound,
  commitPersonalSubstituteOwnerOutbound,
  isPersonalSubstituteOwnerOutboundEcho,
  getPersonalSubstituteOwnerPresenceObservation,
  recordPersonalSubstituteOwnerPresenceObservation,
} from '../src/services/personal-substitute-state-store.js';
import { spawnSyncTsEvalWithRepoImports } from './helpers/ts-runner.js';
import { OutputDeliveryJournal } from '../src/services/output-delivery-journal.js';
import { outputSnapshot } from '../src/services/universal-output-handoff.js';
import { personalReplyPayloads } from '../src/core/personal-substitute-card.js';
import { extractCardContent } from '../src/im/lark/message-parser.js';
import { buildOwnerMarkdownPostPayload } from '../src/core/owner-send-markdown-post.js';

const NOW = Date.parse('2026-12-20T08:00:00.000Z');
const OUTBOUND_SENDER = { sender_type: 'user', sender_id: { open_id: 'ou_owner' } };
function outboundEvent(content: string, createTime: string | null = String(NOW), chatId = 'oc_1', mentions?: any[]) {
  return {
    message_type: 'post', chat_id: chatId, content,
    ...(createTime === null ? {} : { create_time: createTime }),
    ...(mentions ? { mentions } : {}),
  };
}
function outboundPost(text: string, title = '') {
  return JSON.stringify({ zh_cn: { title, content: [[{ tag: 'text', text }]] } });
}

function noteCommittedPersonal(...args: Parameters<typeof notePersonalSubstituteOwnerOutbound>): void {
  const handle = notePersonalSubstituteOwnerOutbound(...args);
  expect(commitPersonalSubstituteOwnerOutbound(handle)).toBe(true);
}

describe('personal substitute per-chat state store', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'botmux-personal-substitute-state-'));
    vi.stubEnv('SESSION_DATA_DIR', dir);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true, force: true });
  });

  it('prunes owner presence observations in inactive chats during later writes', () => {
    const oldAt = NOW - 9 * 24 * 60 * 60_000;
    recordPersonalSubstituteOwnerPresenceObservation(
      'cli_a', ['oc_old'], 'om_old', oldAt, undefined, NOW,
    );
    recordPersonalSubstituteOwnerPresenceObservation(
      'cli_a', ['oc_new'], 'om_new', NOW, undefined, NOW,
    );
    expect(getPersonalSubstituteOwnerPresenceObservation('cli_a', ['oc_old'], 'om_old')).toBeUndefined();
    expect(getPersonalSubstituteOwnerPresenceObservation('cli_a', ['oc_new'], 'om_new'))
      .toEqual({ at: NOW });
  });

  it('persists manual pause independently per Bot/chat until explicit resume', () => {
    setPersonalSubstituteChatPaused('cli_a', 'oc_1', true);
    expect(isPersonalSubstituteChatPaused('cli_a', 'oc_1')).toBe(true);
    expect(isPersonalSubstituteChatPaused('cli_a', 'oc_2')).toBe(false);
    expect(isPersonalSubstituteChatPaused('cli_b', 'oc_1')).toBe(false);
    setPersonalSubstituteChatPaused('cli_a', 'oc_1', false);
    expect(isPersonalSubstituteChatPaused('cli_a', 'oc_1')).toBe(false);
  });

  it('matches card structure or complete projections across a restart, scoped to owner, aliases and time', () => {
    const card = (answer: string) => personalReplyPayloads('card', answer, 'AI').next().value!.content;
    const answer = '# 合成结论\n\n|项目|结果|\n|---|---|\n|回执|成功|\n\n## Evidence\n合成证据';
    const content = card(answer);
    const event = { ...outboundEvent(content, String(NOW), 'oc_open'), message_type: 'interactive' };
    const matches = (value: string) =>
      isPersonalSubstituteOwnerOutboundEcho('cli_a', { ...event, content: value }, OUTBOUND_SENDER);
    noteCommittedPersonal('cli_a', 'legacy', 'post', outboundPost('legacy'), ['oc_1'], { openId: 'ou_owner' }, NOW);
    noteCommittedPersonal('cli_a', 'card', 'interactive', content,
      ['oc_1', 'oc_open'], { openId: 'ou_owner' }, NOW);
    const persisted = readFileSync(join(dir, 'personal-substitute-state.json'), 'utf8');
    expect(persisted).not.toContain('合成');
    expect(matches(content)).toBe(true);
    expect(matches(JSON.stringify({ user_dsl: content }))).toBe(true);
    expect(matches(JSON.stringify({ __botmux_card_text__: extractCardContent(content) }))).toBe(true);
    expect(matches(content.replace('结果', '状态'))).toBe(false);
    expect(matches(content.replace('成功', '失败'))).toBe(false);
    const altered = JSON.parse(content);
    altered.body.elements.find(row => row.tag === 'table').columns[0].actions = [{ tag: 'button' }];
    expect(matches(JSON.stringify(altered))).toBe(false);
    expect(matches(JSON.stringify({ elements: ['合成结论', '项目', '结果', '回执', '成功', 'Evidence', '合成证据', 'AI']
      .map(text => [{ tag: 'text', text }]) }))).toBe(true);
    expect(matches(card(answer + ' 手动补充'))).toBe(false);
    expect(matches(card('合成结论\nEvidence\n合成证据'))).toBe(false);
    for (const raw of ['{}', '', 'broken', '{"title":"合成结论"}', '{"__botmux_card_text__":"AI"}']) {
      expect(matches(raw)).toBe(false);
    }
    expect(isPersonalSubstituteOwnerOutboundEcho('cli_b', event, OUTBOUND_SENDER)).toBe(false);
    expect(isPersonalSubstituteOwnerOutboundEcho('cli_a', event, {
      sender_type: 'user', sender_id: { open_id: 'ou_other' },
    })).toBe(false);
    for (const patch of [{ chat_id: 'oc_other' }, { create_time: undefined },
      { create_time: String(NOW - 60_000) }, { create_time: String(NOW + 16 * 60_000) }]) {
      expect(isPersonalSubstituteOwnerOutboundEcho('cli_a', { ...event, ...patch }, OUTBOUND_SENDER)).toBe(false);
    }
    const child = spawnSyncTsEvalWithRepoImports(`
      import { isPersonalSubstituteOwnerOutboundEcho as matches } from './src/services/personal-substitute-state-store.js';
      const sender = ${JSON.stringify(OUTBOUND_SENDER)};
      console.log(JSON.stringify([
        matches('cli_a', ${JSON.stringify({ ...event, message_type: 'nonsupport' })}, sender),
        matches('cli_a', ${JSON.stringify(outboundEvent(outboundPost('legacy')))}, sender),
      ]));
    `, { cwd: process.cwd(), env: { ...process.env, SESSION_DATA_DIR: dir }, encoding: 'utf8' });
    expect(child.status).toBe(0);
    expect(JSON.parse(child.stdout.trim())).toEqual([true, true]);
    notePersonalSubstituteOwnerMessageAliases('cli_a', ['oc_1', 'oc_open'], ['90001', 'om_open'], NOW, 'card');
    expect(matches(content)).toBe(false);
    expect(isPersonalSubstituteOwnerMessage('cli_a', 'oc_open', '90001')).toBe(true);
    expect(isPersonalSubstituteOwnerMessage('cli_a', 'oc_1', 'om_open')).toBe(true);
  });

  it('uses event time, never lets an old replay create a fresh presence window', () => {
    notePersonalSubstituteOwnerSpoke('cli_a', 'oc_1', NOW - 2 * 60 * 60_000, NOW);
    expect(personalSubstituteOwnerSpokeAt('cli_a', 'oc_1')).toBe(NOW - 2 * 60 * 60_000);
    notePersonalSubstituteOwnerSpoke('cli_a', 'oc_1', NOW + 60_000, NOW);
    expect(personalSubstituteOwnerSpokeAt('cli_a', 'oc_1')).toBe(NOW);
  });

  it('updates every owner-presence alias in one mutation', () => {
    notePersonalSubstituteOwnerSpokeAliases('cli_a', ['oc_1', '70001', 'oc_1'], NOW, NOW);
    expect(personalSubstituteOwnerSpokeAt('cli_a', 'oc_1')).toBe(NOW);
    expect(personalSubstituteOwnerSpokeAt('cli_a', '70001')).toBe(NOW);
  });

  it('does not expose the first alias when a later alias encounters a write fault', () => {
    const path = join(dir, 'personal-substitute-state.json');
    notePersonalSubstituteOwnerSpoke('cli_seed', 'oc_seed', NOW, NOW);
    // Controlled interleaving without module mocks: an atomic implementation
    // consumes this iterable before its only write. A per-alias loop performs
    // the first write before iteration resumes and therefore leaves half state.
    const faultAliases = {
      filter(predicate: (value: string) => boolean) {
        return [...faultAliases].filter(predicate);
      },
      *[Symbol.iterator]() {
        yield 'oc_first';
        rmSync(path, { force: true });
        mkdirSync(path);
        yield '70002';
      },
    } as unknown as readonly string[];
    expect(() => notePersonalSubstituteOwnerSpokeAliases('cli_fault', faultAliases, NOW, NOW)).toThrow();
    rmSync(path, { recursive: true });
    expect(personalSubstituteOwnerSpokeAt('cli_fault', 'oc_first')).toBeUndefined();
    expect(personalSubstituteOwnerSpokeAt('cli_fault', '70002')).toBeUndefined();
  });

  it('persists provider message IDs as signature-independent echo evidence', () => {
    notePersonalSubstituteOwnerMessage('cli_a', 'oc_1', 'om_owner_answer', NOW);
    expect(isPersonalSubstituteOwnerMessage('cli_a', 'oc_1', 'om_owner_answer')).toBe(true);
    expect(isPersonalSubstituteOwnerMessage('cli_a', 'oc_other', 'om_owner_answer')).toBe(false);
    expect(isPersonalSubstituteOwnerMessage('cli_b', 'oc_1', 'om_owner_answer')).toBe(false);
  });

  it('merges provider/open chat aliases for the same message without losing either echo key', () => {
    notePersonalSubstituteOwnerMessage('cli_a', 'oc_1', '80001', NOW);
    notePersonalSubstituteOwnerMessage('cli_a', '70001', '80001', NOW);
    expect(isPersonalSubstituteOwnerMessage('cli_a', 'oc_1', '80001')).toBe(true);
    expect(isPersonalSubstituteOwnerMessage('cli_a', '70001', '80001')).toBe(true);
    expect(isPersonalSubstituteOwnerMessage('cli_a', 'oc_other', '80001')).toBe(false);
    const persisted = JSON.parse(readFileSync(join(dir, 'personal-substitute-state.json'), 'utf-8'));
    expect(persisted.ownerMessages.cli_a['80001'].chatIds).toEqual(['70001', 'oc_1']);
  });

  it('isolates pre-POST evidence by Bot even when request IDs collide', () => {
    const a = outboundPost('answer A');
    const b = outboundPost('answer B');
    noteCommittedPersonal('cli_a', 'shared-request', 'post', a, ['oc_1'], { openId: 'ou_owner' }, NOW);
    noteCommittedPersonal('cli_b', 'shared-request', 'post', b, ['oc_1'], { openId: 'ou_owner' }, NOW);
    expect(isPersonalSubstituteOwnerOutboundEcho('cli_a', outboundEvent(a), OUTBOUND_SENDER)).toBe(true);
    expect(isPersonalSubstituteOwnerOutboundEcho('cli_a', outboundEvent(b), OUTBOUND_SENDER)).toBe(false);
    expect(isPersonalSubstituteOwnerOutboundEcho('cli_b', outboundEvent(a), OUTBOUND_SENDER)).toBe(false);
    expect(isPersonalSubstituteOwnerOutboundEcho('cli_b', outboundEvent(b), OUTBOUND_SENDER)).toBe(true);
  });

  it('matches the inbound semantic post projection with title and a bounded event-time window', () => {
    const outgoing = JSON.stringify({ zh_cn: { title: 'title', content: [[
      { user_id: 'ou_bot', tag: 'at' }, { text: 'answer', tag: 'text' },
    ]] } });
    const inbound = JSON.stringify({ content: [[
      { style: [], user_name: 'Demo', tag: 'at', user_id: 'ou_bot' },
      { text: 'answer', style: [], tag: 'text' },
    ]], title: 'title' });
    noteCommittedPersonal('cli_a', 'canonical', 'post', outgoing, ['oc_1'], { openId: 'ou_owner' }, NOW);
    expect(isPersonalSubstituteOwnerOutboundEcho('cli_a', outboundEvent(inbound), OUTBOUND_SENDER)).toBe(true);
    expect(isPersonalSubstituteOwnerOutboundEcho('cli_a', outboundEvent(inbound, null), OUTBOUND_SENDER)).toBe(false);
    expect(isPersonalSubstituteOwnerOutboundEcho('cli_a', outboundEvent(inbound, String(NOW - 1_000)), OUTBOUND_SENDER)).toBe(true);
    expect(isPersonalSubstituteOwnerOutboundEcho('cli_a', outboundEvent(inbound, String(NOW - 60_000)), OUTBOUND_SENDER)).toBe(false);
    expect(isPersonalSubstituteOwnerOutboundEcho('cli_a', outboundEvent(inbound, String(NOW + 15 * 60_000 + 1)), OUTBOUND_SENDER)).toBe(false);
    expect(isPersonalSubstituteOwnerOutboundEcho('cli_a', outboundEvent(inbound, String(NOW + 365 * 24 * 60 * 60_000)), OUTBOUND_SENDER)).toBe(false);
    expect(isPersonalSubstituteOwnerOutboundEcho('cli_a', outboundEvent(JSON.stringify({
      title: 'different', content: JSON.parse(inbound).content,
    })), OUTBOUND_SENDER)).toBe(false);
    const routedTopLevel = { ...JSON.parse(outgoing), content: [[{ tag: 'text', text: 'different routable body' }]], title: 'title' };
    expect(isPersonalSubstituteOwnerOutboundEcho('cli_a', outboundEvent(JSON.stringify(routedTopLevel)), OUTBOUND_SENDER)).toBe(false);
  });

  it('matches signed GET projections by visible text and stable mention identity', () => {
    const outgoing = JSON.stringify({ zh_cn: { content: [
      [
        { tag: 'text', text: 'before ', un_escape: true },
        { tag: 'at', user_id: 'on_target' },
        { tag: 'text', text: ' after', un_escape: true },
      ],
      [{ tag: 'md', text: '> signed\n> 第二行' }],
    ] } });
    const projected = {
      zh_cn: {
        content: [
          [
            { tag: 'text', text: 'before ', style: [] },
            { tag: 'at', user_id: '@_user_1', user_name: 'Target', style: [] },
            { tag: 'text', text: ' after', style: [] },
          ],
          [{ tag: 'text', text: 'signed\n第二行' }],
        ],
        content_v2: [[{ tag: 'md', text: '<at user_id="on_target">Target</at> before after\n\n> signed\n> 第二行' }]],
      },
    };
    const mentions = [{ key: '@_user_1', id: { open_id: 'ou_target', union_id: 'on_target', user_id: 'target-user' } }];
    noteCommittedPersonal('cli_a', 'get-projection', 'post', outgoing, ['oc_1'], { openId: 'ou_owner' }, NOW);
    // The original WS body and the GET compatibility projection are both valid.
    expect(isPersonalSubstituteOwnerOutboundEcho('cli_a', outboundEvent(outgoing), OUTBOUND_SENDER)).toBe(true);
    expect(isPersonalSubstituteOwnerOutboundEcho('cli_a', outboundEvent(JSON.stringify(projected), String(NOW), 'oc_1', mentions), OUTBOUND_SENDER)).toBe(true);
    const quotedProjection = structuredClone(projected);
    quotedProjection.zh_cn.content[1][0].text = '> signed\n> 第二行';
    expect(isPersonalSubstituteOwnerOutboundEcho('cli_a', outboundEvent(JSON.stringify(quotedProjection), String(NOW), 'oc_1', mentions), OUTBOUND_SENDER)).toBe(true);

    const differentIdentity = [{ key: '@_user_1', id: { open_id: 'ou_other', union_id: 'on_other', user_id: 'other-user' } }];
    expect(isPersonalSubstituteOwnerOutboundEcho('cli_a', outboundEvent(JSON.stringify(projected), String(NOW), 'oc_1', differentIdentity), OUTBOUND_SENDER)).toBe(false);
    expect(isPersonalSubstituteOwnerOutboundEcho('cli_a', outboundEvent(JSON.stringify(projected)), OUTBOUND_SENDER)).toBe(false);
    const differentBody = structuredClone(projected);
    differentBody.zh_cn.content[0][0].text = 'changed ';
    expect(isPersonalSubstituteOwnerOutboundEcho('cli_a', outboundEvent(JSON.stringify(differentBody), String(NOW), 'oc_1', mentions), OUTBOUND_SENDER)).toBe(false);
    const quotedBody = structuredClone(projected);
    quotedBody.zh_cn.content[0][0].text = '> before ';
    expect(isPersonalSubstituteOwnerOutboundEcho('cli_a', outboundEvent(JSON.stringify(quotedBody), String(NOW), 'oc_1', mentions), OUTBOUND_SENDER)).toBe(false);
    const differentSignature = structuredClone(projected);
    differentSignature.zh_cn.content[1][0].text = 'changed signature';
    expect(isPersonalSubstituteOwnerOutboundEcho('cli_a', outboundEvent(JSON.stringify(differentSignature), String(NOW), 'oc_1', mentions), OUTBOUND_SENDER)).toBe(false);
    expect(isPersonalSubstituteOwnerOutboundEcho('cli_a', outboundEvent(JSON.stringify(projected), String(NOW + 15 * 60_000 + 1), 'oc_1', mentions), OUTBOUND_SENDER)).toBe(false);
  });

  it('matches Markdown owner posts against styled GET compatibility nodes without relaxing identity or content', () => {
    const outgoing = buildOwnerMarkdownPostPayload({
      body: '# 标题\n\n**正文** [文档](https://example.org/doc) `x`', signature: 'signed',
    }, [{ id: 'on_target' }]).content;
    const projected: any = {
      zh_cn: {
        content: [
          [
            { tag: 'at', user_id: '@_user_1', user_name: 'Target', style: [] },
            { tag: 'text', text: ' ', style: [] },
            { tag: 'text', text: '标题', style: ['bold'] },
          ],
          [
            { tag: 'text', text: '正文', style: ['bold'] },
            { tag: 'text', text: ' ', style: [] },
            { tag: 'a', text: '文档', href: 'https://example.org/doc' },
            { tag: 'text', text: ' `x`', style: [] },
          ],
          [{ tag: 'text', text: 'signed', style: [] }],
        ],
        content_v2: [[{ tag: 'md', text: '<at user_id="on_target">Target</at> **标题**\n\n**正文** [文档](https://example.org/doc) `x`\n\n> signed' }]],
      },
    };
    const mentions = [{ key: '@_user_1', id: { open_id: 'ou_target', union_id: 'on_target' } }];
    noteCommittedPersonal('cli_a', 'markdown-get', 'post', outgoing, ['oc_1'], { openId: 'ou_owner' }, NOW);
    expect(isPersonalSubstituteOwnerOutboundEcho('cli_a',
      outboundEvent(JSON.stringify(projected), String(NOW), 'oc_1', mentions), OUTBOUND_SENDER)).toBe(true);
    expect(isPersonalSubstituteOwnerOutboundEcho('cli_a',
      outboundEvent(JSON.stringify(projected), String(NOW), 'oc_1'), OUTBOUND_SENDER)).toBe(false);
    const unstyled = structuredClone(projected);
    unstyled.zh_cn.content[0][2].style = [];
    expect(isPersonalSubstituteOwnerOutboundEcho('cli_a',
      outboundEvent(JSON.stringify(unstyled), String(NOW), 'oc_1', mentions), OUTBOUND_SENDER)).toBe(false);
    const wrongLink = structuredClone(projected);
    wrongLink.zh_cn.content[1][2].href = 'https://example.org/other';
    expect(isPersonalSubstituteOwnerOutboundEcho('cli_a',
      outboundEvent(JSON.stringify(wrongLink), String(NOW), 'oc_1', mentions), OUTBOUND_SENDER)).toBe(false);
  });

  it('matches safely neutralized literal at text to its decoded provider projection', () => {
    const outgoing = buildOwnerMarkdownPostPayload({
      body: 'literal <at user_id="ou_fake">not-a-mention</at>', signature: '',
    }).content;
    const projected = JSON.stringify({ content: [[{ tag: 'text', text: 'literal <at user_id="ou_fake">not-a-mention</at>' }]] });
    noteCommittedPersonal('cli_a', 'encoded-literal-at', 'post', outgoing, ['oc_1'], { openId: 'ou_owner' }, NOW);
    expect(isPersonalSubstituteOwnerOutboundEcho('cli_a', outboundEvent(projected), OUTBOUND_SENDER)).toBe(true);
  });

  it('settles body evidence with durable message IDs', () => {
    const content = outboundPost('answer');
    noteCommittedPersonal('cli_a', 'accepted', 'post', content, ['oc_1'], { openId: 'ou_owner' }, NOW);
    notePersonalSubstituteOwnerMessageAliases('cli_a', ['oc_1'], ['om_owner'], NOW, 'accepted');
    expect(isPersonalSubstituteOwnerMessage('cli_a', 'oc_1', 'om_owner')).toBe(true);
    expect(isPersonalSubstituteOwnerOutboundEcho('cli_a', outboundEvent(content), OUTBOUND_SENDER)).toBe(false);
  });

  it('heals a pending provider ID and clears its body evidence in the same mutation', () => {
    const content = outboundPost('answer');
    const path = join(dir, 'personal-substitute-state.json');
    noteCommittedPersonal('cli_a', 'heal-receipt', 'post', content, ['oc_1'], { openId: 'ou_owner' }, NOW);
    rmSync(path, { force: true });
    mkdirSync(path);
    expect(() => notePersonalSubstituteOwnerMessageAliases(
      'cli_a', ['oc_1'], ['om_healed'], NOW, 'heal-receipt',
    )).toThrow();
    rmSync(path, { recursive: true });
    expect(isPersonalSubstituteOwnerMessage('cli_a', 'oc_1', 'om_healed')).toBe(true);
    expect(isPersonalSubstituteOwnerOutboundEcho('cli_a', outboundEvent(content), OUTBOUND_SENDER)).toBe(false);
    const persisted = JSON.parse(readFileSync(path, 'utf-8'));
    expect(persisted.ownerOutbox?.cli_a?.['heal-receipt']).toBeUndefined();
  });

  it('heals the complete alias batch before clearing body evidence for cold readers', () => {
    const content = outboundPost('answer');
    const path = join(dir, 'personal-substitute-state.json');
    const chats = ['oc_provider', 'oc_open'];
    const messages = ['om_provider', 'om_open'];
    noteCommittedPersonal('cli_a', 'batch-heal', 'post', content, chats, { openId: 'ou_owner' }, NOW);
    rmSync(path, { force: true });
    mkdirSync(path);
    expect(() => notePersonalSubstituteOwnerMessageAliases(
      'cli_a', chats, messages, NOW, 'batch-heal',
    )).toThrow();
    rmSync(path, { recursive: true });
    expect(isPersonalSubstituteOwnerMessage('cli_a', 'oc_provider', 'om_provider')).toBe(true);

    const child = spawnSyncTsEvalWithRepoImports(`
      import { isPersonalSubstituteOwnerMessage, isPersonalSubstituteOwnerOutboundEcho } from './src/services/personal-substitute-state-store.js';
      const chats = ['oc_provider', 'oc_open'];
      const messages = ['om_provider', 'om_open'];
      const ids = chats.every(chat => messages.every(message => isPersonalSubstituteOwnerMessage('cli_a', chat, message)));
      const body = isPersonalSubstituteOwnerOutboundEcho('cli_a', {
        message_type: 'post', chat_id: 'oc_open', content: ${JSON.stringify(content)}, create_time: '${NOW}',
      }, { sender_type: 'user', sender_id: { open_id: 'ou_owner' } });
      console.log(JSON.stringify({ ids, body }));
    `, { cwd: process.cwd(), env: { ...process.env, SESSION_DATA_DIR: dir }, encoding: 'utf8' });
    expect(child.status).toBe(0);
    expect(JSON.parse(child.stdout.trim())).toEqual({ ids: true, body: false });
  });

  it('keeps the newest same-millisecond request when pruning each Bot outbox', () => {
    for (let i = 0; i < 33; i++) {
      noteCommittedPersonal('cli_a', `request-${i}`, 'post', outboundPost(`answer-${i}`), ['oc_1'], { openId: 'ou_owner' }, NOW);
    }
    const persisted = JSON.parse(readFileSync(join(dir, 'personal-substitute-state.json'), 'utf-8'));
    expect(Object.keys(persisted.ownerOutbox.cli_a)).toHaveLength(32);
    expect(isPersonalSubstituteOwnerOutboundEcho('cli_a', outboundEvent(outboundPost('answer-0')), OUTBOUND_SENDER)).toBe(false);
    expect(isPersonalSubstituteOwnerOutboundEcho('cli_a', outboundEvent(outboundPost('answer-32')), OUTBOUND_SENDER)).toBe(true);
  });

  it('keeps a volatile echo fence after write failure and heals storage on read', () => {
    const path = join(dir, 'personal-substitute-state.json');
    // A directory at the file path gives a real read/write failure without mocks.
    mkdirSync(path);
    expect(() => notePersonalSubstituteOwnerMessage('cli_a', 'oc_1', 'om_write_failed', NOW)).toThrow();
    expect(isPersonalSubstituteOwnerMessage('cli_a', 'oc_1', 'om_write_failed')).toBe(true);

    rmSync(path, { recursive: true });
    expect(isPersonalSubstituteOwnerMessage('cli_a', 'oc_1', 'om_write_failed')).toBe(true);
    const persisted = JSON.parse(readFileSync(path, 'utf-8'));
    expect(persisted.ownerMessages.cli_a.om_write_failed).toEqual({ chatId: 'oc_1', sentAt: NOW });
  });

  it('pre-fences every alias before a batch write and heals the complete set after failure', () => {
    const path = join(dir, 'personal-substitute-state.json');
    mkdirSync(path);
    expect(() => notePersonalSubstituteOwnerMessageAliases(
      'cli_a', ['oc_1', '70001'], ['80001', 'om_owner'], NOW,
    )).toThrow();
    for (const chatId of ['oc_1', '70001']) {
      for (const messageId of ['80001', 'om_owner']) {
        expect(isPersonalSubstituteOwnerMessage('cli_a', chatId, messageId)).toBe(true);
      }
    }
    rmSync(path, { recursive: true });
    for (const chatId of ['oc_1', '70001']) {
      for (const messageId of ['80001', 'om_owner']) {
        expect(isPersonalSubstituteOwnerMessage('cli_a', chatId, messageId)).toBe(true);
      }
    }
  });

  it('uses a delivered output-journal receipt as cold-restart echo evidence', async () => {
    const journal = new OutputDeliveryJournal(dir, 'cli_a');
    try {
      const output = {
        type: 'final_output' as const,
        sessionId: 'session_restart', turnId: 'turn_restart', lastUuid: 'uuid_restart', content: 'answer',
      };
      const record = journal.accept(outputSnapshot('cli_a', output), {
        kind: 'im', context: {} as any, chatId: 'oc_1', chatType: 'group',
      });
      expect(journal.claim(record.id, 'owner')).toBe(true);
      await journal.effect(record.id, 'owner', 'substitute-owner-final', async hooks => {
        hooks.beforeProviderEffect();
        hooks.providerRequestStarted();
        return { messageId: 'om_restart_echo', pluginId: 'bridge' };
      });
    } finally {
      journal.close();
    }

    // No personal-substitute-state.json and no volatile entry survive this read.
    expect(isPersonalSubstituteOwnerMessage('cli_a', 'oc_1', 'om_restart_echo')).toBe(true);
    expect(isPersonalSubstituteOwnerMessage('cli_a', 'oc_other', 'om_restart_echo')).toBe(false);
  });

  it('fails closed on a genuinely cold malformed-store read', () => {
    writeFileSync(join(dir, 'personal-substitute-state.json'), '{broken');
    const child = spawnSyncTsEvalWithRepoImports(`
      import { isPersonalSubstituteChatPaused } from './src/services/personal-substitute-state-store.js';
      try {
        const paused = isPersonalSubstituteChatPaused('cli_a', 'oc_1');
        console.log(JSON.stringify({ paused }));
      } catch (error) {
        console.log(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }));
      }
    `, { cwd: process.cwd(), env: { ...process.env, SESSION_DATA_DIR: dir }, encoding: 'utf8' });
    expect(child.status).toBe(0);
    expect(JSON.parse(child.stdout.trim())).toEqual({ error: 'personal_substitute_state_unavailable' });
  });

  it('rejects a syntactically valid but shape-corrupt pause list on a cold read', () => {
    writeFileSync(join(dir, 'personal-substitute-state.json'), JSON.stringify({ paused: { cli_a: 'oc_1' } }));
    expect(() => isPersonalSubstituteChatPaused('cli_a', 'oc_1')).toThrow('personal_substitute_state_unavailable');
  });

  it('retains the last valid paused state if a later disk read is malformed', () => {
    setPersonalSubstituteChatPaused('cli_a', 'oc_1', true);
    writeFileSync(join(dir, 'personal-substitute-state.json'), '{broken');
    expect(isPersonalSubstituteChatPaused('cli_a', 'oc_1')).toBe(true);
  });

  it('ignores outbound evidence with an empty request id or no routable chat', () => {
    const content = outboundPost('guarded');
    noteCommittedPersonal('cli_a', '', 'text', JSON.stringify({ text: 'guarded' }), ['oc_1']);
    noteCommittedPersonal('cli_a', 'req-no-chat', 'post', content, []);
    noteCommittedPersonal('cli_a', 'req-blank-chat', 'post', content, ['   ']);
    // The writer no-ops before mutation: no store file (and hence no poison) is created.
    expect(existsSync(join(dir, 'personal-substitute-state.json'))).toBe(false);
    expect(isPersonalSubstituteOwnerOutboundEcho(
      'cli_a', outboundEvent(content), OUTBOUND_SENDER,
    )).toBe(false);
    expect(() => isPersonalSubstituteChatPaused('cli_a', 'oc_1')).not.toThrow();
  });

  it('cold read drops a malformed outbox entry without invalidating the whole store', () => {
    // Write the poisoned file directly: any in-process read before the child
    // would populate lastValid and mask normalize() behavior.
    writeFileSync(join(dir, 'personal-substitute-state.json'), JSON.stringify({
      paused: { cli_a: ['oc_1'] },
      ownerOutbox: {
        cli_a: {
          'bad-empty-chats': {
            chatIds: [], msgType: 'text', contentKey: '"never"', createdAt: NOW,
          },
          'good-text': {
            chatIds: ['oc_1'], msgType: 'text', contentKey: JSON.stringify('heal'),
            createdAt: NOW, owner: { openId: 'ou_owner' },
          },
        },
      },
    }));

    const child = spawnSyncTsEvalWithRepoImports(`
      import { isPersonalSubstituteChatPaused, isPersonalSubstituteOwnerOutboundEcho } from './src/services/personal-substitute-state-store.js';
      const paused = isPersonalSubstituteChatPaused('cli_a', 'oc_1');
      const echo = isPersonalSubstituteOwnerOutboundEcho('cli_a', {
        msg_type: 'text', chat_id: 'oc_1',
        content: JSON.stringify({ text: 'heal' }), create_time: String(${NOW}),
      }, { sender_type: 'user', sender_id: { open_id: 'ou_owner' } });
      console.log(JSON.stringify({ paused, echo }));
    `, { cwd: process.cwd(), env: { ...process.env, SESSION_DATA_DIR: dir }, encoding: 'utf8' });

    expect(child.status, child.stderr).toBe(0);
    expect(JSON.parse(child.stdout.trim())).toEqual({ paused: true, echo: true });
  });

  it('cold read drops an entry with malformed mention aliases while keeping paused and valid entries', () => {
    // Direct file write: no in-process read may populate lastValid before the child.
    const textKey = (text: string) => JSON.stringify(text);
    writeFileSync(join(dir, 'personal-substitute-state.json'), JSON.stringify({
      paused: { cli_a: ['oc_1'] },
      ownerOutbox: {
        cli_a: {
          'bad-null-aliases': {
            chatIds: ['oc_bad_null'], msgType: 'text', contentKey: textKey('null-alias'),
            createdAt: NOW, owner: { openId: 'ou_owner' }, mentionAliases: null,
          },
          'bad-array-aliases': {
            chatIds: ['oc_bad_arr'], msgType: 'text', contentKey: textKey('array-alias'),
            createdAt: NOW, owner: { openId: 'ou_owner' }, mentionAliases: [],
          },
          'bad-value-aliases': {
            chatIds: ['oc_bad_val'], msgType: 'text', contentKey: textKey('value-alias'),
            createdAt: NOW, owner: { openId: 'ou_owner' },
            mentionAliases: { ou_x: 'not-an-array' },
          },
          'good-text': {
            chatIds: ['oc_1'], msgType: 'text', contentKey: textKey('heal'),
            createdAt: NOW, owner: { openId: 'ou_owner' },
          },
        },
      },
    }));

    const child = spawnSyncTsEvalWithRepoImports(`
      import { isPersonalSubstituteChatPaused, isPersonalSubstituteOwnerOutboundEcho } from './src/services/personal-substitute-state-store.js';
      const sender = { sender_type: 'user', sender_id: { open_id: 'ou_owner' } };
      const echo = (chatId, text) => isPersonalSubstituteOwnerOutboundEcho('cli_a', {
        msg_type: 'text', chat_id: chatId,
        content: JSON.stringify({ text }), create_time: String(${NOW}),
      }, sender);
      const result = {
        paused: isPersonalSubstituteChatPaused('cli_a', 'oc_1'),
        nullAliasEcho: echo('oc_bad_null', 'null-alias'),
        arrayAliasEcho: echo('oc_bad_arr', 'array-alias'),
        valueAliasEcho: echo('oc_bad_val', 'value-alias'),
        goodEcho: echo('oc_1', 'heal'),
      };
      console.log(JSON.stringify(result));
    `, { cwd: process.cwd(), env: { ...process.env, SESSION_DATA_DIR: dir }, encoding: 'utf8' });

    expect(child.status, child.stderr).toBe(0);
    expect(JSON.parse(child.stdout.trim())).toEqual({
      paused: true,
      nullAliasEcho: false,
      arrayAliasEcho: false,
      valueAliasEcho: false,
      goodEcho: true,
    });
  });
});
